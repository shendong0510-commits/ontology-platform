// 数据表浏览详情内的“数据状态”面板：按需查询单表发布核验状态、快照历史，并向管理员提供精确计数与表设置摘要。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useEffect, useState } from 'react';
import { shouldIgnoreReadError, toUiError } from '../api/accessApi';
import {
  buildDataStatusQueryKey,
  type DataStatusPage,
  invalidateDataStatusQueries,
  listDataStatus,
} from '../api/dataStatus';
import {
  buildDataTableDetailQueryKey,
  type DataMappings,
  type DataTableDetailRecord,
  getDataTable,
} from '../api/dataTables';
import type { QueryKeyScope, RequestClient } from '../api/requests';
import { Button } from '../ui/Button';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import styles from './DataStatusShared.module.css';
import {
  formatWatermarkSummary,
  resolveEmptyTableStatusState,
  resolveStaleAfterMinutes,
} from './statusModel';
import { TableExactCountSection } from './TableExactCountSection';
import { formatEffectiveTimezone } from './tableModel';
import { TableSnapshotHistory } from './TableSnapshotHistory';
import { TableStatusSummaryCard } from './TableStatusSummaryCard';
import { useDataTableJobTracker } from './useDataTableJobTracker';

/** 保存水位配置后若后台补算尚未落库，仅对当前可见表执行有限次短间隔补读，切表或卸载即停。 */
const WATERMARK_SETTLE_DELAYS_MS = [800, 1200, 1500, 2000, 2500] as const;

export interface TableBrowseStatusPanelProps {
  detailRecord: DataTableDetailRecord;
  mappings?: DataMappings | null;
  mappingsLoading?: boolean;
  mappingsError?: unknown;
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
  isAdmin: boolean;
  onReloadTableDetail?: () => Promise<DataTableDetailRecord | null>;
}

