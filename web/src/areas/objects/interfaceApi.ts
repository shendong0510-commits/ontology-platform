import { prefix, request } from '@/lib/api/api';
import type { ObjectRecord, ReadContext, SearchQuery } from '@/lib/api/explorerApi';
import type { InterfaceDefinition, InterfaceLinkConstraint, InterfaceProperty } from '@/lib/model/types';

export interface InterfaceMember {
  rid: string;
  apiName: string;
  displayName: string;
  version: number;
  propertyMapping?: Record<string, string>;
  linkMapping?: Record<
    string,
    {
      apiName: string;
      linkTypeRid: string;
      linkType: string;
      side: 'sourceToTarget' | 'targetToSource';
      target: string;
    }
  >;
}
export interface InterfaceMetadata {
  definition: InterfaceDefinition;
  properties: InterfaceProperty[];
  linkConstraints: InterfaceLinkConstraint[];
  implementations: InterfaceMember[];
}
export interface InterfaceObject extends Omit<ObjectRecord, 'links'> {
  objectRef: { objectType: string; primaryKey: string | number; href: string };
}
export interface InterfacePage {
  interfaceType: string;
  interfaceVersion: number;
  items: InterfaceObject[];
  total: number;
  nextCursor: string | null;
  pageSize: number;
  readContext: ReadContext;
}
export async function interfaceMetadata(profile: string, token: string, name: string, signal?: AbortSignal) {
  return (
    await request<InterfaceMetadata>(
      prefix(profile) + '/metadata/interfaces/' + encodeURIComponent(name),
      token,
      'GET',
      undefined,
      signal,
    )
  ).data;
}
export async function searchInterface(
  profile: string,
  token: string,
  name: string,
  query: SearchQuery,
  signal?: AbortSignal,
) {
  return (
    await request<InterfacePage>(
      prefix(profile) + '/interfaces/' + encodeURIComponent(name) + '/search',
      token,
      'POST',
      query,
      signal,
    )
  ).data;
}
