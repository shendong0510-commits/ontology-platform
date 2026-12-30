// 函数与查询主页面：提供函数与登记查询统一检索与分页列表、?select= 直达详情、版本切换、选单选域工作流及登记/重新登记向导。
import { useQuery } from '@tanstack/react-query';
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from '../../app/session/SessionContext';
import {
  useActiveChange,
  useWorkspace,
  useWritableChange,
} from '../../app/WorkspaceContext';
import {
  canAccessChanges,
  type ChangeSet,
  getEditableChangeDomains,
  resolveDomainName,
} from '../../shared/api/changes';
import {
  canEditDefinitionsInDomain,
  getWritableDefinitionDomains,
  hasAnyModelingAccess,
} from '../../shared/api/definitions';
import {
  type HealthReturnedNavigationState,
  readHealthFixNavigationState,
} from '../../shared/api/healthChecks';
import {
  ApiProblemError,
  isAbortOrStaleError,
  parseProblem,
  type SessionDomain,
} from '../../shared/api/requests';
import {
  buildRulesListQueryKey,
  type DefinitionHit,
  getRuleDefinition,
  INITIAL_RULE_LIST_CURSOR,
  listRulesAndQueriesPage,
  type RuleDetailRecord,
  type RuleListCursorState,
  type RuleListPageResult,
  type RuleOrQueryDraftReceipt,
  serializeRuleListCursor,
} from '../../shared/api/rules';
import { domainColor } from '../../shared/domainColor';
import { GroupMark } from '../../shared/visuals';
import { LinkChangePickerDialog, LinkTargetDomainDialog } from '../../shared/links';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GRule,
  GSearch,
  IconPlus,
  Input,
  StatusDot,
} from '../../shared/ui';
import { RegisterRuleDialog } from './components/RegisterRuleDialog';
import { type RuleDetailViewMode, RuleDetailView } from './components/RuleDetailView';
import { queryCategoryLabel } from './model/queryModel';
import {
  buildRuleScopeKey,
  formatFunctionLabelsSummary,
  getScopedRuleListState,
  pruneOtherRuleAuthScopes,
  RULE_CATEGORY_LABELS,
  type RuleScopeDescriptor,
  setScopedRuleListState,
} from './model/ruleModel';
import styles from './RulesPage.module.css';

export interface RulesCreateChangeRenderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (changeId: string) => void;
}

export interface RulesPageProps {
  /** 由应用路由层注入新建改动单弹窗，不跨功能目录引用内部组件。 */
  renderCreateChangeDialog?: (props: RulesCreateChangeRenderProps) => ReactNode;
}

type RulesListMode = 'published' | 'change' | 'disabled';

interface PendingRuleIntent {
  readonly kind: 'register' | 'reregister';
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly originDomainScope: string | null;
  readonly targetDomainId: string | null;
  readonly waitingForChange: boolean;
  /** 选单或建单确认后绑定的目标改动单编号；未确认前为 null，避免误作用于其他改动单。 */
  readonly expectedChangeId: string | null;
  readonly stableId?: string;
}

interface WizardSessionState {
  readonly mode: 'create' | 'reregister';
  readonly domainId: string;
  readonly existingRecord: RuleDetailRecord | null;
  readonly scopeKey: string;
}

const RULES_PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 200;

