// 类型图异步授权计数 Hook：在画布拓扑与排布稳定后按 100 项分批请求已发布非草稿对象数，并按范围严格隔离与取消。
import { useQueries } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import {
  buildObjectCountsQueryKey,
  countObjects,
  MAX_OBJECT_COUNT_BATCH_SIZE,
  type ObjectCountValue,
} from '../../../shared/api/objectCounts';
import type { QueryKeyScope } from '../../../shared/api/requests';
import type { DefinitionHit } from '../../../shared/api/typeGraph';
import { collectVisiblePublishedNodeIds, projectNodesWithCounts } from '../model/graphCounts';

export interface UseGraphObjectCountsOptions {
  readonly queryScope: QueryKeyScope;
  readonly domainScope: string | null;
  readonly changeSetId: string | null;
  readonly enabled: boolean;
  readonly visibleNodes: readonly DefinitionHit[];
}

export function useGraphObjectCounts({
  queryScope,
  domainScope,
  changeSetId,
  enabled,
  visibleNodes,
}: UseGraphObjectCountsOptions): readonly DefinitionHit[] {
  const requestClient = useRequestClient();
  const batches = useMemo(() => {
    if (!enabled) return [];
    const ids = collectVisiblePublishedNodeIds(visibleNodes);
    const groups: string[][] = [];
    for (let i = 0; i < ids.length; i += MAX_OBJECT_COUNT_BATCH_SIZE) {
      groups.push(ids.slice(i, i + MAX_OBJECT_COUNT_BATCH_SIZE));
    }
    return groups;
  }, [enabled, visibleNodes]);

  // combine 直接返回可结构共享的普通键值表，避免并发渲染中写 ref；仅采纳 success 批次，失败不复用旧数。
  const countsById = useQueries({
    queries: batches.map((batch) => ({
      queryKey: buildObjectCountsQueryKey(queryScope, batch, { domainScope, changeSetId }),
      staleTime: 0,
      gcTime: 0,
      retry: false,
      refetchOnWindowFocus: false,
      queryFn: ({ signal }: { signal: AbortSignal }) => countObjects(requestClient, batch, signal),
    })),
    combine: (results) => {
      const merged: Record<string, ObjectCountValue> = {};
      for (const result of results) {
        if (result.status !== 'success' || !result.data) continue;
        for (const [id, value] of result.data.entries()) {
          merged[id] = value;
        }
      }
      return merged;
    },
  });

  return useMemo(() => {
    if (!enabled) return visibleNodes;
    const entries = Object.entries(countsById);
    if (entries.length === 0) return visibleNodes;
    return projectNodesWithCounts(visibleNodes, new Map(entries));
  }, [enabled, visibleNodes, countsById]);
}
