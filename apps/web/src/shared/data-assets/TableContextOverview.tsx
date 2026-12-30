// 数据表详情首屏紧凑概览条：单行并排呈现行数、最近同步与本体可读时点，次行一行联动本体挂接定义，低频技术属性收进“更多属性”。
import { type ReactElement, useEffect, useId, useState } from 'react';
import { formatDateTime, shouldIgnoreReadError } from '../api/accessApi';
import type { DataTableStatus } from '../api/dataStatus';
import type {
  DataMappings,
  DataProfile,
  DataTableDetail,
  TableMapping,
} from '../api/dataTables';
import { cx } from '../ui/cx';
import { IconChevronDown, IconChevronRight } from '../ui/icons';
import { StatusDot } from '../ui/StatusDot';
import {
  type EmptyTableStatusResolution,
  formatDataStatusState,
} from './statusModel';
import {
  formatEffectiveTimezone,
  formatRowEstimate,
  formatSchemaSource,
  formatSchemaVersionDisplay,
} from './tableModel';
import styles from './TablePicker.module.css';

const OVERVIEW_MAPPING_LIMIT = 3;

export interface TableBrowseStatusView {
  readonly enabled: boolean;
  readonly isPending: boolean;
  readonly isSuccess: boolean;
  readonly hasError: boolean;
  readonly statusItem: DataTableStatus | null;
  readonly hasReleaseMismatch: boolean;
  readonly emptyStatus: EmptyTableStatusResolution;
  /** 复用 evaluateTableUnusedEligibility 的统一空闲判定，确认空闲时合并概览状态并收起空挂接行。 */
  readonly confirmedUnused: boolean;
  readonly onRetry: () => void;
}

export interface TableContextOverviewProps {
  mode: 'browse' | 'select';
  detail: DataTableDetail;
  profile: DataProfile | null;
  mappings: DataMappings | null;
  mappingsLoading: boolean;
  mappingsError: unknown;
  browseStatus: TableBrowseStatusView;
  highlightedDefinitionId: string | null;
  openingDefinitionId?: string | null;
  onOpenMappingDefinition?: (mapping: TableMapping) => void;
  onToggleHighlightDefinition: (mapping: TableMapping) => void;
  onRetryMappings: () => void;
  onOpenMappingsTab: () => void;
}

/**
 * 紧凑呈现数据表首屏上下文，避免将首批列结构推远：
 * - 第一行并排呈现估算行数、最近同步时间、本体可读状态及“更多属性”展开入口；
 * - 第二行以单行可点击项呈现可见发布定义及引用列数，支持对照/取消对照，不铺开技术列名、不泄露隐藏分组详情。
 */
