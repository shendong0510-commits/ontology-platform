// 链接类型分页列表与搜索 Hook：支持 IME 安全防抖检索、游标翻页、过时请求取消、游标失效回退及严格按作用域隔离的内存任务位恢复。
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../app/session/SessionContext';
import {
  buildLinksListQueryKey,
  type LinkPage,
  type LinkSummary,
  listLinks,
} from '../../shared/api/links';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type QueryKeyScope,
} from '../../shared/api/requests';
import { buildLinkScopeKey, type LinkScopeDescriptor } from '../../shared/links';
import {
  ALL_LABELS_FILTER,
  collectDistinctLabels,
  labelFilterValueToApiParam,
} from '../../shared/reusable';

export interface LinkListTaskState {
  readonly searchInput: string;
  readonly appliedSearch: string;
  readonly labelFilter?: string;
  readonly cursorStack: ReadonlyArray<string | undefined>;
  readonly pageIndex: number;
  readonly selectedId: string | null;
  readonly scrollTop: number;
}

interface StoredLinkListTaskEntry {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly state: LinkListTaskState;
}

const listTaskStore = new Map<string, StoredLinkListTaskEntry>();

/** 读取同一授权、域、发布号与改动单下的链接列表任务位置。 */
export function getScopedLinkListTaskState(
  scope: LinkScopeDescriptor,
): LinkListTaskState | null {
  return listTaskStore.get(buildLinkScopeKey(scope))?.state ?? null;
}

/** 记录当前作用域的链接列表筛选、翻页、选中项与滚动位置（仅存内存，不写浏览器存储）。 */
export function setScopedLinkListTaskState(
  scope: LinkScopeDescriptor,
  state: LinkListTaskState,
): void {
  listTaskStore.set(buildLinkScopeKey(scope), {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    state,
  });
}

/** 成员或授权代次变化时清理其他身份/代次的链接列表任务状态。 */
export function pruneOtherLinkListAuthScopes(
  memberId: string,
  authzGeneration: number,
): void {
  for (const [key, entry] of listTaskStore.entries()) {
    if (entry.memberId !== memberId || entry.authzGeneration !== authzGeneration) {
      listTaskStore.delete(key);
    }
  }
}

export type LinkListMode = 'published' | 'change' | 'disabled';

export interface UseLinkTypeListOptions {
  scope: LinkScopeDescriptor;
  queryScope: QueryKeyScope;
  /** 具体业务域 ID；选择“全部业务域”时传 null。 */
  activeDomainId: string | null;
  listMode: LinkListMode;
  verifiedChangeId: string | null;
  selectedId: string | null;
  selectedIdScopeKey: string;
  pageSize?: number;
}

