// 发布与发布历史 API 适配：封装整单发布、发布记录分页列表与单次发布详情，复核缓存隔离与失效刷新。
import type { QueryClient } from '@tanstack/react-query';
import { buildUrlWithQuery } from './accessApi';
import { CHANGES_API_PREFIX, type ConditionalChangeWriteOptions } from './changes';
import type {
  ChangeImpact,
  MergeReceipt,
  PublishChange,
  PublishReceipt,
  ReleaseDetail,
  ReleaseDifference,
  ReleasePage,
  ReleaseSummary,
  ReleaseVerification,
} from './generated';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';
import { invalidateReviewQueries } from './reviews';

export type {
  MergeReceipt,
  PublishChange,
  PublishReceipt,
  ReleaseDetail,
  ReleaseDifference,
  ReleasePage,
  ReleaseSummary,
  ReleaseVerification,
};

export const RELEASES_API_PREFIX = '/api/v1/releases';

export const RELEASE_RESOURCES = {
  list: 'releases:list',
  detail: 'releases:detail',
} as const;

export interface ListReleasesParams {
  functionId?: string;
  cursor?: string | null;
  pageSize?: number;
}

export interface InvalidateReleaseQueriesOptions {
  changeId?: string;
  release?: number;
}

export interface PublishChangeResult {
  receipt: PublishReceipt;
  /** 响应头 X-Release；首次发布为新发布号，幂等重放为首次发布时的原发布号。 */
  headerRelease: number | null;
  /** 服务端是否按幂等记录重放原发布回执。 */
  idempotentReplayed: boolean;
}

export interface ReleaseListResult {
  page: ReleasePage;
  /** 非历史列表响应头 X-Release 返回的请求开始时平台当前发布号，未返回时为 null。 */
  currentRelease: number | null;
}

export interface RollbackReleaseOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/** 规范化发布详情中的可见影响清单，保留 applications 明细以及 applicationCount/usageLast30Days 的 null 与 0 语义。 */
function normalizeReleaseImpact(impact: ChangeImpact): ChangeImpact {
  const applicationCount =
    typeof impact.applicationCount === 'number' && Number.isFinite(impact.applicationCount)
      ? impact.applicationCount
      : null;
  const normalized: ChangeImpact = {
    ...impact,
    definitions: Array.isArray(impact.definitions) ? impact.definitions : [],
    domains: Array.isArray(impact.domains) ? impact.domains : [],
    applicationCount,
    usageLast30Days: impact.usageLast30Days ?? null,
  };
  if (applicationCount === null || !Array.isArray(impact.applications)) {
    delete normalized.applications;
  }
  return normalized;
}

/** 生成发布记录倒序分页缓存键：独立于当前工作草稿，按成员、授权代次、当前域与游标隔离。 */
export function buildReleasesListQueryKey(
  scope: QueryKeyScope,
  params: ListReleasesParams,
  domainScope?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    RELEASE_RESOURCES.list,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: null,
    },
    {
      ...(params.functionId ? { functionId: params.functionId } : {}),
      cursor: params.cursor?.trim() || null,
      pageSize: params.pageSize ?? null,
    },
  );
}

/** 生成单次发布详情缓存键：绑定正整数发布号并按当前身份、授权代次与域隔离，不混用当前工作草稿。 */
export function buildReleaseDetailQueryKey(
  scope: QueryKeyScope,
  release: number,
  domainScope?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    RELEASE_RESOURCES.detail,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: null,
    },
    { release },
  );
}

