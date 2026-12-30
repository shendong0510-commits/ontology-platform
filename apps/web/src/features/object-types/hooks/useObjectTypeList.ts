// 对象类型分页列表与检索 Hook：支持 IME 安全防抖搜索、游标翻页、过时请求取消、游标失效恢复、作用域任务位置还原与最新草稿去重叠加。
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import {
  buildDefinitionsListQueryKey,
  type DefinitionPage,
  type DefinitionSummary,
  getChangeWorkspace,
  listDefinitions,
} from '../../../shared/api/definitions';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type QueryKeyScope,
} from '../../../shared/api/requests';
import {
  ALL_LABELS_FILTER,
  collectDistinctLabels,
  groupItemsByPrimaryLabel,
  labelFilterValueToApiParam,
  type PrimaryLabelGroup,
  UNGROUPED_FILTER,
} from '../../../shared/reusable';
import { buildSummaryFromDraft } from '../model/draftModel';
import {
  buildObjectTypesScopeKey,
  getScopedListTaskState,
  listScopedDraftEntries,
  type ObjectTypesViewMode,
  type ObjectTypesScopeDescriptor,
  type PreservedObjectDraftEntry,
  setScopedListTaskState,
} from '../model/scopeStore';

export type ObjectListMode = 'published' | 'workspace' | 'disabled';

export interface ActiveDraftOverlay {
  readonly editorKey: string;
  readonly stableId: string | null;
  readonly summary: DefinitionSummary;
  readonly hasUnsavedChanges: boolean;
}

export interface ObjectTypeListRow {
  readonly key: string;
  readonly id: string;
  readonly stableId: string | null;
  readonly editorKey: string | null;
  readonly summary: DefinitionSummary;
  readonly isDraftInChange: boolean;
  readonly isUnsavedNew: boolean;
  readonly hasUnsavedChanges: boolean;
}

export interface UseObjectTypeListOptions {
  scope: ObjectTypesScopeDescriptor;
  queryScope: QueryKeyScope;
  /** 具体业务域 ID；选择“全部业务域”时为 null。 */
  activeDomainId: string | null;
  listMode: ObjectListMode;
  verifiedChangeId: string | null;
  selectedId: string | null;
  /** 当前 selectedId 所属的作用域键，防止切域/切单首帧误把旧作用域选中项写进新作用域。 */
  selectedIdScopeKey: string;
  /** 单栏下当前任务视图位置及所属作用域键，避免跨作用域污染。 */
  viewMode?: ObjectTypesViewMode;
  viewScopeKey?: string;
  activeDraftOverlay: ActiveDraftOverlay | null;
  /** 当未落库草稿缓存变化时递增以同步列表投影。 */
  draftOverlayVersion: number;
  pageSize?: number;
}

