// 已发布对象类型授权计数 API 适配层：同源复用生成的 countObjects，经 RequestClient 执行鉴权、取消、按批有界等待与防串人，并严格按 objectType 映射。
import {
  countObjects as generatedCountObjects,
  type ObjectCountRequest,
  type ObjectCounts,
} from './generated';
import {
  ApiProblemError,
  buildQueryKey,
  isAbortOrStaleError,
  type QueryKeyScope,
  type RequestClient,
  RequestCancelledError,
  type ScopedQueryKey,
} from './requests';

export type { ObjectCountRequest, ObjectCounts };

export type ObjectCountItem = ObjectCounts['items'][number];
export type ObjectCountValue = number | null;
export type ObjectCountMap = ReadonlyMap<string, ObjectCountValue>;

export const OBJECT_COUNTS_RESOURCE = 'objects:counts';
export const MAX_OBJECT_COUNT_BATCH_SIZE = 100;
/** 单批网络兜底等待上限（略大于服务端 2s 预算，避免切掉临界成功的响应）。 */
export const DEFAULT_OBJECT_COUNT_BATCH_TIMEOUT_MS = 2_500;

export interface ObjectCountsQueryKeyOptions {
  /** 当前工作台所选域视图值（具体域 ID、__all__ 或 null），用于隔离不同域视图缓存。 */
  readonly domainScope?: string | null;
  /** 当前已核验的改动单标识；发布视图传 null。 */
  readonly changeSetId?: string | null;
}

export interface CountObjectsOptions {
  readonly signal?: AbortSignal;
  readonly batchTimeoutMs?: number;
}

const OBJECT_COUNT_FORMATTER = new Intl.NumberFormat('zh-CN');

/** 去重、去空并按字典序稳定排序对象类型稳定 ID，确保同集合命中相同缓存键。 */
export function normalizeObjectCountIds(objectTypes: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const rawId of objectTypes) {
    if (typeof rawId !== 'string') {
      continue;
    }
    const trimmed = rawId.trim();
    if (trimmed.length > 0) {
      unique.add(trimmed);
    }
  }
  return [...unique].sort();
}

/** 规范化单个计数结果：仅非负有限整数有效，null 或异常值统一视为未知（null）。 */
export function normalizeObjectCountValue(value: unknown): ObjectCountValue {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.trunc(value);
}

/** 格式化已发布对象的授权数量：真实 0 显示 "0"，未知显示 "未知"。 */
export function formatObjectCountNumber(count: number | null | undefined): string {
  const normalized = normalizeObjectCountValue(count);
  return normalized === null ? '未知' : OBJECT_COUNT_FORMATTER.format(normalized);
}

/** 格式化带量词的授权对象数量：真实 0 显示 "0 个"，未知显示 "未知"。 */
export function formatObjectCountWithUnit(count: number | null | undefined): string {
  const normalized = normalizeObjectCountValue(count);
  return normalized === null ? '未知' : `${OBJECT_COUNT_FORMATTER.format(normalized)} 个`;
}

/** 生成授权对象计数查询缓存键：按成员、授权代次、业务域视图、发布号、改动单与稳定 ID 集合严格隔离。 */
export function buildObjectCountsQueryKey(
  scope: QueryKeyScope,
  objectTypes: readonly string[],
  options?: ObjectCountsQueryKeyOptions,
): ScopedQueryKey {
  const normalizedIds = normalizeObjectCountIds(objectTypes);
  return buildQueryKey(
    OBJECT_COUNTS_RESOURCE,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId:
        options && 'domainScope' in options ? (options.domainScope ?? null) : scope.domainId,
      release: scope.release,
      changeSetId:
        options && 'changeSetId' in options ? (options.changeSetId ?? null) : scope.changeSetId,
    },
    {
      objectTypes: normalizedIds,
    },
  );
}

function isNonDegradableCountError(error: unknown): boolean {
  if (isAbortOrStaleError(error)) return true;
  if (error instanceof ApiProblemError) {
    const s = error.problem.status;
    return s === 401 || s === 403 || s === 409 || s === 412;
  }
  return false;
}

