// 对象结果表与键集翻页：严格按服务端结果与 withheld 列渲染，提供列头多列排序、精简状态条与真实读取依据入口。
import { type KeyboardEvent, type ReactElement, useMemo } from 'react';
import type { ObjectItem, ObjectOrder, ObjectResult } from '../../../shared/api/objects';
import {
  Button,
  cx,
  ErrorNotice,
  Popover,
} from '../../../shared/ui';
import {
  type ClassifiedReadError,
  formatFreshnessSummary,
  formatPropertyValue,
  formatRowScopeSummary,
  getWithheldPropertySet,
  indexValueIssues,
  NO_DATA_ACCESS_MESSAGE,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
  type ResolvedPropertyMeta,
} from '../model/exploreQuery';
import styles from '../ExplorePage.module.css';

export interface ObjectResultsTableProps {
  meta: ResolvedObjectTypeMeta;
  columns: readonly ResolvedPropertyMeta[];
  queryResult: ObjectResult | null;
  displayTotal: number | undefined;
  pageIndex: number;
  orderBy: readonly ObjectOrder[];
  loading: boolean;
  queryError: ClassifiedReadError | null;
  hasActiveFilters: boolean;
  hasActiveFiltersOrSort: boolean;
  selectedKey: string | null;
  onToggleColumnSort: (propertyApiName: string, additive: boolean) => void;
  onSelectRow: (item: ObjectItem, result: ObjectResult) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onFreshRequery: () => void;
  onClearFilters: () => void;
  onClearFiltersAndRequery: () => void;
}

