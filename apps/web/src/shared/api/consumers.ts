// 消费应用管理、开放范围、客户端登记、接入信息、成员预览与在用成员查询 API 适配层。
import type { QueryClient } from '@tanstack/react-query';
import type {
  CatalogDefinition,
  CatalogKind,
  CatalogStatus,
  CatalogVersion,
  ChangeReceipt,
  Consumer,
  ConsumerCalls,
  ConsumerChangePage,
  ConsumerClient,
  ConsumerClientPage,
  ConsumerConnection,
  ConsumerGrant,
  ConsumerGrantPage,
  ConsumerPage,
  ConsumerPreview,
  ConsumerPurpose,
  CreateConsumer,
  GrantDelta,
  GrantInput,
  GrantOperation,
  Member,
  MemberPage,
  RegisterClient,
  UpdateConsumer,
} from './generated/types.gen';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
  type WorkbenchSession,
} from './requests';

export type {
  CatalogDefinition,
  CatalogKind,
  CatalogStatus,
  CatalogVersion,
  ChangeReceipt,
  Consumer,
  ConsumerCalls,
  ConsumerChangePage,
  ConsumerClient,
  ConsumerClientPage,
  ConsumerConnection,
  ConsumerGrant,
  ConsumerGrantPage,
  ConsumerPage,
  ConsumerPreview,
  ConsumerPurpose,
  CreateConsumer,
  GrantDelta,
  GrantInput,
  GrantOperation,
  Member,
  MemberPage,
  RegisterClient,
  UpdateConsumer,
};

export const CONSUMERS_API_PREFIX = '/api/v1/consumers';
export const MEMBERS_API_PREFIX = '/api/v1/members';

export const CONSUMER_RESOURCES = {
  list: 'consumers:list',
  detail: 'consumers:detail',
  grants: 'consumers:grants',
  clients: 'consumers:clients',
  connection: 'consumers:connection',
  preview: 'consumers:preview',
  changes: 'consumers:changes',
  calls: 'consumers:calls',
  activeMembers: 'consumers:active-members',
  memberDetail: 'consumers:member-detail',
} as const;

export interface ListConsumersParams {
  q?: string | null;
  pageSize?: number;
  cursor?: string | null;
}

export interface ListConsumerSubresourceParams {
  pageSize?: number;
  cursor?: string | null;
}

export interface ListActiveMembersParams {
  q?: string | null;
  pageSize?: number;
  cursor?: string | null;
}

export interface ConsumerDetailRecord {
  data: Consumer;
  etag: string;
}

export interface ConsumerGrantPageRecord {
  data: ConsumerGrantPage;
  etag: string;
}

export interface ConsumerClientPageRecord {
  data: ConsumerClientPage;
  etag: string;
}

export interface ConsumerWriteOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ConditionalConsumerWriteOptions extends ConsumerWriteOptions {
  etag: string;
}

export interface ConsumerWriteReceipt {
  receipt: ChangeReceipt;
  etag: string;
  idempotentReplayed: boolean;
}

/** 按修订号构造强 ETag，供 If-Match 条件写入使用。 */
export function formatConsumerRevisionEtag(revision: number): string {
  return `"r${revision}"`;
}

/** 仅依据服务端会话下发的 app.manage 判定是否具备消费应用管理权限。 */
export function canManageConsumers(session: WorkbenchSession): boolean {
  return session.domains.some((domain) => domain.operations.includes('app.manage'));
}

/** 判定当前会话能否访问消费应用视图：具备 app.manage 的管理员或任一业务域负责人（只读）。 */
export function canViewConsumers(session: WorkbenchSession): boolean {
  return canManageConsumers(session) || session.domains.some((domain) => domain.isOwner);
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

/** 消费应用属于平台级资源，缓存键与成员、授权代次和发布号绑定，不随改动单与单域选择波动。 */
function buildConsumerScope(scope: QueryKeyScope): QueryKeyScope {
  return {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    domainId: null,
    release: scope.release,
    changeSetId: null,
  };
}

/** 生成消费应用列表缓存键。 */
export function buildConsumersListQueryKey(
  scope: QueryKeyScope,
  params: { q: string; pageSize: number },
): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.list, buildConsumerScope(scope), {
    q: params.q.trim() || null,
    pageSize: params.pageSize,
  });
}

