// 数据连接右侧详情信息栏内容：展示状态、元数据同步与异步复测进度、逐项检测结论，管理员另见配置明细与操作入口。
import type { ReactElement } from 'react';
import {
  formatDateTime,
  shouldIgnoreReadError,
  toUiError,
  type UiErrorInfo,
} from '../../shared/api/accessApi';
import type {
  DataConnection,
  DataConnectionDetailRecord,
  MetadataService,
} from '../../shared/api/dataConnections';
import { Button } from '../../shared/ui/Button';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconRefresh } from '../../shared/ui/icons';
import { StatusDot } from '../../shared/ui/StatusDot';
import {
  canSyncConnection,
  getVisibleSyncError,
  hasConnectionReport,
  isConnectionTaskFailurePhase,
  resolveConnectionCurrentFailure,
} from './connectionModel';
import { ConnectionReportPanel } from './ConnectionReportPanel';
import styles from './DataConnectionsPage.module.css';

export type ConnectionProbePhase =
  | 'submitting'
  | 'queued'
  | 'running'
  | 'loading-detail'
  | 'superseded'
  | 'failed'
  | 'manual'
  | 'error'
  | 'timeout';

export interface ConnectionProbeState {
  phase: ConnectionProbePhase;
  jobId: string | null;
  message: string;
  requestId?: string | null;
}

export type ConnectionSyncPhase =
  | 'submitting'
  | 'queued'
  | 'running'
  | 'refreshing'
  | 'superseded'
  | 'failed'
  | 'manual'
  | 'error'
  | 'timeout';

export interface ConnectionSyncState {
  phase: ConnectionSyncPhase;
  jobId: string | null;
  message: string;
  requestId?: string | null;
}

export interface ConnectionDetailInspectorProps {
  detailRecord: DataConnectionDetailRecord | null;
  isLoading: boolean;
  error: unknown;
  isAdmin: boolean;
  metadataServices: readonly MetadataService[];
  probeState: ConnectionProbeState | null;
  syncState: ConnectionSyncState | null;
  statusMutationPending: boolean;
  actionError: UiErrorInfo | null;
  onRetryDetail: () => void;
  onBrowseTables: () => void;
  onSyncCatalog: () => void;
  onEdit: () => void;
  onReprobe: () => void;
  onRequestDisable: () => void;
  onEnable: () => void;
  onClearProbeState: () => void;
  onClearSyncState: () => void;
}

/** 判断复测是否处于已触发或正在进行的在途阶段。 */
export function isProbeInFlight(probeState: ConnectionProbeState | null): boolean {
  if (!probeState) {
    return false;
  }
  return (
    probeState.phase === 'submitting' ||
    probeState.phase === 'queued' ||
    probeState.phase === 'running' ||
    probeState.phase === 'loading-detail'
  );
}

/** 判断目录同步是否处于已触发或正在进行的在途阶段。 */
export function isSyncInFlight(syncState: ConnectionSyncState | null): boolean {
  if (!syncState) {
    return false;
  }
  return (
    syncState.phase === 'submitting' ||
    syncState.phase === 'queued' ||
    syncState.phase === 'running' ||
    syncState.phase === 'refreshing'
  );
}

function getSyncBlockedReason(connection: DataConnection): string {
  if (connection.status === 'disabled') {
    return '连接已停用，不可同步元数据。';
  }
  if (!hasConnectionReport(connection.report)) {
    return '尚无检测报告，请先重新检测后再同步元数据。';
  }
  return '上次检测未通过，不可同步元数据。';
}

