// 草稿送审编排 Hook：将启动检查、轮询正式检查运行、严格核对同单同修订完整无阻断与提交审批合为一次可恢复流程。
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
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
import { ApiProblemError } from '../../../shared/api/requests';
import {
  type HealthReport,
  invalidateReviewQueries,
  startChangeCheck,
  type SubmissionReceipt,
  submitChange,
} from '../../../shared/api/reviews';
import {
  getDirectReasonDraft,
  setDirectReasonDraft,
  syncReviewDraftAuthScope,
} from '../model/reviewDraftStore';

export type SubmitFlowPhase =
  | 'idle'
  | 'starting_check'
  | 'polling_check'
  | 'blocked'
  | 'submitting'
  | 'succeeded'
  | 'failed';

export interface SubmitFlowError {
  message: string;
  requestId: string | null;
  kind: 'conflict' | 'forbidden' | 'not_found' | 'rejected' | 'generic';
  /** 服务端返回的未通过核对步骤（如 consumers、removal、actions 等）。 */
  step?: string;
  fieldErrors?: Array<{ pointer: string; reason: string }>;
  /** 检查已通过且仅提交结果未知时，沿用同一运行号与原幂等键重试提交。 */
  canRetrySubmitOnly: boolean;
}

export interface UseSubmitReviewFlowOptions {
  change: ChangeSet;
  /** 当前界面是否正展示该改动单的草稿视图；切往历史送审版时立即中止旧轮询并禁止自动提交。 */
  isDraftViewActive: boolean;
  /** 当前展示视图标识（'draft' 或送审版本号），作为切版生存期边界的一部分。 */
  viewIdentity: string;
  onSubmitted?: (receipt: SubmissionReceipt) => void;
}

export interface UseSubmitReviewFlowResult {
  phase: SubmitFlowPhase;
  isBusy: boolean;
  canStart: boolean;
  requiresDirectReason: boolean;
  directReason: string;
  setDirectReason: (next: string) => void;
  directReasonError: string | null;
  activeRunId: string | null;
  report: HealthReport | null;
  error: SubmitFlowError | null;
  startSubmitFlow: () => Promise<void>;
  retrySubmitWithVerifiedRun: () => Promise<void>;
  resetFlow: () => void;
}

const POLL_DELAYS_MS = [500, 800, 1200, 1600, 2000] as const;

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
 * 严格判定一次检查运行是否满足自动提交条件：
 * 仅在 runId、stage='submit'、changeId、revision 精确一致，run.state === 'complete'、
 * run.current === true 且完整 counts.blocking === 0 时判为通过，绝不凭单页 items 推断通过。
 */
function evaluateCheckRunForSubmit(
  report: HealthReport,
  expectedRunId: string,
  expectedChangeId: string,
  expectedRevision: number,
):
  | { verdict: 'pending' }
  | { verdict: 'pass' }
  | { verdict: 'blocked'; blockingCount: number }
  | { verdict: 'stale'; message: string }
  | { verdict: 'failed'; message: string } {
  const run = report.run;
  if (!run) {
    return { verdict: 'failed', message: '未读取到检查运行信息，请重新检查。' };
  }

  if (
    run.runId !== expectedRunId ||
    run.stage !== 'submit' ||
    run.changeId !== expectedChangeId ||
    run.revision !== expectedRevision
  ) {
    return {
      verdict: 'stale',
      message: '检查运行与当前改动单或修订不一致，请重新载入后再提交。',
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
          ? '送审检查超时，请重新检查。'
          : '送审检查失败，请查看检查报告或重新检查。'),
    };
  }

  if (run.current !== true) {
    return {
      verdict: 'stale',
      message: '本次检查结果已过时，请重新载入草稿后再提交。',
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
      message: '检查计数不完整，未能确认是否无阻断，请查看报告或重新检查。',
    };
  }

  if (report.counts.blocking > 0) {
    return { verdict: 'blocked', blockingCount: report.counts.blocking };
  }

  if (run.state === 'complete' && report.counts.blocking === 0) {
    return { verdict: 'pass' };
  }

  return {
    verdict: 'failed',
    message: '检查结果状态异常，未能确认是否无阻断，请查看报告或重新检查。',
  };
}

