// 行动记录、凭证与站内通知 API 适配层：封装历史列表、单条凭证核实、失败通知补发及本人收件箱读写。
import type { QueryClient } from '@tanstack/react-query';
import type {
  ActionOperation,
  ActionOperationPage,
  ActionOrigin,
  ActionOutcome,
  ActionRecord,
  NotificationPage,
  NotificationProgress,
  NotificationUpdate,
  ObjectKey,
} from './generated/types.gen';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';

export type {
  ActionOperation,
  ActionOperationPage,
  ActionOrigin,
  ActionOutcome,
  ActionRecord,
  NotificationPage,
  NotificationProgress,
  NotificationUpdate,
  ObjectKey,
};

export type ActionOperationStatus = ActionOperation['status'];
export type ActionAttemptRecord = ActionRecord['attempts'][number];
export type ActionNotificationRecipient = ActionRecord['notifications'][number];
export type NotificationItem = NotificationPage['items'][number];

export const ACTION_OPERATIONS_API_PREFIX = '/api/v1/action-operations';
export const NOTIFICATIONS_API_PREFIX = '/api/v1/notifications';

export const ACTION_HISTORY_RESOURCES = {
  operationsList: 'action-operations:list',
  operationDetail: 'action-operations:detail',
  notificationsList: 'notifications:list',
} as const;

export interface ListActionOperationsParams {
  /** 起始时刻（含），RFC 3339 带时区偏移。 */
  readonly start?: string;
  /** 截止时刻（不含），RFC 3339 带时区偏移。 */
  readonly end?: string;
  /** 行动名称或 API 名（部分匹配）。 */
  readonly action?: string;
  /** 主对象精确键。 */
  readonly object?: string;
  /** 发起人姓名（部分匹配）。 */
  readonly actor?: string;
  readonly source?: ActionOrigin;
  readonly status?: ActionOperationStatus;
  readonly pageSize?: number;
  readonly cursor?: string;
}

export interface ListNotificationsParams {
  readonly pageSize?: number;
  readonly cursor?: string;
}

export interface IdempotentActionHistoryWriteOptions {
  /** 同一次用户操作的防重幂等键，重试沿用同一键。 */
  readonly idempotencyKey: string;
  readonly signal?: AbortSignal;
}

function normalizeOptionalText(value: string | undefined | null): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildUrlWithQuery(
  baseUrl: string,
  params: Record<string, string | number | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  const query = search.toString();
  return query ? `${baseUrl}?${query}` : baseUrl;
}

function normalizeProgress(raw: NotificationProgress | undefined): NotificationProgress {
  return {
    total: typeof raw?.total === 'number' ? raw.total : 0,
    pending: typeof raw?.pending === 'number' ? raw.pending : 0,
    delivered: typeof raw?.delivered === 'number' ? raw.delivered : 0,
    read: typeof raw?.read === 'number' ? raw.read : 0,
    failed: typeof raw?.failed === 'number' ? raw.failed : 0,
    cancelled: typeof raw?.cancelled === 'number' ? raw.cancelled : 0,
  };
}

function normalizeOperation(raw: ActionOperation): ActionOperation {
  return {
    ...raw,
    progress: normalizeProgress(raw.progress),
  };
}

function normalizeOutcome(raw: ActionOutcome): ActionOutcome {
  if (raw.status === 'applied') {
    return {
      ...raw,
      conditions: Array.isArray(raw.conditions) ? raw.conditions : [],
      changes: Array.isArray(raw.changes) ? raw.changes : [],
      withheld: Array.isArray(raw.withheld) ? raw.withheld : [],
    };
  }
  return {
    ...raw,
    conditions: Array.isArray(raw.conditions) ? raw.conditions : [],
    parameterErrors: Array.isArray(raw.parameterErrors) ? raw.parameterErrors : [],
  };
}

