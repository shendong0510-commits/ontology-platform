// 跨建模页共用的原地改动单选择与目标分组确认弹窗：支持具体可写分组自动准备专用工作草稿，全部分组先选目标分组再建草稿，绝不跨页面模块引用或静默切分组。
import { useQuery } from '@tanstack/react-query';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation } from 'react-router';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkingDraft } from '../../app/useWorkingDraft';
import { useActiveChange, useWorkspace } from '../../app/WorkspaceContext';
import type { UiErrorInfo } from '../api/accessApi';
import {
  buildChangesListQueryKey,
  canOpenChangeInDomain,
  type ChangeSet,
  type ChangeSetPage,
  formatChangeTimestamp,
  formatReleaseLabel,
  getEditableChangeDomains,
  listChanges,
  resolveDomainName,
} from '../api/changes';
import {
  ApiProblemError,
  isAbortOrStaleError,
  parseProblem,
  type SessionDomain,
} from '../api/requests';
import {
  Button,
  Dialog,
  EmptyState,
  ErrorNotice,
  GSearch,
  IconPlus,
  Input,
  Select,
  type SelectOption,
  StatusDot,
} from '../ui';
import styles from './LinkDialogs.module.css';

export type PickerTargetDomainAction = 'handoff' | 'switch-domain';

export interface LinkChangePickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  description?: string;
  canCreateChange: boolean;
  /** 默认为 true：未选改动单时自动准备专用工作草稿，全部分组先选目标分组再建草稿；传入 false 时固定展示手动选单列表。 */
  autoWorkingDraft?: boolean;
  /** 全部分组/只读分组选定目标分组后的衔接方式：handoff 交接给下游目标分组弹窗，switch-domain 显式切到目标分组后再选单。 */
  targetDomainAction?: PickerTargetDomainAction;
  /** 优先推荐的目标分组 ID（如全部分组下“公共 ↔ 业务”对称推导出的可写业务组）。 */
  preferredDomainId?: string | null;
  /** 与当前操作直接相关的候选可写分组 ID（稳定排序置前，便于跨组选择）。 */
  candidateDomainIds?: readonly string[];
  /** 跨组归属不明确时传 true：不预选默认值，交由用户显式选择目标分组。 */
  requireExplicitDomainChoice?: boolean;
  /** 列表查询缓存视图标识，用于隔离不同建模入口的草稿列表缓存。 */
  viewId?: string;
  /** 内部按钮 data-testid 前缀，默认 link-picker，供对象选单薄封装沿用既有测试锚点。 */
  testIdPrefix?: string;
  onSelectChange: (change: ChangeSet) => void;
  onRequestCreateChange: () => void;
}

const SEARCH_DEBOUNCE_MS = 220;
const WORKING_DRAFT_DOMAIN_HANDOFF_TTL_MS = 8_000;

interface WorkingDraftTargetDomainHandoff {
  readonly changeId: string;
  readonly domainId: string;
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly selectedDomainValue: string | null;
  readonly pathname: string;
  readonly expiresAt: number;
}

interface HandoffMatcher {
  readonly changeId: string | null;
  readonly isWritable: boolean;
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly selectedDomainValue: string | null;
  readonly pathname: string;
  readonly writableDomains: readonly SessionDomain[];
}

interface PendingDomainSwitch {
  readonly change: ChangeSet;
  readonly targetDomainId: string;
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly pathname: string;
  readonly openSeq: number;
}

let pendingDomainHandoff: WorkingDraftTargetDomainHandoff | null = null;

function clearWorkingDraftTargetDomainHandoff(): void {
  pendingDomainHandoff = null;
}

function setWorkingDraftTargetDomainHandoff(next: WorkingDraftTargetDomainHandoff): void {
  pendingDomainHandoff = next;
}

function peekWorkingDraftTargetDomainHandoff(matcher: HandoffMatcher): string | null {
  const handoff = pendingDomainHandoff;
  if (!handoff || !matcher.isWritable || !matcher.changeId) {
    return null;
  }
  if (Date.now() > handoff.expiresAt) {
    return null;
  }
  if (
    handoff.changeId !== matcher.changeId ||
    handoff.memberId !== matcher.memberId ||
    handoff.authzGeneration !== matcher.authzGeneration ||
    handoff.selectedDomainValue !== matcher.selectedDomainValue ||
    handoff.pathname !== matcher.pathname
  ) {
    return null;
  }
  if (!matcher.writableDomains.some((domain) => domain.id === handoff.domainId)) {
    return null;
  }
  return handoff.domainId;
}

