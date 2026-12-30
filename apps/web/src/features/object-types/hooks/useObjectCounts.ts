// 对象类型页授权对象数批量读取 Hook：按当前有效页合并批量请求、复用同页缓存避免切项重拉，并按需补查页外已发布只读详情。
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import {
  buildObjectCountsQueryKey,
  countObjects,
  normalizeObjectCountIds,
  type ObjectCountMap,
} from '../../../shared/api/objectCounts';
import { isAbortOrStaleError, type QueryKeyScope } from '../../../shared/api/requests';

export type ObjectCountEntryState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly count: number | null }
  | { readonly status: 'unknown' };

export interface UseObjectCountsOptions {
  readonly queryScope: QueryKeyScope;
  /** 工作台域视图值（具体域 ID、__all__ 或 null），用于严格隔离不同域视图缓存。 */
  readonly domainScope: string | null;
  /** 已核验的当前改动单 ID；发布视图为 null。 */
  readonly changeSetId: string | null;
  /** 页面处于有效可读态时为 true；改动单加载中或受阻时为 false。 */
  readonly enabled: boolean;
  /** 当前有效可见页中的已发布对象类型稳定 ID 列表。 */
  readonly pagePublishedIds: readonly string[];
  /** 列表页正处于首屏加载或过时占位态时为 true，避免直链详情与即将返回的当前页重复发起请求。 */
  readonly isPageSettling: boolean;
  /** 当前已成功加载的已发布只读详情稳定 ID（含直链跳转的页外对象）。 */
  readonly detailPublishedId: string | null;
}

export interface UseObjectCountsResult {
  /** 读取指定已发布对象稳定 ID 的授权计数状态；未纳入本次已发布范围时返回 null。 */
  readonly getCountState: (stableId: string | null | undefined) => ObjectCountEntryState | null;
}

interface CountQuerySnapshot {
  readonly isPending: boolean;
  readonly isFetching: boolean;
  readonly isError: boolean;
  readonly error: unknown;
  readonly data: ObjectCountMap | undefined;
}

function resolveQueryCountState(
  snapshot: CountQuerySnapshot,
  stableId: string,
): ObjectCountEntryState {
  const isCancelledOrStale = Boolean(snapshot.error && isAbortOrStaleError(snapshot.error));
  if (snapshot.isPending || (isCancelledOrStale && snapshot.isFetching)) {
    return { status: 'loading' };
  }
  if (snapshot.isError) {
    return { status: 'unknown' };
  }
  if (!snapshot.data) {
    return snapshot.isFetching ? { status: 'loading' } : { status: 'unknown' };
  }
  if (!snapshot.data.has(stableId)) {
    return { status: 'unknown' };
  }
  return {
    status: 'ready',
    count: snapshot.data.get(stableId) ?? null,
  };
}

/** 协调当前有效列表页批量计数与页外已发布详情补查，严格按授权与上下文隔离并屏蔽旧结果回流。 */
export function useObjectCounts({
  queryScope,
  domainScope,
  changeSetId,
  enabled,
  pagePublishedIds,
  isPageSettling,
  detailPublishedId,
}: UseObjectCountsOptions): UseObjectCountsResult {
  const requestClient = useRequestClient();

  const normalizedPageIdsRaw = normalizeObjectCountIds(pagePublishedIds);
  const pageIdsSignature = normalizedPageIdsRaw.join('\u001f');
  const normalizedPageIds = useMemo(
    () => (pageIdsSignature ? pageIdsSignature.split('\u001f') : []),
    [pageIdsSignature],
  );
  const pageIdSet = useMemo(() => new Set(normalizedPageIds), [normalizedPageIds]);

  const normalizedDetailId = detailPublishedId?.trim() || null;
  const isDetailCoveredByPage = Boolean(normalizedDetailId && pageIdSet.has(normalizedDetailId));
  const extraDetailIds = useMemo(
    () =>
      enabled && normalizedDetailId && !isDetailCoveredByPage && !isPageSettling
        ? [normalizedDetailId]
        : [],
    [enabled, normalizedDetailId, isDetailCoveredByPage, isPageSettling],
  );

  const pageQueryEnabled = enabled && normalizedPageIds.length > 0;
  const extraQueryEnabled = enabled && extraDetailIds.length > 0;

  const pageQueryKey = useMemo(
    () =>
      buildObjectCountsQueryKey(queryScope, normalizedPageIds, {
        domainScope,
        changeSetId,
      }),
    [queryScope, normalizedPageIds, domainScope, changeSetId],
  );

  const extraQueryKey = useMemo(
    () =>
      buildObjectCountsQueryKey(queryScope, extraDetailIds, {
        domainScope,
        changeSetId,
      }),
    [queryScope, extraDetailIds, domainScope, changeSetId],
  );

  // 禁止跨范围或跨页 placeholderData，切换身份/授权/域/发布/改动单/筛选后立即隔离旧计数
  const pageQuery = useQuery<ObjectCountMap>({
    queryKey: pageQueryKey,
    enabled: pageQueryEnabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => countObjects(requestClient, normalizedPageIds, signal),
  });

  const extraQuery = useQuery<ObjectCountMap>({
    queryKey: extraQueryKey,
    enabled: extraQueryEnabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => countObjects(requestClient, extraDetailIds, signal),
  });

  const pageIsPending = pageQuery.isPending;
  const pageIsFetching = pageQuery.isFetching;
  const pageIsError = pageQuery.isError;
  const pageError = pageQuery.error;
  const pageData = pageQuery.data;

  const extraIsPending = extraQuery.isPending;
  const extraIsFetching = extraQuery.isFetching;
  const extraIsError = extraQuery.isError;
  const extraError = extraQuery.error;
  const extraData = extraQuery.data;

  const getCountState = useCallback(
    (stableId: string | null | undefined): ObjectCountEntryState | null => {
      if (!enabled) {
        return null;
      }
      const id = stableId?.trim();
      if (!id) {
        return null;
      }
      if (pageIdSet.has(id)) {
        return resolveQueryCountState(
          {
            isPending: pageIsPending,
            isFetching: pageIsFetching,
            isError: pageIsError,
            error: pageError,
            data: pageData,
          },
          id,
        );
      }
      if (normalizedDetailId === id) {
        if (isPageSettling) {
          return { status: 'loading' };
        }
        return resolveQueryCountState(
          {
            isPending: extraIsPending,
            isFetching: extraIsFetching,
            isError: extraIsError,
            error: extraError,
            data: extraData,
          },
          id,
        );
      }
      return null;
    },
    [
      enabled,
      pageIdSet,
      pageIsPending,
      pageIsFetching,
      pageIsError,
      pageError,
      pageData,
      normalizedDetailId,
      isPageSettling,
      extraIsPending,
      extraIsFetching,
      extraIsError,
      extraError,
      extraData,
    ],
  );

  return { getCountState };
}