/** 生成行动记录列表查询键，严格按成员、授权代次与当前工作域隔离。 */
export function buildActionOperationsListQueryKey(
  scope: QueryKeyScope,
  params: ListActionOperationsParams = {},
): ScopedQueryKey {
  return buildQueryKey(
    ACTION_HISTORY_RESOURCES.operationsList,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: scope.domainId,
      release: null,
      changeSetId: null,
    },
    {
      start: normalizeOptionalText(params.start) ?? null,
      end: normalizeOptionalText(params.end) ?? null,
      action: normalizeOptionalText(params.action) ?? null,
      object: normalizeOptionalText(params.object) ?? null,
      actor: normalizeOptionalText(params.actor) ?? null,
      source: params.source ?? null,
      status: params.status ?? null,
      pageSize: params.pageSize ?? null,
      cursor: normalizeOptionalText(params.cursor) ?? null,
    },
  );
}

/** 生成单条行动凭证查询键，严格按成员与授权代次隔离，避免跨身份复读。 */
export function buildActionOperationDetailQueryKey(
  scope: QueryKeyScope,
  operationId: string,
): ScopedQueryKey {
  return buildQueryKey(
    ACTION_HISTORY_RESOURCES.operationDetail,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: null,
      release: null,
      changeSetId: null,
    },
    { operationId },
  );
}

/** 生成本人站内通知查询键，严格按成员与授权代次隔离。 */
export function buildNotificationsQueryKey(
  scope: QueryKeyScope,
  params: ListNotificationsParams = {},
): ScopedQueryKey {
  return buildQueryKey(
    ACTION_HISTORY_RESOURCES.notificationsList,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: null,
      release: null,
      changeSetId: null,
    },
    {
      pageSize: params.pageSize ?? null,
      cursor: normalizeOptionalText(params.cursor) ?? null,
    },
  );
}

/** 立即移除缓存中的所有站内通知查询，用于外壳卸载时清理。 */
export function removeNotificationQueries(queryClient: QueryClient): void {
  queryClient.removeQueries({
    predicate: (query) => query.queryKey[0] === ACTION_HISTORY_RESOURCES.notificationsList,
  });
}

/** 移除不属于当前身份或授权代次的旧站内通知缓存，避免切人后串用旧数据且不误删新身份在途查询。 */
export function removeStaleNotificationQueries(
  queryClient: QueryClient,
  currentScope: Pick<QueryKeyScope, 'memberId' | 'authzGeneration'>,
): void {
  queryClient.removeQueries({
    predicate: (query) => {
      if (query.queryKey[0] !== ACTION_HISTORY_RESOURCES.notificationsList) {
        return false;
      }
      const keyScope = query.queryKey[1];
      if (!keyScope || typeof keyScope !== 'object') {
        return true;
      }
      const record = keyScope as Record<string, unknown>;
      return (
        record.memberId !== currentScope.memberId ||
        record.authzGeneration !== currentScope.authzGeneration
      );
    },
  });
}

/** 失效所有站内通知查询，促使未读计数与列表保持一致。 */
export async function invalidateNotificationQueries(queryClient: QueryClient): Promise<void> {
  await queryClient.invalidateQueries({
    predicate: (query) => query.queryKey[0] === ACTION_HISTORY_RESOURCES.notificationsList,
  });
}

/** 分页查询当前身份有权查看的行动记录，无总数，仅凭 next 续页。 */
export async function listActionOperations(
  requestClient: RequestClient,
  params: ListActionOperationsParams = {},
  signal?: AbortSignal,
): Promise<ActionOperationPage> {
  const url = buildUrlWithQuery(ACTION_OPERATIONS_API_PREFIX, {
    start: normalizeOptionalText(params.start),
    end: normalizeOptionalText(params.end),
    action: normalizeOptionalText(params.action),
    object: normalizeOptionalText(params.object),
    actor: normalizeOptionalText(params.actor),
    source: params.source,
    status: params.status,
    pageSize: params.pageSize,
    cursor: normalizeOptionalText(params.cursor),
  });
  const response = await requestClient.get<ActionOperationPage>(url, { signal });
  const data = response.data;
  return {
    items: Array.isArray(data?.items) ? data.items.map(normalizeOperation) : [],
    next: normalizeOptionalText(data?.next),
  };
}

