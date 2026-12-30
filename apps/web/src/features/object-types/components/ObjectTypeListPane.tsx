// 对象类型目录按权限展示来源、对象数和分组，返回时恢复原筛选、滚动和焦点。
import { type ReactElement, useEffect, useRef } from 'react';
import { resolveDomainName } from '../../../shared/api/changes';
import { GroupMark, VisualMark } from '../../../shared/visuals';
import { formatObjectCountNumber } from '../../../shared/api/objectCounts';
import {
  ApiProblemError,
  parseProblem,
  type SessionDomain,
} from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { GObject, GSearch, IconPlus } from '../../../shared/ui/icons';
import { Input } from '../../../shared/ui/Input';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import { StatusDot } from '../../../shared/ui/StatusDot';
import {
  ALL_LABELS_FILTER,
  type PrimaryLabelGroup,
  UNGROUPED_FILTER,
  UNGROUPED_LABEL,
} from '../../../shared/reusable';
import type { ObjectCountEntryState } from '../hooks/useObjectCounts';
import type { ObjectTypeListRow } from '../hooks/useObjectTypeList';
import { DEFINITION_STATUS_LABELS } from '../model/draftModel';
import styles from './ObjectTypeListPane.module.css';

export interface ObjectTypeListPaneProps {
  rows: readonly ObjectTypeListRow[];
  groups: readonly PrimaryLabelGroup<ObjectTypeListRow>[];
  labelFilter: string;
  labelSuggestions: readonly string[];
  onLabelFilterChange: (value: string) => void;
  selectedId: string | null;
  onSelectRow: (row: ObjectTypeListRow) => void;
  /** 按每行实际所属域判断是否展示建模元信息（API 名与来源状态）。 */
  canReadModelingForDomain: (domainId: string) => boolean;
  showDomainBadge: boolean;
  domains: readonly SessionDomain[];
  searchInput: string;
  appliedSearch: string;
  onSearchInputChange: (value: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (value: string) => void;
  onCommitSearchNow: () => void;
  onClearSearch: () => void;
  pageIndex: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  onPrevPage: () => void;
  onNextPage: () => void;
  isLoading: boolean;
  isFetching: boolean;
  isResultsStale: boolean;
  error: unknown;
  onRetry: () => void;
  canCreate: boolean;
  onRequestCreate: () => void;
  initialScrollTop: number;
  onScrollTopChange: (scrollTop: number) => void;
  /** 每次返回列表时递增，用于把先前选中项滚回视口并恢复键盘焦点。 */
  restoreFocusTick: number;
  /** 页面处于改动单加载中或不可用状态时的列表占位提示。 */
  blockedState?: {
    kind: 'loading' | 'blocked';
    message: string;
    actionLabel?: string;
    onAction?: () => void;
  } | null;
  /** 按稳定 ID 读取当前有效页已发布对象的授权对象数状态。 */
  getObjectCountState?: (stableId: string | null | undefined) => ObjectCountEntryState | null;
  /** 当前正打开草稿编辑器的对象稳定 ID；正在编辑的条目不展示已发布计数。 */
  activeEditedObjectId?: string | null;
}

/** 渲染对象类型搜索、分页列表与空状态；业务视图只显示业务名称和状态，建模视图补充 API 名、来源与草稿标记。 */
export function ObjectTypeListPane({
  rows,
  groups,
  labelFilter,
  labelSuggestions,
  onLabelFilterChange,
  selectedId,
  onSelectRow,
  canReadModelingForDomain,
  showDomainBadge,
  domains,
  searchInput,
  appliedSearch,
  onSearchInputChange,
  onCompositionStart,
  onCompositionEnd,
  onCommitSearchNow,
  onClearSearch,
  pageIndex,
  hasPrevPage,
  hasNextPage,
  onPrevPage,
  onNextPage,
  isLoading,
  isFetching,
  isResultsStale,
  error,
  onRetry,
  canCreate,
  onRequestCreate,
  initialScrollTop,
  onScrollTopChange,
  restoreFocusTick,
  blockedState,
  getObjectCountState,
  activeEditedObjectId,
}: ObjectTypeListPaneProps): ReactElement {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const restoredInitialScrollRef = useRef(false);

  // 初次进入或同作用域恢复时还原上次滚动位置
  useEffect(() => {
    if (restoredInitialScrollRef.current) {
      return;
    }
    if (scrollContainerRef.current && initialScrollTop > 0 && rows.length > 0) {
      scrollContainerRef.current.scrollTop = initialScrollTop;
      restoredInitialScrollRef.current = true;
    }
  }, [initialScrollTop, rows.length]);

  // 只在返回后的第一次加载时定位，避免翻页或滚动时重复抢焦点。
  const restoredFocusRef = useRef(false);
  useEffect(() => {
    if (restoreFocusTick === 0 || !selectedId || restoredFocusRef.current || !rows.length) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      restoredFocusRef.current = true;
      const container = scrollContainerRef.current;
      if (!container) {
        return;
      }
      if (initialScrollTop > 0) {
        container.scrollTop = initialScrollTop;
      }
      const escaped = selectedId.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
      const target = container.querySelector<HTMLButtonElement>(
        `button[data-object-row-id="${escaped}"]`,
      );
      if (target) {
        target.scrollIntoView({ block: 'nearest' });
        target.focus({ preventScroll: true });
      }
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [restoreFocusTick, selectedId, initialScrollTop, rows.length]);

  const errorProblem =
    error instanceof ApiProblemError ? error.problem : error ? parseProblem(null) : null;

  const showSource = rows.some((row) => canReadModelingForDomain(row.summary.domainId));
  const showLabels = labelSuggestions.length > 0 || labelFilter !== ALL_LABELS_FILTER;
  const hasFilter = Boolean(appliedSearch || labelFilter !== ALL_LABELS_FILTER);
  const labelOptions: SelectOption<string>[] = [
    { value: ALL_LABELS_FILTER, label: '全部标签' },
    { value: UNGROUPED_FILTER, label: UNGROUPED_LABEL },
    ...labelSuggestions.map((label) => ({ value: label, label })),
  ];
  if (
    labelFilter !== ALL_LABELS_FILTER &&
    labelFilter !== UNGROUPED_FILTER &&
    !labelSuggestions.includes(labelFilter)
  ) {
    labelOptions.push({ value: labelFilter, label: labelFilter });
  }

  return (
    <section className={styles.pane} aria-label="对象类型列表">
      <div className={styles.filterWrap}>
        <div className={styles.searchBar}>
          <div className={styles.searchField}>
            <Input
              leadingIcon={GSearch}
              aria-label="搜索对象类型"
              placeholder={domains.some((domain) => canReadModelingForDomain(domain.id))
                ? '筛选名称、API 名或别名'
                : '筛选名称或别名'}
              value={searchInput}
              disabled={Boolean(blockedState)}
              onChange={(event) => onSearchInputChange(event.target.value)}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={(event) => onCompositionEnd(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  onCommitSearchNow();
                }
              }}
            />
          </div>
          {(searchInput || labelFilter !== ALL_LABELS_FILTER) && (
            <Button size="sm" kind="ghost" onClick={onClearSearch}>
              清除
            </Button>
          )}
        </div>
        {showLabels && (
          <div className={styles.labelFilterRow}>
            <Select
              aria-label="按标签筛选对象类型"
              disabled={Boolean(blockedState)}
              options={labelOptions}
              value={labelFilter}
              onValueChange={(next) => {
                if (next) {
                  onLabelFilterChange(next);
                }
              }}
            />
          </div>
        )}
      </div>

      <div
        ref={scrollContainerRef}
        className={cx(styles.scrollArea, isResultsStale && styles.stale)}
        onScroll={(event) => {
          onScrollTopChange(event.currentTarget.scrollTop);
        }}
      >
        {blockedState ? (
          blockedState.kind === 'loading' ? (
            <div className={styles.loadingBox} role="status">
              {blockedState.message}
            </div>
          ) : (
            <EmptyState
              icon={GObject}
              message={blockedState.message}
              action={
                blockedState.actionLabel && blockedState.onAction ? (
                  <Button size="sm" kind="secondary" onClick={blockedState.onAction}>
                    {blockedState.actionLabel}
                  </Button>
                ) : undefined
              }
            />
          )
        ) : errorProblem ? (
          <div className={styles.errorWrap}>
            <ErrorNotice
              message={errorProblem.detail || errorProblem.title}
              requestId={errorProblem.requestId ?? undefined}
              action={
                <Button size="sm" kind="secondary" onClick={onRetry}>
                  重试
                </Button>
              }
            />
          </div>
        ) : isLoading && rows.length === 0 ? (
          <div className={styles.loadingBox} role="status">
            正在读取对象类型…
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={GObject}
            message={hasFilter ? '没有匹配的结果。' : '还没有可用的对象类型。'}
            action={
              hasFilter ? (
                <Button size="sm" kind="secondary" onClick={onClearSearch}>
                  清除筛选
                </Button>
              ) : canCreate ? (
                <Button
                  size="sm"
                  kind="primary"
                  icon={IconPlus}
                  data-testid="object-types-empty-create"
                  onClick={onRequestCreate}
                >
                  新建对象类型
                </Button>
              ) : undefined
            }
          />
        ) : (
          <table className={styles.table} aria-label="对象类型">
            <thead>
              <tr>
                <th scope="col">名称</th>
                {showDomainBadge && <th scope="col" className={styles.domainCol}>分组</th>}
                {showSource && <th scope="col" className={styles.sourceCol}>数据来源</th>}
                <th scope="col" className={styles.countCol}>对象数</th>
                <th scope="col" className={styles.statusCol}>状态</th>
              </tr>
            </thead>
            {groups.map((group) => (
              <tbody key={group.groupKey}>
                {showLabels && (
                  <tr>
                    <th
                      scope="rowgroup"
                      className={styles.groupHeader}
                      colSpan={3 + Number(showDomainBadge) + Number(showSource)}
                    >
                      {group.groupLabel} · {group.items.length}
                    </th>
                  </tr>
                )}
                {group.items.map((row) => {
                  const isSelected = selectedId === row.id;
                  const isModelingRow = canReadModelingForDomain(row.summary.domainId);
                  const rowDomain = domains.find((d) => d.id === row.summary.domainId);
                  const domainLabel = showDomainBadge
                    ? resolveDomainName(domains, row.summary.domainId)
                    : null;
                  const statusLabel =
                    DEFINITION_STATUS_LABELS[row.summary.status] ?? row.summary.status;
                  const canShowCount = Boolean(
                    !isResultsStale &&
                      row.stableId &&
                      !row.isUnsavedNew &&
                      !row.isDraftInChange &&
                      !row.hasUnsavedChanges &&
                      typeof row.summary.revision !== 'number' &&
                      row.editorKey === null &&
                      row.stableId !== activeEditedObjectId,
                  );
                  const countState =
                    canShowCount && getObjectCountState
                      ? getObjectCountState(row.stableId)
                      : null;
                  const countText =
                    countState === null
                      ? null
                      : countState.status === 'loading'
                        ? '…'
                        : countState.status === 'ready'
                          ? formatObjectCountNumber(countState.count)
                          : '未知';
                  const isCountUnknown =
                    countState !== null &&
                    (countState.status === 'unknown' ||
                      (countState.status === 'ready' && countState.count === null));
                  const source = isModelingRow
                    ? row.summary.sourceName || (row.summary.hasSource ? '已指定来源' : '未接数据')
                    : '—';
                  const name = row.summary.name.trim() || '未命名对象类型';
                  return (
                    <tr key={row.key} className={styles.row}>
                      <td className={styles.nameCell}>
                        <button
                          type="button"
                          data-object-row-id={row.id}
                          aria-current={isSelected ? 'true' : undefined}
                          className={styles.rowButton}
                          onClick={() => onSelectRow(row)}
                        >
                          <VisualMark
                            icon={row.summary.icon}
                            colorHue={row.summary.colorHue}
                            domain={rowDomain}
                          />
                          <span className={styles.rowName} title={name}>{name}</span>
                          {isModelingRow && row.summary.apiName && (
                            <code className={styles.rowApiName} title={row.summary.apiName}>
                              {row.summary.apiName}
                            </code>
                          )}
                        </button>
                      </td>
                      {showDomainBadge && (
                        <td className={styles.domainCol}>
                          <span className={styles.metaDomain} data-testid={`object-row-domain-${row.id}`}>
                            <GroupMark domain={rowDomain ?? null} size={16} />
                            <span className={styles.metaTag} title={domainLabel ?? undefined}>
                              {domainLabel}
                            </span>
                          </span>
                        </td>
                      )}
                      {showSource && (
                        <td className={styles.sourceCol} title={source}>
                          {isModelingRow && row.summary.sourceName
                            ? <code className={styles.sourceName}>{source}</code>
                            : source}
                        </td>
                      )}
                      <td className={styles.countCol}>
                        {countText == null ? '—' : (
                          <span
                            className={cx(
                              (countState?.status === 'loading' || isCountUnknown) && styles.muted,
                            )}
                            data-testid={`object-row-count-${row.stableId}`}
                            aria-label={
                              countState?.status === 'loading'
                                ? '正在读取对象数'
                                : `对象数 ${countText}`
                            }
                          >
                            {countText}
                          </span>
                        )}
                      </td>
                      <td className={styles.statusCol}>
                        {row.hasUnsavedChanges ? (
                          <StatusDot tone="warn" label="未保存" />
                        ) : row.isUnsavedNew || row.isDraftInChange ? (
                          <StatusDot tone="info" label="草稿" />
                        ) : (
                          <StatusDot
                            tone={
                              row.summary.status === 'active'
                                ? 'ok'
                                : row.summary.status === 'deprecated'
                                  ? 'warn'
                                  : 'idle'
                            }
                            label={statusLabel}
                          />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
          </table>
        )}
      </div>

      {!blockedState && !errorProblem && (hasPrevPage || hasNextPage || pageIndex > 0) && (
        <div className={styles.pagination}>
          <Button
            size="sm"
            kind="secondary"
            disabled={!hasPrevPage || isFetching}
            onClick={onPrevPage}
          >
            上一页
          </Button>
          <span className={styles.pageInfo}>
            {isFetching ? '载入中…' : `第 ${pageIndex + 1} 页`}
          </span>
          <Button
            size="sm"
            kind="secondary"
            disabled={!hasNextPage || isFetching}
            onClick={onNextPage}
          >
            下一页
          </Button>
        </div>
      )}
    </section>
  );
}
