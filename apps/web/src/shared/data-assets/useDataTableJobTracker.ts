// 数据表异步任务跟踪 Hook：按需跟踪用户主动发起的“重新检查”与管理员“精确计数”任务，绝不逐行轮询。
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
} from '../api/accessApi';
import {
  type DataJob,
  getDataStatusJob,
  invalidateDataStatusQueries,
  type ProbeTask,
  recheckDataTable,
  startDataExactCount,
} from '../api/dataStatus';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type QueryKeyScope,
  type RequestClient,
} from '../api/requests';
import { useToast } from '../ui/Toast';
import { isTerminalDataJobState } from './statusModel';

const JOB_POLL_INTERVAL_MS = 800;
const JOB_MAX_POLL_ATTEMPTS = 60;
const JOB_MAX_TRANSIENT_ERRORS = 3;

type TableJobKind = 'recheck' | 'exact-count';

interface JobKindConfig {
  submitting: string;
  queued: string;
  running: string;
  refreshing: string;
  completedToast: string;
  superseded: string;
  manual: string;
  failed: string;
  timeout: string;
  pollErrorFallback: string;
  startErrorFallback: string;
  includeSnapshots: boolean;
  includeExactCount: boolean;
}

const JOB_KIND_CONFIG: Record<TableJobKind, JobKindConfig> = {
  recheck: {
    submitting: '已发起重新检查请求…',
    queued: '重新检查已触发，正在排队执行…',
    running: '正在重新核验表快照…',
    refreshing: '检查已结束，正在刷新状态…',
    completedToast: '重新检查已完成，状态已刷新。',
    superseded: '检查期间表状态或设置已更新，本次任务已作废，已刷新最新状态。',
    manual: '本次重新检查需要人工排查，请核对后端运行情况后重试。',
    failed: '重新检查任务执行失败，请稍后重试。',
    timeout: '重新检查仍在后台执行，可稍后点击“刷新”查看最新结果。',
    pollErrorFallback: '查询重新检查进度失败，请稍后刷新状态。',
    startErrorFallback: '发起重新检查失败，请稍后重试。',
    includeSnapshots: true,
    includeExactCount: true,
  },
  'exact-count': {
    submitting: '已发起精确计数请求…',
    queued: '精确计数已排队，等待执行…',
    running: '正在统计已验证快照的精确物理行数…',
    refreshing: '计数已结束，正在刷新物理行数…',
    completedToast: '精确计数已完成，结果已刷新。',
    superseded: '计数期间已验证快照已切换，本次结果已作废，可重新计数。',
    manual: '本次精确计数需要人工排查，请稍后重试。',
    failed: '精确计数未能完成，请稍后重试。',
    timeout: '精确计数仍在后台执行，可稍后刷新查看物理行数。',
    pollErrorFallback: '查询精确计数进度失败，请稍后刷新。',
    startErrorFallback: '发起精确计数失败，请稍后重试。',
    includeSnapshots: false,
    includeExactCount: true,
  },
};

export type TableJobPhase =
  | 'submitting'
  | 'queued'
  | 'running'
  | 'refreshing'
  | 'failed'
  | 'manual'
  | 'superseded'
  | 'timeout'
  | 'error';

export interface TableJobTrackerState {
  phase: TableJobPhase;
  jobId: string | null;
  message: string;
  requestId?: string | null;
}

export interface StartRecheckArgs {
  tableId: string;
  revision: number;
  etag?: string;
  domain?: string | null;
  tableLabel?: string;
  onReloadOnConflict?: () => void;
}

export interface StartExactCountArgs {
  tableId: string;
  revision: number;
  etag?: string;
  tableLabel?: string;
  onReloadOnConflict?: () => void;
}

export interface UseDataTableJobTrackerOptions {
  requestClient: RequestClient;
  queryClient: QueryClient;
  queryScope: QueryKeyScope;
  defaultDomainId?: string | null;
  /** 单表详情视图传入当前选中表编号；处理期间切到其他表时不再弹出串表通知。 */
  activeTableId?: string | null;
  scopeExtraKey?: string;
}

interface PollJobParams {
  kind: TableJobKind;
  tableId: string;
  jobId: string;
  domain?: string | null;
  controller: AbortController;
  launchScopeSignature: string;
  notifyOnComplete: boolean;
  tableLabel?: string;
}

interface LaunchJobParams {
  kind: TableJobKind;
  tableId: string;
  domain?: string | null;
  tableLabel?: string;
  idempotentKey: ReturnType<typeof useIdempotentKey>;
  fingerprint: string;
  request: (idempotencyKey: string, signal: AbortSignal) => Promise<ProbeTask>;
  onTaskAccepted?: (jobId: string) => void;
  onReloadOnConflict?: () => void;
}