/** 按当前身份读取单条行动凭证；导出 JSON 时须重新调用以复核授权与遮蔽。 */
export async function getActionOperation(
  requestClient: RequestClient,
  operationId: string,
  signal?: AbortSignal,
): Promise<ActionRecord> {
  const url = `${ACTION_OPERATIONS_API_PREFIX}/${encodeURIComponent(operationId)}`;
  const response = await requestClient.get<ActionRecord>(url, { signal });
  const data = response.data;
  return {
    ...data,
    operation: normalizeOperation(data.operation),
    attempts: Array.isArray(data.attempts) ? data.attempts : [],
    parameters:
      data.parameters && typeof data.parameters === 'object' && !Array.isArray(data.parameters)
        ? data.parameters
        : {},
    evidence: Array.isArray(data.evidence) ? data.evidence : [],
    result: normalizeOutcome(data.result),
    notifications: Array.isArray(data.notifications) ? data.notifications : [],
    canRedeliver: Boolean(data.canRedeliver),
  };
}

/** 仅将本次操作下重试已耗尽的失败通知重新排队投递，不重复执行业务写入。 */
export async function redeliverActionNotifications(
  requestClient: RequestClient,
  operationId: string,
  options: IdempotentActionHistoryWriteOptions,
): Promise<NotificationUpdate> {
  const url = `${ACTION_OPERATIONS_API_PREFIX}/${encodeURIComponent(operationId)}/notifications/redeliver`;
  const response = await requestClient.post<NotificationUpdate>(url, undefined, {
    idempotent: true,
    idempotencyKey: options.idempotencyKey,
    maxRetries: 0,
    signal: options.signal,
  });
  return {
    updated: typeof response.data?.updated === 'number' ? response.data.updated : 0,
  };
}

/** 分页查询本人站内通知收件箱及当前未读总数。 */
export async function listNotifications(
  requestClient: RequestClient,
  params: ListNotificationsParams = {},
  signal?: AbortSignal,
): Promise<NotificationPage> {
  const url = buildUrlWithQuery(NOTIFICATIONS_API_PREFIX, {
    pageSize: params.pageSize,
    cursor: normalizeOptionalText(params.cursor),
  });
  const response = await requestClient.get<NotificationPage>(url, { signal });
  const data = response.data;
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    unread: typeof data?.unread === 'number' ? data.unread : 0,
    next: normalizeOptionalText(data?.next),
  };
}

/** 将本人的一条站内通知标为已读。 */
export async function markNotificationRead(
  requestClient: RequestClient,
  notificationId: string,
  options: IdempotentActionHistoryWriteOptions,
): Promise<NotificationUpdate> {
  const url = `${NOTIFICATIONS_API_PREFIX}/${encodeURIComponent(notificationId)}/read`;
  const response = await requestClient.post<NotificationUpdate>(url, undefined, {
    idempotent: true,
    idempotencyKey: options.idempotencyKey,
    maxRetries: 0,
    signal: options.signal,
  });
  return {
    updated: typeof response.data?.updated === 'number' ? response.data.updated : 0,
  };
}

/** 将本人可见的未读站内通知全部标为已读。 */
export async function markAllNotificationsRead(
  requestClient: RequestClient,
  options: IdempotentActionHistoryWriteOptions,
): Promise<NotificationUpdate> {
  const url = `${NOTIFICATIONS_API_PREFIX}/read-all`;
  const response = await requestClient.post<NotificationUpdate>(url, undefined, {
    idempotent: true,
    idempotencyKey: options.idempotencyKey,
    maxRetries: 0,
    signal: options.signal,
  });
  return {
    updated: typeof response.data?.updated === 'number' ? response.data.updated : 0,
  };
}
