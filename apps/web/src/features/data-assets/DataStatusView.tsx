// 数据资产“数据状态”视图（?tab=status）：按当前发布分页检索在用表的读取版、业务覆盖与滞后，宽窄屏自适应且按需跟踪在途任务。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
} from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { shouldIgnoreReadError, toUiError } from '../../shared/api/accessApi';
import {
  buildDataStatusQueryKey,
  type DataStatusPage,
  type DataTableStatus,
  listDataStatus,
} from '../../shared/api/dataStatus';
import {
  ApiProblemError,
  type QueryKeyScope,
  type RequestClient,
} from '../../shared/api/requests';
import {
  isCursorInvalidError,
  useDataTableJobTracker,
} from '../../shared/data-assets';
import { Button } from '../../shared/ui/Button';
import { cx } from '../../shared/ui/cx';
import { EmptyState } from '../../shared/ui/EmptyState';
import { GData } from '../../shared/ui/icons';
import styles from './DataConnectionsPage.module.css';
import { DataStatusDetailPane } from './DataStatusDetailPane';
import { DataStatusListPane } from './DataStatusListPane';
import {
  buildDataStatusViewScopeKey,
  readScopedDataStatusViewState,
  type StatusViewCompactPane,
  writeScopedDataStatusViewState,
} from './statusViewStateStore';

const STATUS_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 220;
const COMPACT_LAYOUT_BREAKPOINT = 880;

export interface DataStatusViewProps {
  onOpenTable: (tableId: string) => void;
  onNavigateTables: () => void;
}

interface DataStatusContentProps {
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
  isAdmin: boolean;
  onOpenTable: (tableId: string) => void;
  onNavigateTables: () => void;
}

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

