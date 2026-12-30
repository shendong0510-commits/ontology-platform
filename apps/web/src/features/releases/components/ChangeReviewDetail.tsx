// 改动单送审、审批与发布详情页：收紧顶部层级留足首屏差异空间，历史版本严格只读且隐藏当前版写操作。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { shouldIgnoreReadError, toUiError } from '../../../shared/api/accessApi';
import {
  buildChangeDetailQueryKey,
  type ChangeDetailRecord,
  type ChangeSet,
  formatChangeStatusLabel,
  formatChangeTimestamp,
  formatReleaseLabel,
  getChange,
  getChangeStatusTone,
  isChangeWritableByMember,
  resolveDomainName,
} from '../../../shared/api/changes';
import { getCheckRun } from '../../../shared/api/checkRuns';
import {
  buildChangeWorkspaceRemovalsQueryKey,
  buildDefinitionNavigationPath,
  canEditDefinitionsForDomainId,
  type DefinitionPage,
  getChangeWorkspace,
  type RemovalReceipt,
} from '../../../shared/api/definitions';
import {
  buildHealthFindingsQueryKey,
  type HealthFixNavigationState,
  listHealthFindings,
} from '../../../shared/api/healthChecks';
import type { MergeReceipt } from '../../../shared/api/merges';
import type { PublishReceipt } from '../../../shared/api/releases';
import type { QueryKeyScope } from '../../../shared/api/requests';
import {
  type ApprovalTask,
  buildChangeImpactQueryKey,
  buildChangeSubmissionQueryKey,
  buildCheckRunQueryKey,
  buildHealthRunHref,
  type ChangeImpact,
  getChangeImpact,
  getChangeSubmission,
  type HealthReport,
  type ReviewSubmission,
  type SubmissionItem,
  type SubmissionReceipt,
} from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { Dialog } from '../../../shared/ui/Dialog';
import { Textarea } from '../../../shared/ui/Input';
import { cx } from '../../../shared/ui/cx';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { IconExternalLink } from '../../../shared/ui/icons';
import { Menu, type MenuEntry } from '../../../shared/ui/Menu';
import { StatusDot, type StatusTone } from '../../../shared/ui/StatusDot';
import { useToast } from '../../../shared/ui/Toast';
import { Tabs } from '../../../shared/ui/Tabs';
import {
  type PublishSuccessMeta,
  usePublishChangeFlow,
} from '../hooks/usePublishChangeFlow';
import { useRebaseChangeAction } from '../hooks/useRebaseChangeAction';
import { useSubmitReviewFlow } from '../hooks/useSubmitReviewFlow';
import {
  formatDefinitionKindLabel,
  formatFieldPointerLabel,
  getCheckRunStateMeta,
} from '../model/reviewFormatters';
import { AbandonChangeDialog } from './AbandonChangeDialog';
import { ChangeImpactPanel } from './ChangeImpactPanel';
import { DraftRebaseBanner } from './DraftRebaseBanner';
import { MergeConflictWorkspace } from './MergeConflictWorkspace';
import { PublishConfirmDialog } from './PublishConfirmDialog';
import { PublishFeedbackPanel } from './PublishFeedbackPanel';
import { ReopenChangeDialog } from './ReopenChangeDialog';
import { ResourceReviewBlock } from './ResourceReviewBlock';
import { SubmitReviewPanel } from './SubmitReviewPanel';
import { TransferChangeDialog } from './TransferChangeDialog';
import {
  WithdrawDraftItemDialog,
  type WithdrawDraftItemTarget,
} from './WithdrawDraftItemDialog';
import styles from './ChangeReviewDetail.module.css';

export interface ChangeReviewDetailProps {
  changeId: string;
  requestedVersion: number | null;
  highlightedTaskId: string | null;
  /** URL 深链指定的待处理合并批次号；仅在草稿视图生效，不混入旧送审版。 */
  requestedMergeBatchId?: string | null;
  onSelectVersion: (target: number | 'draft') => void;
  onSelectMergeBatch?: (batchId: string | null) => void;
  onBackToList: () => void;
  /** 跳转到正整数发布号对应的发布记录详情页。 */
  onOpenReleaseDetail?: (release: number) => void;
}

interface ResourceReviewGroup {
  stableId: string;
  item?: SubmissionItem;
  fallbackResource?: {
    stableId: string;
    name: string;
    kind: string;
    domainId: string;
  };
  tasks: ApprovalTask[];
  hasActionableTask: boolean;
}

interface ChangeReviewDetailLoadedProps {
  change: ChangeSet;
  isRefetchingChange: boolean;
  requestedVersion: number | null;
  highlightedTaskId: string | null;
  requestedMergeBatchId?: string | null;
  onSelectVersion: (target: number | 'draft') => void;
  onSelectMergeBatch?: (batchId: string | null) => void;
  onBackToList: () => void;
  onOpenReleaseDetail?: (release: number) => void;
  onRefetchChange: () => Promise<{
    data?: ChangeDetailRecord;
    error?: unknown;
    isError?: boolean;
  }>;
}

/** 判断同一工作域与会话下仅因发布号推进导致的缓存键切换，避免发布后整页闪烁。 */
function isSameScopeExceptRelease(
  prevScope: unknown,
  currentScope: QueryKeyScope,
  currentDomainScope: string | null,
): boolean {
  if (!prevScope || typeof prevScope !== 'object') {
    return false;
  }
  const candidate = prevScope as Partial<QueryKeyScope>;
  return (
    candidate.memberId === currentScope.memberId &&
    candidate.authzGeneration === currentScope.authzGeneration &&
    candidate.domainId === currentDomainScope
  );
}

