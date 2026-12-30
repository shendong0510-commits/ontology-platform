// 待我审批任务分页列表 Hook：调用 GET /api/v1/tasks 按页读取当前有权处理的审批任务，按域与会话隔离缓存。
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { shouldIgnoreReadError } from '../../../shared/api/accessApi';
import { canAccessChanges } from '../../../shared/api/changes';
import {
  buildPendingReviewsQueryKey,
  listPendingReviews,
  type PendingReview,
  type PendingReviewPage,
} from '../../../shared/api/reviews';

export interface UsePendingReviewsOptions {
  pageSize?: number;
  enabled?: boolean;
}

export interface UsePendingReviewsResult {
  items: readonly PendingReview[];
  pageIndex: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  goPrevPage: () => void;
  goNextPage: () => void;
  resetToFirstPage: () => void;
  isLoading: boolean;
  isFetching: boolean;
  isResultsStale: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
}

/** 按页读取当前成员可决定的待审任务；切换业务域或会话时重置游标，避免旧游标带入新上下文。 */
export function usePendingReviews({
  pageSize = 20,
  enabled = true,
}: UsePendingReviewsOptions = {}): UsePendingReviewsResult {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();

  const eligible = canAccessChanges(session);
  const { scopeKey, domainScope } = activeChange;

  const [syncedScopeKey, setSyncedScopeKey] = useState<string>(scopeKey);
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([undefined]);
  const [pageIndex, setPageIndex] = useState(0);

  const isScopeSynced = syncedScopeKey === scopeKey;

  useEffect(() => {
    if (syncedScopeKey === scopeKey) {
      return;
    }
    setCursorStack([undefined]);
    setPageIndex(0);
    setSyncedScopeKey(scopeKey);
  }, [scopeKey, syncedScopeKey]);

  const currentCursor = cursorStack[pageIndex];

  const queryParams = useMemo(
    () => ({
      cursor: currentCursor,
      pageSize,
    }),
    [currentCursor, pageSize],
  );

  const query = useQuery<PendingReviewPage>({
    queryKey: buildPendingReviewsQueryKey(workspace.queryScope, queryParams, domainScope),
    enabled: enabled && eligible && isScopeSynced,
    staleTime: 0,
    queryFn: ({ signal }) => listPendingReviews(requestClient, queryParams, signal),
  });

  const nextCursor = query.data?.next;

  const goNextPage = useCallback(() => {
    if (!nextCursor) {
      return;
    }
    setCursorStack((prev) => {
      const next = prev.slice(0, pageIndex + 1);
      next.push(nextCursor);
      return next;
    });
    setPageIndex((prev) => prev + 1);
  }, [nextCursor, pageIndex]);

  const goPrevPage = useCallback(() => {
    setPageIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const resetToFirstPage = useCallback(() => {
    setCursorStack([undefined]);
    setPageIndex(0);
  }, []);

  const visibleError = query.error && !shouldIgnoreReadError(query.error) ? query.error : null;
  const isFetching = enabled && eligible && isScopeSynced && query.isFetching;

  return {
    items: isScopeSynced ? (query.data?.items ?? []) : [],
    pageIndex,
    hasPrevPage: isScopeSynced && pageIndex > 0,
    hasNextPage: isScopeSynced && Boolean(nextCursor),
    goPrevPage,
    goNextPage,
    resetToFirstPage,
    isLoading: enabled && eligible && (!isScopeSynced || query.isPending),
    isFetching,
    isResultsStale: !isScopeSynced || isFetching,
    error: visibleError,
    refetch: query.refetch,
  };
}
