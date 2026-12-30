// 改动单 API 适配与权限辅助：封装列表、详情、创建、工作草稿、修改、转交候选、转交与放弃接口，以及发布号和权限判定纯函数。
import type { QueryClient } from '@tanstack/react-query';
import { buildUrlWithQuery, formatRevisionEtag } from './accessApi';
import type {
  Candidate,
  CandidatePage,
  ChangeOperation,
  ChangeReceipt,
  ChangeSet,
  ChangeSetPage,
  ChangeStatus,
  CreateChange,
  TransferChange,
  UpdateChange,
} from './generated';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
  type SessionDomain,
  type WorkbenchSession,
} from './requests';
import { isValidIanaTimezone } from '../timezone';

export type {
  Candidate,
  CandidatePage,
  ChangeOperation,
  ChangeReceipt,
  ChangeSet,
  ChangeSetPage,
  ChangeStatus,
  CreateChange,
  TransferChange,
  UpdateChange,
};

export const CHANGES_API_PREFIX = '/api/v1/changes';

export const CHANGE_RESOURCES = {
  list: 'changes:list',
  detail: 'changes:detail',
  transferCandidates: 'changes:transfer-candidates',
  summary: 'changes:summary',
  pendingTasks: 'reviews:pending-tasks',
} as const;

export interface ChangeDetailRecord {
  data: ChangeSet;
  etag: string;
}

export interface ListChangesParams {
  mine?: boolean;
  awaitingMe?: boolean;
  status?: ChangeStatus | null;
  mainDomainId?: string | null;
  q?: string | null;
  cursor?: string | null;
  pageSize?: number;
}

export interface ListTransferCandidatesParams {
  q?: string | null;
  cursor?: string | null;
  pageSize?: number;
}

export interface CreateChangeOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface WorkingDraftInput {
  mainDomainId: string;
}

export type WorkingDraftVerifyFailureReason =
  | 'not_author'
  | 'not_writable'
  | 'domain_mismatch';

export type WorkingDraftVerification =
  | { readonly ok: true; readonly change: ChangeSet }
  | { readonly ok: false; readonly reason: WorkingDraftVerifyFailureReason };

export interface ConditionalChangeWriteOptions {
  etag: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface InvalidateChangeQueriesOptions {
  changeId?: string;
  /** 是否刷新改动单列表，默认 true。 */
  includeList?: boolean;
  /** 是否刷新改动单详情，默认 true；转交或放弃成功后可关闭以避免无权详情重查。 */
  includeDetail?: boolean;
  /** 是否刷新转交候选，默认 false，避免在转交或放弃后触发无权 403 请求。 */
  includeTransferCandidates?: boolean;
  /** 是否刷新总览与待审摘要计数，默认跟随 includeList。 */
  includeSummary?: boolean;
}

export interface ChangesListQueryKeyOptions {
  viewId?: string;
  domainScope?: string | null;
}

export interface RemoveChangeCacheOptions {
  removeDetail?: boolean;
  removeTransferCandidates?: boolean;
}

export type ChangeReadonlyReason = 'abandoned' | 'not_author' | 'no_edit_permission';

export type ChangeStatusTone = 'info' | 'warn' | 'ok' | 'bad' | 'idle';

const CHANGE_STATUS_META: Record<ChangeStatus, { label: string; tone: ChangeStatusTone }> = {
  draft: { label: '草稿', tone: 'info' },
  in_review: { label: '审批中', tone: 'info' },
  approved: { label: '已批准', tone: 'ok' },
  rejected: { label: '已驳回', tone: 'bad' },
  abandoned: { label: '已放弃', tone: 'idle' },
  published: { label: '已发布', tone: 'ok' },
};

/** 将改动单状态枚举转为面向用户的业务中文。 */
export function formatChangeStatusLabel(status: ChangeStatus): string {
  return CHANGE_STATUS_META[status].label;
}

/** 返回改动单状态对应的语义色调，配合 StatusDot 文本与形状展示。 */
export function getChangeStatusTone(status: ChangeStatus): ChangeStatusTone {
  return CHANGE_STATUS_META[status].tone;
}

/** 格式化发布号或改动单基线：0 仅展示“尚未发布”，其余展示业务发布号。 */
export function formatReleaseLabel(release: number): string {
  return release === 0 ? '尚未发布' : `发布 ${release}`;
}

/** 按平台业务时区格式化改动单时间戳，非法或缺失时区时回退浏览器本地时区。 */
export function formatChangeTimestamp(
  raw: string | null | undefined,
  businessTimezone?: string | null,
): string {
  if (!raw) {
    return '—';
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    return raw;
  }
  const timeZone =
    businessTimezone && isValidIanaTimezone(businessTimezone)
      ? businessTimezone.trim()
      : undefined;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  }).format(date);
}

