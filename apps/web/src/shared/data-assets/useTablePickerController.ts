// 选表器检索、分页恢复、输入法防抖与选中态控制 Hook：负责单一作用域内的查询编排与状态持久化。
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invalidateDataStatusQueries } from '../api/dataStatus';
import {
  buildDataTableDetailQueryKey,
  type ChangeReceipt,
  type DataTable,
  type DataTableDetail,
  type DataTableDetailRecord,
  getDataTable,
  invalidateDataCatalogQueries,
  removeDataTableProfileQueries,
  removeInactiveDataCatalogQueries,
  type SourceColumn,
} from '../api/dataTables';
import { ApiProblemError, type QueryKeyScope, type RequestClient } from '../api/requests';
import { useToast } from '../ui/Toast';
import {
  canConfirmTableIdentity,
  canFetchTableProfile,
  type ConfirmedCandidateKeyRecord,
  getSourceColumnPrimaryKeyEligibility,
  getTableSelectability,
  resolveValidConfirmedCandidateKey,
} from './tableModel';
import {
  type CompactPickerPane,
  isConnectionTriggerConsumed,
  markConnectionTriggerConsumed,
  readScopedTablePickerState,
  writeScopedTablePickerState,
} from './tablePickerStateStore';
import { type TableProfileLoader, useTablePickerData } from './useTablePickerData';

const SEARCH_DEBOUNCE_MS = 220;

export interface TableSelectionPayload {
  table: DataTable;
  columns: SourceColumn[];
  detail: DataTableDetail;
  etag: string;
}

export interface TablePickerConnectionTrigger {
  connectionId: string | null;
  token: number;
}

export interface UseTablePickerControllerOptions {
  mode: 'browse' | 'select';
  stateKey: string;
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
  isAdmin: boolean;
  inUseFilter: boolean | null;
  initialConnectionFilter: TablePickerConnectionTrigger | null;
  onConnectionFilterConsumed?: (token: number) => void;
  initialTableId: string | null;
  allowedInUseTableId?: string | null;
  loadProfile?: TableProfileLoader;
  onSelect?: (payload: TableSelectionPayload, candidateKey?: string) => void;
}

