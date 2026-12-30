// 类型图 API 适配层：封装 GET /api/v1/graph 查询、PUT /api/v1/graph/layouts 条件写入与作用域缓存同步。
import type { QueryClient } from '@tanstack/react-query';
import type {
  DefinitionHit,
  DefinitionLabels,
  DefinitionStatus,
  GraphEdge,
  GraphGroup,
  GraphLayoutReceipt,
  GraphLayoutUpdate,
  GraphPosition,
  LinkCardinality,
  LinkSummary,
  TypeGraph,
} from './generated/types.gen';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';

export type {
  DefinitionHit,
  DefinitionLabels,
  DefinitionStatus,
  GraphEdge,
  GraphGroup,
  GraphLayoutReceipt,
  GraphLayoutUpdate,
  GraphPosition,
  LinkCardinality,
  LinkSummary,
  TypeGraph,
};

export const TYPE_GRAPH_API_PATH = '/api/v1/graph';
export const TYPE_GRAPH_LAYOUTS_API_PREFIX = '/api/v1/graph/layouts';

export const TYPE_GRAPH_RESOURCES = {
  graph: 'type-graph:view',
} as const;

export type SaveGraphLayoutPrecondition =
  | { readonly kind: 'first-layout' }
  | { readonly kind: 'existing-layout'; readonly etag: string };

export interface SaveGraphLayoutParams {
  readonly domainId: string;
  /** 必须原样使用 GET /api/v1/graph 返回的 labelKey，不改写标签原文。 */
  readonly labelKey: string;
  readonly change?: string | null;
  readonly positions: readonly GraphPosition[];
  readonly precondition: SaveGraphLayoutPrecondition;
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
}

export interface SaveGraphLayoutResult {
  readonly receipt: GraphLayoutReceipt;
  readonly etag: string;
  readonly idempotentReplayed: boolean;
}

/** 构造类型图布局修订号对应的强 ETag。 */
export function formatGraphLayoutRevisionEtag(revision: number): string {
  return `"r${revision}"`;
}

/** 构造 PUT /api/v1/graph/layouts/{domain}/{label} 请求地址，原样编码 labelKey。 */
export function buildGraphLayoutUrl(
  domainId: string,
  labelKey: string,
  change?: string | null,
): string {
  const base = `${TYPE_GRAPH_LAYOUTS_API_PREFIX}/${encodeURIComponent(domainId)}/${encodeURIComponent(labelKey)}`;
  const normalizedChange = normalizeOptionalId(change);
  return normalizedChange ? `${base}?change=${encodeURIComponent(normalizedChange)}` : base;
}

export interface TypeGraphQueryKeyOptions {
  /** 当前工作台所选域值（具体域 ID、__all__ 或 null），用于严格隔离不同域视图缓存。 */
  domainScope: string | null;
}

export interface GetTypeGraphParams {
  /** 指定具体业务域；管理员在全部业务域视图下传 null/undefined。 */
  domainId?: string | null;
  /** 叠加查看的改动单 ID；查看已发布视图时传 null/undefined。 */
  change?: string | null;
  /**
   * 指定域下展开的主标签；空字符串 "" 表示“未分组”必须保留。
   * 与 focus 互斥：当 focus 有值时自动忽略 label。
   */
  label?: string | null;
  /** 聚焦对象的稳定 ID（只返回该对象及直接邻居），不能与 label 同时传入。 */
  focus?: string | null;
}

export interface TypeGraphRecord {
  readonly data: TypeGraph;
  /** 响应头中的强 ETag（未保存布局时为 null），供后续布局写入使用。 */
  readonly etag: string | null;
}

