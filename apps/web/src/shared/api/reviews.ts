// 送审、审批与重开 API 适配：封装摘要、影响清单、送审版、任务列表、送审检查、提交审批、批准、驳回与重开接口。
import type { QueryClient } from '@tanstack/react-query';
import { buildUrlWithQuery } from './accessApi';
import {
  CHANGE_RESOURCES,
  CHANGES_API_PREFIX,
  type ConditionalChangeWriteOptions,
} from './changes';
import type {
  ApprovalTask,
  ApprovalTaskList,
  ApproveTask,
  ChangeCheckReceipt,
  ChangeImpact,
  ChangeReceipt,
  ChangeSummary,
  CheckRun,
  FindingCounts,
  HealthFinding,
  HealthReport,
  ImpactApplication,
  ImpactDefinition,
  ImpactDomain,
  PendingReview,
  PendingReviewPage,
  RejectTask,
  ReviewDecisionReceipt,
  ReviewFieldChange,
  ReviewSubmission,
  SubmissionItem,
  SubmissionReceipt,
  SubmitChange,
} from './generated';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';

export type {
  ApprovalTask,
  ApprovalTaskList,
  ApproveTask,
  ChangeCheckReceipt,
  ChangeImpact,
  ChangeReceipt,
  ChangeSummary,
  CheckRun,
  FindingCounts,
  HealthFinding,
  HealthReport,
  ImpactApplication,
  ImpactDefinition,
  ImpactDomain,
  PendingReview,
  PendingReviewPage,
  RejectTask,
  ReviewDecisionReceipt,
  ReviewFieldChange,
  ReviewSubmission,
  SubmissionItem,
  SubmissionReceipt,
  SubmitChange,
};

export const TASKS_API_PREFIX = '/api/v1/tasks';

export const REVIEW_RESOURCES = {
  summary: CHANGE_RESOURCES.summary,
  pendingTasks: CHANGE_RESOURCES.pendingTasks,
  impact: 'changes:impact',
  submission: 'changes:submission',
  changeTasks: 'changes:tasks',
  checkRun: 'checks:run',
} as const;

export interface ListPendingReviewsParams {
  cursor?: string | null;
  pageSize?: number;
}

export interface TaskDecisionWriteOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface InvalidateReviewQueriesOptions {
  changeId?: string;
  includeList?: boolean;
  includeDetail?: boolean;
  includeSummary?: boolean;
  includePendingTasks?: boolean;
  includeImpact?: boolean;
  includeSubmission?: boolean;
  includeChangeTasks?: boolean;
}

/** 构造健康检查报告链接：显式携带该运行所属改动单 change 与当前有效 domain，不混用其他活动单。 */
export function buildHealthRunHref(
  runId: string,
  changeId: string,
  selectedDomainValue: string | null,
): string {
  const query = new URLSearchParams();
  query.set('run', runId);
  query.set('change', changeId);
  if (selectedDomainValue) {
    query.set('domain', selectedDomainValue);
  }
  return `/health?${query.toString()}`;
}

/** 生成当前成员待处理改动单与审批任务摘要缓存键。 */
export function buildChangeSummaryQueryKey(
  scope: QueryKeyScope,
  domainScope?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    REVIEW_RESOURCES.summary,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: null,
    },
    null,
  );
}

/** 生成草稿影响清单缓存键，绑定改动单整单修订号以便保存后即时更新。 */
export function buildChangeImpactQueryKey(
  scope: QueryKeyScope,
  changeId: string,
  revision: number,
  domainScope?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    REVIEW_RESOURCES.impact,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: changeId,
    },
    { changeId, revision },
  );
}

/** 生成指定送审版详情缓存键（包含逐项差异、审批任务与冻结影响）。 */
export function buildChangeSubmissionQueryKey(
  scope: QueryKeyScope,
  changeId: string,
  version: number,
  domainScope?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    REVIEW_RESOURCES.submission,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: changeId,
    },
    { changeId, version },
  );
}

/** 生成指定改动单与送审版的任务列表缓存键。 */
export function buildChangeTasksQueryKey(
  scope: QueryKeyScope,
  changeId: string,
  version: number | null | undefined,
  domainScope?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    REVIEW_RESOURCES.changeTasks,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: changeId,
    },
    { changeId, version: version ?? null },
  );
}

