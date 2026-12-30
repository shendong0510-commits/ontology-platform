// 数据连接 API 适配层：统一封装 Iceberg Catalog、元数据服务、连接登记与检测任务接口，并提供连接可用性检查及缓存刷新辅助。
import type { QueryClient } from '@tanstack/react-query';
import {
  buildUrlWithQuery,
  formatRevisionEtag,
} from './accessApi';
import {
  type AccessSourceContext,
  type ConnectionListResult,
} from './accessSources';
import type {
  ChangeReceipt,
  ConnectionChange,
  ConnectionCheck,
  ConnectionInput,
  ConnectionPage,
  ConnectionReport,
  DataCatalogs,
  DataConnection,
  DataJob,
  MetadataService,
  MetadataServices,
  ProbeTask,
} from './generated';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';

export type {
  ChangeReceipt,
  ConnectionChange,
  ConnectionCheck,
  ConnectionInput,
  ConnectionPage,
  ConnectionReport,
  DataCatalogs,
  DataConnection,
  DataJob,
  MetadataService,
  MetadataServices,
  ProbeTask,
};

export const DATA_API_PREFIX = '/api/v1/data';

export const DATA_CONNECTION_RESOURCES = {
  accessConnections: 'access:connections',
  list: 'data:connections:list',
  detail: 'data:connections:detail',
  catalogs: 'data:catalogs',
  metadataServices: 'data:metadata-services',
} as const;

export interface DataConnectionDetailRecord {
  data: DataConnection;
  etag: string;
}

export interface ListDataConnectionsParams {
  domain?: string | null;
  status?: 'enabled' | 'disabled' | null;
  cursor?: string | null;
  pageSize?: number;
}

export interface GetDataConnectionOptions {
  domain?: string | null;
  signal?: AbortSignal;
}

export interface CreateDataConnectionOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface UpdateDataConnectionOptions {
  etag: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ProbeDataConnectionOptions {
  etag: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface InvalidateDataConnectionOptions {
  connectionId?: string;
  includeCatalogs?: boolean;
}

/** 规范化可选分组查询参数：非空字符串才透传，空值省略以兼容管理员全局视图。 */
function normalizeDomainParam(domain: string | null | undefined): string | undefined {
  const trimmed = domain?.trim();
  return trimmed ? trimmed : undefined;
}

/** 生成数据连接分页列表缓存键，按当前成员、授权代次、分组与筛选条件隔离。 */
export function buildDataConnectionsListQueryKey(
  scope: QueryKeyScope,
  params: ListDataConnectionsParams,
): ScopedQueryKey {
  return buildQueryKey(DATA_CONNECTION_RESOURCES.list, scope, {
    domain: normalizeDomainParam(params.domain) ?? null,
    status: params.status ?? null,
    cursor: params.cursor?.trim() || null,
    pageSize: params.pageSize ?? null,
  });
}

/** 生成单个数据连接详情缓存键，按当前作用域与连接编号隔离。 */
export function buildDataConnectionDetailQueryKey(
  scope: QueryKeyScope,
  id: string,
  domain?: string | null,
): ScopedQueryKey {
  return buildQueryKey(DATA_CONNECTION_RESOURCES.detail, scope, {
    id,
    domain: normalizeDomainParam(domain) ?? null,
  });
}

/** 生成管理员可登记目录列表缓存键；可传入打开会话编号以隔离多次打开。 */
export function buildDataCatalogsQueryKey(
  scope: QueryKeyScope,
  openSession?: number,
): ScopedQueryKey {
  return buildQueryKey(
    DATA_CONNECTION_RESOURCES.catalogs,
    scope,
    openSession === undefined ? undefined : { openSession },
  );
}

/** 生成管理员已登记元数据服务列表缓存键。 */
export function buildMetadataServicesQueryKey(scope: QueryKeyScope): ScopedQueryKey {
  return buildQueryKey(DATA_CONNECTION_RESOURCES.metadataServices, scope);
}

/**
 * 供初始化进度条判定“是否已有至少一个已启用连接”的轻量读取适配。
 * 仅请求 /api/v1/data/connections?status=enabled&pageSize=1，返回本次 items 且省略 next，避免按游标续读全量列表。
 */
export async function listEnabledConnectionsForAccess(
  context: AccessSourceContext,
): Promise<ConnectionListResult> {
  const url = buildUrlWithQuery(`${DATA_API_PREFIX}/connections`, {
    status: 'enabled',
    pageSize: 1,
  });
  const response = await context.requestClient.get<ConnectionPage>(url, {
    signal: context.signal,
  });
  const items = Array.isArray(response.data?.items)
    ? response.data.items
        .filter((item) => item.status === 'enabled')
        .map((item) => ({
          id: item.id,
          name: item.name,
          status: item.status,
        }))
    : [];

  return { items };
}

/** 管理员读取可登记的 Doris Iceberg 目录名清单（不含内部目录与连接参数）。 */
export async function listDataCatalogs(
  requestClient: RequestClient,
  signal?: AbortSignal,
): Promise<DataCatalogs> {
  const response = await requestClient.get<DataCatalogs>(`${DATA_API_PREFIX}/catalogs`, {
    signal,
  });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
  };
}

/** 管理员读取部署配置中已登记的元数据服务名称与地址，供登记或修改连接时按名称选择。 */
export async function listMetadataServices(
  requestClient: RequestClient,
  signal?: AbortSignal,
): Promise<MetadataServices> {
  const response = await requestClient.get<MetadataServices>(
    `${DATA_API_PREFIX}/metadata-services`,
    { signal },
  );
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
  };
}

