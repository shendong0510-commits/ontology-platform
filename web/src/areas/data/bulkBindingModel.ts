import { blockers, createBinding, foreignOwner, mapProperty, oneToOne, compatible } from './bindingModel';
import type { Asset } from '@/lib/model/bindingTypes';
import { businessName, layerOf } from '@/areas/catalog/tableName';
import { objectProperties, type Binding, type Resource } from '@/lib/model/types';

export interface BulkRow {
  target: Resource;
  binding?: Binding;
  asset?: Asset;
  /** 关系用哪个属性作外键。 */
  foreignKey?: string;
  matched: number;
  total: number;
  /** 有内容就不能勾选，需要手工挂接。 */
  issue?: string;
}

const plain = (name: string) => name.replace(/[^a-z0-9]/gi, '').toLowerCase();

/** 名称能对上最多类型的那一层，作为默认选择。 */
export function schemas(assets: Asset[], targets: Resource[]) {
  const names = new Set(targets.filter(doc => doc.kind === 'objectType').map(doc => plain(doc.apiName)));
  const count = new Map<string, number>();
  for (const asset of assets)
    count.set(layerOf(asset), (count.get(layerOf(asset)) ?? 0) + (names.has(plain(businessName(asset))) ? 1 : 0));
  return [...count]
    .map(([name, hits]) => ({ name, hits }))
    .sort((a, b) => b.hits - a.hits || a.name.localeCompare(b.name));
}

export interface BulkText {
  noTable: string;
  twoTables: string;
  missing: (names: string) => string;
  typed: (names: string) => string;
  notForeign: string;
  noForeign: string;
  endpoint: (name: string) => string;
  carried: string;
}

/** 按表名和列名给还没挂接的类型、关系各配一份挂接。只按名称完全对应匹配，不猜。 */
export function bulkRows({
  targets,
  all,
  assets,
  bindings,
  schema,
  readMode,
  text,
  label,
}: {
  targets: Resource[];
  all: Resource[];
  assets: Asset[];
  bindings: Binding[];
  schema: string;
  readMode: Binding['readMode'];
  text: BulkText;
  label: (doc: Resource) => string;
}): BulkRow[] {
  const bound = new Set(bindings.map(item => item.target));
  const tables = assets.filter(asset => layerOf(asset) === schema && asset.availability?.state !== 'unavailable');
  const objects: BulkRow[] = targets
    .filter(doc => doc.kind === 'objectType' && !bound.has(doc.apiName))
    .map(target => {
      const props = objectProperties(target).filter(prop => !prop.derived);
      const found = tables.filter(asset => plain(businessName(asset)) === plain(target.apiName));
      if (found.length !== 1)
        return { target, matched: 0, total: props.length, issue: found.length ? text.twoTables : text.noTable };
      const asset = found[0];
      let binding: Binding = {
        ...createBinding(target),
        readMode,
        assetId: asset.assetId,
        expectedSchemaVersion: asset.schemaVersion,
      };
      const missing: string[] = [],
        typed: string[] = [];
      let matched = 0;
      for (const prop of props) {
        const column = asset.columns?.find(item => plain(item.name) === plain(prop.apiName));
        if (!column) {
          if (prop.required || [target.primaryKey, target.titleProperty].includes(prop.apiName))
            missing.push(prop.displayName || prop.apiName);
          continue;
        }
        if (!compatible(column.dataType, prop.dataType)) {
          typed.push(prop.displayName || prop.apiName);
          continue;
        }
        binding = mapProperty(binding, target, prop.apiName, column.name);
        matched += 1;
      }
      const issue = missing.length
        ? text.missing(missing.join('、'))
        : typed.length
          ? text.typed(typed.join('、'))
          : undefined;
      return { target, asset, binding, matched, total: props.length, issue };
    });
  const ready = [...bindings, ...objects.filter(row => row.binding && !row.issue).map(row => row.binding!)];
  const links: BulkRow[] = targets
    .filter(doc => doc.kind === 'linkType' && !bound.has(doc.apiName) && !doc.objectBacking)
    .map(target => {
      const owner = foreignOwner(target);
      if (!owner) return { target, matched: 0, total: 1, issue: text.notForeign };
      const ownerType = all.find(doc => doc.kind === 'objectType' && doc.apiName === owner);
      const otherName = owner === target.source ? target.target : target.source;
      const other = all.find(doc => doc.kind === 'objectType' && doc.apiName === otherName);
      const side = owner === target.source ? target.sourceToTarget : target.targetToSource;
      const props = objectProperties(ownerType);
      // 先认“访问名 + Id”，同一端有两条关系时能分清；再认对方主键的同名属性。
      const named = props.find(prop => plain(prop.apiName) === plain((side?.apiName ?? '') + 'Id'));
      const same = props.find(prop => prop.apiName === other?.primaryKey && prop.apiName !== ownerType?.primaryKey);
      const property = named ?? same;
      if (!property) return { target, matched: 0, total: 1, issue: text.noForeign };
      const binding: Binding = {
        ...createBinding(target),
        readMode,
        mode: 'foreignKey',
        foreignKey: {
          objectType: owner,
          property: property.apiName,
          ...(oneToOne(target) ? { end: owner === target.source ? ('source' as const) : ('target' as const) } : {}),
        },
      };
      const unready = [target.source, target.target].find(
        name => !ready.some(item => item.target === name && item.enabled),
      );
      if (unready) {
        const doc = all.find(item => item.kind === 'objectType' && item.apiName === unready);
        return {
          target,
          foreignKey: property.apiName,
          matched: 0,
          total: 1,
          issue: text.endpoint(doc ? label(doc) : unready),
        };
      }
      const block = blockers(binding, target, undefined, all, ready, assets)[0];
      return { target, binding, foreignKey: property.apiName, matched: block ? 0 : 1, total: 1, issue: block?.message };
    });
  return [...objects, ...links];
}
