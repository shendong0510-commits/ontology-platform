import { listAll, prefix, request } from '@/lib/api/api';

/** 对象与关系的索引状态、自动索引设置和对象库导出。 */
export type SyncState =
  | 'ready'
  | 'behind'
  | 'unbuilt'
  | 'failed'
  | 'stale'
  | 'refreshing'
  | 'unavailable'
  | 'interrupted'
  | 'unconfigured'
  | 'virtual'
  | 'editOnly'
  | 'objectBacked';
export interface SyncChanges {
  added: number;
  modified: number;
  deleted: number;
}
export interface SyncItem {
  target: string;
  kind: 'objectType' | 'linkType';
  state: SyncState;
  indexVersion?: string | null;
  indexedAt?: string | null;
  durationMs?: number | null;
  method?: 'full' | 'incremental' | null;
  rowCount?: number | null;
  changes?: SyncChanges | null;
  lagSeconds?: number | null;
  nextScheduledAt?: string | null;
  lastError?: { code: string; message: string } | null;
}
export interface SyncSettings {
  enabled: boolean;
  intervalSeconds: number;
  paused: boolean;
}
export interface SyncExport {
  id: string;
  fileName: string;
  exportedAt: string;
  rowCount: number;
  bytes: number;
  tables: { objectType: string; indexVersion: string | null; rowCount: number }[];
}

/** 有自己的索引、可以重新索引的状态。 */
export const indexed = (item: SyncItem) =>
  !['unconfigured', 'virtual', 'editOnly', 'objectBacked'].includes(item.state) &&
  !(item.state === 'unavailable' && !item.indexVersion && item.nextScheduledAt === undefined);
export const needsAttention = (item: SyncItem) =>
  ['behind', 'unbuilt', 'failed', 'stale', 'unavailable', 'interrupted'].includes(item.state) || !!item.lastError;

export function syncApi(profile: string, token: string) {
  const base = prefix(profile);
  return {
    status: async (signal?: AbortSignal) => (await listAll<SyncItem>(`${base}/sync/status`, token, signal)).data,
    settings: async (signal?: AbortSignal) =>
      (await request<SyncSettings>(`${base}/sync/settings`, token, 'GET', undefined, signal)).data,
    configure: async (value: SyncSettings) =>
      (await request<SyncSettings>(`${base}/sync/settings`, token, 'PUT', value)).data,
    index: async (item: SyncItem) =>
      (
        await request<{ rowCount?: number; method?: string; changes?: SyncChanges }>(
          `${base}/read-models/${encodeURIComponent(item.target)}/${item.indexVersion ? 'refresh' : 'build'}`,
          token,
          'POST',
          {},
        )
      ).data,
    exports: async (signal?: AbortSignal) =>
      (await request<{ items: SyncExport[] }>(`${base}/sync/exports`, token, 'GET', undefined, signal)).data.items,
    /** 同一把幂等键重试只生成一份文件。 */
    export: async (objectTypes: string[], key: string) =>
      (await request<SyncExport>(`${base}/sync/exports`, token, 'POST', { objectTypes }, undefined, key)).data,
  };
}

/** 同一组对象和关系一起索引，所以每组只发一次：重新索引后版本变了的成员都算已处理。 */
export async function indexAll(
  api: ReturnType<typeof syncApi>,
  onProgress: (done: number, total: number) => void,
): Promise<{ failed: { target: string; message: string }[]; total: number }> {
  const first = (await api.status()).filter(indexed);
  const before = new Map(first.map(item => [item.target, item.indexVersion ?? '']));
  const done = new Set<string>();
  const failed: { target: string; message: string }[] = [];
  let items = first;
  for (;;) {
    const next = items.find(item => !done.has(item.target));
    if (!next) break;
    onProgress(done.size, first.length);
    try {
      await api.index(next);
    } catch (error) {
      failed.push({ target: next.target, message: error instanceof Error ? error.message : String(error) });
    }
    done.add(next.target);
    items = (await api.status()).filter(item => before.has(item.target));
    for (const item of items) if ((item.indexVersion ?? '') !== before.get(item.target)) done.add(item.target);
  }
  return { failed, total: first.length };
}
