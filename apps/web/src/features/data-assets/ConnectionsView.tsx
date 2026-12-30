// 数据资产“连接”视图：呈现已登记连接分页列表、右侧检测结论与目录同步检查栏、两步登记向导、配置修改与启停管理。
import { useSearchParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type KeyboardEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
} from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import {
  formatDateTime,
  shouldIgnoreReadError,
  toUiError,
} from '../../shared/api/accessApi';
import {
  buildDataConnectionDetailQueryKey,
  buildDataConnectionsListQueryKey,
  buildMetadataServicesQueryKey,
  type ChangeReceipt,
  type DataConnection,
  type DataConnectionDetailRecord,
  getDataConnection,
  invalidateDataConnectionQueries,
  listDataConnections,
  listMetadataServices,
} from '../../shared/api/dataConnections';
import { invalidateDataCatalogQueries } from '../../shared/api/dataTables';
import { ApiProblemError } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { cx } from '../../shared/ui/cx';
import { Dialog } from '../../shared/ui/Dialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import {
  GData,
  IconChevronDown,
  IconPlus,
  IconRefresh,
} from '../../shared/ui/icons';
import { Menu, type MenuEntry } from '../../shared/ui/Menu';
import { StatusDot } from '../../shared/ui/StatusDot';
import { useToast } from '../../shared/ui/Toast';
import {
  ConnectionDetailInspector,
  isProbeInFlight,
  isSyncInFlight,
} from './ConnectionDetailInspector';
import {
  canSyncConnection,
  hasConnectionReport,
  isConnectionTaskFailurePhase,
  summarizeConnectionRow,
} from './connectionModel';
import {
  buildConnectionViewScopeKey,
  type ConnectionStatusFilter,
  readScopedConnectionViewState,
  type RecoverableWizardDraft,
  writeScopedConnectionViewState,
} from './connectionStateStore';
import styles from './DataConnectionsPage.module.css';
import { EditConnectionDialog } from './EditConnectionDialog';
import { RegisterConnectionDialog } from './RegisterConnectionDialog';
import { useConnectionActions } from './useConnectionActions';

const CONNECTIONS_PAGE_SIZE = 50;

const STATUS_FILTER_OPTIONS: ReadonlyArray<{
  id: ConnectionStatusFilter;
  label: string;
}> = [
  { id: 'all', label: '全部' },
  { id: 'enabled', label: '已启用' },
  { id: 'disabled', label: '已停用' },
];

export interface ConnectionsViewProps {
  onBrowseConnectionTables: (connectionId: string) => void;
}

interface ConnectionsViewContentProps extends ConnectionsViewProps {
  scopeKey: string;
}

