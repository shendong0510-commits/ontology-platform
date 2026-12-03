import { createBinding, mapProperty } from '@/areas/data/bindingModel';
import type { Asset, AssetColumn } from '@/lib/model/bindingTypes';
import { newProperty } from '@/lib/model/model';
import { businessName } from './tableName';
import { objectProperties, type Binding, type Property, type Resource } from '@/lib/model/types';

/** 新建对象类型时选定的表：属性与列的对应按属性标识记，改名不影响。 */
export interface TableChoice {
  asset: Asset;
  readMode: Binding['readMode'];
  columns: Record<string, string>;
}

const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
const pascal = (name: string) =>
  words(name)
    .map(word => word[0].toUpperCase() + word.slice(1).toLowerCase())
    .join('');
const camel = (name: string) => {
  const value = pascal(name);
  return value ? value[0].toLowerCase() + value.slice(1) : '';
};
const startsWithLetter = (name: string, fallback: string) => (/^[A-Za-z]/.test(name) ? name : fallback + name);

const comment = (column: AssetColumn) => column.comment?.trim() || column.name;

/** 一列变成一个属性。说不清类型的列先不要，列在步骤里说明。 */
export function propertyFrom(column: AssetColumn): Property {
  const api = startsWithLetter(camel(column.name), 'f');
  return {
    ...newProperty(api, comment(column)),
    dataType: { base: column.dataType!.base, array: column.dataType!.array },
    required: !column.nullable,
    description: column.comment?.trim() ?? '',
  };
}

/** 选定一张表：所有能用的列都成为属性，并猜一个主键和标题，都可以再改。 */
export function typeFromTable(
  asset: Asset,
  value: Resource,
): { patch: Partial<Resource>; columns: Record<string, string>; skipped: AssetColumn[] } {
  const usable = (asset.columns ?? []).filter(column => column.dataType);
  const skipped = (asset.columns ?? []).filter(column => !column.dataType);
  const pairs = usable.map(column => ({ column, prop: propertyFrom(column) }));
  const table = words(businessName(asset)).join('_').toLowerCase();
  const scalarKey = pairs.filter(
    ({ prop }) => ['string', 'integer'].includes(prop.dataType.base) && !prop.dataType.array,
  );
  const named = (test: (name: string) => boolean) => scalarKey.find(({ column }) => test(column.name.toLowerCase()));
  const key =
    named(name => name === table + '_id') ??
    scalarKey.find(({ column }) => asset.candidateKeys?.includes(column.name)) ??
    named(name => name === 'id') ??
    named(name => name.endsWith('_id')) ??
    scalarKey[0];
  const texts = pairs.filter(({ prop }) => prop.dataType.base === 'string' && !prop.dataType.array);
  const title =
    texts.find(({ column }) => column.name.toLowerCase() === table + '_name') ??
    texts.find(({ column }) => /(^|_)(name|title)$/i.test(column.name)) ??
    texts[0];
  for (const item of [key, title]) if (item) item.prop.required = true;
  return {
    patch: {
      apiName: startsWithLetter(pascal(businessName(asset)), 'T') || value.apiName,
      properties: pairs.map(item => item.prop),
      primaryKey: key?.prop.apiName ?? '',
      titleProperty: title?.prop.apiName ?? '',
    },
    columns: Object.fromEntries(pairs.map(({ column, prop }) => [prop.rid, column.name])),
    skipped,
  };
}

/** 没有来源列的必填属性。 */
export function unmappedErrors(value: Resource, choice?: TableChoice): Record<string, string[]> {
  if (!choice) return {};
  const missing = objectProperties(value).filter(
    prop =>
      !prop.derived &&
      !choice.columns[prop.rid] &&
      (prop.required || [value.primaryKey, value.titleProperty].includes(prop.apiName)),
  );
  return Object.fromEntries(missing.map(prop => [prop.rid, [prop.displayName]]));
}

export function bindingFromTable(value: Resource, choice: TableChoice): Binding {
  let binding: Binding = {
    ...createBinding(value),
    readMode: choice.readMode,
    assetId: choice.asset.assetId,
    expectedSchemaVersion: choice.asset.schemaVersion,
  };
  for (const prop of objectProperties(value)) {
    const column = choice.columns[prop.rid];
    if (column && !prop.derived) binding = mapProperty(binding, value, prop.apiName, column);
  }
  return binding;
}
