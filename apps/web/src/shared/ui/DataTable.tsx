// 数据表部件：基于 @tanstack/react-table 9.3.1 与 @tanstack/react-virtual 3.15.1，支持排序、筛选、拖列宽、虚拟滚动与键盘逐行移动。
import {
  type LegacyColumnDef,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useLegacyTable,
} from '@tanstack/react-table/legacy';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { cx } from './cx';
import { EmptyState } from './EmptyState';
import { GSearch } from './icons';
import { Input } from './Input';
import styles from './DataTable.module.css';

export type DataTableCellValue = string | number | null | undefined;

export interface DataTableColumn<TData extends object> {
  id: string;
  header: string;
  accessor: (row: TData) => DataTableCellValue;
  renderCell?: (row: TData, value: DataTableCellValue) => ReactNode;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  align?: 'left' | 'right';
  numeric?: boolean;
  sortable?: boolean;
  filterable?: boolean;
  resizable?: boolean;
}

export interface DataTableProps<TData extends object> {
  data: readonly TData[];
  columns: readonly DataTableColumn<TData>[];
  getRowId?: (row: TData, index: number) => string;
  /** 可视滚动区域高度（像素），用于驱动虚拟滚动计算，默认 360。 */
  height?: number;
  /** 单行高度（像素），默认 36。 */
  rowHeight?: number;
  /** 视口上下预渲染行数，默认 5。 */
  overscan?: number;
  searchable?: boolean;
  searchPlaceholder?: string;
  showColumnFilters?: boolean;
  emptyMessage?: string;
  onActiveRowChange?: (row: TData, index: number) => void;
  onRowActivate?: (row: TData, index: number) => void;
  'aria-label'?: string;
  className?: string;
}

/** 规范化单列单元格原始值，保证传给自定义渲染器的值符合受支持标量类型。 */
function normalizeCellValue(raw: unknown): DataTableCellValue {
  if (raw === null || raw === undefined || typeof raw === 'string' || typeof raw === 'number') {
    return raw;
  }
  return String(raw);
}

/** 根据按键计算数据表下一个激活行下标；非导航键返回 null。 */
export function resolveNextTableRowIndex(
  currentIndex: number,
  rowCount: number,
  key: string,
  pageStep: number,
): number | null {
  if (rowCount <= 0) {
    return null;
  }
  const safeCurrent = Math.max(0, Math.min(rowCount - 1, currentIndex));
  if (key === 'ArrowDown') {
    return Math.min(rowCount - 1, safeCurrent + 1);
  }
  if (key === 'ArrowUp') {
    return Math.max(0, safeCurrent - 1);
  }
  if (key === 'Home') {
    return 0;
  }
  if (key === 'End') {
    return rowCount - 1;
  }
  if (key === 'PageDown') {
    return Math.min(rowCount - 1, safeCurrent + Math.max(1, pageStep));
  }
  if (key === 'PageUp') {
    return Math.max(0, safeCurrent - Math.max(1, pageStep));
  }
  return null;
}