/** 按单页游标读取数据连接列表（不全量续读）；当前分组非空时附带 domain 参数。 */
export async function listDataConnections(
  requestClient: RequestClient,
  params: ListDataConnectionsParams = {},
  signal?: AbortSignal,
): Promise<ConnectionPage> {
  const url = buildUrlWithQuery(`${DATA_API_PREFIX}/connections`, {
    domain: normalizeDomainParam(params.domain),
    status: params.status ?? undefined,
    cursor: params.cursor?.trim() || undefined,
    pageSize: params.pageSize,
  });
  const response = await requestClient.get<ConnectionPage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 读取单个数据连接详情与强 ETag；当前分组非空时附带 domain 参数。 */
export async function getDataConnection(
  requestClient: RequestClient,
  id: string,
  options: GetDataConnectionOptions = {},
): Promise<DataConnectionDetailRecord> {
  const url = buildUrlWithQuery(
    `${DATA_API_PREFIX}/connections/${encodeURIComponent(id)}`,
    {
      domain: normalizeDomainParam(options.domain),
    },
  );
  const response = await requestClient.get<DataConnection>(url, {
    signal: options.signal,
  });
  return {
    data: response.data,
    etag: response.meta.etag ?? formatRevisionEtag(response.data.revision),
  };
}

/**
 * 预检待登记连接配置，仅返回本次检测报告而不落库。
 * 按契约仅携带 X-CSRF-Token（不附带 Idempotency-Key 与 If-Match）。
 */
export async function previewDataConnection(
  requestClient: RequestClient,
  input: ConnectionInput,
  signal?: AbortSignal,
): Promise<ConnectionReport> {
  const response = await requestClient.post<ConnectionReport>(
    `${DATA_API_PREFIX}/connections/probe`,
    input,
    {
      idempotent: false,
      signal,
    },
  );
  return response.data;
}

/**
 * 登记数据连接；服务端复测后仅返回编号与修订号，调用方须随后读取详情以展示真实状态。
 * 按契约携带 X-CSRF-Token 与 Idempotency-Key。
 */
export async function createDataConnection(
  requestClient: RequestClient,
  input: ConnectionInput,
  options: CreateDataConnectionOptions = {},
): Promise<ChangeReceipt> {
  const response = await requestClient.post<ChangeReceipt>(
    `${DATA_API_PREFIX}/connections`,
    input,
    {
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    },
  );
  return response.data;
}

/**
 * 修改连接配置或单独切换启停状态；按契约携带 X-CSRF-Token、Idempotency-Key 与 If-Match。
 * 注意：修改配置不得包含 catalog，停用或重新启用须单独提交 { enabled: false | true }。
 */
export async function updateDataConnection(
  requestClient: RequestClient,
  id: string,
  change: ConnectionChange,
  options: UpdateDataConnectionOptions,
): Promise<ChangeReceipt> {
  const response = await requestClient.patch<ChangeReceipt>(
    `${DATA_API_PREFIX}/connections/${encodeURIComponent(id)}`,
    change,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/**
 * 触发已登记连接的异步重新检测，返回 202 任务编号供轮询；按契约携带 X-CSRF-Token、Idempotency-Key 与 If-Match。
 */
export async function probeDataConnection(
  requestClient: RequestClient,
  id: string,
  options: ProbeDataConnectionOptions,
): Promise<ProbeTask> {
  const response = await requestClient.post<ProbeTask>(
    `${DATA_API_PREFIX}/connections/${encodeURIComponent(id)}/probe`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 查询数据接入异步任务状态；任务 succeeded 仅代表执行完毕，须结合连接详情中的 report 判断结论。 */
export async function getDataJob(
  requestClient: RequestClient,
  jobId: string,
  signal?: AbortSignal,
): Promise<DataJob> {
  const response = await requestClient.get<DataJob>(
    `${DATA_API_PREFIX}/jobs/${encodeURIComponent(jobId)}`,
    { signal },
  );
  return response.data;
}

/** 判断查询缓存键是否命中当前成员与授权代次作用域，防止跨身份或跨代次误刷缓存。 */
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

/**
 * 在登记、修改、停用、启用或复测完成后，刷新当前成员与授权代次范围内的
 * access:connections（初始化进度）、连接列表与详情缓存，按需同步刷新目录候选。
 */
export async function invalidateDataConnectionQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  options: InvalidateDataConnectionOptions = {},
): Promise<void> {
  const targetResources = new Set<string>([
    DATA_CONNECTION_RESOURCES.accessConnections,
    DATA_CONNECTION_RESOURCES.list,
    DATA_CONNECTION_RESOURCES.detail,
  ]);
  if (options.includeCatalogs) {
    targetResources.add(DATA_CONNECTION_RESOURCES.catalogs);
  }

  await queryClient.invalidateQueries({
    predicate: (query) => {
      const [resource, keyScope, params] = query.queryKey;
      if (typeof resource !== 'string' || !targetResources.has(resource)) {
        return false;
      }
      if (!matchesMemberScope(keyScope, scope)) {
        return false;
      }
      if (
        resource === DATA_CONNECTION_RESOURCES.detail &&
        options.connectionId &&
        params &&
        typeof params === 'object'
      ) {
        const paramId = (params as { id?: unknown }).id;
        return paramId === options.connectionId;
      }
      return true;
    },
  });
}
