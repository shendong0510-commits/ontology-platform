import { showTime } from '@/lib/text/time';
import { common, project } from '@/lib/model/model';
import type { Binding, ChangeSet, Resource } from '@/lib/model/types';
import type { Asset, DataType } from '@/lib/model/bindingTypes';
import { bindingText as text } from '@/lib/text/uiText';

export function bindingsIn(resources: Resource[], cs?: ChangeSet): Binding[] {
  return project(resources, cs).filter(doc => doc.kind === 'binding') as unknown as Binding[];
}
export function bindingFor(bindings: Binding[], target: string) {
  return bindings.find(doc => doc.target === target && doc.enabled) ?? bindings.find(doc => doc.target === target);
}
export function bindingTargetGroups(target: Resource, groups: Resource[]) {
  const memberships = (name?: string) => groups.filter(group => name && group.members?.includes(name));
  const source = memberships(target.kind === 'linkType' ? target.source : target.apiName);
  const destination = target.kind === 'linkType' ? memberships(target.target) : source;
  return {
    source,
    destination,
    groups: [...new Map([...source, ...destination].map(group => [group.rid, group])).values()],
    // Discovery and instance details use each endpoint's first ordered group as
    // its domain. Secondary membership must not conceal a cross-domain link.
    crossGroup:
      target.kind === 'linkType' && source.length > 0 && destination.length > 0 && source[0].rid !== destination[0].rid,
  };
}
export function usesAsset(binding: Binding, assetId: string, bindings: Binding[]) {
  if (binding.foreignKey) {
    const { objectType, property } = binding.foreignKey;
    return fieldSources(bindingFor(bindings, objectType), property).some(source => source.assetId === assetId);
  }
  return binding.assetId === assetId || !!binding.columnSources?.some(source => source.assetId === assetId);
}
export function fieldSources(binding: Binding | undefined, name: string) {
  if (!binding) return [];
  const result = (binding.columnSources ?? [])
    .map(source => ({
      assetId: source.assetId,
      column:
        binding.sourceMode && name === binding.primaryKey?.property ? source.keyColumn : source.propertyMappings[name],
      priority: source.priority ?? 0,
    }))
    .filter(source => source.column)
    .sort((a, b) => b.priority - a.priority);
  const column = binding.propertyMappings?.[name];
  if (binding.assetId && column) result.push({ assetId: binding.assetId, column, priority: 0 });
  return result;
}
export function compatible(source: DataType | null, target: DataType) {
  return (
    source !== null &&
    source.array === target.array &&
    (source.base === target.base || (source.base === 'integer' && target.base === 'double'))
  );
}
export function typeLabel(type?: DataType | null) {
  return type ? type.base + (type.array ? '[]' : '') : '—';
}
export function createBinding(target: Resource): Binding {
  const many = foreignOwner(target);
  return {
    ...common('binding'),
    kind: 'binding',
    apiName: 'Bind' + target.apiName.slice(0, 84) + crypto.randomUUID().replaceAll('-', '').slice(0, 8),
    displayName: target.displayName + text.mappingSuffix,
    description: text.mappingDescription,
    bindingKind: target.kind === 'objectType' ? 'object' : 'link',
    target: target.apiName,
    readMode: 'virtual',
    enabled: true,
    ...(target.kind === 'objectType'
      ? {
          assetId: '',
          expectedSchemaVersion: 1,
          propertyMappings: {},
          primaryKey: { property: target.primaryKey!, column: '' },
          title: { property: target.titleProperty!, column: '' },
        }
      : many
        ? {
            mode: 'foreignKey',
            foreignKey: { objectType: many, property: '', ...(oneToOne(target) ? { end: 'source' as const } : {}) },
          }
        : { mode: 'associationTable', assetId: '', expectedSchemaVersion: 1, sourceColumn: '', targetColumn: '' }),
  };
}
export function oneToOne(target: Resource) {
  return target.sourceToTarget?.cardinality === 'ONE' && target.targetToSource?.cardinality === 'ONE';
}
/** 外键所在的一端。一对一由挂接指定，默认放在起点。 */
export function foreignOwner(target: Resource, end?: 'source' | 'target') {
  if (oneToOne(target)) return end === 'target' ? target.target : target.source;
  const s = target.sourceToTarget?.cardinality,
    t = target.targetToSource?.cardinality;
  return s === 'ONE' && t === 'MANY' ? target.source : s === 'MANY' && t === 'ONE' ? target.target : undefined;
}
export function associationSupported(target: Resource) {
  return target.sourceToTarget?.cardinality === 'MANY' && target.targetToSource?.cardinality === 'MANY';
}
export function mapProperty(value: Binding, target: Resource, property: string, column: string): Binding {
  const mapping = { ...value.propertyMappings };
  if (column) mapping[property] = column;
  else delete mapping[property];
  return syncObjectKeys({ ...value, propertyMappings: mapping }, target);
}
export function syncObjectKeys(value: Binding, target: Resource): Binding {
  const key = target.primaryKey!,
    title = target.titleProperty!;
  return {
    ...value,
    primaryKey: { property: key, column: value.propertyMappings?.[key] ?? '' },
    title: { property: title, column: value.propertyMappings?.[title] ?? fieldSources(value, title)[0]?.column ?? '' },
  };
}
export interface Blocker {
  field: string;
  message: string;
}
export function materializedIssue(target: Resource, bindings: Binding[]) {
  // 开启编辑的类型也可以物化：执行成功即可读，重建会重放编辑。只有“仅编辑”的类型没有来源可挂。
  const { editOnly } = target as Resource & { editOnly?: boolean };
  if (editOnly) return '仅编辑的类型没有来源，不能索引。';
  if (
    target.kind === 'linkType' &&
    [target.source, target.target].some(name => {
      const end = bindingFor(bindings, name ?? '');
      return !end?.enabled || end.readMode !== 'materialized';
    })
  )
    return '两端的对象都索引到对象库后，关系才能索引。';
  return undefined;
}
export function blockers(
  value: Binding,
  target: Resource,
  asset: Asset | undefined,
  resources: Resource[],
  bindings: Binding[],
  assets: Asset[],
): Blocker[] {
  if (!value.enabled) return [];
  const result: Blocker[] = [];
  const add = (field: string, message: string) => result.push({ field, message });
  const issue = value.readMode === 'materialized' && materializedIssue(target, bindings);
  if (issue) add('readMode', issue);
  if (
    target.kind === 'objectType' &&
    value.readMode === 'virtual' &&
    resources.some(doc => {
      if (doc.kind !== 'linkType' || ![doc.source, doc.target].includes(target.apiName)) return false;
      const link = bindingFor(bindings, doc.apiName);
      return link?.enabled && link.readMode === 'materialized';
    })
  )
    add('readMode', '请先在同一改动单将依赖的链接切回直接读来源。');
  if (value.bindingKind === 'object' || value.mode === 'associationTable') {
    if (!asset) add('asset', text.chooseAsset);
    else if (asset.availability?.state === 'unavailable') add('asset', asset.availability.message);
  }
  if (value.bindingKind === 'object') {
    const keyType = target.properties?.find(prop => prop.apiName === target.primaryKey)?.dataType;
    const assigned = new Set(Object.keys(value.propertyMappings ?? {}));
    const usedAssets = new Set([value.assetId]);
    for (const source of value.columnSources ?? []) {
      const table = assets.find(item => item.assetId === source.assetId);
      const keyColumn = table?.columns?.find(col => col.name === source.keyColumn);
      if (!table || table.availability?.state === 'unavailable' || usedAssets.has(source.assetId))
        add('asset', '请选择可用且尚未挂接的数据源。');
      usedAssets.add(source.assetId);
      if (!keyColumn?.dataType || typeLabel(keyColumn.dataType) !== typeLabel(keyType))
        add('asset', `请为 ${table?.displayName ?? source.assetId} 选择与对象主键同型的对齐列。`);
      for (const [name, column] of Object.entries(source.propertyMappings)) {
        const prop = target.properties?.find(item => item.apiName === name);
        const col = table?.columns?.find(item => item.name === column);
        if (!prop || !col || !compatible(col.dataType, prop.dataType))
          add(name, `${source.assetId}.${column} 与属性 ${name} 不匹配。`);
        if (value.sourceMode && assigned.has(name) && name !== target.primaryKey)
          add(name, `属性 ${name} 只能选择一个数据源。`);
        assigned.add(name);
      }
    }
    const supplied = (name: string) => (value.columnSources ?? []).some(source => source.propertyMappings[name]);
    for (const property of target.properties ?? []) {
      if (property.derived) continue;
      const column = value.propertyMappings?.[property.apiName];
      const source = asset?.columns?.find(item => item.name === column);
      if (!column && target.primaryKey === property.apiName)
        add(property.apiName, text.missingProperty(property.displayName));
      else if (!column && supplied(property.apiName)) continue;
      else if (!column && (property.required || target.titleProperty === property.apiName))
        add(property.apiName, text.missingProperty(property.displayName));
      else if (column && !source) add(property.apiName, text.missingColumn(column));
      else if (source && !compatible(source.dataType, property.dataType))
        add(
          property.apiName,
          text.incompatibleProperty(property.displayName, typeLabel(source.dataType), typeLabel(property.dataType)),
        );
    }
  } else {
    for (const name of [target.source, target.target])
      if (!bindingFor(bindings, name!)?.enabled) add('mode', text.endpointUnmapped(name!));
    if (value.mode === 'foreignKey') {
      const owner = foreignOwner(target, value.foreignKey?.end);
      const obj = resources.find(doc => doc.kind === 'objectType' && doc.apiName === owner);
      const other = resources.find(
        doc => doc.kind === 'objectType' && doc.apiName === (owner === target.source ? target.target : target.source),
      );
      const prop = obj?.properties?.find(prop => prop.apiName === value.foreignKey?.property);
      const key = other?.properties?.find(prop => prop.apiName === other.primaryKey);
      if (!owner) add('mode', text.foreignUnsupported);
      else if (!prop || !fieldSources(bindingFor(bindings, owner), prop.apiName).length)
        add('foreignKey', text.chooseForeign);
      else if (typeLabel(prop.dataType) !== typeLabel(key?.dataType)) add('foreignKey', text.foreignTypeMismatch);
    } else {
      if (!associationSupported(target)) add('mode', text.associationUnsupported);
      for (const [field, name] of [
        ['sourceColumn', target.source],
        ['targetColumn', target.target],
      ] as const) {
        const obj = resources.find(doc => doc.kind === 'objectType' && doc.apiName === name);
        const key = obj?.properties?.find(prop => prop.apiName === obj.primaryKey);
        const col = asset?.columns?.find(col => col.name === value[field]);
        if (!col) add(field, text.chooseKeyColumn(name!));
        else if (!col.dataType || typeLabel(col.dataType) !== typeLabel(key?.dataType))
          add(field, text.foreignTypeMismatch);
      }
    }
  }
  return result;
}
export function suggested(value: Binding, target: Resource, asset: Asset): Binding {
  const normalized = (name: string) => name.replaceAll('_', '').toLocaleLowerCase();
  let next = value;
  for (const prop of target.properties ?? []) {
    const matches = asset.columns?.filter(
      col => normalized(col.name) === normalized(prop.apiName) && compatible(col.dataType, prop.dataType),
    );
    if (
      matches?.length === 1 &&
      !next.propertyMappings?.[prop.apiName] &&
      !(next.sourceMode && fieldSources(next, prop.apiName).length)
    )
      next = mapProperty(next, target, prop.apiName, matches[0].name);
  }
  return next;
}

export function timeLabel(value?: string) {
  return value ? showTime(value) : '—';
}
