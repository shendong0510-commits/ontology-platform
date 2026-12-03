import { backingText, copy } from '@/lib/text/uiText';
import {
  isInterfaceDefinition,
  objectProperties,
  type ChangeSet,
  type InterfaceDefinition,
  type Property,
  type Resource,
} from './types';
import {
  applySharedProperty,
  matchesSharedFields,
  sharedProperties,
  sharedPropertyIssues,
} from './sharedPropertyModel';
import { isValueType, preserveReleasedVersions, referenceProblem } from './valueTypeModel';
export const mutableStates = new Set(['draft', 'invalid', 'validated', 'rejected']);
export function ridPrefix(kind: string) {
  return `ri.ontology.${kind}.`;
}
export function common(kind: string) {
  return {
    kind,
    rid: ridPrefix(kind) + crypto.randomUUID(),
    apiName: '',
    displayName: '',
    description: '',
    aliases: [],
    status: 'experimental',
    owner: 'local-owner',
    protected: false,
    version: 1,
  };
}
export function newProperty(apiName = '', displayName = ''): Property {
  return {
    ...common('property'),
    kind: 'property',
    apiName,
    displayName,
    dataType: { base: 'string', array: false },
    required: true,
    visibility: 'normal',
    sharedPropertyType: null,
    valueType: null,
  };
}
export function newResource(kind: string): Resource {
  const value = common(kind);
  if (kind === 'objectType')
    return {
      ...value,
      properties: [newProperty('id', copy.c369), newProperty('name', copy.c078)],
      primaryKey: 'id',
      titleProperty: 'name',
      implements: [],
      capabilities: {},
    };
  if (kind === 'linkType')
    return {
      ...value,
      source: '',
      target: '',
      sourceToTarget: { apiName: '', displayName: '', cardinality: 'ONE' },
      targetToSource: { apiName: '', displayName: '', cardinality: 'MANY' },
    };
  if (kind === 'interfaceType') {
    const definition: InterfaceDefinition = {
      ...value,
      kind,
      properties: [],
      extends: [],
      linkConstraints: [],
      actionConstraints: [],
    };
    return definition;
  }
  if (kind === 'sharedPropertyType')
    return { ...value, dataType: { base: 'string', array: false }, visibility: 'normal', valueType: null };
  if (kind === 'valueType') return { ...value, valueVersion: '1.0.0', baseType: 'string', constraints: {} };
  return { ...value, members: [], color: '#607d8b', displayOrder: 0 };
}
/** 复制对象类型：换新标识，去掉接口实施，API 名加后缀避免重名。 */
export function duplicateResource(source: Resource, displayName: string): Resource {
  const fresh = common(source.kind);
  return {
    ...structuredClone(source),
    rid: fresh.rid,
    version: 1,
    status: 'experimental',
    protected: false,
    displayName,
    apiName: source.apiName + 'Copy',
    aliases: [],
    implements: [],
    properties: objectProperties(source).map(prop => ({
      ...structuredClone(prop),
      rid: common('property').rid,
      version: 1,
      status: 'experimental',
    })),
  };
}
export function project(current: Resource[], cs?: ChangeSet): Resource[] {
  const docs = new Map(current.map(doc => [doc.rid, structuredClone(doc)]));
  for (const op of cs?.operations ?? []) {
    const rid = op.objectTypeRid ?? op.targetRid ?? op.value?.rid ?? '';
    if (op.op === 'createResource' || op.op === 'replaceResource') docs.set(rid, structuredClone(op.value as Resource));
    else if (op.op === 'deleteResource') docs.delete(rid);
    else {
      const doc = docs.get(rid);
      if (!doc) continue;
      if (op.op === 'setGroupMembers') doc.members = op.members;
      else if (op.op === 'createProperty') doc.properties?.push(op.value as Property);
      else if (op.op === 'replaceProperty')
        doc.properties = doc.properties?.map(p => (p.rid === op.targetRid ? (op.value as Property) : p));
      else if (op.op === 'deleteProperty') doc.properties = doc.properties?.filter(p => p.rid !== op.targetRid);
    }
  }
  const projected = [...docs.values()];
  const sources = new Map(sharedProperties(projected).map(source => [source.apiName, source]));
  const baseline = new Map(current.map(doc => [doc.rid, doc]));
  const priorSources = new Map(sharedProperties(current).map(source => [source.apiName, source]));
  for (const doc of projected) {
    if (isValueType(doc)) preserveReleasedVersions(doc, baseline.get(doc.rid));
    if (!(doc.kind === 'objectType' || isInterfaceDefinition(doc)) || !doc.properties) continue;
    const slotId = (prop: NonNullable<Resource['properties']>[number]) => prop.rid ?? prop.apiName;
    const previous = new Map((baseline.get(doc.rid)?.properties ?? []).map(prop => [slotId(prop), prop]));
    doc.properties = doc.properties.map(prop => {
      const source = sources.get(prop.sharedPropertyType ?? '');
      const before = previous.get(slotId(prop));
      if (
        !source ||
        !before ||
        before.sharedPropertyType !== source.apiName ||
        !matchesSharedFields(prop, source, before, priorSources.get(source.apiName))
      )
        return prop;
      return applySharedProperty(prop, source);
    });
  }
  return projected;
}
const reserved = new Set([
  'ontology',
  'object',
  'property',
  'link',
  'relation',
  'rid',
  'primarykey',
  'typeid',
  'ontologyobject',
]);
export function nameError(value: string, top: boolean) {
  if (!(top ? /^[A-Z][A-Za-z0-9]{0,99}$/ : /^[a-z][A-Za-z0-9]{0,99}$/).test(value)) return top ? copy.c370 : copy.c371;
  return reserved.has(value.toLowerCase()) ? copy.c372 : '';
}
export function validateResource(value: Resource, others: Resource[]) {
  const errors: Record<string, string> = {};
  if (!value.displayName.trim()) errors.displayName = copy.c373;
  if (!value.owner.trim()) errors.owner = copy.c374;
  const error = nameError(value.apiName, true);
  if (error) errors.apiName = error;
  if (others.some(doc => doc.rid !== value.rid && doc.apiName === value.apiName)) errors.apiName = copy.c375;
  const properties = objectProperties(value);
  for (const prop of properties) {
    const path = `properties/${prop.rid}/`;
    if (!prop.displayName.trim()) errors[path + 'displayName'] = copy.c160;
    const invalid = nameError(prop.apiName, false);
    if (invalid) errors[path + 'apiName'] = invalid;
    if (properties.some(other => other.rid !== prop.rid && other.apiName === prop.apiName))
      errors[path + 'apiName'] = copy.c376;
    const valueProblem = referenceProblem(prop.valueType, prop.dataType.base, others);
    if (valueProblem) errors[path + 'valueType'] = valueProblem;
  }
  if (value.kind === 'sharedPropertyType' && value.dataType) {
    const valueProblem = referenceProblem(value.valueType, value.dataType.base, others);
    if (valueProblem) errors.valueType = valueProblem;
  }
  if (value.kind === 'objectType') {
    for (const prop of properties) {
      const error = sharedPropertyIssues(prop, sharedProperties(others), properties);
      if (error) errors['properties/' + prop.rid + '/sharedPropertyType'] = error;
    }
    const key = value.properties?.find(prop => prop.apiName === value.primaryKey);
    if (!key?.required || key.dataType.array || !['string', 'integer'].includes(key.dataType.base))
      errors.primaryKey = copy.c377;
    const title = value.properties?.find(prop => prop.apiName === value.titleProperty);
    if (!title || title.dataType.base !== 'string' || title.dataType.array) errors.titleProperty = copy.c378;
  }
  if (value.kind === 'linkType') {
    const backing = value.objectBacking;
    if (backing && (!backing.objectType || !backing.sourceLink || !backing.targetLink))
      errors.objectBacking = backingText.incomplete;
    else if (backing && backing.sourceLink === backing.targetLink) errors.objectBacking = backingText.sameLeg;
    if (!others.some(doc => doc.kind === 'objectType' && doc.apiName === value.source)) errors.source = copy.c379;
    if (!others.some(doc => doc.kind === 'objectType' && doc.apiName === value.target)) errors.target = copy.c380;
    for (const key of ['sourceToTarget', 'targetToSource'] as const) {
      const error = nameError(value[key]!.apiName, false);
      if (error) errors[key + '/apiName'] = error;
      if (!value[key]!.displayName.trim()) errors[key + '/displayName'] = copy.c381;
    }
  }
  return errors;
}