/** 渲染单个授权与分组作用域下的数据连接管理视图，换人或切换分组时整体重建以隔离本地状态。 */
function ConnectionsViewContent({
  scopeKey,
  onBrowseConnectionTables,
}: ConnectionsViewContentProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();
  const { show } = useToast();

  const { setHeaderSlots, setInspector, queryScope, activeDomain } = workspace;
  const isAdmin = session.member.isAdmin;
  const [params, setParams] = useSearchParams();
  const activeDomainId = activeDomain?.id ?? null;

  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(
    () => params.get('connection') || readScopedConnectionViewState(queryScope).selectedConnectionId,
  );
  const [statusFilter, setStatusFilter] = useState<ConnectionStatusFilter>(
    () => readScopedConnectionViewState(queryScope).statusFilter,
  );
  const [wizardDraft, setWizardDraft] = useState<RecoverableWizardDraft | null>(() =>
    isAdmin ? readScopedConnectionViewState(queryScope).wizardDraft : null,
  );
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const [pageIndex, setPageIndex] = useState(0);

  const [registerOpen, setRegisterOpen] = useState(() => isAdmin && params.get('register') === '1');

  // 从选表向导到达时只打开登记表单或指定连接，仍由用户确认登记或同步。
  useEffect(() => {
    if (!params.has('register') && !params.has('connection')) return;
    setParams((old) => {
      const next = new URLSearchParams(old);
      next.delete('register');
      next.delete('connection');
      return next;
    }, { replace: true });
  }, [params, setParams]);
  const [editTarget, setEditTarget] = useState<DataConnectionDetailRecord | null>(null);

  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const rowRefs = useRef<Map<string, HTMLLIElement>>(new Map());

  useEffect(() => {
    return () => {
      setHeaderSlots({});
      setInspector(null);
    };
  }, [setHeaderSlots, setInspector]);

  const currentCursor = pageIndex > 0 ? cursorStack[pageIndex - 1] : undefined;
  const listStatusParam = statusFilter === 'all' ? undefined : statusFilter;

  const listQueryKey = useMemo(
    () =>
      buildDataConnectionsListQueryKey(queryScope, {
        domain: activeDomainId,
        status: listStatusParam ?? null,
        cursor: currentCursor ?? null,
        pageSize: CONNECTIONS_PAGE_SIZE,
      }),
    [activeDomainId, currentCursor, listStatusParam, queryScope],
  );

  const connectionsQuery = useQuery({
    queryKey: listQueryKey,
    queryFn: ({ signal }) =>
      listDataConnections(
        requestClient,
        {
          domain: activeDomainId,
          status: listStatusParam,
          cursor: currentCursor,
          pageSize: CONNECTIONS_PAGE_SIZE,
        },
        signal,
      ),
  });

  const detailQueryKey = useMemo(
    () =>
      buildDataConnectionDetailQueryKey(
        queryScope,
        selectedConnectionId ?? '',
        activeDomainId,
      ),
    [activeDomainId, queryScope, selectedConnectionId],
  );

  const detailQuery = useQuery({
    queryKey: detailQueryKey,
    enabled: Boolean(selectedConnectionId),
    queryFn: ({ signal }) =>
      getDataConnection(requestClient, selectedConnectionId ?? '', {
        domain: activeDomainId,
        signal,
      }),
  });

  const needsMetadataServiceUrl = Boolean(
    isAdmin && detailQuery.data?.data.metadataService,
  );
  const metadataServicesQuery = useQuery({
    queryKey: buildMetadataServicesQueryKey(queryScope),
    enabled: needsMetadataServiceUrl,
    queryFn: ({ signal }) => listMetadataServices(requestClient, signal),
  });

  const connections = connectionsQuery.data?.items ?? [];
  const nextCursor = connectionsQuery.data?.next;
  const isTrulyEmpty =
    connectionsQuery.isSuccess &&
    statusFilter === 'all' &&
    pageIndex === 0 &&
    connections.length === 0;

  const selectedSummary = useMemo(
    () =>
      selectedConnectionId
        ? (connections.find((item) => item.id === selectedConnectionId) ?? null)
        : null,
    [connections, selectedConnectionId],
  );

  const activeDetailRecord =
    detailQuery.data && detailQuery.data.data.id === selectedConnectionId
      ? detailQuery.data
      : null;

  const selectConnection = useCallback(
    (nextId: string | null) => {
      setSelectedConnectionId(nextId);
      writeScopedConnectionViewState(queryScope, { selectedConnectionId: nextId });
    },
    [queryScope],
  );

  const {
    disableTarget,
    disableError,
    disableReloading,
    statusMutationId,
    probeStatesById,
    syncStatesById,
    actionErrorsById,
    setConnectionActionError,
    setConnectionProbeState,
    setConnectionSyncState,
    refreshConnectionRecord,
    resolveLatestRecordForAction,
    handleStartReprobe,
    handleStartSync,
    trackServerSyncJob,
    handleOpenDisableConfirm,
    handleCloseDisableConfirm,
    handleReloadDisableTarget,
    handleConfirmDisable,
    handleEnableConnection,
  } = useConnectionActions({
    requestClient,
    queryClient,
    queryScope,
    scopeKey,
    activeDomainId,
    isAdmin,
    activeDetailRecord,
    onSelectConnection: selectConnection,
  });

  // 管理员打开页面或详情时，若服务端存在进行中的目录同步任务（syncJobId），自动跟踪完成并刷新表清单缓存
  useEffect(() => {
    if (!isAdmin) {
      return;
    }
    if (activeDetailRecord?.data.syncJobId) {
      trackServerSyncJob(
        activeDetailRecord.data.id,
        activeDetailRecord.data.syncJobId,
      );
    }
    for (const connection of connections) {
      if (connection.syncJobId) {
        trackServerSyncJob(connection.id, connection.syncJobId);
      }
    }
  }, [activeDetailRecord, connections, isAdmin, trackServerSyncJob]);

  const handleStatusFilterChange = useCallback(
    (nextFilter: ConnectionStatusFilter) => {
      setStatusFilter(nextFilter);
      setCursorStack([]);
      setPageIndex(0);
      writeScopedConnectionViewState(queryScope, { statusFilter: nextFilter });
    },
    [queryScope],
  );

  const handleWizardDraftChange = useCallback(
    (nextDraft: RecoverableWizardDraft | null) => {
      setWizardDraft(nextDraft);
      writeScopedConnectionViewState(queryScope, { wizardDraft: nextDraft });
    },
    [queryScope],
  );

  const openRegisterWizard = useCallback(() => {
    if (!isAdmin) {
      return;
    }
    setRegisterOpen(true);
  }, [isAdmin]);

  // 页头主操作：有连接时放页头，未有连接时仅在空状态保留唯一清晰入口
  useEffect(() => {
    setHeaderSlots({
      primaryActionSlot:
        isAdmin && !isTrulyEmpty ? (
          <Button
            kind="primary"
            icon={IconPlus}
            data-init-focus="create-connection"
            onClick={openRegisterWizard}
          >
            登记连接
          </Button>
        ) : undefined,
    });
  }, [isAdmin, isTrulyEmpty, openRegisterWizard, setHeaderSlots]);

  const handleOpenEdit = useCallback(
    async (target: DataConnection | DataConnectionDetailRecord) => {
      if (!isAdmin) {
        return;
      }
      const id = 'etag' in target ? target.data.id : target.id;
      selectConnection(id);
      const record = await resolveLatestRecordForAction(target);
      if (scopeKeyRef.current !== scopeKey) {
        return;
      }
      setEditTarget(record);
    },
    [isAdmin, resolveLatestRecordForAction, scopeKey, selectConnection],
  );

  const handleRegistered = useCallback(
    async (detail: DataConnectionDetailRecord | null, receipt: ChangeReceipt) => {
      setRegisterOpen(false);
      if (statusFilter !== 'all') {
        setStatusFilter('all');
        setCursorStack([]);
        setPageIndex(0);
        writeScopedConnectionViewState(queryScope, { statusFilter: 'all' });
      }
      selectConnection(receipt.id);

      if (detail) {
        queryClient.setQueryData(
          buildDataConnectionDetailQueryKey(queryScope, receipt.id, activeDomainId),
          detail,
        );
      }

      await invalidateDataConnectionQueries(queryClient, queryScope, {
        connectionId: receipt.id,
        includeCatalogs: true,
      });
      await invalidateDataCatalogQueries(queryClient, queryScope, {
        connectionId: receipt.id,
      });

      if (detail) {
        if (detail.data.status === 'enabled') {
          show({
            title: '数据连接已登记并启用。',
            tone: 'ok',
          });
        } else {
          show({
            title: '数据连接已登记（当前保持停用）',
            description: '服务端复测未满足启用条件，请在详情中查看未通过项原因。',
            tone: 'warn',
          });
        }
      } else {
        show({
          title: '数据连接已提交登记',
          description: '正在读取连接最新状态与检测结论。',
          tone: 'info',
        });
      }
    },
    [activeDomainId, queryClient, queryScope, selectConnection, show, statusFilter],
  );

  const handleEditSaved = useCallback(
    async (receipt: ChangeReceipt) => {
      setEditTarget(null);
      await refreshConnectionRecord(receipt.id);
      await invalidateDataConnectionQueries(queryClient, queryScope, {
        connectionId: receipt.id,
      });
      await invalidateDataCatalogQueries(queryClient, queryScope, {
        connectionId: receipt.id,
      });
      show({
        title: '连接配置已保存。',
        tone: 'ok',
      });
    },
    [queryClient, queryScope, refreshConnectionRecord, show],
  );

  const selectedProbeState =
    isAdmin && selectedConnectionId ? (probeStatesById[selectedConnectionId] ?? null) : null;
  const selectedSyncState =
    isAdmin && selectedConnectionId ? (syncStatesById[selectedConnectionId] ?? null) : null;
  const selectedActionError =
    isAdmin && selectedConnectionId ? (actionErrorsById[selectedConnectionId] ?? null) : null;
  const detailRefetch = detailQuery.refetch;
  const inspectorTitle =
    activeDetailRecord?.data.name ?? selectedSummary?.name ?? '数据连接详情';
  const inspectorDescription = isAdmin
    ? (activeDetailRecord?.data.catalog ?? selectedSummary?.catalog)
    : undefined;

  useEffect(() => {
    if (!selectedConnectionId) {
      setInspector(null);
      return;
    }

    setInspector({
      open: true,
      title: inspectorTitle,
      description: inspectorDescription,
      onOpenChange: (nextOpen) => {
        if (!nextOpen) {
          selectConnection(null);
        }
      },
      content: (
        <ConnectionDetailInspector
          detailRecord={activeDetailRecord}
          isLoading={detailQuery.isPending}
          error={detailQuery.error}
          isAdmin={isAdmin}
          metadataServices={metadataServicesQuery.data?.items ?? []}
          probeState={selectedProbeState}
          syncState={selectedSyncState}
          statusMutationPending={statusMutationId === selectedConnectionId}
          actionError={selectedActionError}
          onRetryDetail={() => {
            setConnectionActionError(selectedConnectionId, null);
            void detailRefetch();
          }}
          onBrowseTables={() => {
            onBrowseConnectionTables(selectedConnectionId);
          }}
          onSyncCatalog={() => {
            if (activeDetailRecord) {
              void handleStartSync(activeDetailRecord);
            }
          }}
          onEdit={() => {
            if (activeDetailRecord) {
              void handleOpenEdit(activeDetailRecord);
            }
          }}
          onReprobe={() => {
            if (activeDetailRecord) {
              void handleStartReprobe(activeDetailRecord);
            }
          }}
          onRequestDisable={() => {
            if (activeDetailRecord) {
              void handleOpenDisableConfirm(activeDetailRecord);
            }
          }}
          onEnable={() => {
            if (activeDetailRecord) {
              void handleEnableConnection(activeDetailRecord);
            }
          }}
          onClearProbeState={() => {
            setConnectionProbeState(selectedConnectionId, null);
          }}
          onClearSyncState={() => {
            setConnectionSyncState(selectedConnectionId, null);
          }}
        />
      ),
    });
  }, [
    activeDetailRecord,
    detailQuery.error,
    detailQuery.isPending,
    detailRefetch,
    handleEnableConnection,
    handleOpenDisableConfirm,
    handleOpenEdit,
    handleStartReprobe,
    handleStartSync,
    inspectorDescription,
    inspectorTitle,
    isAdmin,
    metadataServicesQuery.data?.items,
    onBrowseConnectionTables,
    selectConnection,
    selectedActionError,
    selectedConnectionId,
    selectedProbeState,
    selectedSyncState,
    setConnectionActionError,
    setConnectionProbeState,
    setConnectionSyncState,
    setInspector,
    statusMutationId,
  ]);

  function handleRowKeyDown(
    event: KeyboardEvent<HTMLLIElement>,
    index: number,
    connectionId: string,
  ): void {
    if (event.target !== event.currentTarget) {
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectConnection(connectionId);
      return;
    }
    if (event.key === 'ArrowDown') {
      const next = connections[index + 1];
      if (next) {
        event.preventDefault();
        rowRefs.current.get(next.id)?.focus();
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      const prev = connections[index - 1];
      if (prev) {
        event.preventDefault();
        rowRefs.current.get(prev.id)?.focus();
      }
    }
  }

  function buildRowMenuItems(connection: DataConnection): MenuEntry[] {
    const rowProbing = isProbeInFlight(probeStatesById[connection.id] ?? null);
    const rowSyncing =
      isSyncInFlight(syncStatesById[connection.id] ?? null) ||
      Boolean(connection.syncJobId);
    const rowMutating = statusMutationId === connection.id;
    const canSync = canSyncConnection(connection);

    const entries: MenuEntry[] = [
      {
        id: 'inspect',
        label: '查看详情',
        onSelect: () => selectConnection(connection.id),
      },
      {
        id: 'sync',
        label: rowSyncing ? '同步中…' : '同步元数据',
        disabled: !canSync || rowSyncing || rowProbing || rowMutating,
        onSelect: () => {
          void handleStartSync(connection);
        },
      },
      {
        id: 'reprobe',
        label: rowProbing ? '检测中…' : '重新检测',
        disabled: rowProbing || rowSyncing || rowMutating,
        onSelect: () => {
          void handleStartReprobe(connection);
        },
      },
      {
        id: 'edit',
        label: '修改配置',
        disabled: rowMutating,
        onSelect: () => {
          void handleOpenEdit(connection);
        },
      },
      { kind: 'separator', id: 'status-sep' },
    ];

    if (connection.status === 'enabled') {
      entries.push({
        id: 'disable',
        label: '停用连接',
        danger: true,
        disabled: rowProbing || rowSyncing || rowMutating,
        onSelect: () => {
          void handleOpenDisableConfirm(connection);
        },
      });
    } else {
      entries.push({
        id: 'enable',
        label: '重新启用',
        disabled: rowProbing || rowSyncing || rowMutating,
        onSelect: () => {
          void handleEnableConnection(connection);
        },
      });
    }
    return entries;
  }

  const listError =
    connectionsQuery.error && !shouldIgnoreReadError(connectionsQuery.error)
      ? toUiError(connectionsQuery.error, '无法读取数据连接列表，请稍后重试。')
      : null;

  const isCursorExpired =
    pageIndex > 0 &&
    connectionsQuery.error instanceof ApiProblemError &&
    (connectionsQuery.error.problem.status === 400 ||
      connectionsQuery.error.problem.status === 422);

  return (
    <div className={styles.connectionsBody} data-testid="data-connections-view">
      {isAdmin && wizardDraft && !registerOpen && (
        <div role="status" className={styles.draftRecoveryBar}>
          <span className={styles.draftRecoveryText}>
            有未完成的数据连接登记草稿
            {wizardDraft.values.name.trim() ? `（${wizardDraft.values.name.trim()}）` : ''}。
          </span>
          <div className={styles.draftRecoveryActions}>
            <Button kind="secondary" size="sm" onClick={openRegisterWizard}>
              继续登记
            </Button>
            <Button
              kind="ghost"
              size="sm"
              onClick={() => handleWizardDraftChange(null)}
            >
              清空草稿
            </Button>
          </div>
        </div>
      )}

      {!isTrulyEmpty && (
        <div className={styles.toolbar}>
          <div
            role="group"
            aria-label="按连接状态筛选"
            className={styles.segmentedFilter}
          >
            {STATUS_FILTER_OPTIONS.map((option) => {
              const active = statusFilter === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={active}
                  className={cx(
                    styles.segmentedOption,
                    active && styles.segmentedOptionActive,
                  )}
                  onClick={() => handleStatusFilterChange(option.id)}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          <Button
            kind="ghost"
            size="sm"
            icon={IconRefresh}
            loading={connectionsQuery.isFetching && !connectionsQuery.isPending}
            onClick={() => {
              void connectionsQuery.refetch();
              if (selectedConnectionId) {
                void detailQuery.refetch();
              }
            }}
          >
            刷新
          </Button>
        </div>
      )}

      {connectionsQuery.isPending ? (
        <div role="status" className={styles.loadingBox}>
          正在加载数据连接…
        </div>
      ) : listError ? (
        <ErrorNotice
          message={listError.message}
          requestId={listError.requestId ?? undefined}
          action={
            isCursorExpired ? (
              <Button
                kind="secondary"
                size="sm"
                onClick={() => {
                  setCursorStack([]);
                  setPageIndex(0);
                }}
              >
                返回第一页
              </Button>
            ) : (
              <Button
                kind="secondary"
                size="sm"
                icon={IconRefresh}
                onClick={() => {
                  void connectionsQuery.refetch();
                }}
              >
                重试
              </Button>
            )
          }
        />
      ) : isTrulyEmpty ? (
        <EmptyState
          icon={GData}
          message={isAdmin ? '尚未登记数据连接。' : '当前尚未登记可用的数据连接。'}
          action={
            isAdmin ? (
              <Button
                kind="primary"
                icon={IconPlus}
                data-init-focus="create-connection"
                onClick={openRegisterWizard}
              >
                登记连接
              </Button>
            ) : undefined
          }
        />
      ) : connections.length === 0 ? (
        <EmptyState
          message={
            pageIndex > 0 ? '当前页没有更多数据连接。' : '没有符合当前状态的数据连接。'
          }
          action={
            pageIndex > 0 ? (
              <Button
                kind="secondary"
                onClick={() => {
                  setCursorStack([]);
                  setPageIndex(0);
                }}
              >
                返回第一页
              </Button>
            ) : (
              <Button
                kind="secondary"
                onClick={() => handleStatusFilterChange('all')}
              >
                清除筛选
              </Button>
            )
          }
        />
      ) : (
        <div className={styles.listCard}>
          <div className={styles.listHeader} aria-hidden="true">
            <span>连接名称</span>
            <span>状态</span>
            <span>上次检测与状态</span>
            <span className={styles.headerTime}>上次检测</span>
            <span className={styles.headerActions}>操作</span>
          </div>

          <ul className={styles.connectionList} aria-label="数据连接列表">
            {connections.map((connection, index) => {
              const isSelected = selectedConnectionId === connection.id;
              const rowProbeState = isAdmin ? (probeStatesById[connection.id] ?? null) : null;
              const rowSyncState = isAdmin ? (syncStatesById[connection.id] ?? null) : null;
              const rowProbing = isProbeInFlight(rowProbeState);
              const rowSyncing =
                isSyncInFlight(rowSyncState) || Boolean(connection.syncJobId);
              const summary = summarizeConnectionRow(connection, isAdmin, {
                syncing: rowSyncing,
                syncFailed: isConnectionTaskFailurePhase(rowSyncState?.phase),
                probeFailed: isConnectionTaskFailurePhase(rowProbeState?.phase),
              });
              const checkedAt = connection.report?.checkedAt?.trim() || null;
              const hasReport = hasConnectionReport(connection.report);

              return (
                <li
                  key={connection.id}
                  ref={(node) => {
                    if (node) {
                      rowRefs.current.set(connection.id, node);
                    } else {
                      rowRefs.current.delete(connection.id);
                    }
                  }}
                  tabIndex={0}
                  aria-current={isSelected ? 'true' : undefined}
                  data-connection-id={connection.id}
                  data-selected={isSelected ? 'true' : 'false'}
                  className={cx(styles.listRow, isSelected && styles.listRowSelected)}
                  onClick={() => selectConnection(connection.id)}
                  onKeyDown={(event) => handleRowKeyDown(event, index, connection.id)}
                >
                  <div className={styles.cellName}>
                    <span className={styles.connectionName}>{connection.name}</span>
                    {isAdmin && (
                      <code className={styles.catalogSub}>{connection.catalog}</code>
                    )}
                  </div>

                  <div className={styles.cellStatus}>
                    <StatusDot
                      tone={connection.status === 'enabled' ? 'info' : 'idle'}
                      label={connection.status === 'enabled' ? '已启用' : '已停用'}
                    />
                    {rowProbing && (
                      <span className={styles.probingInline}>检测中…</span>
                    )}
                    {!rowProbing && rowSyncing && (
                      <span className={styles.probingInline}>同步中…</span>
                    )}
                  </div>

                  <div className={styles.cellCapabilities}>
                    <div className={styles.rowSummaryStack}>
                      <div className={styles.rowSummaryLine}>
                        <StatusDot
                          tone={summary.primaryBadge.tone}
                          label={summary.primaryBadge.label}
                          className={styles.capabilityDot}
                        />
                        {summary.secondaryBadges.map((badge) => (
                          <StatusDot
                            key={badge.key}
                            tone={badge.tone}
                            label={badge.label}
                            className={styles.capabilityDot}
                          />
                        ))}
                        {summary.detailText && (
                          <span
                            className={cx(
                              styles.rowDetailText,
                              summary.detailTone === 'bad' && styles.rowDetailBad,
                            )}
                          >
                            {summary.detailText}
                          </span>
                        )}
                      </div>
                      {summary.recoveryText && (
                        <span className={styles.recoveryNote}>{summary.recoveryText}</span>
                      )}
                    </div>
                  </div>

                  <div className={styles.cellTime}>
                    <span className={styles.timePrefix}>上次检测 </span>
                    {checkedAt ? (
                      <time className={styles.timeText} dateTime={checkedAt}>
                        {formatDateTime(checkedAt)}
                      </time>
                    ) : (
                      <span className={styles.timeText}>
                        {hasReport ? '时间未知' : '尚未检测'}
                      </span>
                    )}
                  </div>

                  <div
                    className={styles.cellActions}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <Button
                      kind="ghost"
                      size="sm"
                      onClick={() => onBrowseConnectionTables(connection.id)}
                    >
                      浏览表
                    </Button>
                    {isAdmin ? (
                      <Menu
                        trigger={
                          <Button
                            kind="ghost"
                            size="sm"
                            icon={IconChevronDown}
                            iconPosition="end"
                            aria-label={`管理连接 ${connection.name}`}
                          >
                            操作
                          </Button>
                        }
                        items={buildRowMenuItems(connection)}
                      />
                    ) : (
                      <Button
                        kind="ghost"
                        size="sm"
                        onClick={() => selectConnection(connection.id)}
                      >
                        查看结论
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          {(pageIndex > 0 || Boolean(nextCursor)) && (
            <div className={styles.paginationBar} aria-label="列表分页">
              <span className={styles.paginationMeta}>
                第 {pageIndex + 1} 页 · 本页 {connections.length} 条
              </span>
              <div className={styles.paginationActions}>
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={pageIndex === 0 || connectionsQuery.isFetching}
                  onClick={() => {
                    setPageIndex((prev) => Math.max(0, prev - 1));
                  }}
                >
                  上一页
                </Button>
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={!nextCursor || connectionsQuery.isFetching}
                  onClick={() => {
                    if (!nextCursor) {
                      return;
                    }
                    setCursorStack((prev) => {
                      const trimmed = prev.slice(0, pageIndex);
                      return [...trimmed, nextCursor];
                    });
                    setPageIndex((prev) => prev + 1);
                  }}
                >
                  下一页
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {isAdmin && (
        <>
          <RegisterConnectionDialog
            open={registerOpen}
            onOpenChange={setRegisterOpen}
            queryScope={queryScope}
            activeDomainId={activeDomainId}
            initialDraft={wizardDraft}
            onDraftChange={handleWizardDraftChange}
            onRegistered={handleRegistered}
          />

          <EditConnectionDialog
            open={Boolean(editTarget)}
            connection={editTarget}
            queryScope={queryScope}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                setEditTarget(null);
              }
            }}
            onReloadLatest={async () => {
              if (!editTarget) {
                return null;
              }
              const latest = await refreshConnectionRecord(editTarget.data.id);
              if (latest) {
                setEditTarget(latest);
              }
              return latest;
            }}
            onSaved={handleEditSaved}
          />

          <Dialog
            open={Boolean(disableTarget)}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                handleCloseDisableConfirm();
              }
            }}
            title="停用数据连接"
            size="sm"
            closeLabel="关闭停用确认弹窗"
            footer={
              <div className={styles.dialogFooterActions}>
                <Button
                  kind="secondary"
                  disabled={Boolean(statusMutationId)}
                  onClick={handleCloseDisableConfirm}
                >
                  取消
                </Button>
                <Button
                  kind="danger"
                  loading={Boolean(
                    disableTarget && statusMutationId === disableTarget.data.id,
                  )}
                  disabled={disableReloading}
                  onClick={() => {
                    void handleConfirmDisable();
                  }}
                >
                  确认停用
                </Button>
              </div>
            }
          >
            {disableTarget && (
              <div className={styles.confirmBody}>
                {disableError && (
                  <ErrorNotice
                    message={disableError.message}
                    requestId={disableError.requestId ?? undefined}
                    action={
                      disableError.isConflict ? (
                        <Button
                          kind="secondary"
                          size="sm"
                          icon={IconRefresh}
                          loading={disableReloading}
                          onClick={handleReloadDisableTarget}
                        >
                          重新载入
                        </Button>
                      ) : undefined
                    }
                  />
                )}

                <p className={styles.confirmLead}>
                  确定要停用数据连接 <strong>{disableTarget.data.name}</strong>（
                  <code className={styles.monoText}>{disableTarget.data.catalog}</code>
                  ）吗？
                </p>

                <ul className={styles.consequenceList}>
                  <li>停用后将暂停元数据同步与数据读取。</li>
                  <li>连接记录与最近检测历史会完整保留，随时可重新启用。</li>
                </ul>
              </div>
            )}
          </Dialog>
        </>
      )}
    </div>
  );
}

/** 渲染数据连接管理页签内容，按成员、授权代次、角色与分组严格隔离状态与缓存。 */
export function ConnectionsView({
  onBrowseConnectionTables,
}: ConnectionsViewProps): ReactElement {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();
  const isAdmin = session.member.isAdmin;
  const scopeKey = useMemo(
    () =>
      `${buildConnectionViewScopeKey(workspace.queryScope)}::${isAdmin ? 'admin' : 'member'}`,
    [isAdmin, workspace.queryScope],
  );

  return (
    <ConnectionsViewContent
      key={scopeKey}
      scopeKey={scopeKey}
      onBrowseConnectionTables={onBrowseConnectionTables}
    />
  );
}