/** 生成“等我审批”分页任务列表缓存键。 */
export function buildPendingReviewsQueryKey(
  scope: QueryKeyScope,
  params: ListPendingReviewsParams,
  domainScope?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    REVIEW_RESOURCES.pendingTasks,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: null,
    },
    {
      cursor: params.cursor?.trim() || null,
      pageSize: params.pageSize ?? null,
    },
  );
}

/** 生成审批证据用检查运行缓存键，绑定运行号与所属改动单。 */
export function buildCheckRunQueryKey(
  scope: QueryKeyScope,
  runId: string,
  changeId: string,
  domainScope?: string | null,
  cursor?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    REVIEW_RESOURCES.checkRun,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: changeId,
    },
    { runId, cursor: cursor?.trim() || null },
  );
}

/** 读取当前成员的待处理改动单和审批摘要计数；校验字段完整性，避免将缺省或无效响应渲染成零。 */
export async function getChangeSummary(
  requestClient: RequestClient,
  signal?: AbortSignal,
): Promise<ChangeSummary> {
  const response = await requestClient.get<ChangeSummary>(`${CHANGES_API_PREFIX}/summary`, {
    signal,
  });
  const data = response.data;
  if (
    !data ||
    typeof data.drafts !== 'number' ||
    typeof data.inReview !== 'number' ||
    typeof data.rejected !== 'number' ||
    typeof data.pendingTasks !== 'number' ||
    typeof data.pendingChanges !== 'number' ||
    typeof data.approvedForRelease !== 'number'
  ) {
    throw new Error('改动单待处理摘要响应不完整。');
  }
  return data;
}

/** 复用影响清单规范化逻辑：保留后端裁剪的完整字段（含可选 applications 明细）及 null 与 0 的原始语义。 */
function normalizeChangeImpact(impact: ChangeImpact): ChangeImpact {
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

/** 读取草稿阶段的可见影响清单（受影响定义、涉及域、可见开放应用与近 30 天使用统计）。 */
export async function getChangeImpact(
  requestClient: RequestClient,
  changeId: string,
  signal?: AbortSignal,
): Promise<ChangeImpact> {
  const response = await requestClient.get<ChangeImpact>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/impact`,
    { signal },
  );
  return normalizeChangeImpact(response.data);
}

/** 按指定送审版本号读取冻结后的字段差异、审批任务、检查运行号与可见影响清单。 */
export async function getChangeSubmission(
  requestClient: RequestClient,
  changeId: string,
  version: number,
  signal?: AbortSignal,
): Promise<ReviewSubmission> {
  const response = await requestClient.get<ReviewSubmission>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/submissions/${encodeURIComponent(String(version))}`,
    { signal },
  );
  const data = response.data;
  return {
    ...data,
    directReason: data.directReason ?? null,
    items: Array.isArray(data.items) ? data.items : [],
    tasks: Array.isArray(data.tasks) ? data.tasks : [],
    impact: normalizeChangeImpact(data.impact),
    impactChangedSincePrevious:
      typeof data.impactChangedSincePrevious === 'boolean'
        ? data.impactChangedSincePrevious
        : null,
  };
}

/** 读取指定改动单与送审版的可见审批任务；未传 version 时默认返回最近一版。 */
export async function listChangeTasks(
  requestClient: RequestClient,
  changeId: string,
  version?: number,
  signal?: AbortSignal,
): Promise<ApprovalTaskList> {
  const url = buildUrlWithQuery(`${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/tasks`, {
    version,
  });
  const response = await requestClient.get<ApprovalTaskList>(url, { signal });
  return {
    changeId: response.data.changeId,
    version: typeof response.data.version === 'number' ? response.data.version : null,
    items: Array.isArray(response.data.items) ? response.data.items : [],
  };
}