export function TableContextOverview({
  mode,
  detail,
  profile,
  mappings,
  mappingsLoading,
  mappingsError,
  browseStatus,
  highlightedDefinitionId,
  openingDefinitionId = null,
  onOpenMappingDefinition,
  onToggleHighlightDefinition,
  onRetryMappings,
  onOpenMappingsTab,
}: TableContextOverviewProps): ReactElement {
  const { table } = detail;
  const moreMetaId = useId();
  const [moreMetaOpen, setMoreMetaOpen] = useState(false);

  useEffect(() => {
    setMoreMetaOpen(false);
  }, [table.id]);

  const schemaDisplay = formatSchemaVersionDisplay(table.schemaId, detail.schemaSource);
  const hasMappingsError = Boolean(mappingsError && !shouldIgnoreReadError(mappingsError));

  const {
    enabled: isBrowseListed,
    isPending: statusPending,
    isSuccess: statusSucceeded,
    hasError: hasStatusError,
    statusItem,
    hasReleaseMismatch,
    emptyStatus: emptyStatusResolution,
    confirmedUnused,
    onRetry: onRetryStatus,
  } = browseStatus;

  const isConfirmedIdleBrowse = mode === 'browse' && confirmedUnused;
  const browseStatusPending = isBrowseListed && statusPending;
  const canAssertUnusedInAttachment = isBrowseListed
    ? Boolean(
        statusSucceeded &&
          !hasReleaseMismatch &&
          !statusItem &&
          emptyStatusResolution.kind === 'unused',
      )
    : !table.inUse;

  // 完整主分支快照号统一收在“更多属性”中，避免首屏重复长数字
  const fullMainSnapshot = table.snapshotId?.trim() || null;
  const profileSnapshot = profile?.snapshotId?.trim() || null;
  const showDifferentProfileSnapshot = Boolean(
    profileSnapshot && fullMainSnapshot && profileSnapshot !== fullMainSnapshot,
  );

  const visibleMappings = mappings?.available ? mappings.items.slice(0, OVERVIEW_MAPPING_LIMIT) : [];
  const remainingMappingCount =
    mappings?.available && mappings.items.length > OVERVIEW_MAPPING_LIMIT
      ? mappings.items.length - OVERVIEW_MAPPING_LIMIT
      : 0;

  return (
    <div className={styles.overviewWrap} data-testid="table-context-overview">
      <div className={styles.factsStrip} aria-label="来源与读取摘要">
        <div className={styles.factsInlineGroup}>
          <span className={styles.factInlineValue}>{formatRowEstimate(table.estimatedRows)}</span>
          <span className={styles.factInlineSep} aria-hidden="true">·</span>
          <span className={styles.factInlineItem}>
            <span className={styles.factInlineLabel}>同步</span>
            <time dateTime={table.syncedAt}>{formatDateTime(table.syncedAt)}</time>
          </span>

          {mode === 'browse' && (
            <>
              <span className={styles.factInlineSep} aria-hidden="true">·</span>
              {isConfirmedIdleBrowse ? (
                <span
                  className={styles.factInlineStatus}
                  data-testid="overview-read-status"
                  data-empty-status-kind="unused"
                >
                  <StatusDot tone="idle" label="当前未占用" className={styles.compactDot} />
                </span>
              ) : (
                <span className={styles.factInlineStatus} data-testid="overview-read-status">
                  <span className={styles.factInlineLabel}>可读版</span>
                  {table.status !== 'listed' ? (
                    <span className={styles.mutedValue}>{emptyStatusResolution.compactText}</span>
                  ) : statusPending ? (
                    <span className={styles.mutedValue}>加载中…</span>
                  ) : hasStatusError ? (
                    <span className={styles.kvInlineAction}>
                      <span className={styles.mutedValue}>状态读取失败</span>
                      <button
                        type="button"
                        className={styles.inlineLinkBtn}
                        onClick={onRetryStatus}
                      >
                        重试
                      </button>
                    </span>
                  ) : statusItem ? (
                    <span className={styles.kvStatusCluster}>
                      <StatusDot
                        tone={formatDataStatusState(statusItem.state, statusItem.stale).tone}
                        label={formatDataStatusState(statusItem.state, statusItem.stale).label}
                        className={styles.compactDot}
                      />
                      {statusItem.stale === true && (
                        <StatusDot tone="warn" label="数据陈旧" className={styles.compactDot} />
                      )}
                      {statusItem.empty === true && (
                        <span className={styles.kvTimeNote}>已验证空表</span>
                      )}
                      {statusItem.snapshotId && statusItem.snapshotAt && (
                        <time className={styles.kvTimeNote} dateTime={statusItem.snapshotAt}>
                          {formatDateTime(statusItem.snapshotAt)}
                        </time>
                      )}
                    </span>
                  ) : (
                    <span
                      className={styles.mutedValue}
                      data-empty-status-kind={emptyStatusResolution.kind}
                    >
                      {emptyStatusResolution.compactText}
                    </span>
                  )}
                </span>
              )}
            </>
          )}
        </div>

        <button
          type="button"
          className={styles.moreMetaToggle}
          aria-expanded={moreMetaOpen}
          aria-controls={moreMetaId}
          onClick={() => setMoreMetaOpen((prev) => !prev)}
        >
          {moreMetaOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
          <span>更多属性</span>
        </button>
      </div>

      {!isConfirmedIdleBrowse && (
        <div className={styles.attachmentStrip} aria-label="本体挂接">
          <span className={styles.factInlineLabel}>挂接</span>
          {hasReleaseMismatch ? (
            <span className={styles.factInlineItem} data-attachment-state="release-mismatch">
              <StatusDot tone="idle" label="待确认" className={styles.compactDot} />
            </span>
          ) : mappingsLoading ? (
            <span className={styles.mutedValue} role="status">
              正在查询发布依赖…
            </span>
          ) : hasMappingsError ? (
            <span className={styles.kvInlineAction}>
              <span className={styles.mutedValue}>发布依赖查询失败</span>
              <button type="button" className={styles.inlineLinkBtn} onClick={onRetryMappings}>
                重试
              </button>
            </span>
          ) : !mappings || !mappings.available ? (
            <StatusDot tone="idle" label="依赖暂不可查" className={styles.compactDot} />
          ) : mappings.items.length === 0 && !mappings.hidden ? (
            table.inUse ? (
              <StatusDot tone="idle" label="已被使用" className={styles.compactDot} />
            ) : browseStatusPending ? (
              <span className={styles.mutedValue} role="status">
                正在确认状态…
              </span>
            ) : canAssertUnusedInAttachment ? (
              <StatusDot tone="idle" label="当前未占用" className={styles.compactDot} />
            ) : (
              <span className={styles.factInlineItem} data-attachment-state="indeterminate">
                <StatusDot tone="idle" label="待确认" className={styles.compactDot} />
              </span>
            )
          ) : (
            <div className={styles.attachmentItems}>
              {visibleMappings.map((item) => {
                const isHighlighted = highlightedDefinitionId === item.definitionId;
                const canHighlight = item.columns.length > 0;
                const isOpening = openingDefinitionId === item.definitionId;

                if (mode === 'browse' && onOpenMappingDefinition) {
                  return (
                    <span
                      key={item.definitionId}
                      className={cx(
                        styles.attachmentChipSplit,
                        isHighlighted && styles.attachmentChipSplitActive,
                      )}
                    >
                      <button
                        type="button"
                        className={styles.attachmentChipOpenBtn}
                        disabled={Boolean(openingDefinitionId)}
                        title={`打开「${item.name}」详情`}
                        data-testid={`table-mapping-open-${item.definitionId}`}
                        onClick={() => onOpenMappingDefinition(item)}
                      >
                        <span className={styles.attachmentChipNameLink}>{item.name}</span>
                        <span className={styles.attachmentChipSep} aria-hidden="true">·</span>
                        <span className={styles.attachmentChipCount}>
                          {isOpening ? '打开中…' : `${item.columns.length} 列`}
                        </span>
                      </button>
                      {canHighlight && (
                        <button
                          type="button"
                          className={styles.attachmentChipToggleBtn}
                          aria-pressed={isHighlighted}
                          title={
                            isHighlighted
                              ? `点击取消对照「${item.name}」引用的 ${item.columns.length} 列`
                              : `点击在下方列结构中对照「${item.name}」引用的 ${item.columns.length} 列`
                          }
                          data-testid={`table-mapping-highlight-${item.definitionId}`}
                          onClick={() => onToggleHighlightDefinition(item)}
                        >
                          {isHighlighted ? '取消对照' : '对照列'}
                        </button>
                      )}
                    </span>
                  );
                }

                if (!canHighlight) {
                  return (
                    <span key={item.definitionId} className={styles.attachmentChipStatic}>
                      <span className={styles.attachmentChipName}>{item.name}</span>
                      <span className={styles.attachmentChipSep} aria-hidden="true">·</span>
                      <span className={styles.attachmentChipCount}>0 列</span>
                    </span>
                  );
                }
                return (
                  <button
                    key={item.definitionId}
                    type="button"
                    aria-pressed={isHighlighted}
                    title={
                      isHighlighted
                        ? `点击取消对照「${item.name}」引用的 ${item.columns.length} 列`
                        : `点击在下方列结构中对照「${item.name}」引用的 ${item.columns.length} 列`
                    }
                    className={cx(
                      styles.attachmentChipBtn,
                      isHighlighted && styles.attachmentChipBtnActive,
                    )}
                    onClick={() => onToggleHighlightDefinition(item)}
                  >
                    <span className={styles.attachmentChipName}>{item.name}</span>
                    <span className={styles.attachmentChipSep} aria-hidden="true">·</span>
                    <span className={styles.attachmentChipCount}>{item.columns.length} 列</span>
                    <span className={styles.attachmentChipAction}>
                      {isHighlighted ? '取消对照' : '对照列'}
                    </span>
                  </button>
                );
              })}

              {remainingMappingCount > 0 && (
                <button
                  type="button"
                  className={styles.inlineLinkBtn}
                  onClick={onOpenMappingsTab}
                >
                  其余 {remainingMappingCount} 项
                </button>
              )}

              {mappings.hidden && (
                <span className={styles.factInlineItem} data-mappings-hidden="true">
                  <StatusDot tone="info" label="已被其他分组使用" className={styles.compactDot} />
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {moreMetaOpen && (
        <dl id={moreMetaId} className={styles.moreMetaGrid} aria-label="表补充属性">
          <div className={styles.metaItem}>
            <dt className={styles.metaTerm}>结构版本</dt>
            <dd className={styles.metaValue}>
              <code className={styles.monoInline} title={schemaDisplay.fullText || undefined}>
                {schemaDisplay.shortText}
              </code>
              <span className={styles.metaSub}>（{formatSchemaSource(detail.schemaSource)}）</span>
            </dd>
          </div>
          {schemaDisplay.isTruncated && (
            <div className={styles.metaItem}>
              <dt className={styles.metaTerm}>完整结构版本</dt>
              <dd className={styles.metaValue}>
                <code className={styles.monoInline}>{schemaDisplay.fullText}</code>
              </dd>
            </div>
          )}
          <div className={styles.metaItem}>
            <dt className={styles.metaTerm}>源端时区</dt>
            <dd className={styles.metaValue}>{formatEffectiveTimezone(detail)}</dd>
          </div>
          <div className={styles.metaItem}>
            <dt className={styles.metaTerm}>主分支快照</dt>
            <dd className={styles.metaValue}>
              {fullMainSnapshot ? (
                <code className={styles.monoInline}>{fullMainSnapshot}</code>
              ) : (
                <span className={styles.mutedValue}>暂无快照</span>
              )}
            </dd>
          </div>
          {showDifferentProfileSnapshot && profileSnapshot && (
            <div className={styles.metaItem}>
              <dt className={styles.metaTerm}>样本统计快照</dt>
              <dd className={styles.metaValue}>
                <code className={styles.monoInline}>{profileSnapshot}</code>
              </dd>
            </div>
          )}
          {table.tableUuid && (
            <div className={styles.metaItem}>
              <dt className={styles.metaTerm}>表 UUID</dt>
              <dd className={styles.metaValue}>
                <code className={styles.monoInline}>{table.tableUuid}</code>
              </dd>
            </div>
          )}
          {detail.formatVersion !== null && detail.formatVersion !== undefined && (
            <div className={styles.metaItem}>
              <dt className={styles.metaTerm}>格式版本</dt>
              <dd className={styles.metaValue}>v{detail.formatVersion}</dd>
            </div>
          )}
          {detail.partition.length > 0 && (
            <div className={styles.metaItem}>
              <dt className={styles.metaTerm}>分区列</dt>
              <dd className={styles.metaValue}>
                <code className={styles.monoInline}>{detail.partition.join(', ')}</code>
              </dd>
            </div>
          )}
        </dl>
      )}
    </div>
  );
}
