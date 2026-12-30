// 数据状态右侧详情面板：固定表头与独立滚动内容，承载核验摘要、快照历史、重查与管理员物理行数计数。
import { type ReactElement, useEffect, useRef } from 'react';
import type { UiErrorInfo } from '../../shared/api/accessApi';
import type { DataTableStatus } from '../../shared/api/dataStatus';
import type { QueryKeyScope, RequestClient } from '../../shared/api/requests';
import {
  TableExactCountSection,
  type TableJobTrackerState,
  TableSnapshotHistory,
  TableStatusSummaryCard,
} from '../../shared/data-assets';
import { Button } from '../../shared/ui/Button';
import { cx } from '../../shared/ui/cx';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconRefresh } from '../../shared/ui/icons';
import styles from './DataConnectionsPage.module.css';

export interface DataStatusDetailPaneProps {
  hidden: boolean;
  isCompact: boolean;
  isAdmin: boolean;
  selectedTableId: string | null;
  activeStatus: DataTableStatus | null;
  fallbackPending: boolean;
  fallbackError: UiErrorInfo | null;
  fallbackConfirmedNotInRelease: boolean;
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
  recheckJobState: TableJobTrackerState | null;
  recheckError: UiErrorInfo | null;
  exactCountJobState: TableJobTrackerState | null;
  exactCountError: UiErrorInfo | null;
  onBackToList: () => void;
  onRetryFallback: () => void;
  onOpenTable: (tableId: string) => void;
  onRecheck: (status: DataTableStatus) => void;
  onClearRecheckState: (tableId: string) => void;
  onStartExactCount: (args: { tableId: string; revision: number; etag?: string }) => void;
  onTrackExactCountJob: (tableId: string, jobId: string) => void;
  onClearExactCountState: (tableId: string) => void;
}

/** 渲染单张在用表的数据状态详情，切表时自动滚回顶部并按角色展示管理员工具。 */
export function DataStatusDetailPane({
  hidden,
  isCompact,
  isAdmin,
  selectedTableId,
  activeStatus,
  fallbackPending,
  fallbackError,
  fallbackConfirmedNotInRelease,
  requestClient,
  queryScope,
  domainId,
  recheckJobState,
  recheckError,
  exactCountJobState,
  exactCountError,
  onBackToList,
  onRetryFallback,
  onOpenTable,
  onRecheck,
  onClearRecheckState,
  onStartExactCount,
  onTrackExactCountJob,
  onClearExactCountState,
}: DataStatusDetailPaneProps): ReactElement {
  const detailScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (detailScrollRef.current) {
      detailScrollRef.current.scrollTop = 0;
    }
  }, [selectedTableId]);

  const compactBackRow = isCompact ? (
    <div className={styles.statusCompactBackRow}>
      <Button
        kind="ghost"
        size="sm"
        className={styles.statusBackBtn}
        onClick={onBackToList}
      >
        返回列表
      </Button>
    </div>
  ) : null;

  return (
    <section
      className={cx(styles.statusDetailPane, hidden && styles.statusPaneHidden)}
      hidden={hidden}
      aria-label="表数据状态详情"
      data-testid="data-status-detail-pane"
    >
      {!selectedTableId ? (
        <div className={styles.statusDetailIdle}>
          <p className={styles.mutedNote}>选择左侧数据表查看状态。</p>
        </div>
      ) : !activeStatus && fallbackError ? (
        <div className={styles.statusDetailBody}>
          {compactBackRow}
          <ErrorNotice
            message={fallbackError.message}
            requestId={fallbackError.requestId ?? undefined}
            action={
              <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetryFallback}>
                重试
              </Button>
            }
          />
        </div>
      ) : !activeStatus && fallbackPending ? (
        <div className={styles.statusDetailIdle} role="status">
          {compactBackRow}
          <p className={styles.mutedNote}>正在加载表数据状态…</p>
        </div>
      ) : !activeStatus && !fallbackConfirmedNotInRelease ? (
        <div className={styles.statusDetailBody}>
          {compactBackRow}
          <ErrorNotice
            message="无法读取选中表的数据状态，请稍后重试。"
            action={
              <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetryFallback}>
                重试
              </Button>
            }
          />
        </div>
      ) : !activeStatus ? (
        <div className={styles.statusDetailBody}>
          {compactBackRow}
          <TableStatusSummaryCard
            status={null}
            variant="detail"
            onOpenTable={() => onOpenTable(selectedTableId)}
            missingStatusBadgeLabel="尚未获取读取状态"
            notInReleaseMessage="当前范围内尚未获取该表的读取状态。"
          />
        </div>
      ) : (
        <>
          <header className={styles.statusDetailHeader}>
            <div className={styles.statusDetailHeading}>
              {compactBackRow}
              <p className={styles.statusDetailBreadcrumb} aria-label="来源位置">
                {isAdmin && activeStatus.catalog ? (
                  <>
                    <code className={styles.monoText}>{activeStatus.catalog}</code>
                    <span className={styles.statusBreadcrumbSep} aria-hidden="true">/</span>
                  </>
                ) : null}
                <span>{activeStatus.namespace}</span>
              </p>
              <h3 className={styles.statusDetailTitle}>{activeStatus.name}</h3>
            </div>
            <Button kind="ghost" size="sm" onClick={() => onOpenTable(activeStatus.tableId)}>
              查看数据表
            </Button>
          </header>

          <div ref={detailScrollRef} className={styles.statusDetailScroll}>
            <div className={styles.statusDetailBody}>
              <TableStatusSummaryCard
                status={activeStatus}
                variant="detail"
                recheckJobState={recheckJobState}
                recheckError={recheckError}
                onRecheck={
                  activeStatus.canRecheck ? () => onRecheck(activeStatus) : undefined
                }
                onClearRecheckState={() => onClearRecheckState(activeStatus.tableId)}
                snapshotsSlot={
                  <TableSnapshotHistory
                    tableId={activeStatus.tableId}
                    requestClient={requestClient}
                    queryScope={queryScope}
                    domainId={domainId}
                  />
                }
                adminToolsSlot={
                  isAdmin ? (
                    <TableExactCountSection
                      tableId={activeStatus.tableId}
                      tableRevision={activeStatus.revision}
                      verifiedSnapshotId={activeStatus.snapshotId}
                      requestClient={requestClient}
                      queryScope={queryScope}
                      jobState={exactCountJobState}
                      actionError={exactCountError}
                      onStartExactCount={onStartExactCount}
                      onTrackJob={onTrackExactCountJob}
                      onClearJobState={onClearExactCountState}
                    />
                  ) : undefined
                }
              />
            </div>
          </div>
        </>
      )}
    </section>
  );
}
