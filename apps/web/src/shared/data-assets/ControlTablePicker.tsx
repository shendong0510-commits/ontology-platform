// 同连接控制表分页选择器：支持中文输入法检索、单页游标翻页、排除当前表并在筛选与翻页时保留已选控制表。
import { useQuery } from '@tanstack/react-query';
import {
  type KeyboardEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { shouldIgnoreReadError, toUiError } from '../api/accessApi';
import {
  buildDataTableDetailQueryKey,
  buildDataTablesListQueryKey,
  type DataTableDetailRecord,
  type DataTablePage,
  getDataTable,
  listDataTables,
} from '../api/dataTables';
import type { QueryKeyScope, RequestClient } from '../api/requests';
import { Button } from '../ui/Button';
import { cx } from '../ui/cx';
import { ErrorNotice } from '../ui/ErrorNotice';
import { GSearch, IconRefresh } from '../ui/icons';
import { Input } from '../ui/Input';
import styles from './DataStatusShared.module.css';
import { isCursorInvalidError } from './tableModel';

const CONTROL_TABLES_PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 220;

export interface ControlTablePickerProps {
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
  connectionId: string;
  excludeTableId: string;
  value: string | null;
  selectedLabelHint?: string | null;
  disabled?: boolean;
  error?: string | null;
  onChange: (tableId: string | null, label: string | null) => void;
}

/** 渲染同连接控制表分页搜索选择器，允许保留既有选择并支持跨页查找。 */
export function ControlTablePicker({
  requestClient,
  queryScope,
  domainId,
  connectionId,
  excludeTableId,
  value,
  selectedLabelHint = null,
  disabled = false,
  error = null,
  onChange,
}: ControlTablePickerProps): ReactElement {
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [isComposing, setIsComposing] = useState(false);
  const [pageIndex, setPageIndex] = useState(0);
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [knownLabel, setKnownLabel] = useState<string | null>(selectedLabelHint);

  useEffect(() => {
    setKnownLabel(selectedLabelHint);
  }, [selectedLabelHint, value]);

  useEffect(() => {
    setSearchInput('');
    setDebouncedQuery('');
    setIsComposing(false);
    setPageIndex(0);
    setCursorStack([]);
  }, [connectionId, excludeTableId]);

  useEffect(() => {
    if (isComposing) {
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
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [debouncedQuery, isComposing, searchInput]);

  const currentCursor = pageIndex > 0 ? cursorStack[pageIndex - 1] : undefined;

  const listQuery = useQuery<DataTablePage>({
    queryKey: buildDataTablesListQueryKey(queryScope, {
      domain: domainId,
      connection: connectionId,
      q: debouncedQuery || null,
      cursor: currentCursor ?? null,
      pageSize: CONTROL_TABLES_PAGE_SIZE,
    }),
    enabled: Boolean(connectionId),
    queryFn: ({ signal }) =>
      listDataTables(
        requestClient,
        {
          domain: domainId,
          connection: connectionId,
          q: debouncedQuery || undefined,
          cursor: currentCursor,
          pageSize: CONTROL_TABLES_PAGE_SIZE,
        },
        signal,
      ),
  });

  const candidates = useMemo(
    () =>
      (listQuery.data?.items ?? []).filter(
        (item) => item.id !== excludeTableId && item.status === 'listed',
      ),
    [excludeTableId, listQuery.data?.items],
  );

  const matchedInPage = useMemo(
    () => (value ? (candidates.find((item) => item.id === value) ?? null) : null),
    [candidates, value],
  );

  const needsSelectedLookup = Boolean(value && !knownLabel && !matchedInPage);

  const selectedDetailQuery = useQuery<DataTableDetailRecord>({
    queryKey: buildDataTableDetailQueryKey(queryScope, value ?? '', domainId),
    enabled: needsSelectedLookup,
    queryFn: ({ signal }) =>
      getDataTable(requestClient, value ?? '', {
        domain: domainId,
        signal,
      }),
  });

  const resolvedSelectedLabel = useMemo(() => {
    if (!value) {
      return null;
    }
    if (matchedInPage) {
      return `${matchedInPage.namespace}.${matchedInPage.name}`;
    }
    if (knownLabel) {
      return knownLabel;
    }
    if (selectedDetailQuery.data?.data.table.id === value) {
      const target = selectedDetailQuery.data.data.table;
      return `${target.namespace}.${target.name}`;
    }
    return value;
  }, [knownLabel, matchedInPage, selectedDetailQuery.data, value]);

  const nextCursor = listQuery.data?.next;
  const isSearchPending = searchInput.trim() !== debouncedQuery;
  const isStale = isSearchPending || listQuery.isFetching;
  const isCursorExpired = isCursorInvalidError(listQuery.error, pageIndex);
  const parsedError =
    listQuery.error && !shouldIgnoreReadError(listQuery.error)
      ? toUiError(
          listQuery.error,
          isCursorExpired
            ? '候选控制表分页游标已失效，请返回第一页重新加载。'
            : '无法读取同连接下的候选表，请稍后重试。',
        )
      : null;

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter') {
      return;
    }
    if (isComposing || event.nativeEvent.isComposing) {
      return;
    }
    event.preventDefault();
    const trimmed = event.currentTarget.value.trim();
    setDebouncedQuery(trimmed);
    setPageIndex(0);
    setCursorStack([]);
    if (trimmed === debouncedQuery && pageIndex === 0) {
      void listQuery.refetch();
    }
  }

  return (
    <div className={styles.controlPickerBox} data-testid="control-table-picker">
      <div className={styles.adminToolHeader}>
        <span className={styles.fieldLabel}>选择同连接控制表</span>
        <Button
          kind="ghost"
          size="sm"
          icon={IconRefresh}
          disabled={disabled}
          loading={listQuery.isFetching && !listQuery.isPending}
          onClick={() => {
            void listQuery.refetch();
          }}
        >
          刷新
        </Button>
      </div>

      {value && (
        <div className={styles.controlSelectedBar} data-testid="selected-control-table">
          <span className={styles.controlSelectedText}>
            已选控制表：{resolvedSelectedLabel}
          </span>
          <Button
            kind="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => {
              setKnownLabel(null);
              onChange(null, null);
            }}
          >
            清除
          </Button>
        </div>
      )}

      <Input
        size="sm"
        leadingIcon={GSearch}
        placeholder="按表名搜索同连接内的其他表"
        aria-label="搜索同连接控制表"
        value={searchInput}
        disabled={disabled}
        onCompositionStart={() => setIsComposing(true)}
        onCompositionEnd={(event) => {
          setIsComposing(false);
          setSearchInput(event.currentTarget.value);
        }}
        onChange={(event) => setSearchInput(event.target.value)}
        onKeyDown={handleSearchKeyDown}
      />

      {listQuery.isPending ? (
        <p role="status" className={styles.mutedText}>
          正在加载同连接下的表…
        </p>
      ) : parsedError ? (
        <ErrorNotice
          message={parsedError.message}
          requestId={parsedError.requestId ?? undefined}
          action={
            isCursorExpired ? (
              <Button
                kind="primary"
                size="sm"
                onClick={() => {
                  setPageIndex(0);
                  setCursorStack([]);
                }}
              >
                返回第一页
              </Button>
            ) : (
              <Button
                kind="secondary"
                size="sm"
                onClick={() => {
                  void listQuery.refetch();
                }}
              >
                重试
              </Button>
            )
          }
        />
      ) : candidates.length === 0 ? (
        <p className={styles.mutedText}>
          {debouncedQuery
            ? '当前连接下没有匹配的候选控制表。'
            : '当前连接下没有其他可用的在列表作为控制表。'}
        </p>
      ) : (
        <ul className={styles.controlList} aria-label="同连接候选控制表列表">
          {candidates.map((item) => {
            const label = `${item.namespace}.${item.name}`;
            const isSelected = value === item.id;
            return (
              <li key={item.id}>
                <button
                  type="button"
                  disabled={disabled || isStale}
                  className={cx(
                    styles.controlOptionBtn,
                    isSelected && styles.controlOptionSelected,
                  )}
                  data-control-table-id={item.id}
                  onClick={() => {
                    setKnownLabel(label);
                    onChange(item.id, label);
                  }}
                >
                  <span>{item.name}</span>
                  <span className={styles.controlOptionMeta}>{item.namespace}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {(pageIndex > 0 || Boolean(nextCursor)) && (
        <div className={styles.controlPagination}>
          <span className={styles.fieldHint}>第 {pageIndex + 1} 页</span>
          <div className={styles.statusActions}>
            <Button
              kind="secondary"
              size="sm"
              disabled={disabled || pageIndex === 0 || isStale}
              onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
            >
              上一页
            </Button>
            <Button
              kind="secondary"
              size="sm"
              disabled={disabled || !nextCursor || isStale}
              onClick={() => {
                if (!nextCursor) {
                  return;
                }
                setCursorStack((prev) => [...prev.slice(0, pageIndex), nextCursor]);
                setPageIndex((prev) => prev + 1);
              }}
            >
              下一页
            </Button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className={styles.fieldError}>
          {error}
        </p>
      )}
    </div>
  );
}