/**
 * 仅依据服务端下发的 session.domains[].operations 中的 change.open 判定该分组是否可用于开单。
 * 不使用 isAdmin、isOwner、role、definition.edit 或 definition.read_model 回退。
 */
export function canOpenChangeInDomain(domain: SessionDomain): boolean {
  return domain.operations.includes('change.open');
}

/** 返回当前成员可用于创建改动单主分组的具体分组列表（不含全部分组与只读分组）。 */
export function getEditableChangeDomains(session: WorkbenchSession): SessionDomain[] {
  return session.domains.filter((domain) => canOpenChangeInDomain(domain));
}

/** 返回默认主分组标识：取当前成员有开单权的第一个具体分组，无可用分组时返回 null。 */
export function getDefaultMainDomainId(session: WorkbenchSession): string | null {
  return getEditableChangeDomains(session)[0]?.id ?? null;
}

/**
 * 仅凭 session.domains[].operations 含 change.open 判定改动单入口资格。
 * 跨全部可见分组判定，不因首个公共分组只读而挡掉在其他分组具备 change.open 的成员。
 */
export function canAccessChanges(session: WorkbenchSession): boolean {
  return session.domains.some((domain) => canOpenChangeInDomain(domain));
}

/** 仅当改动单处于草稿状态、当前成员是作者且服务端 operations 含 edit 时才可写。 */
export function isChangeWritableByMember(change: ChangeSet, memberId: string): boolean {
  return (
    change.status === 'draft' &&
    change.authorId === memberId &&
    change.operations.includes('edit')
  );
}

/** 核实服务端读回的工作草稿详情属于当前成员、处于可写草稿态且主分组与目标一致。 */
export function verifyWorkingDraftDetail(
  change: ChangeSet,
  expectedMemberId: string,
  expectedMainDomainId: string,
): WorkingDraftVerification {
  if (change.authorId !== expectedMemberId) {
    return { ok: false, reason: 'not_author' };
  }
  if (!isChangeWritableByMember(change, expectedMemberId)) {
    return { ok: false, reason: 'not_writable' };
  }
  if (change.mainDomainId !== expectedMainDomainId) {
    return { ok: false, reason: 'domain_mismatch' };
  }
  return { ok: true, change };
}

/** 在改动单可读但不可写时，给出明确原因以指导界面展示和离开操作。 */
export function getChangeReadonlyReason(
  change: ChangeSet,
  memberId: string,
): ChangeReadonlyReason | null {
  if (isChangeWritableByMember(change, memberId)) {
    return null;
  }
  if (change.status === 'abandoned') {
    return 'abandoned';
  }
  if (change.authorId !== memberId) {
    return 'not_author';
  }
  return 'no_edit_permission';
}

/** 根据会话可见分组解析主分组名称，未匹配时不暴露内部编号。 */
export function resolveDomainName(
  domains: readonly SessionDomain[],
  domainId: string,
): string {
  const matched = domains.find((domain) => domain.id === domainId);
  return matched ? matched.name : '其他分组';
}

