import { compareNames } from '@/lib/model/explorerModel';
import { nameError } from '@/lib/model/model';
import { sameDataType } from '@/lib/model/sharedPropertyModel';
import {
  isInterfaceDefinition,
  objectProperties,
  type InterfaceDefinition,
  type InterfaceLinkConstraint,
  type InterfaceProperty,
  type Resource,
} from '@/lib/model/types';
import { interfaceText as text } from '@/lib/text/uiText';
import { referenceProblem, sameValueReference } from '@/lib/model/valueTypeModel';

export function interfaceDefinitions(resources: Resource[]) {
  return resources.filter(isInterfaceDefinition).sort(compareNames);
}

export function effectiveInterface(definition: InterfaceDefinition, resources: Resource[]) {
  const byName = new Map(interfaceDefinitions(resources).map(item => [item.apiName, item]));
  const props = new Map<string, InterfaceProperty>();
  const links = new Map<string, InterfaceLinkConstraint>();
  const visited = new Set<string>();
  function add(item: InterfaceDefinition) {
    if (visited.has(item.apiName)) return;
    visited.add(item.apiName);
    item.extends.forEach(name => {
      const parent = byName.get(name);
      if (parent) add(parent);
    });
    item.properties.forEach(prop => {
      if (!props.has(prop.apiName)) props.set(prop.apiName, prop);
    });
    item.linkConstraints.forEach(link => {
      if (!links.has(link.apiName)) links.set(link.apiName, link);
    });
  }
  add(definition);
  return { properties: [...props.values()], linkConstraints: [...links.values()], names: visited };
}

export function implementsInterface(type: Resource, name: string, all: Resource[]) {
  const byName = new Map(interfaceDefinitions(all).map(item => [item.apiName, item]));
  return (type.implements ?? []).some(mapping => {
    if (mapping.interfaceType === name) return true;
    const definition = byName.get(mapping.interfaceType);
    return !!definition && effectiveInterface(definition, all).names.has(name);
  });
}

export function compatibleProperties(type: Resource, slot: InterfaceProperty) {
  return objectProperties(type).filter(
    prop => sameDataType(prop, slot) && (!slot.valueType || sameValueReference(slot.valueType, prop.valueType)),
  );
}

export function compatibleDirections(type: Resource, slot: InterfaceLinkConstraint, resources: Resource[]) {
  const directions = resources
    .filter(doc => doc.kind === 'linkType')
    .flatMap(link => {
      const sides: { link: Resource; apiName: string; target: string }[] = [];
      if (link.source === type.apiName && link.sourceToTarget?.cardinality === slot.cardinality) {
        sides.push({ link, apiName: link.sourceToTarget.apiName, target: link.target ?? '' });
      }
      if (link.target === type.apiName && link.targetToSource?.cardinality === slot.cardinality) {
        sides.push({ link, apiName: link.targetToSource.apiName, target: link.source ?? '' });
      }
      return sides;
    });
  return directions.flatMap(direction => {
    const object = resources.find(doc => doc.kind === 'objectType' && doc.apiName === direction.target);
    if (!object || (slot.targetKind === 'objectType' && direction.target !== slot.target)) return [];
    return [
      {
        ...direction,
        pending: slot.targetKind === 'interfaceType' && !implementsInterface(object, slot.target, resources),
      },
    ];
  });
}

export function interfaceDraftErrors(value: InterfaceDefinition, resources: Resource[]) {
  const errors: Record<string, string> = {};
  for (const [field, items] of [
    ['properties', value.properties],
    ['linkConstraints', value.linkConstraints],
  ] as const) {
    items.forEach((slot, index) => {
      const path = `${field}/${slot.apiName || index}/`;
      const nameIssue = nameError(slot.apiName, false);
      if (nameIssue) errors[path + 'apiName'] = nameIssue;
      else if (items.filter(other => other.apiName === slot.apiName).length > 1)
        errors[path + 'apiName'] = text.duplicate;
      if (!slot.displayName.trim()) errors[path + 'displayName'] = text.nameRequired;
      if ('target' in slot && !slot.target) errors[path + 'target'] = text.targetRequired;
      if ('dataType' in slot) {
        const referenceIssue = referenceProblem(slot.valueType, slot.dataType.base, resources);
        if (referenceIssue) errors[path + 'valueType'] = referenceIssue;
      }
    });
  }
  return errors;
}
