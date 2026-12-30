// 对象只读建模详情“数据”页签面板：按 domainId 与主表/扩展表 tableId 一次批量读取当前发布状态，严禁展示物理行数或冒充对象数。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useMemo } from 'react';
import { shouldIgnoreReadError, toUiError } from '../api/accessApi';
import {
  buildDataStatusQueryKey,
  type DataStatusPage,
  listDataStatus,
  MAX_STATUS_TABLE_IDS,
} from '../api/dataStatus';
import type { TableSource } from '../api/definitions';
import type { QueryKeyScope, RequestClient } from '../api/requests';
import { Button } from '../ui/Button';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import styles from './DataStatusShared.module.css';
import { buildTableStatusIndex } from './statusModel';
import { TableSnapshotHistory } from './TableSnapshotHistory';
import { TableStatusSummaryCard } from './TableStatusSummaryCard';
import { useDataTableJobTracker } from './useDataTableJobTracker';

export interface ObjectSourceDataStatusPanelProps {
  objectKey: string;
  domainId: string;
  tableSource: TableSource;
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  onReloadPage?: () => void;
}

interface SourceTableDescriptor {
  key: string;
  tableId: string;
  roleLabel: string;
  tableTitle: string;
  tableSubtitle: string;
}

/** 一次批量读取已发布表供数对象的主表与扩展表发布核验状态、覆盖、滞后与重新检查入口。 */
export function ObjectSourceDataStatusPanel({
  objectKey,
  domainId,
  tableSource,
  requestClient,
  queryScope,
  onReloadPage,
}: ObjectSourceDataStatusPanelProps): ReactElement {
  const queryClient = useQueryClient();

  const sourceEntries = useMemo<SourceTableDescriptor[]>(() => {
    const entries: SourceTableDescriptor[] = [
      {
        key: `main:${tableSource.main.tableId}`,
        tableId: tableSource.main.tableId,
        roleLabel: '主表',
        tableTitle: tableSource.main.name,
        tableSubtitle: tableSource.main.namespace,
      },
    ];
    tableSource.extensions.forEach((ext, index) => {
      entries.push({
        key: `ext:${index}:${ext.table.tableId}`,
        tableId: ext.table.tableId,
        roleLabel: `扩展表 · 键 ${ext.key.name}`,
        tableTitle: ext.table.name,
        tableSubtitle: ext.table.namespace,
      });
    });
    return entries;
  }, [tableSource]);

  const batchTableIds = useMemo(() => {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const entry of sourceEntries) {
      if (entry.tableId && !seen.has(entry.tableId)) {
        seen.add(entry.tableId);
        ids.push(entry.tableId);
      }
    }
    return ids;
  }, [sourceEntries]);

  const batchPageSize = Math.min(batchTableIds.length, MAX_STATUS_TABLE_IDS);

  const statusQuery = useQuery<DataStatusPage>({
    queryKey: buildDataStatusQueryKey(queryScope, {
      domain: domainId,
      tableIds: batchTableIds,
      pageSize: batchPageSize,
    }),
    enabled: Boolean(domainId && batchTableIds.length > 0),
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      listDataStatus(
        requestClient,
        {
          domain: domainId,
          tableIds: batchTableIds,
          pageSize: batchPageSize,
        },
        signal,
      ),
  });

  const jobTracker = useDataTableJobTracker({
    requestClient,
    queryClient,
    queryScope,
    defaultDomainId: domainId,
    scopeExtraKey: `object-readonly:${objectKey}`,
  });

  const statusById = useMemo(
    () => buildTableStatusIndex(statusQuery.isSuccess ? statusQuery.data.items : []),
    [statusQuery.data?.items, statusQuery.isSuccess],
  );

  const parsedError =
    statusQuery.error && !shouldIgnoreReadError(statusQuery.error)
      ? toUiError(statusQuery.error, '无法读取来源表的数据状态，请稍后重试。')
      : null;

  const hasReleaseMismatch =
    statusQuery.isSuccess &&
    typeof queryScope.release === 'number' &&
    statusQuery.data.release !== queryScope.release;

  const handleReloadPage = (): void => {
    if (onReloadPage) {
      onReloadPage();
      return;
    }
    window.location.reload();
  };

  return (
    <section
      aria-label="来源表数据状态"
      className={styles.objectStatusStack}
      data-testid="object-source-data-status"
      data-object-key={objectKey}
    >
      <div className={styles.objectStatusHeader}>
        <h3 className={styles.statusTitle}>来源表数据状态</h3>
        <Button
          kind="ghost"
          size="sm"
          icon={IconRefresh}
          loading={statusQuery.isFetching && !statusQuery.isPending}
          onClick={() => {
            void statusQuery.refetch();
          }}
        >
          刷新
        </Button>
      </div>

      {statusQuery.isPending || (!statusQuery.isSuccess && statusQuery.isFetching) ? (
        <p role="status" className={styles.mutedText}>
          正在读取主表与扩展表的数据状态…
        </p>
      ) : parsedError || !statusQuery.isSuccess ? (
        <ErrorNotice
          message={parsedError?.message ?? '无法读取来源表的数据状态，请稍后重试。'}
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
      ) : hasReleaseMismatch ? (
        <div
          role="status"
          className={styles.releaseMismatchBox}
          data-testid="object-status-release-mismatch"
        >
          <p className={styles.guidanceReason}>已切换到新发布版本，当前对象定义尚未更新。</p>
          <div className={styles.releaseMismatchActions}>
            <Button
              kind="primary"
              size="sm"
              icon={IconRefresh}
              onClick={handleReloadPage}
            >
              重新加载
            </Button>
          </div>
        </div>
      ) : (
        sourceEntries.map((entry) => {
          const item = statusById.get(entry.tableId) ?? null;
          return (
            <TableStatusSummaryCard
              key={entry.key}
              status={item}
              variant="object-source"
              sourceRoleLabel={entry.roleLabel}
              tableTitle={item?.name ?? entry.tableTitle}
              tableSubtitle={item?.namespace ?? entry.tableSubtitle}
              recheckJobState={jobTracker.recheckStatesById[entry.tableId] ?? null}
              recheckError={jobTracker.recheckErrorsById[entry.tableId] ?? null}
              onRecheck={
                item?.canRecheck
                  ? () => {
                      void jobTracker.startRecheck({
                        tableId: item.tableId,
                        revision: item.revision,
                        domain: domainId,
                        tableLabel: item.name,
                        onReloadOnConflict: () => {
                          void statusQuery.refetch();
                        },
                      });
                    }
                  : undefined
              }
              onClearRecheckState={() => jobTracker.clearRecheckState(entry.tableId)}
              missingStatusBadgeLabel="无法确认状态"
              notInReleaseMessage="当前范围内无法确认读取状态。"
              snapshotsSlot={
                item ? (
                  <TableSnapshotHistory
                    tableId={entry.tableId}
                    requestClient={requestClient}
                    queryScope={queryScope}
                    domainId={domainId}
                  />
                ) : undefined
              }
            />
          );
        })
      )}
    </section>
  );
}
