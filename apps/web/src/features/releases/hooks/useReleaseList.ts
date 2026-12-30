// 发布记录倒序分页列表 Hook：按域、身份、授权代次与当前发布号隔离缓存与翻页位置，从详情返回可恢复原页，并通过非历史列表头单调同步当前发布号。
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useActiveChange } from '../../../app/changeContext';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionController,
} from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { shouldIgnoreReadError } from '../../../shared/api/accessApi';
import { canAccessChanges } from '../../../shared/api/changes';
import {
  buildReleasesListQueryKey,
  listReleasesWithMeta,
  type ReleaseListResult,
  type ReleaseSummary,
} from '../../../shared/api/releases';
import { ApiProblemError } from '../../../shared/api/requests';

export interface UseReleaseListOptions {
  pageSize?: number;
  enabled?: boolean;
}

export interface UseReleaseListResult {
  items: readonly ReleaseSummary[];
  /** 来自服务端非历史列表 X-Release 响应头的当前发布号。 */
  currentRelease: number | null;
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
  isInvalidCursor: boolean;
  refetch: () => Promise<unknown>;
}

interface ReleaseListPosition {
  cursorStack: Array<string | undefined>;
  pageIndex: number;
}

const releaseListPositions = new Map<string, ReleaseListPosition>();
let lastActiveAuthPrefix: string | null = null;

function syncReleaseListAuthScope(memberId: string, authzGeneration: number): void {
  const prefix = `${memberId}:${authzGeneration}:`;
  if (lastActiveAuthPrefix === prefix) {
    return;
  }
  lastActiveAuthPrefix = prefix;
  for (const key of Array.from(releaseListPositions.keys())) {
    if (!key.startsWith(prefix)) {
      releaseListPositions.delete(key);
    }
  }
}

function getStoredPosition(scopeKey: string): ReleaseListPosition {
  const stored = releaseListPositions.get(scopeKey);
  if (!stored || stored.cursorStack.length === 0) {
    return { cursorStack: [undefined], pageIndex: 0 };
  }
  const safeIndex = Math.max(0, Math.min(stored.pageIndex, stored.cursorStack.length - 1));
  return {
    cursorStack: [...stored.cursorStack],
    pageIndex: safeIndex,
  };
}

function saveStoredPosition(scopeKey: string, position: ReleaseListPosition): void {
  if (position.pageIndex === 0 && position.cursorStack.length <= 1) {
    releaseListPositions.delete(scopeKey);
    return;
  }
  releaseListPositions.set(scopeKey, {
    cursorStack: [...position.cursorStack],
    pageIndex: position.pageIndex,
  });
}

/** 按发布号倒序分页读取发布历史；同作用域下从详情返回时保留原页游标，切换身份、代次、域或当前发布号时自动隔离。 */
export function useReleaseList({
  pageSize = 20,
  enabled = true,
}: UseReleaseListOptions = {}): UseReleaseListResult {
  const session = useAuthenticatedSession();
  const sessionController = useSessionController();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();

  const eligible = canAccessChanges(session);
  const { scopeKey, domainScope } = activeChange;

  syncReleaseListAuthScope(session.member.id, session.authzGeneration);

  const [syncedScopeKey, setSyncedScopeKey] = useState<string>(scopeKey);
  const [position, setPosition] = useState<ReleaseListPosition>(() => getStoredPosition(scopeKey));

  const isScopeSynced = syncedScopeKey === scopeKey;

  useEffect(() => {
    if (syncedScopeKey === scopeKey) {
      return;
    }
    setPosition(getStoredPosition(scopeKey));
    setSyncedScopeKey(scopeKey);
  }, [scopeKey, syncedScopeKey]);

  const currentCursor = position.cursorStack[position.pageIndex];

  const queryParams = useMemo(
    () => ({
      cursor: currentCursor,
      pageSize,
    }),
    [currentCursor, pageSize],
  );

  const query = useQuery<ReleaseListResult>({
    queryKey: buildReleasesListQueryKey(workspace.queryScope, queryParams, domainScope),
    enabled: enabled && eligible && isScopeSynced,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const dispatchSnapshot = sessionController.getSnapshot();
      const result = await listReleasesWithMeta(requestClient, queryParams, signal);
      // 非历史列表响应头 X-Release 代表请求开始时的平台当前发布号，在同快照内只前进不回退
      if (result.currentRelease !== null) {
        sessionController.syncCurrentRelease(result.currentRelease, dispatchSnapshot);
      }
      return result;
    },
  });

  const nextCursor = query.data?.page.next;

  const goNextPage = useCallback(() => {
    if (!nextCursor || !isScopeSynced) {
      return;
    }
    setPosition((prev) => {
      const nextStack = prev.cursorStack.slice(0, prev.pageIndex + 1);
      nextStack.push(nextCursor);
      const nextPos: ReleaseListPosition = {
        cursorStack: nextStack,
        pageIndex: prev.pageIndex + 1,
      };
      saveStoredPosition(scopeKey, nextPos);
      return nextPos;
    });
  }, [isScopeSynced, nextCursor, scopeKey]);

  const goPrevPage = useCallback(() => {
    if (!isScopeSynced) {
      return;
    }
    setPosition((prev) => {
      const nextIndex = Math.max(0, prev.pageIndex - 1);
      if (nextIndex === prev.pageIndex) {
        return prev;
      }
      const nextPos: ReleaseListPosition = {
        cursorStack: prev.cursorStack,
        pageIndex: nextIndex,
      };
      saveStoredPosition(scopeKey, nextPos);
      return nextPos;
    });
  }, [isScopeSynced, scopeKey]);

  const resetToFirstPage = useCallback(() => {
    const initial: ReleaseListPosition = { cursorStack: [undefined], pageIndex: 0 };
    saveStoredPosition(scopeKey, initial);
    setPosition(initial);
  }, [scopeKey]);

  const visibleError = query.error && !shouldIgnoreReadError(query.error) ? query.error : null;
  const isInvalidCursor =
    visibleError instanceof ApiProblemError && visibleError.problem.code === 'invalid_cursor';
  const isFetching = enabled && eligible && isScopeSynced && query.isFetching;

  return {
    items: isScopeSynced ? (query.data?.page.items ?? []) : [],
    currentRelease: isScopeSynced ? (query.data?.currentRelease ?? null) : null,
    pageIndex: position.pageIndex,
    hasPrevPage: isScopeSynced && position.pageIndex > 0,
    hasNextPage: isScopeSynced && Boolean(nextCursor),
    goPrevPage,
    goNextPage,
    resetToFirstPage,
    isLoading: enabled && eligible && (!isScopeSynced || query.isPending),
    isFetching,
    isResultsStale: !isScopeSynced || isFetching,
    error: visibleError,
    isInvalidCursor,
    refetch: query.refetch,
  };
}
