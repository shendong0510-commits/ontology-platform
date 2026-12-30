// 数据表与目录同步 API 适配层：统一封装表清单、命名空间、表详情、样本统计、依赖映射、目录同步与身份确认接口。
import type { QueryClient } from '@tanstack/react-query';
import { buildUrlWithQuery, formatRevisionEtag } from './accessApi';
import { DATA_API_PREFIX, DATA_CONNECTION_RESOURCES } from './dataConnections';
import type {
  ChangeReceipt,
  ColumnChange,
  ColumnProfile,
  DataJob,
  DataMappings,
  DataNamespaces,
  DataProfile,
  DataTable,
  DataTableDetail,
  DataTablePage,
  IdentityConfirmation,
  ProbeTask,
  SourceColumn,
  TableMapping,
} from './generated';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';

export type {
  ChangeReceipt,
  ColumnChange,
  ColumnProfile,
  DataJob,
  DataMappings,
  DataNamespaces,
  DataProfile,
  DataTable,
  DataTableDetail,
  DataTablePage,
  IdentityConfirmation,
  ProbeTask,
  SourceColumn,
  TableMapping,
};

export const DATA_TABLE_RESOURCES = {
  list: 'data:tables:list',
  namespaces: 'data:namespaces',
  detail: 'data:tables:detail',
  profile: 'data:tables:profile',
  mappings: 'data:mappings',
} as const;

export interface DataTableDetailRecord {
  data: DataTableDetail;
  etag: string;
}

export interface ListDataTablesParams {
  domain?: string | null;
  connection?: string | null;
  namespace?: string | null;
  q?: string | null;
  inUse?: boolean | null;
  cursor?: string | null;
  pageSize?: number;
}

export interface ListDataNamespacesParams {
  domain?: string | null;
  connection: string;
}

export interface GetDataTableOptions {
  domain?: string | null;
  signal?: AbortSignal;
}

export interface GetDataTableProfileParams {
  domain?: string | null;
  revision: number;
}

export interface ListDataMappingsParams {
  domain?: string | null;
  table: string;
}