/** 渲染支持列排序、列筛选、列宽拖拽、虚拟滚动与键盘逐行浏览的通用数据表。 */
export function DataTable<TData extends object>({
  data,
  columns,
  getRowId,
  height = 360,
  rowHeight = 36,
  overscan = 5,
  searchable = true,
  searchPlaceholder = '搜索表格内容',
  showColumnFilters = true,
  emptyMessage = '没有匹配的数据记录。',
  onActiveRowChange,
  onRowActivate,
  'aria-label': ariaLabel = '数据表',
  className,
}: DataTableProps<TData>): ReactElement {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusIndexRef = useRef<number | null>(null);
  const [activeRowIndex, setActiveRowIndex] = useState(0);
  const [focusTick, setFocusTick] = useState(0);

  const mutableData = useMemo(() => Array.from(data), [data]);

  const columnMetaMap = useMemo(() => {
    const map = new Map<string, DataTableColumn<TData>>();
    for (const column of columns) {
      map.set(column.id, column);
    }
    return map;
  }, [columns]);

  const columnDefs = useMemo<Array<LegacyColumnDef<TData, unknown>>>(
    () =>
      columns.map((col) => ({
        id: col.id,
        accessorFn: (row) => col.accessor(row),
        header: col.header,
        size: col.width ?? 160,
        minSize: col.minWidth ?? 80,
        maxSize: col.maxWidth ?? 560,
        enableSorting: col.sortable ?? true,
        enableColumnFilter: col.filterable ?? true,
        enableResizing: col.resizable ?? true,
        filterFn: 'includesString',
        cell: (ctx) => {
          const value = normalizeCellValue(ctx.getValue());
          return col.renderCell ? col.renderCell(ctx.row.original, value) : (value ?? '');
        },
      })),
    [columns],
  );

  const table = useLegacyTable({
    data: mutableData,
    columns: columnDefs,
    getRowId: getRowId ? (row, index) => getRowId(row, index) : undefined,
    enableColumnResizing: true,
    columnResizeMode: 'onChange',
    globalFilterFn: 'includesString',
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  });

  const rows = table.getRowModel().rows;
  const totalCount = data.length;
  const clampedActiveIndex = rows.length === 0 ? -1 : Math.min(activeRowIndex, rows.length - 1);
  const headerPadding = showColumnFilters ? 68 : 36;

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => rowHeight,
    overscan,
    scrollPaddingStart: headerPadding,
  });

  const virtualRows = rowVirtualizer.getVirtualItems();
  const virtualRangeKey =
    virtualRows.length > 0
      ? `${virtualRows[0]?.index ?? 0}:${virtualRows[virtualRows.length - 1]?.index ?? 0}`
      : 'empty';
  const totalWidth = table.getTotalSize();
  const rawGlobalFilter: unknown = table.getState().globalFilter;
  const globalFilterText = typeof rawGlobalFilter === 'string' ? rawGlobalFilter : '';

  // 键盘跳转到视口外目标行并随虚拟列表渲染出现后，将 DOM 焦点同步到新行元素
  useEffect(() => {
    const targetIndex = pendingFocusIndexRef.current;
    if (targetIndex === null) {
      return;
    }

    const frameId = window.requestAnimationFrame(() => {
      const targetRow = scrollContainerRef.current?.querySelector<HTMLElement>(
        `[data-row-index="${targetIndex}"]`,
      );
      if (targetRow) {
        targetRow.focus({ preventScroll: true });
        pendingFocusIndexRef.current = null;
      }
    });

    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [activeRowIndex, focusTick, virtualRangeKey]);

  function activateRowFocus(nextIndex: number): void {
    const targetRow = rows[nextIndex];
    if (!targetRow) {
      return;
    }
    setActiveRowIndex(nextIndex);
    rowVirtualizer.scrollToIndex(nextIndex, { align: 'auto' });
    onActiveRowChange?.(targetRow.original, nextIndex);

    const immediateRow = scrollContainerRef.current?.querySelector<HTMLElement>(
      `[data-row-index="${nextIndex}"]`,
    );
    if (immediateRow) {
      pendingFocusIndexRef.current = null;
      immediateRow.focus({ preventScroll: true });
      return;
    }

    pendingFocusIndexRef.current = nextIndex;
    setFocusTick((tick) => tick + 1);
  }

  function handleRowKeyDown(event: KeyboardEvent<HTMLDivElement>, currentIndex: number): void {
    if (event.key === 'Enter' || event.key === ' ') {
      const currentRow = rows[currentIndex];
      if (currentRow) {
        event.preventDefault();
        onRowActivate?.(currentRow.original, currentIndex);
      }
      return;
    }

    const pageStep = Math.max(1, Math.floor((height - headerPadding) / rowHeight));
    const nextIndex = resolveNextTableRowIndex(currentIndex, rows.length, event.key, pageStep);
    if (nextIndex !== null) {
      event.preventDefault();
      activateRowFocus(nextIndex);
    }
  }

  function handleColumnResizeKeyDown(
    event: KeyboardEvent<HTMLDivElement>,
    columnId: string,
    currentSize: number,
    minSize: number,
    maxSize: number,
  ): void {
    const step = event.shiftKey ? 32 : 16;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      const next = Math.min(maxSize, Math.round(currentSize + step));
      table.setColumnSizing((prev) => ({ ...prev, [columnId]: next }));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = Math.max(minSize, Math.round(currentSize - step));
      table.setColumnSizing((prev) => ({ ...prev, [columnId]: next }));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const meta = columnMetaMap.get(columnId);
      const resetWidth = meta?.width ?? 160;
      table.setColumnSizing((prev) => ({ ...prev, [columnId]: resetWidth }));
    }
  }

  return (
    <div className={cx(styles.root, className)} data-datatable="true">
      {searchable && (
        <div className={styles.toolbar}>
          <div className={styles.searchWrap}>
            <Input
              size="sm"
              leadingIcon={GSearch}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              value={globalFilterText}
              onChange={(event) => table.setGlobalFilter(event.target.value)}
            />
          </div>
          <span className={styles.meta} data-datatable-count="true">
            {rows.length === totalCount
              ? `共 ${totalCount} 条`
              : `匹配 ${rows.length} / ${totalCount} 条`}
          </span>
        </div>
      )}

      <div
        ref={scrollContainerRef}
        role="grid"
        aria-label={ariaLabel}
        aria-rowcount={rows.length + 1}
        aria-colcount={columns.length}
        className={styles.viewport}
        style={{ height: `${height}px` }}
      >
        <div className={styles.gridInner} style={{ width: `${totalWidth}px` }}>
          <div role="rowgroup" className={styles.headerGroup}>
            {table.getHeaderGroups().map((headerGroup) => (
              <div key={headerGroup.id} role="row" aria-rowindex={1} className={styles.headerRow}>
                {headerGroup.headers.map((header) => {
                  const meta = columnMetaMap.get(header.column.id);
                  const size = header.getSize();
                  const minSize = meta?.minWidth ?? 80;
                  const maxSize = meta?.maxWidth ?? 560;
                  const sorted = header.column.getIsSorted();
                  const alignRight = meta?.align === 'right' || meta?.numeric === true;
                  const filterVal = header.column.getFilterValue();
                  const filterText = typeof filterVal === 'string' ? filterVal : '';

                  return (
                    <div
                      key={header.id}
                      role="columnheader"
                      data-column-id={header.column.id}
                      aria-sort={
                        sorted === 'asc'
                          ? 'ascending'
                          : sorted === 'desc'
                            ? 'descending'
                            : 'none'
                      }
                      className={styles.headerCell}
                      style={{ width: `${size}px` }}
                    >
                      <div className={cx(styles.headerTop, alignRight && styles.headerTopRight)}>
                        {header.column.getCanSort() ? (
                          <button
                            type="button"
                            className={styles.sortButton}
                            onClick={header.column.getToggleSortingHandler()}
                          >
                            <span className={styles.headerTitle}>
                              <table.FlexRender header={header} />
                            </span>
                            <span
                              aria-hidden="true"
                              className={cx(
                                styles.sortGlyph,
                                sorted !== false && styles.sortGlyphActive,
                              )}
                            >
                              {sorted === 'asc' ? '↑' : sorted === 'desc' ? '↓' : '↕'}
                            </span>
                          </button>
                        ) : (
                          <span className={styles.headerTitle}>
                            <table.FlexRender header={header} />
                          </span>
                        )}
                      </div>

                      {showColumnFilters && header.column.getCanFilter() && (
                        <input
                          type="text"
                          className={styles.columnFilter}
                          placeholder="筛选"
                          aria-label={`按${meta?.header ?? header.column.id}筛选`}
                          value={filterText}
                          onChange={(event) => {
                            const next = event.target.value;
                            header.column.setFilterValue(next ? next : undefined);
                          }}
                        />
                      )}

                      {header.column.getCanResize() && (
                        <div
                          role="separator"
                          aria-orientation="vertical"
                          aria-label={`调整${meta?.header ?? header.column.id}列宽`}
                          aria-valuemin={minSize}
                          aria-valuemax={maxSize}
                          aria-valuenow={Math.round(size)}
                          tabIndex={0}
                          data-column-resizer={header.column.id}
                          className={cx(
                            styles.resizer,
                            header.column.getIsResizing() && styles.resizerActive,
                          )}
                          onMouseDown={header.getResizeHandler()}
                          onTouchStart={header.getResizeHandler()}
                          onDoubleClick={() => header.column.resetSize()}
                          onKeyDown={(event) =>
                            handleColumnResizeKeyDown(
                              event,
                              header.column.id,
                              size,
                              minSize,
                              maxSize,
                            )
                          }
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          {rows.length === 0 ? (
            <div className={styles.emptyWrap}>
              <EmptyState message={emptyMessage} />
            </div>
          ) : (
            <div
              role="rowgroup"
              data-datatable-body="true"
              className={styles.body}
              style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
            >
              {virtualRows.map((virtualRow) => {
                const row = rows[virtualRow.index];
                if (!row) {
                  return null;
                }
                const isActive = virtualRow.index === clampedActiveIndex;
                return (
                  <div
                    key={row.id}
                    role="row"
                    data-row-index={virtualRow.index}
                    aria-rowindex={virtualRow.index + 2}
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    className={cx(styles.row, isActive && styles.rowActive)}
                    style={{
                      height: `${virtualRow.size}px`,
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                    onClick={() => {
                      setActiveRowIndex(virtualRow.index);
                      onActiveRowChange?.(row.original, virtualRow.index);
                      onRowActivate?.(row.original, virtualRow.index);
                    }}
                    onFocus={() => setActiveRowIndex(virtualRow.index)}
                    onKeyDown={(event) => handleRowKeyDown(event, virtualRow.index)}
                  >
                    {row.getVisibleCells().map((cell) => {
                      const meta = columnMetaMap.get(cell.column.id);
                      const alignRight = meta?.align === 'right' || meta?.numeric === true;
                      return (
                        <div
                          key={cell.id}
                          role="gridcell"
                          className={cx(
                            styles.cell,
                            alignRight && styles.cellRight,
                            meta?.numeric && styles.cellNumeric,
                          )}
                          style={{ width: `${cell.column.getSize()}px` }}
                        >
                          <table.FlexRender cell={cell} />
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
