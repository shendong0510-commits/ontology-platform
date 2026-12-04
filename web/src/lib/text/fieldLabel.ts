import { isInterfaceDefinition, objectProperties, propertyPath, type Resource } from '@/lib/model/types';
import { fields, interfaceText, valueTypeText } from './uiText';

/** 把字段路径说成人能看懂的名字，属性带上显示名。 */
export function fieldLabel(path: string, resource?: Resource) {
  const segments = propertyPath(path, resource).split('/').filter(Boolean);
  const property = isInterfaceDefinition(resource)
    ? segments[0] === 'properties'
      ? resource.properties.find(prop => prop.apiName === segments[1])
      : segments[0] === 'linkConstraints'
        ? resource.linkConstraints.find(link => link.apiName === segments[1])
        : undefined
    : segments[0] === 'properties'
      ? objectProperties(resource).find(prop => prop.rid === segments[1])
      : undefined;
  const last = segments.at(-1) ?? '';
  const label =
    segments.at(-2) === 'valueType'
      ? last === 'version'
        ? valueTypeText.exactVersion
        : last === 'apiName'
          ? valueTypeText.kind + ' API 名'
          : (fields[last] ?? last)
      : last === 'implements'
        ? interfaceText.mappings
        : last === 'linkConstraints'
          ? interfaceText.links
          : last === 'extends'
            ? interfaceText.parents
            : (fields[last] ?? last);
  return (property ? property.displayName + ' · ' : '') + label;
}
