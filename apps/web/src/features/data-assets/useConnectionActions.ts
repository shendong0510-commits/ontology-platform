// 数据连接异步操作 Hook：集中管理重新检测轮询、目录同步触发与在途任务跟踪、启停切换及切换分组清理。
import type { QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreWriteError,
  toUiError,
  type UiErrorInfo,
  useIdempotentKey,
  useVersionConflictToast,
} from '../../shared/api/accessApi';
import {
  buildDataConnectionDetailQueryKey,
  type DataConnection,
  type DataConnectionDetailRecord,
  type DataJob,
  getDataConnection,
  getDataJob,
  invalidateDataConnectionQueries,
  probeDataConnection,
  updateDataConnection,
} from '../../shared/api/dataConnections';
import {
  invalidateDataCatalogQueries,
  syncDataCatalog,
} from '../../shared/api/dataTables';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type QueryKeyScope,
  type RequestClient,
} from '../../shared/api/requests';
import { useToast } from '../../shared/ui/Toast';
import type {
  ConnectionProbeState,
  ConnectionSyncState,
} from './ConnectionDetailInspector';
import {
  canSyncConnection,
  hasConnectionReport,
  isTerminalDataJobState,
} from './connectionModel';

const JOB_POLL_INTERVAL_MS = 800;
const JOB_MAX_POLL_ATTEMPTS = 60;
const JOB_MAX_TRANSIENT_ERRORS = 3;

export interface UseConnectionActionsOptions {
  requestClient: RequestClient;
  queryClient: QueryClient;
  queryScope: QueryKeyScope;
  scopeKey: string;
  activeDomainId: string | null;
  isAdmin: boolean;
  activeDetailRecord: DataConnectionDetailRecord | null;
  onSelectConnection: (connectionId: string | null) => void;
}

