// 数据状态、快照核验历史、表级水位/时区设置与精确计数 API 适配层，统一复用 /api/v1/data 与 RequestClient。
import type { QueryClient } from '@tanstack/react-query';
import { buildUrlWithQuery } from './accessApi';
import { DATA_API_PREFIX } from './dataConnections';
import { DATA_TABLE_RESOURCES } from './dataTables';
import type {
  ChangeReceipt,
  DataCheckState,
  DataExactCount,
  DataJob,
  DataSnapshot,
  DataSnapshotPage,
  DataStatusPage,
  DataTableSettings,
  DataTableStatus,
  DataWatermark,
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
  DataCheckState,
  DataExactCount,
  DataJob,
  DataSnapshot,
  DataSnapshotPage,
  DataStatusPage,
  DataTableSettings,
  DataTableStatus,
  DataWatermark,
  ProbeTask,
};

export const DATA_STATUS_RESOURCES = {
  status: 'data:status',
  snapshots: 'data:tables:snapshots',
  exactCount: 'data:tables:exact-count',
} as const;

export const MAX_STATUS_TABLE_IDS = 200;

export interface ListDataStatusParams {
  domain?: string | null;
  q?: string | null;
  cursor?: string | null;
  pageSize?: number;
  tableIds?: readonly string[];
}

export interface ListDataSnapshotsParams {
  domain?: string | null;
  cursor?: string | null;
  pageSize?: number;
}

