// 可复用定义分页检索钩子：按种类页签、关键字与标签筛选分页查询，按主标签分段并恢复当前作用域任务位置。
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../app/session/SessionContext';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type QueryKeyScope,
} from '../../shared/api/requests';
import {
  buildReusableListQueryKey,
  type DefinitionHit,
  type DefinitionHits,
  listReusableDefinitions,
  type ReusableKind,
} from '../../shared/api/reusable';
import {
  ALL_LABELS_FILTER,
  collectDistinctLabels,
  labelFilterValueToApiParam,
} from '../../shared/reusable';
import {
  buildReusableScopeKey,
  getScopedReusableListState,
  type ReusableScopeDescriptor,
  setScopedReusableListState,
} from './reusableStore';

export type ReusableListMode = 'published' | 'change' | 'disabled';

export interface UseReusableListOptions {
  scope: ReusableScopeDescriptor;
  queryScope: QueryKeyScope;
  activeDomainId: string | null;
  listMode: ReusableListMode;
  verifiedChangeId: string | null;
  selectedId: string | null;
  selectedIdScopeKey: string;
  initialKind?: ReusableKind;
}

export interface UseReusableListResult {
  activeKind: ReusableKind;
  setActiveKind: (kind: ReusableKind) => void;
  searchInput: string;
  appliedSearch: string;
  labelFilter: string;
  setLabelFilter: (value: string) => void;
  items: readonly DefinitionHit[];
  labelSuggestions: readonly string[];
  pageIndex: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  isLoading: boolean;
  isFetching: boolean;
  isPlaceholderData: boolean;
  error: unknown;
  initialScrollTop: number;
  handleSearchInputChange: (value: string) => void;
  handleCompositionStart: () => void;
  handleCompositionEnd: (value: string) => void;
  clearFilters: () => void;
  goNextPage: () => void;
  goPrevPage: () => void;
  setScrollTop: (scrollTop: number) => void;
  refetch: () => Promise<unknown>;
}

const PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 220;

function isInvalidCursorError(error: unknown): boolean {
  if (!(error instanceof ApiProblemError)) {
    return false;
  }
  if (error.problem.status !== 400) {
    return false;
  }
  const combined = `${error.problem.code} ${error.problem.detail}`.toLowerCase();
  return combined.includes('cursor') || combined.includes('游标');
}

