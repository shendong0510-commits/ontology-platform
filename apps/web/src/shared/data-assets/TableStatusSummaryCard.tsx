// 可组合数据状态卡片：首屏明确回答“读的哪版、业务覆盖到何时、新数据没进来怎么办”，诊断与长快照号按需展开。
import type { ReactElement, ReactNode } from 'react';
import { formatDateTime, type UiErrorInfo } from '../api/accessApi';
import type { DataTableStatus } from '../api/dataStatus';
import { Button } from '../ui/Button';
import { cx } from '../ui/cx';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import { StatusDot } from '../ui/StatusDot';
import styles from './DataStatusShared.module.css';
import {
  formatCheckState,
  formatCoverageLagSummary,
  formatDataStatusState,
  summarizeStatusGuidance,
} from './statusModel';
import { isTableJobInFlight, type TableJobTrackerState } from './useDataTableJobTracker';

export interface TableStatusSummaryCardProps {
  status: DataTableStatus | null;
  variant?: 'detail' | 'embedded' | 'object-source';
  /** 如对象详情中的“主表”“扩展表 · 键 key_id”。 */
  sourceRoleLabel?: string;
  tableTitle?: string;
  tableSubtitle?: string;
  recheckJobState?: TableJobTrackerState | null;
  recheckError?: UiErrorInfo | null;
  onRecheck?: () => void;
  onClearRecheckState?: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  onOpenTable?: () => void;
  missingStatusBadgeLabel?: string;
  notInReleaseMessage?: string | null;
  snapshotsSlot?: ReactNode;
  adminToolsSlot?: ReactNode;
}

/**
 * 渲染单张表的发布核验状态、业务覆盖与恢复操作。
 * 严格区分实际快照提交时间（snapshotAt / latestAt）与业务覆盖时刻（coveredUntil），不在成功态堆叠冗余说明。
 */