/** 渲染函数与查询工作区：分页检索列表、详情与历史版本查看、以及登记与重新登记向导。 */
export function RulesPage({ renderCreateChangeDialog }: RulesPageProps = {}): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const {
    activeDomain,
    buildPathWithDomain,
    isAllDomainsSelected,
    queryScope,
    selectDomain,
    selectedDomainValue,
    setHeaderSlots,
    setInspector,
  } = workspace;

  const activeDomainId = activeDomain?.id ?? null;
  const activeDomainName = activeDomain?.name ?? null;

  const hasWritableChange = Boolean(writableChange);
  const writableChangeId = writableChange?.id ?? null;
  const activeChangeStatus = activeChange.status;
  const activeChangeId = activeChange.id;
  const activeChangeRequestedId = activeChange.requestedChangeId;
  const activeChangeScopeKey = activeChange.scopeKey;
  const activeChangeMainDomainId = activeChange.change?.mainDomainId ?? null;
  const activeChangeTitle = activeChange.change?.title ?? null;
  const activeChangeAuthorName = activeChange.change?.authorName ?? null;
  const draftReadBlock = activeChange.draftReadBlock;
  const activeChangeReadonlyReason = activeChange.readonlyReason;
  const activeChangeErrorDetail = activeChange.error?.detail ?? null;
  const leaveChange = activeChange.leaveChange;
  const selectChangeIfScopeCurrent = activeChange.selectChangeIfScopeCurrent;

  const selectedId = searchParams.get('select')?.trim() || null;

  const scope = useMemo<RuleScopeDescriptor>(
    () => ({
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainScope: selectedDomainValue,
      release: sessionState.currentRelease,
      changeSetId: activeChangeRequestedId,
    }),
    [
      session.member.id,
      session.authzGeneration,
      selectedDomainValue,
      sessionState.currentRelease,
      activeChangeRequestedId,
    ],
  );
  const scopeKey = useMemo(() => buildRuleScopeKey(scope), [scope]);

  useEffect(() => {
    setInspector(null);
  }, [setInspector]);

  useEffect(() => {
    pruneOtherRuleAuthScopes(session.member.id, session.authzGeneration);
  }, [session.member.id, session.authzGeneration]);

  const writableDomains = useMemo<SessionDomain[]>(
    () => getWritableDefinitionDomains(session),
    [session],
  );
  const editableChangeDomains = useMemo<SessionDomain[]>(
    () => getEditableChangeDomains(session),
    [session],
  );
  const canAccessHistory = useMemo(() => canAccessChanges(session), [session]);
  const canOpenChange = canAccessHistory && editableChangeDomains.length > 0;
  const hasModelingChrome = useMemo(
    () => hasAnyModelingAccess(session) || canAccessHistory || writableDomains.length > 0,
    [session, canAccessHistory, writableDomains.length],
  );
  const canEditActiveDomain = Boolean(activeDomain && canEditDefinitionsInDomain(activeDomain));
  const canShowRegisterEntry =
    writableDomains.length > 0 && (canOpenChange || hasWritableChange);

  const recommendedWritableDomain = useMemo<SessionDomain | null>(() => {
    if (activeChangeMainDomainId) {
      const matched = writableDomains.find((d) => d.id === activeChangeMainDomainId);
      if (matched) {
        return matched;
      }
    }
    return writableDomains.find((d) => !d.isPublic) ?? writableDomains[0] ?? null;
  }, [activeChangeMainDomainId, writableDomains]);

  const { listMode, verifiedChangeId, blockedState } = useMemo<{
    listMode: RulesListMode;
    verifiedChangeId: string | null;
    blockedState: {
      kind: 'loading' | 'blocked';
      message: string;
      actionLabel?: string;
      onAction?: () => void;
    } | null;
  }>(() => {
    if (activeChangeStatus === 'none') {
      return { listMode: 'published', verifiedChangeId: null, blockedState: null };
    }
    if (activeChangeStatus === 'loading') {
      return {
        listMode: 'disabled',
        verifiedChangeId: null,
        blockedState: { kind: 'loading', message: '正在核验改动单与访问权限…' },
      };
    }
    if (activeChangeStatus === 'ready' && activeChangeId) {
      return { listMode: 'change', verifiedChangeId: activeChangeId, blockedState: null };
    }
    if (activeChangeStatus === 'readonly') {
      if (draftReadBlock) {
        return {
          listMode: 'disabled',
          verifiedChangeId: null,
          blockedState: draftReadBlock,
        };
      }
      if (activeChangeId) {
        return { listMode: 'change', verifiedChangeId: activeChangeId, blockedState: null };
      }
    }
    return {
      listMode: 'disabled',
      verifiedChangeId: null,
      blockedState: {
        kind: 'blocked',
        message:
          activeChangeErrorDetail ||
          (activeChangeStatus === 'forbidden'
            ? '当前身份无权查看该改动单中的草稿。'
            : activeChangeStatus === 'not_found'
              ? '未找到该改动单，可能已关闭或无权访问。'
              : '读取当前改动单失败，请重试或回到发布版。'),
        actionLabel: '回到发布版',
        onAction: leaveChange,
      },
    };
  }, [
    activeChangeStatus,
    activeChangeId,
    draftReadBlock,
    activeChangeErrorDetail,
    leaveChange,
  ]);

  // 按作用域记忆列表搜索、双流复合游标页与滚动位
  const initialSavedList = getScopedRuleListState(scope);
  const [searchInput, setSearchInput] = useState(() => initialSavedList?.searchInput ?? '');
  const [appliedSearch, setAppliedSearch] = useState(() => initialSavedList?.appliedSearch ?? '');
  const [cursorStack, setCursorStack] = useState<ReadonlyArray<RuleListCursorState>>(
    () => initialSavedList?.cursorStack ?? [INITIAL_RULE_LIST_CURSOR],
  );
  const [pageIndex, setPageIndex] = useState(() => initialSavedList?.pageIndex ?? 0);

  const healthFixState = useMemo(
    () =>
      readHealthFixNavigationState(location.state, {
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        domainScope: selectedDomainValue,
        changeSetId: activeChangeRequestedId,
        release: sessionState.currentRelease,
      }),
    [
      location.state,
      session.member.id,
      session.authzGeneration,
      selectedDomainValue,
      activeChangeRequestedId,
      sessionState.currentRelease,
    ],
  );
  const healthDidEditRef = useRef<{
    didEdit: boolean;
    latestChangeRevision: number | null;
  }>({ didEdit: false, latestChangeRevision: null });
  const currentHealthFixKey = healthFixState?.healthFix.findingKey ?? null;
  useEffect(() => {
    healthDidEditRef.current = { didEdit: false, latestChangeRevision: null };
  }, [currentHealthFixKey]);

  const [detailViewMode, setDetailViewMode] = useState<RuleDetailViewMode>(() =>
    verifiedChangeId ? { kind: 'change' } : { kind: 'published' },
  );
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [changePickerOpen, setChangePickerOpen] = useState(false);
  const [createChangeOpen, setCreateChangeOpen] = useState(false);
  const [domainPickerReason, setDomainPickerReason] = useState<
    'all-domains' | 'readonly-domain' | null
  >(null);
  const [pendingIntent, setPendingIntent] = useState<PendingRuleIntent | null>(null);
  const [wizardSession, setWizardSession] = useState<WizardSessionState | null>(null);
  const [reregisterLoading, setReregisterLoading] = useState(false);
  const [reregisterFetchError, setReregisterFetchError] = useState<string | null>(null);

  const composingRef = useRef(false);
  const searchTimerRef = useRef<number | null>(null);
  const savedNoticeTimerRef = useRef<number | null>(null);
  const pendingIntentRef = useRef<PendingRuleIntent | null>(null);
  const intentCancelSeqRef = useRef(0);
  const observedExpectedChangeRef = useRef<string | null>(null);
  const reregisterLoadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  const setPendingIntentSync = useCallback((next: PendingRuleIntent | null) => {
    intentCancelSeqRef.current += 1;
    pendingIntentRef.current = next;
    observedExpectedChangeRef.current = null;
    setPendingIntent(next);
  }, []);

  const scheduleIntentCancelIfDismissed = useCallback(() => {
    const cancelSeq = intentCancelSeqRef.current + 1;
    intentCancelSeqRef.current = cancelSeq;
    queueMicrotask(() => {
      if (!mountedRef.current || intentCancelSeqRef.current !== cancelSeq) {
        return;
      }
      pendingIntentRef.current = null;
      observedExpectedChangeRef.current = null;
      setPendingIntent(null);
    });
  }, []);

  const bindPendingIntentChange = useCallback((changeId: string) => {
    intentCancelSeqRef.current += 1;
    const current = pendingIntentRef.current;
    if (!current || !current.waitingForChange) {
      return;
    }
    const bound: PendingRuleIntent = { ...current, expectedChangeId: changeId };
    pendingIntentRef.current = bound;
    observedExpectedChangeRef.current = null;
    setPendingIntent(bound);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current);
      }
      if (savedNoticeTimerRef.current !== null) {
        window.clearTimeout(savedNoticeTimerRef.current);
      }
    };
  }, []);

  // 作用域切换时隔离状态并恢复目标作用域列表位置
  const prevScopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    const restored = getScopedRuleListState(scope);
    setSearchInput(restored?.searchInput ?? '');
    setAppliedSearch(restored?.appliedSearch ?? '');
    setCursorStack(restored?.cursorStack ?? [INITIAL_RULE_LIST_CURSOR]);
    setPageIndex(restored?.pageIndex ?? 0);
    setWizardSession(null);
    setReregisterLoading(false);
    setReregisterFetchError(null);
    setSavedNotice(null);
  }, [scope, scopeKey]);

  // 选定规则或当前有效改动单变化时，将详情查看模式重置到当前默认视图（避免旧历史发布粘连）
  const prevSelectionContextRef = useRef(`${selectedId ?? ''}::${verifiedChangeId ?? 'pub'}`);
  useEffect(() => {
    const nextCtx = `${selectedId ?? ''}::${verifiedChangeId ?? 'pub'}`;
    if (prevSelectionContextRef.current === nextCtx) {
      return;
    }
    prevSelectionContextRef.current = nextCtx;
    setDetailViewMode(verifiedChangeId ? { kind: 'change' } : { kind: 'published' });
    setReregisterFetchError(null);
  }, [selectedId, verifiedChangeId]);

  useEffect(() => {
    setScopedRuleListState(scope, {
      searchInput,
      appliedSearch,
      cursorStack,
      pageIndex,
      scrollTop: 0,
    });
  }, [scope, searchInput, appliedSearch, cursorStack, pageIndex]);

  const listChangeParam = listMode === 'change' ? verifiedChangeId : null;
  const currentCursorState = cursorStack[pageIndex] ?? INITIAL_RULE_LIST_CURSOR;
  const currentCursorToken = useMemo(
    () => serializeRuleListCursor(currentCursorState),
    [currentCursorState],
  );

  const listQueryKey = useMemo(
    () =>
      buildRulesListQueryKey(
        queryScope,
        {
          changeId: listChangeParam,
          domainId: activeDomainId,
          q: appliedSearch,
          cursor: currentCursorToken,
          pageSize: RULES_PAGE_SIZE,
        },
        { domainScope: selectedDomainValue },
      ),
    [
      queryScope,
      selectedDomainValue,
      listChangeParam,
      activeDomainId,
      appliedSearch,
      currentCursorToken,
    ],
  );

  const listQuery = useQuery<RuleListPageResult>({
    queryKey: listQueryKey,
    enabled: !selectedId && listMode !== 'disabled',
    staleTime: 0,
    queryFn: ({ signal }) =>
      listRulesAndQueriesPage(
        requestClient,
        {
          change: listChangeParam,
          domainId: activeDomainId,
          q: appliedSearch || undefined,
          pageSize: RULES_PAGE_SIZE,
        },
        currentCursorState,
        signal,
      ),
  });

  const listItems = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.nextCursor ?? null;

  const listErrorProblem = useMemo(() => {
    if (!listQuery.error || isAbortOrStaleError(listQuery.error)) {
      return null;
    }
    return listQuery.error instanceof ApiProblemError
      ? listQuery.error.problem
      : parseProblem(null);
  }, [listQuery.error]);

  const openCreateWizard = useCallback(
    (targetDomainId: string) => {
      setReregisterFetchError(null);
      setWizardSession({
        mode: 'create',
        domainId: targetDomainId,
        existingRecord: null,
        scopeKey,
      });
    },
    [scopeKey],
  );

  const openReregisterWithFreshRecord = useCallback(
    async (
      stableId: string,
      domainId: string,
      targetChangeId: string,
      knownRecord?: RuleDetailRecord,
    ) => {
      setReregisterFetchError(null);
      if (knownRecord && knownRecord.data.changeId === targetChangeId) {
        setWizardSession({
          mode: 'reregister',
          domainId,
          existingRecord: knownRecord,
          scopeKey: scopeKeyRef.current,
        });
        return;
      }

      const seq = reregisterLoadSeqRef.current + 1;
      reregisterLoadSeqRef.current = seq;
      const launchScopeKey = scopeKeyRef.current;
      setReregisterLoading(true);

      try {
        const fresh = await getRuleDefinition(requestClient, stableId, {
          change: targetChangeId,
        });
        if (
          !mountedRef.current ||
          reregisterLoadSeqRef.current !== seq ||
          scopeKeyRef.current !== launchScopeKey
        ) {
          return;
        }
        setDetailViewMode({ kind: 'change' });
        setWizardSession({
          mode: 'reregister',
          domainId,
          existingRecord: fresh,
          scopeKey: launchScopeKey,
        });
      } catch (err) {
        if (
          !mountedRef.current ||
          reregisterLoadSeqRef.current !== seq ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
        setReregisterFetchError(problem.detail || problem.title);
      } finally {
        if (mountedRef.current && reregisterLoadSeqRef.current === seq) {
          setReregisterLoading(false);
        }
      }
    },
    [requestClient],
  );

  // 选单、建单或切域完成后衔接新建登记或重新登记动作（仅作用于本次确认的目标改动单/域，执行一次后清除）
  useEffect(() => {
    if (!pendingIntent) {
      return;
    }
    if (
      pendingIntent.memberId !== session.member.id ||
      pendingIntent.authzGeneration !== session.authzGeneration
    ) {
      setPendingIntentSync(null);
      return;
    }
    if (pendingIntent.kind === 'reregister' && selectedId !== pendingIntent.stableId) {
      setPendingIntentSync(null);
      return;
    }
    if (pendingIntent.kind === 'register' && selectedId !== null) {
      setPendingIntentSync(null);
      return;
    }

    if (pendingIntent.waitingForChange) {
      if (pendingIntent.originDomainScope !== selectedDomainValue) {
        setPendingIntentSync(null);
        return;
      }
      const expectedId = pendingIntent.expectedChangeId;
      if (!expectedId) {
        return;
      }
      if (activeChangeRequestedId === expectedId) {
        observedExpectedChangeRef.current = expectedId;
      } else if (
        activeChangeRequestedId !== null ||
        observedExpectedChangeRef.current === expectedId
      ) {
        // 用户已切往其他改动单或退出到发布版，放弃本次待衔接意图
        setPendingIntentSync(null);
        return;
      }
      if (activeChangeStatus === 'loading') {
        return;
      }
      if (
        activeChangeStatus === 'readonly' ||
        activeChangeStatus === 'forbidden' ||
        activeChangeStatus === 'not_found' ||
        activeChangeStatus === 'error'
      ) {
        setPendingIntentSync(null);
        return;
      }
      if (!hasWritableChange || writableChangeId !== expectedId) {
        return;
      }

      if (pendingIntent.kind === 'reregister') {
        if (!pendingIntent.stableId || !pendingIntent.targetDomainId) {
          setPendingIntentSync(null);
          return;
        }
        const { stableId, targetDomainId } = pendingIntent;
        setPendingIntentSync(null);
        void openReregisterWithFreshRecord(stableId, targetDomainId, writableChangeId);
        return;
      }

      const targetId = pendingIntent.targetDomainId;
      setPendingIntentSync(null);
      if (targetId && activeDomainId === targetId && canEditActiveDomain) {
        openCreateWizard(targetId);
        return;
      }
      if (activeDomainId && canEditActiveDomain) {
        openCreateWizard(activeDomainId);
        return;
      }
      if (isAllDomainsSelected) {
        setDomainPickerReason('all-domains');
      } else if (writableDomains.length > 0) {
        setDomainPickerReason('readonly-domain');
      }
      return;
    }

    if (
      pendingIntent.targetDomainId &&
      hasWritableChange &&
      activeDomainId === pendingIntent.targetDomainId &&
      canEditActiveDomain
    ) {
      const targetId = pendingIntent.targetDomainId;
      setPendingIntentSync(null);
      openCreateWizard(targetId);
    }
  }, [
    pendingIntent,
    session.member.id,
    session.authzGeneration,
    selectedId,
    selectedDomainValue,
    activeChangeRequestedId,
    activeChangeStatus,
    hasWritableChange,
    writableChangeId,
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    writableDomains.length,
    openCreateWizard,
    openReregisterWithFreshRecord,
    setPendingIntentSync,
  ]);

  const handleRequestRegister = useCallback(() => {
    if (!canShowRegisterEntry) {
      return;
    }
    if (!hasWritableChange) {
      setPendingIntentSync({
        kind: 'register',
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        originDomainScope: selectedDomainValue,
        targetDomainId: activeDomainId && canEditActiveDomain ? activeDomainId : null,
        waitingForChange: true,
        expectedChangeId: null,
      });
      setChangePickerOpen(true);
      return;
    }
    if (activeDomainId && canEditActiveDomain) {
      openCreateWizard(activeDomainId);
      return;
    }
    setDomainPickerReason(isAllDomainsSelected ? 'all-domains' : 'readonly-domain');
  }, [
    canShowRegisterEntry,
    hasWritableChange,
    session.member.id,
    session.authzGeneration,
    selectedDomainValue,
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    openCreateWizard,
    setPendingIntentSync,
  ]);

  const handleRequestRegisterRef = useRef(handleRequestRegister);
  handleRequestRegisterRef.current = handleRequestRegister;

  const isWholePageEmpty =
    !selectedId &&
    !blockedState &&
    !listErrorProblem &&
    !listQuery.isPending &&
    !appliedSearch &&
    pageIndex === 0 &&
    listItems.length === 0;

  const showHeaderRegisterButton = !selectedId && canShowRegisterEntry && !isWholePageEmpty;
  const showVersionCol = hasModelingChrome || listItems.some((item) => Boolean(item.version));

  const total = !appliedSearch && pageIndex === 0 && !nextCursor ? listItems.length : 0;
  useEffect(() => {
    if (selectedId && !blockedState) return;
    setHeaderSlots({
      title: '函数与查询',
      titleSlot: total > 0 ? (
        <span className={styles.headerTitle}>
          函数与查询<span className={styles.count}>{total}</span>
        </span>
      ) : undefined,
      primaryActionSlot: showHeaderRegisterButton ? (
        <Button
          kind="primary"
          size="sm"
          icon={IconPlus}
          data-testid="rules-register-btn"
          onClick={() => handleRequestRegisterRef.current()}
        >
          登记函数或查询
        </Button>
      ) : undefined,
    });
    return () => {
      setHeaderSlots({});
    };
  }, [setHeaderSlots, showHeaderRegisterButton, selectedId, blockedState, total]);

  function scheduleSearch(raw: string): void {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
    }
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      setAppliedSearch(raw.trim());
      setCursorStack([INITIAL_RULE_LIST_CURSOR]);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
  }

  function commitSearchImmediately(raw: string): void {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setAppliedSearch(raw.trim());
    setCursorStack([INITIAL_RULE_LIST_CURSOR]);
    setPageIndex(0);
  }

  const handleOpenRule = useCallback(
    (item: DefinitionHit) => {
      setSavedNotice(null);
      setReregisterFetchError(null);
      setDetailViewMode(listMode === 'change' ? { kind: 'change' } : { kind: 'published' });
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set('select', item.id);
        return next;
      });
    },
    [listMode, setSearchParams],
  );

  const handleBackToList = useCallback(() => {
    setSavedNotice(null);
    setReregisterFetchError(null);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('select');
      return next;
    });
  }, [setSearchParams]);

  const handleWizardCommitted = useCallback(
    (receipt: RuleOrQueryDraftReceipt, committedMode: 'create' | 'reregister') => {
      setWizardSession(null);
      setDetailViewMode({ kind: 'change' });
      // 重置双流游标缓冲，确保返回列表时重新读取最新页而不复放旧缓冲项
      setCursorStack([INITIAL_RULE_LIST_CURSOR]);
      setPageIndex(0);
      if (healthFixState) {
        healthDidEditRef.current = {
          didEdit: true,
          latestChangeRevision: receipt.changeRevision,
        };
      }
      setSavedNotice(committedMode === 'reregister' ? '已保存' : '已加入草稿');
      if (savedNoticeTimerRef.current !== null) {
        window.clearTimeout(savedNoticeTimerRef.current);
      }
      savedNoticeTimerRef.current = window.setTimeout(() => {
        setSavedNotice(null);
        savedNoticeTimerRef.current = null;
      }, 5000);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('select', receipt.id);
          return next;
        },
        { replace: true },
      );
    },
    [healthFixState, setSearchParams],
  );

  const handleReturnToHealth = useCallback(() => {
    if (!healthFixState) {
      return;
    }
    const navState: HealthReturnedNavigationState = {
      healthReturned: {
        fromDefinitionId: selectedId ?? healthFixState.healthFix.definitionId,
        didEdit: healthDidEditRef.current.didEdit,
        latestChangeRevision: healthDidEditRef.current.latestChangeRevision,
      },
    };
    void navigate(healthFixState.healthReturn.path, { state: navState });
  }, [healthFixState, navigate, selectedId]);

  const handleOpenHealthPage = useCallback(() => {
    void navigate(buildPathWithDomain('/health'));
  }, [buildPathWithDomain, navigate]);

  const handleSelectChangeFromDialog = useCallback(
    (change: ChangeSet) => {
      bindPendingIntentChange(change.id);
      selectChangeIfScopeCurrent(change.id, activeChangeScopeKey);
    },
    [bindPendingIntentChange, selectChangeIfScopeCurrent, activeChangeScopeKey],
  );

  const contextStrip = useMemo(() => {
    if (!hasModelingChrome || activeChangeStatus === 'loading') {
      return null;
    }
    if (activeChangeRequestedId && !hasWritableChange) {
      let message = '当前改动单为只读视图。';
      if (activeChangeStatus === 'readonly') {
        if (activeChangeReadonlyReason === 'abandoned') {
          message = `改动单「${activeChangeTitle ?? ''}」已放弃。`;
        } else if (activeChangeReadonlyReason === 'not_author') {
          message = `改动单「${activeChangeTitle ?? ''}」由 ${activeChangeAuthorName ?? '其他成员'} 创建，当前仅可查看。`;
        } else {
          message = `改动单「${activeChangeTitle ?? ''}」当前不可编辑，仅可查看。`;
        }
      } else if (activeChangeStatus === 'forbidden') {
        message = '当前身份无权查看所选改动单。';
      } else if (activeChangeStatus === 'not_found') {
        message = '未找到所选改动单。';
      } else if (activeChangeStatus === 'error') {
        message = activeChangeErrorDetail || '读取当前改动单失败。';
      }
      return (
        <div className={styles.noticeStrip} role="status" data-testid="rules-context-strip">
          <span className={styles.noticeText}>{message}</span>
          <div className={styles.noticeActions}>
            {canOpenChange && (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  setPendingIntentSync(null);
                  setChangePickerOpen(true);
                }}
              >
                切换改动单
              </Button>
            )}
            <Button size="sm" kind="ghost" onClick={leaveChange}>
              回到发布版
            </Button>
          </div>
        </div>
      );
    }
    if (activeDomainId && !canEditActiveDomain && recommendedWritableDomain && !selectedId) {
      return (
        <div className={styles.noticeStrip} role="status" data-testid="rules-context-strip">
          <span className={styles.noticeText}>
            当前分组「{activeDomainName}」为只读。
          </span>
          <div className={styles.noticeActions}>
            <Button
              size="sm"
              kind="secondary"
              onClick={() => selectDomain(recommendedWritableDomain.id)}
            >
              切换到「{recommendedWritableDomain.name}」
            </Button>
          </div>
        </div>
      );
    }
    return null;
  }, [
    hasModelingChrome,
    activeChangeStatus,
    activeDomainId,
    activeDomainName,
    canEditActiveDomain,
    recommendedWritableDomain,
    selectedId,
    selectDomain,
    hasWritableChange,
    activeChangeRequestedId,
    activeChangeReadonlyReason,
    activeChangeTitle,
    activeChangeAuthorName,
    activeChangeErrorDetail,
    canOpenChange,
    leaveChange,
  ]);

  return (
    <div className={styles.page} data-testid="rules-page">
      {contextStrip}

      {reregisterFetchError && (
        <ErrorNotice
          message={reregisterFetchError}
          action={
            <Button size="sm" kind="ghost" onClick={() => setReregisterFetchError(null)}>
              关闭
            </Button>
          }
        />
      )}

      {blockedState ? (
        <div className={styles.emptyWrap}>
          {blockedState.kind === 'loading' ? (
            <div className={styles.loadingBox} role="status">
              {blockedState.message}
            </div>
          ) : (
            <EmptyState
              icon={GRule}
              message={blockedState.message}
              action={
                blockedState.actionLabel && blockedState.onAction ? (
                  <Button size="sm" kind="primary" onClick={blockedState.onAction}>
                    {blockedState.actionLabel}
                  </Button>
                ) : undefined
              }
            />
          )}
        </div>
      ) : selectedId ? (
        <RuleDetailView
          stableId={selectedId}
          verifiedChangeId={verifiedChangeId}
          activeChangeTitle={activeChangeTitle}
          hasWritableChange={hasWritableChange}
          canOpenChange={canOpenChange}
          canAccessHistory={canAccessHistory}
          viewMode={detailViewMode}
          onViewModeChange={(nextMode) => {
            setSavedNotice(null);
            setDetailViewMode(nextMode);
          }}
          savedNotice={savedNotice}
          reregisterLoading={reregisterLoading}
          healthFixState={
            healthFixState && healthFixState.healthFix.definitionId === selectedId
              ? healthFixState
              : null
          }
          onReturnToHealth={
            healthFixState && healthFixState.healthFix.definitionId === selectedId
              ? handleReturnToHealth
              : undefined
          }
          onOpenHealthPage={handleOpenHealthPage}
          onBackToList={handleBackToList}
          onRequestReregister={(record) => {
            if (
              !writableChangeId ||
              (record.data.document.kind !== 'function' && record.data.document.kind !== 'query')
            ) {
              return;
            }
            void openReregisterWithFreshRecord(
              record.data.document.stableId,
              record.data.document.domainId,
              writableChangeId,
              detailViewMode.kind === 'change' ? record : undefined,
            );
          }}
          onRequestChangeToReregister={(stableId, domainId) => {
            setPendingIntentSync({
              kind: 'reregister',
              memberId: session.member.id,
              authzGeneration: session.authzGeneration,
              originDomainScope: selectedDomainValue,
              targetDomainId: domainId,
              waitingForChange: true,
              expectedChangeId: null,
              stableId,
            });
            setChangePickerOpen(true);
          }}
          onRequestChangeToTrial={() => {
            setPendingIntentSync(null);
            setChangePickerOpen(true);
          }}
        />
      ) : isWholePageEmpty ? (
        <div className={styles.emptyWrap} data-testid="rules-empty-state">
          <EmptyState
            icon={GRule}
            message="当前范围还没有函数或查询。"
            action={
              canShowRegisterEntry ? (
                <Button
                  kind="primary"
                  size="sm"
                  icon={IconPlus}
                  data-testid="rules-empty-register-btn"
                  onClick={handleRequestRegister}
                >
                  登记函数或查询
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <>
          <div className={styles.toolbar}>
            <div className={styles.searchGroup}>
              <div className={styles.searchInputWrap}>
                <Input
                  size="sm"
                  leadingIcon={GSearch}
                  aria-label="搜索函数与查询"
                  placeholder={
                    hasAnyModelingAccess(session)
                      ? '按名称、别名或 API 名搜索'
                      : '按名称或别名搜索'
                  }
                  value={searchInput}
                  onChange={(event) => {
                    const value = event.target.value;
                    setSearchInput(value);
                    if (!composingRef.current) {
                      scheduleSearch(value);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !composingRef.current) {
                      event.preventDefault();
                      commitSearchImmediately(event.currentTarget.value);
                    }
                  }}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={(event) => {
                    composingRef.current = false;
                    const value = event.currentTarget.value;
                    setSearchInput(value);
                    scheduleSearch(value);
                  }}
                />
              </div>
              {searchInput && (
                <Button
                  size="sm"
                  kind="ghost"
                  onClick={() => {
                    setSearchInput('');
                    commitSearchImmediately('');
                  }}
                >
                  清除
                </Button>
              )}
            </div>
          </div>

          {listErrorProblem ? (
            <ErrorNotice
              message={listErrorProblem.detail || listErrorProblem.title}
              requestId={listErrorProblem.requestId ?? undefined}
              action={
                <Button size="sm" kind="secondary" onClick={() => void listQuery.refetch()}>
                  重试
                </Button>
              }
            />
          ) : listQuery.isPending ? (
            <div className={styles.loadingBox} role="status">
              正在加载函数与查询…
            </div>
          ) : listItems.length === 0 ? (
            <div className={styles.emptyWrap}>
              <EmptyState
                icon={GRule}
                message="没有匹配的函数或查询。"
                action={
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      setSearchInput('');
                      commitSearchImmediately('');
                    }}
                  >
                    清除筛选
                  </Button>
                }
              />
            </div>
          ) : (
            <>
              <div
                className={cx(styles.tableScroller, listQuery.isFetching && styles.stale)}
                data-testid="rules-list-table"
              >
                <table className={styles.table} aria-label="函数与查询列表">
                  <thead>
                    <tr>
                      <th>名称</th>
                      {isAllDomainsSelected && <th>分组</th>}
                      <th>类别</th>
                      <th>输入</th>
                      <th>输出</th>
                      {showVersionCol && <th className={styles.versionCol}>版本</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {listItems.map((item) => {
                      const isQueryRow = item.kind === 'query';
                      const isAttributionRow =
                        item.kind === 'function' && item.implementationKind === 'attribution';
                      const categoryLabel = isQueryRow
                        ? queryCategoryLabel(item.operation)
                        : isAttributionRow
                          ? '分摊规则'
                          : item.category ? RULE_CATEGORY_LABELS[item.category] : '函数';
                      const isDraft = item.model && typeof item.revision === 'number';
                      const domainLabel = resolveDomainName(session.domains, item.domainId);
                      const domain = session.domains.find((d) => d.id === item.domainId);
                      const inputSummary = isQueryRow
                        ? formatFunctionLabelsSummary(item.inputLabels, item.objectTypeName || '—')
                        : isAttributionRow
                          ? formatFunctionLabelsSummary(item.inputLabels, '—')
                          : formatFunctionLabelsSummary(item.inputLabels, '无输入');
                      const outputSummary = formatFunctionLabelsSummary(
                        item.outputLabels,
                        isQueryRow && item.operation
                          ? item.operation === 'objects' ? '明细记录' : '统计结果'
                          : '—',
                      );
                      return (
                        <tr
                          key={item.id}
                          className={styles.tableRow}
                          data-rule-row-id={item.id}
                          data-rule-row-kind={item.kind}
                          onClick={(event) => {
                            if ((event.target as HTMLElement).closest('button, a')) {
                              return;
                            }
                            handleOpenRule(item);
                          }}
                        >
                          <td>
                            <button
                              type="button"
                              className={styles.nameCellButton}
                              onClick={() => handleOpenRule(item)}
                            >
                              <span className={styles.ruleMark} style={{ backgroundColor: domainColor(domain) }}>
                                <GRule size={15} />
                              </span>
                              <span className={styles.nameCellInner}>
                                <span className={styles.nameLine}>
                                  <span>{item.name || '未命名定义'}</span>
                                  {isDraft && <StatusDot tone="info" label="草稿" />}
                                </span>
                                {item.model && appliedSearch && item.apiName?.toLowerCase().includes(appliedSearch.toLowerCase()) && (
                                  <code className={styles.subMono}>{item.apiName}</code>
                                )}
                              </span>
                            </button>
                          </td>
                          {isAllDomainsSelected && (
                            <td className={styles.cellMuted}>
                              <span className={styles.groupName}>
                                <GroupMark domain={domain ?? null} size={16} />{domainLabel}
                              </span>
                            </td>
                          )}
                          <td>
                            <span
                              className={cx(
                                styles.categoryBadge,
                                isQueryRow
                                  ? styles.categoryQuery
                                  : item.category === 'metric'
                                    ? styles.categoryMetric
                                    : styles.categoryRule,
                              )}
                            >
                              {categoryLabel}
                            </span>
                          </td>
                          <td className={styles.cellMuted}>{inputSummary}</td>
                          <td className={styles.cellMuted}>{outputSummary}</td>
                          {showVersionCol && (
                            <td className={styles.versionCol}>
                              <span className={styles.versionMono}>{item.version || '—'}</span>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {(pageIndex > 0 || nextCursor) && (
                <div className={styles.pagination}>
                  <Button
                    size="sm"
                    kind="secondary"
                    disabled={pageIndex === 0 || listQuery.isFetching}
                    onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
                  >
                    上一页
                  </Button>
                  <span className={styles.pageInfo}>第 {pageIndex + 1} 页</span>
                  <Button
                    size="sm"
                    kind="secondary"
                    disabled={!nextCursor || listQuery.isFetching}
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
        </>
      )}

      {wizardSession && (
        <RegisterRuleDialog
          open={Boolean(wizardSession)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setWizardSession(null);
            }
          }}
          mode={wizardSession.mode}
          domainId={wizardSession.domainId}
          existingRecord={wizardSession.existingRecord}
          onCommitted={handleWizardCommitted}
        />
      )}

      <LinkChangePickerDialog
        open={changePickerOpen}
        onOpenChange={(open) => {
          setChangePickerOpen(open);
          if (!open) {
            scheduleIntentCancelIfDismissed();
          }
        }}
        title="选择改动单继续"
        canCreateChange={Boolean(canOpenChange && renderCreateChangeDialog)}
        onSelectChange={handleSelectChangeFromDialog}
        onRequestCreateChange={() => {
          intentCancelSeqRef.current += 1;
          setCreateChangeOpen(true);
        }}
      />

      {renderCreateChangeDialog?.({
        open: createChangeOpen,
        onOpenChange: (open) => {
          setCreateChangeOpen(open);
          if (!open) {
            scheduleIntentCancelIfDismissed();
          }
        },
        onCreated: (changeId) => {
          bindPendingIntentChange(changeId);
          selectChangeIfScopeCurrent(changeId, activeChangeScopeKey);
        },
      })}

      <LinkTargetDomainDialog
        open={domainPickerReason !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDomainPickerReason(null);
          }
        }}
        reason={domainPickerReason ?? 'all-domains'}
        currentDomainName={activeDomainName ?? '全部分组'}
        writableDomains={writableDomains}
        preferredDomainId={recommendedWritableDomain?.id ?? null}
        subjectLabel="函数与查询"
        onConfirmInPlace={(domainId) => {
          openCreateWizard(domainId);
        }}
        onConfirmSwitchDomain={(domainId) => {
          setPendingIntentSync({
            kind: 'register',
            memberId: session.member.id,
            authzGeneration: session.authzGeneration,
            originDomainScope: selectedDomainValue,
            targetDomainId: domainId,
            waitingForChange: false,
            expectedChangeId: null,
          });
          selectDomain(domainId);
        }}
      />
    </div>
  );
}