/** 原子发布整张已批准的改动单，同时返回响应头中的发布号与幂等重放标记。 */
export async function publishChangeWithMeta(
  requestClient: RequestClient,
  changeId: string,
  input: PublishChange,
  options: ConditionalChangeWriteOptions,
): Promise<PublishChangeResult> {
  const response = await requestClient.post<PublishReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/publish`,
    { runId: input.runId },
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    headerRelease: response.meta.release,
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 原子发布整张已批准的改动单；携整单强 ETag（If-Match）、CSRF 与幂等键，返回新发布号与实际采用的检查运行号。 */
export async function publishChange(
  requestClient: RequestClient,
  changeId: string,
  input: PublishChange,
  options: ConditionalChangeWriteOptions,
): Promise<PublishReceipt> {
  const result = await publishChangeWithMeta(requestClient, changeId, input, options);
  return result.receipt;
}

function normalizeReleasePage(data: ReleasePage | undefined): ReleasePage {
  const rawItems = Array.isArray(data?.items) ? data.items : [];
  return {
    items: rawItems.filter(
      (item) =>
        typeof item.release === 'number' && Number.isSafeInteger(item.release) && item.release >= 1,
    ),
    next: data?.next?.trim() || undefined,
  };
}

function normalizeReleaseDetail(data: ReleaseDetail): ReleaseDetail {
  return {
    ...data,
    directReason: data.directReason ?? null,
    tasks: Array.isArray(data.tasks) ? data.tasks : [],
    items: Array.isArray(data.items) ? data.items : [],
    verification: {
      ...data.verification,
      checks: Array.isArray(data.verification?.checks) ? data.verification.checks : [],
    },
    impact: normalizeReleaseImpact(data.impact),
  };
}

/** 按发布号倒序分页读取当前成员有权查看的发布记录，同时返回响应头中的实时当前发布号。 */
export async function listReleasesWithMeta(
  requestClient: RequestClient,
  params: ListReleasesParams = {},
  signal?: AbortSignal,
): Promise<ReleaseListResult> {
  const url = buildUrlWithQuery(RELEASES_API_PREFIX, {
    functionId: params.functionId,
    cursor: params.cursor?.trim() || undefined,
    pageSize: params.pageSize,
  });
  const response = await requestClient.get<ReleasePage>(url, { signal });
  return {
    page: normalizeReleasePage(response.data),
    currentRelease: response.meta.release,
  };
}

/** 按发布号倒序分页读取当前成员有权查看的发布记录，过滤非正整数的无效发布号。 */
export async function listReleases(
  requestClient: RequestClient,
  params: ListReleasesParams = {},
  signal?: AbortSignal,
): Promise<ReleasePage> {
  const result = await listReleasesWithMeta(requestClient, params, signal);
  return result.page;
}

/**
 * 按正整数发布号读取单次发布详情：含发布记录、锁内核对依据、审批意见、相对前一发布差异与可见影响。
 * 按基础规格，按发布号读取的响应头 X-Release 为所请求的历史发布号，不可当作平台最新发布号。
 */
export async function getRelease(
  requestClient: RequestClient,
  release: number,
  signal?: AbortSignal,
): Promise<ReleaseDetail> {
  const response = await requestClient.get<ReleaseDetail>(
    `${RELEASES_API_PREFIX}/${encodeURIComponent(String(release))}`,
    { signal },
  );
  return normalizeReleaseDetail(response.data);
}

/**
 * 反转指定不可变历史发布的直接改动并创建新草稿改动单：不带 If-Match，携 CSRF 与幂等键。
 * 回退仅生成草稿，不会立即生效，也不会推进平台当前发布号。
 */
export async function rollbackRelease(
  requestClient: RequestClient,
  release: number,
  options: RollbackReleaseOptions = {},
): Promise<MergeReceipt> {
  const response = await requestClient.post<MergeReceipt>(
    `${RELEASES_API_PREFIX}/${encodeURIComponent(String(release))}/rollback`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    },
  );
  return response.data;
}

function matchesMemberScope(keyScope: unknown, target: QueryKeyScope): boolean {
  if (!keyScope || typeof keyScope !== 'object') {
    return false;
  }
  const candidate = keyScope as Partial<QueryKeyScope>;
  return (
    candidate.memberId === target.memberId &&
    candidate.authzGeneration === target.authzGeneration
  );
}

/** 发布成功后统一刷新发布记录、发布详情以及关联改动单摘要/列表/详情缓存，不影响其他成员或工作单。 */
export async function invalidateReleaseQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  options: InvalidateReleaseQueriesOptions = {},
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({
      predicate: (query) => {
        const [resource, keyScope, params] = query.queryKey;
        if (!matchesMemberScope(keyScope, scope)) {
          return false;
        }
        if (resource === RELEASE_RESOURCES.list) {
          return true;
        }
        if (resource === RELEASE_RESOURCES.detail) {
          if (
            options.release !== undefined &&
            params &&
            typeof params === 'object'
          ) {
            return (params as { release?: unknown }).release === options.release;
          }
          return true;
        }
        return false;
      },
    }),
    invalidateReviewQueries(queryClient, scope, {
      changeId: options.changeId,
      includeList: true,
      includeDetail: true,
      includeSummary: true,
      includePendingTasks: true,
      includeImpact: true,
      includeSubmission: true,
      includeChangeTasks: true,
    }),
  ]);
}