function normalizeOptionalId(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** 构造 GET /api/v1/graph 请求 URL：保留空字符串 label，强制 focus 与 label 互斥。 */
export function buildTypeGraphRequestUrl(params: GetTypeGraphParams): string {
  const search = new URLSearchParams();
  const domainId = normalizeOptionalId(params.domainId);
  const change = normalizeOptionalId(params.change);
  const focus = normalizeOptionalId(params.focus);

  if (change) {
    search.set('change', change);
  }
  if (domainId) {
    search.set('domainId', domainId);
  }
  if (focus) {
    search.set('focus', focus);
  } else if (params.label !== undefined && params.label !== null) {
    // 空字符串代表“未分组”，必须原样序列化为 label=
    search.set('label', params.label);
  }

  const query = search.toString();
  return query ? `${TYPE_GRAPH_API_PATH}?${query}` : TYPE_GRAPH_API_PATH;
}

/** 生成类型图查询缓存键：按成员、授权代次、工作台域、发布号、改动单与视图参数严格隔离。 */
export function buildTypeGraphQueryKey(
  scope: QueryKeyScope,
  params: {
    domainId: string | null;
    changeId: string | null;
    label?: string | null;
    focus?: string | null;
  },
  options: TypeGraphQueryKeyOptions,
): ScopedQueryKey {
  const normalizedFocus = normalizeOptionalId(params.focus) ?? null;
  const normalizedLabel =
    normalizedFocus !== null || params.label === undefined || params.label === null
      ? null
      : `label:${params.label}`;

  return buildQueryKey(
    TYPE_GRAPH_RESOURCES.graph,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      domainId: normalizeOptionalId(params.domainId) ?? null,
      changeId: normalizeOptionalId(params.changeId) ?? null,
      label: normalizedLabel,
      focus: normalizedFocus,
    },
  );
}

/** 读取当前可见范围的类型图投影数据，透传 AbortSignal 以避免切域、切单或快速筛选后晚到结果覆盖。 */
export async function getTypeGraph(
  requestClient: RequestClient,
  params: GetTypeGraphParams = {},
  signal?: AbortSignal,
): Promise<TypeGraphRecord> {
  const url = buildTypeGraphRequestUrl(params);
  const response = await requestClient.get<TypeGraph>(url, { signal });
  const raw = response.data;
  const data: TypeGraph = {
    domainId: raw?.domainId,
    changeId: raw?.changeId,
    changeRevision: raw?.changeRevision,
    nodes: Array.isArray(raw?.nodes) ? raw.nodes : [],
    groups: Array.isArray(raw?.groups) ? raw.groups : [],
    edges: Array.isArray(raw?.edges) ? raw.edges : [],
    labelKey: typeof raw?.labelKey === 'string' ? raw.labelKey : '',
    canSave: Boolean(raw?.canSave),
    revision: typeof raw?.revision === 'number' ? raw.revision : undefined,
    positions: Array.isArray(raw?.positions) ? raw.positions : [],
  };

  const etag =
    response.meta.etag ??
    (typeof data.revision === 'number' ? formatGraphLayoutRevisionEtag(data.revision) : null);

  return { data, etag };
}

/**
 * 按条件写入类型图布局（仅提交移动过的卡片坐标）：
 * - 首次保存传 first-layout（If-None-Match: *）；
 * - 已有修订传 existing-layout（If-Match: "rN"）；
 * - 响应丢失重试沿用同一幂等键与原正文。
 */
export async function saveGraphLayout(
  requestClient: RequestClient,
  params: SaveGraphLayoutParams,
): Promise<SaveGraphLayoutResult> {
  const url = buildGraphLayoutUrl(params.domainId, params.labelKey, params.change);
  const body: GraphLayoutUpdate = {
    positions: params.positions.map((pos) => ({
      id: pos.id,
      x: Math.round(pos.x),
      y: Math.round(pos.y),
    })),
  };

  const { precondition } = params;
  const response = await requestClient.put<GraphLayoutReceipt>(url, body, {
    idempotencyKey: params.idempotencyKey,
    precondition:
      precondition.kind === 'first-layout'
        ? { kind: 'none' }
        : { kind: 'existing-resource', etag: precondition.etag },
    headers: precondition.kind === 'first-layout' ? { 'If-None-Match': '*' } : undefined,
    signal: params.signal,
  });

  const revision = response.data.revision;
  return {
    receipt: { revision },
    etag: response.meta.etag ?? formatGraphLayoutRevisionEtag(revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 失效同身份、授权代次、发布与改动单下的类型图查询缓存。 */
export async function invalidateTypeGraphQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeId: string | null,
  refetchType: 'active' | 'none' = 'active',
): Promise<void> {
  await queryClient.invalidateQueries({
    refetchType,
    predicate: (query) => {
      const [resource, keyScope] = query.queryKey;
      if (resource !== TYPE_GRAPH_RESOURCES.graph || !keyScope || typeof keyScope !== 'object') {
        return false;
      }
      const candidate = keyScope as Partial<QueryKeyScope>;
      return (
        candidate.memberId === scope.memberId &&
        candidate.authzGeneration === scope.authzGeneration &&
        candidate.release === scope.release &&
        candidate.changeSetId === changeId
      );
    },
  });
}