/** 生成改动单分页列表缓存键，按成员、授权代次、实际所选分组、发布号、调用视图与查询条件隔离（接口本身仍跨分组查询）。 */
export function buildChangesListQueryKey(
  scope: QueryKeyScope,
  params: ListChangesParams,
  options: ChangesListQueryKeyOptions = {},
): ScopedQueryKey {
  return buildQueryKey(
    CHANGE_RESOURCES.list,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope !== undefined ? options.domainScope : scope.domainId,
      release: scope.release,
      changeSetId: null,
    },
    {
      viewId: options.viewId ?? null,
      mine: params.mine === true ? true : null,
      awaitingMe: params.awaitingMe === true ? true : null,
      status: params.status ?? null,
      mainDomainId: params.mainDomainId?.trim() || null,
      q: params.q?.trim() || null,
      cursor: params.cursor?.trim() || null,
      pageSize: params.pageSize ?? null,
    },
  );
}

/** 生成单个改动单详情缓存键，包含当前选中分组以保证切换分组后重新核验权限与状态。 */
export function buildChangeDetailQueryKey(
  scope: QueryKeyScope,
  id: string,
  domainScope: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    CHANGE_RESOURCES.detail,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope,
      release: scope.release,
      changeSetId: id,
    },
    { id },
  );
}

/** 生成按单转交候选分页缓存键，绑定改动单标识、整单修订号与所选分组以匹配游标约束并在切换分组时自动隔离。 */
export function buildTransferCandidatesQueryKey(
  scope: QueryKeyScope,
  changeId: string,
  revision: number,
  params: ListTransferCandidatesParams,
  domainScope?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    CHANGE_RESOURCES.transferCandidates,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: changeId,
    },
    {
      changeId,
      revision,
      q: params.q?.trim() || null,
      cursor: params.cursor?.trim() || null,
      pageSize: params.pageSize ?? null,
    },
  );
}

