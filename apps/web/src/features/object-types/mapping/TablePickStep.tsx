// 从表建对象向导第 1 步：单栏数据表选择与 Hook，复用目录与依赖查询键并按当前可见结果严格校验前进条件。
import { useQuery } from '@tanstack/react-query';
import {
  type KeyboardEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  buildDataTableDetailQueryKey,
  buildDataTableMappingsQueryKey,
  buildDataTablesListQueryKey,
  type DataMappings,
  type DataTable,
  type DataTableDetail,
  type DataTableDetailRecord,
  type DataTablePage,
  getDataTable,
  listDataMappings,
  listDataTables,
} from '../../../shared/api/dataTables';
import type { TableBinding } from '../../../shared/api/definitions';
import {
  isAbortOrStaleError,
  type ParsedProblem,
  type QueryKeyScope,
  type RequestClient,
} from '../../../shared/api/requests';
import {
  canFetchTableProfile,
  getTableSelectability,
  isCursorInvalidError,
  type TableProfileLoader,
  type TableSelectability,
  type TableSelectionPayload,
} from '../../../shared/data-assets';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GData,
  GSearch,
  IconClose,
  IconRefresh,
  Input,
} from '../../../shared/ui';
import { extractSaveProblem } from '../model/saveEngine';
import { EmptyTableCatalog } from './EmptyTableCatalog';
import styles from './TableMappingWizard.module.css';

const SEARCH_DEBOUNCE_MS = 220;
const TABLES_PAGE_SIZE = 50;

function isSameQueryScope(candidate: unknown, target: QueryKeyScope): boolean {
  if (!candidate || typeof candidate !== 'object') {
    return false;
  }
  const scope = candidate as Partial<QueryKeyScope>;
  return (
    scope.memberId === target.memberId &&
    scope.authzGeneration === target.authzGeneration &&
    scope.domainId === target.domainId &&
    scope.release === target.release &&
    scope.changeSetId === target.changeSetId
  );
}

/** 格式化估算行数；缺失时返回 null，避免显示为 0。 */
export function formatWizardRowEstimate(estimatedRows?: number | null): string | null {
  if (typeof estimatedRows !== 'number' || !Number.isFinite(estimatedRows)) {
    return null;
  }
  return `约 ${new Intl.NumberFormat('zh-CN').format(estimatedRows)} 行`;
}

export interface UseWizardTablePickerOptions {
  readonly open: boolean;
  readonly enabled: boolean;
  readonly requestClient: RequestClient;
  readonly queryScope: QueryKeyScope;
  readonly domainId: string;
  readonly allowedInUseTableId: string | null;
  readonly currentMainTableBinding: TableBinding | null;
  readonly currentMainTableDetail: DataTableDetail | null;
  readonly loadProfile: TableProfileLoader;
  readonly onPickTable: (payload: TableSelectionPayload) => void;
  readonly onKeepCurrentTable: () => void;
}

export interface WizardTablePickerController {
  readonly searchInput: string;
  readonly onSearchInputChange: (value: string) => void;
  readonly onSearchCompositionStart: () => void;
  readonly onSearchCompositionEnd: (value: string) => void;
  readonly onSearchSubmit: (value: string) => void;
  readonly onClearSearch: () => void;
  readonly tables: readonly DataTable[];
  readonly selectedTableId: string | null;
  readonly selectTable: (tableId: string) => void;
  readonly isPending: boolean;
  readonly isFetching: boolean;
  readonly isListStale: boolean;
  readonly isListBusy: boolean;
  readonly listError: ParsedProblem | null;
  readonly isCursorExpired: boolean;
  readonly pageIndex: number;
  readonly hasNextPage: boolean;
  readonly onPrevPage: () => void;
  readonly onNextPage: () => void;
  readonly onResetPage: () => void;
  readonly onRefresh: () => void;
  readonly selectedSelectability: TableSelectability | null;
  readonly detailError: ParsedProblem | null;
  readonly onRetryDetail: () => void;
  readonly advancing: boolean;
  readonly canAdvance: boolean;
  readonly canReturnToCurrentMainTable: boolean;
  readonly confirmSelectedTable: (overrideTableId?: string) => void;
}