function consumeWorkingDraftTargetDomainHandoff(matcher: HandoffMatcher): string | null {
  const matchedDomainId = peekWorkingDraftTargetDomainHandoff(matcher);
  if (!matchedDomainId) {
    if (
      pendingDomainHandoff &&
      (Date.now() > pendingDomainHandoff.expiresAt ||
        pendingDomainHandoff.memberId !== matcher.memberId ||
        pendingDomainHandoff.authzGeneration !== matcher.authzGeneration ||
        pendingDomainHandoff.pathname !== matcher.pathname)
    ) {
      clearWorkingDraftTargetDomainHandoff();
    }
    return null;
  }
  clearWorkingDraftTargetDomainHandoff();
  return matchedDomainId;
}

/** 排序可选目标分组：优先命中推荐分组与候选端点分组，其次具备定义编辑权且非公共的分组，保持服务端授权边界不变。 */
function orderEditableTargetDomains(
  domains: readonly SessionDomain[],
  preferredDomainId?: string | null,
  candidateDomainIds?: readonly string[],
): SessionDomain[] {
  const candidateSet = candidateDomainIds ? new Set(candidateDomainIds) : null;
  return [...domains].sort((a, b) => {
    const aPreferred = preferredDomainId && a.id === preferredDomainId ? 1 : 0;
    const bPreferred = preferredDomainId && b.id === preferredDomainId ? 1 : 0;
    if (aPreferred !== bPreferred) {
      return bPreferred - aPreferred;
    }
    if (candidateSet && candidateSet.size > 0) {
      const aCand = candidateSet.has(a.id) ? 1 : 0;
      const bCand = candidateSet.has(b.id) ? 1 : 0;
      if (aCand !== bCand) {
        return bCand - aCand;
      }
    }
    const score = (domain: SessionDomain): number => {
      const canEditDef = domain.operations.includes('definition.edit') ? 2 : 0;
      const nonPublic = domain.isPublic ? 0 : 1;
      return canEditDef + nonPublic;
    };
    return score(b) - score(a);
  });
}

/** 根据真实主分组、推荐归属与公共分组属性生成准确选项说明，绝不将推荐值误标为改动单主分组。 */
export function resolveTargetDomainOptionDescription(params: {
  readonly domain: SessionDomain;
  readonly activeChangeMainDomainId: string | null;
  readonly preferredDomainId: string | null;
}): string | undefined {
  const { domain, activeChangeMainDomainId, preferredDomainId } = params;
  if (activeChangeMainDomainId && domain.id === activeChangeMainDomainId) {
    return domain.isPublic ? '当前改动单主分组 · 公共分组' : '当前改动单主分组';
  }
  if (preferredDomainId && domain.id === preferredDomainId) {
    return domain.isPublic ? '推荐归属 · 公共分组' : '推荐归属';
  }
  return domain.isPublic ? '公共分组' : undefined;
}