export interface UpdateDataTableSettingsOptions {
  etag: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface RecheckDataTableOptions {
  domain?: string | null;
  etag: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface StartDataExactCountOptions {
  etag: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface GetDataStatusJobOptions {
  domain?: string | null;
  signal?: AbortSignal;
}

export interface InvalidateDataStatusOptions {
  tableId?: string;
  includeDetail?: boolean;
  includeSnapshots?: boolean;
  includeExactCount?: boolean;
}

function normalizeOptionalParam(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** 去重并裁剪 tableId 列表至接口允许上限（最多 200 项）。 */
export function normalizeStatusTableIds(tableIds?: readonly string[]): string[] {
  if (!tableIds || tableIds.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tableIds) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_STATUS_TABLE_IDS) {
      break;
    }
  }
  return result;
}

/** 生成数据状态列表或按表批量状态查询缓存键，按当前作用域严格隔离。 */
export function buildDataStatusQueryKey(
  scope: QueryKeyScope,
  params: ListDataStatusParams = {},
): ScopedQueryKey {
  const normalizedIds = normalizeStatusTableIds(params.tableIds);
  const sortedIds = normalizedIds.length > 0 ? [...normalizedIds].sort() : null;
  return buildQueryKey(DATA_STATUS_RESOURCES.status, scope, {
    domain: normalizeOptionalParam(params.domain) ?? null,
    q: normalizeOptionalParam(params.q) ?? null,
    cursor: normalizeOptionalParam(params.cursor) ?? null,
    pageSize: params.pageSize ?? null,
    tableIds: sortedIds,
  });
}

/** 生成单表快照核验历史分页缓存键。 */
export function buildDataSnapshotsQueryKey(
  scope: QueryKeyScope,
  tableId: string,
  params: ListDataSnapshotsParams = {},
): ScopedQueryKey {
  return buildQueryKey(DATA_STATUS_RESOURCES.snapshots, scope, {
    id: tableId,
    domain: normalizeOptionalParam(params.domain) ?? null,
    cursor: normalizeOptionalParam(params.cursor) ?? null,
    pageSize: params.pageSize ?? null,
  });
}

/** 生成管理员查看单表精确计数状态的缓存键；附带已验证快照号以确保切表或重查切换快照后自动重读。 */
export function buildDataExactCountQueryKey(
  scope: QueryKeyScope,
  tableId: string,
  snapshotId?: string | null,
): ScopedQueryKey {
  return buildQueryKey(DATA_STATUS_RESOURCES.exactCount, scope, {
    id: tableId,
    snapshotId: normalizeOptionalParam(snapshotId) ?? null,
  });
}

/**
 * 按当前发布分页或按 tableId 批量读取在用表的数据状态（读取点、业务覆盖、滞后与重查权限）。
 * 支持重复传递 tableId 查询参数（最多 200 项）。
 */
export async function listDataStatus(
  requestClient: RequestClient,
  params: ListDataStatusParams = {},
  signal?: AbortSignal,
): Promise<DataStatusPage> {
  const query = new URLSearchParams();
  const domain = normalizeOptionalParam(params.domain);
  const q = normalizeOptionalParam(params.q);
  const cursor = normalizeOptionalParam(params.cursor);

  if (domain) {
    query.set('domain', domain);
  }
  if (q) {
    query.set('q', q);
  }
  if (cursor) {
    query.set('cursor', cursor);
  }
  if (typeof params.pageSize === 'number' && Number.isFinite(params.pageSize) && params.pageSize > 0) {
    query.set('pageSize', String(params.pageSize));
  }
  for (const id of normalizeStatusTableIds(params.tableIds)) {
    query.append('tableId', id);
  }

  const search = query.toString();
  const url = search ? `${DATA_API_PREFIX}/status?${search}` : `${DATA_API_PREFIX}/status`;
  const response = await requestClient.get<DataStatusPage>(url, { signal });
  return {
    release: typeof response.data?.release === 'number' ? response.data.release : 0,
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 按最近观察顺序分页读取单张表的主分支快照与当前发布核验记录。 */
export async function listDataSnapshots(
  requestClient: RequestClient,
  tableId: string,
  params: ListDataSnapshotsParams = {},
  signal?: AbortSignal,
): Promise<DataSnapshotPage> {
  const url = buildUrlWithQuery(
    `${DATA_API_PREFIX}/tables/${encodeURIComponent(tableId)}/snapshots`,
    {
      domain: normalizeOptionalParam(params.domain),
      cursor: normalizeOptionalParam(params.cursor),
      pageSize: params.pageSize,
    },
  );
  const response = await requestClient.get<DataSnapshotPage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/**
 * 管理员修改单张表的水位来源、陈旧阈值与表级源端时区（传 null 可清空表级时区）。
 * 按契约携带 X-CSRF-Token、Idempotency-Key 与表修订对应的 If-Match。
 */
export async function updateDataTableSettings(
  requestClient: RequestClient,
  tableId: string,
  settings: DataTableSettings,
  options: UpdateDataTableSettingsOptions,
): Promise<ChangeReceipt> {
  const response = await requestClient.patch<ChangeReceipt>(
    `${DATA_API_PREFIX}/tables/${encodeURIComponent(tableId)}`,
    settings,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/**
 * 触发单张表的重新检查任务，无请求体，返回 202 任务编号。
 * 按契约附带可选 domain、X-CSRF-Token、Idempotency-Key 与表修订对应的 If-Match。
 */
export async function recheckDataTable(
  requestClient: RequestClient,
  tableId: string,
  options: RecheckDataTableOptions,
): Promise<ProbeTask> {
  const url = buildUrlWithQuery(
    `${DATA_API_PREFIX}/tables/${encodeURIComponent(tableId)}/recheck`,
    {
      domain: normalizeOptionalParam(options.domain),
    },
  );
  const response = await requestClient.post<ProbeTask>(url, undefined, {
    idempotencyKey: options.idempotencyKey,
    precondition: { kind: 'existing-resource', etag: options.etag },
    signal: options.signal,
  });
  return response.data;
}

/** 管理员查询单张表最近一次已验证快照精确计数的状态与物理行数。 */
export async function getDataExactCount(
  requestClient: RequestClient,
  tableId: string,
  signal?: AbortSignal,
): Promise<DataExactCount> {
  const response = await requestClient.get<DataExactCount>(
    `${DATA_API_PREFIX}/tables/${encodeURIComponent(tableId)}/exact-count`,
    { signal },
  );
  return response.data;
}

/**
 * 管理员发起单张表已验证快照的精确物理行数统计，无请求体，返回 202 任务编号。
 * 按契约携带 X-CSRF-Token、Idempotency-Key 与表修订对应的 If-Match。
 */
export async function startDataExactCount(
  requestClient: RequestClient,
  tableId: string,
  options: StartDataExactCountOptions,
): Promise<ProbeTask> {
  const response = await requestClient.post<ProbeTask>(
    `${DATA_API_PREFIX}/tables/${encodeURIComponent(tableId)}/exact-count`,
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
 * 查询数据接入异步任务进度（支持非管理员按当前授权分组查询重新检查任务）。
 * 注意：job.state === 'succeeded' 仅代表任务执行完毕，必须随后重读实际表状态或精确计数确认业务结论。
 */
export async function getDataStatusJob(
  requestClient: RequestClient,
  jobId: string,
  options: GetDataStatusJobOptions = {},
): Promise<DataJob> {
  const url = buildUrlWithQuery(
    `${DATA_API_PREFIX}/jobs/${encodeURIComponent(jobId)}`,
    {
      domain: normalizeOptionalParam(options.domain),
    },
  );
  const response = await requestClient.get<DataJob>(url, {
    signal: options.signal,
  });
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

/**
 * 在表设置保存、重新检查完成或精确计数完成后，清理当前成员与授权代次下未挂载的相关旧缓存，
 * 并刷新在途的数据状态、快照历史、精确计数及按需刷新表详情缓存。
 */
export async function invalidateDataStatusQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  options: InvalidateDataStatusOptions = {},
): Promise<void> {
  const {
    tableId,
    includeDetail = false,
    includeSnapshots = true,
    includeExactCount = false,
  } = options;

  const matchesTarget = (query: { queryKey: readonly unknown[] }): boolean => {
    const [resource, keyScope, params] = query.queryKey;
    if (typeof resource !== 'string' || !matchesMemberScope(keyScope, scope)) {
      return false;
    }

    if (resource === DATA_STATUS_RESOURCES.status) {
      return true;
    }

    if (includeSnapshots && resource === DATA_STATUS_RESOURCES.snapshots) {
      if (!tableId) {
        return true;
      }
      return Boolean(params && typeof params === 'object' && (params as { id?: unknown }).id === tableId);
    }

    if (includeExactCount && resource === DATA_STATUS_RESOURCES.exactCount) {
      if (!tableId) {
        return true;
      }
      return Boolean(params && typeof params === 'object' && (params as { id?: unknown }).id === tableId);
    }

    if (includeDetail) {
      if (resource === DATA_TABLE_RESOURCES.list) {
        return true;
      }
      if (resource === DATA_TABLE_RESOURCES.detail) {
        if (!tableId) {
          return true;
        }
        return Boolean(
          params && typeof params === 'object' && (params as { id?: unknown }).id === tableId,
        );
      }
    }

    return false;
  };

  queryClient.removeQueries({
    type: 'inactive',
    predicate: matchesTarget,
  });

  await queryClient.invalidateQueries({
    predicate: matchesTarget,
  });
}