/** 管理单一作用域内选表器的筛选、分页恢复、中文输入法防抖、候选键校验与异步详情交互。 */
export function useTablePickerController({
  mode,
  stateKey,
  requestClient,
  queryScope,
  domainId,
  isAdmin,
  inUseFilter,
  initialConnectionFilter,
  onConnectionFilterConsumed,
  initialTableId,
  allowedInUseTableId = null,
  loadProfile,
  onSelect,
}: UseTablePickerControllerOptions) {
  const queryClient = useQueryClient();
  const { show } = useToast();

  const [initialBoot] = useState(() => {
    const saved = readScopedTablePickerState(queryScope, stateKey, inUseFilter);
    const trimmedTableId = initialTableId?.trim() || null;
    const shouldApplyTrigger = Boolean(
      initialConnectionFilter && !isConnectionTriggerConsumed(initialConnectionFilter),
    );
    if (shouldApplyTrigger && initialConnectionFilter) {
      return {
        selectedTableId: trimmedTableId,
        connectionId: initialConnectionFilter.connectionId,
        namespace: null as string | null,
        searchQuery: '',
        pageIndex: 0,
        cursorStack: [] as string[],
        listScrollTop: 0,
        compactPane: (trimmedTableId ? 'detail' : 'list') as CompactPickerPane,
        confirmedCandidateKeys: saved.confirmedCandidateKeys,
        appliedTrigger: initialConnectionFilter,
      };
    }
    const nextSelected = trimmedTableId ?? saved.selectedTableId;
    const nextPane: CompactPickerPane = trimmedTableId
      ? 'detail'
      : nextSelected
        ? saved.compactPane
        : 'list';
    return {
      selectedTableId: nextSelected,
      connectionId: saved.connectionId,
      namespace: saved.namespace,
      searchQuery: saved.searchQuery,
      pageIndex: saved.pageIndex,
      cursorStack: saved.cursorStack,
      listScrollTop: saved.listScrollTop,
      compactPane: nextPane,
      confirmedCandidateKeys: saved.confirmedCandidateKeys,
      appliedTrigger: null as TablePickerConnectionTrigger | null,
    };
  });

  const [selectedTableId, setSelectedTableId] = useState<string | null>(
    initialBoot.selectedTableId,
  );
  const [connectionId, setConnectionId] = useState<string | null>(initialBoot.connectionId);
  const [namespace, setNamespace] = useState<string | null>(initialBoot.namespace);
  const [searchInput, setSearchInput] = useState<string>(initialBoot.searchQuery);
  const [debouncedQuery, setDebouncedQuery] = useState<string>(
    initialBoot.searchQuery.trim(),
  );
  const [isComposing, setIsComposing] = useState(false);
  const [pageIndex, setPageIndex] = useState<number>(initialBoot.pageIndex);
  const [cursorStack, setCursorStack] = useState<string[]>(initialBoot.cursorStack);
  const [compactPane, setCompactPane] = useState<CompactPickerPane>(initialBoot.compactPane);
  const [confirmedCandidateKeys, setConfirmedCandidateKeys] = useState<
    Record<string, ConfirmedCandidateKeyRecord>
  >(initialBoot.confirmedCandidateKeys);
  const [returnToTableId, setReturnToTableId] = useState<string | null>(null);
  const [confirmDialogOpen, setConfirmDialogOpen] = useState(false);
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);

  const selectedTableIdRef = useRef(selectedTableId);
  selectedTableIdRef.current = selectedTableId;
  const mountedRef = useRef(true);
  const lastInitialTableIdRef = useRef<string | null>(initialTableId?.trim() || null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!initialConnectionFilter || isConnectionTriggerConsumed(initialConnectionFilter)) {
      return;
    }
    markConnectionTriggerConsumed(initialConnectionFilter);

    const nextConnectionId = initialConnectionFilter.connectionId;
    const nextSelectedId = initialTableId?.trim() || null;
    const nextPane: CompactPickerPane = nextSelectedId ? 'detail' : 'list';

    if (initialBoot.appliedTrigger !== initialConnectionFilter) {
      setConnectionId(nextConnectionId);
      setNamespace(null);
      setSearchInput('');
      setDebouncedQuery('');
      setPageIndex(0);
      setCursorStack([]);
      setSelectedTableId(nextSelectedId);
      setCompactPane(nextPane);
      setReturnToTableId(null);
      setConfirmDialogOpen(false);
      setSettingsDialogOpen(false);
    }

    writeScopedTablePickerState(
      queryScope,
      stateKey,
      {
        connectionId: nextConnectionId,
        namespace: null,
        searchQuery: '',
        pageIndex: 0,
        cursorStack: [],
        listScrollTop: 0,
        compactPane: nextPane,
        selectedTableId: nextSelectedId,
      },
      inUseFilter,
    );
    onConnectionFilterConsumed?.(initialConnectionFilter.token);
  }, [
    inUseFilter,
    initialBoot.appliedTrigger,
    initialConnectionFilter,
    initialTableId,
    onConnectionFilterConsumed,
    queryScope,
    stateKey,
  ]);

  useEffect(() => {
    const trimmed = initialTableId?.trim() || null;
    if (!trimmed || trimmed === lastInitialTableIdRef.current) {
      return;
    }
    lastInitialTableIdRef.current = trimmed;
    setSelectedTableId(trimmed);
    setCompactPane('detail');
    setReturnToTableId(null);
    setConfirmDialogOpen(false);
    setSettingsDialogOpen(false);
    writeScopedTablePickerState(
      queryScope,
      stateKey,
      { selectedTableId: trimmed, compactPane: 'detail' },
      inUseFilter,
    );
  }, [inUseFilter, initialTableId, queryScope, stateKey]);

  const commitSearchQuery = useCallback(
    (nextTrimmed: string) => {
      setDebouncedQuery(nextTrimmed);
      setPageIndex(0);
      setCursorStack([]);
      setSelectedTableId(null);
      setCompactPane('list');
      setReturnToTableId(null);
      setConfirmDialogOpen(false);
      writeScopedTablePickerState(
        queryScope,
        stateKey,
        {
          searchQuery: nextTrimmed,
          pageIndex: 0,
          cursorStack: [],
          listScrollTop: 0,
          compactPane: 'list',
          selectedTableId: null,
        },
        inUseFilter,
      );
    },
    [inUseFilter, queryScope, stateKey],
  );

  useEffect(() => {
    if (isComposing) {
      return;
    }
    const trimmed = searchInput.trim();
    if (trimmed === debouncedQuery) {
      return;
    }
    const timer = window.setTimeout(() => {
      commitSearchQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [commitSearchQuery, debouncedQuery, isComposing, searchInput]);

  const currentCursor = pageIndex > 0 ? cursorStack[pageIndex - 1] : undefined;

  const isInspectingReplacedHistory = Boolean(returnToTableId);

  const {
    connectionsQuery,
    connectionOptions,
    namespacesQuery,
    namespaceOptions,
    tablesQuery,
    detailQuery,
    detailLoading,
    activeDetailRecord,
    profileEligible,
    profileQuery,
    profileLoading,
    profileSnapshotMismatch,
    activeProfile,
    mappingsQuery,
    activeMappings,
  } = useTablePickerData({
    requestClient,
    queryScope,
    domainId,
    canRead: true,
    connectionId,
    namespace,
    debouncedQuery,
    inUse: inUseFilter,
    cursor: currentCursor,
    selectedTableId,
    isInspectingReplacedHistory,
    loadProfile,
  });

  const tables = tablesQuery.data?.items ?? [];
  const nextCursor = tablesQuery.data?.next;
  const isSearchPending = searchInput.trim() !== debouncedQuery;
  const isListStale = isSearchPending || tablesQuery.isPlaceholderData;

  const selectedSummary = useMemo(
    () =>
      selectedTableId
        ? (tables.find((item) => item.id === selectedTableId) ?? null)
        : null,
    [selectedTableId, tables],
  );

  const selectedCandidateKey = useMemo(() => {
    if (!selectedTableId || !activeDetailRecord) {
      return null;
    }
    return resolveValidConfirmedCandidateKey(
      confirmedCandidateKeys[selectedTableId],
      activeDetailRecord.data,
    );
  }, [activeDetailRecord, confirmedCandidateKeys, selectedTableId]);

  const refetchTables = tablesQuery.refetch;
  const refetchConnections = connectionsQuery.refetch;
  const refetchNamespaces = namespacesQuery.refetch;
  const refetchDetail = detailQuery.refetch;
  const refetchMappings = mappingsQuery.refetch;
  const refetchProfile = profileQuery.refetch;

  const handleSelectTable = useCallback(
    (nextTableId: string) => {
      if (isListStale) {
        return;
      }
      setSelectedTableId(nextTableId);
      setCompactPane('detail');
      setReturnToTableId(null);
      setConfirmDialogOpen(false);
      setSettingsDialogOpen(false);
      writeScopedTablePickerState(
        queryScope,
        stateKey,
        { selectedTableId: nextTableId, compactPane: 'detail' },
        inUseFilter,
      );
    },
    [inUseFilter, isListStale, queryScope, stateKey],
  );

  const handleReturnToList = useCallback(() => {
    setCompactPane('list');
    writeScopedTablePickerState(
      queryScope,
      stateKey,
      { compactPane: 'list' },
      inUseFilter,
    );
  }, [inUseFilter, queryScope, stateKey]);

  const getSavedScrollTop = useCallback(
    () => readScopedTablePickerState(queryScope, stateKey, inUseFilter).listScrollTop,
    [inUseFilter, queryScope, stateKey],
  );

  const handleSearchCompositionStart = useCallback(() => {
    setIsComposing(true);
  }, []);

  const handleSearchCompositionEnd = useCallback((value: string) => {
    setIsComposing(false);
    setSearchInput(value);
  }, []);

  const handleSearchInputChange = useCallback((nextValue: string) => {
    setSearchInput(nextValue);
  }, []);

  const handleSearchSubmit = useCallback(
    (rawValue: string) => {
      const trimmed = rawValue.trim();
      setIsComposing(false);
      setSearchInput(rawValue);
      if (trimmed !== debouncedQuery) {
        commitSearchQuery(trimmed);
        return;
      }
      if (pageIndex > 0) {
        setPageIndex(0);
        setCursorStack([]);
        setSelectedTableId(null);
        setCompactPane('list');
        writeScopedTablePickerState(
          queryScope,
          stateKey,
          {
            searchQuery: trimmed,
            pageIndex: 0,
            cursorStack: [],
            listScrollTop: 0,
            compactPane: 'list',
            selectedTableId: null,
          },
          inUseFilter,
        );
        return;
      }
      void refetchTables();
    },
    [commitSearchQuery, debouncedQuery, inUseFilter, pageIndex, queryScope, refetchTables, stateKey],
  );

  const handleConnectionChange = useCallback(
    (nextConnectionId: string | null) => {
      setConnectionId(nextConnectionId);
      setNamespace(null);
      setPageIndex(0);
      setCursorStack([]);
      setSelectedTableId(null);
      setCompactPane('list');
      setReturnToTableId(null);
      setConfirmDialogOpen(false);
      writeScopedTablePickerState(
        queryScope,
        stateKey,
        {
          connectionId: nextConnectionId,
          namespace: null,
          pageIndex: 0,
          cursorStack: [],
          listScrollTop: 0,
          compactPane: 'list',
          selectedTableId: null,
        },
        inUseFilter,
      );
    },
    [inUseFilter, queryScope, stateKey],
  );

  const handleNamespaceChange = useCallback(
    (nextNamespace: string | null) => {
      setNamespace(nextNamespace);
      setPageIndex(0);
      setCursorStack([]);
      setSelectedTableId(null);
      setCompactPane('list');
      setReturnToTableId(null);
      setConfirmDialogOpen(false);
      writeScopedTablePickerState(
        queryScope,
        stateKey,
        {
          namespace: nextNamespace,
          pageIndex: 0,
          cursorStack: [],
          listScrollTop: 0,
          compactPane: 'list',
          selectedTableId: null,
        },
        inUseFilter,
      );
    },
    [inUseFilter, queryScope, stateKey],
  );

  const handleClearFilters = useCallback(() => {
    setConnectionId(null);
    setNamespace(null);
    setIsComposing(false);
    setSearchInput('');
    setDebouncedQuery('');
    setPageIndex(0);
    setCursorStack([]);
    setSelectedTableId(null);
    setCompactPane('list');
    setReturnToTableId(null);
    setConfirmDialogOpen(false);
    writeScopedTablePickerState(
      queryScope,
      stateKey,
      {
        connectionId: null,
        namespace: null,
        searchQuery: '',
        pageIndex: 0,
        cursorStack: [],
        listScrollTop: 0,
        compactPane: 'list',
        selectedTableId: null,
      },
      inUseFilter,
    );
  }, [inUseFilter, queryScope, stateKey]);

  const handlePrevPage = useCallback(() => {
    if (isListStale || tablesQuery.isFetching || pageIndex <= 0) {
      return;
    }
    const nextPage = Math.max(0, pageIndex - 1);
    setPageIndex(nextPage);
    writeScopedTablePickerState(
      queryScope,
      stateKey,
      { pageIndex: nextPage, listScrollTop: 0 },
      inUseFilter,
    );
  }, [inUseFilter, isListStale, pageIndex, queryScope, stateKey, tablesQuery.isFetching]);

  const handleNextPage = useCallback(() => {
    if (isListStale || tablesQuery.isFetching || !nextCursor) {
      return;
    }
    const nextStack = [...cursorStack.slice(0, pageIndex), nextCursor];
    const nextPage = pageIndex + 1;
    setCursorStack(nextStack);
    setPageIndex(nextPage);
    writeScopedTablePickerState(
      queryScope,
      stateKey,
      {
        pageIndex: nextPage,
        cursorStack: nextStack,
        listScrollTop: 0,
      },
      inUseFilter,
    );
  }, [
    cursorStack,
    inUseFilter,
    isListStale,
    nextCursor,
    pageIndex,
    queryScope,
    stateKey,
    tablesQuery.isFetching,
  ]);

  const handleResetPage = useCallback(() => {
    const wasPageZero = pageIndex === 0;
    setCursorStack([]);
    setPageIndex(0);
    setSelectedTableId(null);
    setCompactPane('list');
    setReturnToTableId(null);
    setConfirmDialogOpen(false);
    writeScopedTablePickerState(
      queryScope,
      stateKey,
      {
        pageIndex: 0,
        cursorStack: [],
        listScrollTop: 0,
        compactPane: 'list',
        selectedTableId: null,
      },
      inUseFilter,
    );
    if (wasPageZero) {
      void refetchTables();
    }
  }, [inUseFilter, pageIndex, queryScope, refetchTables, stateKey]);

  const handleScrollTopChange = useCallback(
    (scrollTop: number) => {
      writeScopedTablePickerState(
        queryScope,
        stateKey,
        { listScrollTop: scrollTop },
        inUseFilter,
      );
    },
    [inUseFilter, queryScope, stateKey],
  );

  const handleSelectCandidateKey = useCallback(
    (columnName: string | null) => {
      if (
        isInspectingReplacedHistory ||
        !selectedTableId ||
        !activeDetailRecord ||
        activeDetailRecord.data.table.id !== selectedTableId
      ) {
        return;
      }
      if (
        !getTableSelectability(
          activeDetailRecord.data.table,
          activeMappings,
          allowedInUseTableId,
        ).selectable
      ) {
        return;
      }
      setConfirmedCandidateKeys((prev) => {
        const next = { ...prev };
        if (!columnName) {
          delete next[selectedTableId];
        } else {
          const matchedColumn = activeDetailRecord.data.columns.find(
            (column) =>
              column.name === columnName && getSourceColumnPrimaryKeyEligibility(column).eligible,
          );
          if (!matchedColumn) {
            return prev;
          }
          next[selectedTableId] = {
            tableRevision: activeDetailRecord.data.table.revision,
            schemaId: activeDetailRecord.data.table.schemaId,
            columnName: matchedColumn.name,
            fieldId: matchedColumn.fieldId ?? null,
            nativeType: matchedColumn.nativeType,
            dorisType: matchedColumn.dorisType,
          };
        }
        writeScopedTablePickerState(
          queryScope,
          stateKey,
          { confirmedCandidateKeys: next },
          inUseFilter,
        );
        return next;
      });
    },
    [
      activeDetailRecord,
      activeMappings,
      allowedInUseTableId,
      inUseFilter,
      isInspectingReplacedHistory,
      queryScope,
      selectedTableId,
      stateKey,
    ],
  );

  const handleConfirmSelect = useCallback(() => {
    if (
      mode !== 'select' ||
      !onSelect ||
      isInspectingReplacedHistory ||
      isListStale ||
      detailQuery.isFetching ||
      !activeDetailRecord ||
      activeDetailRecord.data.table.id !== selectedTableId
    ) {
      return;
    }
    const selectability = getTableSelectability(
      activeDetailRecord.data.table,
      activeMappings,
      allowedInUseTableId,
    );
    if (!selectability.selectable) {
      return;
    }
    const validatedKey = resolveValidConfirmedCandidateKey(
      selectedTableId ? confirmedCandidateKeys[selectedTableId] : null,
      activeDetailRecord.data,
    );
    onSelect(
      {
        table: activeDetailRecord.data.table,
        columns: activeDetailRecord.data.columns,
        detail: activeDetailRecord.data,
        etag: activeDetailRecord.etag,
      },
      validatedKey ?? undefined,
    );
  }, [
    activeDetailRecord,
    activeMappings,
    allowedInUseTableId,
    confirmedCandidateKeys,
    detailQuery.isFetching,
    isInspectingReplacedHistory,
    isListStale,
    mode,
    onSelect,
    selectedTableId,
  ]);

  const handleInspectPreviousTable = useCallback(
    (previousTableId: string, currentTableId: string) => {
      if (!previousTableId) {
        return;
      }
      // 若旧表在本地还留有被替换前的缓存，切换前立即清掉该表旧详情与旧统计，杜绝第一帧闪现原 listed 态或发统计
      const previousDetailKey = buildDataTableDetailQueryKey(
        queryScope,
        previousTableId,
        domainId,
      );
      const cachedPrevious = queryClient.getQueryData<DataTableDetailRecord>(previousDetailKey);
      if (cachedPrevious && cachedPrevious.data.table.status !== 'replaced') {
        queryClient.removeQueries({ queryKey: previousDetailKey, exact: true });
      }
      removeDataTableProfileQueries(queryClient, queryScope, previousTableId);

      setReturnToTableId(currentTableId);
      setSelectedTableId(previousTableId);
      setCompactPane('detail');
      setConfirmDialogOpen(false);
      setSettingsDialogOpen(false);
    },
    [domainId, queryClient, queryScope],
  );

  const handleReturnToCurrentTable = useCallback(() => {
    if (!returnToTableId) {
      return;
    }
    const targetId = returnToTableId;
    setReturnToTableId(null);
    setSelectedTableId(targetId);
    setCompactPane('detail');
    setConfirmDialogOpen(false);
    setSettingsDialogOpen(false);
    writeScopedTablePickerState(
      queryScope,
      stateKey,
      { selectedTableId: targetId, compactPane: 'detail' },
      inUseFilter,
    );
  }, [inUseFilter, queryScope, returnToTableId, stateKey]);

  const handleReloadSelectedTable = useCallback(async (): Promise<DataTableDetailRecord | null> => {
    const targetId = selectedTableId;
    if (!targetId) {
      return null;
    }
    const fresh = await getDataTable(requestClient, targetId, {
      domain: domainId,
    });
    if (!mountedRef.current || selectedTableIdRef.current !== targetId) {
      return null;
    }
    queryClient.setQueryData(
      buildDataTableDetailQueryKey(queryScope, targetId, domainId),
      fresh,
    );
    return fresh;
  }, [domainId, queryClient, queryScope, requestClient, selectedTableId]);

  const handleIdentityConfirmed = useCallback(
    async (receipt: ChangeReceipt) => {
      setConfirmDialogOpen(false);
      try {
        const fresh = await getDataTable(requestClient, receipt.id, {
          domain: domainId,
        });
        if (mountedRef.current) {
          queryClient.setQueryData(
            buildDataTableDetailQueryKey(queryScope, receipt.id, domainId),
            fresh,
          );
        }
      } catch {
        // 回读失败时由下方缓存失效兜底刷新
      }
      await invalidateDataCatalogQueries(queryClient, queryScope, {
        tableId: receipt.id,
      });
      await invalidateDataStatusQueries(queryClient, queryScope, {
        tableId: receipt.id,
        includeSnapshots: true,
      });
      if (mountedRef.current) {
        show({
          title: '数据表身份已确认。',
          tone: 'ok',
        });
      }
    },
    [domainId, queryClient, queryScope, requestClient, show],
  );

  const handleSettingsSaved = useCallback(
    async (receipt: ChangeReceipt) => {
      setSettingsDialogOpen(false);
      try {
        const fresh = await getDataTable(requestClient, receipt.id, {
          domain: domainId,
        });
        if (mountedRef.current) {
          queryClient.setQueryData(
            buildDataTableDetailQueryKey(queryScope, receipt.id, domainId),
            fresh,
          );
        }
      } catch {
        // 回读失败时由下方缓存刷新兜底
      }
      await invalidateDataStatusQueries(queryClient, queryScope, {
        tableId: receipt.id,
        includeDetail: true,
        includeSnapshots: true,
      });
      if (mountedRef.current) {
        show({
          title: '表级设置已保存。',
          tone: 'ok',
        });
      }
    },
    [domainId, queryClient, queryScope, requestClient, show],
  );

  const handleRetryProfile = useCallback(() => {
    const isRevisionConflict =
      profileQuery.error instanceof ApiProblemError &&
      profileQuery.error.problem.status === 409;
    if (isRevisionConflict || profileSnapshotMismatch) {
      void refetchDetail().then((result) => {
        if (!mountedRef.current || isInspectingReplacedHistory) {
          return;
        }
        const freshTable = result.data?.data.table;
        if (
          freshTable &&
          freshTable.id === selectedTableIdRef.current &&
          freshTable.revision === activeDetailRecord?.data.table.revision &&
          canFetchTableProfile(freshTable)
        ) {
          void refetchProfile();
        }
      });
      return;
    }
    void refetchProfile();
  }, [
    activeDetailRecord?.data.table.revision,
    isInspectingReplacedHistory,
    profileQuery.error,
    profileSnapshotMismatch,
    refetchDetail,
    refetchProfile,
  ]);

  const handleRefreshAll = useCallback(() => {
    removeInactiveDataCatalogQueries(queryClient, queryScope);
    void refetchTables();
    void refetchConnections();
    if (connectionId) {
      void refetchNamespaces();
    }
    if (selectedTableId) {
      const targetTableId = selectedTableId;
      const prevRevision = activeDetailRecord?.data.table.revision;
      void refetchMappings();
      if (mode === 'browse') {
        void invalidateDataStatusQueries(queryClient, queryScope, {
          tableId: targetTableId,
          includeSnapshots: true,
          includeExactCount: isAdmin,
        });
      }
      // 先刷新表详情再按最新修订决定是否重读统计，避免以旧修订并发请求 /profile 触发 409
      void refetchDetail().then((result) => {
        if (!mountedRef.current || selectedTableIdRef.current !== targetTableId) {
          return;
        }
        const freshTable = result.data?.data.table;
        if (
          freshTable &&
          !isInspectingReplacedHistory &&
          canFetchTableProfile(freshTable) &&
          freshTable.revision === prevRevision
        ) {
          void refetchProfile();
        }
      });
    }
  }, [
    activeDetailRecord?.data.table.revision,
    connectionId,
    isAdmin,
    isInspectingReplacedHistory,
    mode,
    queryClient,
    queryScope,
    refetchConnections,
    refetchDetail,
    refetchMappings,
    refetchNamespaces,
    refetchProfile,
    refetchTables,
    selectedTableId,
  ]);

  const canConfirmActive = canConfirmTableIdentity(
    activeDetailRecord?.data.table,
    isAdmin,
  );
  const hasActiveFilters = Boolean(connectionId || namespace || searchInput.trim());
  const hasNoConnections = connectionsQuery.isSuccess && connectionOptions.length === 0;
  const isWaitingInitialEmptyCheck =
    !tablesQuery.isPending &&
    !isListStale &&
    !tablesQuery.error &&
    !hasActiveFilters &&
    pageIndex === 0 &&
    tables.length === 0 &&
    !selectedTableId &&
    connectionsQuery.isPending;
  const isWholeCatalogEmpty =
    !tablesQuery.isPending &&
    !connectionsQuery.isPending &&
    !isListStale &&
    !tablesQuery.error &&
    !hasActiveFilters &&
    pageIndex === 0 &&
    tables.length === 0 &&
    !selectedTableId;

  return {
    initialScrollTop: initialBoot.listScrollTop,
    selectedTableId,
    connectionId,
    namespace,
    searchInput,
    isComposing,
    pageIndex,
    compactPane,
    returnToTableId,
    confirmDialogOpen,
    setConfirmDialogOpen,
    settingsDialogOpen,
    setSettingsDialogOpen,
    connectionsQuery,
    connectionOptions,
    namespacesQuery,
    namespaceOptions,
    tablesQuery,
    tables,
    nextCursor,
    isListStale,
    detailQuery,
    detailLoading,
    activeDetailRecord,
    profileEligible,
    profileQuery,
    profileLoading,
    profileSnapshotMismatch,
    activeProfile,
    mappingsQuery,
    activeMappings,
    selectedSummary,
    selectedCandidateKey,
    canConfirmActive,
    hasNoConnections,
    isWaitingInitialEmptyCheck,
    isWholeCatalogEmpty,
    refetchDetail,
    refetchMappings,
    handleRetryProfile,
    getSavedScrollTop,
    handleSelectTable,
    handleReturnToList,
    handleSearchCompositionStart,
    handleSearchCompositionEnd,
    handleSearchInputChange,
    handleSearchSubmit,
    handleConnectionChange,
    handleNamespaceChange,
    handleClearFilters,
    handlePrevPage,
    handleNextPage,
    handleResetPage,
    handleScrollTopChange,
    handleSelectCandidateKey,
    handleConfirmSelect,
    handleInspectPreviousTable,
    handleReturnToCurrentTable,
    handleReloadSelectedTable,
    handleIdentityConfirmed,
    handleSettingsSaved,
    handleRefreshAll,
  };
}
