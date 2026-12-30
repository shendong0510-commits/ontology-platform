// 数据表列结构与独立样本统计区：先完整呈现列元数据，再异步填充样本缺失、空串、不同值（缺样本列显示“—”绝不伪作 0）。
import { type ReactElement, useMemo } from 'react';
import { shouldIgnoreReadError, toUiError } from '../api/accessApi';
import type {
  ColumnChange,
  DataMappings,
  DataProfile,
  DataTable,
  SourceColumn,
} from '../api/dataTables';
import { Button } from '../ui/Button';
import { cx } from '../ui/cx';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import { StatusDot } from '../ui/StatusDot';
import { shortenSnapshotId } from './statusModel';
import {
  findColumnChange,
  formatColumnChange,
  formatCount,
  getProfileUnavailableReason,
  getSourceColumnPrimaryKeyEligibility,
  matchColumnProfile,
} from './tableModel';
import styles from './TablePicker.module.css';

export interface HighlightedMappingContext {
  definitionId: string;
  name: string;
  columns: readonly string[];
}

export interface TableColumnsSectionProps {
  mode: 'browse' | 'select';
  canSelectCandidateKey?: boolean;
  table: DataTable;
  columns: readonly SourceColumn[];
  changes: readonly ColumnChange[];
  mappings: DataMappings | null;
  profileEligible: boolean;
  profile: DataProfile | null;
  profileLoading: boolean;
  profileSnapshotMismatch?: boolean;
  profileError: unknown;
  onRetryProfile: () => void;
  selectedCandidateKey?: string | null;
  onSelectCandidateKey?: (columnName: string | null) => void;
  highlightedMapping?: HighlightedMappingContext | null;
  onClearHighlightedMapping?: () => void;
}

