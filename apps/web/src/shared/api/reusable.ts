// 可复用定义（接口、共享属性、值类型）、引用/影响清单与跨定义搜索 API 适配层。
import type { QueryClient } from '@tanstack/react-query';
import {
  CHANGES_DRAFTS_API_PREFIX,
  DEFINITION_RESOURCES,
  DEFINITIONS_API_PREFIX,
  formatDefinitionRevisionEtag,
  type SaveObjectDraftPrecondition,
} from './definitions';
import type {
  AllowedValues,
  DefinitionHit,
  DefinitionHits,
  DefinitionLabels,
  DefinitionStatus,
  DefinitionVisibility,
  DraftFinding,
  InterfaceDraft,
  InterfaceMapping,
  InterfaceProperty,
  PropertyBaseType,
  PropertyConstraints,
  PropertyRole,
  ReusableDetail,
  ReusableDraft,
  ReusableDraftReceipt,
  ReusableFields,
  ReusableManual,
  SavedReusableDraft,
  SharedPropertyDraft,
  ValueRange,
  ValueTypeDraft,
} from './generated/types.gen';
import { LINK_RESOURCES } from './links';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';

export type {
  AllowedValues,
  DefinitionHit,
  DefinitionHits,
  DefinitionLabels,
  DefinitionStatus,
  DefinitionVisibility,
  DraftFinding,
  InterfaceDraft,
  InterfaceMapping,
  InterfaceProperty,
  PropertyBaseType,
  PropertyConstraints,
  PropertyRole,
  ReusableDetail,
  ReusableDraft,
  ReusableDraftReceipt,
  ReusableFields,
  ReusableManual,
  SavedReusableDraft,
  SharedPropertyDraft,
  ValueRange,
  ValueTypeDraft,
};

export type ReusableKind = 'interface' | 'sharedProperty' | 'valueType';
export type SearchableDefinitionKind = DefinitionHit['kind'];

export const REUSABLE_RESOURCES = {
  list: 'reusable:list',
  detail: 'reusable:detail',
  uses: 'reusable:uses',
  search: 'definitions:search',
} as const;

export interface ReusableQueryKeyOptions {
  /** 当前工作台所选域值（具体域 ID、__all__ 或 null），用于隔离缓存作用域。 */
  domainScope: string | null;
}

export interface ListReusableParams {
  kind: ReusableKind;
  change?: string | null;
  domainId?: string | null;
  /** 主标签或辅助标签；空字符串 "" 表示仅筛选未分组，省略或 null 不筛选。 */
  label?: string | null;
  status?: DefinitionStatus | null;
  q?: string | null;
  pageSize?: number;
  cursor?: string | null;
}

export interface SearchDefinitionsParams {
  change?: string | null;
  kind?: SearchableDefinitionKind | null;
  domainId?: string | null;
  /** 主标签或辅助标签；空字符串 "" 表示仅筛选未分组，省略或 null 不筛选。 */
  label?: string | null;
  status?: DefinitionStatus | null;
  q?: string | null;
  pageSize?: number;
  cursor?: string | null;
}

export interface GetReusableOptions {
  change?: string | null;
  signal?: AbortSignal;
}

export interface ReusableDetailRecord {
  data: ReusableDetail;
  /** 本单已保存草稿的单项强 ETag；已发布项尚无本单草稿时为 null。 */
  etag: string | null;
}

export interface ListDefinitionUsesParams {
  change?: string | null;
  view?: 'direct' | 'impact';
  pageSize?: number;
  cursor?: string | null;
}

export interface CreateReusableDraftOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface SaveReusableDraftOptions {
  precondition: SaveObjectDraftPrecondition;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ReusableDraftSaveResult {
  receipt: ReusableDraftReceipt;
  etag: string;
  idempotentReplayed: boolean;
}

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function buildDefinitionUrl(
  pathname: string,
  params: Record<string, string | number | undefined | null>,
  label?: string | null,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) {
      continue;
    }
    const text = String(value);
    if (text.length === 0) {
      continue;
    }
    search.set(key, text);
  }
  // 显式保留空字符串 label=""，按契约仅筛选未分组定义
  if (label !== undefined && label !== null) {
    search.set('label', label);
  }
  const query = search.toString();
  return query ? `${pathname}?${query}` : pathname;
}