/** 渲染数据连接详情：就近提供浏览表与同步元数据，非管理员仅见只读结论与同步状态，不露出敏感配置。 */
export function ConnectionDetailInspector({
  detailRecord,
  isLoading,
  error,
  isAdmin,
  metadataServices,
  probeState,
  syncState,
  statusMutationPending,
  actionError,
  onRetryDetail,
  onBrowseTables,
  onSyncCatalog,
  onEdit,
  onReprobe,
  onRequestDisable,
  onEnable,
  onClearProbeState,
  onClearSyncState,
}: ConnectionDetailInspectorProps): ReactElement {
  if (!detailRecord && isLoading) {
    return (
      <div role="status" className={styles.inspectorLoading}>
        正在读取连接详情…
      </div>
    );
  }

  if (!detailRecord && error && !shouldIgnoreReadError(error)) {
    const parsed = toUiError(error, '无法读取连接详情，请稍后重试。');
    return (
      <div className={styles.inspectorStack}>
        <ErrorNotice
          message={parsed.message}
          requestId={parsed.requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetryDetail}>
              重试
            </Button>
          }
        />
      </div>
    );
  }

  if (!detailRecord) {
    return <p className={styles.mutedNote}>请选择一条数据连接查看结论。</p>;
  }

  const connection = detailRecord.data;
  const effectiveProbeState = isAdmin ? probeState : null;
  const effectiveSyncState = isAdmin ? syncState : null;
  const effectiveActionError = isAdmin ? actionError : null;
  const visibleSyncError = getVisibleSyncError(connection, isAdmin);
  const probing = isProbeInFlight(effectiveProbeState);
  const syncing = isSyncInFlight(effectiveSyncState);
  const serverSyncActive = Boolean(connection.syncJobId);
  const canSync = canSyncConnection(connection);
  const currentFailure = resolveConnectionCurrentFailure(connection, isAdmin, {
    syncing,
    syncFailed: isConnectionTaskFailurePhase(effectiveSyncState?.phase),
    probeFailed: isConnectionTaskFailurePhase(effectiveProbeState?.phase),
  });
  const matchedMetadataService = connection.metadataService
    ? (metadataServices.find((item) => item.name === connection.metadataService) ?? null)
    : null;

  const needsInitialSync = isAdmin && connection.status === 'enabled' && canSync && !connection.syncedAt;
  const browseTablesKind =
    connection.status === 'enabled' && !needsInitialSync ? 'primary' : 'secondary';

  return (
    <div className={styles.inspectorStack} data-testid="connection-detail-inspector">
      <div className={styles.inspectorActions}>
        {needsInitialSync ? (
          <>
            <Button
              kind="primary"
              size="sm"
              icon={IconRefresh}
              loading={syncing}
              disabled={!canSync || probing || statusMutationPending}
              onClick={onSyncCatalog}
            >
              {syncing ? '同步中…' : '同步元数据'}
            </Button>
            <Button kind="secondary" size="sm" onClick={onBrowseTables}>
              浏览表
            </Button>
          </>
        ) : (
          <>
            <Button kind={browseTablesKind} size="sm" onClick={onBrowseTables}>
              浏览表
            </Button>
            {isAdmin && (
              <Button
                kind="secondary"
                size="sm"
                icon={IconRefresh}
                loading={syncing}
                disabled={!canSync || probing || statusMutationPending}
                onClick={onSyncCatalog}
              >
                {syncing ? '同步中…' : '同步元数据'}
              </Button>
            )}
          </>
        )}

        {isAdmin && (
          <>
            <Button
              kind="secondary"
              size="sm"
              icon={IconRefresh}
              loading={probing}
              disabled={syncing || statusMutationPending}
              onClick={onReprobe}
            >
              {probing ? '检测中…' : '重新检测'}
            </Button>
            <Button
              kind="secondary"
              size="sm"
              disabled={statusMutationPending}
              onClick={onEdit}
            >
              修改配置
            </Button>
            {connection.status === 'disabled' && (
              <Button
                kind="primary"
                size="sm"
                loading={statusMutationPending}
                disabled={probing || syncing}
                onClick={onEnable}
              >
                重新启用
              </Button>
            )}
          </>
        )}
      </div>

      <div role="group" aria-label="连接状态" className={styles.detailStatusStrip}>
        <div className={styles.detailStatusItem}>
          <span className={styles.checkedAtInline}>连接状态</span>
          <StatusDot
            tone={connection.status === 'enabled' ? 'info' : 'idle'}
            label={connection.status === 'enabled' ? '已启用' : '已停用'}
          />
        </div>
        {currentFailure.summaryLabel && (
          <div className={styles.detailStatusItem}>
            <span className={styles.checkedAtInline}>当前故障</span>
            <StatusDot tone="bad" label={currentFailure.summaryLabel} />
          </div>
        )}
      </div>

      {effectiveProbeState && (
        <div
          role="status"
          aria-live="polite"
          data-probe-phase={effectiveProbeState.phase}
          className={styles.probeStatusBox}
        >
          {probing ? (
            <div className={styles.probeStatusRow}>
              <StatusDot tone="info" label={effectiveProbeState.message} />
            </div>
          ) : effectiveProbeState.phase === 'superseded' ? (
            <div className={styles.probeNoticeBlock}>
              <StatusDot tone="warn" label="本次检测已被更新的配置替代" />
              <p className={styles.probeNoticeText}>{effectiveProbeState.message}</p>
              <div className={styles.probeNoticeActions}>
                <Button
                  kind="secondary"
                  size="sm"
                  icon={IconRefresh}
                  onClick={() => {
                    onClearProbeState();
                    onRetryDetail();
                  }}
                >
                  重新载入
                </Button>
              </div>
            </div>
          ) : (
            <ErrorNotice
              message={effectiveProbeState.message}
              requestId={effectiveProbeState.requestId ?? undefined}
              action={
                <Button
                  kind="secondary"
                  size="sm"
                  icon={IconRefresh}
                  onClick={() => {
                    if (effectiveProbeState.phase === 'timeout') {
                      onClearProbeState();
                      onRetryDetail();
                    } else {
                      onReprobe();
                    }
                  }}
                >
                  {effectiveProbeState.phase === 'timeout' ? '刷新详情' : '重试检测'}
                </Button>
              }
            />
          )}
        </div>
      )}

      {effectiveActionError && (
        <ErrorNotice
          message={effectiveActionError.message}
          requestId={effectiveActionError.requestId ?? undefined}
          action={
            effectiveActionError.isConflict ? (
              <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetryDetail}>
                重新载入
              </Button>
            ) : undefined
          }
        />
      )}

      <section aria-label="元数据同步状态" className={styles.syncSection}>
        <div className={styles.syncHeader}>
          <h4 className={styles.sectionTitle}>元数据同步</h4>
          <span className={styles.checkedAtInline}>
            最近同步{' '}
            {connection.syncedAt ? (
              <time className={styles.checkedAtValue} dateTime={connection.syncedAt}>
                {formatDateTime(connection.syncedAt)}
              </time>
            ) : (
              <span className={styles.mutedValue}>尚未同步</span>
            )}
          </span>
        </div>

        {effectiveSyncState ? (
          <div
            role="status"
            aria-live="polite"
            data-sync-phase={effectiveSyncState.phase}
            className={styles.probeStatusBox}
          >
            {syncing ? (
              <div className={styles.probeStatusRow}>
                <StatusDot tone="info" label={effectiveSyncState.message} />
              </div>
            ) : effectiveSyncState.phase === 'superseded' ? (
              <div className={styles.probeNoticeBlock}>
                <StatusDot tone="warn" label="同步期间连接配置已更新" />
                <p className={styles.probeNoticeText}>{effectiveSyncState.message}</p>
                <div className={styles.probeNoticeActions}>
                  <Button
                    kind="secondary"
                    size="sm"
                    icon={IconRefresh}
                    onClick={() => {
                      onClearSyncState();
                      onRetryDetail();
                    }}
                  >
                    重新载入
                  </Button>
                </div>
              </div>
            ) : (
              <ErrorNotice
                message={effectiveSyncState.message}
                requestId={effectiveSyncState.requestId ?? undefined}
                action={
                  <Button
                    kind="secondary"
                    size="sm"
                    icon={IconRefresh}
                    onClick={() => {
                      if (effectiveSyncState.phase === 'timeout' || !isAdmin || !canSync) {
                        onClearSyncState();
                        onRetryDetail();
                      } else {
                        onSyncCatalog();
                      }
                    }}
                  >
                    {effectiveSyncState.phase === 'timeout' || !isAdmin || !canSync
                      ? '刷新状态'
                      : '重试同步'}
                  </Button>
                }
              />
            )}
          </div>
        ) : serverSyncActive ? (
          <div role="status" className={styles.probeStatusRow}>
            <StatusDot tone="info" label="元数据同步中…" />
          </div>
        ) : visibleSyncError ? (
          <ErrorNotice
            message={visibleSyncError}
            action={
              isAdmin && canSync ? (
                <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onSyncCatalog}>
                  重试同步
                </Button>
              ) : undefined
            }
          />
        ) : isAdmin && !canSync ? (
          <p className={styles.mutedNote}>{getSyncBlockedReason(connection)}</p>
        ) : null}
      </section>

      <ConnectionReportPanel
        report={connection.report}
        status={connection.status}
        mode="detail"
        isAdmin={isAdmin}
        hasKnownFailure={currentFailure.hasFailure}
      />

      {isAdmin && (
        <section aria-label="连接配置" className={styles.configSection}>
          <h4 className={styles.sectionTitle}>连接配置</h4>
          <dl className={styles.configList}>
            <div className={styles.configRow}>
              <dt className={styles.configTerm}>Doris 查询地址</dt>
              <dd className={styles.configValue}>由平台部署配置提供</dd>
            </div>
            <div className={styles.configRow}>
              <dt className={styles.configTerm}>Iceberg Catalog 名</dt>
              <dd className={styles.configValue}>
                <code className={styles.monoText}>{connection.catalog}</code>
              </dd>
            </div>
            <div className={styles.configRow}>
              <dt className={styles.configTerm}>源端时区</dt>
              <dd className={styles.configValue}>
                {connection.sourceTimezone ? (
                  <code className={styles.monoText}>{connection.sourceTimezone}</code>
                ) : (
                  <span className={styles.mutedValue}>未设置</span>
                )}
              </dd>
            </div>
            <div className={styles.configRow}>
              <dt className={styles.configTerm}>命名空间范围</dt>
              <dd className={styles.configValue}>
                {connection.namespaces && connection.namespaces.length > 0 ? (
                  <ul className={styles.namespaceList}>
                    {connection.namespaces.map((namespace) => (
                      <li key={namespace} className={styles.namespaceTag}>
                        {namespace}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className={styles.mutedValue}>全部命名空间</span>
                )}
              </dd>
            </div>
            <div className={styles.configRow}>
              <dt className={styles.configTerm}>元数据服务</dt>
              <dd className={styles.configValue}>
                {connection.metadataService ? (
                  <div className={styles.metadataValueStack}>
                    <code className={styles.monoText}>{connection.metadataService}</code>
                    {matchedMetadataService?.url && (
                      <span className={styles.metadataUrl}>{matchedMetadataService.url}</span>
                    )}
                  </div>
                ) : (
                  <span className={styles.mutedValue}>未配置</span>
                )}
              </dd>
            </div>
          </dl>
        </section>
      )}

      {isAdmin && connection.status === 'enabled' && (
        <section aria-label="停用连接" className={styles.dangerSection}>
          <Button
            kind="danger"
            size="sm"
            disabled={statusMutationPending || probing || syncing}
            onClick={onRequestDisable}
          >
            停用连接
          </Button>
        </section>
      )}
    </div>
  );
}