/** 分页查询当前登录成员有权处理的待审任务。 */
export async function listPendingReviews(
  requestClient: RequestClient,
  params: ListPendingReviewsParams = {},
  signal?: AbortSignal,
): Promise<PendingReviewPage> {
  const url = buildUrlWithQuery(TASKS_API_PREFIX, {
    cursor: params.cursor?.trim() || undefined,
    pageSize: params.pageSize,
  });
  const response = await requestClient.get<PendingReviewPage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 启动整单送审全量检查；携整单强 ETag（If-Match）与幂等键，返回运行号和确认修订号。 */
export async function startChangeCheck(
  requestClient: RequestClient,
  changeId: string,
  options: ConditionalChangeWriteOptions,
): Promise<ChangeCheckReceipt> {
  const response = await requestClient.post<ChangeCheckReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/checks`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 使用已完成且无阻断的检查运行号提交审批；管理员直发附带 directReason，携整单 If-Match 与幂等键。 */
export async function submitChange(
  requestClient: RequestClient,
  changeId: string,
  input: SubmitChange,
  options: ConditionalChangeWriteOptions,
): Promise<SubmissionReceipt> {
  const body: SubmitChange = input.directReason?.trim()
    ? { runId: input.runId, directReason: input.directReason.trim() }
    : { runId: input.runId };
  const response = await requestClient.post<SubmissionReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/submit`,
    body,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 将审批中、已批准或已驳回的改动单重开回草稿；携整单 If-Match 与幂等键。 */
export async function reopenChange(
  requestClient: RequestClient,
  changeId: string,
  options: ConditionalChangeWriteOptions,
): Promise<ChangeReceipt> {
  const response = await requestClient.post<ChangeReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/reopen`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 批准指定审批任务（任务标识绑定唯一送审版），可附选填意见。 */
export async function approveReviewTask(
  requestClient: RequestClient,
  taskId: string,
  input: ApproveTask = {},
  options: TaskDecisionWriteOptions = {},
): Promise<ReviewDecisionReceipt> {
  const trimmedComment = input.comment?.trim();
  const body: ApproveTask = trimmedComment ? { comment: trimmedComment } : {};
  const response = await requestClient.post<ReviewDecisionReceipt>(
    `${TASKS_API_PREFIX}/${encodeURIComponent(taskId)}/approve`,
    body,
    {
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    },
  );
  return response.data;
}

/** 驳回指定审批任务并退回作者，必须附带非空驳回意见。 */
export async function rejectReviewTask(
  requestClient: RequestClient,
  taskId: string,
  input: RejectTask,
  options: TaskDecisionWriteOptions = {},
): Promise<ReviewDecisionReceipt> {
  const response = await requestClient.post<ReviewDecisionReceipt>(
    `${TASKS_API_PREFIX}/${encodeURIComponent(taskId)}/reject`,
    { comment: input.comment.trim() },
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

/** 送审、批准、驳回或重开后按需刷新改动单列表、待处理摘要、待审任务及单据详情缓存，绝不触发无权转交候选查询。 */
export async function invalidateReviewQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  options: InvalidateReviewQueriesOptions = {},
): Promise<void> {
  const includeList = options.includeList ?? true;
  const includeDetail = options.includeDetail ?? true;
  const includeSummary = options.includeSummary ?? true;
  const includePendingTasks = options.includePendingTasks ?? true;
  const includeImpact = options.includeImpact ?? true;
  const includeSubmission = options.includeSubmission ?? true;
  const includeChangeTasks = options.includeChangeTasks ?? true;

  await queryClient.invalidateQueries({
    predicate: (query) => {
      const [resource, keyScope, params] = query.queryKey;
      if (!matchesMemberScope(keyScope, scope)) {
        return false;
      }
      if (resource === CHANGE_RESOURCES.list) {
        return includeList;
      }
      if (resource === REVIEW_RESOURCES.summary) {
        return includeSummary;
      }
      if (resource === REVIEW_RESOURCES.pendingTasks) {
        return includePendingTasks;
      }
      if (resource === CHANGE_RESOURCES.detail) {
        if (!includeDetail) {
          return false;
        }
        if (options.changeId && params && typeof params === 'object') {
          return (params as { id?: unknown }).id === options.changeId;
        }
        return true;
      }
      if (resource === REVIEW_RESOURCES.impact) {
        if (!includeImpact) {
          return false;
        }
        if (options.changeId && params && typeof params === 'object') {
          return (params as { changeId?: unknown }).changeId === options.changeId;
        }
        return true;
      }
      if (resource === REVIEW_RESOURCES.submission) {
        if (!includeSubmission) {
          return false;
        }
        if (options.changeId && params && typeof params === 'object') {
          return (params as { changeId?: unknown }).changeId === options.changeId;
        }
        return true;
      }
      if (resource === REVIEW_RESOURCES.changeTasks) {
        if (!includeChangeTasks) {
          return false;
        }
        if (options.changeId && params && typeof params === 'object') {
          return (params as { changeId?: unknown }).changeId === options.changeId;
        }
        return true;
      }
      return false;
    },
  });
}
