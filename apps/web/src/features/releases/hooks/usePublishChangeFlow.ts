// 整单发布编排 Hook：携整单 ETag 与运行号执行原子发布，同步会话发布号、支持未知回执同键重试与 409 checks_outdated 重查跟踪，绝不自动发布。
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import {
  useRequestClient,
  useSessionController,
} from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  useIdempotentKey,
} from '../../../shared/api/accessApi';
import type { ChangeSet } from '../../../shared/api/changes';
import { getCheckRun } from '../../../shared/api/checkRuns';
import {
  invalidateReleaseQueries,
  listReleasesWithMeta,
  publishChangeWithMeta,
  type PublishReceipt,
} from '../../../shared/api/releases';
import { ApiProblemError, type ParsedProblem } from '../../../shared/api/requests';
import {
  type HealthReport,
  invalidateReviewQueries,
  type ReviewSubmission,
} from '../../../shared/api/reviews';

export type PublishFlowPhase =
  | 'idle'
  | 'publishing'
  | 'rechecking'
  | 'recheck_ready'
  | 'recheck_blocked'
  | 'succeeded'
  | 'failed';

export type PublishErrorKind =
  | 'unknown'
  | 'base_outdated'
  | 'approvals_outdated'
  | 'publication_blocked'
  | 'checks_outdated'
  | 'conflict'
  | 'forbidden'
  | 'not_found'
  | 'state_conflict'
  | 'recheck_failed'
  | 'generic';

export interface PublishFlowError {
  kind: PublishErrorKind;
  code: string;
  step?: string;
  message: string;
  requestId: string | null;
  reportRunId?: string;
  fieldErrors: Array<{ pointer: string; reason: string }>;
  /** 回执未知时沿用同一目标、运行号与原幂等键重试发布。 */
  canRetrySameRun: boolean;
  retryRunId: string | null;
  /** 重查进度读取失败时可继续跟踪同一重查运行号。 */
  canResumeRecheck: boolean;
}

export interface PublishSuccessMeta {
  /** 本次发布响应是否已推进会话层的 currentRelease。 */
  releaseAdvanced: boolean;
}

export interface UsePublishChangeFlowOptions {
  change: ChangeSet;
  submission: ReviewSubmission | null;
  /** 仅当正在查看最新送审版且该版详情与检查证据均已载入时允许发布。 */
  isCurrentSubmissionView: boolean;
  isCheckEvidenceLoaded: boolean;
  viewIdentity: string;
  onPublished?: (receipt: PublishReceipt, meta: PublishSuccessMeta) => void;
}

export interface UsePublishChangeFlowResult {
  phase: PublishFlowPhase;
  isBusy: boolean;
  canPublish: boolean;
  /** 当前准备用于发布的检查运行号（初始为送审运行号，重查通过后切换为重查运行号）。 */
  targetRunId: string | null;
  /** 409 checks_outdated 返回的发布重查运行号。 */
  recheckRunId: string | null;
  recheckReport: HealthReport | null;
  error: PublishFlowError | null;
  publishedReceipt: PublishReceipt | null;
  /** 确认后以当前送审运行号或已通过的重查运行号发起一次正式发布。 */
  confirmPublish: (overrideRunId?: string) => Promise<void>;
  /** 回执未知时严格沿用原目标、原运行号与原幂等键重试发布。 */
  retryPublishSameRun: () => Promise<void>;
  /** 409 checks_outdated 重查通过后，由用户显式点击继续发布（换新运行号与新幂等键）。 */
  continuePublishWithRecheck: () => Promise<void>;
  /** 重查轮询读错后继续跟踪同一重查运行号。 */
  resumeRecheckPolling: () => Promise<void>;
  resetFlow: () => void;
}

const POLL_DELAYS_MS = [500, 800, 1200, 1600, 2000] as const;

const UNKNOWN_RESULT_MESSAGE =
  '未收到发布结果，本次发布状态待确认。请点击“重试发布”沿用原请求确认结果。';

function createPublishError(
  kind: PublishErrorKind,
  message: string,
  overrides: Partial<Omit<PublishFlowError, 'kind' | 'message'>> = {},
): PublishFlowError {
  return {
    kind,
    code: overrides.code ?? kind,
    step: overrides.step,
    message,
    requestId: overrides.requestId ?? null,
    reportRunId: overrides.reportRunId,
    fieldErrors: overrides.fieldErrors ?? [],
    canRetrySameRun: overrides.canRetrySameRun ?? false,
    retryRunId: overrides.retryRunId ?? null,
    canResumeRecheck: overrides.canResumeRecheck ?? false,
  };
}

