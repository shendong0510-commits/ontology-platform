// 改动单分页列表 Hook：按所选域与调用视图隔离缓存键，支持输入法防误发、旧结果防误点、游标翻页与切域安全恢复。
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { shouldIgnoreReadError } from '../../../shared/api/accessApi';
import {
  buildChangesListQueryKey,
  canAccessChanges,
  type ChangeSet,
  type ChangeSetPage,
  type ChangeStatus,
  listChanges,
} from '../../../shared/api/changes';

export type ChangeListScope = 'mine' | 'all';

export interface UseChangeListOptions {
  /** 视图标识，用于隔离缓存键并在同一授权范围下恢复搜索词、状态与分页位置。 */
  viewId: string;
  pageSize: number;
  defaultScope?: ChangeListScope;
  defaultStatus?: ChangeStatus;
  /** 为 true 时仅查询当前待我审批的改动单（GET /changes?awaitingMe=true），不叠加 mine 与 status。 */
  awaitingMe?: boolean;
  /** 为 true 时查询当前成员可见的已批准单（GET /changes?status=approved，不加 mine，由服务端裁剪）。 */
  visibleApproved?: boolean;
  enabled?: boolean;
  persistPosition?: boolean;
}

export interface UseChangeListResult {
  items: readonly ChangeSet[];
  scope: ChangeListScope;
  setScope: (next: ChangeListScope) => void;
  canToggleAllScope: boolean;
  status: ChangeStatus;
  setStatus: (next: ChangeStatus) => void;
  searchInput: string;
  setSearchInput: (next: string) => void;
  appliedSearch: string;
  isComposing: boolean;
  onCompositionStart: () => void;
  onCompositionEnd: (finalValue: string) => void;
  commitSearchNow: () => void;
  clearSearch: () => void;
  pageIndex: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  goPrevPage: () => void;
  goNextPage: () => void;
  resetToFirstPage: () => void;
  isLoading: boolean;
  isFetching: boolean;
  /** 搜索条件待生效或正在加载最新页，此时应屏蔽旧结果上的误操作。 */
  isResultsStale: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
}

const SEARCH_DEBOUNCE_MS = 180;