/** 在数据资产“数据表”浏览详情中就地展示当前表的发布核验状态、重新检查、快照历史与管理员工具。 */
export function TableBrowseStatusPanel({
  detailRecord,
  mappings = null,
  mappingsLoading = false,
  mappingsError = null,
  requestClient,
  queryScope,
  domainId,
  isAdmin,
  onReloadTableDetail,
}: TableBrowseStatusPanelProps): ReactElement {
  const queryClient = useQueryClient();
  const detail = detailRecord.data;
  const { table } = detail;

  const statusQuery = useQuery<DataStatusPage>({
    queryKey: buildDataStatusQueryKey(queryScope, {
      domain: domainId,
      tableIds: [table.id],
    }),
    enabled: Boolean(table.id),
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      listDataStatus(
        requestClient,
        {
          domain: domainId,
          tableIds: [table.id],
        },
        signal,
      ),
  });

  const controlTableId = detail.watermark?.kind === 'control' ? detail.watermark.table : null;
  const controlTableQuery = useQuery<DataTableDetailRecord>({
    queryKey: buildDataTableDetailQueryKey(queryScope, controlTableId ?? '', domainId),
    enabled: Boolean(isAdmin && controlTableId),
    queryFn: ({ signal }) =>
      getDataTable(requestClient, controlTableId ?? '', {
        domain: domainId,
        signal,
      }),
  });

  const controlTableLabel =
    controlTableQuery.data?.data.table.id === controlTableId
      ? `${controlTableQuery.data.data.table.namespace}.${controlTableQuery.data.data.table.name}`
      : controlTableId;

  const jobTracker = useDataTableJobTracker({
    requestClient,
    queryClient,
    queryScope,
    defaultDomainId: domainId,
    activeTableId: table.id,
    scopeExtraKey: `browse-table:${table.id}`,
  });

  const statusRelease =
    statusQuery.isSuccess && typeof statusQuery.data?.release === 'number'
      ? statusQuery.data.release
      : null;
  const hasReleaseMismatch = Boolean(
    statusQuery.isSuccess &&
      typeof queryScope.release === 'number' &&
      statusRelease !== null &&
      statusRelease !== queryScope.release,
  );
  const statusItem =
    statusQuery.isSuccess && !hasReleaseMismatch
      ? (statusQuery.data.items?.find((item) => item.tableId === table.id) ?? null)
      : null;

  const hasMappingsError = Boolean(mappingsError && !shouldIgnoreReadError(mappingsError));
  const emptyStatusResolution = resolveEmptyTableStatusState({
    table,
    mappings,
    mappingsLoading,
    hasMappingsError,
    statusSucceeded: statusQuery.isSuccess,
    statusRelease,
    expectedRelease: queryScope.release,
  });

  const parsedError =
    statusQuery.error && !shouldIgnoreReadError(statusQuery.error)
      ? toUiError(statusQuery.error, '无法读取该表的发布核验状态，请稍后重试。')
      : null;

  const [settleState, setSettleState] = useState<{ key: string; attempts: number }>({
    key: '',
    attempts: 0,
  });

  const hasConfiguredWatermark = Boolean(detail.watermark && detail.watermark.kind !== 'none');
  const watermarkSettleKey = [
    table.id,
    String(table.revision),
    statusItem?.snapshotId ?? '',
    detail.watermark?.kind ?? 'none',
    detail.watermark?.kind === 'control'
      ? detail.watermark.table
      : detail.watermark?.kind === 'column'
        ? `${detail.watermark.column.fieldId ?? ''}:${detail.watermark.column.name}:${detail.watermark.column.nativeType}`
        : '',
  ].join('|');

  const settleAttempts = settleState.key === watermarkSettleKey ? settleState.attempts : 0;
  const needsWatermarkSettle = Boolean(
    statusQuery.isSuccess &&
      !statusQuery.error &&
      statusItem?.snapshotId &&
      hasConfiguredWatermark &&
      !statusItem.coveredUntil &&
      !statusItem.declaredAt,
  );

  const refetchStatus = statusQuery.refetch;
  const isStatusFetching = statusQuery.isFetching;

  useEffect(() => {
    if (
      !needsWatermarkSettle ||
      isStatusFetching ||
      settleAttempts >= WATERMARK_SETTLE_DELAYS_MS.length
    ) {
      return;
    }
    const delayMs = WATERMARK_SETTLE_DELAYS_MS[settleAttempts] ?? 1500;
    const timer = window.setTimeout(() => {
      setSettleState({ key: watermarkSettleKey, attempts: settleAttempts + 1 });
      void refetchStatus();
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [isStatusFetching, needsWatermarkSettle, refetchStatus, settleAttempts, watermarkSettleKey]);

  const handleManualRefresh = (): void => {
    setSettleState({ key: watermarkSettleKey, attempts: 0 });
    void invalidateDataStatusQueries(queryClient, queryScope, {
      tableId: table.id,
      includeSnapshots: true,
      includeExactCount: isAdmin,
    });
  };

  const settingsSummarySlot = isAdmin ? (
    <section
      aria-label="表级水位与源端时区设置"
      className={styles.adminToolSection}
      data-testid="table-settings-summary"
    >
      <div className={styles.adminToolHeader}>
        <h5 className={styles.adminToolTitle}>水位与源端时区设置</h5>
      </div>
      <dl className={styles.diagGrid}>
        <div className={styles.diagItem}>
          <dt className={styles.diagTerm}>水位来源</dt>
          <dd className={styles.diagValue}>
            {formatWatermarkSummary(detail.watermark, controlTableLabel)}
          </dd>
        </div>
        <div className={styles.diagItem}>
          <dt className={styles.diagTerm}>陈旧阈值</dt>
          <dd className={styles.diagValue}>{resolveStaleAfterMinutes(detail)} 分钟</dd>
        </div>
        <div className={styles.diagItem}>
          <dt className={styles.diagTerm}>有效源端时区</dt>
          <dd className={styles.diagValue}>{formatEffectiveTimezone(detail)}</dd>
        </div>
      </dl>
    </section>
  ) : null;

  const adminToolsSlot = isAdmin ? (
    <>
      <TableExactCountSection
        tableId={table.id}
        tableRevision={statusItem?.revision ?? table.revision}
        tableEtag={statusItem ? undefined : detailRecord.etag}
        verifiedSnapshotId={statusItem?.snapshotId ?? null}
        requestClient={requestClient}
        queryScope={queryScope}
        jobState={jobTracker.exactCountStatesById[table.id] ?? null}
        actionError={jobTracker.exactCountErrorsById[table.id] ?? null}
        onStartExactCount={(args) => {
          void jobTracker.startExactCount({
            ...args,
            onReloadOnConflict: () => {
              void statusQuery.refetch();
              void onReloadTableDetail?.();
            },
          });
        }}
        onTrackJob={jobTracker.trackExactCountJob}
        onClearJobState={jobTracker.clearExactCountState}
      />
      {settingsSummarySlot}
    </>
  ) : null;

  if (statusQuery.isPending || (!statusQuery.isSuccess && statusQuery.isFetching)) {
    return (
      <div className={styles.statusCard}>
        <p role="status" className={styles.mutedText}>
          正在读取当前发布的核验状态…
        </p>
        {settingsSummarySlot}
      </div>
    );
  }

  if (parsedError || !statusQuery.isSuccess) {
    return (
      <div className={styles.statusCard}>
        <ErrorNotice
          message={parsedError?.message ?? '无法读取该表的发布核验状态，请稍后重试。'}
          requestId={parsedError?.requestId ?? undefined}
          action={
            <Button
              kind="secondary"
              size="sm"
              icon={IconRefresh}
              onClick={() => {
                void statusQuery.refetch();
              }}
            >
              重试
            </Button>
          }
        />
        {settingsSummarySlot}
      </div>
    );
  }

  const emptyStatusBadgeLabel =
    emptyStatusResolution.kind === 'unused'
      ? '暂无可读版本'
      : emptyStatusResolution.badgeLabel;

  // 统一复用 emptyStatusResolution：确认未用与非跨发布的 indeterminate 不在徽标下重复段落，跨发布变化保留已有说明
  const emptyStatusDetailMessage: string | null =
    emptyStatusResolution.kind === 'unused'
      ? null
      : emptyStatusResolution.kind === 'indeterminate'
        ? hasReleaseMismatch
          ? emptyStatusResolution.detailMessage
          : null
        : emptyStatusResolution.detailMessage;

  return (
    <TableStatusSummaryCard
      status={statusItem}
      variant="embedded"
      recheckJobState={jobTracker.recheckStatesById[table.id] ?? null}
      recheckError={jobTracker.recheckErrorsById[table.id] ?? null}
      onRecheck={
        statusItem?.canRecheck
          ? () => {
              void jobTracker.startRecheck({
                tableId: statusItem.tableId,
                revision: statusItem.revision,
                domain: domainId,
                onReloadOnConflict: () => {
                  void statusQuery.refetch();
                  void onReloadTableDetail?.();
                },
              });
            }
          : undefined
      }
      onClearRecheckState={() => jobTracker.clearRecheckState(table.id)}
      onRefresh={handleManualRefresh}
      refreshing={statusQuery.isFetching && !statusQuery.isPending}
      missingStatusBadgeLabel={emptyStatusBadgeLabel}
      notInReleaseMessage={emptyStatusDetailMessage}
      snapshotsSlot={
        statusItem ? (
          <TableSnapshotHistory
            tableId={table.id}
            requestClient={requestClient}
            queryScope={queryScope}
            domainId={domainId}
          />
        ) : undefined
      }
      adminToolsSlot={adminToolsSlot}
    />
  );
}
