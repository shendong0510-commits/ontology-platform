// 链接类型与关系抽样 API 适配层：封装列表、按对象筛选、详情、抽样、草稿新建/条件保存与缓存作用域同步。
import type { QueryClient } from '@tanstack/react-query';
import {
  CHANGES_DRAFTS_API_PREFIX,
  checkDefinitionName,
  type CheckDefinitionNameParams,
  DEFINITION_RESOURCES,
  DEFINITIONS_API_PREFIX,
  formatDefinitionRevisionEtag,
  MODELING_API_PREFIX,
  type SaveObjectDraftPrecondition,
} from './definitions';
import type {
  AttributionBasis,
  AttributionDetail,
  ColumnBinding,
  DefinitionHit,
  DefinitionLabels,
  DefinitionNameCheck,
  DefinitionStatus,
  DefinitionVisibility,
  DraftFinding,
  ForeignKeySource,
  JoinTableSource,
  LinkCardinality,
  LinkDetail,
  LinkDraft,
  LinkDraftReceipt,
  LinkEnd,
  LinkEnds,
  LinkFields,
  LinkPage,
  LinkSample,
  LinkSampleRequest,
  LinkSideSample,
  LinkSource,
  LinkSummary,
  SavedAttributionDraft,
  SavedLinkDraft,
  TableBinding,
  ViaObjectSource,
} from './generated/types.gen';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';

export type {
  AttributionBasis,
  AttributionDetail,
  ColumnBinding,
  DefinitionHit,
  DefinitionLabels,
  DefinitionNameCheck,
  DefinitionStatus,
  DefinitionVisibility,
  DraftFinding,
  ForeignKeySource,
  JoinTableSource,
  LinkCardinality,
  LinkDetail,
  LinkDraft,
  LinkDraftReceipt,
  LinkEnd,
  LinkEnds,
  LinkFields,
  LinkPage,
  LinkSample,
  LinkSampleRequest,
  LinkSideSample,
  LinkSource,
  LinkSummary,
  SavedAttributionDraft,
  SavedLinkDraft,
  TableBinding,
  ViaObjectSource,
};

export const LINK_RESOURCES = {
  list: 'links:list',
  objectLinks: 'links:object',
  detail: 'links:detail',
  attributionCandidates: 'links:attribution-candidates',
  attributionDetail: 'links:attribution-detail',
  sample: 'modeling:link-sample',
} as const;

export interface LinkQueryKeyOptions {
  /** 当前工作台所选域值（具体域 ID、__all__ 或 null），用于隔离全部域与具体域缓存。 */
  domainScope: string | null;
}

export interface ListLinksParams {
  change?: string | null;
  objectType?: string | null;
  domainId?: string | null;
  /** 主标签或辅助标签；传空字符串 "" 表示仅筛选未分组链接。 */
  label?: string | null;
  q?: string | null;
  pageSize?: number;
  cursor?: string | null;
}

export interface GetLinkOptions {
  change?: string | null;
  signal?: AbortSignal;
}

export interface LinkDetailRecord {
  data: LinkDetail;
  /** 本单已保存草稿的单项强 ETag；已发布链接尚无本单草稿时为 null。 */
  etag: string | null;
}

