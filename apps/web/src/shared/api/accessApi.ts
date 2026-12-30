// 身份与权限、平台设置页面共享的请求辅助、分页续读、幂等键与 412 冲突反馈封装。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { useToast } from '../ui/Toast';
import {
  type AccessSourcesSnapshot,
  getAccessSourcesSnapshot,
  listConnections,
  listDefinitions,
  splitDefinitionCatalog,
  type SplitDefinitionCatalog,
  subscribeAccessSources,
} from './accessSources';
import {
  ApiProblemError,
  buildQueryKey,
  createIdempotencyKey,
  isAbortOrStaleError,
  type QueryKeyScope,
  type RequestClient,
  StaleSessionResponseError,
} from './requests';

export interface CursorPage<TItem> {
  items: readonly TItem[];
  next?: string;
}

export interface ConflictErrorInfo {
  message: string;
  requestId: string | null;
  sessionReloading: boolean;
}

export interface UiErrorInfo {
  message: string;
  requestId: string | null;
  isConflict: boolean;
  fieldErrors: Record<string, string>;
}

/** 按服务端 revision 数字生成强 ETag，供 If-Match 条件写入使用。 */
export function formatRevisionEtag(revision: number): string {
  return `"r${revision}"`;
}

/** 构造带过滤与分页参数的同源 API 地址，自动省略空值参数。 */
export function buildUrlWithQuery(
  path: string,
  params: Record<string, string | number | undefined | null>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      query.set(key, String(value));
    }
  }
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

/** 分页续读遇到重复游标时抛出的安全错误，阻止以残缺名单展示或提交整体替换。 */
export class PaginationLoopError extends Error {
  readonly cursor: string;

  constructor(cursor: string) {
    super('列表未能完整加载，已中止读取以避免遗漏数据，请重试。');
    this.name = 'PaginationLoopError';
    this.cursor = cursor;
  }
}

/** 连续按 next/cursor 拉取完整分页数据并按 id 去重，直到服务端不再返回 next；遇到重复 cursor 时安全失败，绝不返回残缺列表。 */
export async function fetchAllPages<TItem extends { id: string }>(
  fetchPage: (cursor?: string) => Promise<CursorPage<TItem>>,
): Promise<TItem[]> {
  const items: TItem[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();

  let cursor: string | undefined;

  while (true) {
    const page = await fetchPage(cursor);
    for (const item of page.items) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        items.push(item);
      }
    }

    const next = page.next?.trim();
    if (!next) {
      break;
    }
    if (seenCursors.has(next)) {
      throw new PaginationLoopError(next);
    }
    seenCursors.add(next);
    cursor = next;
  }

  return items;
}

/** 从 RFC 9457 字段指针（如 /businessTimezone）提取末端字段名。 */
export function normalizeFieldPointer(pointer: string): string {
  const trimmed = pointer.trim().replace(/^\/+/, '');
  if (!trimmed) {
    return '';
  }
  const segments = trimmed.split('/');
  return segments[segments.length - 1] ?? '';
}

/** 识别 412 版本冲突（兼容伴随授权代次切换而被请求层丢弃响应的场景）。 */
export function getVersionConflictInfo(error: unknown): ConflictErrorInfo | null {
  if (error instanceof StaleSessionResponseError && error.versionConflict) {
    return {
      message: '内容已被其他人修改，本次保存未生效，请重新载入最新数据后再操作。',
      requestId: error.requestId,
      sessionReloading: true,
    };
  }
  if (error instanceof ApiProblemError && error.problem.status === 412) {
    return {
      message:
        error.problem.detail ||
        error.problem.title ||
        '内容已被其他人修改，本次保存未生效，请重新载入最新数据后再操作。',
      requestId: error.problem.requestId ?? error.meta.requestId ?? null,
      sessionReloading: false,
    };
  }
  return null;
}

/** 判定写操作异常是否应静默跳过：取消请求与非 412 的授权代次切换均不报失败。 */
export function shouldIgnoreWriteError(error: unknown): boolean {
  if (getVersionConflictInfo(error) !== null) {
    return false;
  }
  return isAbortOrStaleError(error);
}

/** 判定读操作异常是否应静默跳过。 */
export function shouldIgnoreReadError(error: unknown): boolean {
  return isAbortOrStaleError(error);
}

/** 将接口异常整理为面向用户的安全提示与字段错误映射，不泄露内部信息。 */
export function toUiError(error: unknown, fallback = '操作失败，请稍后重试。'): UiErrorInfo {
  const conflict = getVersionConflictInfo(error);
  if (conflict) {
    return {
      message: conflict.message,
      requestId: conflict.requestId,
      isConflict: true,
      fieldErrors: {},
    };
  }
  if (error instanceof PaginationLoopError) {
    return {
      message: error.message,
      requestId: null,
      isConflict: false,
      fieldErrors: {},
    };
  }
  if (error instanceof ApiProblemError) {
    const fieldErrors: Record<string, string> = {};
    for (const entry of error.problem.fieldErrors) {
      const key = normalizeFieldPointer(entry.pointer);
      if (key && !fieldErrors[key]) {
        fieldErrors[key] = entry.reason;
      }
    }
    return {
      message: error.problem.detail || error.problem.title || fallback,
      requestId: error.problem.requestId ?? error.meta.requestId ?? null,
      isConflict: false,
      fieldErrors,
    };
  }
  return {
    message: fallback,
    requestId: null,
    isConflict: false,
    fieldErrors: {},
  };
}