/** 按单页游标查询可见改动单；查看“我的改动单”时显式附带 mine=true。 */
export async function listChanges(
  requestClient: RequestClient,
  params: ListChangesParams = {},
  signal?: AbortSignal,
): Promise<ChangeSetPage> {
  const url = buildUrlWithQuery(CHANGES_API_PREFIX, {
    mine: params.mine === true ? 'true' : undefined,
    awaitingMe: params.awaitingMe === true ? 'true' : undefined,
    status: params.status ?? undefined,
    mainDomainId: params.mainDomainId?.trim() || undefined,
    q: params.q?.trim() || undefined,
    cursor: params.cursor?.trim() || undefined,
    pageSize: params.pageSize,
  });
  const response = await requestClient.get<ChangeSetPage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 读取单张改动单详情、当前权限 operations 与强 ETag（"rN"）。 */
export async function getChange(
  requestClient: RequestClient,
  id: string,
  signal?: AbortSignal,
): Promise<ChangeDetailRecord> {
  const response = await requestClient.get<ChangeSet>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(id)}`,
    { signal },
  );
  return {
    data: response.data,
    etag: response.meta.etag ?? formatRevisionEtag(response.data.revision),
  };
}

/** 创建草稿改动单；按契约携带 X-CSRF-Token 与 Idempotency-Key，返回 { id, revision }。 */
export async function createChange(
  requestClient: RequestClient,
  input: CreateChange,
  options: CreateChangeOptions = {},
): Promise<ChangeReceipt> {
  const response = await requestClient.post<ChangeReceipt>(CHANGES_API_PREFIX, input, {
    idempotencyKey: options.idempotencyKey,
    signal: options.signal,
  });
  return response.data;
}

/** 获取或创建当前成员在目标主分组的专用工作草稿；按契约携带 CSRF 与幂等键，返回 { id, revision }。 */
export async function ensureWorkingDraft(
  requestClient: RequestClient,
  input: WorkingDraftInput,
  options: CreateChangeOptions = {},
): Promise<ChangeReceipt> {
  const response = await requestClient.post<ChangeReceipt>(
    `${CHANGES_API_PREFIX}/working-draft`,
    { mainDomainId: input.mainDomainId },
    {
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    },
  );
  return response.data;
}

/** 修改改动单标题或说明；按契约携带 CSRF、幂等键与 If-Match 整单 ETag，返回 { id, revision }。 */
export async function updateChange(
  requestClient: RequestClient,
  id: string,
  input: UpdateChange,
  options: ConditionalChangeWriteOptions,
): Promise<ChangeReceipt> {
  const response = await requestClient.patch<ChangeReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(id)}`,
    input,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 仅按单查询有资格接手的成员分页列表，返回姓名、可见邮箱与成员标识。 */
export async function listTransferCandidates(
  requestClient: RequestClient,
  id: string,
  params: ListTransferCandidatesParams = {},
  signal?: AbortSignal,
): Promise<CandidatePage> {
  const url = buildUrlWithQuery(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(id)}/transfer-candidates`,
    {
      q: params.q?.trim() || undefined,
      cursor: params.cursor?.trim() || undefined,
      pageSize: params.pageSize,
    },
  );
  const response = await requestClient.get<CandidatePage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 将改动单转交给新作者；按契约携带 CSRF、幂等键与 If-Match，返回 { id, revision }。 */
export async function transferChange(
  requestClient: RequestClient,
  id: string,
  input: TransferChange,
  options: ConditionalChangeWriteOptions,
): Promise<ChangeReceipt> {
  const response = await requestClient.post<ChangeReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(id)}/transfer`,
    input,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 放弃改动单（终态）；按契约携带 CSRF、幂等键与 If-Match，返回 { id, revision }。 */
export async function abandonChange(
  requestClient: RequestClient,
  id: string,
  options: ConditionalChangeWriteOptions,
): Promise<ChangeReceipt> {
  const response = await requestClient.post<ChangeReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(id)}/abandon`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 判断查询缓存键是否命中当前成员与授权代次，避免跨身份误刷缓存。 */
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

/** 移除指定改动单的详情或转交候选缓存而不触发重新请求，适用于转交或放弃成功后的清理。 */
export function removeChangeCacheEntries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeId: string,
  options: RemoveChangeCacheOptions = {},
): void {
  const removeDetail = options.removeDetail ?? true;
  const removeTransferCandidates = options.removeTransferCandidates ?? true;

  queryClient.removeQueries({
    predicate: (query) => {
      const [resource, keyScope, params] = query.queryKey;
      if (!matchesMemberScope(keyScope, scope)) {
        return false;
      }
      if (
        removeDetail &&
        resource === CHANGE_RESOURCES.detail &&
        params &&
        typeof params === 'object'
      ) {
        return (params as { id?: unknown }).id === changeId;
      }
      if (
        removeTransferCandidates &&
        resource === CHANGE_RESOURCES.transferCandidates &&
        params &&
        typeof params === 'object'
      ) {
        return (params as { changeId?: unknown }).changeId === changeId;
      }
      return false;
    },
  });
}

/** 在创建、修改、转交或放弃改动单后，按需刷新当前成员与授权代次下的改动单列表与单据缓存。 */
export async function invalidateChangeQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  options: InvalidateChangeQueriesOptions = {},
): Promise<void> {
  const includeList = options.includeList ?? true;
  const includeDetail = options.includeDetail ?? true;
  const includeTransferCandidates = options.includeTransferCandidates ?? false;
  const includeSummary = options.includeSummary ?? includeList;

  await queryClient.invalidateQueries({
    predicate: (query) => {
      const [resource, keyScope, params] = query.queryKey;
      if (!matchesMemberScope(keyScope, scope)) {
        return false;
      }
      if (resource === CHANGE_RESOURCES.list) {
        return includeList;
      }
      if (resource === CHANGE_RESOURCES.summary || resource === CHANGE_RESOURCES.pendingTasks) {
        return includeSummary;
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
      if (resource === CHANGE_RESOURCES.transferCandidates) {
        if (!includeTransferCandidates) {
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