function useCompactStatusLayout(rootRef: RefObject<HTMLDivElement | null>): boolean {
  const [isCompact, setIsCompact] = useState(false);

  useEffect(() => {
    const element = rootRef.current;
    if (!element) {
      return;
    }
    const updateWidth = (width: number): void => {
      setIsCompact(width > 0 && width < COMPACT_LAYOUT_BREAKPOINT);
    };
    updateWidth(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        updateWidth(entry.contentRect.width);
      }
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [rootRef]);

  return isCompact;
}

function DataStatusContent({
  requestClient,
  queryScope,
  domainId,
  isAdmin,
  onOpenTable,
  onNavigateTables,
}: DataStatusContentProps): ReactElement {
  const queryClient = useQueryClient();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const isCompact = useCompactStatusLayout(rootRef);

  const [initialBoot] = useState(() => readScopedDataStatusViewState(queryScope));

  const [searchInput, setSearchInput] = useState(initialBoot.searchQuery);
  const [debouncedQuery, setDebouncedQuery] = useState(initialBoot.searchQuery.trim());
  const [isComposing, setIsComposing] = useState(false);
  const [pageIndex, setPageIndex] = useState(initialBoot.pageIndex);
  const [cursorStack, setCursorStack] = useState<string[]>(initialBoot.cursorStack);
  const [selectedTableId, setSelectedTableId] = useState<string | null>(
    initialBoot.selectedTableId,
  );
  const [compactPane, setCompactPane] = useState<StatusViewCompactPane>(
    initialBoot.selectedTableId ? initialBoot.compactPane : 'list',
  );
  const [focusRestoreTick, setFocusRestoreTick] = useState(0);

  const commitSearch = useCallback(
    (nextTrimmed: string) => {
      setDebouncedQuery(nextTrimmed);
      setPageIndex(0);
      setCursorStack([]);
      setSelectedTableId(null);
      setCompactPane('list');
      writeScopedDataStatusViewState(queryScope, {
        searchQuery: nextTrimmed,
        pageIndex: 0,
        cursorStack: [],
        listScrollTop: 0,
        selectedTableId: null,
        compactPane: 'list',
      });
    },
    [queryScope],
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
      commitSearch(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [commitSearch, debouncedQuery, isComposing, searchInput]);

  const currentCursor = pageIndex > 0 ? cursorStack[pageIndex - 1] : undefined;

  const statusListQuery = useQuery<DataStatusPage>({
    queryKey: buildDataStatusQueryKey(queryScope, {
      domain: domainId,
      q: debouncedQuery || null,
      cursor: currentCursor ?? null,
      pageSize: STATUS_PAGE_SIZE,
    }),
    refetchOnMount: 'always',
    placeholderData: (previousData, previousQuery) =>
      previousQuery && isSameQueryScope(previousQuery.queryKey[1], queryScope)
        ? previousData
        : undefined,
    queryFn: ({ signal }) =>
      listDataStatus(
        requestClient,
        {
          domain: domainId,
          q: debouncedQuery || undefined,
          cursor: currentCursor,
          pageSize: STATUS_PAGE_SIZE,
        },
        signal,
      ),
  });

  const items = statusListQuery.data?.items ?? [];
  const nextCursor = statusListQuery.data?.next;
  const isSearchPending = searchInput.trim() !== debouncedQuery;
  const isListStale = isSearchPending || statusListQuery.isPlaceholderData;

  const selectedInPage = useMemo<DataTableStatus | null>(
    () => (selectedTableId ? (items.find((item) => item.tableId === selectedTableId) ?? null) : null),
    [items, selectedTableId],
  );

  // 若先前记忆的选中表不在当前页，按单表查询补读其状态（不丢选中项，不串表）
  const fallbackSelectedQuery = useQuery<DataStatusPage>({
    queryKey: buildDataStatusQueryKey(queryScope, {
      domain: domainId,
      tableIds: selectedTableId ? [selectedTableId] : [],
    }),
    enabled: Boolean(selectedTableId && !selectedInPage && !statusListQuery.isPending && !isListStale),
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      listDataStatus(
        requestClient,
        {
          domain: domainId,
          tableIds: selectedTableId ? [selectedTableId] : [],
        },
        signal,
      ),
  });

  const fallbackError =
    !selectedInPage &&
    fallbackSelectedQuery.error &&
    !shouldIgnoreReadError(fallbackSelectedQuery.error)
      ? toUiError(fallbackSelectedQuery.error, '无法读取选中表的数据状态，请稍后重试。')
      : null;

  const fallbackReleaseMismatch = Boolean(
    fallbackSelectedQuery.isSuccess &&
      typeof queryScope.release === 'number' &&
      typeof fallbackSelectedQuery.data?.release === 'number' &&
      fallbackSelectedQuery.data.release !== queryScope.release,
  );

  const activeStatus: DataTableStatus | null =
    selectedInPage ??
    (selectedTableId &&
    fallbackSelectedQuery.isSuccess &&
    !fallbackError &&
    !fallbackReleaseMismatch
      ? (fallbackSelectedQuery.data.items.find((item) => item.tableId === selectedTableId) ?? null)
      : null);

  const fallbackPending = Boolean(
    selectedTableId &&
      !selectedInPage &&
      (statusListQuery.isPending ||
        isListStale ||
        fallbackSelectedQuery.isPending ||
        fallbackSelectedQuery.isFetching),
  );

  const fallbackConfirmedNotInRelease = Boolean(
    selectedTableId &&
      !selectedInPage &&
      fallbackSelectedQuery.isSuccess &&
      !fallbackSelectedQuery.isError &&
      !fallbackSelectedQuery.error &&
      !fallbackSelectedQuery.isFetching,
  );

  const jobTracker = useDataTableJobTracker({
    requestClient,
    queryClient,
    queryScope,
    defaultDomainId: domainId,
    activeTableId: selectedTableId,
    scopeExtraKey: 'status-tab',
  });

  const handleSelectRow = useCallback(
    (tableId: string) => {
      if (isListStale) {
        return;
      }
      setSelectedTableId(tableId);
      setCompactPane('detail');
      writeScopedDataStatusViewState(queryScope, {
        selectedTableId: tableId,
        compactPane: 'detail',
      });
    },
    [isListStale, queryScope],
  );

  const handleBackToList = useCallback(() => {
    setCompactPane('list');
    writeScopedDataStatusViewState(queryScope, { compactPane: 'list' });
    setFocusRestoreTick((tick) => tick + 1);
  }, [queryScope]);

  const handleClearSearch = useCallback(() => {
    setIsComposing(false);
    setSearchInput('');
    commitSearch('');
  }, [commitSearch]);

  const handleResetPage = useCallback(() => {
    const wasPageZero = pageIndex === 0;
    setPageIndex(0);
    setCursorStack([]);
    setSelectedTableId(null);
    setCompactPane('list');
    writeScopedDataStatusViewState(queryScope, {
      pageIndex: 0,
      cursorStack: [],
      listScrollTop: 0,
      selectedTableId: null,
      compactPane: 'list',
    });
    if (wasPageZero) {
      void statusListQuery.refetch();
    }
  }, [pageIndex, queryScope, statusListQuery]);

  const handleRefresh = useCallback(() => {
    void statusListQuery.refetch();
    if (selectedTableId && !selectedInPage) {
      void fallbackSelectedQuery.refetch();
    }
  }, [fallbackSelectedQuery, selectedInPage, selectedTableId, statusListQuery]);

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter') {
      return;
    }
    if (isComposing || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    const trimmed = event.currentTarget.value.trim();
    if (trimmed !== debouncedQuery) {
      commitSearch(trimmed);
      return;
    }
    if (pageIndex > 0) {
      handleResetPage();
      return;
    }
    void statusListQuery.refetch();
  }

  const isCursorExpired = isCursorInvalidError(statusListQuery.error, pageIndex);
  const isInvalidCursorProblem =
    pageIndex > 0 &&
    statusListQuery.error instanceof ApiProblemError &&
    statusListQuery.error.problem.code === 'invalid_cursor';
  const baseListError =
    statusListQuery.error && !shouldIgnoreReadError(statusListQuery.error)
      ? toUiError(
          statusListQuery.error,
          '无法读取当前发布的数据状态，请稍后重试。',
        )
      : null;
  const listError =
    baseListError && isInvalidCursorProblem
      ? { ...baseListError, message: '当前列表已过期，请返回第一页刷新。' }
      : baseListError;

  const isWholeEmpty =
    statusListQuery.isSuccess &&
    !statusListQuery.isPending &&
    !isListStale &&
    !listError &&
    !searchInput.trim() &&
    pageIndex === 0 &&
    items.length === 0 &&
    !selectedTableId;

  if (isWholeEmpty) {
    return (
      <div ref={rootRef} className={styles.statusEmptyWrap} data-testid="data-status-view">
        <EmptyState
          icon={GData}
          message="当前发布暂无在用数据表。"
          action={
            <Button kind="secondary" onClick={onNavigateTables}>
              查看数据表
            </Button>
          }
        />
      </div>
    );
  }

  const showCompactDetail = isCompact && compactPane === 'detail' && Boolean(selectedTableId);

  return (
    <div
      ref={rootRef}
      className={styles.statusRoot}
      data-testid="data-status-view"
      data-compact-layout={isCompact ? 'true' : 'false'}
    >
      <div className={cx(styles.statusSplitLayout, isCompact && styles.statusSplitCompact)}>
        <DataStatusListPane
          queryScope={queryScope}
          hidden={showCompactDetail}
          isCompact={isCompact}
          isAdmin={isAdmin}
          searchInput={searchInput}
          items={items}
          selectedTableId={selectedTableId}
          pageIndex={pageIndex}
          nextCursor={nextCursor}
          isPending={statusListQuery.isPending}
          isFetching={statusListQuery.isFetching}
          isListStale={isListStale}
          listError={listError}
          isCursorExpired={isCursorExpired}
          focusRestoreTick={focusRestoreTick}
          onCompositionStart={() => setIsComposing(true)}
          onCompositionEnd={(value) => {
            setIsComposing(false);
            setSearchInput(value);
          }}
          onSearchChange={setSearchInput}
          onSearchKeyDown={handleSearchKeyDown}
          onClearSearch={handleClearSearch}
          onRefresh={handleRefresh}
          onResetPage={handleResetPage}
          onSelectRow={handleSelectRow}
          onPrevPage={() => {
            const prevPage = Math.max(0, pageIndex - 1);
            setPageIndex(prevPage);
            writeScopedDataStatusViewState(queryScope, {
              pageIndex: prevPage,
              listScrollTop: 0,
            });
          }}
          onNextPage={() => {
            if (!nextCursor) {
              return;
            }
            const nextStack = [...cursorStack.slice(0, pageIndex), nextCursor];
            const nextPage = pageIndex + 1;
            setCursorStack(nextStack);
            setPageIndex(nextPage);
            writeScopedDataStatusViewState(queryScope, {
              pageIndex: nextPage,
              cursorStack: nextStack,
              listScrollTop: 0,
            });
          }}
        />

        <DataStatusDetailPane
          hidden={isCompact && !showCompactDetail}
          isCompact={isCompact}
          isAdmin={isAdmin}
          selectedTableId={selectedTableId}
          activeStatus={activeStatus}
          fallbackPending={fallbackPending}
          fallbackError={fallbackError}
          fallbackConfirmedNotInRelease={fallbackConfirmedNotInRelease}
          requestClient={requestClient}
          queryScope={queryScope}
          domainId={domainId}
          recheckJobState={
            activeStatus ? (jobTracker.recheckStatesById[activeStatus.tableId] ?? null) : null
          }
          recheckError={
            activeStatus ? (jobTracker.recheckErrorsById[activeStatus.tableId] ?? null) : null
          }
          exactCountJobState={
            activeStatus ? (jobTracker.exactCountStatesById[activeStatus.tableId] ?? null) : null
          }
          exactCountError={
            activeStatus ? (jobTracker.exactCountErrorsById[activeStatus.tableId] ?? null) : null
          }
          onBackToList={handleBackToList}
          onRetryFallback={() => {
            if (statusListQuery.isError) {
              void statusListQuery.refetch();
            }
            void fallbackSelectedQuery.refetch();
          }}
          onOpenTable={onOpenTable}
          onRecheck={(status) => {
            void jobTracker.startRecheck({
              tableId: status.tableId,
              revision: status.revision,
              domain: domainId,
              onReloadOnConflict: handleRefresh,
            });
          }}
          onClearRecheckState={jobTracker.clearRecheckState}
          onStartExactCount={(args) => {
            void jobTracker.startExactCount({
              ...args,
              onReloadOnConflict: handleRefresh,
            });
          }}
          onTrackExactCountJob={jobTracker.trackExactCountJob}
          onClearExactCountState={jobTracker.clearExactCountState}
        />
      </div>
    </div>
  );
}

/** 渲染数据资产页“数据状态”视图，通过作用域键彻底隔离不同成员、授权代次、分组与发布版本。 */
export function DataStatusView({
  onOpenTable,
  onNavigateTables,
}: DataStatusViewProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const { setHeaderSlots, setInspector, queryScope, activeDomain } = useWorkspace();

  useEffect(() => {
    setHeaderSlots({});
    setInspector(null);
    return () => {
      setHeaderSlots({});
      setInspector(null);
    };
  }, [setHeaderSlots, setInspector]);

  const scopeKey = useMemo(() => buildDataStatusViewScopeKey(queryScope), [queryScope]);

  return (
    <div className={styles.tablesBody}>
      <DataStatusContent
        key={scopeKey}
        requestClient={requestClient}
        queryScope={queryScope}
        domainId={activeDomain?.id ?? null}
        isAdmin={session.member.isAdmin}
        onOpenTable={onOpenTable}
        onNavigateTables={onNavigateTables}
      />
    </div>
  );
}