export interface SyncDataCatalogOptions {
  etag: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ConfirmDataTableIdentityOptions {
  etag: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface InvalidateDataCatalogOptions {
  connectionId?: string;
  tableId?: string;
  includeConnections?: boolean;
}

/** 规范化可选分组查询参数：非空字符串才透传，空值省略以兼容管理员全局视图。 */
function normalizeOptionalParam(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** 生成数据表分页列表缓存键，按当前作用域与筛选条件严格隔离。 */
export function buildDataTablesListQueryKey(
  scope: QueryKeyScope,
  params: ListDataTablesParams,
): ScopedQueryKey {
  return buildQueryKey(DATA_TABLE_RESOURCES.list, scope, {
    domain: normalizeOptionalParam(params.domain) ?? null,
    connection: normalizeOptionalParam(params.connection) ?? null,
    namespace: normalizeOptionalParam(params.namespace) ?? null,
    q: normalizeOptionalParam(params.q) ?? null,
    inUse: typeof params.inUse === 'boolean' ? params.inUse : null,
    cursor: normalizeOptionalParam(params.cursor) ?? null,
    pageSize: params.pageSize ?? null,
  });
}

/** 生成指定连接下的命名空间清单缓存键。 */
export function buildDataNamespacesQueryKey(
  scope: QueryKeyScope,
  connectionId: string,
  domain?: string | null,
): ScopedQueryKey {
  return buildQueryKey(DATA_TABLE_RESOURCES.namespaces, scope, {
    connection: connectionId.trim(),
    domain: normalizeOptionalParam(domain) ?? null,
  });
}

/** 生成单张数据表详情缓存键。 */
export function buildDataTableDetailQueryKey(
  scope: QueryKeyScope,
  tableId: string,
  domain?: string | null,
): ScopedQueryKey {
  return buildQueryKey(DATA_TABLE_RESOURCES.detail, scope, {
    id: tableId,
    domain: normalizeOptionalParam(domain) ?? null,
  });
}

/** 生成数据表样本统计缓存键，显式绑定表修订号以避免错配旧结构统计。 */
export function buildDataTableProfileQueryKey(
  scope: QueryKeyScope,
  tableId: string,
  revision: number,
  domain?: string | null,
): ScopedQueryKey {
  return buildQueryKey(DATA_TABLE_RESOURCES.profile, scope, {
    id: tableId,
    revision,
    domain: normalizeOptionalParam(domain) ?? null,
  });
}

/** 生成单张数据表发布依赖映射缓存键。 */
export function buildDataTableMappingsQueryKey(
  scope: QueryKeyScope,
  tableId: string,
  domain?: string | null,
): ScopedQueryKey {
  return buildQueryKey(DATA_TABLE_RESOURCES.mappings, scope, {
    table: tableId,
    domain: normalizeOptionalParam(domain) ?? null,
  });
}

/**
 * 按单页游标查询数据表清单（不续读全量）。
 * 列表不含已被替换的旧表；非管理员必须传入当前授权分组。
 */
export async function listDataTables(
  requestClient: RequestClient,
  params: ListDataTablesParams = {},
  signal?: AbortSignal,
): Promise<DataTablePage> {
  const url = buildUrlWithQuery(`${DATA_API_PREFIX}/tables`, {
    domain: normalizeOptionalParam(params.domain),
    connection: normalizeOptionalParam(params.connection),
    namespace: normalizeOptionalParam(params.namespace),
    q: normalizeOptionalParam(params.q),
    inUse: typeof params.inUse === 'boolean' ? String(params.inUse) : undefined,
    cursor: normalizeOptionalParam(params.cursor),
    pageSize: params.pageSize,
  });
  const response = await requestClient.get<DataTablePage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 查询指定已登记连接同步范围内的命名空间清单；connection 为必填参数。 */
export async function listDataNamespaces(
  requestClient: RequestClient,
  params: ListDataNamespacesParams,
  signal?: AbortSignal,
): Promise<DataNamespaces> {
  const url = buildUrlWithQuery(`${DATA_API_PREFIX}/namespaces`, {
    domain: normalizeOptionalParam(params.domain),
    connection: params.connection.trim(),
  });
  const response = await requestClient.get<DataNamespaces>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
  };
}

/** 读取单张数据表当前结构、最近变化与强 ETag；支持按表编号单读已被替换的旧表。 */
export async function getDataTable(
  requestClient: RequestClient,
  tableId: string,
  options: GetDataTableOptions = {},
): Promise<DataTableDetailRecord> {
  const url = buildUrlWithQuery(`${DATA_API_PREFIX}/tables/${encodeURIComponent(tableId)}`, {
    domain: normalizeOptionalParam(options.domain),
  });
  const response = await requestClient.get<DataTableDetail>(url, {
    signal: options.signal,
  });
  const data = response.data;
  return {
    data: {
      ...data,
      columns: Array.isArray(data?.columns) ? data.columns : [],
      changes: Array.isArray(data?.changes) ? data.changes : [],
      partition: Array.isArray(data?.partition) ? data.partition : [],
    },
    etag: response.meta.etag ?? formatRevisionEtag(data.table.revision),
  };
}

/**
 * 读取限定表修订号下的聚合样本统计（最多前 1,000 行），只返回列级计数，不返回源表行值。
 * 调用方应在表无快照、身份待确认或已消失/替换时跳过请求。
 */
export async function getDataTableProfile(
  requestClient: RequestClient,
  tableId: string,
  params: GetDataTableProfileParams,
  signal?: AbortSignal,
): Promise<DataProfile> {
  const url = buildUrlWithQuery(
    `${DATA_API_PREFIX}/tables/${encodeURIComponent(tableId)}/profile`,
    {
      domain: normalizeOptionalParam(params.domain),
      revision: params.revision,
    },
  );
  const response = await requestClient.get<DataProfile>(url, { signal });
  return {
    snapshotId: response.data?.snapshotId ?? '',
    rows: typeof response.data?.rows === 'number' ? response.data.rows : 0,
    columns: Array.isArray(response.data?.columns) ? response.data.columns : [],
  };
}

/** 查询单张数据表在发布目录中的可见使用映射及是否存在不可见的其他分组引用。 */
export async function listDataMappings(
  requestClient: RequestClient,
  params: ListDataMappingsParams,
  signal?: AbortSignal,
): Promise<DataMappings> {
  const url = buildUrlWithQuery(`${DATA_API_PREFIX}/mappings`, {
    domain: normalizeOptionalParam(params.domain),
    table: params.table,
  });
  const response = await requestClient.get<DataMappings>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    hidden: Boolean(response.data?.hidden),
    available: Boolean(response.data?.available),
  };
}

/**
 * 管理员触发指定连接的目录同步，请求体为空，返回 202 异步任务编号。
 * 按契约携带 X-CSRF-Token、Idempotency-Key 与连接修订对应的 If-Match。
 */
export async function syncDataCatalog(
  requestClient: RequestClient,
  connectionId: string,
  options: SyncDataCatalogOptions,
): Promise<ProbeTask> {
  const response = await requestClient.post<ProbeTask>(
    `${DATA_API_PREFIX}/connections/${encodeURIComponent(connectionId)}/sync`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/**
 * 管理员在核实身份后确认处于 listed 且 pending 状态的数据表身份。
 * 必须提供非空确认依据与表详情 ETag（If-Match）；确认身份不会自动接回旧映射。
 */
export async function confirmDataTableIdentity(
  requestClient: RequestClient,
  tableId: string,
  confirmation: IdentityConfirmation,
  options: ConfirmDataTableIdentityOptions,
): Promise<ChangeReceipt> {
  const response = await requestClient.post<ChangeReceipt>(
    `${DATA_API_PREFIX}/tables/${encodeURIComponent(tableId)}/confirm-identity`,
    { basis: confirmation.basis.trim() },
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 判断查询缓存键是否属于当前成员与授权代次，防止跨身份误刷新。 */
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

const CATALOG_CACHE_RESOURCES = new Set<string>([
  DATA_TABLE_RESOURCES.list,
  DATA_TABLE_RESOURCES.namespaces,
  DATA_TABLE_RESOURCES.detail,
  DATA_TABLE_RESOURCES.profile,
  DATA_TABLE_RESOURCES.mappings,
]);

function matchesTableCatalogQuery(
  queryKey: readonly unknown[],
  scope: QueryKeyScope,
  tableId?: string,
): boolean {
  const [resource, keyScope, params] = queryKey;
  if (typeof resource !== 'string' || !CATALOG_CACHE_RESOURCES.has(resource)) {
    return false;
  }
  if (!matchesMemberScope(keyScope, scope)) {
    return false;
  }

  if (
    tableId &&
    (resource === DATA_TABLE_RESOURCES.detail ||
      resource === DATA_TABLE_RESOURCES.profile ||
      resource === DATA_TABLE_RESOURCES.mappings) &&
    params &&
    typeof params === 'object'
  ) {
    const record = params as { id?: unknown; table?: unknown };
    const paramId = resource === DATA_TABLE_RESOURCES.mappings ? record.table : record.id;
    return paramId === tableId;
  }

  return true;
}

/**
 * 清除当前成员与授权代次下未挂载的数据表目录缓存（列表、命名空间、详情、统计、依赖），
 * 防止目录变化后切回表页时第一帧吐出旧结论或以旧修订触发统计请求；不改动作用域内的分页与位置状态。
 */
export function removeInactiveDataCatalogQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  options: Pick<InvalidateDataCatalogOptions, 'tableId'> = {},
): void {
  queryClient.removeQueries({
    type: 'inactive',
    predicate: (query) => matchesTableCatalogQuery(query.queryKey, scope, options.tableId),
  });
}

/**
 * 移除指定数据表在本成员与授权代次下的全部已缓存样本统计（含历史修订），避免旧统计跨修订残留。
 */
export function removeDataTableProfileQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  tableId: string,
): void {
  queryClient.removeQueries({
    predicate: (query) => {
      const [resource, keyScope, params] = query.queryKey;
      if (resource !== DATA_TABLE_RESOURCES.profile || !matchesMemberScope(keyScope, scope)) {
        return false;
      }
      if (!params || typeof params !== 'object') {
        return false;
      }
      return (params as { id?: unknown }).id === tableId;
    },
  });
}

/**
 * 在目录同步完成或确认表身份后，先清掉当前成员与授权代次下未挂载的旧表目录缓存，
 * 再刷新其余已挂载的表目录及可选连接缓存。
 */
export async function invalidateDataCatalogQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  options: InvalidateDataCatalogOptions = {},
): Promise<void> {
  removeInactiveDataCatalogQueries(queryClient, scope, { tableId: options.tableId });

  await queryClient.invalidateQueries({
    predicate: (query) => {
      if (matchesTableCatalogQuery(query.queryKey, scope, options.tableId)) {
        return true;
      }
      if (!options.includeConnections) {
        return false;
      }
      const [resource, keyScope, params] = query.queryKey;
      if (
        resource !== DATA_CONNECTION_RESOURCES.list &&
        resource !== DATA_CONNECTION_RESOURCES.detail
      ) {
        return false;
      }
      if (!matchesMemberScope(keyScope, scope)) {
        return false;
      }
      if (
        options.connectionId &&
        resource === DATA_CONNECTION_RESOURCES.detail &&
        params &&
        typeof params === 'object'
      ) {
        return (params as { id?: unknown }).id === options.connectionId;
      }
      return true;
    },
  });
}