/** 管理改动单按页读取：我的单显式传 mine=true，各视图与域独立管理 queryKey，切换条件由 TanStack Query 自动中止旧信号。 */
export function useChangeList({
  viewId,
  pageSize,
  defaultScope = 'mine',
  defaultStatus = 'draft',
  awaitingMe = false,
  visibleApproved = false,
  enabled = true,
  persistPosition = true,
}: UseChangeListOptions): UseChangeListResult {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();

  const canToggleAllScope = session.member.isAdmin;
  const eligible = canAccessChanges(session);

  const { scopeKey, domainScope, getListViewState, setListViewState } = activeChange;
  const savedPosition = persistPosition ? getListViewState(scopeKey, viewId) : null;

  const [syncedScopeKey, setSyncedScopeKey] = useState<string>(scopeKey);
  const [scope, setScopeState] = useState<ChangeListScope>(() => {
    const initial = savedPosition?.scope ?? defaultScope;
    return initial === 'all' && !canToggleAllScope ? 'mine' : initial;
  });
  const [status, setStatusState] = useState<ChangeStatus>(
    () => savedPosition?.status ?? defaultStatus,
  );
  const [searchInput, setSearchInputState] = useState<string>(
    () => savedPosition?.search ?? '',
  );
  const [appliedSearch, setAppliedSearch] = useState<string>(
    () => savedPosition?.search ?? '',
  );
  const [isComposing, setIsComposing] = useState(false);
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>(() =>
    savedPosition && savedPosition.cursorStack.length > 0
      ? Array.from(savedPosition.cursorStack)
      : [undefined],
  );
  const [pageIndex, setPageIndex] = useState<number>(() =>
    savedPosition ? Math.max(0, savedPosition.pageIndex) : 0,
  );

  // 作用域切换（如切域或发布号变化）时先暂停发请求，待恢复目标作用域状态后再启用，防止首包带上旧域搜索词或游标
  const isScopeSynced = syncedScopeKey === scopeKey;

  useEffect(() => {
    if (syncedScopeKey === scopeKey) {
      return;
    }
    const restored = persistPosition ? getListViewState(scopeKey, viewId) : null;
    const nextScope = restored?.scope ?? defaultScope;
    setScopeState(nextScope === 'all' && !canToggleAllScope ? 'mine' : nextScope);
    setStatusState(restored?.status ?? defaultStatus);
    setSearchInputState(restored?.search ?? '');
    setAppliedSearch(restored?.search ?? '');
    setIsComposing(false);
    setCursorStack(
      restored && restored.cursorStack.length > 0
        ? Array.from(restored.cursorStack)
        : [undefined],
    );
    setPageIndex(restored ? Math.max(0, restored.pageIndex) : 0);
    setSyncedScopeKey(scopeKey);
  }, [
    canToggleAllScope,
    defaultScope,
    defaultStatus,
    getListViewState,
    persistPosition,
    scopeKey,
    syncedScopeKey,
    viewId,
  ]);

  // 输入法合成中不触发防抖请求；合成结束后按防抖更新查询词并回首页
  useEffect(() => {
    if (!isScopeSynced || isComposing) {
      return;
    }
    const trimmed = searchInput.trim();
    if (trimmed === appliedSearch) {
      return;
    }
    const timer = window.setTimeout(() => {
      setAppliedSearch(trimmed);
      setCursorStack([undefined]);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [searchInput, appliedSearch, isComposing, isScopeSynced]);

  // 仅在目标作用域恢复完成后记录列表位置，切勿把旧域状态写入新上下文
  useEffect(() => {
    if (!persistPosition || !isScopeSynced) {
      return;
    }
    setListViewState(scopeKey, viewId, {
      scope,
      status,
      search: appliedSearch,
      cursorStack,
      pageIndex,
    });
  }, [
    appliedSearch,
    cursorStack,
    isScopeSynced,
    pageIndex,
    persistPosition,
    scope,
    scopeKey,
    setListViewState,
    status,
    viewId,
  ]);

  const effectiveScope: ChangeListScope = canToggleAllScope ? scope : 'mine';
  const currentCursor = cursorStack[pageIndex];

  const queryParams = useMemo(
    () =>
      awaitingMe
        ? {
            awaitingMe: true,
            q: appliedSearch || undefined,
            cursor: currentCursor,
            pageSize,
          }
        : visibleApproved
          ? {
              status: 'approved' as ChangeStatus,
              q: appliedSearch || undefined,
              cursor: currentCursor,
              pageSize,
            }
          : {
              mine: effectiveScope === 'mine' ? true : undefined,
              status,
              q: appliedSearch || undefined,
              cursor: currentCursor,
              pageSize,
            },
    [awaitingMe, visibleApproved, effectiveScope, status, appliedSearch, currentCursor, pageSize],
  );

  const query = useQuery<ChangeSetPage>({
    queryKey: buildChangesListQueryKey(workspace.queryScope, queryParams, {
      viewId,
      domainScope,
    }),
    enabled: enabled && eligible && isScopeSynced,
    queryFn: ({ signal }) => listChanges(requestClient, queryParams, signal),
  });

  const { refetch } = query;

  const setScope = useCallback(
    (next: ChangeListScope) => {
      const safeNext: ChangeListScope = next === 'all' && !canToggleAllScope ? 'mine' : next;
      setScopeState(safeNext);
      setCursorStack([undefined]);
      setPageIndex(0);
    },
    [canToggleAllScope],
  );

  const setStatus = useCallback((next: ChangeStatus) => {
    setStatusState(next);
    setCursorStack([undefined]);
    setPageIndex(0);
  }, []);

  const setSearchInput = useCallback((next: string) => {
    setSearchInputState(next);
  }, []);

  const onCompositionStart = useCallback(() => {
    setIsComposing(true);
  }, []);

  const onCompositionEnd = useCallback((finalValue: string) => {
    setIsComposing(false);
    setSearchInputState(finalValue);
  }, []);

  const commitSearchNow = useCallback(() => {
    if (isComposing || !isScopeSynced) {
      return;
    }
    const trimmed = searchInput.trim();
    if (trimmed === appliedSearch && pageIndex === 0) {
      void refetch();
      return;
    }
    setAppliedSearch(trimmed);
    setCursorStack([undefined]);
    setPageIndex(0);
  }, [appliedSearch, isComposing, isScopeSynced, pageIndex, refetch, searchInput]);

  const clearSearch = useCallback(() => {
    setIsComposing(false);
    setSearchInputState('');
    setAppliedSearch('');
    setCursorStack([undefined]);
    setPageIndex(0);
  }, []);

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
  const hasPendingSearch = isComposing || searchInput.trim() !== appliedSearch;
  const isFetching = enabled && eligible && isScopeSynced && query.isFetching;

  return {
    items: isScopeSynced ? (query.data?.items ?? []) : [],
    scope: effectiveScope,
    setScope,
    canToggleAllScope,
    status,
    setStatus,
    searchInput,
    setSearchInput,
    appliedSearch,
    isComposing,
    onCompositionStart,
    onCompositionEnd,
    commitSearchNow,
    clearSearch,
    pageIndex,
    hasPrevPage: isScopeSynced && pageIndex > 0,
    hasNextPage: isScopeSynced && Boolean(nextCursor),
    goPrevPage,
    goNextPage,
    resetToFirstPage,
    isLoading: enabled && eligible && (!isScopeSynced || query.isPending),
    isFetching,
    isResultsStale: !isScopeSynced || hasPendingSearch || isFetching,
    error: visibleError,
    refetch,
  };
}
