import { prefix, request } from './api';
import type { AggregateOptions, MetricSelection } from '@/lib/model/aggregateModel';
import type { RelationRead } from './functionsApi';
import type { Resource } from '@/lib/model/types';

export interface ObjectIdentity {
  objectTypeRid: string;
  objectType: string;
  primaryKey: string | number;
}
export interface PublishedReadContext {
  version: string;
  builtAt: string;
  sourceObservedAt: string;
  asOf: string | null;
  refreshing?: boolean;
  refreshStartedAt?: string;
}
export interface ReadContext {
  asOf?: string | null;
  observedAt?: string;
  ontologyVersion: number;
  notice?: string;
  dependencyFingerprint?: string;
  asOfBasis?: string;
  sourceObservations?: {
    sourceRef: string;
    assetId?: string;
    sourceUpdatedAt?: string | null;
    asOf?: string | null;
    observedAt?: string;
  }[];
  assets?: { assetId?: string; schemaVersion?: number; dataVersion?: number }[];
  readModels?: PublishedReadContext[];
  candidatePreview?: { changeSetId: string; revision: number; candidateHash: string; runtimeMode: 'transient' };
}
/** 属性值的出处。source 为胜出的来源列（值可为空），edit 为对象编辑，derived 为读时计算。 */
export interface PropertySource {
  kind: 'source' | 'edit' | 'derived' | 'noSourceValue' | 'unmapped';
  sourceRef?: string;
  assetId?: string;
  column?: string;
}
/** 派生属性的读取结果；失败时值不在 properties 里，原因在 error。 */
export interface DerivedValue {
  status: 'computed' | 'error';
  value?: unknown;
  implementation?: {
    apiName: string;
    signatureVersion: string;
    implementationVersion: string;
    digest?: string;
    trustedImplementation?: { id: string; digest: string } | null;
  };
  computedAt?: string;
  inputs?: { parameters: Record<string, unknown>; properties: Record<string, unknown> };
  relationReads?: RelationRead[];
  error?: { code: string; message: string };
}
export interface ObjectRecord extends ObjectIdentity {
  title: string | number;
  properties: Record<string, unknown>;
  derived?: Record<string, DerivedValue>;
  links: { linkTypeRid: string; linkType: string; apiName: string; target: string }[];
  /** 经中间对象关联时，承载这条关系的中间对象。 */
  backingObjectRefs?: { objectType: string; primaryKey: string | number }[];
  sourceState: { state: string; bindingRid?: string; bindingVersion?: number };
  provenance?: { assetId?: string; propertySources?: Record<string, PropertySource> };
  readContext?: ReadContext;
}
export interface ObjectPage {
  items: ObjectRecord[];
  total: number;
  nextCursor: string | null;
  sourceState: ObjectRecord['sourceState'];
  readContext: ReadContext;
}
export interface SkippedSide {
  sourceType: string;
  apiName: string;
  target: string;
  state: string;
  code: string;
  bindingTarget: string;
}
export interface NeighborPage {
  nodes: ObjectRecord[];
  edges: { source: ObjectIdentity; target: ObjectIdentity; linkTypeRid: string }[];
  truncated: boolean;
  nodeLimit: number;
  depth: number;
  readContext: ReadContext;
  skippedCount?: number;
  skippedSides?: SkippedSide[];
}
export interface SearchQuery {
  filter?: unknown;
  sort?: { property: string; direction: 'asc' | 'desc' }[];
  select?: string[];
  pageSize: number;
  cursor?: string;
}
export type AggregateScalar = string | number | boolean;
export interface AggregateField {
  property: string;
  valueType: PropertyBase;
}
export interface AggregateMetric extends MetricSelection {
  valueType: PropertyBase;
  precision?: number;
  rounding?: 'halfEven';
}
type PropertyBase = NonNullable<Resource['properties']>[number]['dataType']['base'];
export interface AggregateGroup {
  key: AggregateScalar[];
  objectCount: number;
  values: (AggregateScalar | null)[];
}
export interface AggregateData {
  groupBy: AggregateField[];
  metrics: AggregateMetric[];
  groups: AggregateGroup[];
  matchedCount: number;
  excludedNullCount: number;
  readContext: ReadContext;
}

// 浏览器按当前身份读取可见的元数据和实例。查询所需权限来自同一会话。
export function createExplorerReader(profile: string, token: string, operations: string[]) {
  const base = prefix(profile) + '/objects/';
  const path = (type: string, pk?: string | number) =>
    base + encodeURIComponent(type) + (pk === undefined ? '' : '/' + encodeURIComponent(String(pk)));
  return {
    canRead: operations.includes('instances:read'),
    canSeeSources: operations.includes('assets:read'),
    canRepair: ['assets:read', 'models:read'].every(cap => operations.includes(cap)),
    search: async (type: string, query: SearchQuery, signal?: AbortSignal) =>
      (await request<ObjectPage>(path(type) + '/search', token, 'POST', query, signal)).data,
    aggregate: async (type: string, query: AggregateOptions & { filter?: unknown }, signal?: AbortSignal) =>
      (await request<AggregateData>(path(type) + '/aggregate', token, 'POST', query, signal)).data,
    one: async (type: string, pk: string | number, signal?: AbortSignal) =>
      (await request<ObjectRecord>(path(type, pk), token, 'GET', undefined, signal)).data,
    links: async (type: string, pk: string | number, side: string, cursor?: string, signal?: AbortSignal) => {
      const params = new URLSearchParams({ pageSize: '5', ...(cursor ? { cursor } : {}) });
      return (
        await request<ObjectPage>(
          path(type, pk) + '/links/' + encodeURIComponent(side) + '?' + params,
          token,
          'GET',
          undefined,
          signal,
        )
      ).data;
    },
    neighbors: async (type: string, pk: string | number, depth: number, signal?: AbortSignal) =>
      (
        await request<NeighborPage>(
          path(type, pk) + '/neighbors?' + new URLSearchParams({ depth: String(depth), nodeLimit: '30' }),
          token,
          'GET',
          undefined,
          signal,
        )
      ).data,
  };
}
export type ExplorerReader = ReturnType<typeof createExplorerReader>;
export interface ExplorerMetadata {
  resources: Resource[];
}