/** 判断异步任务是否仍处于执行中（用于按钮禁用与防连点）。 */
export function isTableJobInFlight(state: TableJobTrackerState | null | undefined): boolean {
  return Boolean(
    state &&
      (state.phase === 'submitting' ||
        state.phase === 'queued' ||
        state.phase === 'running' ||
        state.phase === 'refreshing'),
  );
}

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

function buildScopeSignature(scope: QueryKeyScope, extraKey?: string): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainId ?? '__all__',
    scope.release === null ? 'none' : String(scope.release),
    scope.changeSetId ?? 'published',
    extraKey ?? '',
  ].join('::');
}

function patchRecord<T>(
  prev: Record<string, T>,
  key: string,
  value: T | null,
): Record<string, T> {
  if (value === null) {
    if (!(key in prev)) {
      return prev;
    }
    const next = { ...prev };
    delete next[key];
    return next;
  }
  return { ...prev, [key]: value };
}

/**
 * 管理单表重新检查（管理员/负责人/建模者）与精确计数（仅管理员）的在途轮询、幂等重试、412 冲突恢复与作用域清理。
 * 轮询到 job.state === 'succeeded' 后统一刷新关联查询缓存，由界面展示真实最新结论，绝不直接宣称核验通过。
 */
export function useDataTableJobTracker({
  requestClient,
  queryClient,
  queryScope,
  defaultDomainId = null,
  activeTableId,
  scopeExtraKey,
}: UseDataTableJobTrackerOptions) {
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const recheckIdempotentKey = useIdempotentKey();
  const exactCountIdempotentKey = useIdempotentKey();

  const scopeSignature = buildScopeSignature(queryScope, scopeExtraKey);
  const scopeSignatureRef = useRef(scopeSignature);
  scopeSignatureRef.current = scopeSignature;
  const prevScopeSignatureRef = useRef(scopeSignature);

  const activeTableIdRef = useRef(activeTableId);
  activeTableIdRef.current = activeTableId;

  const [recheckStatesById, setRecheckStatesById] = useState<
    Record<string, TableJobTrackerState>
  >({});
  const [recheckErrorsById, setRecheckErrorsById] = useState<Record<string, UiErrorInfo>>({});
  const [exactCountStatesById, setExactCountStatesById] = useState<
    Record<string, TableJobTrackerState>
  >({});
  const [exactCountErrorsById, setExactCountErrorsById] = useState<
    Record<string, UiErrorInfo>
  >({});

  const controllersRef = useRef<Record<TableJobKind, Map<string, AbortController>>>({
    recheck: new Map(),
    'exact-count': new Map(),
  });
  const trackedExactCountJobIdsRef = useRef<Set<string>>(new Set());

  const abortAll = useCallback(() => {
    for (const kindMap of Object.values(controllersRef.current)) {
      for (const controller of kindMap.values()) {
        controller.abort();
      }
      kindMap.clear();
    }
  }, []);

  useEffect(() => {
    if (prevScopeSignatureRef.current === scopeSignature) {
      return;
    }
    prevScopeSignatureRef.current = scopeSignature;
    abortAll();
    trackedExactCountJobIdsRef.current.clear();
    recheckIdempotentKey.resetKey();
    exactCountIdempotentKey.resetKey();
    setRecheckStatesById({});
    setRecheckErrorsById({});
    setExactCountStatesById({});
    setExactCountErrorsById({});
  }, [abortAll, exactCountIdempotentKey, recheckIdempotentKey, scopeSignature]);

  useEffect(() => abortAll, [abortAll]);

  const setJobState = useCallback(
    (kind: TableJobKind, tableId: string, nextState: TableJobTrackerState | null) => {
      const setter = kind === 'recheck' ? setRecheckStatesById : setExactCountStatesById;
      setter((prev) => patchRecord(prev, tableId, nextState));
    },
    [],
  );

  const setJobError = useCallback(
    (kind: TableJobKind, tableId: string, nextError: UiErrorInfo | null) => {
      const setter = kind === 'recheck' ? setRecheckErrorsById : setExactCountErrorsById;
      setter((prev) => patchRecord(prev, tableId, nextError));
    },
    [],
  );

  const pollJob = useCallback(
    async ({
      kind,
      tableId,
      jobId,
      domain,
      controller,
      launchScopeSignature,
      notifyOnComplete,
      tableLabel,
    }: PollJobParams): Promise<void> => {
      const copy = JOB_KIND_CONFIG[kind];
      const controllers = controllersRef.current[kind];
      let transientErrors = 0;

      try {
        for (let attempt = 0; attempt < JOB_MAX_POLL_ATTEMPTS; attempt += 1) {
          if (attempt > 0) {
            const waited = await waitWithAbort(JOB_POLL_INTERVAL_MS, controller.signal);
            if (!waited || scopeSignatureRef.current !== launchScopeSignature) {
              return;
            }
          }

          let job: DataJob;
          try {
            job = await getDataStatusJob(requestClient, jobId, {
              domain,
              signal: controller.signal,
            });
            transientErrors = 0;
          } catch (pollError: unknown) {
            if (
              isAbortOrStaleError(pollError) ||
              scopeSignatureRef.current !== launchScopeSignature
            ) {
              return;
            }
            const retryable =
              pollError instanceof ApiProblemError && pollError.problem.retryable;
            if (retryable && transientErrors < JOB_MAX_TRANSIENT_ERRORS) {
              transientErrors += 1;
              continue;
            }
            const parsed = toUiError(pollError, copy.pollErrorFallback);
            setJobState(kind, tableId, {
              phase: 'error',
              jobId,
              message: parsed.message,
              requestId: parsed.requestId,
            });
            return;
          }

          if (controller.signal.aborted || scopeSignatureRef.current !== launchScopeSignature) {
            return;
          }

          if (!isTerminalDataJobState(job.state)) {
            setJobState(kind, tableId, {
              phase: job.state === 'running' ? 'running' : 'queued',
              jobId,
              message: job.state === 'running' ? copy.running : copy.queued,
            });
            continue;
          }

          if (job.state === 'succeeded') {
            setJobState(kind, tableId, {
              phase: 'refreshing',
              jobId,
              message: copy.refreshing,
            });
          }

          await invalidateDataStatusQueries(queryClient, queryScope, {
            tableId,
            includeSnapshots: copy.includeSnapshots,
            includeExactCount: copy.includeExactCount,
          });

          if (scopeSignatureRef.current !== launchScopeSignature) {
            return;
          }

          if (job.state === 'succeeded') {
            setJobState(kind, tableId, null);
            const switchedToOtherTable =
              activeTableIdRef.current !== undefined && activeTableIdRef.current !== tableId;
            if (notifyOnComplete && !switchedToOtherTable) {
              const title = tableLabel
                ? `${tableLabel}：${copy.completedToast}`
                : copy.completedToast;
              show({ title, tone: 'info' });
            }
            return;
          }

          const terminalPhase =
            job.state === 'superseded'
              ? 'superseded'
              : job.state === 'manual'
                ? 'manual'
                : 'failed';
          setJobState(kind, tableId, {
            phase: terminalPhase,
            jobId,
            message: copy[terminalPhase],
          });
          return;
        }

        if (scopeSignatureRef.current === launchScopeSignature) {
          setJobState(kind, tableId, {
            phase: 'timeout',
            jobId,
            message: copy.timeout,
          });
        }
      } finally {
        if (controllers.get(tableId) === controller) {
          controllers.delete(tableId);
        }
      }
    },
    [queryClient, queryScope, requestClient, setJobState, show],
  );

  const launchJob = useCallback(
    async ({
      kind,
      tableId,
      domain,
      tableLabel,
      idempotentKey,
      fingerprint,
      request,
      onTaskAccepted,
      onReloadOnConflict,
    }: LaunchJobParams): Promise<void> => {
      const copy = JOB_KIND_CONFIG[kind];
      const controllers = controllersRef.current[kind];
      if (controllers.has(tableId)) {
        return;
      }

      const launchScopeSignature = scopeSignature;
      const controller = new AbortController();
      controllers.set(tableId, controller);
      setJobError(kind, tableId, null);

      const idempotencyKey = idempotentKey.resolveKey(fingerprint);
      setJobState(kind, tableId, {
        phase: 'submitting',
        jobId: null,
        message: copy.submitting,
      });

      let jobId = '';
      try {
        const task = await request(idempotencyKey, controller.signal);
        jobId = task.jobId;
        onTaskAccepted?.(jobId);
        idempotentKey.resetKey();
      } catch (error: unknown) {
        if (controllers.get(tableId) === controller) {
          controllers.delete(tableId);
        }
        if (scopeSignatureRef.current !== launchScopeSignature) {
          return;
        }
        setJobState(kind, tableId, null);

        const conflict = getVersionConflictInfo(error);
        if (conflict) {
          idempotentKey.resetKey();
          setJobError(kind, tableId, toUiError(error));
          notifyConflict(conflict, () => {
            setJobError(kind, tableId, null);
            void invalidateDataStatusQueries(queryClient, queryScope, {
              tableId,
              includeDetail: true,
              includeSnapshots: copy.includeSnapshots,
              includeExactCount: copy.includeExactCount,
            });
            onReloadOnConflict?.();
          });
          return;
        }
        if (shouldIgnoreWriteError(error)) {
          return;
        }
        setJobError(kind, tableId, toUiError(error, copy.startErrorFallback));
        return;
      }

      if (controller.signal.aborted || scopeSignatureRef.current !== launchScopeSignature) {
        if (controllers.get(tableId) === controller) {
          controllers.delete(tableId);
        }
        return;
      }

      setJobState(kind, tableId, {
        phase: 'queued',
        jobId,
        message: copy.queued,
      });

      await pollJob({
        kind,
        tableId,
        jobId,
        domain,
        controller,
        launchScopeSignature,
        notifyOnComplete: true,
        tableLabel,
      });
    },
    [notifyConflict, pollJob, queryClient, queryScope, scopeSignature, setJobError, setJobState],
  );

  /** 触发单表重新检查（POST /tables/{id}/recheck?domain），携带 If-Match 与幂等键。 */
  const startRecheck = useCallback(
    async ({
      tableId,
      revision,
      etag,
      domain,
      tableLabel,
      onReloadOnConflict,
    }: StartRecheckArgs) => {
      const effectiveDomain = domain !== undefined ? domain : defaultDomainId;
      const effectiveEtag = etag ?? formatRevisionEtag(revision);
      await launchJob({
        kind: 'recheck',
        tableId,
        domain: effectiveDomain,
        tableLabel,
        idempotentKey: recheckIdempotentKey,
        fingerprint: JSON.stringify({
          op: 'data-table:recheck',
          tableId,
          etag: effectiveEtag,
          domain: effectiveDomain ?? null,
        }),
        request: (idempotencyKey, signal) =>
          recheckDataTable(requestClient, tableId, {
            domain: effectiveDomain,
            etag: effectiveEtag,
            idempotencyKey,
            signal,
          }),
        onReloadOnConflict,
      });
    },
    [defaultDomainId, launchJob, recheckIdempotentKey, requestClient],
  );

  /** 管理员发起已验证快照精确计数（POST /tables/{id}/exact-count），携带 If-Match 与幂等键。 */
  const startExactCount = useCallback(
    async ({ tableId, revision, etag, tableLabel, onReloadOnConflict }: StartExactCountArgs) => {
      const effectiveEtag = etag ?? formatRevisionEtag(revision);
      await launchJob({
        kind: 'exact-count',
        tableId,
        tableLabel,
        idempotentKey: exactCountIdempotentKey,
        fingerprint: JSON.stringify({
          op: 'data-table:exact-count',
          tableId,
          etag: effectiveEtag,
        }),
        request: (idempotencyKey, signal) =>
          startDataExactCount(requestClient, tableId, {
            etag: effectiveEtag,
            idempotencyKey,
            signal,
          }),
        onTaskAccepted: (jobId) => {
          trackedExactCountJobIdsRef.current.add(jobId);
        },
        onReloadOnConflict,
      });
    },
    [exactCountIdempotentKey, launchJob, requestClient],
  );

  /** 当单表精确计数读取返回 queued/running 且带 jobId 时，仅对当前选中表续跟该在途任务。 */
  const trackExactCountJob = useCallback(
    (tableId: string, jobId: string) => {
      const trimmed = jobId.trim();
      const controllers = controllersRef.current['exact-count'];
      if (
        !trimmed ||
        controllers.has(tableId) ||
        trackedExactCountJobIdsRef.current.has(trimmed)
      ) {
        return;
      }
      trackedExactCountJobIdsRef.current.add(trimmed);
      const controller = new AbortController();
      controllers.set(tableId, controller);

      setJobState('exact-count', tableId, {
        phase: 'running',
        jobId: trimmed,
        message: JOB_KIND_CONFIG['exact-count'].running,
      });

      void pollJob({
        kind: 'exact-count',
        tableId,
        jobId: trimmed,
        controller,
        launchScopeSignature: scopeSignature,
        notifyOnComplete: false,
      });
    },
    [pollJob, scopeSignature, setJobState],
  );

  const clearRecheckState = useCallback(
    (tableId: string) => {
      setJobState('recheck', tableId, null);
      setJobError('recheck', tableId, null);
    },
    [setJobError, setJobState],
  );

  const clearExactCountState = useCallback(
    (tableId: string) => {
      setJobState('exact-count', tableId, null);
      setJobError('exact-count', tableId, null);
    },
    [setJobError, setJobState],
  );

  return {
    recheckStatesById,
    recheckErrorsById,
    exactCountStatesById,
    exactCountErrorsById,
    startRecheck,
    startExactCount,
    trackExactCountJob,
    clearRecheckState,
    clearExactCountState,
  };
}