function normalizeHitsResponse(data: DefinitionHits | undefined): DefinitionHits {
  return {
    kind: 'definitions',
    changeId: data?.changeId,
    changeRevision: data?.changeRevision,
    items: Array.isArray(data?.items) ? data.items : [],
    next: data?.next?.trim() || undefined,
  };
}

/** 生成可复用定义分页列表缓存键。 */
export function buildReusableListQueryKey(
  scope: QueryKeyScope,
  params: {
    kind: ReusableKind;
    changeId: string | null;
    domainId: string | null;
    label?: string | null;
    status?: DefinitionStatus | null;
    q: string;
    cursor: string | null;
    pageSize: number;
  },
  options: ReusableQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    REUSABLE_RESOURCES.list,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      kind: params.kind,
      changeId: params.changeId,
      domainId: params.domainId,
      label: params.label ?? null,
      status: params.status ?? null,
      q: params.q.trim() || null,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

/** 生成单条可复用定义详情缓存键（区分改动单视图与已发布基线视图）。 */
export function buildReusableDetailQueryKey(
  scope: QueryKeyScope,
  id: string,
  changeId: string | null,
  options: ReusableQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    REUSABLE_RESOURCES.detail,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: changeId,
    },
    {
      id,
      changeId,
    },
  );
}