/** 支持取消信号的延时等待，用于异步任务轮询并在切换分组或卸载时立即释放定时器。 */
function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);

    const onAbort = (): void => {
      window.clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 封装数据连接的复测、目录同步、启停切换及 412 冲突恢复逻辑。 */
export function useConnectionActions({
  requestClient,
  queryClient,
  queryScope,
  scopeKey,
  activeDomainId,
  isAdmin,
  activeDetailRecord,
  onSelectConnection,
}: UseConnectionActionsOptions) {
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const toggleIdempotentKey = useIdempotentKey();
  const probeIdempotentKey = useIdempotentKey();
  const syncIdempotentKey = useIdempotentKey();

  const [disableTarget, setDisableTarget] = useState<DataConnectionDetailRecord | null>(null);
  const [disableError, setDisableError] = useState<UiErrorInfo | null>(null);
  const [disableReloading, setDisableReloading] = useState(false);
  const [statusMutationId, setStatusMutationId] = useState<string | null>(null);
  const [probeStatesById, setProbeStatesById] = useState<
    Record<string, ConnectionProbeState>
  >({});
  const [syncStatesById, setSyncStatesById] = useState<
    Record<string, ConnectionSyncState>
  >({});
  const [actionErrorsById, setActionErrorsById] = useState<Record<string, UiErrorInfo>>({});

  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const prevScopeKeyRef = useRef(scopeKey);
  const probeControllersRef = useRef<Map<string, AbortController>>(new Map());
  const syncControllersRef = useRef<Map<string, AbortController>>(new Map());
  const trackedServerSyncJobsRef = useRef<Set<string>>(new Set());

  const abortAllPollers = useCallback(() => {
    for (const controller of probeControllersRef.current.values()) {
      controller.abort();
    }
    probeControllersRef.current.clear();
    for (const controller of syncControllersRef.current.values()) {
      controller.abort();
    }
    syncControllersRef.current.clear();
  }, []);

  // 切换分组、换人、授权代次、发布或草稿变化时立即清理全部在途轮询与临时状态
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    abortAllPollers();
    trackedServerSyncJobsRef.current.clear();
    toggleIdempotentKey.resetKey();
    probeIdempotentKey.resetKey();
    syncIdempotentKey.resetKey();
    setDisableTarget(null);
    setDisableError(null);
    setDisableReloading(false);
    setStatusMutationId(null);
    setProbeStatesById({});
    setSyncStatesById({});
    setActionErrorsById({});
  }, [
    abortAllPollers,
    probeIdempotentKey,
    scopeKey,
    syncIdempotentKey,
    toggleIdempotentKey,
  ]);

  useEffect(() => {
    return () => {
      abortAllPollers();
    };
  }, [abortAllPollers]);

  const setConnectionActionError = useCallback(
    (connectionId: string, error: UiErrorInfo | null) => {
      setActionErrorsById((prev) => {
        if (!error) {
          if (!(connectionId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[connectionId];
          return next;
        }
        return { ...prev, [connectionId]: error };
      });
    },
    [],
  );

  const setConnectionProbeState = useCallback(
    (connectionId: string, nextState: ConnectionProbeState | null) => {
      setProbeStatesById((prev) => {
        if (!nextState) {
          if (!(connectionId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[connectionId];
          return next;
        }
        return { ...prev, [connectionId]: nextState };
      });
    },
    [],
  );

  const setConnectionSyncState = useCallback(
    (connectionId: string, nextState: ConnectionSyncState | null) => {
      setSyncStatesById((prev) => {
        if (!nextState) {
          if (!(connectionId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[connectionId];
          return next;
        }
        return { ...prev, [connectionId]: nextState };
      });
    },
    [],
  );

  const refreshConnectionRecord = useCallback(
    async (
      connectionId: string,
      signal?: AbortSignal,
    ): Promise<DataConnectionDetailRecord | null> => {
      try {
        const fresh = await getDataConnection(requestClient, connectionId, {
          domain: activeDomainId,
          signal,
        });
        queryClient.setQueryData(
          buildDataConnectionDetailQueryKey(queryScope, connectionId, activeDomainId),
          fresh,
        );
        return fresh;
      } catch (error: unknown) {
        if (!isAbortOrStaleError(error)) {
          await invalidateDataConnectionQueries(queryClient, queryScope, { connectionId });
        }
        return null;
      }
    },
    [activeDomainId, queryClient, queryScope, requestClient],
  );

  const resolveLatestRecordForAction = useCallback(
    async (
      target: DataConnection | DataConnectionDetailRecord,
    ): Promise<DataConnectionDetailRecord> => {
      if ('etag' in target) {
        return target;
      }
      if (activeDetailRecord && activeDetailRecord.data.id === target.id) {
        return activeDetailRecord;
      }
      const fresh = await refreshConnectionRecord(target.id);
      if (fresh) {
        return fresh;
      }
      return {
        data: target,
        etag: formatRevisionEtag(target.revision),
      };
    },
    [activeDetailRecord, refreshConnectionRecord],
  );

  /** 轮询已发起或服务端正在执行的目录同步任务，终态后回读详情并刷新连接与表目录缓存。 */
  const pollSyncJob = useCallback(
    async (
      connectionId: string,
      jobId: string,
      controller: AbortController,
      launchScopeKey: string,
      notifyOnSuccess: boolean,
    ): Promise<void> => {
      let transientErrors = 0;

      try {
        for (let attempt = 0; attempt < JOB_MAX_POLL_ATTEMPTS; attempt += 1) {
          if (attempt > 0) {
            const waited = await waitWithAbort(JOB_POLL_INTERVAL_MS, controller.signal);
            if (!waited || scopeKeyRef.current !== launchScopeKey) {
              return;
            }
          }

          let job: DataJob;
          try {
            job = await getDataJob(requestClient, jobId, controller.signal);
            transientErrors = 0;
          } catch (pollError: unknown) {
            if (isAbortOrStaleError(pollError) || scopeKeyRef.current !== launchScopeKey) {
              return;
            }
            const retryable =
              pollError instanceof ApiProblemError && pollError.problem.retryable;
            if (retryable && transientErrors < JOB_MAX_TRANSIENT_ERRORS) {
              transientErrors += 1;
              continue;
            }
            const parsed = toUiError(pollError, '查询元数据同步进度失败，请稍后刷新状态。');
            setConnectionSyncState(connectionId, {
              phase: 'error',
              jobId,
              message: parsed.message,
              requestId: parsed.requestId,
            });
            return;
          }

          if (controller.signal.aborted || scopeKeyRef.current !== launchScopeKey) {
            return;
          }

          if (!isTerminalDataJobState(job.state)) {
            setConnectionSyncState(connectionId, {
              phase: job.state === 'running' ? 'running' : 'queued',
              jobId,
              message:
                job.state === 'running'
                  ? '正在同步元数据…'
                  : '元数据同步已触发，正在排队…',
            });
            continue;
          }

          if (job.state === 'succeeded') {
            setConnectionSyncState(connectionId, {
              phase: 'refreshing',
              jobId,
              message: '元数据同步已完成，正在刷新…',
            });

            const latest = await refreshConnectionRecord(connectionId, controller.signal);
            await invalidateDataConnectionQueries(queryClient, queryScope, { connectionId });
            await invalidateDataCatalogQueries(queryClient, queryScope, {
              connectionId,
              includeConnections: true,
            });

            if (scopeKeyRef.current !== launchScopeKey) {
              return;
            }

            setConnectionSyncState(connectionId, null);

            if (latest?.data.syncError) {
              show({
                title: '元数据同步未成功，请查看错误说明。',
                tone: 'warn',
              });
            } else if (notifyOnSuccess) {
              show({
                title: '元数据同步已完成。',
                tone: 'ok',
              });
            }
            return;
          }

          if (job.state === 'superseded') {
            setConnectionSyncState(connectionId, {
              phase: 'superseded',
              jobId,
              message: '同步期间连接配置已更新，本次同步已作废，请重新载入后再同步。',
            });
            await invalidateDataCatalogQueries(queryClient, queryScope, {
              connectionId,
              includeConnections: true,
            });
            return;
          }

          if (job.state === 'manual') {
            setConnectionSyncState(connectionId, {
              phase: 'manual',
              jobId,
              message: '本次元数据同步需要人工排查，请检查服务端状态后重试。',
            });
            await invalidateDataCatalogQueries(queryClient, queryScope, {
              connectionId,
              includeConnections: true,
            });
            return;
          }

          const latest = await refreshConnectionRecord(connectionId, controller.signal);
          await invalidateDataCatalogQueries(queryClient, queryScope, {
            connectionId,
            includeConnections: true,
          });
          if (scopeKeyRef.current !== launchScopeKey) {
            return;
          }
          setConnectionSyncState(connectionId, {
            phase: 'failed',
            jobId,
            message: latest?.data.syncError?.trim() || '元数据同步失败，请稍后重试。',
          });
          return;
        }

        if (scopeKeyRef.current === launchScopeKey) {
          setConnectionSyncState(connectionId, {
            phase: 'timeout',
            jobId,
            message: '元数据同步仍在后台执行，可稍后点击“刷新状态”查看结果。',
          });
        }
      } finally {
        if (syncControllersRef.current.get(connectionId) === controller) {
          syncControllersRef.current.delete(connectionId);
        }
      }
    },
    [queryClient, queryScope, refreshConnectionRecord, requestClient, setConnectionSyncState, show],
  );

  /** 管理员手动触发指定有效连接的目录同步（POST /connections/{id}/sync），携带 If-Match 与幂等键。 */
  const handleStartSync = useCallback(
    async (target: DataConnection | DataConnectionDetailRecord) => {
      if (!isAdmin) {
        return;
      }
      const connectionId = 'etag' in target ? target.data.id : target.id;
      if (syncControllersRef.current.has(connectionId)) {
        return;
      }

      onSelectConnection(connectionId);
      setConnectionActionError(connectionId, null);

      const record = await resolveLatestRecordForAction(target);
      if (scopeKeyRef.current !== scopeKey || syncControllersRef.current.has(connectionId)) {
        return;
      }
      if (!canSyncConnection(record.data)) {
        return;
      }

      const controller = new AbortController();
      syncControllersRef.current.set(connectionId, controller);
      const launchScopeKey = scopeKey;

      const idempotencyKey = syncIdempotentKey.resolveKey(
        JSON.stringify({
          op: 'data-connection:sync',
          id: connectionId,
          etag: record.etag,
        }),
      );

      setConnectionSyncState(connectionId, {
        phase: 'submitting',
        jobId: null,
        message: '已发起元数据同步请求…',
      });

      let jobId = '';
      try {
        const task = await syncDataCatalog(requestClient, connectionId, {
          etag: record.etag,
          idempotencyKey,
          signal: controller.signal,
        });
        jobId = task.jobId;
        trackedServerSyncJobsRef.current.add(jobId);
        syncIdempotentKey.resetKey();
      } catch (error: unknown) {
        if (syncControllersRef.current.get(connectionId) === controller) {
          syncControllersRef.current.delete(connectionId);
        }
        if (scopeKeyRef.current !== launchScopeKey) {
          return;
        }
        setConnectionSyncState(connectionId, null);

        const conflict = getVersionConflictInfo(error);
        if (conflict) {
          syncIdempotentKey.resetKey();
          setConnectionActionError(connectionId, toUiError(error));
          notifyConflict(conflict, () => {
            setConnectionActionError(connectionId, null);
            void refreshConnectionRecord(connectionId);
            void invalidateDataConnectionQueries(queryClient, queryScope, { connectionId });
          });
          return;
        }
        if (shouldIgnoreWriteError(error)) {
          return;
        }
        setConnectionActionError(
          connectionId,
          toUiError(error, '发起元数据同步失败，请稍后重试。'),
        );
        return;
      }

      if (controller.signal.aborted || scopeKeyRef.current !== launchScopeKey) {
        if (syncControllersRef.current.get(connectionId) === controller) {
          syncControllersRef.current.delete(connectionId);
        }
        return;
      }

      setConnectionSyncState(connectionId, {
        phase: 'queued',
        jobId,
        message: '元数据同步已触发，正在排队…',
      });

      await pollSyncJob(connectionId, jobId, controller, launchScopeKey, true);
    },
    [
      isAdmin,
      notifyConflict,
      onSelectConnection,
      pollSyncJob,
      queryClient,
      queryScope,
      refreshConnectionRecord,
      requestClient,
      resolveLatestRecordForAction,
      scopeKey,
      setConnectionActionError,
      setConnectionSyncState,
      syncIdempotentKey,
    ],
  );

  /** 自动跟踪服务端返回的在途目录同步任务编号（仅管理员调用 /jobs/{id}，防止非管理员触发 403）。 */
  const trackServerSyncJob = useCallback(
    (connectionId: string, jobId: string) => {
      if (!isAdmin || !jobId.trim()) {
        return;
      }
      if (
        syncControllersRef.current.has(connectionId) ||
        trackedServerSyncJobsRef.current.has(jobId)
      ) {
        return;
      }
      trackedServerSyncJobsRef.current.add(jobId);
      const controller = new AbortController();
      syncControllersRef.current.set(connectionId, controller);
      const launchScopeKey = scopeKey;

      setConnectionSyncState(connectionId, {
        phase: 'running',
        jobId,
        message: '正在同步元数据…',
      });

      void pollSyncJob(connectionId, jobId, controller, launchScopeKey, false);
    },
    [isAdmin, pollSyncJob, scopeKey, setConnectionSyncState],
  );

  /** 触发已登记连接的异步重新检测并轮询任务状态，完成后回读详情并刷新缓存。 */
  const handleStartReprobe = useCallback(
    async (target: DataConnection | DataConnectionDetailRecord) => {
      if (!isAdmin) {
        return;
      }
      const connectionId = 'etag' in target ? target.data.id : target.id;
      if (probeControllersRef.current.has(connectionId)) {
        return;
      }

      onSelectConnection(connectionId);
      setConnectionActionError(connectionId, null);

      const record = await resolveLatestRecordForAction(target);
      if (scopeKeyRef.current !== scopeKey || probeControllersRef.current.has(connectionId)) {
        return;
      }

      const controller = new AbortController();
      probeControllersRef.current.set(connectionId, controller);
      const launchScopeKey = scopeKey;

      const idempotencyKey = probeIdempotentKey.resolveKey(
        JSON.stringify({
          op: 'data-connection:probe',
          id: connectionId,
          etag: record.etag,
        }),
      );

      setConnectionProbeState(connectionId, {
        phase: 'submitting',
        jobId: null,
        message: '已发起重新检测请求…',
      });

      let jobId = '';
      try {
        const task = await probeDataConnection(requestClient, connectionId, {
          etag: record.etag,
          idempotencyKey,
          signal: controller.signal,
        });
        jobId = task.jobId;
        probeIdempotentKey.resetKey();
      } catch (error: unknown) {
        if (probeControllersRef.current.get(connectionId) === controller) {
          probeControllersRef.current.delete(connectionId);
        }
        if (scopeKeyRef.current !== launchScopeKey) {
          return;
        }
        setConnectionProbeState(connectionId, null);

        const conflict = getVersionConflictInfo(error);
        if (conflict) {
          probeIdempotentKey.resetKey();
          setConnectionActionError(connectionId, toUiError(error));
          notifyConflict(conflict, () => {
            setConnectionActionError(connectionId, null);
            void refreshConnectionRecord(connectionId);
            void invalidateDataConnectionQueries(queryClient, queryScope, { connectionId });
          });
          return;
        }
        if (shouldIgnoreWriteError(error)) {
          return;
        }
        setConnectionActionError(
          connectionId,
          toUiError(error, '触发重新检测失败，请稍后重试。'),
        );
        return;
      }

      if (controller.signal.aborted || scopeKeyRef.current !== launchScopeKey) {
        if (probeControllersRef.current.get(connectionId) === controller) {
          probeControllersRef.current.delete(connectionId);
        }
        return;
      }

      setConnectionProbeState(connectionId, {
        phase: 'queued',
        jobId,
        message: '检测任务已触发，正在排队等待执行…',
      });

      let transientErrors = 0;

      try {
        for (let attempt = 0; attempt < JOB_MAX_POLL_ATTEMPTS; attempt += 1) {
          if (attempt > 0) {
            const waited = await waitWithAbort(JOB_POLL_INTERVAL_MS, controller.signal);
            if (!waited || scopeKeyRef.current !== launchScopeKey) {
              return;
            }
          }

          let job: DataJob;
          try {
            job = await getDataJob(requestClient, jobId, controller.signal);
            transientErrors = 0;
          } catch (pollError: unknown) {
            if (isAbortOrStaleError(pollError) || scopeKeyRef.current !== launchScopeKey) {
              return;
            }
            const retryable =
              pollError instanceof ApiProblemError && pollError.problem.retryable;
            if (retryable && transientErrors < JOB_MAX_TRANSIENT_ERRORS) {
              transientErrors += 1;
              continue;
            }
            const parsed = toUiError(pollError, '查询检测任务进度失败，请稍后刷新详情。');
            setConnectionProbeState(connectionId, {
              phase: 'error',
              jobId,
              message: parsed.message,
              requestId: parsed.requestId,
            });
            return;
          }

          if (controller.signal.aborted || scopeKeyRef.current !== launchScopeKey) {
            return;
          }

          if (!isTerminalDataJobState(job.state)) {
            setConnectionProbeState(connectionId, {
              phase: job.state === 'running' ? 'running' : 'queued',
              jobId,
              message:
                job.state === 'running'
                  ? '正在执行连接检测…'
                  : '检测任务已触发，正在排队等待执行…',
            });
            continue;
          }

          if (job.state === 'succeeded') {
            setConnectionProbeState(connectionId, {
              phase: 'loading-detail',
              jobId,
              message: '检测任务已完成，正在获取最新结果…',
            });

            const latest = await refreshConnectionRecord(connectionId, controller.signal);
            await invalidateDataConnectionQueries(queryClient, queryScope, { connectionId });

            if (scopeKeyRef.current !== launchScopeKey) {
              return;
            }

            setConnectionProbeState(connectionId, null);

            if (latest) {
              const latestConn = latest.data;
              if (hasConnectionReport(latestConn.report) && latestConn.report.canEnable) {
                if (latestConn.status === 'disabled') {
                  show({
                    title: '重新检测已完成，连接仍保持停用。',
                    tone: 'info',
                  });
                } else {
                  show({
                    title: '重新检测已完成。',
                    tone: 'ok',
                  });
                }
              } else {
                show({
                  title: '重新检测已完成，存在未通过项。',
                  tone: 'warn',
                });
              }
            } else {
              show({
                title: '重新检测已完成，请刷新详情查看结果。',
                tone: 'info',
              });
            }
            return;
          }

          if (job.state === 'superseded') {
            setConnectionProbeState(connectionId, {
              phase: 'superseded',
              jobId,
              message:
                '检测期间连接配置已被更新，本次旧检测已作废，请重新载入以查看最新配置与结果。',
            });
            await invalidateDataConnectionQueries(queryClient, queryScope, { connectionId });
            if (scopeKeyRef.current === launchScopeKey) {
              show({
                title: '检测期间配置已更新，请重新载入。',
                tone: 'warn',
              });
            }
            return;
          }

          if (job.state === 'manual') {
            setConnectionProbeState(connectionId, {
              phase: 'manual',
              jobId,
              message: '本次检测任务需要人工排查，请检查服务端运行状态后重试。',
            });
            await invalidateDataConnectionQueries(queryClient, queryScope, { connectionId });
            return;
          }

          setConnectionProbeState(connectionId, {
            phase: 'failed',
            jobId,
            message: '本次检测任务未能完成，请重试检测。',
          });
          await invalidateDataConnectionQueries(queryClient, queryScope, { connectionId });
          return;
        }

        if (scopeKeyRef.current === launchScopeKey) {
          setConnectionProbeState(connectionId, {
            phase: 'timeout',
            jobId,
            message: '检测任务耗时较长仍在执行中，可稍后点击“刷新详情”查看结果。',
          });
        }
      } finally {
        if (probeControllersRef.current.get(connectionId) === controller) {
          probeControllersRef.current.delete(connectionId);
        }
      }
    },
    [
      isAdmin,
      notifyConflict,
      onSelectConnection,
      probeIdempotentKey,
      queryClient,
      queryScope,
      refreshConnectionRecord,
      requestClient,
      resolveLatestRecordForAction,
      scopeKey,
      setConnectionActionError,
      setConnectionProbeState,
      show,
    ],
  );

  const handleOpenDisableConfirm = useCallback(
    async (target: DataConnection | DataConnectionDetailRecord) => {
      if (!isAdmin) {
        return;
      }
      const id = 'etag' in target ? target.data.id : target.id;
      onSelectConnection(id);
      const record = await resolveLatestRecordForAction(target);
      if (scopeKeyRef.current !== scopeKey) {
        return;
      }
      toggleIdempotentKey.resetKey();
      setDisableError(null);
      setDisableTarget(record);
    },
    [isAdmin, onSelectConnection, resolveLatestRecordForAction, scopeKey, toggleIdempotentKey],
  );

  const handleCloseDisableConfirm = useCallback(() => {
    if (statusMutationId) {
      return;
    }
    setDisableTarget(null);
    setDisableError(null);
    toggleIdempotentKey.resetKey();
  }, [statusMutationId, toggleIdempotentKey]);

  const handleReloadDisableTarget = useCallback(() => {
    if (!disableTarget) {
      return;
    }
    const targetId = disableTarget.data.id;
    const launchScopeKey = scopeKey;
    setDisableReloading(true);
    void refreshConnectionRecord(targetId).then((fresh) => {
      setDisableReloading(false);
      if (scopeKeyRef.current !== launchScopeKey) {
        return;
      }
      if (fresh) {
        if (fresh.data.status === 'disabled') {
          setDisableTarget(null);
          setDisableError(null);
          void invalidateDataConnectionQueries(queryClient, queryScope, {
            connectionId: targetId,
          });
          show({
            title: '该连接已处于停用状态。',
            tone: 'info',
          });
          return;
        }
        setDisableTarget(fresh);
        setDisableError(null);
      }
    });
  }, [disableTarget, queryClient, queryScope, refreshConnectionRecord, scopeKey, show]);

  /** 确认停用数据连接：单独提交 PATCH { enabled: false }，保留历史并同步刷新连接缓存。 */
  const handleConfirmDisable = useCallback(async () => {
    if (!disableTarget || statusMutationId) {
      return;
    }
    const targetId = disableTarget.data.id;
    const launchScopeKey = scopeKey;
    const key = toggleIdempotentKey.resolveKey(
      JSON.stringify({
        op: 'data-connection:disable',
        id: targetId,
        etag: disableTarget.etag,
      }),
    );

    setStatusMutationId(targetId);
    setDisableError(null);

    try {
      await updateDataConnection(
        requestClient,
        targetId,
        { enabled: false },
        { etag: disableTarget.etag, idempotencyKey: key },
      );
      toggleIdempotentKey.resetKey();
      await refreshConnectionRecord(targetId);
      await invalidateDataConnectionQueries(queryClient, queryScope, {
        connectionId: targetId,
      });
      if (scopeKeyRef.current !== launchScopeKey) {
        return;
      }
      setDisableTarget(null);
      setDisableError(null);
      show({
        title: '数据连接已停用。',
        tone: 'ok',
      });
    } catch (error: unknown) {
      if (scopeKeyRef.current !== launchScopeKey) {
        return;
      }
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        toggleIdempotentKey.resetKey();
        setDisableError(toUiError(error));
        notifyConflict(conflict, () => {
          handleReloadDisableTarget();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      setDisableError(toUiError(error, '停用数据连接失败，请稍后重试。'));
    } finally {
      if (scopeKeyRef.current === launchScopeKey) {
        setStatusMutationId(null);
      }
    }
  }, [
    disableTarget,
    handleReloadDisableTarget,
    notifyConflict,
    queryClient,
    queryScope,
    refreshConnectionRecord,
    requestClient,
    scopeKey,
    show,
    statusMutationId,
    toggleIdempotentKey,
  ]);

  /** 重新启用已停用连接：单独提交 PATCH { enabled: true }，服务端复测后读取详情展示真实启停状态。 */
  const handleEnableConnection = useCallback(
    async (target: DataConnection | DataConnectionDetailRecord) => {
      if (!isAdmin || statusMutationId) {
        return;
      }
      const targetId = 'etag' in target ? target.data.id : target.id;
      const launchScopeKey = scopeKey;
      onSelectConnection(targetId);
      setConnectionActionError(targetId, null);

      const record = await resolveLatestRecordForAction(target);
      if (scopeKeyRef.current !== launchScopeKey) {
        return;
      }

      const key = toggleIdempotentKey.resolveKey(
        JSON.stringify({
          op: 'data-connection:enable',
          id: targetId,
          etag: record.etag,
        }),
      );

      setStatusMutationId(targetId);

      try {
        await updateDataConnection(
          requestClient,
          targetId,
          { enabled: true },
          { etag: record.etag, idempotencyKey: key },
        );
        toggleIdempotentKey.resetKey();
        const latest = await refreshConnectionRecord(targetId);
        await invalidateDataConnectionQueries(queryClient, queryScope, {
          connectionId: targetId,
        });

        if (scopeKeyRef.current !== launchScopeKey) {
          return;
        }

        if (latest && latest.data.status === 'enabled') {
          show({
            title: '数据连接已重新启用。',
            tone: 'ok',
          });
        } else {
          show({
            title: '未能启用数据连接',
            description: '服务端复测未满足启用条件，连接保持停用状态。',
            tone: 'warn',
          });
        }
      } catch (error: unknown) {
        if (scopeKeyRef.current !== launchScopeKey) {
          return;
        }
        const conflict = getVersionConflictInfo(error);
        if (conflict) {
          toggleIdempotentKey.resetKey();
          setConnectionActionError(targetId, toUiError(error));
          notifyConflict(conflict, () => {
            setConnectionActionError(targetId, null);
            void refreshConnectionRecord(targetId);
            void invalidateDataConnectionQueries(queryClient, queryScope, {
              connectionId: targetId,
            });
          });
          return;
        }
        if (shouldIgnoreWriteError(error)) {
          return;
        }
        setConnectionActionError(
          targetId,
          toUiError(error, '重新启用连接失败，请查看最新检测结论后重试。'),
        );
        await refreshConnectionRecord(targetId);
        await invalidateDataConnectionQueries(queryClient, queryScope, {
          connectionId: targetId,
        });
      } finally {
        if (scopeKeyRef.current === launchScopeKey) {
          setStatusMutationId(null);
        }
      }
    },
    [
      isAdmin,
      notifyConflict,
      onSelectConnection,
      queryClient,
      queryScope,
      refreshConnectionRecord,
      requestClient,
      resolveLatestRecordForAction,
      scopeKey,
      setConnectionActionError,
      show,
      statusMutationId,
      toggleIdempotentKey,
    ],
  );

  return {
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
  };
}