/** 已载入改动单后的完整送审/审批/发布视图，确保提交与发布编排 Hook 在固定生命周期内运行。 */
function ChangeReviewDetailLoaded({
  change,
  isRefetchingChange,
  requestedVersion,
  highlightedTaskId,
  requestedMergeBatchId = null,
  onSelectVersion,
  onSelectMergeBatch,
  onBackToList,
  onOpenReleaseDetail,
  onRefetchChange,
}: ChangeReviewDetailLoadedProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const location = useLocation();
  const navigate = useNavigate();
  const { show } = useToast();
  const currentReviewPath = `${location.pathname}${location.search}`;

  const [filter, setFilter] = useState<{ key: string; tab: string } | null>(null);
  const [publishConfirmOpen, setPublishConfirmOpen] = useState(false);
  const [confirmedPublished, setConfirmedPublished] = useState<{
    changeId: string;
    memberId: string;
    authzGeneration: number;
    release: number;
  } | null>(null);
  const [localMergeBatchId, setLocalMergeBatchId] = useState<string | null>(null);
  const [completedMergeRelease, setCompletedMergeRelease] = useState<{
    changeId: string;
    scopeKey: string;
    baseRelease: number;
  } | null>(null);
  const [isRecalculatingRefetch, setIsRecalculatingRefetch] = useState(false);
  const [recalculateError, setRecalculateError] = useState<{
    message: string;
    requestId: string | null;
  } | null>(null);
  const [reopenTarget, setReopenTarget] = useState<ChangeSet | null>(null);
  const [transferTarget, setTransferTarget] = useState<ChangeSet | null>(null);
  const [abandonTarget, setAbandonTarget] = useState<ChangeSet | null>(null);
  const [withdrawItemTarget, setWithdrawItemTarget] = useState<WithdrawDraftItemTarget | null>(
    null,
  );
  const isMountedRef = useRef(true);
  const recalcSeqRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      recalcSeqRef.current += 1;
    };
  }, []);

  const latestSubmission =
    typeof change.latestSubmission === 'number' && change.latestSubmission >= 1
      ? change.latestSubmission
      : null;

  const activeView: number | 'draft' = useMemo(() => {
    if (
      requestedVersion !== null &&
      latestSubmission !== null &&
      requestedVersion >= 1 &&
      requestedVersion <= latestSubmission
    ) {
      return requestedVersion;
    }
    if (change.status === 'draft') {
      return 'draft';
    }
    if (latestSubmission !== null) {
      return latestSubmission;
    }
    return 'draft';
  }, [change.status, latestSubmission, requestedVersion]);

  const viewingVersion = typeof activeView === 'number' ? activeView : null;
  // 正在查看旧送审版（或草稿状态下回看历史送审版）：严格只读，不显示当前版的重开/转交/放弃
  const isViewingOlderSubmission =
    viewingVersion !== null &&
    (change.status === 'draft' || viewingVersion !== latestSubmission);
  const isHistoricalTaskMode =
    viewingVersion !== null &&
    (change.status !== 'in_review' || viewingVersion !== latestSubmission);

  const handleSubmitted = useCallback(
    (receipt: SubmissionReceipt) => {
      const isDirect = session.member.isAdmin && change.authorId === session.member.id;
      show({
        title: isDirect
          ? `第 ${receipt.version} 版已直接批准`
          : `已提交第 ${receipt.version} 版审批`,
        tone: 'ok',
      });
      void onRefetchChange();
      onSelectVersion(receipt.version);
    },
    [change.authorId, onRefetchChange, onSelectVersion, session.member.id, session.member.isAdmin, show],
  );

  const [approvalTarget, setApprovalTarget] = useState<string | null>(null);
  const approvalKey = [activeChange.scopeKey, change.id, change.revision, activeView].join('|');
  const submitFlow = useSubmitReviewFlow({
    change,
    isDraftViewActive: activeView === 'draft',
    viewIdentity: String(activeView),
    onSubmitted: handleSubmitted,
  });

  const openMergeBatch = useCallback(
    (batchId: string | null) => {
      if (onSelectMergeBatch) {
        onSelectMergeBatch(batchId);
      } else {
        setLocalMergeBatchId(batchId);
      }
    },
    [onSelectMergeBatch],
  );

  useEffect(() => {
    setLocalMergeBatchId(null);
    setWithdrawItemTarget(null);
  }, [activeChange.scopeKey, change.id]);

  // 合并工作区仅在草稿视图生效，旧送审版绝不混入草稿冲突处理
  const activeMergeBatchId =
    activeView === 'draft' && change.status === 'draft'
      ? (onSelectMergeBatch ? requestedMergeBatchId : localMergeBatchId)
      : null;

  useEffect(() => {
    recalcSeqRef.current += 1;
    setIsRecalculatingRefetch(false);
    setRecalculateError(null);
  }, [activeChange.scopeKey, activeMergeBatchId, change.id]);

  const impactQuery = useQuery<ChangeImpact>({
    queryKey: buildChangeImpactQueryKey(
      workspace.queryScope,
      change.id,
      change.revision,
      activeChange.domainScope,
    ),
    enabled: activeView === 'draft' && change.status === 'draft' && !activeMergeBatchId,
    staleTime: 0,
    queryFn: ({ signal }) => getChangeImpact(requestClient, change.id, signal),
  });

  // 草稿视图按整单修订单次读取工作区首页以识别待移除项及其单项修订，绝不对每项并发预拉详情
  const workspaceRemovalsQuery = useQuery<DefinitionPage>({
    queryKey: buildChangeWorkspaceRemovalsQueryKey(
      workspace.queryScope,
      change.id,
      change.revision,
    ),
    enabled: activeView === 'draft' && change.status === 'draft' && !activeMergeBatchId,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => getChangeWorkspace(requestClient, change.id, {}, signal),
  });

  // 只读读取当前草稿本轮已有检查报告，绝不触发新检查、送审或批准
  const draftFindingsQuery = useQuery<HealthReport>({
    queryKey: [
      ...buildHealthFindingsQueryKey(
        workspace.queryScope,
        {
          changeId: change.id,
          domainId: null,
          definitionId: null,
          severity: null,
          includeSnoozed: false,
          cursor: null,
          pageSize: 0,
        },
        { domainScope: activeChange.domainScope },
      ),
      { revision: change.revision },
    ] as const,
    enabled:
      activeView === 'draft' &&
      change.status === 'draft' &&
      !activeMergeBatchId &&
      !submitFlow.isBusy,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => listHealthFindings(requestClient, { change: change.id }, signal),
  });

  const removalsByStableId = useMemo(() => {
    const map = new Map<string, RemovalReceipt>();
    for (const removal of workspaceRemovalsQuery.data?.removals ?? []) {
      map.set(removal.id, removal);
    }
    return map;
  }, [workspaceRemovalsQuery.data?.removals]);

  const workspaceRemovalsError =
    workspaceRemovalsQuery.error && !shouldIgnoreReadError(workspaceRemovalsQuery.error)
      ? toUiError(workspaceRemovalsQuery.error, '读取本单待移除状态失败，请重试。')
      : null;

  const workspaceRemovalsRevisionMismatch =
    workspaceRemovalsQuery.isSuccess &&
    typeof workspaceRemovalsQuery.data?.changeRevision === 'number' &&
    workspaceRemovalsQuery.data.changeRevision !== change.revision;

  const impactRevisionMismatch =
    impactQuery.isSuccess &&
    typeof impactQuery.data?.revision === 'number' &&
    impactQuery.data.revision !== change.revision;

  const isRemovalsSyncing =
    workspaceRemovalsQuery.isPending ||
    workspaceRemovalsQuery.isFetching ||
    isRefetchingChange;

  const removalsStatus: 'loading' | 'ready' | 'error' = isRemovalsSyncing
    ? 'loading'
    : workspaceRemovalsError ||
        workspaceRemovalsRevisionMismatch ||
        impactRevisionMismatch ||
        !workspaceRemovalsQuery.isSuccess
      ? 'error'
      : 'ready';

  const effectiveRemovalsError = workspaceRemovalsError
    ? workspaceRemovalsError
    : workspaceRemovalsRevisionMismatch || impactRevisionMismatch
      ? {
          message: '本单内容刚被更新，待移除状态尚未同步，请重试刷新。',
          requestId: null,
        }
      : null;

  const handleRebasedWithoutConflicts = useCallback(() => {
    openMergeBatch(null);
    setCompletedMergeRelease(null);
    submitFlow.resetFlow();
    void onRefetchChange();
    void impactQuery.refetch();
    void workspaceRemovalsQuery.refetch();
  }, [impactQuery, onRefetchChange, openMergeBatch, submitFlow, workspaceRemovalsQuery]);

  const handleConflictsFound = useCallback(
    (batchId: string) => {
      setCompletedMergeRelease(null);
      submitFlow.resetFlow();
      void onRefetchChange();
      openMergeBatch(batchId);
    },
    [onRefetchChange, openMergeBatch, submitFlow],
  );

  const rebaseAction = useRebaseChangeAction({
    change,
    isDraftViewActive: activeView === 'draft',
    onRebasedWithoutConflicts: handleRebasedWithoutConflicts,
    onConflictsFound: handleConflictsFound,
  });

  const handleRecalculateMerge = useCallback(async () => {
    if (isRecalculatingRefetch || rebaseAction.isRebasing) {
      return;
    }
    recalcSeqRef.current += 1;
    const attemptSeq = recalcSeqRef.current;
    const capturedScopeKey = activeChange.scopeKey;
    const capturedChangeId = change.id;

    setIsRecalculatingRefetch(true);
    setRecalculateError(null);
    rebaseAction.clearFeedback();

    try {
      const refetched = await onRefetchChange();
      if (
        !isMountedRef.current ||
        recalcSeqRef.current !== attemptSeq ||
        !activeChange.isScopeCurrent(capturedScopeKey) ||
        capturedChangeId !== change.id
      ) {
        return;
      }
      if (refetched.isError || !refetched.data) {
        if (refetched.error && shouldIgnoreReadError(refetched.error)) {
          return;
        }
        const uiError = toUiError(refetched.error, '重新读取改动单失败，请重试。');
        setRecalculateError({
          message: uiError.message,
          requestId: uiError.requestId,
        });
        return;
      }
      const freshChange = refetched.data.data;
      if (freshChange.status !== 'draft' || !freshChange.operations.includes('rebase')) {
        if (freshChange.status !== 'draft' || !freshChange.mergeBatchId?.trim()) {
          openMergeBatch(null);
        } else {
          setRecalculateError({
            message: '当前改动单已无权或无需重新计算合并。',
            requestId: null,
          });
        }
        return;
      }
      await rebaseAction.startRebase({ revision: freshChange.revision });
    } finally {
      if (isMountedRef.current && recalcSeqRef.current === attemptSeq) {
        setIsRecalculatingRefetch(false);
      }
    }
  }, [
    activeChange,
    change.id,
    isRecalculatingRefetch,
    onRefetchChange,
    openMergeBatch,
    rebaseAction,
  ]);

  const handleMergeCompleted = useCallback(
    (receipt: MergeReceipt) => {
      openMergeBatch(null);
      rebaseAction.clearFeedback();
      setCompletedMergeRelease({
        changeId: change.id,
        scopeKey: activeChange.scopeKey,
        baseRelease: receipt.baseRelease,
      });
      submitFlow.resetFlow();
      void onRefetchChange();
      void impactQuery.refetch();
      void workspaceRemovalsQuery.refetch();
    },
    [
      activeChange.scopeKey,
      change.id,
      impactQuery,
      onRefetchChange,
      openMergeBatch,
      rebaseAction,
      submitFlow,
      workspaceRemovalsQuery,
    ],
  );

  const submissionQuery = useQuery<ReviewSubmission>({
    queryKey: buildChangeSubmissionQueryKey(
      workspace.queryScope,
      change.id,
      viewingVersion ?? 0,
      activeChange.domainScope,
    ),
    enabled: viewingVersion !== null,
    staleTime: 0,
    placeholderData: (previousData, previousQuery) => {
      if (
        !previousData ||
        previousData.changeId !== change.id ||
        previousData.version !== viewingVersion ||
        !previousQuery ||
        !isSameScopeExceptRelease(
          previousQuery.queryKey[1],
          workspace.queryScope,
          activeChange.domainScope,
        )
      ) {
        return undefined;
      }
      return previousData;
    },
    queryFn: ({ signal }) =>
      getChangeSubmission(requestClient, change.id, viewingVersion as number, signal),
  });

  const submission = submissionQuery.data ?? null;
  const submissionRunId = submission?.runId ?? null;

  const checkRunQuery = useQuery<HealthReport>({
    queryKey: buildCheckRunQueryKey(
      workspace.queryScope,
      submissionRunId ?? '',
      change.id,
      activeChange.domainScope,
    ),
    enabled: Boolean(submissionRunId),
    staleTime: 0,
    placeholderData: (previousData, previousQuery) => {
      if (
        !previousData ||
        previousData.run?.runId !== submissionRunId ||
        !previousQuery ||
        !isSameScopeExceptRelease(
          previousQuery.queryKey[1],
          workspace.queryScope,
          activeChange.domainScope,
        )
      ) {
        return undefined;
      }
      return previousData;
    },
    queryFn: ({ signal }) => getCheckRun(requestClient, submissionRunId as string, signal),
  });

  const isCurrentSubmissionView =
    viewingVersion !== null &&
    !isViewingOlderSubmission &&
    submission !== null &&
    submission.version === viewingVersion;
  const isCheckEvidenceLoaded =
    Boolean(submissionRunId) &&
    checkRunQuery.isSuccess &&
    Boolean(checkRunQuery.data?.run);

  const handleOpenReleaseDetail = useCallback(
    (release: number) => {
      if (onOpenReleaseDetail) {
        onOpenReleaseDetail(release);
        return;
      }
      void navigate(workspace.buildPathWithDomain(`/releases?tab=history&release=${release}`));
    },
    [navigate, onOpenReleaseDetail, workspace],
  );

  // 发布完成后跳往对象浏览，仅携带可见目标分组，不混入已发布改动单参数
  const handleOpenExploreAfterPublish = useCallback(() => {
    const query = new URLSearchParams();
    const visibleMainDomain = session.domains.some((d) => d.id === change.mainDomainId)
      ? change.mainDomainId
      : null;
    const domainParam = visibleMainDomain ?? workspace.selectedDomainValue;
    if (domainParam) {
      query.set('domain', domainParam);
    }
    const suffix = query.toString();
    void navigate(suffix ? `/explore?${suffix}` : '/explore');
  }, [change.mainDomainId, navigate, session.domains, workspace.selectedDomainValue]);

  const handlePublished = useCallback(
    (receipt: PublishReceipt, meta: PublishSuccessMeta) => {
      setPublishConfirmOpen(false);
      setConfirmedPublished({
        changeId: change.id,
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        release: receipt.release,
      });
      if (!meta.releaseAdvanced) {
        void onRefetchChange();
      }
    },
    [change.id, onRefetchChange, session.authzGeneration, session.member.id],
  );

  const publishFlow = usePublishChangeFlow({
    change,
    submission,
    isCurrentSubmissionView,
    isCheckEvidenceLoaded,
    viewIdentity: String(activeView),
    onPublished: handlePublished,
  });

  // 发布离开“待确认/发布中”状态后立即关闭确认框，让重查进度、失败定位或成功条就地呈现
  useEffect(() => {
    if (
      publishConfirmOpen &&
      publishFlow.phase !== 'idle' &&
      publishFlow.phase !== 'publishing'
    ) {
      setPublishConfirmOpen(false);
    }
  }, [publishConfirmOpen, publishFlow.phase]);

  const submissionResourceNameById = useMemo(() => {
    const map = new Map<string, string>();
    if (!submission) {
      return map;
    }
    for (const item of submission.items) {
      if (item.name?.trim()) {
        map.set(item.stableId, item.name.trim());
      }
    }
    for (const def of submission.impact.definitions) {
      if (def.name?.trim() && !map.has(def.stableId)) {
        map.set(def.stableId, def.name.trim());
      }
    }
    return map;
  }, [submission]);

  const submissionRemovedIds = useMemo(() => {
    const set = new Set<string>();
    if (!submission) {
      return set;
    }
    for (const item of submission.items) {
      if (item.difference === 'removed') {
        set.add(item.stableId);
      }
    }
    return set;
  }, [submission]);

  const resourceGroups = useMemo<ResourceReviewGroup[]>(() => {
    if (!submission) {
      return [];
    }
    const tasksByStableId = new Map<string, ApprovalTask[]>();
    for (const task of submission.tasks) {
      const list = tasksByStableId.get(task.stableId);
      if (list) {
        list.push(task);
      } else {
        tasksByStableId.set(task.stableId, [task]);
      }
    }

    const impactDefById = new Map(
      submission.impact.definitions.map((def) => [def.stableId, def] as const),
    );
    const seenStableIds = new Set<string>();
    const groups: ResourceReviewGroup[] = [];

    for (const item of submission.items) {
      seenStableIds.add(item.stableId);
      const tasks = tasksByStableId.get(item.stableId) ?? [];
      const hasActionableTask =
        !isHistoricalTaskMode &&
        change.status === 'in_review' &&
        tasks.some((task) => task.status === 'pending' && task.canDecide);
      groups.push({
        stableId: item.stableId,
        item,
        tasks,
        hasActionableTask,
      });
    }

    for (const [stableId, tasks] of tasksByStableId.entries()) {
      if (seenStableIds.has(stableId)) {
        continue;
      }
      const impactDef = impactDefById.get(stableId);
      const hasActionableTask =
        !isHistoricalTaskMode &&
        change.status === 'in_review' &&
        tasks.some((task) => task.status === 'pending' && task.canDecide);
      groups.push({
        stableId,
        fallbackResource: {
          stableId,
          name: impactDef?.name ?? '',
          kind: impactDef?.kind ?? '',
          domainId: impactDef?.domainId ?? tasks[0]?.domainId ?? '',
        },
        tasks,
        hasActionableTask,
      });
    }

    return groups;
  }, [change.status, isHistoricalTaskMode, submission]);

  const versionOptions = useMemo<Array<{ value: number | 'draft'; label: string }>>(() => {
    if (latestSubmission === null) {
      return [];
    }
    const options: Array<{ value: number | 'draft'; label: string }> = [];
    if (change.status === 'draft') {
      options.push({ value: 'draft', label: '当前草稿' });
    }
    for (let v = latestSubmission; v >= 1; v -= 1) {
      const suffix =
        v === latestSubmission && change.status !== 'draft' ? '（当前）' : '';
      options.push({ value: v, label: `第 ${v} 版${suffix}` });
    }
    return options;
  }, [change.status, latestSubmission]);

  const publishedReleaseNumber =
    change.status === 'published' &&
    typeof change.publishedRelease === 'number' &&
    Number.isSafeInteger(change.publishedRelease) &&
    change.publishedRelease >= 1
      ? change.publishedRelease
      : null;

  const transitionalPublishedRelease =
    confirmedPublished !== null &&
    confirmedPublished.changeId === change.id &&
    confirmedPublished.memberId === session.member.id &&
    confirmedPublished.authzGeneration === session.authzGeneration
      ? confirmedPublished.release
      : null;

  const effectivePublishedRelease = publishedReleaseNumber ?? transitionalPublishedRelease;

  const domainName = resolveDomainName(session.domains, change.mainDomainId);
  const canReopen =
    !isViewingOlderSubmission &&
    effectivePublishedRelease === null &&
    change.operations.includes('reopen');
  const canTransfer =
    !isViewingOlderSubmission &&
    effectivePublishedRelease === null &&
    change.operations.includes('transfer');
  const canAbandon =
    !isViewingOlderSubmission &&
    effectivePublishedRelease === null &&
    change.operations.includes('abandon');
  const isWritableDraft =
    activeView === 'draft' &&
    change.status === 'draft' &&
    isChangeWritableByMember(change, session.member.id);
  const canOpenAsWorkingDraft =
    isWritableDraft &&
    activeChange.id !== change.id;
  const canWithdrawDirectItems = isWritableDraft;

  const hasPendingMergeBatch = Boolean(change.mergeBatchId?.trim());
  const rollbackOfRelease =
    typeof change.rollbackOf === 'number' &&
    Number.isSafeInteger(change.rollbackOf) &&
    change.rollbackOf >= 1
      ? change.rollbackOf
      : null;
  const activeCompletedMergeRelease =
    completedMergeRelease !== null &&
    completedMergeRelease.changeId === change.id &&
    completedMergeRelease.scopeKey === activeChange.scopeKey
      ? completedMergeRelease.baseRelease
      : null;

  const moreEntries: MenuEntry[] = [];
  if (canTransfer) {
    moreEntries.push({
      id: 'transfer',
      label: '转交',
      onSelect: () => setTransferTarget(change),
    });
  }
  if (canAbandon) {
    if (moreEntries.length > 0) {
      moreEntries.push({ kind: 'separator', id: 'sep-abandon' });
    }
    moreEntries.push({
      id: 'abandon',
      label: '放弃',
      danger: true,
      onSelect: () => setAbandonTarget(change),
    });
  }

  const actionableGroups = resourceGroups.filter((group) => group.hasActionableTask);
  const otherGroups = resourceGroups.filter((group) => !group.hasActionableTask);
  const myPendingTaskCount = submission
    ? submission.tasks.filter(
        (task) => !isHistoricalTaskMode && task.status === 'pending' && task.canDecide,
      ).length
    : 0;
  const approvedOrReusedCount = submission
    ? submission.tasks.filter(
        (task) => task.status === 'approved' || task.status === 'reused',
      ).length
    : 0;
  const rejectedCount = submission
    ? submission.tasks.filter((task) => task.status === 'rejected').length
    : 0;

  // 历史版本顶部状态按该版本本身结论显示（只读），绝不冒充当前版的“审批中”
  let headerStatusLabel =
    effectivePublishedRelease !== null ? '已发布' : formatChangeStatusLabel(change.status);
  let headerStatusTone: StatusTone =
    effectivePublishedRelease !== null ? 'ok' : getChangeStatusTone(change.status);
  if (isViewingOlderSubmission) {
    if (rejectedCount > 0) {
      headerStatusLabel = `第 ${viewingVersion} 版已驳回 · 只读`;
      headerStatusTone = 'bad';
    } else if (
      submission &&
      (submission.directReason ||
        (submission.tasks.length > 0 && approvedOrReusedCount === submission.tasks.length))
    ) {
      headerStatusLabel = `第 ${viewingVersion} 版已批准 · 只读`;
      headerStatusTone = 'ok';
    } else {
      headerStatusLabel = `第 ${viewingVersion} 版 · 只读`;
      headerStatusTone = 'idle';
    }
  }

  const checkRun = checkRunQuery.data?.run ?? null;
  const checkRunMeta = checkRun ? getCheckRunStateMeta(checkRun.state) : null;
  const checkCounts = checkRunQuery.data?.counts ?? null;
  const checkRunError =
    Boolean(submissionRunId) &&
    checkRunQuery.isError &&
    !shouldIgnoreReadError(checkRunQuery.error);
  const submissionReportHref = submissionRunId
    ? buildHealthRunHref(submissionRunId, change.id, workspace.selectedDomainValue)
    : null;

  // 仅在空闲且未产生冲突/重查/已发布时显示页头主发布按钮，避免 409 或重查后继续突出无效操作
  const showHeaderPublishButton =
    publishFlow.canPublish &&
    publishFlow.phase === 'idle' &&
    !isRefetchingChange &&
    effectivePublishedRelease === null;

  const showHeaderReleaseLink =
    !isViewingOlderSubmission && effectivePublishedRelease !== null;

  const impactError =
    impactQuery.error && !shouldIgnoreReadError(impactQuery.error)
      ? toUiError(impactQuery.error, '读取影响范围失败，请重试。')
      : null;
  const submissionError =
    submissionQuery.error && !shouldIgnoreReadError(submissionQuery.error)
      ? toUiError(submissionQuery.error, '读取送审版本详情失败，请重试。')
      : null;

  // 提交回执未知时优先展示错误区内的“重试提交”，避免页头主按钮误重新走一遍完整检查
  const showRetrySubmitOnly =
    submitFlow.phase === 'failed' && Boolean(submitFlow.error?.canRetrySubmitOnly);

  let submitButtonLabel = submitFlow.requiresDirectReason ? '检查并批准' : '提交审批';
  if (submitFlow.phase === 'starting_check') {
    submitButtonLabel = '正在启动检查…';
  } else if (submitFlow.phase === 'polling_check') {
    submitButtonLabel = '正在检查…';
  } else if (submitFlow.phase === 'submitting') {
    submitButtonLabel = submitFlow.requiresDirectReason ? '正在批准…' : '正在提交…';
  } else if (submitFlow.phase === 'blocked') {
    submitButtonLabel = submitFlow.requiresDirectReason ? '重新检查并批准' : '重新检查并提交';
  }

  // 送审证据和当前草稿检查绝不混用。提醒、阻断只计算当前可见且未暂缓的问题。
  const submitFlowActive = activeView === 'draft' && submitFlow.phase !== 'idle';
  const draftBlocked = activeView === 'draft' && submitFlow.phase === 'blocked';
  const rawDraftFindings =
    activeView === 'draft' && change.status === 'draft' && !draftFindingsQuery.isError
      ? (draftFindingsQuery.data ?? null)
      : null;
  const existingDraftReport =
    rawDraftFindings?.run &&
    rawDraftFindings.run.changeId === change.id &&
    rawDraftFindings.run.revision === change.revision &&
    rawDraftFindings.run.state === 'complete' &&
    rawDraftFindings.run.current === true
      ? rawDraftFindings
      : null;
  const activeExistingDraftReport = submitFlowActive ? null : existingDraftReport;
  const existingDraftWarningCount =
    activeExistingDraftReport?.counts?.warning ??
    activeExistingDraftReport?.items.filter((item) => item.severity === 'warning' && !item.snooze)
      .length ??
    0;
  const existingDraftBlockingCount =
    activeExistingDraftReport?.counts?.blocking ??
    activeExistingDraftReport?.items.filter((item) => item.severity === 'blocking' && !item.snooze)
      .length ??
    0;
  const hasExistingDraftFindings =
    Boolean(activeExistingDraftReport) &&
    (existingDraftWarningCount > 0 || existingDraftBlockingCount > 0);
  const report =
    activeView === 'draft'
      ? draftBlocked
        ? submitFlow.report
        : hasExistingDraftFindings
          ? activeExistingDraftReport
          : null
      : checkRunQuery.data;
  const draftReportRunId = draftBlocked
    ? (submitFlow.activeRunId ?? submitFlow.report?.run?.runId ?? null)
    : hasExistingDraftFindings
      ? (activeExistingDraftReport?.run?.runId ?? null)
      : null;
  const reportHref =
    activeView === 'draft'
      ? draftReportRunId
        ? buildHealthRunHref(draftReportRunId, change.id, workspace.selectedDomainValue)
        : null
      : submissionReportHref;
  const filterKey = [
    activeChange.scopeKey, change.id, activeView, highlightedTaskId, report?.run?.runId, draftBlocked,
  ].join('|');
  const conflictBatch = activeView === 'draft' && rebaseAction.canRebase
    ? change.mergeBatchId?.trim()
    : null;
  const showFilters =
    !activeMergeBatchId &&
    (Boolean(submission) || draftBlocked || hasExistingDraftFindings || Boolean(conflictBatch));
  const warningCount =
    report?.counts?.warning ??
    (report
      ? report.items.filter((item) => item.severity === 'warning' && !item.snooze).length
      : undefined);
  const blockingCount =
    report?.counts?.blocking ??
    (report
      ? report.items.filter((item) => item.severity === 'blocking' && !item.snooze).length
      : undefined);
  const isCurrentDraftCheckReport =
    activeView === 'draft' &&
    change.status === 'draft' &&
    !isRefetchingChange &&
    !workspaceRemovalsRevisionMismatch &&
    !impactRevisionMismatch &&
    report?.run?.state === 'complete' &&
    report.run.current === true &&
    report.run.changeId === change.id &&
    report.run.revision === change.revision;
  // 返回只恢复同一份有效检查的页签，权限、发布号与分组已包含在 scopeKey 中。
  const returned = location.state?.reviewFilter;
  const returnedTab =
    isCurrentDraftCheckReport && returned?.key === filterKey ? returned.tab : null;
  const preferredTab =
    draftBlocked || (returnedTab === 'blocking' && blockingCount)
      ? 'blocking'
      : returnedTab === 'warning' && !blockingCount && warningCount
        ? 'warning'
        : 'changes';
  const reviewTab = showFilters && filter?.key === filterKey ? filter.tab : preferredTab;
  const filteredFindings = report?.items.filter((item) => item.severity === reviewTab && !item.snooze) ?? [];
  const showCheckList = reviewTab === 'warning' || (reviewTab === 'blocking' && !draftBlocked);

  function handleDecisionCompleted(): void {
    void onRefetchChange();
    void submissionQuery.refetch();
  }

  const showSubmitterSeparately =
    submission !== null && submission.submittedBy !== change.authorId;
  const displayBaseRelease = submission ? submission.baseRelease : change.baseRelease;
  const displayBaseReleaseLabel = formatReleaseLabel(displayBaseRelease);

  return (
    <div className={styles.root} data-testid="change-review-detail">
      <header className={styles.headerBlock}>
        <div className={styles.titleRow}>
          <div className={styles.titleMain}>
            <Button
              size="sm"
              kind="ghost"
              data-testid="review-back-to-list"
              onClick={onBackToList}
            >
              ← 返回
            </Button>
            <h2 className={styles.title} data-testid="review-change-title">
              {change.title}
            </h2>
            <StatusDot tone={headerStatusTone} label={headerStatusLabel} />
            {showHeaderReleaseLink && effectivePublishedRelease !== null && (
              <span
                className={styles.publishedReleaseTag}
                data-testid="review-published-release"
              >
                发布 {effectivePublishedRelease}
              </span>
            )}
          </div>

          <div className={styles.headerActions}>
            {activeView === 'draft' &&
              submitFlow.canStart &&
              !showRetrySubmitOnly &&
              !hasPendingMergeBatch &&
              !activeMergeBatchId && (
                <Button
                  size="sm"
                  kind={rebaseAction.canRebase ? 'secondary' : 'primary'}
                  loading={submitFlow.isBusy}
                  disabled={submitFlow.phase === 'succeeded' || rebaseAction.isRebasing}
                  data-testid="submit-review-button"
                  onClick={() => {
                    setCompletedMergeRelease(null);
                    rebaseAction.clearFeedback();
                    if (submitFlow.requiresDirectReason) {
                      setApprovalTarget(approvalKey);
                    } else {
                      void submitFlow.startSubmitFlow();
                    }
                  }}
                >
                  {submitButtonLabel}
                </Button>
              )}
            {showHeaderPublishButton && (
              <Button
                size="sm"
                kind="primary"
                data-testid="publish-change-button"
                onClick={() => setPublishConfirmOpen(true)}
              >
                发布
              </Button>
            )}
            {showHeaderReleaseLink && effectivePublishedRelease !== null && (
              <>
                <Button
                  size="sm"
                  kind="primary"
                  data-testid="review-open-explore-link"
                  onClick={handleOpenExploreAfterPublish}
                >
                  去对象浏览
                </Button>
                <Button
                  size="sm"
                  kind="secondary"
                  data-testid="review-open-release-link"
                  onClick={() => handleOpenReleaseDetail(effectivePublishedRelease)}
                >
                  查看发布记录
                </Button>
              </>
            )}
            {canOpenAsWorkingDraft && (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => activeChange.selectChange(change.id)}
              >
                打开此草稿
              </Button>
            )}
            {canReopen && (
              <Button
                size="sm"
                kind={change.status === 'rejected' ? 'primary' : 'secondary'}
                data-testid="reopen-change-button"
                onClick={() => setReopenTarget(change)}
              >
                重开并修改
              </Button>
            )}
            {moreEntries.length > 0 && (
              <Menu
                trigger={
                  <Button size="sm" kind="ghost">
                    更多
                  </Button>
                }
                items={moreEntries}
                side="bottom"
                align="end"
                sideOffset={4}
              />
            )}
          </div>
        </div>

        <div className={styles.metaLine}>
          <span>主分组：{domainName}</span>
          <span>作者：{change.authorName}</span>
          <span className={styles.mono}>
            {displayBaseRelease > 0
              ? `基于${displayBaseReleaseLabel}`
              : `基于版本：${displayBaseReleaseLabel}`}
          </span>
          {rollbackOfRelease !== null && (
            <span className={styles.rollbackOrigin} data-testid="review-rollback-origin">
              <span>回退自：</span>
              <button
                type="button"
                className={styles.rollbackOriginLink}
                data-testid="review-rollback-source-link"
                onClick={() => handleOpenReleaseDetail(rollbackOfRelease)}
              >
                发布 {rollbackOfRelease}
              </button>
            </span>
          )}
          {submission ? (
            <>
              {showSubmitterSeparately && <span>提交人：{submission.submittedByName}</span>}
              <span className={styles.mono}>
                提交于 {formatChangeTimestamp(submission.submittedAt, session.settings.businessTimezone)}
              </span>
              {submission.directReason ? (
                <span>管理员直接批准</span>
              ) : submission.tasks.length > 0 ? (
                <span className={styles.progress} data-testid="review-approval-progress">
                  <progress
                    aria-label="审批进度"
                    value={approvedOrReusedCount}
                    max={submission.tasks.length}
                  />
                  已通过 {approvedOrReusedCount}/{submission.tasks.length}
                </span>
              ) : null}
              <span className={styles.checkInline} data-testid="review-check-evidence">
                {checkRunMeta && (
                  <StatusDot tone={checkRunMeta.tone} label={checkRunMeta.label} />
                )}
                {checkCounts && checkCounts.snoozed > 0 && (
                  <span className={styles.mono}>暂缓 {checkCounts.snoozed}</span>
                )}
                {Boolean(submissionRunId) && checkRunQuery.isPending && (
                  <span className={styles.checkMuted}>检查证据读取中…</span>
                )}
                {checkRunError && (
                  <span className={styles.checkErrorInline}>
                    <span>检查证据读取失败</span>
                    <button
                      type="button"
                      className={styles.inlineRetryButton}
                      onClick={() => {
                        void checkRunQuery.refetch();
                      }}
                    >
                      重试
                    </button>
                  </span>
                )}
                {submissionReportHref && (
                  <Link
                    to={submissionReportHref}
                    className={styles.reportLink}
                    data-testid="submission-check-report-link"
                  >
                    <span>检查报告</span>
                    <IconExternalLink size={14} />
                  </Link>
                )}
              </span>
            </>
          ) : (
            <>
              <span className={styles.mono}>
                更新于 {formatChangeTimestamp(change.updatedAt, session.settings.businessTimezone)}
              </span>
              {activeView === 'draft' && reportHref && (
                <Link
                  to={reportHref}
                  className={styles.reportLink}
                  data-testid="draft-check-report-link"
                >
                  <span>检查报告</span>
                  <IconExternalLink size={14} />
                </Link>
              )}
            </>
          )}
        </div>

        {change.description && <p className={styles.description}>{change.description}</p>}

        {submission?.directReason && (
          <div className={styles.directReasonLine} data-testid="review-direct-reason">
            <span className={styles.directReasonLabel}>直接发布理由：</span>
            <span>{submission.directReason}</span>
          </div>
        )}

        {versionOptions.length > 1 && (
          <div
            className={styles.versionStrip}
            role="tablist"
            aria-label="送审版本历史"
            data-testid="review-version-switcher"
          >
            {versionOptions.map((option) => {
              const isSelected = activeView === option.value;
              return (
                <button
                  key={String(option.value)}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  data-version-option={String(option.value)}
                  className={cx(
                    styles.versionButton,
                    isSelected && styles.versionButtonActive,
                  )}
                  onClick={() => onSelectVersion(option.value)}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        )}
      </header>

      {showFilters && (
        <Tabs
          aria-label="审阅改动"
          value={reviewTab}
          items={[
            { id: 'changes', label: '全部改动', count: activeView === 'draft' ? change.itemCount : submission?.items.length },
            { id: 'warning', label: '提醒', count: warningCount, disabled: !warningCount },
            { id: 'blocking', label: '阻断', count: blockingCount, disabled: !blockingCount && !draftBlocked },
            { id: 'conflict', label: '冲突', disabled: !conflictBatch },
          ]}
          onValueChange={(tab) => {
            if (tab === 'conflict') {
              if (conflictBatch) openMergeBatch(conflictBatch);
              return;
            }
            setFilter({ key: filterKey, tab });
          }}
        />
      )}

      {showCheckList && (
        <section className={styles.findings} aria-label={reviewTab === 'warning' ? '检查提醒' : '检查阻断'}>
          {filteredFindings.map((item) => {
            const detailText = item.detail?.trim() ?? '';
            const hasSpecificDetail = Boolean(detailText && detailText !== item.title.trim());
            const label =
              item.rule === 'DEF-006' && hasSpecificDetail
                ? ''
                : formatFieldPointerLabel(item.pointer);
            const resourceLabel = item.name || formatDefinitionKindLabel(item.kind);
            const definitionId = item.definitionId?.trim() || '';
            const findingDomainId = item.domainId?.trim() || '';
            const findingStableId = item.stableId?.trim() || '';
            const isPendingRemoval = Boolean(
              definitionId &&
                removalsStatus === 'ready' &&
                removalsByStableId.has(definitionId),
            );
            const canEditTarget = Boolean(
              findingDomainId && canEditDefinitionsForDomainId(session, findingDomainId),
            );
            const targetDomainScope =
              findingDomainId && session.domains.some((domain) => domain.id === findingDomainId)
                ? findingDomainId
                : workspace.selectedDomainValue;
            const targetHref =
              isCurrentDraftCheckReport && definitionId && !isPendingRemoval && canEditTarget
                ? buildDefinitionNavigationPath({
                    kind: item.kind,
                    id: definitionId,
                    domainId: findingDomainId,
                    fallbackDomainValue: workspace.selectedDomainValue,
                    changeId: change.id,
                    propertyId:
                      item.kind === 'objectType' &&
                      findingStableId &&
                      findingStableId !== definitionId
                        ? findingStableId
                        : null,
                    visibleDomains: session.domains,
                  })
                : null;
            const targetFixState: HealthFixNavigationState | undefined =
              targetHref && item.kind === 'objectType' && location.pathname === '/releases' &&
              (reviewTab === 'warning' || reviewTab === 'blocking')
                ? {
                    healthFix: {
                      definitionId,
                      kind: item.kind,
                      stableId: findingStableId || definitionId,
                      pointer: item.pointer,
                      rule: item.rule,
                      title: item.title,
                      findingKey: item.key,
                    },
                    healthReturn: {
                      path: currentReviewPath,
                      memberId: session.member.id,
                      authzGeneration: session.authzGeneration,
                      domainScope: workspace.selectedDomainValue,
                      changeSetId: activeChange.requestedChangeId,
                      release: sessionState.currentRelease,
                      targetDomainScope,
                      targetChangeSetId: change.id,
                      sourceChangeRevision: change.revision,
                      sourceRunId: report?.run?.runId ?? null,
                      reviewFilter: { key: filterKey, tab: reviewTab, readOnly: !isWritableDraft },
                    },
                  }
                : undefined;
            return (
              <article className={styles.finding} key={item.key}>
                <StatusDot
                  tone={item.severity === 'warning' ? 'warn' : 'bad'}
                  label={resourceLabel}
                />
                <div>
                  <div className={styles.titleRow}>
                    <span>
                      <strong>{item.title}</strong>
                      {label && ` · ${label}`}
                    </span>
                    {targetHref && (
                      <Link
                        className={styles.reportLink}
                        to={targetHref}
                        state={targetFixState}
                        data-testid="review-finding-link"
                      >
                        {isWritableDraft ? '去处理' : '查看定义'}
                      </Link>
                    )}
                  </div>
                  {item.detail && item.detail !== item.title && <p>{item.detail}</p>}
                  {item.resolution && item.resolution !== item.detail && <p>{item.resolution}</p>}
                </div>
              </article>
            );
          })}
          {reportHref &&
            (Boolean(report?.next) ||
              !filteredFindings.length ||
              (reviewTab === 'warning' &&
                typeof warningCount === 'number' &&
                filteredFindings.length < warningCount) ||
              (reviewTab === 'blocking' &&
                typeof blockingCount === 'number' &&
                filteredFindings.length < blockingCount)) && (
            <Link className={styles.reportLink} to={reportHref}>查看完整检查报告</Link>
          )}
        </section>
      )}

      {activeView === 'draft' ? (
        change.status !== 'draft' ? (
          <EmptyState message="这条改动单尚未产生送审记录。" />
        ) : activeMergeBatchId ? (
          <div className={styles.contentStack}>
            <MergeConflictWorkspace
              key={`${change.id}:${activeMergeBatchId}`}
              change={change}
              batchId={activeMergeBatchId}
              isRecalculating={isRecalculatingRefetch || rebaseAction.isRebasing}
              recalculateError={
                recalculateError ??
                (rebaseAction.error
                  ? {
                      message: rebaseAction.error.message,
                      requestId: rebaseAction.error.requestId,
                    }
                  : null)
              }
              onRecalculateMerge={handleRecalculateMerge}
              onCompleted={handleMergeCompleted}
              onExitMergeView={() => openMergeBatch(null)}
              onSyncChange={() => {
                void onRefetchChange();
              }}
            />
          </div>
        ) : (
          <div className={styles.contentStack}>
            <DraftRebaseBanner
              change={change}
              rebaseAction={rebaseAction}
              completedMergeRelease={activeCompletedMergeRelease}
              onOpenMergeBatch={(batchId) => openMergeBatch(batchId)}
              onReloadChange={() => {
                void onRefetchChange();
                void impactQuery.refetch();
                void workspaceRemovalsQuery.refetch();
              }}
              onBackToList={onBackToList}
            />

            {submitFlow.requiresDirectReason && submitFlow.canStart && (
              <Dialog
                open={approvalTarget === approvalKey}
                onOpenChange={(open) => { if (!open) setApprovalTarget(null); }}
                title={`批准“${change.title}”`}
                description="检查通过后将以管理员身份直接批准，发布仍需单独确认。"
                size="sm"
                footer={
                  <>
                    <Button kind="secondary" onClick={() => setApprovalTarget(null)}>取消</Button>
                    <Button
                      kind="primary"
                      disabled={!submitFlow.directReason.trim() || submitFlow.isBusy}
                      onClick={() => {
                        setApprovalTarget(null);
                        void submitFlow.startSubmitFlow();
                      }}
                    >
                      检查并批准
                    </Button>
                  </>
                }
              >
                <Textarea
                  name="approvalReason"
                  label="批准理由（必填）"
                  required
                  rows={3}
                  value={submitFlow.directReason}
                  error={submitFlow.directReasonError ?? undefined}
                  onChange={(event) => submitFlow.setDirectReason(event.target.value)}
                />
              </Dialog>
            )}
            <SubmitReviewPanel
              change={change}
              flow={submitFlow}
              showBlocking={reviewTab === 'blocking'}
              impact={impactQuery.data ?? null}
              removalsByStableId={removalsStatus === 'ready' ? removalsByStableId : undefined}
              onReloadChange={() => {
                void onRefetchChange();
                void impactQuery.refetch();
                void workspaceRemovalsQuery.refetch();
              }}
              onBackToList={onBackToList}
            />

            {reviewTab === 'changes' && (impactError ? (
              <ErrorNotice
                message={impactError.message}
                requestId={impactError.requestId ?? undefined}
                action={
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      void impactQuery.refetch();
                    }}
                  >
                    重试
                  </Button>
                }
              />
            ) : (
              <ChangeImpactPanel
                impact={impactQuery.data ?? null}
                isLoading={impactQuery.isPending}
                heading="当前草稿影响范围"
                draftActions={{
                  changeId: change.id,
                  removalsByStableId,
                  removalsStatus,
                  removalsError: effectiveRemovalsError,
                  onRetryRemovals: () => {
                    if (workspaceRemovalsRevisionMismatch || impactRevisionMismatch) {
                      void onRefetchChange();
                      void impactQuery.refetch();
                    }
                    void workspaceRemovalsQuery.refetch();
                  },
                  canWithdrawDirectItems,
                  onRequestWithdraw: (item, removal) =>
                    setWithdrawItemTarget({ item, removal }),
                }}
              />
            ))}
          </div>
        )
      ) : (
        <div className={styles.contentStack}>
          {submissionQuery.isPending ? (
            <div role="status" className={styles.loadingBlock}>
              正在加载第 {viewingVersion} 版变更与审批…
            </div>
          ) : submissionError || !submission ? (
            <ErrorNotice
              message={submissionError?.message ?? '无法读取该送审版本的内容。'}
              requestId={submissionError?.requestId ?? undefined}
              action={
                <Button
                  size="sm"
                  kind="secondary"
                  onClick={() => {
                    void submissionQuery.refetch();
                  }}
                >
                  重试
                </Button>
              }
            />
          ) : (
            <>
              {!isViewingOlderSubmission && (
                <PublishFeedbackPanel
                  change={change}
                  submission={submission}
                  flow={publishFlow}
                  onRequestReopen={canReopen ? () => setReopenTarget(change) : undefined}
                  onReloadChange={() => {
                    publishFlow.resetFlow();
                    void onRefetchChange();
                    void submissionQuery.refetch();
                    if (submissionRunId) {
                      void checkRunQuery.refetch();
                    }
                  }}
                  onBackToList={onBackToList}
                />
              )}

              <section className={styles.diffSection} hidden={reviewTab !== 'changes'} aria-label="变更内容与审批任务">
                {resourceGroups.length === 0 ? (
                  <EmptyState message="当前权限下没有可查看的变更明细或审批任务。" />
                ) : actionableGroups.length > 0 ? (
                  <>
                    <div className={styles.groupBlock} data-testid="review-actionable-group">
                      <h3 className={styles.groupHeading}>
                        待我审批（{myPendingTaskCount} 项）
                      </h3>
                      <div className={styles.blockList}>
                        {actionableGroups.map((group, idx) => (
                          <ResourceReviewBlock
                            key={group.stableId}
                            changeId={change.id}
                            changeStatus={change.status}
                            version={submission.version}
                            isHistoricalVersion={isHistoricalTaskMode}
                            item={group.item}
                            fallbackResource={group.fallbackResource}
                            tasks={group.tasks}
                            highlightedTaskId={highlightedTaskId}
                            allowScrollToHighlighted={idx > 0}
                            resourceNameById={submissionResourceNameById}
                            onDecisionCompleted={handleDecisionCompleted}
                          />
                        ))}
                      </div>
                    </div>

                    {otherGroups.length > 0 && (
                      <div className={styles.groupBlock} data-testid="review-other-group">
                        <h3 className={styles.groupHeading}>
                          其他变更（{otherGroups.length} 项）
                        </h3>
                        <div className={styles.blockList}>
                          {otherGroups.map((group) => (
                            <ResourceReviewBlock
                              key={group.stableId}
                              changeId={change.id}
                              changeStatus={change.status}
                              version={submission.version}
                              isHistoricalVersion={isHistoricalTaskMode}
                              item={group.item}
                              fallbackResource={group.fallbackResource}
                              tasks={group.tasks}
                              highlightedTaskId={highlightedTaskId}
                              allowScrollToHighlighted
                              resourceNameById={submissionResourceNameById}
                              onDecisionCompleted={handleDecisionCompleted}
                            />
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className={styles.groupBlock}>
                    <div className={styles.blockList}>
                      {resourceGroups.map((group, idx) => (
                        <ResourceReviewBlock
                          key={group.stableId}
                          changeId={change.id}
                          changeStatus={change.status}
                          version={submission.version}
                          isHistoricalVersion={isHistoricalTaskMode}
                          item={group.item}
                          fallbackResource={group.fallbackResource}
                          tasks={group.tasks}
                          highlightedTaskId={highlightedTaskId}
                          allowScrollToHighlighted={idx > 0}
                          resourceNameById={submissionResourceNameById}
                          onDecisionCompleted={handleDecisionCompleted}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </section>

              <details hidden={reviewTab !== 'changes'} className={styles.impact}>
                <summary>影响范围 · {submission.impact.definitions.length} 项定义
                  {submission.impactChangedSincePrevious && '（较上版有变化）'}
                </summary>
                <ChangeImpactPanel
                  impact={submission.impact}
                  impactChangedSincePrevious={submission.impactChangedSincePrevious}
                  heading="影响范围"
                  linkContext={
                    change.status !== 'abandoned'
                      ? {
                          changeId: change.status === 'published' ? null : change.id,
                          excludedStableIds: submissionRemovedIds,
                        }
                      : undefined
                  }
                />
              </details>
            </>
          )}
        </div>
      )}

      {submission && (
        <PublishConfirmDialog
          open={publishConfirmOpen}
          change={change}
          submission={submission}
          isPublishing={publishFlow.phase === 'publishing'}
          onOpenChange={setPublishConfirmOpen}
          onConfirm={() => {
            void publishFlow.confirmPublish();
          }}
        />
      )}

      <ReopenChangeDialog
        change={reopenTarget}
        onClose={() => setReopenTarget(null)}
        onReopened={() => {
          void onRefetchChange();
          onSelectVersion('draft');
        }}
      />

      <TransferChangeDialog
        change={transferTarget}
        onClose={() => setTransferTarget(null)}
        onTransferred={() => {
          void onRefetchChange();
        }}
      />

      <AbandonChangeDialog
        change={abandonTarget}
        onClose={() => setAbandonTarget(null)}
        onAbandoned={() => {
          void onRefetchChange();
        }}
      />

      <WithdrawDraftItemDialog
        change={change}
        target={withdrawItemTarget}
        onClose={() => setWithdrawItemTarget(null)}
        onWithdrawn={() => {
          submitFlow.resetFlow();
          void onRefetchChange();
          void impactQuery.refetch();
          void workspaceRemovalsQuery.refetch();
        }}
        onRefreshNeeded={() => {
          submitFlow.resetFlow();
          void onRefetchChange();
          void impactQuery.refetch();
          void workspaceRemovalsQuery.refetch();
        }}
      />
    </div>
  );
}

/** 渲染单张改动单的送审/审批工作区；不覆盖当前标签页另一张正在编辑的工作草稿 ?change=。 */
export function ChangeReviewDetail({
  changeId,
  requestedVersion,
  highlightedTaskId,
  requestedMergeBatchId = null,
  onSelectVersion,
  onSelectMergeBatch,
  onBackToList,
  onOpenReleaseDetail,
}: ChangeReviewDetailProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();

  const changeQuery = useQuery<ChangeDetailRecord>({
    queryKey: buildChangeDetailQueryKey(
      workspace.queryScope,
      changeId,
      activeChange.domainScope,
    ),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    placeholderData: (previousData, previousQuery) => {
      if (
        !previousData ||
        previousData.data.id !== changeId ||
        !previousQuery ||
        !isSameScopeExceptRelease(
          previousQuery.queryKey[1],
          workspace.queryScope,
          activeChange.domainScope,
        )
      ) {
        return undefined;
      }
      return previousData;
    },
    queryFn: ({ signal }) => getChange(requestClient, changeId, signal),
  });

  const change = changeQuery.data?.data ?? null;
  const visibleChangeError =
    changeQuery.error && !shouldIgnoreReadError(changeQuery.error)
      ? toUiError(changeQuery.error, '读取改动单详情失败，请重试。')
      : null;

  if (changeQuery.isPending) {
    return (
      <div className={styles.root} data-testid="change-review-detail">
        <div className={styles.titleMain}>
          <Button size="sm" kind="ghost" onClick={onBackToList}>
            ← 返回
          </Button>
        </div>
        <div role="status" className={styles.loadingBlock}>
          正在加载改动单…
        </div>
      </div>
    );
  }

  if (visibleChangeError || !change) {
    return (
      <div className={styles.root} data-testid="change-review-detail">
        <div className={styles.titleMain}>
          <Button size="sm" kind="ghost" onClick={onBackToList}>
            ← 返回
          </Button>
        </div>
        <ErrorNotice
          message={visibleChangeError?.message ?? '未找到这条改动单，或你当前无权查看。'}
          requestId={visibleChangeError?.requestId ?? undefined}
          action={
            <div className={styles.inlineActions}>
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  void changeQuery.refetch();
                }}
              >
                重试
              </Button>
              <Button size="sm" kind="ghost" onClick={onBackToList}>
                返回列表
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  return (
    <ChangeReviewDetailLoaded
      key={change.id}
      change={change}
      isRefetchingChange={changeQuery.isPlaceholderData}
      requestedVersion={requestedVersion}
      highlightedTaskId={highlightedTaskId}
      requestedMergeBatchId={requestedMergeBatchId}
      onSelectVersion={onSelectVersion}
      onSelectMergeBatch={onSelectMergeBatch}
      onBackToList={onBackToList}
      onOpenReleaseDetail={onOpenReleaseDetail}
      onRefetchChange={changeQuery.refetch}
    />
  );
}