export interface CreateLinkDraftOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface SaveLinkDraftOptions {
  precondition: SaveObjectDraftPrecondition;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface LinkDraftSaveResult {
  receipt: LinkDraftReceipt;
  /** 单项最新强 ETag，仅用于该链接的后续 If-Match 条件保存。 */
  etag: string;
  idempotentReplayed: boolean;
}

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function buildUrlWithQuery(
  pathname: string,
  params: Record<string, string | number | undefined | null>,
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
  const query = search.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/** 生成链接类型列表分页缓存键，严格绑定成员、授权代次、域视图、发布号、改动单与筛选条件。 */
export function buildLinksListQueryKey(
  scope: QueryKeyScope,
  params: {
    changeId: string | null;
    domainId: string | null;
    objectType?: string | null;
    label?: string | null;
    q: string;
    cursor: string | null;
    pageSize: number;
  },
  options: LinkQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    LINK_RESOURCES.list,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      changeId: params.changeId,
      domainId: params.domainId,
      objectType: params.objectType ?? null,
      label: params.label ?? null,
      q: params.q.trim() || null,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

/** 生成按对象类型查看关联关系的缓存键，用于对象详情“关系”页签与经中间对象路径候选。 */
export function buildObjectLinksQueryKey(
  scope: QueryKeyScope,
  params: {
    objectType: string;
    changeId: string | null;
    cursor: string | null;
    pageSize: number;
  },
  options: LinkQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    LINK_RESOURCES.objectLinks,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      objectType: params.objectType,
      changeId: params.changeId,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

function isAttributionDetailResponse(value: unknown): value is AttributionDetail {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Partial<AttributionDetail>;
  return (
    candidate.model === true &&
    candidate.document?.kind === 'function' &&
    candidate.document.implementation?.kind === 'attribution' &&
    Boolean(candidate.document.stableId)
  );
}

/** 生成链接编辑器分摊规则无限分页缓存键，与普通规则列表查询键隔离并严格绑定权限作用域。 */
export function buildLinkAttributionCandidatesQueryKey(
  scope: QueryKeyScope,
  changeId: string | null,
  options: LinkQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    LINK_RESOURCES.attributionCandidates,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: changeId,
    },
    { changeId },
  );
}

/** 生成链接所引用分摊规则单条详情缓存键，严格隔离身份、授权代次、域视图、发布号与改动单。 */
export function buildLinkAttributionDetailQueryKey(
  scope: QueryKeyScope,
  id: string,
  changeId: string | null,
  options: LinkQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    LINK_RESOURCES.attributionDetail,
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

/** 按稳定标识读取单条受权分摊规则详情；非建模视图或非分摊规则时返回 null。 */
export async function getLinkAttributionRule(
  requestClient: RequestClient,
  id: string,
  options: GetLinkOptions = {},
): Promise<AttributionDetail | null> {
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(id)}`, {
    change: normalizeOptionalString(options.change),
  });
  const response = await requestClient.get<unknown>(url, {
    signal: options.signal,
  });
  return isAttributionDetailResponse(response.data) ? response.data : null;
}

/** 生成单条链接详情缓存键。 */
export function buildLinkDetailQueryKey(
  scope: QueryKeyScope,
  id: string,
  changeId: string | null,
  options: LinkQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    LINK_RESOURCES.detail,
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

/** 分页查询可见链接类型列表；支持按改动单、域、任一端对象类型、标签与关键字筛选。 */
export async function listLinks(
  requestClient: RequestClient,
  params: ListLinksParams = {},
  signal?: AbortSignal,
): Promise<LinkPage> {
  const baseUrl = buildUrlWithQuery(DEFINITIONS_API_PREFIX, {
    kind: 'linkType',
    change: normalizeOptionalString(params.change),
    objectType: normalizeOptionalString(params.objectType),
    domainId: normalizeOptionalString(params.domainId),
    q: normalizeOptionalString(params.q),
    pageSize: params.pageSize,
    cursor: normalizeOptionalString(params.cursor),
  });
  let url = baseUrl;
  if (params.label !== undefined && params.label !== null) {
    const sep = url.includes('?') ? '&' : '?';
    url = `${url}${sep}label=${encodeURIComponent(params.label)}`;
  }
  const response = await requestClient.get<LinkPage>(url, { signal });
  return {
    kind: 'linkType',
    changeId: response.data?.changeId,
    changeRevision: response.data?.changeRevision,
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 读取单条链接类型详情及单项强 ETag（已发布项无本单草稿时 etag 为 null）。 */
export async function getLink(
  requestClient: RequestClient,
  id: string,
  options: GetLinkOptions = {},
): Promise<LinkDetailRecord> {
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(id)}`, {
    change: normalizeOptionalString(options.change),
  });
  const response = await requestClient.get<LinkDetail>(url, {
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

/** 只读 POST：按当前改动单与有效选择执行链接抽样，只回计数、样本快照与提示，不落库。 */
export async function sampleLink(
  requestClient: RequestClient,
  request: LinkSampleRequest,
  signal?: AbortSignal,
): Promise<LinkSample> {
  const response = await requestClient.post<LinkSample>(
    `${MODELING_API_PREFIX}/link-samples`,
    request,
    { idempotent: false, signal },
  );
  return {
    changeId: response.data.changeId,
    changeRevision: response.data.changeRevision,
    samples: Array.isArray(response.data.samples) ? response.data.samples : [],
    both: response.data.both,
  };
}

/** 检查链接顶层 API 名或指定对象端下的链接端 API 名（与该对象属性共空间）。 */
export async function checkLinkName(
  requestClient: RequestClient,
  params: CheckDefinitionNameParams,
  signal?: AbortSignal,
): Promise<DefinitionNameCheck> {
  return checkDefinitionName(requestClient, params, signal);
}

/** 在当前改动单中新建链接类型草稿（不传 stableId）。 */
export async function createLinkDraft(
  requestClient: RequestClient,
  changeId: string,
  document: LinkDraft,
  options: CreateLinkDraftOptions = {},
): Promise<LinkDraftSaveResult> {
  const response = await requestClient.post<LinkDraftReceipt>(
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

/**
 * 按单项条件保存已有链接类型草稿：
 * - 首次在本单修改已发布链接时传 first-draft（If-None-Match: *）
 * - 修改本单已有链接草稿时传 existing-draft（If-Match: 单项强 ETag）
 */
export async function saveLinkDraft(
  requestClient: RequestClient,
  changeId: string,
  stableId: string,
  document: LinkDraft,
  options: SaveLinkDraftOptions,
): Promise<LinkDraftSaveResult> {
  const url = `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/drafts/${encodeURIComponent(stableId)}`;
  const { precondition } = options;
  const response = await requestClient.put<LinkDraftReceipt>(url, document, {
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

function matchesMemberReleaseScope(
  keyScope: unknown,
  target: QueryKeyScope,
  changeId: string | null,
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

/** 保存链接草稿后同步失效同身份/发布/改动单下的链接列表、两端对象关系与详情缓存，确保两端与列表立即可见。 */
export async function invalidateLinkQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeId: string,
): Promise<void> {
  await queryClient.invalidateQueries({
    predicate: (query) => {
      const [resource, keyScope] = query.queryKey;
      if (
        resource !== LINK_RESOURCES.list &&
        resource !== LINK_RESOURCES.objectLinks &&
        resource !== LINK_RESOURCES.detail &&
        resource !== DEFINITION_RESOURCES.detail &&
        resource !== DEFINITION_RESOURCES.nameCheck
      ) {
        return false;
      }
      return matchesMemberReleaseScope(keyScope, scope, changeId);
    },
  });
}