/** 渲染服务端分页的对象表及必要状态事实；无额外状态时直接贴合标题行呈现数据表。 */
export function ObjectResultsTable({
  meta,
  columns,
  queryResult,
  displayTotal,
  pageIndex,
  orderBy,
  loading,
  queryError,
  hasActiveFilters,
  hasActiveFiltersOrSort,
  selectedKey,
  onToggleColumnSort,
  onSelectRow,
  onPrevPage,
  onNextPage,
  onFreshRequery,
  onClearFilters,
  onClearFiltersAndRequery,
}: ObjectResultsTableProps): ReactElement {
  const rowScopeInfo = useMemo(
    () => formatRowScopeSummary(queryResult?.rowScope, meta.apiName),
    [queryResult?.rowScope, meta.apiName],
  );

  const freshnessInfo = useMemo(
    () => formatFreshnessSummary(queryResult?.freshness, meta.apiName, meta.timeZone),
    [queryResult?.freshness, meta.apiName, meta.timeZone],
  );

  const withheldSet = useMemo(
    () => getWithheldPropertySet(queryResult?.withheld, meta.apiName),
    [queryResult?.withheld, meta.apiName],
  );

  const withheldNames = useMemo(
    () =>
      Array.from(withheldSet).map(
        (propApi) => meta.propertyByApiName.get(propApi)?.name ?? propApi,
      ),
    [meta.propertyByApiName, withheldSet],
  );

  const issueIndex = useMemo(
    () => indexValueIssues(queryResult?.issues, meta.apiName),
    [queryResult?.issues, meta.apiName],
  );

  const orderIndexMap = useMemo(() => {
    const map = new Map<string, { order: number; direction: 'asc' | 'desc' }>();
    orderBy.forEach((rule, index) => {
      map.set(rule.property, { order: index + 1, direction: rule.direction });
    });
    return map;
  }, [orderBy]);

  function handleRowKeyDown(
    event: KeyboardEvent<HTMLTableRowElement>,
    item: ObjectItem,
    result: ObjectResult,
  ): void {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectRow(item, result);
      return;
    }
    if (event.key === 'ArrowDown') {
      const next = event.currentTarget.nextElementSibling;
      if (next instanceof HTMLElement) {
        event.preventDefault();
        next.focus();
      }
    } else if (event.key === 'ArrowUp') {
      const prev = event.currentTarget.previousElementSibling;
      if (prev instanceof HTMLElement) {
        event.preventDefault();
        prev.focus();
      }
    }
  }

  const hasRestrictedScope =
    Boolean(queryResult) &&
    !rowScopeInfo.isAll &&
    !rowScopeInfo.isNone &&
    Boolean(rowScopeInfo.summary);
  const hasMetaFacts =
    Boolean(meta.grain) ||
    hasRestrictedScope ||
    freshnessInfo.isStale ||
    freshnessInfo.isBehind ||
    withheldNames.length > 0 ||
    Boolean(queryResult && queryResult.issues.length > 0);
  const isMultiPage = pageIndex > 0 || Boolean(queryResult?.next);

  return (
    <div className={styles.resultsArea}>
      {hasMetaFacts && (
        <div className={styles.resultsMetaStrip} aria-label="对象说明与读取状态">
          {meta.grain && <span className={styles.typeGrain}>{meta.grain}</span>}
          {hasRestrictedScope && rowScopeInfo.summary && (
            <span
              className={styles.provenanceItem}
              title={rowScopeInfo.truncated && rowScopeInfo.fullText ? rowScopeInfo.fullText : undefined}
            >
              {rowScopeInfo.summary}
            </span>
          )}
          {freshnessInfo.isStale && (
            <span
              className={cx(styles.statusTag, styles.statusTagWarn)}
              title={freshnessInfo.lagText ? `滞后 ${freshnessInfo.lagText}` : undefined}
            >
              已陈旧
            </span>
          )}
          {freshnessInfo.isBehind && (
            <span className={cx(styles.statusTag, styles.statusTagInfo)}>待核验新快照</span>
          )}
          {withheldNames.length > 0 && (
            <Popover
              align="start"
              title={`已隐藏 ${withheldNames.length} 项属性`}
              showClose
              closeLabel="关闭已隐藏属性"
              className={styles.withheldPopover}
              trigger={
                <button type="button" className={styles.withheldTagButton}>
                  已隐藏 {withheldNames.length} 项
                </button>
              }
            >
              <div className={styles.withheldPopoverList}>{withheldNames.join('、')}</div>
            </Popover>
          )}
          {queryResult && queryResult.issues.length > 0 && (
            <span className={cx(styles.statusTag, styles.statusTagWarn)}>
              {queryResult.issues.length} 处值域外
            </span>
          )}
        </div>
      )}

      {queryError ? (
        <div className={styles.errorContainer}>
          <ErrorNotice
            message={queryError.message}
            requestId={queryError.requestId}
            action={
              queryError.kind === 'property_not_released' && hasActiveFiltersOrSort ? (
                <Button kind="primary" size="sm" onClick={onClearFiltersAndRequery}>
                  清除条件并重查
                </Button>
              ) : (
                <Button kind="primary" size="sm" onClick={onFreshRequery}>
                  {queryError.kind === 'changed_filters'
                    ? hasActiveFilters ? '按保留条件查询' : '查询全部可见对象'
                    : '重新查询'}
                </Button>
              )
            }
          />
        </div>
      ) : loading && !queryResult ? (
        <div role="status" className={styles.stateBox}>
          <span className={styles.stateMeta}>正在查询对象…</span>
        </div>
      ) : queryResult && rowScopeInfo.isNone ? (
        <div className={styles.stateBox}>
          <span className={styles.stateTitle}>{NO_DATA_ACCESS_MESSAGE}</span>
        </div>
      ) : queryResult && queryResult.items.length === 0 && hasActiveFilters ? (
        <div className={styles.stateBox}>
          <span className={styles.stateTitle}>当前筛选条件下没有匹配的对象</span>
          <Button kind="secondary" size="sm" onClick={onClearFilters}>
            清空筛选
          </Button>
        </div>
      ) : queryResult && queryResult.items.length === 0 ? (
        <div className={styles.stateBox}>
          <span className={styles.stateTitle}>暂无对象数据</span>
        </div>
      ) : queryResult ? (
        <>
          <div className={styles.tableScroll}>
            <table className={styles.table} aria-label={`${meta.name}对象列表`}>
              <thead className={styles.tableHead}>
                <tr>
                  {columns.map((col) => {
                    const isNumeric = col.baseType === 'integer' || col.baseType === 'decimal';
                    const sortState = orderIndexMap.get(col.apiName);
                    const ariaSort =
                      sortState?.direction === 'asc'
                        ? 'ascending'
                        : sortState?.direction === 'desc'
                          ? 'descending'
                          : 'none';
                    const canSort = !withheldSet.has(col.apiName);

                    return (
                      <th
                        key={col.apiName}
                        scope="col"
                        aria-sort={canSort ? ariaSort : undefined}
                        className={cx(styles.th, isNumeric && styles.thNumeric)}
                      >
                        {canSort ? (
                          <button
                            type="button"
                            className={cx(
                              styles.sortHeaderBtn,
                              isNumeric && styles.sortHeaderBtnNumeric,
                            )}
                            onClick={(event) => onToggleColumnSort(col.apiName, event.shiftKey)}
                          >
                            <span>{col.name}</span>
                            {col.unitFixed && (
                              <span className={styles.headerUnit}>({col.unitFixed})</span>
                            )}
                            {col.isPrimaryKey && <span className={styles.headerKeyMark}>主键</span>}
                            {sortState ? (
                              <span className={styles.sortBadge} aria-hidden="true">
                                {orderBy.length > 1 ? `${sortState.order}` : ''}
                                {sortState.direction === 'asc' ? '↑' : '↓'}
                              </span>
                            ) : (
                              <span className={styles.sortIdleGlyph} aria-hidden="true">
                                ↕
                              </span>
                            )}
                          </button>
                        ) : (
                          <span className={styles.plainHeaderCell}>
                            <span>{col.name}</span>
                            {col.unitFixed && (
                              <span className={styles.headerUnit}>({col.unitFixed})</span>
                            )}
                          </span>
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>

              <tbody>
                {queryResult.items.map((item) => {
                  const keyStr = objectKeyToString(item.key);
                  const isSelected = selectedKey === keyStr;
                  return (
                    <tr
                      key={keyStr}
                      tabIndex={0}
                      aria-selected={isSelected}
                      className={cx(styles.tr, isSelected && styles.trSelected)}
                      onClick={() => onSelectRow(item, queryResult)}
                      onKeyDown={(event) => handleRowKeyDown(event, item, queryResult)}
                    >
                      {columns.map((col) => {
                        const isNumeric = col.baseType === 'integer' || col.baseType === 'decimal';
                        const rawVal =
                          col.apiName in item.properties
                            ? item.properties[col.apiName]
                            : col.isPrimaryKey
                              ? item.key
                              : col.isTitle
                                ? item.title
                                : undefined;
                        const issue = issueIndex.get(`${keyStr}::${col.apiName}`);
                        const formatted = formatPropertyValue(
                          rawVal,
                          col,
                          item.properties,
                          Boolean(issue),
                          { withheld: withheldSet, fixedUnitInHeader: true },
                        );

                        return (
                          <td
                            key={col.apiName}
                            title={formatted.exactText ?? formatted.rawText ?? undefined}
                            className={cx(
                              styles.td,
                              isNumeric && styles.tdNumeric,
                              col.isTitle && styles.tdTitle,
                              formatted.isEmpty && styles.tdMuted,
                            )}
                          >
                            {issue ? (
                              <span className={styles.tdIssue}>
                                <span>{formatted.text}</span>
                                <span
                                  className={cx(styles.statusTag, styles.statusTagWarn)}
                                  title={`违反约束：${issue.constraint}`}
                                >
                                  值域外
                                </span>
                              </span>
                            ) : (
                              formatted.text
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className={styles.paginationFooter}>
            <span>
              {isMultiPage
                ? `第 ${pageIndex + 1} 页 · 本页 ${queryResult.items.length} 条${
                    displayTotal !== undefined ? ` / 共 ${displayTotal} 条` : ''
                  }`
                : `显示 ${queryResult.items.length} 条`}
            </span>
            {isMultiPage && (
              <div className={styles.paginationButtons}>
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={loading || pageIndex === 0}
                  onClick={onPrevPage}
                >
                  上一页
                </Button>
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={loading || !queryResult.next}
                  onClick={onNextPage}
                >
                  下一页
                </Button>
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