export function TableStatusSummaryCard({
  status,
  variant = 'detail',
  sourceRoleLabel,
  tableTitle,
  tableSubtitle,
  recheckJobState = null,
  recheckError = null,
  onRecheck,
  onClearRecheckState,
  onRefresh,
  refreshing = false,
  onOpenTable,
  missingStatusBadgeLabel = '未纳入发布核验',
  notInReleaseMessage = '当前发布未使用此表。',
  snapshotsSlot,
  adminToolsSlot,
}: TableStatusSummaryCardProps): ReactElement {
  const bordered = variant === 'object-source';

  if (!status) {
    const showTopRow = Boolean(tableTitle || sourceRoleLabel || onRefresh || onOpenTable);
    const trimmedMessage = notInReleaseMessage?.trim() || null;
    const showMessageBox = Boolean(trimmedMessage || !showTopRow);

    return (
      <div
        className={cx(styles.statusCard, bordered && styles.statusCardBordered)}
        data-testid="table-status-card"
        data-status-state="unused"
      >
        {showTopRow && (
          <div className={styles.statusTopRow}>
            <div className={styles.statusHeadingGroup}>
              <div className={styles.statusTitleLine}>
                {sourceRoleLabel && <span className={styles.rolePill}>{sourceRoleLabel}</span>}
                {tableTitle && <h4 className={styles.statusTitle}>{tableTitle}</h4>}
                <StatusDot tone="idle" label={missingStatusBadgeLabel} />
              </div>
              {tableSubtitle && <p className={styles.statusSubtitle}>{tableSubtitle}</p>}
            </div>
            {(onRefresh || onOpenTable) && (
              <div className={styles.statusActions}>
                {onRefresh && (
                  <Button
                    kind="ghost"
                    size="sm"
                    icon={IconRefresh}
                    loading={refreshing}
                    onClick={onRefresh}
                  >
                    刷新
                  </Button>
                )}
                {onOpenTable && (
                  <Button kind="ghost" size="sm" onClick={onOpenTable}>
                    查看数据表
                  </Button>
                )}
              </div>
            )}
          </div>
        )}

        {showMessageBox && (
          <div className={styles.notInReleaseBox}>
            {!showTopRow && (
              <StatusDot
                tone="idle"
                label={missingStatusBadgeLabel}
                className={styles.compactDot}
              />
            )}
            {trimmedMessage && <p className={styles.notInReleaseText}>{trimmedMessage}</p>}
          </div>
        )}

        {adminToolsSlot}
      </div>
    );
  }

  const stateDisplay = formatDataStatusState(status.state, status.stale);
  const latestCheckDisplay = formatCheckState(status.latestResult);
  const guidance = summarizeStatusGuidance(status);
  const rechecking = isTableJobInFlight(recheckJobState);
  const sameAsLatest =
    Boolean(status.snapshotId) &&
    Boolean(status.latestSnapshotId) &&
    status.snapshotId === status.latestSnapshotId;
  const showLatestFact =
    status.state !== 'ok' || !sameAsLatest || status.latestResult !== 'verified';
  const showRecheckButton = Boolean(status.canRecheck && onRecheck);
  const coverageReason = status.coverageReason?.trim() || null;

  return (
    <div
      className={cx(styles.statusCard, bordered && styles.statusCardBordered)}
      data-testid="table-status-card"
      data-table-id={status.tableId}
      data-status-state={status.state}
    >
      <div className={styles.statusTopRow}>
        <div className={styles.statusHeadingGroup}>
          <div className={styles.statusTitleLine}>
            {sourceRoleLabel && <span className={styles.rolePill}>{sourceRoleLabel}</span>}
            {tableTitle && <h4 className={styles.statusTitle}>{tableTitle}</h4>}
            <StatusDot tone={stateDisplay.tone} label={stateDisplay.label} />
            {status.snapshotId && status.empty === true && (
              <span className={styles.emptyVerifiedPill} data-testid="table-verified-empty">
                已验证空表
              </span>
            )}
            {status.stale === true && (
              <StatusDot tone="warn" label="数据陈旧" className={styles.compactDot} />
            )}
          </div>
          <p className={styles.statusMetaLine}>
            {tableSubtitle && (
              <>
                <span>{tableSubtitle}</span>
                <span aria-hidden="true"> · </span>
              </>
            )}
            <span>
              最近检查：
              {status.checkedAt ? (
                <time dateTime={status.checkedAt}>{formatDateTime(status.checkedAt)}</time>
              ) : (
                '尚未检查'
              )}
            </span>
          </p>
        </div>

        {(showRecheckButton || onRefresh || onOpenTable) && (
          <div className={styles.statusActions}>
            {showRecheckButton && (
              <Button
                kind="secondary"
                size="sm"
                icon={IconRefresh}
                loading={rechecking}
                disabled={rechecking}
                onClick={onRecheck}
              >
                {rechecking ? '检查中…' : '重新检查'}
              </Button>
            )}
            {onRefresh && (
              <Button
                kind="ghost"
                size="sm"
                icon={IconRefresh}
                loading={refreshing}
                onClick={onRefresh}
              >
                刷新
              </Button>
            )}
            {onOpenTable && (
              <Button kind="ghost" size="sm" onClick={onOpenTable}>
                查看数据表
              </Button>
            )}
          </div>
        )}
      </div>

      {recheckJobState && (
        <div role="status" className={styles.jobStatusStrip} data-testid="recheck-job-status">
          <StatusDot
            tone={
              rechecking
                ? 'info'
                : recheckJobState.phase === 'superseded' || recheckJobState.phase === 'timeout'
                  ? 'warn'
                  : 'bad'
            }
            label={recheckJobState.message}
          />
          {!rechecking && onClearRecheckState && (
            <Button kind="ghost" size="sm" onClick={onClearRecheckState}>
              知道了
            </Button>
          )}
        </div>
      )}

      {recheckError && (
        <ErrorNotice
          message={recheckError.message}
          requestId={recheckError.requestId ?? undefined}
          action={
            showRecheckButton && !rechecking ? (
              <Button kind="secondary" size="sm" onClick={onRecheck}>
                重试
              </Button>
            ) : undefined
          }
        />
      )}

      {guidance && (
        <div
          role="note"
          className={cx(
            styles.guidanceBanner,
            guidance.tone === 'bad' && styles.guidanceBannerBad,
            guidance.tone === 'info' && styles.guidanceBannerInfo,
          )}
          data-testid="status-guidance-banner"
        >
          {guidance.reason && <p className={styles.guidanceReason}>{guidance.reason}</p>}
          {guidance.nextStep && <p className={styles.guidanceNextStep}>{guidance.nextStep}</p>}
        </div>
      )}

      <dl className={styles.factsGrid} aria-label="读取版与业务覆盖摘要">
        <div className={styles.factItem}>
          <dt className={styles.factTerm}>读取版提交时间</dt>
          <dd
            className={cx(styles.factValue, !status.snapshotId && styles.factValueMuted)}
            data-testid="status-reading-snapshot"
          >
            {status.snapshotId ? (
              <span>
                {status.snapshotAt ? formatDateTime(status.snapshotAt) : '提交时间未知'}
              </span>
            ) : (
              <span>暂无可读快照</span>
            )}
          </dd>
        </div>

        {showLatestFact && (
          <div className={styles.factItem}>
            <dt className={styles.factTerm}>最新版提交时间</dt>
            <dd
              className={cx(
                styles.factValue,
                !status.latestSnapshotId && styles.factValueMuted,
              )}
              data-testid="status-latest-snapshot"
            >
              {status.latestSnapshotId ? (
                <>
                  <span>
                    {status.latestAt ? formatDateTime(status.latestAt) : '提交时间未知'}
                  </span>
                  <span className={styles.factSubRow}>
                    <StatusDot
                      tone={latestCheckDisplay.tone}
                      label={latestCheckDisplay.label}
                      className={styles.compactDot}
                    />
                  </span>
                </>
              ) : (
                <span>暂无快照</span>
              )}
            </dd>
          </div>
        )}

        <div className={styles.factItem}>
          <dt className={styles.factTerm}>业务覆盖至</dt>
          <dd
            className={cx(styles.factValue, !status.coveredUntil && styles.factValueMuted)}
            data-testid="status-covered-until"
          >
            {status.coveredUntil ? (
              <>
                <span>{formatDateTime(status.coveredUntil)}</span>
                <span className={styles.factSub}>
                  {formatCoverageLagSummary(status)}
                </span>
              </>
            ) : (
              <>
                <span>覆盖时间未知</span>
                {coverageReason && <span className={styles.factSub}>{coverageReason}</span>}
              </>
            )}
          </dd>
        </div>
      </dl>

      <details key={status.tableId} className={styles.disclosureBlock}>
        <summary className={styles.disclosureSummary}>快照号与核验诊断</summary>
        <dl className={styles.diagGrid} aria-label="快照号与水位声明诊断">
          <div className={styles.diagItem}>
            <dt className={styles.diagTerm}>当前读取快照号</dt>
            <dd className={styles.diagValue}>
              {status.snapshotId ? (
                <code className={styles.monoCode}>{status.snapshotId}</code>
              ) : (
                '暂无'
              )}
            </dd>
          </div>

          {!sameAsLatest && (
            <div className={styles.diagItem}>
              <dt className={styles.diagTerm}>最新主分支快照号</dt>
              <dd className={styles.diagValue}>
                {status.latestSnapshotId ? (
                  <code className={styles.monoCode}>{status.latestSnapshotId}</code>
                ) : (
                  '暂无'
                )}
              </dd>
            </div>
          )}

          <div className={styles.diagItem}>
            <dt className={styles.diagTerm}>最新快照核验结果</dt>
            <dd className={styles.diagValue}>{latestCheckDisplay.label}</dd>
          </div>

          <div className={styles.diagItem}>
            <dt className={styles.diagTerm}>水位声明时间</dt>
            <dd className={styles.diagValue}>
              {status.declaredAt ? formatDateTime(status.declaredAt) : '—'}
            </dd>
          </div>

          <div className={styles.diagItem}>
            <dt className={styles.diagTerm}>陈旧阈值</dt>
            <dd className={styles.diagValue}>{status.staleAfterMinutes} 分钟</dd>
          </div>

          {status.coveredUntil && coverageReason && (
            <div className={styles.diagItem}>
              <dt className={styles.diagTerm}>覆盖说明</dt>
              <dd className={styles.diagValue}>{coverageReason}</dd>
            </div>
          )}
        </dl>
      </details>

      {snapshotsSlot}
      {adminToolsSlot}
    </div>
  );
}