export interface UseLinkTypeListResult {
  items: readonly LinkSummary[];
  labelFilter: string;
  setLabelFilter: (value: string) => void;
  labelSuggestions: readonly string[];
  searchInput: string;
  appliedSearch: string;
  setSearchInput: (value: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (value: string) => void;
  commitSearchNow: () => void;
  clearSearch: () => void;
  pageIndex: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  goPrevPage: () => void;
  goNextPage: () => void;
  isLoading: boolean;
  isFetching: boolean;
  isResultsStale: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
  initialScrollTop: number;
  recordScrollTop: (scrollTop: number) => void;
}

const SEARCH_DEBOUNCE_MS = 260;

function isCursorInvalidProblem(error: unknown): boolean {
  if (!(error instanceof ApiProblemError)) {
    return false;
  }
  const { status, code } = error.problem;
  return (
    code === 'cursor_invalid' ||
    code === 'invalid_cursor' ||
    status === 410 ||
    (status === 400 && code.toLowerCase().includes('cursor'))
  );
}

/** 管理当前授权、域与改动单范围内的链接类型搜索、分页与内存位置记忆。 */
export function useLinkTypeList({
  scope,
  queryScope,
  activeDomainId,
  listMode,
  verifiedChangeId,
  selectedId,
  selectedIdScopeKey,
  pageSize = 20,
}: UseLinkTypeListOptions): UseLinkTypeListResult {
  const requestClient = useRequestClient();
  const scopeKey = buildLinkScopeKey(scope);

  const initialStoredRef = useRef(getScopedLinkListTaskState(scope));
  const initialStored = initialStoredRef.current;

  const [stateScopeKey, setStateScopeKey] = useState<string>(scopeKey);
  const [searchInput, setSearchInputState] = useState<string>(initialStored?.searchInput ?? '');
  const [appliedSearch, setAppliedSearch] = useState<string>(initialStored?.appliedSearch ?? '');
  const [labelFilter, setLabelFilterState] = useState<string>(
    initialStored?.labelFilter ?? ALL_LABELS_FILTER,
  );
  const [cursorStack, setCursorStack] = useState<ReadonlyArray<string | undefined>>(
    initialStored?.cursorStack?.length ? initialStored.cursorStack : [undefined],
  );
  const [pageIndex, setPageIndex] = useState<number>(initialStored?.pageIndex ?? 0);
  const scrollTopRef = useRef<number>(initialStored?.scrollTop ?? 0);

  const isComposingRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const prevScopeKeyRef = useRef<string>(scopeKey);

  // 作用域变化时先从目标作用域恢复任务位，避免旧作用域筛选条件写入新作用域
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    isComposingRef.current = false;
    const restored = getScopedLinkListTaskState(scope);
    setStateScopeKey(scopeKey);
    setSearchInputState(restored?.searchInput ?? '');
    setAppliedSearch(restored?.appliedSearch ?? '');
    setLabelFilterState(restored?.labelFilter ?? ALL_LABELS_FILTER);
    setCursorStack(restored?.cursorStack?.length ? restored.cursorStack : [undefined]);
    setPageIndex(restored?.pageIndex ?? 0);
    scrollTopRef.current = restored?.scrollTop ?? 0;
  }, [scope, scopeKey]);

  useEffect(
    () => () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (stateScopeKey !== scopeKey || selectedIdScopeKey !== scopeKey) {
      return;
    }
    setScopedLinkListTaskState(scope, {
      searchInput,
      appliedSearch,
      labelFilter,
      cursorStack,
      pageIndex,
      selectedId,
      scrollTop: scrollTopRef.current,
    });
  }, [
    scope,
    scopeKey,
    stateScopeKey,
    selectedIdScopeKey,
    searchInput,
    appliedSearch,
    labelFilter,
    cursorStack,
    pageIndex,
    selectedId,
  ]);

  const applySearchTerm = useCallback((rawValue: string) => {
    const normalized = rawValue.trim();
    setAppliedSearch((prev) => {
      if (prev === normalized) {
        return prev;
      }
      setCursorStack([undefined]);
      setPageIndex(0);
      return normalized;
    });
  }, []);

  const setSearchInput = useCallback(
    (nextValue: string) => {
      setSearchInputState(nextValue);
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (isComposingRef.current) {
        return;
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        applySearchTerm(nextValue);
      }, SEARCH_DEBOUNCE_MS);
    },
    [applySearchTerm],
  );

  const onCompositionStart = useCallback(() => {
    isComposingRef.current = true;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const onCompositionEnd = useCallback(
    (value: string) => {
      isComposingRef.current = false;
      setSearchInputState(value);
      applySearchTerm(value);
    },
    [applySearchTerm],
  );

  const commitSearchNow = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    applySearchTerm(searchInput);
  }, [applySearchTerm, searchInput]);

  const clearSearch = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    isComposingRef.current = false;
    setSearchInputState('');
    applySearchTerm('');
    setLabelFilterState(ALL_LABELS_FILTER);
  }, [applySearchTerm]);

  const setLabelFilter = useCallback((nextValue: string) => {
    setLabelFilterState(nextValue);
    setCursorStack([undefined]);
    setPageIndex(0);
    scrollTopRef.current = 0;
  }, []);

  const currentCursor = cursorStack[pageIndex] ?? null;
  const effectiveChangeId = listMode === 'change' ? verifiedChangeId : null;
  const apiLabelParam = labelFilterValueToApiParam(labelFilter);
  const queryEnabled = listMode !== 'disabled';

  const queryKey = useMemo(
    () =>
      buildLinksListQueryKey(
        queryScope,
        {
          changeId: effectiveChangeId,
          domainId: activeDomainId,
          label: apiLabelParam,
          q: appliedSearch,
          cursor: currentCursor,
          pageSize,
        },
        { domainScope: scope.domainScope },
      ),
    [
      queryScope,
      effectiveChangeId,
      activeDomainId,
      apiLabelParam,
      appliedSearch,
      currentCursor,
      pageSize,
      scope.domainScope,
    ],
  );

  const query = useQuery<LinkPage>({
    queryKey,
    enabled: queryEnabled,
    // 仅在同授权、域与改动单内保留上一页占位防止跳动，切作用域立即清空
    placeholderData: (previousData, previousQuery) => {
      if (!queryEnabled || !previousQuery) {
        return undefined;
      }
      const prevScope = previousQuery.queryKey[1] as Partial<QueryKeyScope> | undefined;
      if (
        prevScope?.memberId !== queryScope.memberId ||
        prevScope?.authzGeneration !== queryScope.authzGeneration ||
        prevScope?.domainId !== scope.domainScope ||
        prevScope?.release !== queryScope.release ||
        prevScope?.changeSetId !== effectiveChangeId
      ) {
        return undefined;
      }
      return previousData;
    },
    queryFn: ({ signal }) =>
      listLinks(
        requestClient,
        {
          change: effectiveChangeId,
          domainId: activeDomainId,
          label: apiLabelParam,
          q: appliedSearch || undefined,
          pageSize,
          cursor: currentCursor,
        },
        signal,
      ),
  });

  useEffect(() => {
    if (pageIndex > 0 && currentCursor && isCursorInvalidProblem(query.error)) {
      setCursorStack([undefined]);
      setPageIndex(0);
    }
  }, [pageIndex, currentCursor, query.error]);

  const nextCursor = query.data?.next?.trim() || null;

  const goPrevPage = useCallback(() => {
    setPageIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const goNextPage = useCallback(() => {
    if (!nextCursor) {
      return;
    }
    setCursorStack((prev) => {
      const nextStack = prev.slice(0, pageIndex + 1);
      nextStack[pageIndex + 1] = nextCursor;
      return nextStack;
    });
    setPageIndex((prev) => prev + 1);
  }, [nextCursor, pageIndex]);

  const recordScrollTop = useCallback(
    (scrollTop: number) => {
      scrollTopRef.current = scrollTop;
      if (stateScopeKey !== scopeKey || selectedIdScopeKey !== scopeKey) {
        return;
      }
      setScopedLinkListTaskState(scope, {
        searchInput,
        appliedSearch,
        labelFilter,
        cursorStack,
        pageIndex,
        selectedId,
        scrollTop,
      });
    },
    [
      scope,
      scopeKey,
      stateScopeKey,
      selectedIdScopeKey,
      searchInput,
      appliedSearch,
      labelFilter,
      cursorStack,
      pageIndex,
      selectedId,
    ],
  );

  const visibleError = useMemo(() => {
    if (!query.error || isAbortOrStaleError(query.error)) {
      return null;
    }
    if (pageIndex > 0 && currentCursor && isCursorInvalidProblem(query.error)) {
      return null;
    }
    return query.error;
  }, [query.error, pageIndex, currentCursor]);

  const items = useMemo<readonly LinkSummary[]>(
    () => (listMode === 'disabled' ? [] : (query.data?.items ?? [])),
    [listMode, query.data?.items],
  );
  const labelSuggestions = useMemo(
    () => collectDistinctLabels(items, (item) => item.labels),
    [items],
  );

  return {
    items,
    labelFilter,
    setLabelFilter,
    labelSuggestions,
    searchInput,
    appliedSearch,
    setSearchInput,
    onCompositionStart,
    onCompositionEnd,
    commitSearchNow,
    clearSearch,
    pageIndex,
    hasPrevPage: pageIndex > 0,
    hasNextPage: Boolean(nextCursor),
    goPrevPage,
    goNextPage,
    isLoading: queryEnabled && query.isPending,
    isFetching: queryEnabled && query.isFetching,
    isResultsStale: queryEnabled && query.isPlaceholderData,
    error: visibleError,
    refetch: query.refetch,
    initialScrollTop: scrollTopRef.current,
    recordScrollTop,
  };
}