/** 管理草稿送审完整链路：切版、切工作单、切作用域、前进后退或卸载时在布局阶段立即中止旧轮询并使旧回执失效。 */
export function useSubmitReviewFlow({
  change,
  isDraftViewActive,
  viewIdentity,
  onSubmitted,
}: UseSubmitReviewFlowOptions): UseSubmitReviewFlowResult {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const location = useLocation();

  const checkIdem = useIdempotentKey();
  const submitIdem = useIdempotentKey();

  const { scopeKey, isScopeCurrent, requestedChangeId } = activeChange;
  const requiresDirectReason =
    session.member.isAdmin && change.authorId === session.member.id;
  // 送审必须同时具备检查与提交两项资格
  const canStart =
    change.status === 'draft' &&
    change.itemCount !== 0 &&
    change.operations.includes('check') &&
    change.operations.includes('submit');

  syncReviewDraftAuthScope(session.member.id, session.authzGeneration);

  // 生存期边界同时绑定授权范围、当前审阅单与修订、草稿视图/版本、页头工作单、路由键与可送审资格
  const flowBoundary = [
    scopeKey,
    change.id,
    String(change.revision),
    isDraftViewActive ? 'draft' : `view:${viewIdentity}`,
    requestedChangeId ?? '',
    location.key,
    canStart ? '1' : '0',
  ].join('|');

  const [directReason, setDirectReasonState] = useState<string>(() =>
    getDirectReasonDraft(scopeKey, change.id),
  );
  const [directReasonError, setDirectReasonError] = useState<string | null>(null);
  const [phase, setPhase] = useState<SubmitFlowPhase>('idle');
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [verifiedRun, setVerifiedRun] = useState<{
    runId: string;
    changeId: string;
    revision: number;
  } | null>(null);
  const [report, setReport] = useState<HealthReport | null>(null);
  const [error, setError] = useState<SubmitFlowError | null>(null);

  const isMountedRef = useRef(true);
  const attemptSeqRef = useRef(0);
  const pollAbortControllerRef = useRef<AbortController | null>(null);
  const liveBoundaryRef = useRef(flowBoundary);
  const liveCanSubmitNowRef = useRef(isDraftViewActive && canStart);
  const prevBoundaryRef = useRef(flowBoundary);
  const prevDraftTargetRef = useRef(`${scopeKey}|${change.id}`);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      attemptSeqRef.current += 1;
      pollAbortControllerRef.current?.abort();
      pollAbortControllerRef.current = null;
    };
  }, []);

  // 布局提交阶段同步更新边界并立即中止旧轮询，避免切版、前进后退或切工作单后旧检查完成触发意外 POST submit
  useLayoutEffect(() => {
    liveBoundaryRef.current = flowBoundary;
    liveCanSubmitNowRef.current = isDraftViewActive && canStart;

    if (prevBoundaryRef.current === flowBoundary) {
      return;
    }
    prevBoundaryRef.current = flowBoundary;
    attemptSeqRef.current += 1;
    pollAbortControllerRef.current?.abort();
    pollAbortControllerRef.current = null;
    checkIdem.resetKey();
    submitIdem.resetKey();
    setPhase('idle');
    setActiveRunId(null);
    setVerifiedRun(null);
    setReport(null);
    setError(null);
    setDirectReasonError(null);
  }, [canStart, checkIdem, flowBoundary, isDraftViewActive, submitIdem]);

  // 切换作用域或改动单时读取该作用域下暂存的管理员直发理由（同单修订变化不清空已填理由）
  useEffect(() => {
    const nextDraftTarget = `${scopeKey}|${change.id}`;
    if (prevDraftTargetRef.current === nextDraftTarget) {
      return;
    }
    prevDraftTargetRef.current = nextDraftTarget;
    setDirectReasonState(getDirectReasonDraft(scopeKey, change.id));
    setDirectReasonError(null);
  }, [change.id, scopeKey]);

  const setDirectReason = useCallback(
    (next: string) => {
      setDirectReasonState(next);
      setDirectReasonDraft(scopeKey, change.id, next);
      if (directReasonError) {
        setDirectReasonError(null);
      }
    },
    [change.id, directReasonError, scopeKey],
  );

  const resetFlow = useCallback(() => {
    attemptSeqRef.current += 1;
    pollAbortControllerRef.current?.abort();
    pollAbortControllerRef.current = null;
    setPhase('idle');
    setActiveRunId(null);
    setVerifiedRun(null);
    setReport(null);
    setError(null);
    checkIdem.resetKey();
    submitIdem.resetKey();
  }, [checkIdem, submitIdem]);

  const executeSubmitWithRun = useCallback(
    async (
      runId: string,
      attemptId: number,
      controller: AbortController,
      captured: {
        boundary: string;
        scopeKey: string;
        queryScope: typeof workspace.queryScope;
        changeId: string;
        revision: number;
        etag: string;
        reason?: string;
      },
    ): Promise<void> => {
      const isCurrent = (): boolean =>
        isMountedRef.current &&
        !controller.signal.aborted &&
        attemptSeqRef.current === attemptId &&
        liveBoundaryRef.current === captured.boundary &&
        liveCanSubmitNowRef.current &&
        isScopeCurrent(captured.scopeKey);

      // 严格核对当前仍是同一草稿视图、同一单、同一修订且仍可送审，再发出 POST /submit
      if (!isCurrent()) {
        return;
      }

      setPhase('submitting');
      const submitKey = submitIdem.resolveKey(
        `submit|${captured.changeId}|${captured.revision}|${runId}|${captured.reason ?? ''}`,
      );

      // 已发出的写入不随轮询中止取消监听：若最终落库则刷新相关缓存，但界面不抢导航也不清空新输入
      const receipt = await submitChange(
        requestClient,
        captured.changeId,
        captured.reason ? { runId, directReason: captured.reason } : { runId },
        {
          etag: captured.etag,
          idempotencyKey: submitKey,
        },
      );

      void invalidateReviewQueries(queryClient, captured.queryScope, {
        changeId: captured.changeId,
        includeList: true,
        includeDetail: true,
        includeSummary: true,
        includePendingTasks: true,
        includeImpact: true,
        includeSubmission: true,
        includeChangeTasks: true,
      });

      if (
        activeChange.requestedChangeId === captured.changeId &&
        isScopeCurrent(captured.scopeKey)
      ) {
        void activeChange.refresh();
      }

      if (!isCurrent()) {
        return;
      }

      checkIdem.resetKey();
      submitIdem.resetKey();
      setDirectReasonDraft(captured.scopeKey, captured.changeId, '');
      setDirectReasonState('');
      setVerifiedRun(null);
      setPhase('succeeded');
      onSubmitted?.(receipt);
    },
    [
      activeChange,
      checkIdem,
      isScopeCurrent,
      onSubmitted,
      queryClient,
      requestClient,
      submitIdem,
      workspace,
    ],
  );

  const handleFlowError = useCallback(
    (
      caught: unknown,
      attemptId: number,
      controller: AbortController,
      captured: {
        boundary: string;
        scopeKey: string;
        queryScope: typeof workspace.queryScope;
        changeId: string;
      },
      stage: 'check' | 'poll' | 'submit',
    ) => {
      if (shouldIgnoreWriteError(caught) || shouldIgnoreReadError(caught)) {
        return;
      }
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        attemptSeqRef.current !== attemptId ||
        liveBoundaryRef.current !== captured.boundary ||
        !isScopeCurrent(captured.scopeKey)
      ) {
        return;
      }

      const conflict = getVersionConflictInfo(caught);
      if (conflict) {
        checkIdem.resetKey();
        submitIdem.resetKey();
        setVerifiedRun(null);
        setPhase('failed');
        setError({
          message: '改动单已有新修改，本次提交未生效，请重新载入草稿后再试。',
          requestId: conflict.requestId,
          kind: 'conflict',
          canRetrySubmitOnly: false,
        });
        return;
      }

      if (caught instanceof ApiProblemError) {
        const status = caught.problem.status;
        if (status === 403) {
          checkIdem.resetKey();
          submitIdem.resetKey();
          setVerifiedRun(null);
          void invalidateReviewQueries(queryClient, captured.queryScope, {
            changeId: captured.changeId,
          });
          setPhase('failed');
          setError({
            message: caught.problem.detail || '你当前无权提交这条改动单，请重新载入核对。',
            requestId: caught.problem.requestId,
            kind: 'forbidden',
            canRetrySubmitOnly: false,
          });
          return;
        }
        if (status === 404) {
          checkIdem.resetKey();
          submitIdem.resetKey();
          setVerifiedRun(null);
          setPhase('failed');
          setError({
            message: caught.problem.detail || '未找到这条改动单，或你已无权查看。',
            requestId: caught.problem.requestId,
            kind: 'not_found',
            canRetrySubmitOnly: false,
          });
          return;
        }
        if (status === 409) {
          checkIdem.resetKey();
          submitIdem.resetKey();
          setVerifiedRun(null);
          void invalidateReviewQueries(queryClient, captured.queryScope, {
            changeId: captured.changeId,
          });
          setPhase('failed');
          setError({
            message:
              caught.problem.detail || '请核对改动单状态、所用版本和检查结果后再送审。',
            requestId: caught.problem.requestId,
            kind: 'rejected',
            step: caught.problem.step,
            fieldErrors: caught.problem.fieldErrors,
            canRetrySubmitOnly: false,
          });
          return;
        }
        if (status === 422 || status === 400) {
          if (stage === 'check') {
            checkIdem.resetKey();
          } else if (stage === 'submit') {
            submitIdem.resetKey();
          }
        }
      }

      // 网络或 5xx 导致 POST 回执未知时，保留对应阶段原幂等键以安全重放；轮询读错则释放检查键
      if (stage === 'poll') {
        checkIdem.resetKey();
      }

      const uiError = toUiError(caught, '提交审批失败，请重试。');
      if (uiError.fieldErrors.directReason) {
        setDirectReasonError(uiError.fieldErrors.directReason);
      }
      setPhase('failed');
      setError({
        message: uiError.message,
        requestId: uiError.requestId,
        kind: 'generic',
        step: caught instanceof ApiProblemError ? caught.problem.step : undefined,
        fieldErrors: caught instanceof ApiProblemError ? caught.problem.fieldErrors : undefined,
        canRetrySubmitOnly: stage === 'submit',
      });
    },
    [checkIdem, isScopeCurrent, queryClient, submitIdem, workspace],
  );

  const startSubmitFlow = useCallback(async () => {
    if (
      !isDraftViewActive ||
      !canStart ||
      phase === 'starting_check' ||
      phase === 'polling_check' ||
      phase === 'submitting'
    ) {
      return;
    }

    const trimmedReason = requiresDirectReason ? directReason.trim() : '';
    if (requiresDirectReason && !trimmedReason) {
      setDirectReasonError('请填写直接批准的理由。');
      return;
    }

    attemptSeqRef.current += 1;
    const attemptId = attemptSeqRef.current;
    pollAbortControllerRef.current?.abort();
    const controller = new AbortController();
    pollAbortControllerRef.current = controller;

    const captured = {
      boundary: flowBoundary,
      scopeKey,
      queryScope: workspace.queryScope,
      changeId: change.id,
      revision: change.revision,
      etag: formatRevisionEtag(change.revision),
      reason: requiresDirectReason ? trimmedReason : undefined,
    };

    const isCurrent = (): boolean =>
      isMountedRef.current &&
      !controller.signal.aborted &&
      attemptSeqRef.current === attemptId &&
      liveBoundaryRef.current === captured.boundary &&
      liveCanSubmitNowRef.current &&
      isScopeCurrent(captured.scopeKey);

    setDirectReasonError(null);
    setError(null);
    setReport(null);
    setVerifiedRun(null);
    setPhase('starting_check');

    let currentStage: 'check' | 'poll' | 'submit' = 'check';
    try {
      const checkKey = checkIdem.resolveKey(`check|${captured.changeId}|${captured.revision}`);
      const checkReceipt = await startChangeCheck(requestClient, captured.changeId, {
        etag: captured.etag,
        idempotencyKey: checkKey,
        signal: controller.signal,
      });

      // 仅在仍为同一次尝试时释放检查幂等键，以便后续主动重查创建新运行而不干扰新边界的键
      if (attemptSeqRef.current === attemptId) {
        checkIdem.resetKey();
      }

      if (!isCurrent()) {
        return;
      }

      if (checkReceipt.revision !== captured.revision) {
        setPhase('failed');
        setError({
          message: '改动单在启动检查期间已更新，请重新载入草稿后再提交。',
          requestId: null,
          kind: 'conflict',
          canRetrySubmitOnly: false,
        });
        return;
      }

      const runId = checkReceipt.runId;
      setActiveRunId(runId);
      setPhase('polling_check');
      currentStage = 'poll';

      let pollIndex = 0;
      while (isCurrent()) {
        const latestReport = await getCheckRun(requestClient, runId, controller.signal);
        if (!isCurrent()) {
          return;
        }
        setReport(latestReport);

        const verdict = evaluateCheckRunForSubmit(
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
          setPhase('blocked');
          return;
        }

        if (verdict.verdict === 'stale') {
          setPhase('failed');
          setError({
            message: verdict.message,
            requestId: null,
            kind: 'conflict',
            canRetrySubmitOnly: false,
          });
          return;
        }

        if (verdict.verdict === 'failed') {
          setPhase('failed');
          setError({
            message: verdict.message,
            requestId: null,
            kind: 'generic',
            canRetrySubmitOnly: false,
          });
          return;
        }

        // 仅在当前仍是同一草稿页、同单同修订且检查 run.state === 'complete'、counts.blocking === 0 时自动提交
        if (!isCurrent()) {
          return;
        }

        setVerifiedRun({
          runId,
          changeId: captured.changeId,
          revision: captured.revision,
        });
        currentStage = 'submit';
        await executeSubmitWithRun(runId, attemptId, controller, captured);
        return;
      }
    } catch (caught: unknown) {
      handleFlowError(caught, attemptId, controller, captured, currentStage);
    }
  }, [
    canStart,
    change.id,
    change.revision,
    checkIdem,
    directReason,
    executeSubmitWithRun,
    flowBoundary,
    handleFlowError,
    isDraftViewActive,
    isScopeCurrent,
    phase,
    requestClient,
    requiresDirectReason,
    scopeKey,
    workspace.queryScope,
  ]);

  const retrySubmitWithVerifiedRun = useCallback(async () => {
    if (!isDraftViewActive || !canStart) {
      return;
    }
    if (
      !verifiedRun ||
      verifiedRun.changeId !== change.id ||
      verifiedRun.revision !== change.revision ||
      phase === 'starting_check' ||
      phase === 'polling_check' ||
      phase === 'submitting'
    ) {
      await startSubmitFlow();
      return;
    }

    const trimmedReason = requiresDirectReason ? directReason.trim() : '';
    if (requiresDirectReason && !trimmedReason) {
      setDirectReasonError('请填写直接批准的理由。');
      return;
    }

    attemptSeqRef.current += 1;
    const attemptId = attemptSeqRef.current;
    pollAbortControllerRef.current?.abort();
    const controller = new AbortController();
    pollAbortControllerRef.current = controller;

    const captured = {
      boundary: flowBoundary,
      scopeKey,
      queryScope: workspace.queryScope,
      changeId: change.id,
      revision: change.revision,
      etag: formatRevisionEtag(change.revision),
      reason: requiresDirectReason ? trimmedReason : undefined,
    };

    setError(null);
    setDirectReasonError(null);
    try {
      await executeSubmitWithRun(verifiedRun.runId, attemptId, controller, captured);
    } catch (caught: unknown) {
      handleFlowError(caught, attemptId, controller, captured, 'submit');
    }
  }, [
    canStart,
    change.id,
    change.revision,
    directReason,
    executeSubmitWithRun,
    flowBoundary,
    handleFlowError,
    isDraftViewActive,
    phase,
    requiresDirectReason,
    scopeKey,
    startSubmitFlow,
    verifiedRun,
    workspace.queryScope,
  ]);

  const isBusy =
    phase === 'starting_check' || phase === 'polling_check' || phase === 'submitting';

  return {
    phase,
    isBusy,
    canStart,
    requiresDirectReason,
    directReason,
    setDirectReason,
    directReasonError,
    activeRunId,
    report,
    error,
    startSubmitFlow,
    retrySubmitWithVerifiedRun,
    resetFlow,
  };
}