interface MappedPublishProblem {
  error: PublishFlowError;
  resetIdem: boolean;
  invalidateMode: 'none' | 'review' | 'release';
}

/** 将服务端返回的 Problem 统一映射为可恢复的发布错误结构，收敛重复字段构造。 */
function mapPublishProblem(problem: ParsedProblem, capturedRunId: string): MappedPublishProblem {
  const { status, code, step, detail, title, requestId, runId: problemRunId, fieldErrors } = problem;
  const serverMessage = detail || title;
  const baseOverrides = {
    code,
    step,
    requestId,
    reportRunId: problemRunId,
    fieldErrors,
  };

  if (status === 409) {
    if (code === 'checks_outdated') {
      return {
        error: createPublishError(
          'checks_outdated',
          serverMessage || '检查输入已变化，请重新载入后再发布。',
          baseOverrides,
        ),
        resetIdem: true,
        invalidateMode: 'none',
      };
    }
    if (code === 'base_outdated') {
      return {
        error: createPublishError(
          'base_outdated',
          serverMessage || '有新的线上发布修改了单内定义，请重开并同步最新发布。',
          baseOverrides,
        ),
        resetIdem: true,
        invalidateMode: 'none',
      };
    }
    if (code === 'approvals_outdated') {
      return {
        error: createPublishError(
          'approvals_outdated',
          serverMessage || '审批范围或批准资格已变化，请重开并重新送审。',
          baseOverrides,
        ),
        resetIdem: true,
        invalidateMode: 'review',
      };
    }
    if (code === 'publication_blocked') {
      return {
        error: createPublishError(
          'publication_blocked',
          serverMessage || '发布核对发现阻断问题，本次发布未生效。',
          baseOverrides,
        ),
        resetIdem: true,
        invalidateMode: 'none',
      };
    }
    return {
      error: createPublishError(
        'state_conflict',
        serverMessage || '改动单状态已变化，请重新载入核对。',
        baseOverrides,
      ),
      resetIdem: true,
      invalidateMode: 'release',
    };
  }

  if (status === 403) {
    return {
      error: createPublishError(
        'forbidden',
        serverMessage || '你当前无权发布此改动单，请重新载入核对。',
        baseOverrides,
      ),
      resetIdem: true,
      invalidateMode: 'review',
    };
  }

  if (status === 404) {
    return {
      error: createPublishError(
        'not_found',
        serverMessage || '未找到这条改动单，或你已无权查看。',
        baseOverrides,
      ),
      resetIdem: true,
      invalidateMode: 'none',
    };
  }

  if (status === 400 || status === 422) {
    return {
      error: createPublishError(
        'generic',
        serverMessage || '发布请求参数无效，请重新载入后再试。',
        baseOverrides,
      ),
      resetIdem: true,
      invalidateMode: 'none',
    };
  }

  // 网络断连、5xx 或 429 导致回执未知：保留原幂等键与原运行号供显式安全重试
  return {
    error: createPublishError('unknown', UNKNOWN_RESULT_MESSAGE, {
      ...baseOverrides,
      canRetrySameRun: true,
      retryRunId: capturedRunId,
    }),
    resetIdem: false,
    invalidateMode: 'none',
  };
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('已取消等待。', 'AbortError'));
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      window.clearTimeout(timer);
      reject(new DOMException('已取消等待。', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 严格判定发布重查运行是否完成且无阻断：
 * 仅在 runId、changeId、revision 一致，stage 为 publish/submit，run.state === 'complete'、
 * run.current === true 且完整 counts.blocking === 0 时判为可继续发布。
 */
function evaluatePublishRecheckRun(
  report: HealthReport,
  expectedRunId: string,
  expectedChangeId: string,
  expectedRevision: number,
):
  | { verdict: 'pending' }
  | { verdict: 'ready' }
  | { verdict: 'blocked'; blockingCount: number }
  | { verdict: 'stale'; message: string }
  | { verdict: 'failed'; message: string } {
  const run = report.run;
  if (!run) {
    return { verdict: 'failed', message: '未读取到重查运行信息，请重试。' };
  }

  if (
    run.runId !== expectedRunId ||
    (run.stage !== 'publish' && run.stage !== 'submit') ||
    run.changeId !== expectedChangeId ||
    run.revision !== expectedRevision
  ) {
    return {
      verdict: 'stale',
      message: '重查运行与当前改动单或修订不一致，请重新载入后再试。',
    };
  }

  if (run.state === 'queued' || run.state === 'running') {
    return { verdict: 'pending' };
  }

  if (run.state !== 'complete') {
    return {
      verdict: 'failed',
      message:
        run.message ||
        (run.state === 'timeout'
          ? '发布重查超时，请查看检查报告或重新尝试发布。'
          : '发布重查未完成，请查看检查报告。'),
    };
  }

  if (run.current !== true) {
    return {
      verdict: 'stale',
      message: '本次发布重查结果已过时，请重新载入后再试。',
    };
  }

  if (
    !report.counts ||
    typeof report.counts.blocking !== 'number' ||
    !Number.isFinite(report.counts.blocking) ||
    report.counts.blocking < 0
  ) {
    return {
      verdict: 'failed',
      message: '重查计数不完整，未能确认是否无阻断，请查看检查报告。',
    };
  }

  if (report.counts.blocking > 0) {
    return { verdict: 'blocked', blockingCount: report.counts.blocking };
  }

  if (run.state === 'complete' && report.counts.blocking === 0) {
    return { verdict: 'ready' };
  }

  return {
    verdict: 'failed',
    message: '重查状态异常，请查看检查报告。',
  };
}

/** 管理整单原子发布、会话发布号同步、未知回执同键恢复与 checks_outdated 发布重查跟踪。 */
export function usePublishChangeFlow({
  change,
  submission,
  isCurrentSubmissionView,
  isCheckEvidenceLoaded,
  viewIdentity,
  onPublished,
}: UsePublishChangeFlowOptions): UsePublishChangeFlowResult {
  const sessionController = useSessionController();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const location = useLocation();
  const publishIdem = useIdempotentKey();

  const { scopeKey, isScopeCurrent, requestedChangeId } = activeChange;
  const submissionRunId = submission?.runId ?? null;

  const canPublish =
    change.status === 'approved' &&
    change.operations.includes('publish') &&
    isCurrentSubmissionView &&
    isCheckEvidenceLoaded &&
    Boolean(submissionRunId);

  // 生存期边界严格绑定身份/代次/域/发布、目标单、修订号、展示版本、页头工作单与路由键
  const flowBoundary = [
    scopeKey,
    change.id,
    String(change.revision),
    viewIdentity,
    requestedChangeId ?? '',
    location.key,
  ].join('|');

  const [phase, setPhase] = useState<PublishFlowPhase>('idle');
  const [recheckRunId, setRecheckRunId] = useState<string | null>(null);
  const [recheckReport, setRecheckReport] = useState<HealthReport | null>(null);
  const [error, setError] = useState<PublishFlowError | null>(null);
  const [publishedReceipt, setPublishedReceipt] = useState<PublishReceipt | null>(null);

  const isMountedRef = useRef(true);
  const attemptSeqRef = useRef(0);
  const pollAbortControllerRef = useRef<AbortController | null>(null);
  const liveBoundaryRef = useRef(flowBoundary);
  const prevBoundaryRef = useRef(flowBoundary);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      attemptSeqRef.current += 1;
      pollAbortControllerRef.current?.abort();
      pollAbortControllerRef.current = null;
    };
  }, []);

  // 切版、切单、切工作单、切作用域或前进后退时在布局阶段立即中止旧重查轮询并使旧回执失效
  useLayoutEffect(() => {
    liveBoundaryRef.current = flowBoundary;
    if (prevBoundaryRef.current === flowBoundary) {
      return;
    }
    prevBoundaryRef.current = flowBoundary;
    attemptSeqRef.current += 1;
    pollAbortControllerRef.current?.abort();
    pollAbortControllerRef.current = null;
    publishIdem.resetKey();
    setPhase('idle');
    setRecheckRunId(null);
    setRecheckReport(null);
    setError(null);
    setPublishedReceipt(null);
  }, [flowBoundary, publishIdem]);

  const resetFlow = useCallback(() => {
    attemptSeqRef.current += 1;
    pollAbortControllerRef.current?.abort();
    pollAbortControllerRef.current = null;
    publishIdem.resetKey();
    setPhase('idle');
    setRecheckRunId(null);
    setRecheckReport(null);
    setError(null);
    setPublishedReceipt(null);
  }, [publishIdem]);

  const pollRecheckRun = useCallback(
    async (
      runId: string,
      attemptId: number,
      controller: AbortController,
      captured: {
        boundary: string;
        scopeKey: string;
        changeId: string;
        revision: number;
      },
    ): Promise<void> => {
      const isCurrent = (): boolean =>
        isMountedRef.current &&
        !controller.signal.aborted &&
        attemptSeqRef.current === attemptId &&
        liveBoundaryRef.current === captured.boundary &&
        isScopeCurrent(captured.scopeKey);

      setRecheckRunId(runId);
      setRecheckReport(null);
      setError(null);
      setPhase('rechecking');

      try {
        let pollIndex = 0;
        while (isCurrent()) {
          const latestReport = await getCheckRun(requestClient, runId, controller.signal);
          if (!isCurrent()) {
            return;
          }
          setRecheckReport(latestReport);

          const verdict = evaluatePublishRecheckRun(
            latestReport,
            runId,
            captured.changeId,
            captured.revision,
          );

          if (verdict.verdict === 'pending') {
            const delay = POLL_DELAYS_MS[Math.min(pollIndex, POLL_DELAYS_MS.length - 1)] ?? 2000;
            pollIndex += 1;
            await sleepWithAbort(delay, controller.signal);
            continue;
          }

          if (verdict.verdict === 'blocked') {
            setPhase('recheck_blocked');
            return;
          }

          if (verdict.verdict === 'stale') {
            setPhase('failed');
            setError(
              createPublishError('conflict', verdict.message, {
                code: 'checks_outdated',
                reportRunId: runId,
              }),
            );
            return;
          }

          if (verdict.verdict === 'failed') {
            setPhase('failed');
            setError(
              createPublishError('recheck_failed', verdict.message, {
                reportRunId: runId,
              }),
            );
            return;
          }

          // 重查通过后停在 recheck_ready，等待用户明确点击“继续发布”，绝不自动发布
          setPhase('recheck_ready');
          return;
        }
      } catch (caught: unknown) {
        if (shouldIgnoreReadError(caught) || !isCurrent()) {
          return;
        }
        const uiError = toUiError(caught, '读取发布重查进度失败，请重试。');
        setPhase('failed');
        setError(
          createPublishError('recheck_failed', uiError.message, {
            code: caught instanceof ApiProblemError ? caught.problem.code : 'poll_error',
            requestId: uiError.requestId,
            reportRunId: runId,
            canResumeRecheck: true,
          }),
        );
      }
    },
    [isScopeCurrent, requestClient],
  );

  const executePublish = useCallback(
    async (runId: string): Promise<void> => {
      if (!canPublish || phase === 'publishing' || phase === 'rechecking') {
        return;
      }

      attemptSeqRef.current += 1;
      const attemptId = attemptSeqRef.current;
      pollAbortControllerRef.current?.abort();
      const controller = new AbortController();
      pollAbortControllerRef.current = controller;

      const dispatchSnapshot = sessionController.getSnapshot();
      const captured = {
        boundary: flowBoundary,
        scopeKey,
        queryScope: workspace.queryScope,
        changeId: change.id,
        revision: change.revision,
        etag: formatRevisionEtag(change.revision),
        runId,
      };

      const isCurrent = (): boolean =>
        isMountedRef.current &&
        !controller.signal.aborted &&
        attemptSeqRef.current === attemptId &&
        liveBoundaryRef.current === captured.boundary &&
        isScopeCurrent(captured.scopeKey);

      const idemKey = publishIdem.resolveKey(
        `publish|${captured.changeId}|${captured.revision}|${captured.runId}`,
      );

      setError(null);
      setPhase('publishing');

      try {
        // 已发出的发布请求不随视图切换中断监听：若最终落库则同步发布号与缓存，但不抢导航也不在旧视图误报
        const result = await publishChangeWithMeta(
          requestClient,
          captured.changeId,
          { runId: captured.runId },
          {
            etag: captured.etag,
            idempotencyKey: idemKey,
          },
        );
        const { receipt, headerRelease, idempotentReplayed } = result;
        const wasCurrentBeforeSync = isCurrent();

        // 即时发布回执是可信下界；同快照内单调推进 currentRelease，不变更 epoch/CSRF 也不清缓存
        const trustworthyRelease = idempotentReplayed
          ? receipt.release
          : Math.max(receipt.release, headerRelease ?? 0);
        const releaseAdvanced = sessionController.syncCurrentRelease(
          trustworthyRelease,
          dispatchSnapshot,
        );

        // 幂等重放只带首次发布的原发布号，静默通过非历史列表头核对是否有更新的当前发布号
        if (idempotentReplayed && dispatchSnapshot) {
          void listReleasesWithMeta(requestClient, { pageSize: 1 })
            .then((probe) => {
              if (probe.currentRelease !== null) {
                sessionController.syncCurrentRelease(probe.currentRelease, dispatchSnapshot);
              }
            })
            .catch(() => {
              // 静默兜底失败不影响已确认的发布结果
            });
        }

        void invalidateReleaseQueries(queryClient, captured.queryScope, {
          changeId: captured.changeId,
          release: receipt.release,
        });

        if (!wasCurrentBeforeSync) {
          return;
        }

        // 只退出本次发布的工作单，保留审阅详情、分组及用户另选的草稿。
        activeChange.leaveChangeIfCurrent(captured.changeId, captured.scopeKey);
        publishIdem.resetKey();
        setPublishedReceipt(receipt);
        setRecheckRunId(null);
        setRecheckReport(null);
        setPhase('succeeded');
        onPublished?.(receipt, { releaseAdvanced });
      } catch (caught: unknown) {
        if (shouldIgnoreWriteError(caught) || !isCurrent()) {
          return;
        }

        const conflict = getVersionConflictInfo(caught);
        if (conflict) {
          publishIdem.resetKey();
          void invalidateReviewQueries(queryClient, captured.queryScope, {
            changeId: captured.changeId,
          });
          setPhase('failed');
          setError(
            createPublishError(
              'conflict',
              '改动单刚被更新，本次发布未生效，请重新载入后再核对。',
              { code: 'precondition_failed', requestId: conflict.requestId },
            ),
          );
          return;
        }

        if (caught instanceof ApiProblemError) {
          if (
            caught.problem.status === 409 &&
            caught.problem.code === 'checks_outdated' &&
            caught.problem.runId
          ) {
            publishIdem.resetKey();
            await pollRecheckRun(caught.problem.runId, attemptId, controller, captured);
            return;
          }

          const mapped = mapPublishProblem(caught.problem, captured.runId);
          if (mapped.resetIdem) {
            publishIdem.resetKey();
          }
          if (mapped.invalidateMode === 'review') {
            void invalidateReviewQueries(queryClient, captured.queryScope, {
              changeId: captured.changeId,
            });
          } else if (mapped.invalidateMode === 'release') {
            void invalidateReleaseQueries(queryClient, captured.queryScope, {
              changeId: captured.changeId,
            });
          }
          setPhase('failed');
          setError(mapped.error);
          return;
        }

        const uiError = toUiError(caught, UNKNOWN_RESULT_MESSAGE);
        setPhase('failed');
        setError(
          createPublishError('unknown', UNKNOWN_RESULT_MESSAGE, {
            requestId: uiError.requestId,
            canRetrySameRun: true,
            retryRunId: captured.runId,
          }),
        );
      }
    },
    [
      activeChange,
      canPublish,
      change.id,
      change.revision,
      flowBoundary,
      isScopeCurrent,
      onPublished,
      phase,
      pollRecheckRun,
      publishIdem,
      queryClient,
      requestClient,
      scopeKey,
      sessionController,
      workspace.queryScope,
    ],
  );

  const confirmPublish = useCallback(
    async (overrideRunId?: string): Promise<void> => {
      const effectiveRunId = overrideRunId ?? submissionRunId;
      if (!effectiveRunId) {
        return;
      }
      await executePublish(effectiveRunId);
    },
    [executePublish, submissionRunId],
  );

  const retryPublishSameRun = useCallback(async (): Promise<void> => {
    const retryTarget = error?.canRetrySameRun ? error.retryRunId : null;
    if (!retryTarget) {
      return;
    }
    await executePublish(retryTarget);
  }, [error, executePublish]);

  const continuePublishWithRecheck = useCallback(async (): Promise<void> => {
    if (phase !== 'recheck_ready' || !recheckRunId) {
      return;
    }
    await executePublish(recheckRunId);
  }, [executePublish, phase, recheckRunId]);

  const resumeRecheckPolling = useCallback(async (): Promise<void> => {
    if (!recheckRunId || phase === 'rechecking' || phase === 'publishing') {
      return;
    }
    attemptSeqRef.current += 1;
    const attemptId = attemptSeqRef.current;
    pollAbortControllerRef.current?.abort();
    const controller = new AbortController();
    pollAbortControllerRef.current = controller;
    await pollRecheckRun(recheckRunId, attemptId, controller, {
      boundary: flowBoundary,
      scopeKey,
      changeId: change.id,
      revision: change.revision,
    });
  }, [change.id, change.revision, flowBoundary, phase, pollRecheckRun, recheckRunId, scopeKey]);

  const isBusy = phase === 'publishing' || phase === 'rechecking';
  const targetRunId =
    phase === 'recheck_ready' && recheckRunId ? recheckRunId : submissionRunId;

  return {
    phase,
    isBusy,
    canPublish,
    targetRunId,
    recheckRunId,
    recheckReport,
    error,
    publishedReceipt,
    confirmPublish,
    retryPublishSameRun,
    continuePublishWithRecheck,
    resumeRecheckPolling,
    resetFlow,
  };
}