async function fetchObjectCountBatch(
  requestClient: RequestClient,
  batch: readonly string[],
  signal?: AbortSignal,
): Promise<ObjectCounts> {
  const body: ObjectCountRequest = {
    objectTypes: [...batch],
  };
  const origin = globalThis.location?.origin;
  const baseUrl = origin && origin !== 'null' ? origin : 'http://localhost';

  const bridgedFetch: typeof fetch = async (input, init) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const reqSignal =
      (init?.signal ?? (input instanceof Request ? input.signal : undefined)) ?? undefined;
    const parsed = new URL(rawUrl, baseUrl);
    const response = await requestClient.post<ObjectCounts>(
      `${parsed.pathname}${parsed.search}`,
      body,
      { idempotent: false, signal: signal ?? reqSignal },
    );
    return Response.json(response.data, { status: response.status });
  };

  const result = await generatedCountObjects({
    body,
    headers: {
      // 真实防跨站令牌由 RequestClient 按当前登录会话快照注入
      'X-CSRF-Token': '',
    },
    baseUrl,
    signal,
    throwOnError: true,
    fetch: bridgedFetch,
  });

  return result.data;
}

async function fetchBoundedBatch(
  requestClient: RequestClient,
  batch: readonly string[],
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<ObjectCounts | null> {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = (): void => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timerId =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? globalThis.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;
  try {
    return await fetchObjectCountBatch(requestClient, batch, controller.signal);
  } catch (error: unknown) {
    if (signal?.aborted) throw new RequestCancelledError();
    if (timedOut && isAbortOrStaleError(error)) return null;
    if (isNonDegradableCountError(error)) throw error;
    return null;
  } finally {
    if (timerId !== null) globalThis.clearTimeout(timerId);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * 批量查询当前成员可见的已发布对象数量：
 * - 空列表直接返回空映射；每批最多 100 项并发请求并附带单批兜底超时；
 * - 单批超时或瞬时故障仅局部降级为未知（null），外部取消、会话过期与 401/403/409/412 冲突直接上抛。
 */
export async function countObjects(
  requestClient: RequestClient,
  objectTypes: readonly string[],
  signalOrOptions?: AbortSignal | CountObjectsOptions,
): Promise<ObjectCountMap> {
  const opts: CountObjectsOptions =
    !signalOrOptions ? {} : 'aborted' in signalOrOptions ? { signal: signalOrOptions } : signalOrOptions;
  const externalSignal = opts.signal;
  const timeoutMs = opts.batchTimeoutMs ?? DEFAULT_OBJECT_COUNT_BATCH_TIMEOUT_MS;

  const normalizedIds = normalizeObjectCountIds(objectTypes);
  const counts = new Map<string, ObjectCountValue>();
  if (normalizedIds.length === 0) return counts;
  if (externalSignal?.aborted) throw new RequestCancelledError();

  const requestedSet = new Set(normalizedIds);
  for (const id of normalizedIds) counts.set(id, null);

  const batches: string[][] = [];
  for (let offset = 0; offset < normalizedIds.length; offset += MAX_OBJECT_COUNT_BATCH_SIZE) {
    batches.push(normalizedIds.slice(offset, offset + MAX_OBJECT_COUNT_BATCH_SIZE));
  }

  const groupController = new AbortController();
  const onExternalAbort = (): void => groupController.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const payloads = await Promise.all(
      batches.map(async (batch) => {
        try {
          return await fetchBoundedBatch(requestClient, batch, groupController.signal, timeoutMs);
        } catch (error: unknown) {
          groupController.abort();
          throw error;
        }
      }),
    );

    for (const payload of payloads) {
      for (const item of Array.isArray(payload?.items) ? payload.items : []) {
        if (!item || typeof item.objectType !== 'string') continue;
        const id = item.objectType.trim();
        if (requestedSet.has(id)) counts.set(id, normalizeObjectCountValue(item.count));
      }
    }
    return counts;
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}
