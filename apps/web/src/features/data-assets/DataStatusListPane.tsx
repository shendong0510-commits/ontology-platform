// 数据状态左侧分页列表面板：负责中文输入法检索、过渡期防误选、滚动与焦点恢复及游标翻页。
import {
  type KeyboardEvent,
  type ReactElement,
  useLayoutEffect,
  useRef,
} from 'react';
import { formatDateTime, type UiErrorInfo } from '../../shared/api/accessApi';
import type { DataTableStatus } from '../../shared/api/dataStatus';
import type { QueryKeyScope } from '../../shared/api/requests';
import { formatDataStatusState } from '../../shared/data-assets';
import { Button } from '../../shared/ui/Button';
import { cx } from '../../shared/ui/cx';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { GSearch, IconClose, IconRefresh } from '../../shared/ui/icons';
import { Input } from '../../shared/ui/Input';
import { StatusDot } from '../../shared/ui/StatusDot';
import styles from './DataConnectionsPage.module.css';
import {
  readScopedDataStatusViewState,
  writeScopedDataStatusViewState,
} from './statusViewStateStore';

export interface DataStatusListPaneProps {
  queryScope: QueryKeyScope;
  hidden: boolean;
  isCompact: boolean;
  isAdmin: boolean;
  searchInput: string;
  items: readonly DataTableStatus[];
  selectedTableId: string | null;
  pageIndex: number;
  nextCursor?: string;
  isPending: boolean;
  isFetching: boolean;
  isListStale: boolean;
  listError: UiErrorInfo | null;
  isCursorExpired: boolean;
  focusRestoreTick: number;
  onCompositionStart: () => void;
  onCompositionEnd: (value: string) => void;
  onSearchChange: (value: string) => void;
  onSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onClearSearch: () => void;
  onRefresh: () => void;
  onResetPage: () => void;
  onSelectRow: (tableId: string) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
}