/** 原地获取专用工作草稿、选目标分组或手动选择草稿改动单，供对象、图、链接、行动、规则与可复用页共用。 */
export function LinkChangePickerDialog({
  open,
  onOpenChange,
  title = '选择改动单继续',
  description,
  canCreateChange,
  autoWorkingDraft = true,
  targetDomainAction = 'handoff',
  preferredDomainId = null,
  candidateDomainIds,
  requireExplicitDomainChoice = false,
  viewId = 'links-change-picker',
  testIdPrefix = 'link-picker',
  onSelectChange,
  onRequestCreateChange,
}: LinkChangePickerDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const location = useLocation();
  const {
    isPending: isWorkingDraftPending,
    error: workingDraftError,
    resolveWorkingDraft,
    cancel: cancelWorkingDraft,
    clearError: clearWorkingDraftError,
  } = useWorkingDraft();

  const editableDomains = useMemo(
    () =>
      orderEditableTargetDomains(
        getEditableChangeDomains(session),
        preferredDomainId,
        candidateDomainIds,
      ),
    [session, preferredDomainId, candidateDomainIds],
  );
  const defaultTargetDomainId = useMemo<string | null>(() => {
    if (requireExplicitDomainChoice && !preferredDomainId) {
      return null;
    }
    if (preferredDomainId && editableDomains.some((d) => d.id === preferredDomainId)) {
      return preferredDomainId;
    }
    return editableDomains[0]?.id ?? null;
  }, [editableDomains, preferredDomainId, requireExplicitDomainChoice]);
  const concreteWritableDomain = useMemo<SessionDomain | null>(
    () =>
      workspace.activeDomain && canOpenChangeInDomain(workspace.activeDomain)
        ? workspace.activeDomain
        : null,
    [workspace.activeDomain],
  );

  const canAutoWorkingDraft =
    autoWorkingDraft && activeChange.status === 'none' && activeChange.canAccessChanges;

  const [manualFallback, setManualFallback] = useState(false);
  const [autoFallbackError, setAutoFallbackError] = useState<UiErrorInfo | null>(null);
  const [selectedTargetDomainId, setSelectedTargetDomainId] = useState<string | null>(
    defaultTargetDomainId,
  );
  const [pendingDomainSwitch, setPendingDomainSwitch] = useState<PendingDomainSwitch | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [cursorStack, setCursorStack] = useState<ReadonlyArray<string | undefined>>([undefined]);
  const [pageIndex, setPageIndex] = useState(0);
  const timerRef = useRef<number | null>(null);
  const composingRef = useRef(false);

  // 以当前业务路径、查询串与锚点判定页面位置，允许同页同查询仅清空 history.state 的 replace，不误取消自动工作草稿
  const routeSnapshot = `${location.pathname}${location.search}${location.hash}`;
  const openSessionSeqRef = useRef(0);
  const autoAttemptedSeqRef = useRef(0);
  const settledOpenSeqRef = useRef(0);
  const autoAttemptTokenRef = useRef(0);
  const activeAutoAttemptRef = useRef<{ openSeq: number; token: number } | null>(null);
  const openContextRef = useRef<{ scopeKey: string; routeSnapshot: string } | null>(null);
  const latestOpenRef = useRef(open);
  const onOpenChangeRef = useRef(onOpenChange);
  const onSelectChangeRef = useRef(onSelectChange);

  useLayoutEffect(() => {
    latestOpenRef.current = open;
    onOpenChangeRef.current = onOpenChange;
    onSelectChangeRef.current = onSelectChange;
  }, [open, onOpenChange, onSelectChange]);

  const effectiveMode: 'auto' | 'pick-domain' | 'manual' = !open
    ? 'manual'
    : pendingDomainSwitch
      ? 'pick-domain'
      : manualFallback
        ? 'manual'
        : canAutoWorkingDraft && concreteWritableDomain
          ? 'auto'
          : canAutoWorkingDraft && !concreteWritableDomain && editableDomains.length > 0
            ? 'pick-domain'
            : 'manual';

  // 打开归位、关闭清理与静默获取期间作用域变更收口
  useEffect(() => {
    if (!open) {
      openContextRef.current = null;
      autoAttemptTokenRef.current += 1;
      activeAutoAttemptRef.current = null;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      composingRef.current = false;
      cancelWorkingDraft();
      clearWorkingDraftError();
      setPendingDomainSwitch(null);
      setManualFallback(false);
      setAutoFallbackError(null);
      setSearchInput('');
      setAppliedSearch('');
      setCursorStack([undefined]);
      setPageIndex(0);
      return;
    }

    if (!openContextRef.current) {
      clearWorkingDraftTargetDomainHandoff();
      openSessionSeqRef.current += 1;
      openContextRef.current = {
        scopeKey: activeChange.scopeKey,
        routeSnapshot,
      };
      setSelectedTargetDomainId(defaultTargetDomainId);
      return;
    }

    // 静默获取工作草稿期间若切换分组或发生路由跳转，立即关闭本次自动进入，避免悬空状态
    if (
      !pendingDomainSwitch &&
      effectiveMode === 'auto' &&
      settledOpenSeqRef.current !== openSessionSeqRef.current &&
      (openContextRef.current.scopeKey !== activeChange.scopeKey ||
        openContextRef.current.routeSnapshot !== routeSnapshot)
    ) {
      settledOpenSeqRef.current = openSessionSeqRef.current;
      autoAttemptTokenRef.current += 1;
      activeAutoAttemptRef.current = null;
      cancelWorkingDraft();
      onOpenChangeRef.current(false);
    }
  }, [
    open,
    activeChange.scopeKey,
    routeSnapshot,
    effectiveMode,
    pendingDomainSwitch,
    defaultTargetDomainId,
    cancelWorkingDraft,
    clearWorkingDraftError,
  ]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  // switch-domain 模式：目标分组切换提交后，先关闭选单再同步回调选中已核实的工作草稿
  useEffect(() => {
    if (!pendingDomainSwitch) {
      return;
    }
    if (
      !open ||
      openSessionSeqRef.current !== pendingDomainSwitch.openSeq ||
      session.member.id !== pendingDomainSwitch.memberId ||
      session.authzGeneration !== pendingDomainSwitch.authzGeneration ||
      location.pathname !== pendingDomainSwitch.pathname
    ) {
      setPendingDomainSwitch(null);
      return;
    }
    if (workspace.activeDomain?.id === pendingDomainSwitch.targetDomainId) {
      const resolvedChange = pendingDomainSwitch.change;
      const capturedSeq = pendingDomainSwitch.openSeq;
      setPendingDomainSwitch(null);
      if (settledOpenSeqRef.current === capturedSeq) {
        return;
      }
      settledOpenSeqRef.current = capturedSeq;
      onOpenChangeRef.current(false);
      onSelectChangeRef.current(resolvedChange);
    }
  }, [
    pendingDomainSwitch,
    open,
    session.member.id,
    session.authzGeneration,
    location.pathname,
    workspace.activeDomain?.id,
  ]);

  // 具体可写分组且当前无选单时：直接请求专用工作草稿并读回核实，不闪出选单器；每轮打开仅允许唯一有效令牌消费一次结果
  const triggerAutoWorkingDraft = useCallback(
    async (domainId: string, capturedSeq: number, explicitToken?: number) => {
      const attemptToken = explicitToken ?? (autoAttemptTokenRef.current += 1);
      activeAutoAttemptRef.current = { openSeq: capturedSeq, token: attemptToken };
      setAutoFallbackError(null);
      const result = await resolveWorkingDraft(domainId);
      const active = activeAutoAttemptRef.current;
      if (
        !active ||
        active.openSeq !== capturedSeq ||
        active.token !== attemptToken
      ) {
        return;
      }
      activeAutoAttemptRef.current = null;
      if (
        !latestOpenRef.current ||
        openSessionSeqRef.current !== capturedSeq ||
        settledOpenSeqRef.current === capturedSeq
      ) {
        return;
      }
      if (result.status === 'ready') {
        settledOpenSeqRef.current = capturedSeq;
        onOpenChangeRef.current(false);
        onSelectChangeRef.current(result.change);
        return;
      }
      if (result.status === 'error') {
        setAutoFallbackError(result.error);
        setManualFallback(true);
      }
    },
    [resolveWorkingDraft],
  );

  useEffect(() => {
    if (!open || effectiveMode !== 'auto' || !concreteWritableDomain || pendingDomainSwitch) {
      return;
    }
    const seq = openSessionSeqRef.current;
    if (settledOpenSeqRef.current === seq || autoAttemptedSeqRef.current === seq) {
      return;
    }
    const attemptToken = (autoAttemptTokenRef.current += 1);
    autoAttemptedSeqRef.current = seq;
    void triggerAutoWorkingDraft(concreteWritableDomain.id, seq, attemptToken);
    return () => {
      if (
        activeAutoAttemptRef.current?.openSeq === seq &&
        activeAutoAttemptRef.current?.token === attemptToken
      ) {
        activeAutoAttemptRef.current = null;
        if (settledOpenSeqRef.current !== seq) {
          autoAttemptedSeqRef.current = 0;
        }
      }
    };
  }, [open, effectiveMode, concreteWritableDomain, pendingDomainSwitch, triggerAutoWorkingDraft]);

  const activeChangeMainDomainId = activeChange.change?.mainDomainId ?? null;

  const targetDomainOptions = useMemo<SelectOption<string>[]>(
    () =>
      editableDomains.map((domain) => ({
        value: domain.id,
        label: domain.name,
        description: resolveTargetDomainOptionDescription({
          domain,
          activeChangeMainDomainId,
          preferredDomainId,
        }),
      })),
    [editableDomains, activeChangeMainDomainId, preferredDomainId],
  );

  const effectiveTargetDomainId =
    selectedTargetDomainId &&
    editableDomains.some((domain) => domain.id === selectedTargetDomainId)
      ? selectedTargetDomainId
      : requireExplicitDomainChoice && !preferredDomainId
        ? null
        : (editableDomains[0]?.id ?? null);

  const selectedTargetDomain =
    editableDomains.find((domain) => domain.id === effectiveTargetDomainId) ?? null;

  const isTargetDomainBusy = isWorkingDraftPending || pendingDomainSwitch !== null;

  async function handleConfirmTargetDomain(): Promise<void> {
    if (!effectiveTargetDomainId || isTargetDomainBusy) {
      return;
    }
    const capturedSeq = openSessionSeqRef.current;
    const capturedMemberId = session.member.id;
    const capturedAuthzGeneration = session.authzGeneration;
    const capturedSelectedDomainValue = workspace.selectedDomainValue;
    const capturedPathname = location.pathname;

    const result = await resolveWorkingDraft(effectiveTargetDomainId);
    if (
      !latestOpenRef.current ||
      openSessionSeqRef.current !== capturedSeq ||
      settledOpenSeqRef.current === capturedSeq
    ) {
      return;
    }
    if (result.status !== 'ready') {
      return;
    }

    if (targetDomainAction === 'switch-domain') {
      if (workspace.activeDomain?.id === effectiveTargetDomainId) {
        settledOpenSeqRef.current = capturedSeq;
        onOpenChange(false);
        onSelectChange(result.change);
        return;
      }
      setPendingDomainSwitch({
        change: result.change,
        targetDomainId: effectiveTargetDomainId,
        memberId: capturedMemberId,
        authzGeneration: capturedAuthzGeneration,
        pathname: capturedPathname,
        openSeq: capturedSeq,
      });
      workspace.selectDomain(effectiveTargetDomainId);
      return;
    }

    // 交接刚刚选定的目标分组给紧随其后的归属分组确认弹窗，避免在全部分组下重复询问
    settledOpenSeqRef.current = capturedSeq;
    setWorkingDraftTargetDomainHandoff({
      changeId: result.change.id,
      domainId: effectiveTargetDomainId,
      memberId: capturedMemberId,
      authzGeneration: capturedAuthzGeneration,
      selectedDomainValue: capturedSelectedDomainValue,
      pathname: capturedPathname,
      expiresAt: Date.now() + WORKING_DRAFT_DOMAIN_HANDOFF_TTL_MS,
    });
    onOpenChange(false);
    onSelectChange(result.change);
  }

  function settleManualAction(): void {
    settledOpenSeqRef.current = openSessionSeqRef.current;
    autoAttemptTokenRef.current += 1;
    activeAutoAttemptRef.current = null;
    cancelWorkingDraft();
    setPendingDomainSwitch(null);
  }

  function handleDialogOpenChange(nextOpen: boolean): void {
    if (!nextOpen) {
      settledOpenSeqRef.current = openSessionSeqRef.current;
      autoAttemptTokenRef.current += 1;
      activeAutoAttemptRef.current = null;
      if (isWorkingDraftPending) {
        cancelWorkingDraft();
      }
      setPendingDomainSwitch(null);
    }
    onOpenChange(nextOpen);
  }

  const currentCursor = cursorStack[pageIndex] ?? null;
  const listEnabled = open && activeChange.canAccessChanges && effectiveMode === 'manual';
  const queryKey = useMemo(
    () =>
      buildChangesListQueryKey(
        workspace.queryScope,
        {
          mine: true,
          status: 'draft',
          q: appliedSearch || undefined,
          cursor: currentCursor,
          pageSize: 10,
        },
        {
          viewId,
          domainScope: workspace.selectedDomainValue,
        },
      ),
    [workspace.queryScope, workspace.selectedDomainValue, viewId, appliedSearch, currentCursor],
  );

  const query = useQuery<ChangeSetPage>({
    queryKey,
    enabled: listEnabled,
    staleTime: 0,
    queryFn: ({ signal }) =>
      listChanges(
        requestClient,
        {
          mine: true,
          status: 'draft',
          q: appliedSearch || undefined,
          cursor: currentCursor,
          pageSize: 10,
        },
        signal,
      ),
  });

  const errorProblem = useMemo(() => {
    if (!query.error || isAbortOrStaleError(query.error)) {
      return null;
    }
    return query.error instanceof ApiProblemError ? query.error.problem : parseProblem(null);
  }, [query.error]);

  const items = query.data?.items ?? [];
  const nextCursor = query.data?.next?.trim() || null;
  const isResultsStale =
    query.isFetching || searchInput.trim() !== appliedSearch;
  const isNoDraftHistory =
    !errorProblem && !query.isPending && !appliedSearch && items.length === 0;

  function scheduleSearch(value: string): void {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setAppliedSearch(value.trim());
      setCursorStack([undefined]);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
  }

  function handleSearchChange(value: string): void {
    setSearchInput(value);
    if (composingRef.current) {
      return;
    }
    scheduleSearch(value);
  }

  function commitSearchNow(raw: string): void {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setAppliedSearch(raw.trim());
    setCursorStack([undefined]);
    setPageIndex(0);
  }

  const shouldShowDialog = open && effectiveMode !== 'auto';

  if (effectiveMode === 'pick-domain') {
    const confirmDomainLabel = isTargetDomainBusy
      ? '正在进入草稿…'
      : targetDomainAction === 'switch-domain' && selectedTargetDomain
        ? `切换到「${selectedTargetDomain.name}」并继续`
        : '进入该分组草稿';

    return (
      <Dialog
        open={shouldShowDialog}
        onOpenChange={handleDialogOpenChange}
        title="选择目标分组"
        size="sm"
        closeLabel="关闭选择目标分组"
        footer={
          <div className={styles.footer}>
            <Button
              kind="ghost"
              size="sm"
              disabled={isTargetDomainBusy}
              data-testid={`${testIdPrefix}-switch-manual`}
              onClick={() => {
                clearWorkingDraftError();
                setManualFallback(true);
              }}
            >
              改选已有改动单
            </Button>
            <div className={styles.primaryGroup}>
              <Button
                kind="secondary"
                size="sm"
                onClick={() => handleDialogOpenChange(false)}
              >
                取消
              </Button>
              <Button
                kind="primary"
                size="sm"
                loading={isTargetDomainBusy}
                disabled={!effectiveTargetDomainId || isTargetDomainBusy}
                data-testid={`${testIdPrefix}-confirm-domain-draft`}
                onClick={() => {
                  void handleConfirmTargetDomain();
                }}
              >
                {confirmDomainLabel}
              </Button>
            </div>
          </div>
        }
      >
        <div className={styles.body}>
          {workingDraftError && (
            <ErrorNotice
              message={workingDraftError.message}
              requestId={workingDraftError.requestId ?? undefined}
            />
          )}
          <Select
            label="目标分组"
            required
            disabled={isTargetDomainBusy}
            options={targetDomainOptions}
            value={effectiveTargetDomainId}
            placeholder="选择可编辑的具体分组"
            onValueChange={(nextValue) => {
              clearWorkingDraftError();
              setSelectedTargetDomainId(nextValue);
            }}
          />
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={shouldShowDialog}
      onOpenChange={handleDialogOpenChange}
      title={title}
      description={description}
      size="md"
      closeLabel="关闭选择改动单"
      footer={
        <div className={styles.footer}>
          {canCreateChange && !isNoDraftHistory ? (
            <Button
              kind="primary"
              size="sm"
              icon={IconPlus}
              data-testid={`${testIdPrefix}-create-change`}
              onClick={() => {
                settleManualAction();
                onOpenChange(false);
                onRequestCreateChange();
              }}
            >
              新建改动单
            </Button>
          ) : (
            <span />
          )}
          <Button kind="secondary" size="sm" onClick={() => handleDialogOpenChange(false)}>
            取消
          </Button>
        </div>
      }
    >
      <div className={styles.body}>
        {autoFallbackError && (
          <ErrorNotice
            message={autoFallbackError.message}
            requestId={autoFallbackError.requestId ?? undefined}
            action={
              concreteWritableDomain ? (
                <Button
                  size="sm"
                  kind="secondary"
                  loading={isWorkingDraftPending}
                  disabled={isWorkingDraftPending}
                  data-testid={`${testIdPrefix}-retry-working-draft`}
                  onClick={() => {
                    const seq = openSessionSeqRef.current;
                    void triggerAutoWorkingDraft(concreteWritableDomain.id, seq);
                  }}
                >
                  重试
                </Button>
              ) : undefined
            }
          />
        )}

        {!isNoDraftHistory && (
          <div className={styles.searchRow}>
            <Input
              size="sm"
              leadingIcon={GSearch}
              aria-label="按标题搜索我的草稿改动单"
              placeholder="按标题搜索我的草稿改动单"
              value={searchInput}
              onChange={(event) => handleSearchChange(event.target.value)}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={(event) => {
                composingRef.current = false;
                scheduleSearch(event.currentTarget.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  commitSearchNow(searchInput);
                }
              }}
            />
            {searchInput && (
              <Button
                size="sm"
                kind="ghost"
                onClick={() => {
                  setSearchInput('');
                  commitSearchNow('');
                }}
              >
                清除
              </Button>
            )}
          </div>
        )}

        {errorProblem ? (
          <ErrorNotice
            message={errorProblem.detail || errorProblem.title}
            requestId={errorProblem.requestId ?? undefined}
            action={
              <Button size="sm" kind="secondary" onClick={() => void query.refetch()}>
                重试
              </Button>
            }
          />
        ) : query.isPending ? (
          <div className={styles.loading} role="status">
            正在读取你的草稿改动单…
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            message={
              appliedSearch ? '没有匹配的草稿改动单。' : '暂无进行中的草稿改动单。'
            }
            action={
              appliedSearch ? (
                <Button
                  size="sm"
                  kind="secondary"
                  onClick={() => {
                    setSearchInput('');
                    commitSearchNow('');
                  }}
                >
                  清除筛选
                </Button>
              ) : canCreateChange ? (
                <Button
                  size="sm"
                  kind="primary"
                  icon={IconPlus}
                  data-testid={`${testIdPrefix}-create-change`}
                  onClick={() => {
                    settleManualAction();
                    onOpenChange(false);
                    onRequestCreateChange();
                  }}
                >
                  新建改动单
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            <ul
              className={styles.list}
              aria-label="我的草稿改动单列表"
              aria-busy={isResultsStale || undefined}
            >
              {items.map((change) => {
                const isCurrent = activeChange.id === change.id;
                const domainName = resolveDomainName(session.domains, change.mainDomainId);
                return (
                  <li key={change.id} className={styles.row}>
                    <div className={styles.rowMain}>
                      <div className={styles.rowHeader}>
                        <span className={styles.rowTitle}>{change.title}</span>
                        {isCurrent && <StatusDot tone="info" label="当前" />}
                      </div>
                      <div className={styles.rowMeta}>
                        <span>主分组：{domainName}</span>
                        <span>基线：{formatReleaseLabel(change.baseRelease)}</span>
                        <span>
                          更新：
                          {formatChangeTimestamp(
                            change.updatedAt,
                            session.settings.businessTimezone,
                          )}
                        </span>
                      </div>
                    </div>
                    <Button
                      size="sm"
                      kind={isCurrent ? 'secondary' : 'primary'}
                      disabled={isResultsStale}
                      onClick={() => {
                        if (isResultsStale) {
                          return;
                        }
                        settleManualAction();
                        onOpenChange(false);
                        onSelectChange(change);
                      }}
                    >
                      {isCurrent ? '继续使用' : '选择并继续'}
                    </Button>
                  </li>
                );
              })}
            </ul>

            {(pageIndex > 0 || nextCursor) && (
              <div className={styles.pagination}>
                <Button
                  size="sm"
                  kind="secondary"
                  disabled={pageIndex === 0 || isResultsStale}
                  onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
                >
                  上一页
                </Button>
                <span className={styles.pageIndicator}>第 {pageIndex + 1} 页</span>
                <Button
                  size="sm"
                  kind="secondary"
                  disabled={!nextCursor || isResultsStale}
                  onClick={() => {
                    if (!nextCursor) {
                      return;
                    }
                    setCursorStack((prev) => {
                      const next = prev.slice(0, pageIndex + 1);
                      next[pageIndex + 1] = nextCursor;
                      return next;
                    });
                    setPageIndex((prev) => prev + 1);
                  }}
                >
                  下一页
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

export interface LinkTargetDomainDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reason: 'all-domains' | 'readonly-domain';
  currentDomainName: string;
  writableDomains: readonly SessionDomain[];
  preferredDomainId: string | null;
  /** 显式传入当前改动单真实主分组 ID；省略时自动读取 activeChange.change?.mainDomainId。 */
  activeChangeMainDomainId?: string | null;
  /** 与当前两端相关的候选可写分组 ID，用于稳定置前展示。 */
  candidateDomainIds?: readonly string[];
  /** 跨组不明确时为 true：不自动预选默认分组，交由用户显式选择。 */
  requireExplicitChoice?: boolean;
  /** 目标对象种类名称，默认为“链接”，便于其他建模页面复用而不复制弹窗。 */
  subjectLabel?: string;
  /** 分组归属说明，省略时使用默认说明。 */
  note?: string;
  onConfirmInPlace?: (domainId: string) => void;
  onConfirmSwitchDomain?: (domainId: string) => void;
}

/** 显式选择新建定义的目标分组，明确提示当前分组只读或全部分组状态，不静默切分组。 */
export function LinkTargetDomainDialog({
  open,
  onOpenChange,
  reason,
  currentDomainName,
  writableDomains,
  preferredDomainId,
  activeChangeMainDomainId,
  candidateDomainIds,
  requireExplicitChoice = false,
  subjectLabel = '链接',
  note,
  onConfirmInPlace,
  onConfirmSwitchDomain,
}: LinkTargetDomainDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const location = useLocation();

  const handoffMatcher = useMemo<HandoffMatcher>(
    () => ({
      changeId: activeChange.id,
      isWritable: activeChange.isWritable,
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      selectedDomainValue: workspace.selectedDomainValue,
      pathname: location.pathname,
      writableDomains,
    }),
    [
      activeChange.id,
      activeChange.isWritable,
      session.member.id,
      session.authzGeneration,
      workspace.selectedDomainValue,
      location.pathname,
      writableDomains,
    ],
  );

  // 刚从 LinkChangePickerDialog 为本次创建选过目标分组并取得工作草稿时，直接沿用该分组并跳过重复弹窗
  const autoHandoffDomainId =
    open && Boolean(onConfirmInPlace)
      ? peekWorkingDraftTargetDomainHandoff(handoffMatcher)
      : null;

  const onOpenChangeRef = useRef(onOpenChange);
  const onConfirmInPlaceRef = useRef(onConfirmInPlace);
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange;
    onConfirmInPlaceRef.current = onConfirmInPlace;
  }, [onOpenChange, onConfirmInPlace]);

  useEffect(() => {
    if (!open || !onConfirmInPlaceRef.current) {
      return;
    }
    const matchedDomainId = consumeWorkingDraftTargetDomainHandoff(handoffMatcher);
    if (!matchedDomainId) {
      return;
    }
    onOpenChangeRef.current(false);
    onConfirmInPlaceRef.current(matchedDomainId);
  }, [open, handoffMatcher]);

  const orderedDomains = useMemo(
    () => orderEditableTargetDomains(writableDomains, preferredDomainId, candidateDomainIds),
    [writableDomains, preferredDomainId, candidateDomainIds],
  );

  const defaultId =
    requireExplicitChoice && !preferredDomainId ? null : (orderedDomains[0]?.id ?? null);
  const [selectedDomainId, setSelectedDomainId] = useState<string | null>(defaultId);

  useEffect(() => {
    if (open) {
      setSelectedDomainId(defaultId);
    }
  }, [open, defaultId]);

  const effectiveMainDomainId =
    activeChangeMainDomainId !== undefined
      ? activeChangeMainDomainId
      : (activeChange.change?.mainDomainId ?? null);

  const options = useMemo<SelectOption<string>[]>(
    () =>
      orderedDomains.map((domain) => ({
        value: domain.id,
        label: domain.name,
        description: resolveTargetDomainOptionDescription({
          domain,
          activeChangeMainDomainId: effectiveMainDomainId,
          preferredDomainId,
        }),
      })),
    [orderedDomains, effectiveMainDomainId, preferredDomainId],
  );

  const selectedDomain = orderedDomains.find((d) => d.id === selectedDomainId) ?? null;

  const description =
    reason === 'readonly-domain'
      ? `当前分组「${currentDomainName}」为只读，请选择有编辑权限的分组。`
      : undefined;

  return (
    <Dialog
      open={open && autoHandoffDomainId === null}
      onOpenChange={onOpenChange}
      title={`选择${subjectLabel}归属分组`}
      description={description}
      size="sm"
      closeLabel="关闭选择分组"
      footer={
        <div className={styles.footer}>
          <Button kind="secondary" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <div className={styles.primaryGroup}>
            {onConfirmInPlace && (
              <Button
                kind={onConfirmSwitchDomain ? 'secondary' : 'primary'}
                size="sm"
                disabled={!selectedDomainId}
                data-testid="link-domain-confirm-inplace"
                onClick={() => {
                  if (!selectedDomainId) {
                    return;
                  }
                  onOpenChange(false);
                  onConfirmInPlace(selectedDomainId);
                }}
              >
                {reason === 'all-domains' ? '保持全部分组并新建' : '在此归属分组新建'}
              </Button>
            )}
            {onConfirmSwitchDomain && (
              <Button
                kind="primary"
                size="sm"
                disabled={!selectedDomainId}
                data-testid="link-domain-confirm-switch"
                onClick={() => {
                  if (!selectedDomainId) {
                    return;
                  }
                  onOpenChange(false);
                  onConfirmSwitchDomain(selectedDomainId);
                }}
              >
                {selectedDomain ? `切换到「${selectedDomain.name}」并新建` : '切换并新建'}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className={styles.body}>
        <Select
          label="归属分组"
          required
          options={options}
          value={selectedDomainId}
          placeholder="选择可编辑的具体分组"
          onValueChange={(next) => setSelectedDomainId(next)}
        />
        {note && <p className={styles.note}>{note}</p>}
      </div>
    </Dialog>
  );
}