/** 渲染数据表的列定义、不可选原因、近期变更标记、依赖引用提示及独立加载的列级样本统计。 */
export function TableColumnsSection({
  mode,
  canSelectCandidateKey,
  table,
  columns,
  changes,
  mappings,
  profileEligible,
  profile,
  profileLoading,
  profileSnapshotMismatch = false,
  profileError,
  onRetryProfile,
  selectedCandidateKey = null,
  onSelectCandidateKey,
  highlightedMapping = null,
  onClearHighlightedMapping,
}: TableColumnsSectionProps): ReactElement {
  const showCandidateKeyColumn = Boolean(
    (canSelectCandidateKey ?? mode === 'select') && onSelectCandidateKey,
  );
  const highlightedColumnSet = useMemo(
    () => new Set(highlightedMapping?.columns ?? []),
    [highlightedMapping],
  );
  const columnReferences = useMemo(() => {
    const map = new Map<string, string[]>();
    if (!mappings || !mappings.available) {
      return map;
    }
    for (const item of mappings.items) {
      for (const columnName of item.columns) {
        const list = map.get(columnName) ?? [];
        if (!list.includes(item.name)) {
          list.push(item.name);
        }
        map.set(columnName, list);
      }
    }
    return map;
  }, [mappings]);

  const parsedProfileError =
    profileEligible && !profileLoading && profileError && !shouldIgnoreReadError(profileError)
      ? toUiError(profileError, '无法读取列样本统计，请稍后重试。')
      : null;

  return (
    <section aria-label="列结构与样本统计" className={styles.detailSection}>
      <div className={styles.sectionHeader}>
        <div className={styles.profileHeaderMeta} aria-live="polite">
          {!profileEligible ? (
            <span className={styles.profileMutedNote}>{getProfileUnavailableReason(table)}</span>
          ) : profileLoading ? (
            <StatusDot tone="info" label="正在读取样本统计…" className={styles.compactDot} />
          ) : profileSnapshotMismatch ? (
            <>
              <span className={styles.profileMutedNote}>
                样本快照与当前主分支快照不一致，请刷新统计。
              </span>
              <Button kind="ghost" size="sm" icon={IconRefresh} onClick={onRetryProfile}>
                刷新统计
              </Button>
            </>
          ) : profile ? (
            <span className={styles.profileCaption} data-testid="table-profile-caption">
              样本统计 · <strong>{formatCount(profile.rows)}</strong> 行
              {profile.snapshotId ? (
                <>
                  {' '}
                  ·{' '}
                  <span title={profile.snapshotId}>
                    快照 <code className={styles.monoInline}>{shortenSnapshotId(profile.snapshotId)}</code>
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
        </div>

        {highlightedMapping && (
          <div className={styles.highlightFilterPill} role="status">
            <span>
              正在对照「{highlightedMapping.name}」引用的 {highlightedMapping.columns.length} 列
            </span>
            {onClearHighlightedMapping && (
              <button
                type="button"
                className={styles.inlineLinkBtn}
                onClick={onClearHighlightedMapping}
              >
                取消对照
              </button>
            )}
          </div>
        )}
      </div>

      {parsedProfileError && (
        <ErrorNotice
          message={parsedProfileError.message}
          requestId={parsedProfileError.requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetryProfile}>
              重试统计
            </Button>
          }
        />
      )}

      {columns.length === 0 ? (
        <p className={styles.mutedNote}>当前结构未返回列信息。</p>
      ) : (
        <div className={styles.columnsCard}>
          <div
            className={cx(
              styles.columnsHeaderRow,
              showCandidateKeyColumn && styles.columnsGridSelect,
            )}
            aria-hidden="true"
          >
            <span>列名与说明</span>
            <span>原生类型</span>
            <span className={styles.numHeader}>缺失</span>
            <span className={styles.numHeader}>空白</span>
            <span className={styles.numHeader}>不同值</span>
            {showCandidateKeyColumn && <span className={styles.numHeader}>候选键</span>}
          </div>

          <ul className={styles.columnsList} aria-label="数据表列清单">
            {columns.map((column, index) => {
              const stats = profile ? matchColumnProfile(column, profile) : null;
              const matchedChange = findColumnChange(column, changes);
              const formattedChange = matchedChange
                ? formatColumnChange(matchedChange, index)
                : null;
              const refs = columnReferences.get(column.name) ?? [];
              const isChosenKey =
                showCandidateKeyColumn && selectedCandidateKey === column.name;
              const isHighlightedByMapping = highlightedColumnSet.has(column.name);
              const showDorisType =
                column.dorisType.trim() &&
                column.dorisType.trim().toLowerCase() !==
                  column.nativeType.trim().toLowerCase();

              return (
                <li
                  key={`${column.fieldId ?? 'name'}:${column.name}`}
                  data-column-name={column.name}
                  data-column-supported={String(column.supported)}
                  data-has-profile={stats ? 'true' : 'false'}
                  data-highlighted={isHighlightedByMapping ? 'true' : undefined}
                  className={cx(
                    styles.columnRow,
                    showCandidateKeyColumn && styles.columnsGridSelect,
                    !column.supported && styles.columnRowUnsupported,
                    isChosenKey && styles.columnRowChosenKey,
                    isHighlightedByMapping && !isChosenKey && styles.columnRowHighlighted,
                  )}
                >
                  <div className={styles.colNameCell}>
                    <div className={styles.colNameLine}>
                      <code className={styles.colNameCode}>{column.name}</code>
                      {column.identifier && <span className={styles.identifierTag}>标识</span>}
                      {!column.supported && <span className={styles.unsupportedTag}>不支持</span>}
                      {formattedChange && (
                        <StatusDot
                          tone={formattedChange.tone}
                          label={formattedChange.kindLabel}
                          className={styles.compactDot}
                        />
                      )}
                      {column.fieldId !== null && column.fieldId !== undefined && (
                        <span className={styles.fieldIdTag}>#{column.fieldId}</span>
                      )}
                      {refs.length > 0 && (
                        <span
                          tabIndex={0}
                          className={cx(
                            styles.colRefBadge,
                            isHighlightedByMapping && styles.colRefBadgeActive,
                          )}
                          aria-label={`已被引用：${refs.join('、')}`}
                          title={`已被引用：${refs.join('、')}`}
                          data-ref-count={refs.length}
                        >
                          {refs.length === 1 ? '已引用' : `引用 ${refs.length}`}
                          <span role="tooltip" className={styles.colRefTooltip}>
                            {refs.join('、')}
                          </span>
                        </span>
                      )}
                    </div>

                    {column.comment && (
                      <p className={styles.colComment}>{column.comment}</p>
                    )}

                    {!column.supported && (
                      <p className={styles.colUnsupportedReason}>
                        不可选原因：{column.reason?.trim() || '当前平台暂不支持该列类型。'}
                      </p>
                    )}
                  </div>

                  <div className={styles.colTypeCell}>
                    <code className={styles.typeCode}>{column.nativeType}</code>
                    <div className={styles.typeMetaLine}>
                      <span>{column.nullable ? '可空' : '非空'}</span>
                      {showDorisType && (
                        <span className={styles.dorisTypeText}>{column.dorisType}</span>
                      )}
                    </div>
                  </div>

                  <div className={styles.colStatCell} data-stat="nulls">
                    <span className={styles.statMobileLabel}>缺失</span>
                    <span className={styles.statValue}>
                      {stats ? formatCount(stats.nulls) : '—'}
                    </span>
                  </div>

                  <div className={styles.colStatCell} data-stat="blanks">
                    <span className={styles.statMobileLabel}>空白</span>
                    <span className={styles.statValue}>
                      {stats ? formatCount(stats.blanks) : '—'}
                    </span>
                  </div>

                  <div className={styles.colStatCell} data-stat="distinct">
                    <span className={styles.statMobileLabel}>不同值</span>
                    <span className={styles.statValue}>
                      {stats ? formatCount(stats.distinct) : '—'}
                    </span>
                  </div>

                  {showCandidateKeyColumn && (
                    <div className={styles.colKeyActionCell}>
                      {(() => {
                        const keyCheck = getSourceColumnPrimaryKeyEligibility(column);
                        if (keyCheck.eligible) {
                          return (
                            <Button
                              kind={isChosenKey ? 'primary' : 'ghost'}
                              size="sm"
                              onClick={() => {
                                onSelectCandidateKey?.(isChosenKey ? null : column.name);
                              }}
                            >
                              {isChosenKey ? '已选键' : '设为键'}
                            </Button>
                          );
                        }
                        if (column.supported) {
                          return (
                            <Button
                              kind="ghost"
                              size="sm"
                              disabled
                              title={keyCheck.reason ?? '主表主键仅支持文本或整数列。'}
                            >
                              仅文本/整数
                            </Button>
                          );
                        }
                        return <span className={styles.mutedDash}>—</span>;
                      })()}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
