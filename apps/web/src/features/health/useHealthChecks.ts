// 健康检查状态与请求编排 Hook：管理当前清单筛选分页、指定运行回看、独立轮询、未决中断恢复、游标失效恢复与权限边界。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import {
  useActiveChange,
  useWorkspace,
  useWritableChange,
} from '../../app/WorkspaceContext';
import { shouldIgnoreReadError, shouldIgnoreWriteError, toUiError } from '../../shared/api/accessApi';
import { formatChangeStatusLabel } from '../../shared/api/changes';
import { getCheckRun } from '../../shared/api/checkRuns';
import {
  canEditDefinitionsForDomainId,
  hasAnyModelingAccess,
} from '../../shared/api/definitions';
import {
  buildCheckRunQueryKey,
  buildHealthFindingsQueryKey,
  type CheckRun,
  type FindingSeverity,
  type HealthFinding,
  type HealthReport,
  invalidateHealthQueries,
  listHealthFindings,
  rerunHealthChecks,
  snoozeHealthFinding,
  type SnoozeRequest,
  unsnoozeHealthFinding,
} from '../../shared/api/healthChecks';
import {
  ApiProblemError,
  createIdempotencyKey,
  parseProblem,
  type ParsedProblem,
} from '../../shared/api/requests';
import {
  type EvaluatedHealthStatus,
  evaluateHealthReportState,
} from './healthModel';
import {
  buildHealthScopeKey,
  getScopedHealthView,
  getScopedPendingRerun,
  getScopedPendingSnooze,
  getScopedTrackingRunId,
  type HealthDefinitionFilter,
  type HealthScopeDescriptor,
  type HealthViewSnapshot,
  listScopedPendingSnoozes,
  markScopedSubmittingPlansUncertain,
  type PendingRerunPlan,
  type PendingSnoozePlan,
  pruneOtherHealthAuthScopes,
  setScopedHealthView,
  setScopedPendingRerun,
  setScopedPendingSnooze,
  setScopedTrackingRunId,
} from './healthStore';

export const HEALTH_PAGE_SIZE = 50;

export type HealthListMode = 'published' | 'change' | 'disabled';

export interface HealthBlockedState {
  readonly kind: 'loading' | 'blocked';
  readonly message: string;
  readonly isNonDraftChange?: boolean;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}

export interface HealthOperationError {
  readonly message: string;
  readonly requestId: string | null;
  readonly isConflict: boolean;
}

export interface UseHealthChecksParams {
  readonly scope: HealthScopeDescriptor;
  readonly specificRunId: string | null;
}

export interface UseHealthChecksResult {
  readonly scopeKey: string;
  readonly listMode: HealthListMode;
  readonly verifiedChangeId: string | null;
  readonly blockedState: HealthBlockedState | null;
  readonly effectiveDomainId: string | null;
  readonly viewState: HealthViewSnapshot;
  readonly isSpecificRun: boolean;
  readonly report: HealthReport | undefined;
  readonly evaluated: EvaluatedHealthStatus;
  readonly isLoading: boolean;
  readonly isFetching: boolean;
  readonly readError: ParsedProblem | null;
  readonly isInvalidCursor: boolean;
  readonly pageIndex: number;
  readonly hasPrevPage: boolean;
  readonly hasNextPage: boolean;
  readonly canTriggerRerun: boolean;
  readonly rerunPlan: PendingRerunPlan | null;
  readonly rerunError: HealthOperationError | null;
  readonly pollError: string | null;
  readonly pendingSnoozes: ReadonlyMap<string, PendingSnoozePlan>;
  readonly snoozeRowError: { readonly findingKey: string; readonly error: HealthOperationError } | null;
  readonly setDomainFilter: (domainId: string | null) => void;
  readonly setDefinitionFilter: (definition: HealthDefinitionFilter | null) => void;
  readonly setSeverityFilter: (severity: FindingSeverity | null) => void;
  readonly setIncludeSnoozed: (include: boolean) => void;
  readonly resetFilters: () => void;
  readonly selectFindingKey: (key: string | null) => void;
  readonly recordScrollTop: (scrollTop: number) => void;
  readonly goPrevPage: () => void;
  readonly goNextPage: () => void;
  readonly resetToFirstPage: () => void;
  readonly refetch: () => Promise<unknown>;
  readonly triggerRerun: (options?: { reuseUncertain?: boolean }) => Promise<void>;
  readonly discardUncertainRerun: () => void;
  readonly canSnoozeFinding: (finding: HealthFinding) => boolean;
  readonly submitSnooze: (
    findingKey: string,
    input: SnoozeRequest,
    options?: { reuseUncertain?: boolean },
  ) => Promise<boolean>;
  readonly discardPendingSnooze: (findingKey: string) => void;
  readonly submitUnsnooze: (
    finding: HealthFinding,
    options?: { reuseUncertain?: boolean },
  ) => Promise<boolean>;
  readonly markReturnedAfterEdit: () => void;
}

