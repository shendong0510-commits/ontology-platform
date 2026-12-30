// 数据表左侧筛选与分页清单面板：支持中文输入法搜索、来源/命名空间筛选、过渡态防误选与游标失效恢复。
import {
  Fragment,
  type KeyboardEvent,
  type ReactElement,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { shouldIgnoreReadError, toUiError } from '../api/accessApi';
import type { DataConnection } from '../api/dataConnections';
import type { DataTable } from '../api/dataTables';
import { ApiProblemError } from '../api/requests';
import { Button } from '../ui/Button';
import { cx } from '../ui/cx';
import { EmptyState } from '../ui/EmptyState';
import { ErrorNotice } from '../ui/ErrorNotice';
import { GData, GSearch, IconClose, IconPlus, IconRefresh } from '../ui/icons';
import { Input } from '../ui/Input';
import { Select, type SelectOption } from '../ui/Select';
import { StatusDot } from '../ui/StatusDot';
import {
  canConfirmTableIdentity,
  formatRowEstimate,
  formatTableIdentity,
  formatTableStatus,
  getTableSelectability,
  isCursorInvalidError,
} from './tableModel';
import styles from './TablePicker.module.css';

const ALL_CONNECTIONS_VALUE = '__all_connections__';
const ALL_NAMESPACES_VALUE = '__all_namespaces__';

export interface TableListPaneProps {
  mode: 'browse' | 'select';
  isAdmin: boolean;
  hidden?: boolean;
  focusRestoreTick?: number;
  getSavedScrollTop?: () => number;
  connections: readonly DataConnection[];
  connectionsLoading: boolean;
  namespaces: readonly string[];
  namespacesLoading: boolean;
  namespacesError: unknown;
  selectedConnectionId: string | null;
  selectedNamespace: string | null;
  searchInput: string;
  isComposing: boolean;
  tables: readonly DataTable[];
  selectedTableId: string | null;
  hasNoConnections?: boolean;
  isPending: boolean;
  isFetching: boolean;
  isListStale: boolean;
  error: unknown;
  pageIndex: number;
  hasNextPage: boolean;
  initialScrollTop: number;
  onSearchInputChange: (value: string) => void;
  onSearchCompositionStart: () => void;
  onSearchCompositionEnd: (value: string) => void;
  onSearchSubmit: (value: string) => void;
  onConnectionChange: (connectionId: string | null) => void;
  onNamespaceChange: (namespace: string | null) => void;
  onClearFilters: () => void;
  onRefresh: () => void;
  onSelectTable: (tableId: string) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onResetPage: () => void;
  onScrollTopChange: (scrollTop: number) => void;
  onRegisterConnection?: () => void;
  onNavigateConnections?: () => void;
}

/** 渲染表清单工具栏、单页列表与翻页控制；防抖或翻页过渡期间锁定旧行以防误选。 */
export function TableListPane({
  mode,
  isAdmin,
  hidden = false,
  focusRestoreTick = 0,
  getSavedScrollTop,
  connections,
  connectionsLoading,
  namespaces,
  namespacesLoading,
  namespacesError,
  selectedConnectionId,
  selectedNamespace,
  searchInput,
  isComposing,
  tables,
  selectedTableId,
  hasNoConnections = false,
  isPending,
  isFetching,
  isListStale,
  error,
  pageIndex,
  hasNextPage,
  initialScrollTop,
  onSearchInputChange,
  onSearchCompositionStart,
  onSearchCompositionEnd,
  onSearchSubmit,
  onConnectionChange,
  onNamespaceChange,
  onClearFilters,
  onRefresh,
  onSelectTable,
  onPrevPage,
  onNextPage,
  onResetPage,
  onScrollTopChange,
  onRegisterConnection,
  onNavigateConnections,
}: TableListPaneProps): ReactElement {
  const listViewportRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const restoredScrollRef = useRef(false);
  const prevPageIndexRef = useRef(pageIndex);
  const prevHiddenRef = useRef(hidden);
  const lastFocusRestoreTickRef = useRef(focusRestoreTick);

  useLayoutEffect(() => {
    if (hidden || isPending || isListStale) {
      prevHiddenRef.current = hidden;
      return;
    }
    const viewport = listViewportRef.current;
    if (!viewport) {
      prevHiddenRef.current = hidden;
      return;
    }

    const becameVisible = prevHiddenRef.current && !hidden;
    prevHiddenRef.current = hidden;
    const needsFocusRestore =
      becameVisible || lastFocusRestoreTickRef.current !== focusRestoreTick;

    if (!restoredScrollRef.current || needsFocusRestore) {
      restoredScrollRef.current = true;
      lastFocusRestoreTickRef.current = focusRestoreTick;
      viewport.scrollTop = getSavedScrollTop ? getSavedScrollTop() : initialScrollTop;
      if (needsFocusRestore && selectedTableId) {
        rowRefs.current.get(selectedTableId)?.focus({ preventScroll: true });
      }
      prevPageIndexRef.current = pageIndex;
      return;
    }

    if (prevPageIndexRef.current !== pageIndex) {
      prevPageIndexRef.current = pageIndex;
      viewport.scrollTop = 0;
    }
  }, [
    focusRestoreTick,
    getSavedScrollTop,
    hidden,
    initialScrollTop,
    isListStale,
    isPending,
    pageIndex,
    selectedTableId,
    tables.length,
  ]);

  const connectionSelectOptions = useMemo<SelectOption<string>[]>(() => {
    const items: SelectOption<string>[] = [
      { value: ALL_CONNECTIONS_VALUE, label: '全部来源' },
    ];
    for (const connection of connections) {
      items.push({
        value: connection.id,
        label: connection.name,
        description: isAdmin ? connection.catalog : undefined,
      });
    }
    if (
      selectedConnectionId &&
      !connections.some((connection) => connection.id === selectedConnectionId)
    ) {
      items.push({
        value: selectedConnectionId,
        label: connectionsLoading ? '正在加载来源…' : selectedConnectionId,
      });
    }
    return items;
  }, [connections, connectionsLoading, isAdmin, selectedConnectionId]);

  const namespaceSelectOptions = useMemo<SelectOption<string>[]>(() => {
    const items: SelectOption<string>[] = [
      { value: ALL_NAMESPACES_VALUE, label: '全部命名空间' },
    ];
    for (const ns of namespaces) {
      items.push({ value: ns, label: ns });
    }
    if (selectedNamespace && !namespaces.includes(selectedNamespace)) {
      items.push({ value: selectedNamespace, label: selectedNamespace });
    }
    return items;
  }, [namespaces, selectedNamespace]);

  const hasActiveFilters = Boolean(
    selectedConnectionId || selectedNamespace || searchInput.trim(),
  );

  const isCursorExpired = isCursorInvalidError(error, pageIndex);

  const listError =
    error && !shouldIgnoreReadError(error)
      ? (() => {
          const parsed = toUiError(
            error,
            isCursorExpired
              ? '当前分页游标已过期或失效，请返回第一页重新加载。'
              : '无法读取数据表清单，请稍后重试。',
          );
          if (
            isCursorExpired &&
            error instanceof ApiProblemError &&
            error.problem.status === 410 &&
            parsed.message === '请求处理失败，请稍后重试。'
          ) {
            return {
              ...parsed,
              message: '当前分页游标已过期或失效，请返回第一页重新加载。',
            };
          }
          return parsed;
        })()
      : null;

  const namespaceErrorText =
    selectedConnectionId && namespacesError && !shouldIgnoreReadError(namespacesError)
      ? toUiError(namespacesError, '命名空间读取失败').message
      : null;

  const isTrulyEmpty =
    !isPending &&
    !isListStale &&
    !listError &&
    !hasActiveFilters &&
    pageIndex === 0 &&
    tables.length === 0;

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter') {
      return;
    }
    if (isComposing || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    onSearchSubmit(event.currentTarget.value);
  }

  function handleRowKeyDown(
    event: KeyboardEvent<HTMLLIElement>,
    index: number,
    tableId: string,
  ): void {
    if (isListStale || event.nativeEvent.isComposing || event.target !== event.currentTarget) {
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectTable(tableId);
      return;
    }
    if (event.key === 'ArrowDown') {
      const next = tables[index + 1];
      if (next) {
        event.preventDefault();
        rowRefs.current.get(next.id)?.focus();
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      const prev = tables[index - 1];
      if (prev) {
        event.preventDefault();
        rowRefs.current.get(prev.id)?.focus();
      }
    }
  }

  return (
    <section
      className={cx(styles.listPane, hidden && styles.paneHidden)}
      hidden={hidden}
      aria-label="数据表清单"
    >
      <div className={styles.filterToolbar}>
        <div className={styles.searchRow}>
          <div className={styles.searchControl}>
            <Input
              size="sm"
              leadingIcon={GSearch}
              placeholder="搜索表名"
              aria-label="按表名搜索数据表"
              className={searchInput ? styles.searchInputWithClear : undefined}
              value={searchInput}
              onCompositionStart={onSearchCompositionStart}
              onCompositionEnd={(event) => onSearchCompositionEnd(event.currentTarget.value)}
              onChange={(event) => onSearchInputChange(event.target.value)}
              onKeyDown={handleSearchKeyDown}
            />
            {searchInput && (
              <button
                type="button"
                className={styles.searchClearBtn}
                aria-label="清空搜索词"
                onClick={() => onSearchSubmit('')}
              >
                <IconClose size={14} />
              </button>
            )}
          </div>
          <Button
            kind="ghost"
            size="sm"
            icon={IconRefresh}
            loading={isFetching && !isPending}
            onClick={onRefresh}
            className={styles.toolbarRefreshBtn}
          >
            刷新
          </Button>
        </div>

        <div className={styles.filterSelects}>
          <Select
            size="sm"
            aria-label="按来源连接筛选"
            options={connectionSelectOptions}
            value={selectedConnectionId ?? ALL_CONNECTIONS_VALUE}
            onValueChange={(nextValue) => {
              onConnectionChange(
                !nextValue || nextValue === ALL_CONNECTIONS_VALUE ? null : nextValue,
              );
            }}
            className={styles.filterSelect}
          />

          {selectedConnectionId && (
            <Select
              size="sm"
              aria-label="按命名空间筛选"
              options={namespaceSelectOptions}
              value={selectedNamespace ?? ALL_NAMESPACES_VALUE}
              disabled={namespacesLoading}
              placeholder={namespacesLoading ? '加载命名空间…' : '全部命名空间'}
              onValueChange={(nextValue) => {
                onNamespaceChange(
                  !nextValue || nextValue === ALL_NAMESPACES_VALUE ? null : nextValue,
                );
              }}
              className={styles.filterSelect}
            />
          )}
        </div>

        {(hasActiveFilters || isListStale || (isFetching && !isPending)) && (
          <div className={styles.toolbarMetaRow}>
            {(isListStale || (isFetching && !isPending)) && (
              <span className={styles.fetchingStatus} aria-live="polite">
                正在更新列表…
              </span>
            )}
            {hasActiveFilters && (
              <div className={styles.toolbarActions}>
                <Button kind="ghost" size="sm" onClick={onClearFilters}>
                  清除筛选
                </Button>
              </div>
            )}
          </div>
        )}

        {namespaceErrorText && (
          <p role="alert" className={styles.inlineWarnText}>
            命名空间筛选暂不可用：{namespaceErrorText}
          </p>
        )}
      </div>

      <div
        ref={listViewportRef}
        className={styles.listViewport}
        onScroll={(event) => {
          if (!hidden && !isPending && !isListStale) {
            onScrollTopChange(event.currentTarget.scrollTop);
          }
        }}
      >
        {isPending ? (
          <div role="status" className={styles.paneStatusBox}>
            正在加载数据表…
          </div>
        ) : listError ? (
          <div className={styles.paneErrorWrap}>
            <ErrorNotice
              message={listError.message}
              requestId={listError.requestId ?? undefined}
              action={
                isCursorExpired ? (
                  <Button kind="primary" size="sm" onClick={onResetPage}>
                    返回第一页
                  </Button>
                ) : (
                  <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRefresh}>
                    重试
                  </Button>
                )
              }
            />
          </div>
        ) : isTrulyEmpty ? (
          <div className={styles.paneEmptyWrap}>
            <EmptyState
              icon={GData}
              message={
                hasNoConnections
                  ? isAdmin
                    ? '尚未登记数据连接。'
                    : '当前尚未登记可用的数据连接。'
                  : isAdmin && onNavigateConnections
                    ? '暂无数据表，可在连接页同步元数据。'
                    : '当前暂无可用的数据表。'
              }
              action={
                hasNoConnections ? (
                  isAdmin && onRegisterConnection ? (
                    <Button kind="primary" icon={IconPlus} onClick={onRegisterConnection}>
                      登记连接
                    </Button>
                  ) : isAdmin && onNavigateConnections ? (
                    <Button kind="primary" onClick={onNavigateConnections}>
                      前往连接页
                    </Button>
                  ) : undefined
                ) : isAdmin && onNavigateConnections ? (
                  <Button kind="primary" onClick={onNavigateConnections}>
                    前往连接页
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : tables.length === 0 ? (
          isListStale ? (
            <div role="status" className={styles.paneStatusBox}>
              正在更新数据表列表…
            </div>
          ) : (
            <div className={styles.paneEmptyWrap}>
              <EmptyState
                message={pageIndex > 0 ? '当前页没有更多数据表。' : '没有匹配的结果。'}
                action={
                  pageIndex > 0 ? (
                    <Button kind="primary" onClick={onResetPage}>
                      返回第一页
                    </Button>
                  ) : (
                    <Button kind="secondary" onClick={onClearFilters}>
                      清除筛选
                    </Button>
                  )
                }
              />
            </div>
          )
        ) : (
          <ul
            className={cx(styles.tableList, isListStale && styles.tableListStale)}
            aria-label="数据表列表"
            aria-busy={isListStale || undefined}
          >
            {tables.map((table, index) => {
              const previous = tables[index - 1];
              const startsNamespace = !previous || previous.connectionId !== table.connectionId ||
                previous.namespace !== table.namespace;
              const isSelected = !isListStale && selectedTableId === table.id;
              const statusDisplay = formatTableStatus(table.status);
              const identityDisplay = formatTableIdentity(table.identity);
              const selectability = mode === 'select' ? getTableSelectability(table) : null;
              const canConfirm = canConfirmTableIdentity(table, isAdmin);

              return (
                <Fragment key={table.id}>
                  {startsNamespace && (
                    <li role="presentation" className={styles.sourcePath}>
                      <GData size={15} />
                      <span>{table.connectionName} / {table.namespace}</span>
                    </li>
                  )}
                  <li
                    ref={(node) => {
                      if (node) {
                        rowRefs.current.set(table.id, node);
                      } else {
                        rowRefs.current.delete(table.id);
                      }
                    }}
                    tabIndex={isListStale ? -1 : 0}
                    aria-current={isSelected ? 'true' : undefined}
                    aria-disabled={isListStale ? 'true' : undefined}
                    aria-label={table.connectionName + ' / ' + table.namespace + ' / ' + table.name}
                    data-table-id={table.id}
                    data-selected={isSelected ? 'true' : 'false'}
                    data-stale={isListStale ? 'true' : undefined}
                    data-selectable={selectability ? String(selectability.selectable) : undefined}
                    className={cx(
                      styles.tableRow,
                      isSelected && styles.tableRowSelected,
                      selectability && !selectability.selectable && styles.tableRowUnavailable,
                    )}
                    onClick={() => {
                      if (!isListStale) {
                        onSelectTable(table.id);
                      }
                    }}
                    onKeyDown={(event) => handleRowKeyDown(event, index, table.id)}
                  >
                    <div className={styles.tableRowTop}>
                      <span className={styles.tableName}>{table.name}</span>
                      <div className={styles.tableRowBadges}>
                        {table.status !== 'listed' && (
                          <StatusDot
                            tone={statusDisplay.tone}
                            label={statusDisplay.label}
                            className={styles.compactDot}
                          />
                        )}
                        {table.identity === 'pending' && (
                          <StatusDot
                            tone={identityDisplay.tone}
                            label="待确认"
                            className={styles.compactDot}
                          />
                        )}
                        {table.inUse && <span className={styles.inUseTag}>使用中</span>}
                        {table.estimatedRows != null && (
                          <span className={styles.tableRowsText}>{formatRowEstimate(table.estimatedRows)}</span>
                        )}
                      </div>
                    </div>

                    {(table.warning || table.identity === 'pending') && (
                      <div className={styles.tableRowFoot}>
                        {table.warning && (
                          <span className={styles.tableWarningInline}>{table.warning}</span>
                        )}
                        {table.status === 'listed' && table.identity === 'pending' && (
                          <span className={styles.tableRepairInline}>
                            {canConfirm ? '可确认身份' : '需管理员确认'}
                          </span>
                        )}
                      </div>
                    )}
                  </li>
                </Fragment>
              );
            })}
          </ul>
        )}
      </div>

      {(pageIndex > 0 || hasNextPage) && (
        <div className={styles.paginationBar} aria-label="表清单分页">
          <span className={styles.paginationMeta}>
            第 {pageIndex + 1} 页 · 本页 {tables.length} 张
          </span>
          <div className={styles.paginationActions}>
            <Button
              kind="secondary"
              size="sm"
              disabled={pageIndex === 0 || isFetching || isListStale}
              onClick={onPrevPage}
            >
              上一页
            </Button>
            <Button
              kind="secondary"
              size="sm"
              disabled={!hasNextPage || isFetching || isListStale}
              onClick={onNextPage}
            >
              下一页
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