/** 驱动第 1 步数据表检索、分页、占用检查与空闲表建议预热，确保筛选或加载期间不会误进不可见旧表。 */
export function useWizardTablePicker({
  open,
  enabled,
  requestClient,
  queryScope,
  domainId,
  allowedInUseTableId,
  currentMainTableBinding,
  currentMainTableDetail,
  loadProfile,
  onPickTable,
  onKeepCurrentTable,
}: UseWizardTablePickerOptions): WizardTablePickerController {
  const scopeSignature = `${queryScope.memberId}:${queryScope.authzGeneration}:${queryScope.domainId ?? ''}:${queryScope.release ?? ''}:${queryScope.changeSetId ?? ''}:${domainId}`;

  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [isComposing, setIsComposing] = useState(false);
  const [pageIndex, setPageIndex] = useState(0);
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [selectedTableId, setSelectedTableId] = useState<string | null>(
    () => currentMainTableBinding?.tableId ?? null,
  );
  const [pendingAdvanceTableId, setPendingAdvanceTableId] = useState<string | null>(null);

  const prevScopeRef = useRef(scopeSignature);
  const prevOpenRef = useRef(open);
  const prevEnabledRef = useRef(enabled);

  useEffect(() => {
    const scopeChanged = prevScopeRef.current !== scopeSignature;
    const justOpened = open && !prevOpenRef.current;
    const justEnabled = enabled && !prevEnabledRef.current;
    prevScopeRef.current = scopeSignature;
    prevOpenRef.current = open;
    prevEnabledRef.current = enabled;

    if (scopeChanged || (justOpened && !currentMainTableBinding)) {
      setSearchInput('');
      setDebouncedQuery('');
      setIsComposing(false);
      setPageIndex(0);
      setCursorStack([]);
      setSelectedTableId(currentMainTableBinding?.tableId ?? null);
      setPendingAdvanceTableId(null);
      return;
    }

    if (justEnabled) {
      setPendingAdvanceTableId(null);
      if (currentMainTableBinding?.tableId) {
        setSelectedTableId(currentMainTableBinding.tableId);
      }
    }
  }, [currentMainTableBinding, enabled, open, scopeSignature]);

  useEffect(() => {
    if (!enabled || isComposing) {
      return;
    }
    const trimmed = searchInput.trim();
    if (trimmed === debouncedQuery) {
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedQuery(trimmed);
      setPageIndex(0);
      setCursorStack([]);
      setPendingAdvanceTableId(null);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [debouncedQuery, enabled, isComposing, searchInput]);

  const currentCursor = pageIndex > 0 ? (cursorStack[pageIndex - 1] ?? null) : null;

  const tablesQuery = useQuery<DataTablePage>({
    queryKey: buildDataTablesListQueryKey(queryScope, {
      domain: domainId || null,
      connection: null,
      namespace: null,
      q: debouncedQuery || null,
      inUse: null,
      cursor: currentCursor,
      pageSize: TABLES_PAGE_SIZE,
    }),
    queryFn: ({ signal }) =>
      listDataTables(
        requestClient,
        {
          domain: domainId || null,
          q: debouncedQuery || undefined,
          cursor: currentCursor ?? undefined,
          pageSize: TABLES_PAGE_SIZE,
        },
        signal,
      ),
    enabled: Boolean(enabled && domainId),
    placeholderData: (previousData, previousQuery) =>
      previousQuery && isSameQueryScope(previousQuery.queryKey[1], queryScope)
        ? previousData
        : undefined,
    staleTime: 10_000,
  });

  const tables = useMemo<readonly DataTable[]>(() => {
    const raw = tablesQuery.data?.items ?? [];
    return [...raw].sort((a, b) => {
      const aSelectable = getTableSelectability(a, null, allowedInUseTableId).selectable ? 0 : 1;
      const bSelectable = getTableSelectability(b, null, allowedInUseTableId).selectable ? 0 : 1;
      return aSelectable - bSelectable;
    });
  }, [allowedInUseTableId, tablesQuery.data?.items]);

  const nextCursor = tablesQuery.data?.next;
  const isSearchPending = isComposing || searchInput.trim() !== debouncedQuery;
  const isListStale = isSearchPending || tablesQuery.isPlaceholderData;
  const isListBusy = isListStale || tablesQuery.isPending || tablesQuery.isFetching;

  const selectedSummary = useMemo(
    () => (selectedTableId ? (tables.find((item) => item.id === selectedTableId) ?? null) : null),
    [selectedTableId, tables],
  );

  // 仅当列表已完成当前查询且所选表位于当前可见结果中，才视为有效可选目标
  const isSelectedVisible = Boolean(selectedTableId && !isListBusy && selectedSummary);

  const isKeepingCurrentTable = Boolean(
    isSelectedVisible &&
      selectedTableId &&
      currentMainTableBinding?.tableId === selectedTableId &&
      currentMainTableDetail?.table.id === selectedTableId,
  );

  const detailQuery = useQuery<DataTableDetailRecord>({
    queryKey: buildDataTableDetailQueryKey(
      queryScope,
      selectedTableId ?? '',
      domainId || null,
    ),
    queryFn: ({ signal }) =>
      getDataTable(requestClient, selectedTableId ?? '', {
        domain: domainId || null,
        signal,
      }),
    enabled: Boolean(enabled && isSelectedVisible && selectedTableId && !isKeepingCurrentTable),
    staleTime: 10_000,
  });

  const mappingsQuery = useQuery<DataMappings>({
    queryKey: buildDataTableMappingsQueryKey(
      queryScope,
      selectedTableId ?? '',
      domainId || null,
    ),
    queryFn: ({ signal }) =>
      listDataMappings(
        requestClient,
        {
          domain: domainId || null,
          table: selectedTableId ?? '',
        },
        signal,
      ),
    enabled: Boolean(enabled && isSelectedVisible && selectedTableId && !isKeepingCurrentTable),
    staleTime: 10_000,
  });

  const hasDetailError =
    Boolean(detailQuery.error) && !isAbortOrStaleError(detailQuery.error);
  const activeDetailRecord =
    isSelectedVisible &&
    !hasDetailError &&
    detailQuery.data &&
    detailQuery.data.data.table.id === selectedTableId
      ? detailQuery.data
      : null;

  const hasMappingsError =
    Boolean(mappingsQuery.error) && !isAbortOrStaleError(mappingsQuery.error);
  const activeMappings =
    isSelectedVisible &&
    !isKeepingCurrentTable &&
    !hasMappingsError &&
    mappingsQuery.isSuccess &&
    mappingsQuery.data
      ? mappingsQuery.data
      : null;

  const effectiveSelectedTable: DataTable | null = !isSelectedVisible
    ? null
    : isKeepingCurrentTable
      ? (currentMainTableDetail?.table ?? selectedSummary)
      : (activeDetailRecord?.data.table ?? selectedSummary);

  const selectedSelectability = useMemo<TableSelectability | null>(() => {
    if (!effectiveSelectedTable) {
      return null;
    }
    return getTableSelectability(effectiveSelectedTable, activeMappings, allowedInUseTableId);
  }, [activeMappings, allowedInUseTableId, effectiveSelectedTable]);

  // 选中当前结果内的可用空闲表且详情已核对完毕时，预热共享 /modeling/proposals 并透传同一张表的真实 detail
  useEffect(() => {
    if (
      !enabled ||
      !isSelectedVisible ||
      !selectedTableId ||
      !activeDetailRecord ||
      !domainId ||
      isKeepingCurrentTable ||
      detailQuery.isFetching
    ) {
      return;
    }
    const detail = activeDetailRecord.data;
    const table = detail.table;
    if (table.id !== selectedTableId) {
      return;
    }
    const selectability = getTableSelectability(table, activeMappings, allowedInUseTableId);
    if (!selectability.selectable || table.inUse || !canFetchTableProfile(table)) {
      return;
    }
    const controller = new AbortController();
    void loadProfile({
      table,
      detail,
      domainId,
      signal: controller.signal,
    }).catch(() => {
      // 预热失败不阻断选表，进入属性确认步骤后按需重试呈现具体错误
    });
    return () => {
      controller.abort();
    };
  }, [
    activeDetailRecord,
    activeMappings,
    allowedInUseTableId,
    detailQuery.isFetching,
    domainId,
    enabled,
    isKeepingCurrentTable,
    isSelectedVisible,
    loadProfile,
    selectedTableId,
  ]);

  // 列表变更、加载或所选表离开可见结果时，立即取消排队中的延迟前进，禁止误进旧表
  useEffect(() => {
    if (!pendingAdvanceTableId) {
      return;
    }
    if (!enabled || isListBusy || !isSelectedVisible || selectedTableId !== pendingAdvanceTableId) {
      setPendingAdvanceTableId(null);
      return;
    }
    if (hasDetailError) {
      setPendingAdvanceTableId(null);
      return;
    }
    if (
      !activeDetailRecord ||
      activeDetailRecord.data.table.id !== pendingAdvanceTableId ||
      detailQuery.isFetching ||
      mappingsQuery.isPending
    ) {
      return;
    }
    const selectability = getTableSelectability(
      activeDetailRecord.data.table,
      activeMappings,
      allowedInUseTableId,
    );
    setPendingAdvanceTableId(null);
    if (!selectability.selectable) {
      return;
    }
    onPickTable({
      table: activeDetailRecord.data.table,
      columns: activeDetailRecord.data.columns,
      detail: activeDetailRecord.data,
      etag: activeDetailRecord.etag,
    });
  }, [
    activeDetailRecord,
    activeMappings,
    allowedInUseTableId,
    detailQuery.isFetching,
    enabled,
    hasDetailError,
    isListBusy,
    isSelectedVisible,
    mappingsQuery.isPending,
    onPickTable,
    pendingAdvanceTableId,
    selectedTableId,
  ]);

  const selectTable = useCallback(
    (tableId: string) => {
      if (isListBusy) {
        return;
      }
      setSelectedTableId(tableId);
      setPendingAdvanceTableId(null);
    },
    [isListBusy],
  );

  const confirmSelectedTable = useCallback(
    (overrideTableId?: string) => {
      if (isListBusy) {
        setPendingAdvanceTableId(null);
        return;
      }
      const targetId = overrideTableId ?? selectedTableId;
      if (!targetId) {
        return;
      }
      const targetSummary = tables.find((item) => item.id === targetId) ?? null;
      if (!targetSummary) {
        setPendingAdvanceTableId(null);
        return;
      }
      if (overrideTableId && overrideTableId !== selectedTableId) {
        setSelectedTableId(overrideTableId);
      }

      if (!getTableSelectability(targetSummary, null, allowedInUseTableId).selectable) {
        setPendingAdvanceTableId(null);
        return;
      }

      if (
        currentMainTableBinding?.tableId === targetId &&
        currentMainTableDetail?.table.id === targetId
      ) {
        setPendingAdvanceTableId(null);
        onKeepCurrentTable();
        return;
      }

      if (
        targetId === selectedTableId &&
        activeDetailRecord &&
        activeDetailRecord.data.table.id === targetId &&
        !detailQuery.isFetching &&
        !mappingsQuery.isPending
      ) {
        const selectability = getTableSelectability(
          activeDetailRecord.data.table,
          activeMappings,
          allowedInUseTableId,
        );
        if (!selectability.selectable) {
          setPendingAdvanceTableId(null);
          return;
        }
        setPendingAdvanceTableId(null);
        onPickTable({
          table: activeDetailRecord.data.table,
          columns: activeDetailRecord.data.columns,
          detail: activeDetailRecord.data,
          etag: activeDetailRecord.etag,
        });
        return;
      }

      setPendingAdvanceTableId(targetId);
    },
    [
      activeDetailRecord,
      activeMappings,
      allowedInUseTableId,
      currentMainTableBinding?.tableId,
      currentMainTableDetail?.table.id,
      detailQuery.isFetching,
      isListBusy,
      mappingsQuery.isPending,
      onKeepCurrentTable,
      onPickTable,
      selectedTableId,
      tables,
    ],
  );

  const handleSearchInputChange = useCallback((value: string) => {
    setSearchInput(value);
    setPendingAdvanceTableId(null);
  }, []);

  const handleSearchCompositionStart = useCallback(() => {
    setIsComposing(true);
    setPendingAdvanceTableId(null);
  }, []);

  const handleSearchCompositionEnd = useCallback((value: string) => {
    setIsComposing(false);
    setSearchInput(value);
    setPendingAdvanceTableId(null);
  }, []);

  const handleSearchSubmit = useCallback(
    (rawValue: string) => {
      const trimmed = rawValue.trim();
      setIsComposing(false);
      setSearchInput(rawValue);
      setPendingAdvanceTableId(null);
      if (trimmed !== debouncedQuery) {
        setDebouncedQuery(trimmed);
        setPageIndex(0);
        setCursorStack([]);
        return;
      }
      if (pageIndex > 0) {
        setPageIndex(0);
        setCursorStack([]);
        return;
      }
      void tablesQuery.refetch();
    },
    [debouncedQuery, pageIndex, tablesQuery],
  );

  const handleClearSearch = useCallback(() => {
    setIsComposing(false);
    setSearchInput('');
    setDebouncedQuery('');
    setPageIndex(0);
    setCursorStack([]);
    setPendingAdvanceTableId(null);
  }, []);

  const handlePrevPage = useCallback(() => {
    if (isListBusy || pageIndex <= 0) {
      return;
    }
    setPageIndex((prev) => Math.max(0, prev - 1));
    setPendingAdvanceTableId(null);
  }, [isListBusy, pageIndex]);

  const handleNextPage = useCallback(() => {
    if (isListBusy || !nextCursor) {
      return;
    }
    setCursorStack((prev) => [...prev.slice(0, pageIndex), nextCursor]);
    setPageIndex((prev) => prev + 1);
    setPendingAdvanceTableId(null);
  }, [isListBusy, nextCursor, pageIndex]);

  const handleResetPage = useCallback(() => {
    const wasPageZero = pageIndex === 0;
    setCursorStack([]);
    setPageIndex(0);
    setPendingAdvanceTableId(null);
    if (wasPageZero) {
      void tablesQuery.refetch();
    }
  }, [pageIndex, tablesQuery]);

  const listError = useMemo(
    () =>
      tablesQuery.isError && !isAbortOrStaleError(tablesQuery.error)
        ? extractSaveProblem(tablesQuery.error, '读取数据表列表失败')
        : null,
    [tablesQuery.error, tablesQuery.isError],
  );

  const detailError = useMemo(
    () =>
      isSelectedVisible && !isKeepingCurrentTable && hasDetailError
        ? extractSaveProblem(detailQuery.error, '读取数据表结构失败')
        : null,
    [detailQuery.error, hasDetailError, isKeepingCurrentTable, isSelectedVisible],
  );

  const isCursorExpired = isCursorInvalidError(tablesQuery.error, pageIndex);
  const advancing = Boolean(pendingAdvanceTableId);
  const canAdvance = Boolean(
    isSelectedVisible &&
      !detailError &&
      (!selectedSelectability || selectedSelectability.selectable),
  );
  const canReturnToCurrentMainTable = Boolean(
    currentMainTableBinding &&
      isSelectedVisible &&
      selectedTableId === currentMainTableBinding.tableId &&
      (!selectedSelectability || selectedSelectability.selectable),
  );

  return {
    searchInput,
    onSearchInputChange: handleSearchInputChange,
    onSearchCompositionStart: handleSearchCompositionStart,
    onSearchCompositionEnd: handleSearchCompositionEnd,
    onSearchSubmit: handleSearchSubmit,
    onClearSearch: handleClearSearch,
    tables,
    selectedTableId: isSelectedVisible ? selectedTableId : null,
    selectTable,
    isPending: tablesQuery.isPending,
    isFetching: tablesQuery.isFetching,
    isListStale,
    isListBusy,
    listError,
    isCursorExpired,
    pageIndex,
    hasNextPage: Boolean(nextCursor),
    onPrevPage: handlePrevPage,
    onNextPage: handleNextPage,
    onResetPage: handleResetPage,
    onRefresh: () => {
      void tablesQuery.refetch();
    },
    selectedSelectability: isSelectedVisible ? selectedSelectability : null,
    detailError,
    onRetryDetail: () => {
      void detailQuery.refetch();
    },
    advancing,
    canAdvance,
    canReturnToCurrentMainTable,
    confirmSelectedTable,
  };
}

export interface TablePickStepProps {
  readonly domainId: string;
  readonly isAdmin: boolean;
  readonly onDefine?: () => void;
  readonly onReturn: () => void;
  readonly picker: WizardTablePickerController;
  readonly allowedInUseTableId: string | null;
  readonly currentMainTableBinding: TableBinding | null;
}

function getTableChip(
  table: DataTable,
  allowedInUseTableId: string | null,
): { readonly label: string; readonly tone: 'ok' | 'warn' | 'bad' | 'muted' } {
  if (allowedInUseTableId && table.id === allowedInUseTableId) {
    return { label: '当前主表', tone: 'muted' };
  }
  if (table.status === 'missing') {
    return { label: '已消失', tone: 'bad' };
  }
  if (table.status === 'replaced') {
    return { label: '已被替换', tone: 'warn' };
  }
  if (table.identity === 'pending') {
    return { label: '身份待确认', tone: 'warn' };
  }
  if (table.inUse) {
    return { label: '已使用', tone: 'muted' };
  }
  return { label: '未使用', tone: 'ok' };
}

/** 渲染第 1 步单栏数据表清单：支持搜索、分页、同名来源区分与不可用状态明示。 */
export function TablePickStep({
  domainId, isAdmin, onDefine, onReturn,
  picker,
  allowedInUseTableId,
  currentMainTableBinding,
}: TablePickStepProps): ReactElement {
  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    picker.onSearchSubmit(event.currentTarget.value);
  };

  const selectedUnavailableReason =
    picker.selectedSelectability && !picker.selectedSelectability.selectable
      ? picker.selectedSelectability.reason
      : null;

  return (
    <div className={styles.stepContent} data-testid="mapping-step-table">
      <div className={styles.searchBar}>
        <div className={styles.searchField}>
          <Input
            leadingIcon={GSearch}
            value={picker.searchInput}
            placeholder="搜索表名"
            aria-label="搜索数据表名"
            autoFocus
            className={picker.searchInput ? styles.searchInputClearable : undefined}
            onCompositionStart={picker.onSearchCompositionStart}
            onCompositionEnd={(event) => picker.onSearchCompositionEnd(event.currentTarget.value)}
            onChange={(event) => picker.onSearchInputChange(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {picker.searchInput && (
            <button
              type="button"
              className={styles.searchClearBtn}
              aria-label="清空搜索"
              onClick={picker.onClearSearch}
            >
              <IconClose size={14} />
            </button>
          )}
        </div>
      </div>

      {selectedUnavailableReason && (
        <div className={styles.inlineWarn} role="alert">
          {selectedUnavailableReason}
        </div>
      )}

      {picker.detailError && (
        <ErrorNotice
          message={picker.detailError.title}
          requestId={picker.detailError.requestId ?? undefined}
          action={
            <Button
              kind="secondary"
              size="sm"
              icon={IconRefresh}
              onClick={picker.onRetryDetail}
            >
              重试
            </Button>
          }
        />
      )}

      {picker.isPending ? (
        <div className={styles.stepStatusBox} role="status">
          正在加载数据表…
        </div>
      ) : picker.listError ? (
        <ErrorNotice
          message={picker.listError.title}
          requestId={picker.listError.requestId ?? undefined}
          action={
            picker.isCursorExpired ? (
              <Button kind="primary" size="sm" onClick={picker.onResetPage}>
                返回第一页
              </Button>
            ) : (
              <Button kind="secondary" size="sm" icon={IconRefresh} onClick={picker.onRefresh}>
                重试
              </Button>
            )
          }
        />
      ) : !picker.tables.length && !picker.searchInput.trim() && picker.pageIndex === 0 ? (
        <EmptyTableCatalog
          domainId={domainId}
          isAdmin={isAdmin}
          onDefine={onDefine}
          onReturn={onReturn}
          onRefresh={picker.onRefresh}
        />
      ) : picker.tables.length === 0 ? (
        <EmptyState
          icon={GData}
          message={
            picker.searchInput.trim()
              ? '没有匹配的数据表。'
              : '当前页没有更多数据表。'
          }
          action={
            picker.searchInput.trim() ? (
              <Button kind="secondary" size="sm" onClick={picker.onClearSearch}>
                清除搜索
              </Button>
            ) : picker.pageIndex > 0 ? (
              <Button kind="secondary" size="sm" onClick={picker.onResetPage}>
                返回第一页
              </Button>
            ) : undefined
          }
        />
      ) : (
        <ul
          className={cx(styles.pickList, picker.isListBusy && styles.pickListStale)}
          aria-label="数据表列表"
          aria-busy={picker.isListBusy || undefined}
        >
          {picker.tables.map((table) => {
            const isSelected = picker.selectedTableId === table.id;
            const selectability = getTableSelectability(table, null, allowedInUseTableId);
            const chip = getTableChip(table, allowedInUseTableId);
            const rowEstimate = formatWizardRowEstimate(table.estimatedRows);
            const isCurrentConfigured = currentMainTableBinding?.tableId === table.id;

            return (
              <li key={table.id}>
                <button
                  type="button"
                  aria-pressed={isSelected}
                  data-table-id={table.id}
                  data-selectable={String(selectability.selectable)}
                  className={cx(
                    styles.pickItem,
                    isSelected && styles.pickItemOn,
                    !selectability.selectable && styles.pickItemUnavailable,
                  )}
                  onClick={() => picker.selectTable(table.id)}
                  onDoubleClick={() => {
                    if (selectability.selectable) {
                      picker.confirmSelectedTable(table.id);
                    }
                  }}
                >
                  <GData size={16} className={styles.pickIcon} />
                  <span className={styles.pickMain}>
                    <code className={styles.pickCode}>
                      {table.namespace}.{table.name}
                    </code>
                    <span className={styles.pickMeta}>
                      {table.connectionName}
                      {rowEstimate ? ` · ${rowEstimate}` : ''}
                      {isCurrentConfigured && !allowedInUseTableId ? ' · 已选主表' : ''}
                      {table.warning ? ` · ${table.warning}` : ''}
                    </span>
                  </span>
                  <span
                    className={cx(
                      styles.chip,
                      chip.tone === 'ok' && styles.chipOk,
                      chip.tone === 'warn' && styles.chipWarn,
                      chip.tone === 'bad' && styles.chipBad,
                    )}
                  >
                    {chip.label}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {(picker.pageIndex > 0 || picker.hasNextPage) && (
        <div className={styles.pickPager} aria-label="数据表分页">
          <span className={styles.pickPagerInfo}>第 {picker.pageIndex + 1} 页</span>
          <div className={styles.pickPagerActions}>
            <Button
              kind="secondary"
              size="sm"
              disabled={picker.pageIndex === 0 || picker.isListBusy}
              onClick={picker.onPrevPage}
            >
              上一页
            </Button>
            <Button
              kind="secondary"
              size="sm"
              disabled={!picker.hasNextPage || picker.isListBusy}
              onClick={picker.onNextPage}
            >
              下一页
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