/** 渲染数据状态页左侧检索栏、分页表清单与键盘导航，并管理窄屏返回时的滚动与焦点还原。 */
export function DataStatusListPane({
  queryScope,
  hidden,
  isCompact,
  isAdmin,
  searchInput,
  items,
  selectedTableId,
  pageIndex,
  nextCursor,
  isPending,
  isFetching,
  isListStale,
  listError,
  isCursorExpired,
  focusRestoreTick,
  onCompositionStart,
  onCompositionEnd,
  onSearchChange,
  onSearchKeyDown,
  onClearSearch,
  onRefresh,
  onResetPage,
  onSelectRow,
  onPrevPage,
  onNextPage,
}: DataStatusListPaneProps): ReactElement {
  const listViewportRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const restoredScrollRef = useRef(false);
  const prevPageIndexRef = useRef(pageIndex);
  const prevHiddenRef = useRef(false);
  const lastFocusRestoreTickRef = useRef(0);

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
      viewport.scrollTop = readScopedDataStatusViewState(queryScope).listScrollTop;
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
    hidden,
    isListStale,
    isPending,
    items.length,
    pageIndex,
    queryScope,
    selectedTableId,
  ]);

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
      onSelectRow(tableId);
      return;
    }
    if (event.key === 'ArrowDown') {
      const next = items[index + 1];
      if (next) {
        event.preventDefault();
        rowRefs.current.get(next.tableId)?.focus();
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      const prev = items[index - 1];
      if (prev) {
        event.preventDefault();
        rowRefs.current.get(prev.tableId)?.focus();
      }
    }
  }

  return (
    <section
      className={cx(styles.statusListPane, hidden && styles.statusPaneHidden)}
      hidden={hidden}
      aria-label="在用表数据状态列表"
    >
      <div className={styles.statusToolbar}>
        <div className={styles.statusSearchRow}>
          <div className={styles.statusSearchWrap}>
            <Input
              size="sm"
              leadingIcon={GSearch}
              placeholder="搜索表名、命名空间或目录"
              aria-label="按表名、命名空间或目录搜索数据状态"
              className={searchInput ? styles.statusSearchInputWithClear : undefined}
              value={searchInput}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={(event) => onCompositionEnd(event.currentTarget.value)}
              onChange={(event) => onSearchChange(event.target.value)}
              onKeyDown={onSearchKeyDown}
            />
            {searchInput && (
              <button
                type="button"
                className={styles.statusSearchClearBtn}
                aria-label="清空搜索词"
                onClick={onClearSearch}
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
            className={styles.statusRefreshBtn}
          >
            刷新
          </Button>
        </div>

        {(Boolean(searchInput.trim()) || isListStale || (isFetching && !isPending)) && (
          <div className={styles.statusToolbarMeta}>
            {(isListStale || (isFetching && !isPending)) && (
              <span className={styles.statusMetaNote} aria-live="polite">
                正在更新状态…
              </span>
            )}
            {searchInput.trim() && (
              <div className={styles.statusToolbarActions}>
                <Button kind="ghost" size="sm" onClick={onClearSearch}>
                  清除筛选
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      <div
        ref={listViewportRef}
        className={styles.statusListViewport}
        onScroll={(event) => {
          if (!hidden && !isPending && !isListStale) {
            writeScopedDataStatusViewState(queryScope, {
              listScrollTop: event.currentTarget.scrollTop,
            });
          }
        }}
      >
        {isPending ? (
          <div role="status" className={styles.loadingBox}>
            正在加载数据状态…
          </div>
        ) : listError ? (
          <div className={styles.statusPanePad}>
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
        ) : items.length === 0 ? (
          <div className={styles.statusPanePad}>
            <EmptyState
              message={pageIndex > 0 ? '当前页没有更多数据表。' : '没有匹配的结果。'}
              action={
                pageIndex > 0 ? (
                  <Button kind="primary" onClick={onResetPage}>
                    返回第一页
                  </Button>
                ) : (
                  <Button kind="secondary" onClick={onClearSearch}>
                    清除筛选
                  </Button>
                )
              }
            />
          </div>
        ) : (
          <ul
            className={cx(styles.statusList, isListStale && styles.statusListStale)}
            aria-label="数据状态列表"
            aria-busy={isListStale || undefined}
          >
            {items.map((item, index) => {
              const isSelected = !isListStale && selectedTableId === item.tableId;
              const stateDisplay = formatDataStatusState(item.state, item.stale);

              return (
                <li
                  key={item.tableId}
                  ref={(node) => {
                    if (node) {
                      rowRefs.current.set(item.tableId, node);
                    } else {
                      rowRefs.current.delete(item.tableId);
                    }
                  }}
                  tabIndex={isListStale ? -1 : 0}
                  aria-current={isSelected ? 'true' : undefined}
                  aria-disabled={isListStale ? 'true' : undefined}
                  data-table-id={item.tableId}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-status-state={item.state}
                  className={cx(styles.statusRow, isSelected && styles.statusRowSelected)}
                  onClick={() => onSelectRow(item.tableId)}
                  onKeyDown={(event) => handleRowKeyDown(event, index, item.tableId)}
                >
                  <div className={styles.statusRowTop}>
                    <span className={styles.statusRowName}>{item.name}</span>
                    <div className={styles.statusRowBadges}>
                      <StatusDot
                        tone={stateDisplay.tone}
                        label={stateDisplay.label}
                        className={styles.capabilityDot}
                      />
                      {item.snapshotId && item.empty === true && (
                        <span className={styles.statusMiniTag}>空表</span>
                      )}
                      {item.stale === true && (
                        <StatusDot
                          tone="warn"
                          label="数据陈旧"
                          className={styles.capabilityDot}
                        />
                      )}
                    </div>
                  </div>

                  <div className={styles.statusRowMeta}>
                    <span>
                      {item.namespace}
                      {isAdmin && item.catalog ? ` · ${item.catalog}` : ''}
                    </span>
                    <span className={styles.timeText}>
                      {item.coveredUntil
                        ? `覆盖至 ${formatDateTime(item.coveredUntil)}`
                        : '覆盖时间未知'}
                    </span>
                  </div>

                  <div className={styles.statusRowFoot}>
                    <span className={styles.timeText}>
                      {item.snapshotId ? `读取 ${formatDateTime(item.snapshotAt)}` : '暂无可读快照'}
                    </span>
                    {!(isSelected && !isCompact) && item.reason?.trim() && (
                      <span className={styles.statusRowReason}>{item.reason.trim()}</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {(pageIndex > 0 || Boolean(nextCursor)) && (
        <div className={styles.paginationBar} aria-label="数据状态分页">
          <span className={styles.paginationMeta}>
            第 {pageIndex + 1} 页 · 本页 {items.length} 张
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
              disabled={!nextCursor || isFetching || isListStale}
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
