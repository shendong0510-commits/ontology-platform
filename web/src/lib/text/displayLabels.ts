import type { Asset } from '@/lib/model/bindingTypes';
import type { Resource } from '@/lib/model/types';

export function displayLabel(name: string, fallback: string): string {
  return (typeof name === 'string' ? name.trim() : '') || fallback;
}

export function resourceLabel(resource: { displayName: string; apiName: string }): string {
  return displayLabel(resource.displayName, resource.apiName);
}

export function assetLabel(asset: Pick<Asset, 'displayName' | 'assetId'>): string {
  // 默认分组 main 对业务没有意义，不显示。
  return displayLabel(asset.displayName.replace(/^main\./, ''), asset.assetId);
}

export function resourceDescription(description: string): string {
  return typeof description === 'string' ? description.trim() : '';
}

export function propertyLabel(type: Resource | undefined, name: string): string {
  const property = type?.properties?.find(prop => prop.apiName === name);
  return property ? resourceLabel(property) : name;
}
