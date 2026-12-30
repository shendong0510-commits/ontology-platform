// 管理员精确计数区块（仅数据资产页使用）：严格对齐当前已验证快照号，明确展示物理行数，绝不与估算行数混用。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect } from 'react';
import {
  formatDateTime,
  shouldIgnoreReadError,
  toUiError,
  type UiErrorInfo,
} from '../api/accessApi';
import {
  buildDataExactCountQueryKey,
  type DataExactCount,
  getDataExactCount,
} from '../api/dataStatus';
import type { QueryKeyScope, RequestClient } from '../api/requests';
import { Button } from '../ui/Button';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import { StatusDot } from '../ui/StatusDot';
import styles from './DataStatusShared.module.css';
import { formatBigIntCount } from './statusModel';
import { isTableJobInFlight, type TableJobTrackerState } from './useDataTableJobTracker';

export interface TableExactCountSectionProps {
  tableId: string;
  tableRevision: number;
  tableEtag?: string;
  /** 当前发布中该表正在读取的已验证快照号；无已验证快照时禁止发起精确计数。 */
  verifiedSnapshotId: string | null;
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  jobState: TableJobTrackerState | null;
  actionError: UiErrorInfo | null;
  onStartExactCount: (args: {
    tableId: string;
    revision: number;
    etag?: string;
  }) => void;
  onTrackJob: (tableId: string, jobId: string) => void;
  onClearJobState: (tableId: string) => void;
}

/** 渲染管理员专属的已验证快照精确物理行数计数区，仅在数据资产视图中挂载。 */
export function TableExactCountSection({
  tableId,
  tableRevision,
  tableEtag,
  verifiedSnapshotId,
  requestClient,
  queryScope,
  jobState,
  actionError,
  onStartExactCount,
  onTrackJob,
  onClearJobState,
}: TableExactCountSectionProps): ReactElement {
  const normalizedVerifiedId = verifiedSnapshotId?.trim() || null;

  const exactCountQuery = useQuery<DataExactCount>({
    queryKey: buildDataExactCountQueryKey(queryScope, tableId, normalizedVerifiedId),
    enabled: Boolean(tableId && normalizedVerifiedId),
    refetchOnMount: 'always',
    queryFn: ({ signal }) => getDataExactCount(requestClient, tableId, signal),
  });

  const queryError =
    normalizedVerifiedId &&
    exactCountQuery.error &&
    !shouldIgnoreReadError(exactCountQuery.error)
      ? toUiError(exactCountQuery.error, '无法读取精确计数状态，请稍后重试。')
      : null;

  const serverData =
    normalizedVerifiedId && exactCountQuery.isSuccess ? (exactCountQuery.data ?? null) : null;

  useEffect(() => {
    if (
      normalizedVerifiedId &&
      serverData &&
      (serverData.state === 'queued' || serverData.state === 'running') &&
      serverData.jobId
    ) {
      onTrackJob(tableId, serverData.jobId);
    }
  }, [normalizedVerifiedId, onTrackJob, serverData, tableId]);

  const isRunning =
    isTableJobInFlight(jobState) ||
    serverData?.state === 'queued' ||
    serverData?.state === 'running';

  const normalizedCountSnapshotId = serverData?.snapshotId?.trim() || null;
  const matchesCurrentVerifiedSnapshot = Boolean(
    normalizedVerifiedId &&
      serverData?.state === 'succeeded' &&
      normalizedCountSnapshotId === normalizedVerifiedId &&
      serverData.rows !== undefined &&
      serverData.rows.trim() !== '',
  );
  const belongsToOlderSnapshot = Boolean(
    normalizedVerifiedId &&
      serverData?.state === 'succeeded' &&
      normalizedCountSnapshotId &&
      normalizedCountSnapshotId !== normalizedVerifiedId,
  );

  const canTrigger = Boolean(normalizedVerifiedId) && !isRunning;

  return (
    <section
      aria-label="精确物理行数计数"
      className={styles.adminToolSection}
      data-testid="table-exact-count-section"
    >
      <div className={styles.adminToolHeader}>
        <h5 className={styles.adminToolTitle}>物理行数</h5>
        <Button
          kind="secondary"
          size="sm"
          loading={isRunning}
          disabled={!canTrigger}
          onClick={() => {
            onStartExactCount({
              tableId,
              revision: tableRevision,
              etag: tableEtag,
            });
          }}
        >
          {isRunning ? '计数中…' : matchesCurrentVerifiedSnapshot ? '重新计数' : '精确计数'}
        </Button>
      </div>

      {jobState && (
        <div role="status" className={styles.jobStatusStrip}>
          <StatusDot
            tone={
              isTableJobInFlight(jobState)
                ? 'info'
                : jobState.phase === 'superseded' || jobState.phase === 'timeout'
                  ? 'warn'
                  : 'bad'
            }
            label={jobState.message}
          />
          {!isTableJobInFlight(jobState) && (
            <Button
              kind="ghost"
              size="sm"
              onClick={() => onClearJobState(tableId)}
            >
              知道了
            </Button>
          )}
        </div>
      )}

      {actionError && (
        <ErrorNotice
          message={actionError.message}
          requestId={actionError.requestId ?? undefined}
        />
      )}

      {!normalizedVerifiedId ? (
        <p className={styles.mutedText}>暂无已验证快照</p>
      ) : exactCountQuery.isPending || (!exactCountQuery.isSuccess && exactCountQuery.isFetching) ? (
        <p role="status" className={styles.mutedText}>
          读取中…
        </p>
      ) : queryError || !exactCountQuery.isSuccess ? (
        <ErrorNotice
          message={queryError?.message ?? '无法读取精确计数状态，请稍后重试。'}
          requestId={queryError?.requestId ?? undefined}
          action={
            <Button
              kind="secondary"
              size="sm"
              icon={IconRefresh}
              onClick={() => {
                void exactCountQuery.refetch();
              }}
            >
              重试
            </Button>
          }
        />
      ) : matchesCurrentVerifiedSnapshot && serverData ? (
        <div className={styles.exactCountValueRow} data-testid="table-exact-count-value">
          <span className={styles.exactCountNumber}>
            {formatBigIntCount(serverData.rows)} 行
          </span>
          {serverData.countedAt && (
            <span className={styles.fieldHint}>
              计数于 {formatDateTime(serverData.countedAt)}
            </span>
          )}
        </div>
      ) : belongsToOlderSnapshot ? (
        <p className={styles.mutedText}>上次计数属于较早快照，可重新计数。</p>
      ) : serverData?.state === 'failed' || serverData?.state === 'manual' ? (
        <p className={styles.mutedText}>上次计数未完成，可重试。</p>
      ) : serverData?.state === 'superseded' ? (
        <p className={styles.mutedText}>快照已切换，请重新计数。</p>
      ) : isRunning ? (
        jobState ? null : (
          <p role="status" className={styles.mutedText}>
            正在计数…
          </p>
        )
      ) : (
        <p className={styles.mutedText}>未计数</p>
      )}
    </section>
  );
}