/** 管理接口、共享属性与值类型三类列表的分页、搜索、标签筛选与按主标签分段。 */
export function useReusableList({
  scope,
  queryScope,
  activeDomainId,
  listMode,
  verifiedChangeId,
  selectedId,
  selectedIdScopeKey,
  initialKind = 'interface',
}: UseReusableListOptions): UseReusableListResult {
  const requestClient = useRequestClient();
  const scopeKey = useMemo(() => buildReusableScopeKey(scope), [scope]);

  const initialRestored = getScopedReusableListState(scope);
  const [activeKind, setActiveKindState] = useState<ReusableKind>(
    () => initialRestored?.kind ?? initialKind,
  );
  const [searchInput, setSearchInput] = useState<string>(() => initialRestored?.searchInput ?? '');
  const [appliedSearch, setAppliedSearch] = useState<string>(
    () => initialRestored?.appliedSearch ?? '',
  );
  const [labelFilter, setLabelFilterState] = useState<string>(
    () => initialRestored?.labelFilter ?? ALL_LABELS_FILTER,
  );
  const [cursorStack, setCursorStack] = useState<ReadonlyArray<string | undefined>>(
    () => initialRestored?.cursorStack ?? [undefined],
  );
  const [pageIndex, setPageIndex] = useState<number>(() => initialRestored?.pageIndex ?? 0);
  const [initialScrollTop, setInitialScrollTop] = useState<number>(
    () => initialRestored?.scrollTop ?? 0,
  );

  const scrollTopRef = useRef<number>(initialRestored?.scrollTop ?? 0);
  const composingRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const prevScopeKeyRef = useRef<string>(scopeKey);

  // 作用域变化时恢复目标作用域保存的列表页签、搜索词、标签筛选与页码
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const restored = getScopedReusableListState(scope);
    setActiveKindState(restored?.kind ?? initialKind);
    setSearchInput(restored?.searchInput ?? '');
    setAppliedSearch(restored?.appliedSearch ?? '');
    setLabelFilterState(restored?.labelFilter ?? ALL_LABELS_FILTER);
    setCursorStack(restored?.cursorStack ?? [undefined]);
    setPageIndex(restored?.pageIndex ?? 0);
    const nextScroll = restored?.scrollTop ?? 0;
    scrollTopRef.current = nextScroll;
    setInitialScrollTop(nextScroll);
  }, [scope, scopeKey, initialKind]);

  useEffect(
    () => () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    },
    [],
  );

  const effectiveChangeId = listMode === 'change' ? verifiedChangeId : null;
  const currentCursor = cursorStack[pageIndex] ?? null;
  const apiLabelParam = labelFilterValueToApiParam(labelFilter);

  const queryKey = useMemo(
    () =>
      buildReusableListQueryKey(
        queryScope,
        {
          kind: activeKind,
          changeId: effectiveChangeId,
          domainId: activeDomainId,
          label: apiLabelParam ?? null,
          q: appliedSearch,
          cursor: currentCursor,
          pageSize: PAGE_SIZE,
        },
        { domainScope: scope.domainScope },
      ),
    [
      queryScope,
      activeKind,
      effectiveChangeId,
      activeDomainId,
      apiLabelParam,
      appliedSearch,
      currentCursor,
      scope.domainScope,
    ],
  );

  const query = useQuery<DefinitionHits>({
    queryKey,
    enabled: listMode !== 'disabled',
    staleTime: 0,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      listReusableDefinitions(
        requestClient,
        {
          kind: activeKind,
          change: effectiveChangeId,
          domainId: activeDomainId,
          label: apiLabelParam,
          q: appliedSearch || undefined,
          cursor: currentCursor,
          pageSize: PAGE_SIZE,
        },
        signal,
      ),
  });

  // 游标失效时自动回退首页重新分页
  useEffect(() => {
    if (query.error && isInvalidCursorError(query.error) && pageIndex > 0) {
      setCursorStack([undefined]);
      setPageIndex(0);
    }
  }, [query.error, pageIndex]);

  // 同步保存当前作用域的列表状态（仅当选中项归属同一作用域时才写回，避免切域瞬间覆写原任务位）
  useEffect(() => {
    if (selectedIdScopeKey !== scopeKey) {
      return;
    }
    setScopedReusableListState(scope, {
      kind: activeKind,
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
    selectedIdScopeKey,
    activeKind,
    searchInput,
    appliedSearch,
    labelFilter,
    cursorStack,
    pageIndex,
    selectedId,
  ]);

  const commitSearch = useCallback((rawValue: string) => {
    const trimmed = rawValue.trim();
    setAppliedSearch(trimmed);
    setCursorStack([undefined]);
    setPageIndex(0);
  }, []);

  const scheduleSearch = useCallback(
    (rawValue: string) => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        commitSearch(rawValue);
      }, SEARCH_DEBOUNCE_MS);
    },
    [commitSearch],
  );

  const handleSearchInputChange = useCallback(
    (value: string) => {
      setSearchInput(value);
      if (!composingRef.current) {
        scheduleSearch(value);
      }
    },
    [scheduleSearch],
  );

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(
    (value: string) => {
      composingRef.current = false;
      setSearchInput(value);
      scheduleSearch(value);
    },
    [scheduleSearch],
  );

  const setActiveKind = useCallback((nextKind: ReusableKind) => {
    setActiveKindState(nextKind);
    setCursorStack([undefined]);
    setPageIndex(0);
    scrollTopRef.current = 0;
  }, []);

  const setLabelFilter = useCallback((nextValue: string) => {
    setLabelFilterState(nextValue);
    setCursorStack([undefined]);
    setPageIndex(0);
    scrollTopRef.current = 0;
  }, []);

  const clearFilters = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setSearchInput('');
    setAppliedSearch('');
    setLabelFilterState(ALL_LABELS_FILTER);
    setCursorStack([undefined]);
    setPageIndex(0);
    scrollTopRef.current = 0;
  }, []);

  const nextCursor = query.data?.next?.trim() || null;

  const goNextPage = useCallback(() => {
    if (!nextCursor) {
      return;
    }
    setCursorStack((prev) => {
      const next = prev.slice(0, pageIndex + 1);
      next[pageIndex + 1] = nextCursor;
      return next;
    });
    setPageIndex((prev) => prev + 1);
  }, [nextCursor, pageIndex]);

  const goPrevPage = useCallback(() => {
    setPageIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const setScrollTop = useCallback(
    (nextTop: number) => {
      scrollTopRef.current = nextTop;
      if (selectedIdScopeKey !== scopeKey) {
        return;
      }
      setScopedReusableListState(scope, {
        kind: activeKind,
        searchInput,
        appliedSearch,
        labelFilter,
        cursorStack,
        pageIndex,
        selectedId,
        scrollTop: nextTop,
      });
    },
    [
      scope,
      scopeKey,
      selectedIdScopeKey,
      activeKind,
      searchInput,
      appliedSearch,
      labelFilter,
      cursorStack,
      pageIndex,
      selectedId,
    ],
  );

  const items = useMemo<readonly DefinitionHit[]>(
    () => query.data?.items ?? [],
    [query.data?.items],
  );
  const labelSuggestions = useMemo(
    () => collectDistinctLabels(items, (item) => item.labels),
    [items],
  );

  const visibleError = query.error && !isAbortOrStaleError(query.error) ? query.error : null;

  return {
    activeKind,
    setActiveKind,
    searchInput,
    appliedSearch,
    labelFilter,
    setLabelFilter,
    items,
    labelSuggestions,
    pageIndex,
    hasPrevPage: pageIndex > 0,
    hasNextPage: Boolean(nextCursor),
    isLoading: query.isPending,
    isFetching: query.isFetching,
    isPlaceholderData: query.isPlaceholderData,
    error: visibleError,
    initialScrollTop,
    handleSearchInputChange,
    handleCompositionStart,
    handleCompositionEnd,
    clearFilters,
    goNextPage,
    goPrevPage,
    setScrollTop,
    refetch: () => query.refetch(),
  };
}