/** 生成消费应用详情缓存键。 */
export function buildConsumerDetailQueryKey(scope: QueryKeyScope, appId: string): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.detail, buildConsumerScope(scope), { appId });
}

/** 生成消费应用开放范围分页缓存键。 */
export function buildConsumerGrantsQueryKey(
  scope: QueryKeyScope,
  appId: string,
  pageSize: number,
): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.grants, buildConsumerScope(scope), {
    appId,
    pageSize,
  });
}

/** 生成消费应用客户端分页缓存键。 */
export function buildConsumerClientsQueryKey(
  scope: QueryKeyScope,
  appId: string,
  pageSize: number,
): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.clients, buildConsumerScope(scope), {
    appId,
    pageSize,
  });
}

/** 生成消费应用接入信息缓存键。 */
export function buildConsumerConnectionQueryKey(
  scope: QueryKeyScope,
  appId: string,
): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.connection, buildConsumerScope(scope), { appId });
}

/** 生成消费应用开放变更记录缓存键，按成员、授权代次、发布号与应用严格隔离。 */
export function buildConsumerChangesQueryKey(
  scope: QueryKeyScope,
  appId: string,
): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.changes, buildConsumerScope(scope), { appId });
}

/** 生成消费应用近 30 天工具调用报告缓存键（仅管理员使用）。 */
export function buildConsumerCallsQueryKey(
  scope: QueryKeyScope,
  appId: string,
): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.calls, buildConsumerScope(scope), { appId });
}

/** 生成成员预览缓存键，严格绑定成员编号、客户端登记编号与授权代次。 */
export function buildConsumerPreviewQueryKey(
  scope: QueryKeyScope,
  params: { appId: string; memberId: string; clientId: string },
): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.preview, buildConsumerScope(scope), {
    appId: params.appId,
    memberId: params.memberId,
    clientId: params.clientId,
  });
}

/** 生成在用成员候选分页缓存键（仅管理员使用）。 */
export function buildActiveMembersQueryKey(
  scope: QueryKeyScope,
  params: { q: string; pageSize: number },
): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.activeMembers, buildConsumerScope(scope), {
    q: params.q.trim() || null,
    pageSize: params.pageSize,
  });
}

/** 生成单个成员详情缓存键（仅管理员用于重挂后核验预览成员状态与显示名）。 */
export function buildMemberDetailQueryKey(scope: QueryKeyScope, memberId: string): ScopedQueryKey {
  return buildQueryKey(CONSUMER_RESOURCES.memberDetail, buildConsumerScope(scope), { memberId });
}