export interface UseObjectTypeListResult {
  rows: readonly ObjectTypeListRow[];
  groups: readonly PrimaryLabelGroup<ObjectTypeListRow>[];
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

/** 提取某条内存草稿对应的服务端稳定 ID（含组件卸载期间已确认落库但尚未合入的新建 ID）。 */
function resolveEntryStableId(entry: PreservedObjectDraftEntry): string | null {
  if (entry.draft.stableId) {
    return entry.draft.stableId;
  }
  if (entry.settledPendingOutcome?.kind === 'succeeded') {
    return entry.settledPendingOutcome.result.receipt.id;
  }
  return null;
}

/** 管理当前授权与改动单范围下的对象类型搜索、分页、位置记忆与实时草稿去重叠加。 */
export function useObjectTypeList({
  scope,
  queryScope,
  activeDomainId,
  listMode,
  verifiedChangeId,
  selectedId,
  selectedIdScopeKey,
  viewMode,
  viewScopeKey,
  activeDraftOverlay,
  draftOverlayVersion,
  pageSize = 20,
}: UseObjectTypeListOptions): UseObjectTypeListResult {
  const requestClient = useRequestClient();
  const scopeKey = buildObjectTypesScopeKey(scope);

  const initialStoredRef = useRef(getScopedListTaskState(scope));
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

  // 切换身份、授权代次、业务域、发布号或改动单时先恢复新范围任务位置，绝不把旧范围条件写进新范围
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
    const restored = getScopedListTaskState(scope);
    setStateScopeKey(scopeKey);
    setSearchInputState(restored?.searchInput ?? '');
    setAppliedSearch(restored?.appliedSearch ?? '');
    setLabelFilterState(restored?.labelFilter ?? ALL_LABELS_FILTER);
    setCursorStack(restored?.cursorStack?.length ? restored.cursorStack : [undefined]);
    setPageIndex(restored?.pageIndex ?? 0);
    scrollTopRef.current = restored?.scrollTop ?? 0;
  }, [scope, scopeKey]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  // 仅当列表态、selectedId 与视图位置都已同步到当前 scopeKey 时才回写任务位置，避免首次挂载或切范围首帧覆盖原状态
  useEffect(() => {
    if (
      stateScopeKey !== scopeKey ||
      selectedIdScopeKey !== scopeKey ||
      (viewScopeKey !== undefined && viewScopeKey !== scopeKey)
    ) {
      return;
    }
    setScopedListTaskState(scope, {
      searchInput,
      appliedSearch,
      labelFilter,
      cursorStack,
      pageIndex,
      selectedId,
      viewMode: selectedId ? (viewMode ?? 'list') : 'list',
      scrollTop: scrollTopRef.current,
    });
  }, [
    scope,
    scopeKey,
    stateScopeKey,
    selectedIdScopeKey,
    viewScopeKey,
    searchInput,
    appliedSearch,
    labelFilter,
    cursorStack,
    pageIndex,
    selectedId,
    viewMode,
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
  const effectiveMode = listMode === 'workspace' && verifiedChangeId ? 'workspace' : 'published';
  const effectiveChangeId = effectiveMode === 'workspace' ? verifiedChangeId : null;
  const apiLabelParam = labelFilterValueToApiParam(labelFilter);
  const queryEnabled = listMode !== 'disabled';

  const queryKey = useMemo(
    () =>
      buildDefinitionsListQueryKey(
        queryScope,
        {
          mode: effectiveMode,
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
      effectiveMode,
      effectiveChangeId,
      activeDomainId,
      apiLabelParam,
      appliedSearch,
      currentCursor,
      pageSize,
      scope.domainScope,
    ],
  );

  const query = useQuery<DefinitionPage>({
    queryKey,
    enabled: queryEnabled,
    // 仅在同一授权、域与改动单作用域内翻页/搜索时保留占位避免跳动，跨范围绝不展示旧数据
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
    queryFn: ({ signal }) => {
      // 按标签筛选时使用支持 change 与 label 参数的 /definitions 接口
      if (apiLabelParam !== null) {
        return listDefinitions(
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
        );
      }
      if (effectiveMode === 'workspace' && effectiveChangeId) {
        return getChangeWorkspace(
          requestClient,
          effectiveChangeId,
          {
            domainId: activeDomainId,
            q: appliedSearch || undefined,
            pageSize,
            cursor: currentCursor,
          },
          signal,
        );
      }
      return listDefinitions(
        requestClient,
        {
          domainId: activeDomainId,
          q: appliedSearch || undefined,
          pageSize,
          cursor: currentCursor,
        },
        signal,
      );
    },
  });

  // 草稿保存推进整单修订后旧游标会失效，遇到游标失效时自动回退首页重新按原条件查询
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
      if (
        stateScopeKey !== scopeKey ||
        selectedIdScopeKey !== scopeKey ||
        (viewScopeKey !== undefined && viewScopeKey !== scopeKey)
      ) {
        return;
      }
      setScopedListTaskState(scope, {
        searchInput,
        appliedSearch,
        labelFilter,
        cursorStack,
        pageIndex,
        selectedId,
        viewMode: selectedId ? (viewMode ?? 'list') : 'list',
        scrollTop,
      });
    },
    [
      scope,
      scopeKey,
      stateScopeKey,
      selectedIdScopeKey,
      viewScopeKey,
      searchInput,
      appliedSearch,
      labelFilter,
      cursorStack,
      pageIndex,
      selectedId,
      viewMode,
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

  const rows = useMemo<ObjectTypeListRow[]>(() => {
    if (listMode === 'disabled') {
      return [];
    }
    void draftOverlayVersion;

    const serverItems = query.data?.items ?? [];
    const preserved = listScopedDraftEntries(scope);
    const preservedByStableId = new Map<string, PreservedObjectDraftEntry>();
    const stableIdByEditorKey = new Map<string, string>();
    const unsavedNewEntries: ObjectTypeListRow[] = [];

    const matchesLabelFilter = (summary: DefinitionSummary): boolean => {
      if (labelFilter === ALL_LABELS_FILTER) {
        return true;
      }
      const primary = summary.labels?.primary?.trim() || '';
      const others = summary.labels?.others ?? [];
      if (labelFilter === UNGROUPED_FILTER) {
        return !primary && others.length === 0;
      }
      return primary === labelFilter || others.includes(labelFilter);
    };

    for (const entry of preserved) {
      const resolvedId = resolveEntryStableId(entry);
      if (resolvedId) {
        preservedByStableId.set(resolvedId, entry);
        stableIdByEditorKey.set(entry.draft.editorKey, resolvedId);
        continue;
      }
      const matchesDomain = !activeDomainId || entry.draft.domainId === activeDomainId;
      const qLower = appliedSearch.trim().toLowerCase();
      const summary = buildSummaryFromDraft(entry.draft);
      const matchesQuery =
        !qLower ||
        summary.name.toLowerCase().includes(qLower) ||
        (summary.apiName?.toLowerCase().includes(qLower) ?? false);
      if (matchesDomain && matchesQuery && matchesLabelFilter(summary) && pageIndex === 0) {
        unsavedNewEntries.push({
          key: entry.draft.editorKey,
          id: entry.draft.editorKey,
          stableId: null,
          editorKey: entry.draft.editorKey,
          summary,
          isDraftInChange: true,
          isUnsavedNew: true,
          hasUnsavedChanges:
            entry.localVersion > entry.confirmedVersion ||
            Boolean(entry.pendingSavePlan) ||
            Boolean(entry.failedRetryPlan) ||
            entry.conflictActive,
        });
      }
    }

    const activeEffectiveStableId =
      activeDraftOverlay?.stableId ??
      (activeDraftOverlay ? stableIdByEditorKey.get(activeDraftOverlay.editorKey) ?? null : null);

    // 若当前正在编辑全新的未落库对象，确保它在列表顶部实时反映最新输入且不与已落库项重复
    if (
      activeDraftOverlay &&
      activeEffectiveStableId === null &&
      (!activeDomainId || activeDraftOverlay.summary.domainId === activeDomainId) &&
      pageIndex === 0
    ) {
      const existingIdx = unsavedNewEntries.findIndex(
        (row) => row.editorKey === activeDraftOverlay.editorKey,
      );
      const liveRow: ObjectTypeListRow = {
        key: activeDraftOverlay.editorKey,
        id: activeDraftOverlay.editorKey,
        stableId: null,
        editorKey: activeDraftOverlay.editorKey,
        summary: activeDraftOverlay.summary,
        isDraftInChange: true,
        isUnsavedNew: true,
        hasUnsavedChanges: activeDraftOverlay.hasUnsavedChanges,
      };
      if (existingIdx >= 0) {
        unsavedNewEntries[existingIdx] = liveRow;
      } else {
        unsavedNewEntries.unshift(liveRow);
      }
    }

    const seenStableIds = new Set<string>();
    const mergedServerRows: ObjectTypeListRow[] = serverItems.map((item) => {
      seenStableIds.add(item.id);
      if (activeDraftOverlay && activeEffectiveStableId === item.id) {
        return {
          key: item.id,
          id: item.id,
          stableId: item.id,
          editorKey: activeDraftOverlay.editorKey,
          summary: {
            ...item,
            name: activeDraftOverlay.summary.name,
            status: activeDraftOverlay.summary.status,
            apiName: activeDraftOverlay.summary.apiName,
            icon: activeDraftOverlay.summary.icon,
            colorHue: activeDraftOverlay.summary.colorHue,
            sourceName: activeDraftOverlay.summary.sourceName,
            hasSource: activeDraftOverlay.summary.hasSource,
            labels: activeDraftOverlay.summary.labels,
            grain: activeDraftOverlay.summary.grain,
            revision: activeDraftOverlay.summary.revision ?? item.revision,
          },
          isDraftInChange:
            typeof item.revision === 'number' ||
            typeof activeDraftOverlay.summary.revision === 'number' ||
            activeDraftOverlay.hasUnsavedChanges,
          isUnsavedNew: false,
          hasUnsavedChanges: activeDraftOverlay.hasUnsavedChanges,
        };
      }

      const savedLocal = preservedByStableId.get(item.id);
      if (savedLocal) {
        const localSummary = buildSummaryFromDraft(savedLocal.draft, item.id);
        return {
          key: item.id,
          id: item.id,
          stableId: item.id,
          editorKey: savedLocal.draft.editorKey,
          summary: {
            ...item,
            name: localSummary.name,
            status: localSummary.status,
            apiName: localSummary.apiName,
            icon: localSummary.icon,
            colorHue: localSummary.colorHue,
            sourceName: localSummary.sourceName,
            hasSource: localSummary.hasSource,
            labels: localSummary.labels,
            grain: localSummary.grain,
            revision: localSummary.revision ?? item.revision,
          },
          isDraftInChange: true,
          isUnsavedNew: false,
          hasUnsavedChanges:
            savedLocal.localVersion > savedLocal.confirmedVersion ||
            Boolean(savedLocal.pendingSavePlan) ||
            Boolean(savedLocal.failedRetryPlan) ||
            savedLocal.conflictActive,
        };
      }

      return {
        key: item.id,
        id: item.id,
        stableId: item.id,
        editorKey: null,
        summary: item,
        isDraftInChange: typeof item.revision === 'number',
        isUnsavedNew: false,
        hasUnsavedChanges: false,
      };
    });

    // 若当前活跃编辑对象刚拿到 stableId 但服务端分页缓存尚未含该条目，在首页补充展示
    if (
      activeDraftOverlay &&
      activeEffectiveStableId &&
      !seenStableIds.has(activeEffectiveStableId) &&
      (!activeDomainId || activeDraftOverlay.summary.domainId === activeDomainId) &&
      pageIndex === 0
    ) {
      const qLower = appliedSearch.trim().toLowerCase();
      const matchesQuery =
        !qLower ||
        activeDraftOverlay.summary.name.toLowerCase().includes(qLower) ||
        (activeDraftOverlay.summary.apiName?.toLowerCase().includes(qLower) ?? false);
      if (matchesQuery) {
        mergedServerRows.unshift({
          key: activeEffectiveStableId,
          id: activeEffectiveStableId,
          stableId: activeEffectiveStableId,
          editorKey: activeDraftOverlay.editorKey,
          summary: {
            ...activeDraftOverlay.summary,
            id: activeEffectiveStableId,
          },
          isDraftInChange: true,
          isUnsavedNew: false,
          hasUnsavedChanges: activeDraftOverlay.hasUnsavedChanges,
        });
      }
    }

    return [...unsavedNewEntries, ...mergedServerRows];
  }, [
    listMode,
    query.data?.items,
    scope,
    activeDomainId,
    appliedSearch,
    labelFilter,
    pageIndex,
    activeDraftOverlay,
    draftOverlayVersion,
  ]);

  const groups = useMemo(
    () => groupItemsByPrimaryLabel(rows, (row) => row.summary.labels?.primary),
    [rows],
  );
  const labelSuggestions = useMemo(
    () => collectDistinctLabels(rows, (row) => row.summary.labels),
    [rows],
  );

  return {
    rows,
    groups,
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