/** 格式化后台返回的时间字符串用于管理列表展示。 */
export function formatDateTime(raw: string | null): string {
  if (!raw) {
    return '—';
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    return raw;
  }
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export interface IdempotentKeyController {
  /** 同一次操作重试沿用同一幂等键，输入或目标变化时自动生成新键。 */
  resolveKey: (fingerprint: string) => string;
  /** 写入成功后清空当前键，确保后续新写使用独立幂等键。 */
  resetKey: () => void;
}

/** 为表单与单项操作维护按指纹复用的幂等键。 */
export function useIdempotentKey(): IdempotentKeyController {
  const ref = useRef<{ fingerprint: string; key: string } | null>(null);

  const resolveKey = useCallback((fingerprint: string): string => {
    if (ref.current && ref.current.fingerprint === fingerprint) {
      return ref.current.key;
    }
    const nextKey = createIdempotencyKey();
    ref.current = { fingerprint, key: nextKey };
    return nextKey;
  }, []);

  const resetKey = useCallback(() => {
    ref.current = null;
  }, []);

  return useMemo(() => ({ resolveKey, resetKey }), [resolveKey, resetKey]);
}

/** 在全局 ToastProvider 中展示固定版本冲突提示与“重新载入”操作，确保授权代次切换导致页面重挂后依然可见。 */
export function useVersionConflictToast(): (
  conflict: ConflictErrorInfo,
  onReload?: () => void,
) => void {
  const queryClient = useQueryClient();
  const { show, dismiss } = useToast();

  return useCallback(
    (conflict: ConflictErrorInfo, onReload?: () => void) => {
      let toastId = '';
      toastId = show({
        title: '内容版本冲突，保存未生效',
        description: conflict.message,
        tone: 'warn',
        timeout: 0,
        action: {
          label: '重新载入',
          onClick: () => {
            void queryClient.invalidateQueries();
            if (!conflict.sessionReloading) {
              onReload?.();
            }
            if (toastId) {
              dismiss(toastId);
            }
          },
        },
      });
    },
    [dismiss, queryClient, show],
  );
}

/** 响应式读取外部来源注册状态快照。 */
export function useAccessSourcesSnapshot(): AccessSourcesSnapshot {
  return useSyncExternalStore(
    subscribeAccessSources,
    getAccessSourcesSnapshot,
    getAccessSourcesSnapshot,
  );
}

export interface AccessSourceQueryOptions {
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  enabled: boolean;
}

/** 查询已启用的外部数据连接列表；未注册来源时不发起请求，读取失败绝不视为已完成数据连接。 */
export function useConnectionsAvailability({
  requestClient,
  queryScope,
  enabled,
}: AccessSourceQueryOptions): {
  hasConnectionsSource: boolean;
  hasRegisteredConnection: boolean;
  isLoading: boolean;
  error: unknown;
} {
  const sources = useAccessSourcesSnapshot();

  const query = useQuery({
    queryKey: buildQueryKey('access:connections', queryScope, {
      sourceVersion: sources.version,
    }),
    enabled: enabled && sources.hasConnections,
    queryFn: ({ signal }) => listConnections({ requestClient, signal }),
  });

  if (!sources.hasConnections) {
    return {
      hasConnectionsSource: false,
      hasRegisteredConnection: false,
      isLoading: false,
      error: null,
    };
  }

  return {
    hasConnectionsSource: true,
    hasRegisteredConnection:
      query.isSuccess && !query.isError && (query.data?.items.length ?? 0) > 0,
    isLoading: query.isPending,
    error: query.error,
  };
}

/** 查询外部建模定义目录；未注册来源时不发起请求，读取失败返回错误与重试入口而不返回残缺目录。 */
export function useDefinitionCatalog({
  requestClient,
  queryScope,
  enabled,
}: AccessSourceQueryOptions): {
  catalog: SplitDefinitionCatalog;
  hasDefinitionsSource: boolean;
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
} {
  const sources = useAccessSourcesSnapshot();

  const query = useQuery({
    queryKey: buildQueryKey('access:definitions', queryScope, {
      sourceVersion: sources.version,
    }),
    enabled: enabled && sources.hasDefinitions,
    queryFn: ({ signal }) => listDefinitions({ requestClient, signal }),
  });

  const catalog = useMemo(
    () =>
      splitDefinitionCatalog(
        sources.hasDefinitions && query.isSuccess && !query.isError ? query.data : undefined,
      ),
    [query.data, query.isError, query.isSuccess, sources.hasDefinitions],
  );

  return {
    catalog,
    hasDefinitionsSource: sources.hasDefinitions,
    isLoading: sources.hasDefinitions && query.isPending,
    isFetching: sources.hasDefinitions && query.isFetching,
    error: sources.hasDefinitions ? query.error : null,
    refetch: query.refetch,
  };
}