function isUncertainWriteError(error: unknown): boolean {
  if (error instanceof ApiProblemError) {
    return (
      error.problem.status === 0 ||
      error.problem.status >= 500 ||
      error.problem.retryable
    );
  }
  return false;
}

function toParsedReadError(error: unknown): ParsedProblem | null {
  if (!error || shouldIgnoreReadError(error)) {
    return null;
  }
  return error instanceof ApiProblemError ? error.problem : parseProblem(null);
}

/** 编排健康检查页面的全部读取、轮询、重查、暂缓与作用域恢复逻辑。 */
export function useHealthChecks({
  scope,
  specificRunId,
}: UseHealthChecksParams): UseHealthChecksResult {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();

  const scopeKey = useMemo(() => buildHealthScopeKey(scope), [scope]);
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const isSpecificRun = Boolean(specificRunId);
  const { activeDomain, isAllDomainsSelected, queryScope, selectedDomainValue } = workspace;

  const activeChangeStatus = activeChange.status;
  const activeChangeId = activeChange.id;
  const activeChangeRequestedId = activeChange.requestedChangeId;
  const activeChangeStatusValue = activeChange.changeStatus;
  const activeChangeErrorDetail = activeChange.error?.detail ?? null;
  const leaveChange = activeChange.leaveChange;
  const refreshActiveChange = activeChange.refresh;
  const hasWritableChange = Boolean(writableChange);
  const writableChangeId = writableChange?.id ?? null;
  const writableChangeEtag = writableChange?.changeEtag ?? null;

  useEffect(() => {
    pruneOtherHealthAuthScopes(session.member.id, session.authzGeneration);
  }, [session.member.id, session.authzGeneration]);

  // 首次挂载时先把任何上次被中断的 submitting 转为可确认的 uncertain，绝不让按钮永久卡在提交中
  const [viewState, setViewState] = useState<HealthViewSnapshot>(() => getScopedHealthView(scope));
  const [rerunPlan, setRerunPlan] = useState<PendingRerunPlan | null>(() => {
    markScopedSubmittingPlansUncertain(scope);
    return getScopedPendingRerun(scope);
  });
  const [trackedRunId, setTrackedRunId] = useState<string | null>(() =>
    getScopedTrackingRunId(scope),
  );
  const [polledRun, setPolledRun] = useState<CheckRun | null>(null);
  const [rerunError, setRerunError] = useState<HealthOperationError | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [returnedAfterEdit, setReturnedAfterEdit] = useState(false);
  const [snoozeVersion, setSnoozeVersion] = useState(0);
  const [snoozeRowError, setSnoozeRowError] = useState<{
    readonly findingKey: string;
    readonly error: HealthOperationError;
  } | null>(null);

  // 指定运行报告独立的游标栈，与当前清单完全隔离
  const [runPagination, setRunPagination] = useState<{
    readonly runId: string | null;
    readonly cursorStack: readonly (string | null)[];
    readonly pageIndex: number;
  }>({
    runId: specificRunId,
    cursorStack: [null],
    pageIndex: 0,
  });

  const rerunAbortRef = useRef<AbortController | null>(null);
  const snoozeAbortRef = useRef<Map<string, AbortController>>(new Map());
  const prevScopeRef = useRef<HealthScopeDescriptor>(scope);
  const prevScopeKeyRef = useRef(scopeKey);
  const currentPageIndexRef = useRef(viewState.pageIndex);
  currentPageIndexRef.current = viewState.pageIndex;

  // 作用域切换时先将旧作用域在途 submitting 记为可恢复的 uncertain 再中止，随后还原目标作用域状态
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    const previousScope = prevScopeRef.current;
    prevScopeRef.current = scope;
    prevScopeKeyRef.current = scopeKey;

    markScopedSubmittingPlansUncertain(previousScope);
    rerunAbortRef.current?.abort();
    rerunAbortRef.current = null;
    for (const controller of snoozeAbortRef.current.values()) {
      controller.abort();
    }
    snoozeAbortRef.current.clear();

    markScopedSubmittingPlansUncertain(scope);
    setViewState(getScopedHealthView(scope));
    setRerunPlan(getScopedPendingRerun(scope));
    setTrackedRunId(getScopedTrackingRunId(scope));
    setPolledRun(null);
    setRerunError(null);
    setPollError(null);
    setSnoozeRowError(null);
    setReturnedAfterEdit(false);
    setSnoozeVersion((v) => v + 1);
  }, [scope, scopeKey]);

  // 卸载（含侧栏切页）时将同作用域在途提交转为可确认 uncertain 后再中止，确保返回同一页可重试确认而不卡死
  useEffect(() => {
    const snoozeMap = snoozeAbortRef.current;
    return () => {
      markScopedSubmittingPlansUncertain(scopeRef.current);
      rerunAbortRef.current?.abort();
      rerunAbortRef.current = null;
      for (const controller of snoozeMap.values()) {
        controller.abort();
      }
      snoozeMap.clear();
    };
  }, []);

  useEffect(() => {
    setRunPagination((prev) =>
      prev.runId === specificRunId
        ? prev
        : { runId: specificRunId, cursorStack: [null], pageIndex: 0 },
    );
  }, [specificRunId]);

  // /api/v1/health/findings?change= 仅接受 draft 改动单；非草稿单阻断无效请求并引导回到已发布或查看送审报告
  const { listMode, verifiedChangeId, blockedState } = useMemo<{
    listMode: HealthListMode;
    verifiedChangeId: string | null;
    blockedState: HealthBlockedState | null;
  }>(() => {
    if (isSpecificRun) {
      return { listMode: 'published', verifiedChangeId: null, blockedState: null };
    }
    if (activeChangeStatus === 'none') {
      return { listMode: 'published', verifiedChangeId: null, blockedState: null };
    }
    if (activeChangeStatus === 'loading') {
      return {
        listMode: 'disabled',
        verifiedChangeId: null,
        blockedState: { kind: 'loading', message: '正在核验改动单与权限…' },
      };
    }
    if (activeChangeStatus === 'ready' && activeChangeId) {
      return { listMode: 'change', verifiedChangeId: activeChangeId, blockedState: null };
    }
    if (activeChangeStatus === 'readonly') {
      if (activeChangeStatusValue === 'draft' && activeChangeId) {
        return { listMode: 'change', verifiedChangeId: activeChangeId, blockedState: null };
      }
      const statusLabel = activeChangeStatusValue
        ? formatChangeStatusLabel(activeChangeStatusValue)
        : '非草稿';
      return {
        listMode: 'disabled',
        verifiedChangeId: null,
        blockedState: {
          kind: 'blocked',
          isNonDraftChange: true,
          message: `当前改动单为「${statusLabel}」，仅草稿单支持当前问题清单。`,
          actionLabel: '回到已发布',
          onAction: leaveChange,
        },
      };
    }
    return {
      listMode: 'disabled',
      verifiedChangeId: null,
      blockedState: {
        kind: 'blocked',
        message:
          activeChangeErrorDetail ||
          (activeChangeStatus === 'forbidden'
            ? '当前身份无权查看该改动单的健康检查。'
            : activeChangeStatus === 'not_found'
              ? '未找到该改动单，可能已关闭或无权访问。'
              : '读取当前改动单失败，请重试或回到已发布。'),
        actionLabel: '回到已发布',
        onAction: leaveChange,
      },
    };
  }, [
    isSpecificRun,
    activeChangeStatus,
    activeChangeId,
    activeChangeStatusValue,
    activeChangeErrorDetail,
    leaveChange,
  ]);

  const effectiveDomainId = useMemo<string | null>(() => {
    if (activeDomain) {
      return activeDomain.id;
    }
    if (
      isAllDomainsSelected &&
      viewState.domainFilterId &&
      session.domains.some((d) => d.id === viewState.domainFilterId)
    ) {
      return viewState.domainFilterId;
    }
    return null;
  }, [activeDomain, isAllDomainsSelected, viewState.domainFilterId, session.domains]);

  const currentCursor = viewState.cursorStack[viewState.pageIndex] ?? null;
  const activeRunCursor =
    runPagination.runId === specificRunId
      ? (runPagination.cursorStack[runPagination.pageIndex] ?? null)
      : null;

  const findingsQueryKey = useMemo(
    () =>
      buildHealthFindingsQueryKey(
        queryScope,
        {
          changeId: listMode === 'change' ? verifiedChangeId : null,
          domainId: effectiveDomainId,
          definitionId: viewState.definitionFilter?.id ?? null,
          severity: viewState.severity,
          includeSnoozed: viewState.includeSnoozed,
          cursor: currentCursor,
          pageSize: HEALTH_PAGE_SIZE,
        },
        { domainScope: selectedDomainValue },
      ),
    [
      queryScope,
      listMode,
      verifiedChangeId,
      effectiveDomainId,
      viewState.definitionFilter?.id,
      viewState.severity,
      viewState.includeSnoozed,
      currentCursor,
      selectedDomainValue,
    ],
  );

  const findingsQuery = useQuery<HealthReport>({
    queryKey: findingsQueryKey,
    enabled: !isSpecificRun && listMode !== 'disabled',
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      listHealthFindings(
        requestClient,
        {
          change: listMode === 'change' ? verifiedChangeId : null,
          domainId: effectiveDomainId,
          definitionId: viewState.definitionFilter?.id ?? null,
          severity: viewState.severity,
          includeSnoozed: viewState.includeSnoozed,
          cursor: currentCursor,
          pageSize: HEALTH_PAGE_SIZE,
        },
        signal,
      ),
  });

  const runQueryKey = useMemo(
    () =>
      specificRunId
        ? buildCheckRunQueryKey(queryScope, specificRunId, activeRunCursor, {
            domainScope: selectedDomainValue,
          })
        : (['health:check-run:idle', scopeKey] as const),
    [queryScope, specificRunId, activeRunCursor, selectedDomainValue, scopeKey],
  );

  const runQuery = useQuery<HealthReport>({
    queryKey: runQueryKey,
    enabled: Boolean(specificRunId),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) => {
      if (!specificRunId) {
        return Promise.reject(new Error('缺少检查运行编号。'));
      }
      return getCheckRun(requestClient, specificRunId, signal, activeRunCursor ?? undefined);
    },
  });

  const activeReport = isSpecificRun ? runQuery.data : findingsQuery.data;
  const refetchFindingsRef = useRef(findingsQuery.refetch);
  refetchFindingsRef.current = findingsQuery.refetch;
  const refetchRunRef = useRef(runQuery.refetch);
  refetchRunRef.current = runQuery.refetch;

  // 若权威清单已确认本次 trackedRunId 完成且有效，停止继续跟踪
  useEffect(() => {
    if (isSpecificRun || !trackedRunId) {
      return;
    }
    const serverRun = findingsQuery.data?.run;
    if (
      serverRun &&
      serverRun.runId === trackedRunId &&
      serverRun.state === 'complete' &&
      serverRun.current === true
    ) {
      setTrackedRunId(null);
      setScopedTrackingRunId(scopeRef.current, null);
      setPolledRun(null);
    }
  }, [isSpecificRun, trackedRunId, findingsQuery.data?.run]);

  // 刷新当前清单并在新运行完成后归零游标，确保不复用旧运行游标且只发一次 GET
  const refreshCurrentFindingsAfterCheck = useCallback(
    async (resetPagination: boolean): Promise<void> => {
      if (resetPagination && currentPageIndexRef.current > 0) {
        await invalidateHealthQueries(queryClient, queryScope, { refetchType: 'none' });
        const next = setScopedHealthView(scopeRef.current, {
          cursorStack: [null],
          pageIndex: 0,
          scrollTop: 0,
        });
        setViewState(next);
        return;
      }
      await invalidateHealthQueries(queryClient, queryScope);
    },
    [queryClient, queryScope],
  );
  const refreshCurrentFindingsRef = useRef(refreshCurrentFindingsAfterCheck);
  refreshCurrentFindingsRef.current = refreshCurrentFindingsAfterCheck;

  // 1) 当前清单自动轮询目标：仅在非回看模式下跟踪刚发起的 run 或 current=true 的最新进行中尝试
  const currentListPollRunId = useMemo<string | null>(() => {
    if (isSpecificRun || listMode === 'disabled') {
      return null;
    }
    if (trackedRunId) {
      return trackedRunId;
    }
    const latest = findingsQuery.data?.latest;
    if (
      latest &&
      latest.current === true &&
      (latest.state === 'queued' || latest.state === 'running')
    ) {
      return latest.runId;
    }
    return null;
  }, [isSpecificRun, listMode, trackedRunId, findingsQuery.data?.latest]);

  useEffect(() => {
    if (!currentListPollRunId) {
      return;
    }
    const expectedScopeKey = scopeKey;
    const controller = new AbortController();
    let timerId: number | null = null;
    let consecutiveErrors = 0;
    let attempt = 0;

    const scheduleNext = (delayMs: number): void => {
      if (controller.signal.aborted) {
        return;
      }
      timerId = window.setTimeout(() => {
        void pollOnce();
      }, delayMs);
    };

    const pollOnce = async (): Promise<void> => {
      if (controller.signal.aborted || activeScopeKeyRef.current !== expectedScopeKey) {
        return;
      }
      attempt += 1;
      try {
        const result = await getCheckRun(requestClient, currentListPollRunId, controller.signal);
        if (controller.signal.aborted || activeScopeKeyRef.current !== expectedScopeKey) {
          return;
        }
        consecutiveErrors = 0;
        setPollError(null);
        const run = result.run ?? null;
        // 运行不存在或已过时（current=false）：立即放弃旧跟踪并刷新当前清单，不拦截重查
        if (!run || run.current === false) {
          setTrackedRunId(null);
          setScopedTrackingRunId(scopeRef.current, null);
          setPolledRun(null);
          await refreshCurrentFindingsRef.current(false);
          return;
        }
        if (run.state === 'queued' || run.state === 'running') {
          setPolledRun(run);
          const delay = attempt <= 2 ? 1000 : attempt <= 6 ? 1800 : 2500;
          scheduleNext(delay);
          return;
        }

        // 进入终态（complete / failed / timeout）：停止轮询并按需重置游标后单次刷新
        setTrackedRunId(null);
        setScopedTrackingRunId(scopeRef.current, null);
        if (run.state === 'complete') {
          setPolledRun(null);
          setReturnedAfterEdit(false);
          await refreshCurrentFindingsRef.current(true);
        } else {
          setPolledRun(run);
          await refreshCurrentFindingsRef.current(false);
        }
      } catch (error: unknown) {
        if (controller.signal.aborted || shouldIgnoreReadError(error)) {
          return;
        }
        if (activeScopeKeyRef.current !== expectedScopeKey) {
          return;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          const uiErr = toUiError(error, '读取检查进度失败，请刷新状态。');
          setPollError(uiErr.message);
          return;
        }
        scheduleNext(2200);
      }
    };

    scheduleNext(800);

    return () => {
      controller.abort();
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [currentListPollRunId, scopeKey, requestClient]);

  // 2) 指定运行回看（?run=）独立轮询：仅在该指定运行本身尚未终态时刷新 runQuery，绝不触碰当前清单的跟踪状态
  const specificRunState = runQuery.data?.run?.state ?? null;
  const shouldPollSpecificRun = Boolean(
    isSpecificRun && specificRunId && (specificRunState === 'queued' || specificRunState === 'running'),
  );
  useEffect(() => {
    if (!shouldPollSpecificRun) {
      return;
    }
    const timerId = window.setTimeout(() => {
      void refetchRunRef.current();
    }, 1500);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [shouldPollSpecificRun, runQuery.dataUpdatedAt]);

  const evaluated = useMemo(
    () =>
      evaluateHealthReportState(activeReport, {
        isSpecificRun,
        returnedAfterEdit,
        trackingRun: isSpecificRun ? null : polledRun,
      }),
    [activeReport, isSpecificRun, returnedAfterEdit, polledRun],
  );

  const updateViewAndStore = useCallback(
    (patch: Partial<HealthViewSnapshot>) => {
      const next = setScopedHealthView(scope, patch);
      setViewState(next);
    },
    [scope],
  );

  const setDomainFilter = useCallback(
    (domainId: string | null) => {
      updateViewAndStore({
        domainFilterId: domainId,
        definitionFilter: null,
        cursorStack: [null],
        pageIndex: 0,
        scrollTop: 0,
      });
    },
    [updateViewAndStore],
  );

  const setDefinitionFilter = useCallback(
    (definition: HealthDefinitionFilter | null) => {
      updateViewAndStore({
        definitionFilter: definition,
        cursorStack: [null],
        pageIndex: 0,
        scrollTop: 0,
      });
    },
    [updateViewAndStore],
  );

  const setSeverityFilter = useCallback(
    (severity: FindingSeverity | null) => {
      updateViewAndStore({
        severity,
        cursorStack: [null],
        pageIndex: 0,
        scrollTop: 0,
      });
    },
    [updateViewAndStore],
  );

  const setIncludeSnoozed = useCallback(
    (include: boolean) => {
      updateViewAndStore({
        includeSnoozed: include,
        cursorStack: [null],
        pageIndex: 0,
        scrollTop: 0,
      });
    },
    [updateViewAndStore],
  );

  const resetFilters = useCallback(() => {
    updateViewAndStore({
      domainFilterId: null,
      definitionFilter: null,
      severity: null,
      includeSnoozed: false,
      cursorStack: [null],
      pageIndex: 0,
      scrollTop: 0,
    });
  }, [updateViewAndStore]);

  const selectFindingKey = useCallback(
    (key: string | null) => {
      updateViewAndStore({ selectedFindingKey: key });
    },
    [updateViewAndStore],
  );

  const recordScrollTop = useCallback(
    (scrollTop: number) => {
      setScopedHealthView(scope, { scrollTop });
    },
    [scope],
  );

  const pageIndex = isSpecificRun
    ? runPagination.runId === specificRunId
      ? runPagination.pageIndex
      : 0
    : viewState.pageIndex;
  const hasPrevPage = pageIndex > 0;
  const hasNextPage = Boolean(activeReport?.next);

  const goPrevPage = useCallback(() => {
    if (isSpecificRun) {
      setRunPagination((prev) =>
        prev.pageIndex > 0 ? { ...prev, pageIndex: prev.pageIndex - 1 } : prev,
      );
      return;
    }
    if (viewState.pageIndex <= 0) {
      return;
    }
    updateViewAndStore({ pageIndex: viewState.pageIndex - 1, scrollTop: 0 });
  }, [isSpecificRun, updateViewAndStore, viewState.pageIndex]);

  const goNextPage = useCallback(() => {
    const nextCursor = activeReport?.next?.trim();
    if (!nextCursor) {
      return;
    }
    if (isSpecificRun) {
      setRunPagination((prev) => {
        const nextIndex = prev.pageIndex + 1;
        const nextStack = prev.cursorStack.slice(0, nextIndex);
        nextStack.push(nextCursor);
        return { ...prev, cursorStack: nextStack, pageIndex: nextIndex };
      });
      return;
    }
    const nextIndex = viewState.pageIndex + 1;
    const nextStack = viewState.cursorStack.slice(0, nextIndex);
    nextStack.push(nextCursor);
    updateViewAndStore({ cursorStack: nextStack, pageIndex: nextIndex, scrollTop: 0 });
  }, [activeReport?.next, isSpecificRun, updateViewAndStore, viewState.cursorStack, viewState.pageIndex]);

  const resetToFirstPage = useCallback(() => {
    if (isSpecificRun) {
      setRunPagination({ runId: specificRunId, cursorStack: [null], pageIndex: 0 });
      return;
    }
    updateViewAndStore({ cursorStack: [null], pageIndex: 0, scrollTop: 0 });
  }, [isSpecificRun, specificRunId, updateViewAndStore]);

  const refetch = useCallback(async () => {
    setPollError(null);
    return isSpecificRun ? refetchRunRef.current() : refetchFindingsRef.current();
  }, [isSpecificRun]);

  const canTriggerRerun = useMemo(() => {
    if (isSpecificRun || listMode === 'disabled') {
      return false;
    }
    if (activeChangeRequestedId) {
      return activeChangeStatus === 'ready' && hasWritableChange;
    }
    return hasAnyModelingAccess(session);
  }, [
    isSpecificRun,
    listMode,
    activeChangeRequestedId,
    activeChangeStatus,
    hasWritableChange,
    session,
  ]);

  const triggerRerun = useCallback(
    async (options?: { reuseUncertain?: boolean }) => {
      if (!canTriggerRerun) {
        return;
      }
      const expectedScopeKey = activeScopeKeyRef.current;
      const existingUncertain =
        options?.reuseUncertain && rerunPlan?.status === 'uncertain' ? rerunPlan : null;

      const changeId = existingUncertain
        ? existingUncertain.changeId
        : activeChangeRequestedId
          ? writableChangeId
          : null;
      const changeEtag = existingUncertain
        ? existingUncertain.changeEtag
        : activeChangeRequestedId
          ? writableChangeEtag
          : null;

      if (changeId && !changeEtag) {
        setRerunError({
          message: '正在同步改动单版本，请稍后再试。',
          requestId: null,
          isConflict: false,
        });
        return;
      }

      const idempotencyKey = existingUncertain?.idempotencyKey ?? createIdempotencyKey();
      const submittingPlan: PendingRerunPlan = {
        idempotencyKey,
        changeId,
        changeEtag,
        status: 'submitting',
        errorMessage: null,
        requestId: null,
      };

      rerunAbortRef.current?.abort();
      const controller = new AbortController();
      rerunAbortRef.current = controller;

      setRerunError(null);
      setPollError(null);
      setScopedPendingRerun(scope, submittingPlan);
      setRerunPlan(submittingPlan);

      try {
        const result = await rerunHealthChecks(requestClient, {
          changeId,
          changeEtag,
          idempotencyKey,
          signal: controller.signal,
        });
        if (controller.signal.aborted || activeScopeKeyRef.current !== expectedScopeKey) {
          return;
        }

        setScopedPendingRerun(scope, null);
        setRerunPlan(null);
        setReturnedAfterEdit(false);

        if (result.receipt.state === 'complete') {
          setTrackedRunId(null);
          setScopedTrackingRunId(scope, null);
          setPolledRun(null);
          await refreshCurrentFindingsRef.current(true);
          return;
        }

        setScopedTrackingRunId(scope, result.receipt.runId);
        setTrackedRunId(result.receipt.runId);
        setPolledRun({
          runId: result.receipt.runId,
          stage: result.receipt.stage,
          state: 'queued',
          current: true,
          release: result.receipt.release,
          changeId: changeId ?? undefined,
          revision: result.receipt.revision,
          createdAt: new Date().toISOString(),
        });
      } catch (error: unknown) {
        if (controller.signal.aborted || shouldIgnoreWriteError(error)) {
          return;
        }
        if (activeScopeKeyRef.current !== expectedScopeKey) {
          return;
        }
        const uiErr = toUiError(error, '启动健康检查失败，请稍后重试。');
        if (uiErr.isConflict) {
          setScopedPendingRerun(scope, null);
          setRerunPlan(null);
          setRerunError({
            message: '改动单已有新修改，已刷新状态，请重新检查。',
            requestId: uiErr.requestId,
            isConflict: true,
          });
          void refreshActiveChange();
          await invalidateHealthQueries(queryClient, queryScope);
          return;
        }
        if (isUncertainWriteError(error)) {
          const uncertainPlan: PendingRerunPlan = {
            ...submittingPlan,
            status: 'uncertain',
            errorMessage: uiErr.message,
            requestId: uiErr.requestId,
          };
          setScopedPendingRerun(scope, uncertainPlan);
          setRerunPlan(uncertainPlan);
          return;
        }
        setScopedPendingRerun(scope, null);
        setRerunPlan(null);
        setRerunError({
          message: uiErr.message,
          requestId: uiErr.requestId,
          isConflict: false,
        });
      } finally {
        if (rerunAbortRef.current === controller) {
          rerunAbortRef.current = null;
        }
      }
    },
    [
      canTriggerRerun,
      rerunPlan,
      activeChangeRequestedId,
      writableChangeId,
      writableChangeEtag,
      scope,
      requestClient,
      queryClient,
      queryScope,
      refreshActiveChange,
    ],
  );

  const discardUncertainRerun = useCallback(() => {
    rerunAbortRef.current?.abort();
    rerunAbortRef.current = null;
    setScopedPendingRerun(scope, null);
    setRerunPlan(null);
    setRerunError(null);
  }, [scope]);

  // UI 仅允许对当前有效、且具备目标域定义编辑权限的提醒执行暂缓或取消暂缓
  const canSnoozeFinding = useCallback(
    (finding: HealthFinding): boolean => {
      if (finding.severity !== 'warning' || !evaluated.canManageSnooze) {
        return false;
      }
      if (activeChangeRequestedId && !hasWritableChange) {
        return false;
      }
      return canEditDefinitionsForDomainId(session, finding.domainId);
    },
    [evaluated.canManageSnooze, activeChangeRequestedId, hasWritableChange, session],
  );

  const submitSnooze = useCallback(
    async (
      findingKey: string,
      input: SnoozeRequest,
      options?: { reuseUncertain?: boolean },
    ): Promise<boolean> => {
      const expectedScopeKey = activeScopeKeyRef.current;
      const existing = options?.reuseUncertain
        ? getScopedPendingSnooze(scope, findingKey)
        : null;
      const idempotencyKey =
        existing && existing.kind === 'snooze' && existing.status === 'uncertain'
          ? existing.idempotencyKey
          : createIdempotencyKey();
      const reason = existing?.reason ?? input.reason.trim();
      const until = existing?.until ?? input.until?.trim() ?? undefined;

      const submittingPlan: PendingSnoozePlan = {
        kind: 'snooze',
        findingKey,
        idempotencyKey,
        reason,
        until,
        status: 'submitting',
        errorMessage: null,
        requestId: null,
      };

      snoozeAbortRef.current.get(findingKey)?.abort();
      const controller = new AbortController();
      snoozeAbortRef.current.set(findingKey, controller);

      setSnoozeRowError(null);
      setScopedPendingSnooze(scope, findingKey, submittingPlan);
      setSnoozeVersion((v) => v + 1);

      try {
        await snoozeHealthFinding(
          requestClient,
          findingKey,
          { reason, ...(until ? { until } : {}) },
          { idempotencyKey, signal: controller.signal },
        );
        if (controller.signal.aborted || activeScopeKeyRef.current !== expectedScopeKey) {
          return false;
        }
        setScopedPendingSnooze(scope, findingKey, null);
        setSnoozeVersion((v) => v + 1);
        await invalidateHealthQueries(queryClient, queryScope);
        return true;
      } catch (error: unknown) {
        if (controller.signal.aborted || shouldIgnoreWriteError(error)) {
          return false;
        }
        if (activeScopeKeyRef.current !== expectedScopeKey) {
          return false;
        }
        const uiErr = toUiError(error, '暂缓提醒失败，请稍后重试。');
        if (isUncertainWriteError(error)) {
          setScopedPendingSnooze(scope, findingKey, {
            ...submittingPlan,
            status: 'uncertain',
            errorMessage: uiErr.message,
            requestId: uiErr.requestId,
          });
          setSnoozeVersion((v) => v + 1);
          return false;
        }
        setScopedPendingSnooze(scope, findingKey, null);
        setSnoozeVersion((v) => v + 1);
        setSnoozeRowError({
          findingKey,
          error: {
            message: uiErr.message,
            requestId: uiErr.requestId,
            isConflict: uiErr.isConflict,
          },
        });
        if (uiErr.isConflict) {
          await invalidateHealthQueries(queryClient, queryScope);
        }
        return false;
      } finally {
        if (snoozeAbortRef.current.get(findingKey) === controller) {
          snoozeAbortRef.current.delete(findingKey);
        }
      }
    },
    [scope, requestClient, queryClient, queryScope],
  );

  const submitUnsnooze = useCallback(
    async (
      finding: HealthFinding,
      options?: { reuseUncertain?: boolean },
    ): Promise<boolean> => {
      if (!finding.snooze) {
        return false;
      }
      const findingKey = finding.key;
      const expectedScopeKey = activeScopeKeyRef.current;
      const existing = options?.reuseUncertain
        ? getScopedPendingSnooze(scope, findingKey)
        : null;
      const idempotencyKey =
        existing && existing.kind === 'unsnooze' && existing.status === 'uncertain'
          ? existing.idempotencyKey
          : createIdempotencyKey();
      const snoozeRevision =
        existing && existing.kind === 'unsnooze' && typeof existing.snoozeRevision === 'number'
          ? existing.snoozeRevision
          : finding.snooze.revision;

      const submittingPlan: PendingSnoozePlan = {
        kind: 'unsnooze',
        findingKey,
        idempotencyKey,
        snoozeRevision,
        status: 'submitting',
        errorMessage: null,
        requestId: null,
      };

      snoozeAbortRef.current.get(findingKey)?.abort();
      const controller = new AbortController();
      snoozeAbortRef.current.set(findingKey, controller);

      setSnoozeRowError(null);
      setScopedPendingSnooze(scope, findingKey, submittingPlan);
      setSnoozeVersion((v) => v + 1);

      try {
        await unsnoozeHealthFinding(requestClient, findingKey, {
          snoozeRevision,
          idempotencyKey,
          signal: controller.signal,
        });
        if (controller.signal.aborted || activeScopeKeyRef.current !== expectedScopeKey) {
          return false;
        }
        setScopedPendingSnooze(scope, findingKey, null);
        setSnoozeVersion((v) => v + 1);
        await invalidateHealthQueries(queryClient, queryScope);
        return true;
      } catch (error: unknown) {
        if (controller.signal.aborted || shouldIgnoreWriteError(error)) {
          return false;
        }
        if (activeScopeKeyRef.current !== expectedScopeKey) {
          return false;
        }
        const uiErr = toUiError(error, '取消暂缓失败，请稍后重试。');
        if (uiErr.isConflict) {
          setScopedPendingSnooze(scope, findingKey, null);
          setSnoozeVersion((v) => v + 1);
          setSnoozeRowError({
            findingKey,
            error: {
              message: '该提醒的暂缓状态已更新，已重新读取最新状态。',
              requestId: uiErr.requestId,
              isConflict: true,
            },
          });
          await invalidateHealthQueries(queryClient, queryScope);
          return false;
        }
        if (isUncertainWriteError(error)) {
          setScopedPendingSnooze(scope, findingKey, {
            ...submittingPlan,
            status: 'uncertain',
            errorMessage: uiErr.message,
            requestId: uiErr.requestId,
          });
          setSnoozeVersion((v) => v + 1);
          return false;
        }
        setScopedPendingSnooze(scope, findingKey, null);
        setSnoozeVersion((v) => v + 1);
        setSnoozeRowError({
          findingKey,
          error: {
            message: uiErr.message,
            requestId: uiErr.requestId,
            isConflict: false,
          },
        });
        return false;
      } finally {
        if (snoozeAbortRef.current.get(findingKey) === controller) {
          snoozeAbortRef.current.delete(findingKey);
        }
      }
    },
    [scope, requestClient, queryClient, queryScope],
  );

  const discardPendingSnooze = useCallback(
    (findingKey: string) => {
      snoozeAbortRef.current.get(findingKey)?.abort();
      snoozeAbortRef.current.delete(findingKey);
      setScopedPendingSnooze(scope, findingKey, null);
      setSnoozeVersion((v) => v + 1);
      setSnoozeRowError((prev) => (prev?.findingKey === findingKey ? null : prev));
    },
    [scope],
  );

  const markReturnedAfterEdit = useCallback(() => {
    setReturnedAfterEdit(true);
  }, []);

  const pendingSnoozes = useMemo(() => {
    void snoozeVersion;
    return new Map(listScopedPendingSnoozes(scope));
  }, [scope, snoozeVersion]);

  const activeQuery = isSpecificRun ? runQuery : findingsQuery;
  const readError = useMemo(() => toParsedReadError(activeQuery.error), [activeQuery.error]);
  const isInvalidCursor = readError?.code === 'invalid_cursor';

  return {
    scopeKey,
    listMode,
    verifiedChangeId,
    blockedState,
    effectiveDomainId,
    viewState,
    isSpecificRun,
    report: activeReport,
    evaluated,
    isLoading:
      isSpecificRun
        ? runQuery.isPending
        : listMode !== 'disabled' && findingsQuery.isPending,
    isFetching:
      isSpecificRun
        ? runQuery.isFetching
        : listMode !== 'disabled' && findingsQuery.isFetching,
    readError,
    isInvalidCursor,
    pageIndex,
    hasPrevPage,
    hasNextPage,
    canTriggerRerun,
    rerunPlan,
    rerunError,
    pollError,
    pendingSnoozes,
    snoozeRowError,
    setDomainFilter,
    setDefinitionFilter,
    setSeverityFilter,
    setIncludeSnoozed,
    resetFilters,
    selectFindingKey,
    recordScrollTop,
    goPrevPage,
    goNextPage,
    resetToFirstPage,
    refetch,
    triggerRerun,
    discardUncertainRerun,
    canSnoozeFinding,
    submitSnooze,
    discardPendingSnooze,
    submitUnsnooze,
    markReturnedAfterEdit,
  };
}