/** 生成可复用定义的使用位置（direct）或改动影响范围（impact）缓存键。 */
export function buildReusableUsesQueryKey(
  scope: QueryKeyScope,
  id: string,
  params: {
    changeId: string | null;
    view: 'direct' | 'impact';
    cursor: string | null;
    pageSize: number;
  },
  options: ReusableQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    REUSABLE_RESOURCES.uses,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      id,
      changeId: params.changeId,
      view: params.view,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

/** 生成 Ctrl K 跨定义搜索缓存键。 */
export function buildDefinitionSearchQueryKey(
  scope: QueryKeyScope,
  params: {
    changeId: string | null;
    kind: SearchableDefinitionKind | null;
    domainId: string | null;
    label: string | null;
    q: string;
    cursor: string | null;
    pageSize: number;
  },
  options: ReusableQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    REUSABLE_RESOURCES.search,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      changeId: params.changeId,
      kind: params.kind,
      domainId: params.domainId,
      label: params.label,
      q: params.q.trim() || null,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

/** 分页查询接口、共享属性或值类型定义列表。 */
export async function listReusableDefinitions(
  requestClient: RequestClient,
  params: ListReusableParams,
  signal?: AbortSignal,
): Promise<DefinitionHits> {
  const url = buildDefinitionUrl(
    DEFINITIONS_API_PREFIX,
    {
      kind: params.kind,
      change: normalizeOptionalString(params.change),
      domainId: normalizeOptionalString(params.domainId),
      status: normalizeOptionalString(params.status),
      q: normalizeOptionalString(params.q),
      pageSize: params.pageSize,
      cursor: normalizeOptionalString(params.cursor),
    },
    params.label,
  );
  const response = await requestClient.get<DefinitionHits>(url, { signal });
  return normalizeHitsResponse(response.data);
}

/** 跨种类搜索当前身份可见的定义（支持按域、种类、标签与关键字筛选）。 */
export async function searchDefinitions(
  requestClient: RequestClient,
  params: SearchDefinitionsParams = {},
  signal?: AbortSignal,
): Promise<DefinitionHits> {
  const url = buildDefinitionUrl(
    `${DEFINITIONS_API_PREFIX}/search`,
    {
      change: normalizeOptionalString(params.change),
      kind: normalizeOptionalString(params.kind),
      domainId: normalizeOptionalString(params.domainId),
      status: normalizeOptionalString(params.status),
      q: normalizeOptionalString(params.q),
      pageSize: params.pageSize,
      cursor: normalizeOptionalString(params.cursor),
    },
    params.label,
  );
  const response = await requestClient.get<DefinitionHits>(url, { signal });
  return normalizeHitsResponse(response.data);
}

/** 读取单条可复用定义详情（不传 change 时读取已发布基线，供与草稿对照）。 */
export async function getReusableDefinition(
  requestClient: RequestClient,
  id: string,
  options: GetReusableOptions = {},
): Promise<ReusableDetailRecord> {
  const url = buildDefinitionUrl(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(id)}`, {
    change: normalizeOptionalString(options.change),
  });
  const response = await requestClient.get<ReusableDetail>(url, {
    signal: options.signal,
  });
  const etag =
    response.meta.etag ??
    (typeof response.data?.revision === 'number'
      ? formatDefinitionRevisionEtag(response.data.revision)
      : null);
  return {
    data: response.data,
    etag,
  };
}

/** 分页查询指定定义的使用位置（direct）或包含间接受影响与已解除项的影响范围（impact）。 */
export async function listDefinitionUses(
  requestClient: RequestClient,
  id: string,
  params: ListDefinitionUsesParams = {},
  signal?: AbortSignal,
): Promise<DefinitionHits> {
  const url = buildDefinitionUrl(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(id)}/uses`, {
    change: normalizeOptionalString(params.change),
    view: params.view ?? 'direct',
    pageSize: params.pageSize,
    cursor: normalizeOptionalString(params.cursor),
  });
  const response = await requestClient.get<DefinitionHits>(url, { signal });
  return normalizeHitsResponse(response.data);
}

/** 在当前改动单中新建可复用定义草稿（不传 stableId；新建接口属性亦不传 stableId）。 */
export async function createReusableDraft(
  requestClient: RequestClient,
  changeId: string,
  document: ReusableDraft,
  options: CreateReusableDraftOptions = {},
): Promise<ReusableDraftSaveResult> {
  const response = await requestClient.post<ReusableDraftReceipt>(
    `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/drafts`,
    document,
    {
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatDefinitionRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 条件保存已有可复用定义草稿：首改已发布传 first-draft（If-None-Match: *），续改传 existing-draft（If-Match）。 */
export async function saveReusableDraft(
  requestClient: RequestClient,
  changeId: string,
  stableId: string,
  document: ReusableDraft,
  options: SaveReusableDraftOptions,
): Promise<ReusableDraftSaveResult> {
  const url = `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/drafts/${encodeURIComponent(stableId)}`;
  const { precondition } = options;
  const response = await requestClient.put<ReusableDraftReceipt>(url, document, {
    idempotencyKey: options.idempotencyKey,
    precondition:
      precondition.kind === 'first-draft'
        ? { kind: 'none' }
        : { kind: 'existing-resource', etag: precondition.etag },
    headers: precondition.kind === 'first-draft' ? { 'If-None-Match': '*' } : undefined,
    signal: options.signal,
  });
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatDefinitionRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

function matchesMemberReleaseChange(
  keyScope: unknown,
  target: QueryKeyScope,
  changeId: string,
): boolean {
  if (!keyScope || typeof keyScope !== 'object') {
    return false;
  }
  const candidate = keyScope as Partial<QueryKeyScope>;
  return (
    candidate.memberId === target.memberId &&
    candidate.authzGeneration === target.authzGeneration &&
    candidate.release === target.release &&
    candidate.changeSetId === changeId
  );
}

/**
 * 保存可复用定义后，同步失效同身份/发布/改动单下的可复用定义、对象详情与列表、搜索及影响清单缓存，
 * 确保共享属性或值类型改动后，重开或切回使用方对象立即反映展开后的最新继承内容。
 */
export async function invalidateReusableQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeId: string,
): Promise<void> {
  await queryClient.invalidateQueries({
    predicate: (query) => {
      const [resource, keyScope] = query.queryKey;
      if (
        resource !== REUSABLE_RESOURCES.list &&
        resource !== REUSABLE_RESOURCES.detail &&
        resource !== REUSABLE_RESOURCES.uses &&
        resource !== REUSABLE_RESOURCES.search &&
        resource !== DEFINITION_RESOURCES.list &&
        resource !== DEFINITION_RESOURCES.detail &&
        resource !== DEFINITION_RESOURCES.nameCheck &&
        resource !== LINK_RESOURCES.list &&
        resource !== LINK_RESOURCES.detail
      ) {
        return false;
      }
      return matchesMemberReleaseChange(keyScope, scope, changeId);
    },
  });
}
