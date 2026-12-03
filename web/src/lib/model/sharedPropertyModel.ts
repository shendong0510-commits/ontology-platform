import type { Property, PropertyShape, Resource, SharedProperty } from './types';
import { sharedPropertyText as text } from '@/lib/text/uiText';
import { sameValueReference } from './valueTypeModel';

export const propertyBases = ['string', 'integer', 'double', 'decimal', 'boolean', 'date', 'timestamp'];
const inheritedKeys = ['displayName', 'description', 'dataType', 'visibility'] as const;

export function sharedProperties(resources: Resource[]): SharedProperty[] {
  return resources.filter((resource): resource is SharedProperty => resource.kind === 'sharedPropertyType');
}

export function applySharedProperty<T extends PropertyShape>(property: T, source?: SharedProperty): T {
  if (!source) return { ...property, sharedPropertyType: null };
  return {
    ...property,
    sharedPropertyType: source.apiName,
    displayName: source.displayName,
    description: source.description,
    dataType: { ...source.dataType },
    visibility: source.visibility,
    valueType: source.valueType ?? property.valueType,
  };
}

export function matchesSharedFields(
  property: PropertyShape,
  source: SharedProperty,
  previous?: PropertyShape,
  previousSource?: SharedProperty,
) {
  const expectedPin = source.valueType;
  if (expectedPin && !sameValueReference(property.valueType, expectedPin)) {
    const follows = previous
      ? sameValueReference(property.valueType, previous.valueType) &&
        sameValueReference(property.valueType, previousSource?.valueType)
      : property.valueType === null;
    if (!follows) return false;
  }
  return inheritedKeys.every(key =>
    key === 'dataType'
      ? sameDataType(property, source) || (previous && sameDataType(property, previous))
      : property[key] === source[key] || property[key] === previous?.[key],
  );
}

export function sameDataType(left: Pick<Property, 'dataType'>, right: Pick<Property, 'dataType'>) {
  return left.dataType.base === right.dataType.base && left.dataType.array === right.dataType.array;
}

export function sharedPropertyIssues(property: Property, sources: SharedProperty[], siblings: Property[]) {
  if (!property.sharedPropertyType) return undefined;
  const source = sources.find(item => item.apiName === property.sharedPropertyType);
  if (!source) return text.unavailable;
  if (siblings.some(item => item.rid !== property.rid && item.sharedPropertyType === source.apiName))
    return text.usedInType;
  if (!matchesSharedFields(property, source)) return text.invalidInheritance;
}

export function sharedPropertyUsage(name: string, resources: Resource[]) {
  return resources.flatMap(type =>
    (type.kind === 'objectType' || type.kind === 'interfaceType' ? (type.properties ?? []) : [])
      .filter(property => property.sharedPropertyType === name)
      .map(property => ({ type, property, key: property.rid ?? `${type.rid}-${property.apiName}` })),
  );
}