/** 分页列出可见消费应用，支持按名称或 API 名筛选。 */
export async function listConsumers(
  requestClient: RequestClient,
  params: ListConsumersParams = {},
  signal?: AbortSignal,
): Promise<ConsumerPage> {
  const url = buildUrlWithQuery(CONSUMERS_API_PREFIX, {
    q: normalizeOptionalString(params.q),
    pageSize: params.pageSize,
    cursor: normalizeOptionalString(params.cursor),
  });
  const response = await requestClient.get<ConsumerPage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 读取单个消费应用详情及当前强 ETag。 */
export async function getConsumer(
  requestClient: RequestClient,
  appId: string,
  signal?: AbortSignal,
): Promise<ConsumerDetailRecord> {
  const response = await requestClient.get<Consumer>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}`,
    { signal },
  );
  return {
    data: response.data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(response.data.revision),
  };
}

/** 新建消费应用（创建时不带 If-Match）。 */
export async function createConsumer(
  requestClient: RequestClient,
  body: CreateConsumer,
  options: ConsumerWriteOptions = {},
): Promise<ConsumerWriteReceipt> {
  const response = await requestClient.post<ChangeReceipt>(CONSUMERS_API_PREFIX, body, {
    idempotencyKey: options.idempotencyKey,
    signal: options.signal,
  });
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 更新消费应用基本信息，必须携带当前应用修订的 If-Match。 */
export async function updateConsumer(
  requestClient: RequestClient,
  appId: string,
  body: UpdateConsumer,
  options: ConditionalConsumerWriteOptions,
): Promise<ConsumerWriteReceipt> {
  const response = await requestClient.patch<ChangeReceipt>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}`,
    body,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 停用消费应用，必须携带应用修订 If-Match。 */
export async function disableConsumer(
  requestClient: RequestClient,
  appId: string,
  options: ConditionalConsumerWriteOptions,
): Promise<ConsumerWriteReceipt> {
  const response = await requestClient.post<ChangeReceipt>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/disable`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 恢复启用消费应用，必须携带应用修订 If-Match。 */
export async function enableConsumer(
  requestClient: RequestClient,
  appId: string,
  options: ConditionalConsumerWriteOptions,
): Promise<ConsumerWriteReceipt> {
  const response = await requestClient.post<ChangeReceipt>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/enable`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 分页列出消费应用当前有权查看的开放范围及应用修订 ETag。 */
export async function listConsumerGrants(
  requestClient: RequestClient,
  appId: string,
  params: ListConsumerSubresourceParams = {},
  signal?: AbortSignal,
): Promise<ConsumerGrantPageRecord> {
  const url = buildUrlWithQuery(`${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/grants`, {
    pageSize: params.pageSize,
    cursor: normalizeOptionalString(params.cursor),
  });
  const response = await requestClient.get<ConsumerGrantPage>(url, { signal });
  const data: ConsumerGrantPage = {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
    revision: response.data.revision,
  };
  return {
    data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(data.revision),
  };
}

/** 开放或更新单个已发布资源的授权操作与属性。 */
export async function setConsumerGrant(
  requestClient: RequestClient,
  appId: string,
  resourceId: string,
  body: GrantInput,
  options: ConditionalConsumerWriteOptions,
): Promise<ConsumerWriteReceipt> {
  const response = await requestClient.put<ChangeReceipt>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/grants/${encodeURIComponent(resourceId)}`,
    body,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 撤回消费应用对单个资源的开放授权。 */
export async function revokeConsumerGrant(
  requestClient: RequestClient,
  appId: string,
  resourceId: string,
  options: ConditionalConsumerWriteOptions,
): Promise<ConsumerWriteReceipt> {
  const response = await requestClient.delete<ChangeReceipt>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/grants/${encodeURIComponent(resourceId)}`,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 分页列出消费应用登记的客户端及应用修订 ETag。 */
export async function listConsumerClients(
  requestClient: RequestClient,
  appId: string,
  params: ListConsumerSubresourceParams = {},
  signal?: AbortSignal,
): Promise<ConsumerClientPageRecord> {
  const url = buildUrlWithQuery(`${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/clients`, {
    pageSize: params.pageSize,
    cursor: normalizeOptionalString(params.cursor),
  });
  const response = await requestClient.get<ConsumerClientPage>(url, { signal });
  const data: ConsumerClientPage = {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
    revision: response.data.revision,
  };
  return {
    data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(data.revision),
  };
}

/** 为消费应用登记新的外部客户端 ID 与用途。 */
export async function registerConsumerClient(
  requestClient: RequestClient,
  appId: string,
  body: RegisterClient,
  options: ConditionalConsumerWriteOptions,
): Promise<ConsumerWriteReceipt> {
  const response = await requestClient.post<ChangeReceipt>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/clients`,
    body,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 移除已登记的客户端（路径参数使用服务端登记编号 id，非外部 clientId）。 */
export async function removeConsumerClient(
  requestClient: RequestClient,
  appId: string,
  clientRegistrationId: string,
  options: ConditionalConsumerWriteOptions,
): Promise<ConsumerWriteReceipt> {
  const response = await requestClient.delete<ChangeReceipt>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/clients/${encodeURIComponent(clientRegistrationId)}`,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatConsumerRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 获取消费应用的接入地址、本体标识、受众和令牌范围。 */
export async function getConsumerConnection(
  requestClient: RequestClient,
  appId: string,
  signal?: AbortSignal,
): Promise<ConsumerConnection> {
  const response = await requestClient.get<ConsumerConnection>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/connection`,
    { signal },
  );
  return response.data;
}

/** 分页读取消费应用的开放、发布与启停变更记录；首次调用省略 after，续页传上页返回的 after。 */
export async function listConsumerChanges(
  requestClient: RequestClient,
  appId: string,
  params: { after?: number } = {},
  signal?: AbortSignal,
): Promise<ConsumerChangePage> {
  const url = buildUrlWithQuery(`${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/changes`, {
    after: typeof params.after === 'number' ? params.after : undefined,
  });
  const response = await requestClient.get<ConsumerChangePage>(url, { signal });
  return {
    after: typeof response.data?.after === 'number' ? response.data.after : 0,
    hasMore: Boolean(response.data?.hasMore),
    items: Array.isArray(response.data?.items) ? response.data.items : [],
  };
}

/** 读取消费应用近 30 天（UTC）工具调用统计与参数错误/未找到占比（仅管理员可调用）。 */
export async function getConsumerCalls(
  requestClient: RequestClient,
  appId: string,
  signal?: AbortSignal,
): Promise<ConsumerCalls> {
  const response = await requestClient.get<ConsumerCalls>(
    `${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/calls`,
    { signal },
  );
  return {
    asOf: response.data.asOf,
    calls: response.data.calls,
    invalid: response.data.invalid,
    errorRate: typeof response.data.errorRate === 'number' ? response.data.errorRate : null,
    items: Array.isArray(response.data?.items) ? response.data.items : [],
  };
}

/** 按指定在用成员和本应用客户端登记编号 id 预览服务端计算的授权上限与可见定义。 */
export async function previewConsumer(
  requestClient: RequestClient,
  appId: string,
  params: { memberId: string; clientId: string },
  signal?: AbortSignal,
): Promise<ConsumerPreview> {
  const url = buildUrlWithQuery(`${CONSUMERS_API_PREFIX}/${encodeURIComponent(appId)}/preview`, {
    member: params.memberId,
    client: params.clientId,
  });
  const response = await requestClient.get<ConsumerPreview>(url, { signal });
  return response.data;
}

/** 分页查询在用成员列表，仅用于管理员选择应用负责人与预览成员。 */
export async function listActiveMembers(
  requestClient: RequestClient,
  params: ListActiveMembersParams = {},
  signal?: AbortSignal,
): Promise<MemberPage> {
  const url = buildUrlWithQuery(MEMBERS_API_PREFIX, {
    status: 'active',
    q: normalizeOptionalString(params.q),
    pageSize: params.pageSize,
    cursor: normalizeOptionalString(params.cursor),
  });
  const response = await requestClient.get<MemberPage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 读取单个成员详情，仅用于管理员在重挂后核验已选预览成员仍在用并获取名称。 */
export async function getMember(
  requestClient: RequestClient,
  memberId: string,
  signal?: AbortSignal,
): Promise<Member> {
  const response = await requestClient.get<Member>(
    `${MEMBERS_API_PREFIX}/${encodeURIComponent(memberId)}`,
    { signal },
  );
  return response.data;
}

/** 清除所有消费应用预览缓存，防止切换应用、成员、客户端或授权变更后残留旧预览。 */
export function clearConsumerPreviewCache(queryClient: QueryClient): void {
  queryClient.removeQueries({
    predicate: (query) => query.queryKey[0] === CONSUMER_RESOURCES.preview,
  });
}

/** 清除指定应用（或全部应用）的开放变更记录缓存，确保刷新、权限变动或 410 重读时从保留期首项开始。 */
export function clearConsumerChangesCache(queryClient: QueryClient, appId?: string): void {
  queryClient.removeQueries({
    predicate: (query) => {
      if (query.queryKey[0] !== CONSUMER_RESOURCES.changes) {
        return false;
      }
      if (!appId) {
        return true;
      }
      const params = query.queryKey[2] as { appId?: string } | undefined;
      return params?.appId === appId;
    },
  });
}

/** 失效消费应用列表、详情、开放范围、客户端、变更记录、调用报告与预览缓存，确保变更后读取最新修订与权限。 */
export async function invalidateConsumerQueries(
  queryClient: QueryClient,
  appId?: string,
): Promise<void> {
  clearConsumerPreviewCache(queryClient);
  clearConsumerChangesCache(queryClient, appId);
  await queryClient.invalidateQueries({
    predicate: (query) => {
      const resource = query.queryKey[0];
      if (resource === CONSUMER_RESOURCES.list) {
        return true;
      }
      if (
        resource !== CONSUMER_RESOURCES.detail &&
        resource !== CONSUMER_RESOURCES.grants &&
        resource !== CONSUMER_RESOURCES.clients &&
        resource !== CONSUMER_RESOURCES.connection &&
        resource !== CONSUMER_RESOURCES.calls
      ) {
        return false;
      }
      if (!appId) {
        return true;
      }
      const params = query.queryKey[2] as { appId?: string } | undefined;
      return params?.appId === appId;
    },
  });
}
