// 行动类型主页面：提供按名称/API 搜索与分页列表、?select= 直达详情、改动单与目标域衔接以及新建行动向导。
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
import { useSearchParams } from 'react-router';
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
  type ActionDraftReceipt,
  buildActionTypesListQueryKey,
  type DefinitionHit,
  type DefinitionHits,
  listActionTypes,
} from '../../shared/api/actionTypes';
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
  ApiProblemError,
  isAbortOrStaleError,
  parseProblem,
  type SessionDomain,
} from '../../shared/api/requests';
import { LinkChangePickerDialog, LinkTargetDomainDialog } from '../../shared/links';
import { domainColor } from '../../shared/domainColor';
import { GroupMark } from '../../shared/visuals';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GAction,
  GObject,
  GSearch,
  IconPlus,
  Input,
  StatusDot,
} from '../../shared/ui';
import { ActionTypeDetailView } from './components/ActionTypeDetailView';
import { ActionTypeWizardDialog } from './components/ActionTypeWizardDialog';
import {
  type ActionScopeDescriptor,
  buildActionScopeKey,
  DEFINITION_STATUS_META,
  getScopedActionListState,
  pickRecommendedActionDomain,
  pruneOtherActionAuthScopes,
  resolveCreateActionTargetDomain,
  setScopedActionListState,
} from './model/actionModel';
import styles from './ActionTypesPage.module.css';

export interface ActionTypesCreateChangeRenderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (changeId: string) => void;
}

export interface ActionTypesPageProps {
  /** 由路由层注入新建改动单弹窗，不跨功能目录引用内部组件。 */
  renderCreateChangeDialog?: (props: ActionTypesCreateChangeRenderProps) => ReactNode;
}

type ActionListMode = 'published' | 'change' | 'disabled';

interface PendingActionIntent {
  readonly kind: 'create' | 'edit';
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly originDomainScope: string | null;
  readonly targetDomainId: string | null;
  readonly waitingForChange: boolean;
  /** 仅绑定本次确认的目标改动单，避免误触发其他单据。 */
  readonly expectedChangeId: string | null;
  readonly stableId?: string;
}

const ACTIONS_PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 200;

/** 渲染行动类型工作区：分页列表、详情编辑与试运行、以及新建行动类型向导。 */
export function ActionTypesPage({
  renderCreateChangeDialog,
}: ActionTypesPageProps = {}): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();
  const [searchParams, setSearchParams] = useSearchParams();

  const {
    activeDomain,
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
  const contextObjectTypeId = searchParams.get('objectType')?.trim() || null;

  const scope = useMemo<ActionScopeDescriptor>(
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
  const scopeKey = useMemo(() => buildActionScopeKey(scope), [scope]);

  useEffect(() => {
    setInspector(null);
  }, [setInspector]);

  useEffect(() => {
    pruneOtherActionAuthScopes(session.member.id, session.authzGeneration);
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
  const canShowCreateEntry =
    writableDomains.length > 0 && (canOpenChange || hasWritableChange);

  const recommendedWritableDomain = useMemo<SessionDomain | null>(
    () => pickRecommendedActionDomain(writableDomains, activeChangeMainDomainId),
    [writableDomains, activeChangeMainDomainId],
  );

  const { listMode, verifiedChangeId, blockedState } = useMemo<{
    listMode: ActionListMode;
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

  const initialSavedList = getScopedActionListState(scope);
  const [searchInput, setSearchInput] = useState(() => initialSavedList?.searchInput ?? '');
  const [appliedSearch, setAppliedSearch] = useState(() => initialSavedList?.appliedSearch ?? '');
  const [cursorStack, setCursorStack] = useState<ReadonlyArray<string | undefined>>(
    () => initialSavedList?.cursorStack ?? [undefined],
  );
  const [pageIndex, setPageIndex] = useState(() => initialSavedList?.pageIndex ?? 0);

  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [changePickerOpen, setChangePickerOpen] = useState(false);
  const [createChangeOpen, setCreateChangeOpen] = useState(false);
  const [domainPickerReason, setDomainPickerReason] = useState<
    'all-domains' | 'readonly-domain' | null
  >(null);
  const [pendingIntent, setPendingIntent] = useState<PendingActionIntent | null>(null);
  const [wizardDomainId, setWizardDomainId] = useState<string | null>(null);
  const [autoEditStableId, setAutoEditStableId] = useState<string | null>(null);

  const composingRef = useRef(false);
  const searchTimerRef = useRef<number | null>(null);
  const savedNoticeTimerRef = useRef<number | null>(null);
  const pendingIntentRef = useRef<PendingActionIntent | null>(null);
  const intentCancelSeqRef = useRef(0);
  const observedExpectedChangeRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const setPendingIntentSync = useCallback((next: PendingActionIntent | null) => {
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
      if (pendingIntentRef.current?.expectedChangeId) {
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
    const bound: PendingActionIntent = { ...current, expectedChangeId: changeId };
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
    const restored = getScopedActionListState(scope);
    setSearchInput(restored?.searchInput ?? '');
    setAppliedSearch(restored?.appliedSearch ?? '');
    setCursorStack(restored?.cursorStack ?? [undefined]);
    setPageIndex(restored?.pageIndex ?? 0);
    setWizardDomainId(null);
    setSavedNotice(null);
  }, [scope, scopeKey]);

  useEffect(() => {
    setScopedActionListState(scope, {
      searchInput,
      appliedSearch,
      cursorStack,
      pageIndex,
      scrollTop: 0,
    });
  }, [scope, searchInput, appliedSearch, cursorStack, pageIndex]);

  const listChangeParam = listMode === 'change' ? verifiedChangeId : null;
  const currentCursor = cursorStack[pageIndex] ?? null;

  const listQueryKey = useMemo(
    () =>
      buildActionTypesListQueryKey(
        queryScope,
        {
          changeId: listChangeParam,
          domainId: activeDomainId,
          q: appliedSearch,
          cursor: currentCursor,
          pageSize: ACTIONS_PAGE_SIZE,
        },
        { domainScope: selectedDomainValue },
      ),
    [
      queryScope,
      selectedDomainValue,
      listChangeParam,
      activeDomainId,
      appliedSearch,
      currentCursor,
    ],
  );

  const listQuery = useQuery<DefinitionHits>({
    queryKey: listQueryKey,
    enabled: !selectedId && listMode !== 'disabled',
    staleTime: 0,
    queryFn: ({ signal }) =>
      listActionTypes(
        requestClient,
        {
          change: listChangeParam,
          domainId: activeDomainId,
          q: appliedSearch || undefined,
          cursor: currentCursor,
          pageSize: ACTIONS_PAGE_SIZE,
        },
        signal,
      ),
  });

  const listItems = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.next?.trim() || null;

  const listErrorProblem = useMemo(() => {
    if (!listQuery.error || isAbortOrStaleError(listQuery.error)) {
      return null;
    }
    return listQuery.error instanceof ApiProblemError
      ? listQuery.error.problem
      : parseProblem(null);
  }, [listQuery.error]);

  // 选单、建单或切域完成后衔接新建或编辑动作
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
    if (pendingIntent.kind === 'edit' && selectedId !== pendingIntent.stableId) {
      setPendingIntentSync(null);
      return;
    }
    if (pendingIntent.kind === 'create' && selectedId !== null) {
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

      if (pendingIntent.kind === 'edit') {
        const targetStableId = pendingIntent.stableId ?? null;
        setPendingIntentSync(null);
        if (targetStableId) {
          setAutoEditStableId(targetStableId);
        }
        return;
      }

      const targetDomain = pendingIntent.targetDomainId;
      setPendingIntentSync(null);
      if (targetDomain && activeDomainId === targetDomain && canEditActiveDomain) {
        setWizardDomainId(targetDomain);
        return;
      }
      const resolution = resolveCreateActionTargetDomain({
        activeDomainId,
        canEditActiveDomain,
        isAllDomainsSelected,
        writableDomains,
        activeChangeMainDomainId,
      });
      if (resolution.kind === 'direct') {
        setWizardDomainId(resolution.domainId);
      } else if (resolution.kind === 'prompt') {
        setDomainPickerReason(resolution.reason);
      }
      return;
    }

    if (
      pendingIntent.kind === 'create' &&
      pendingIntent.targetDomainId &&
      (hasWritableChange || activeChangeStatus === 'none') &&
      activeDomainId === pendingIntent.targetDomainId &&
      canEditActiveDomain
    ) {
      const targetDomain = pendingIntent.targetDomainId;
      setPendingIntentSync(null);
      setWizardDomainId(targetDomain);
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
    writableDomains,
    activeChangeMainDomainId,
    setPendingIntentSync,
  ]);

  const handleRequestCreate = useCallback(() => {
    if (!canShowCreateEntry) {
      return;
    }
    const resolution = resolveCreateActionTargetDomain({
      activeDomainId,
      canEditActiveDomain,
      isAllDomainsSelected,
      writableDomains,
      activeChangeMainDomainId,
    });
    if (!hasWritableChange && activeChangeStatus !== 'none') {
      setPendingIntentSync({
        kind: 'create',
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        originDomainScope: selectedDomainValue,
        targetDomainId: resolution.kind === 'direct' ? resolution.domainId : null,
        waitingForChange: true,
        expectedChangeId: null,
      });
      setChangePickerOpen(true);
      return;
    }
    if (resolution.kind === 'direct') {
      setWizardDomainId(resolution.domainId);
      return;
    }
    if (resolution.kind === 'prompt') {
      setDomainPickerReason(resolution.reason);
    }
  }, [
    canShowCreateEntry,
    activeChangeStatus,
    hasWritableChange,
    session.member.id,
    session.authzGeneration,
    selectedDomainValue,
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    writableDomains,
    activeChangeMainDomainId,
    setPendingIntentSync,
  ]);

  const handleRequestCreateRef = useRef(handleRequestCreate);
  handleRequestCreateRef.current = handleRequestCreate;

  const isWholePageEmpty =
    !selectedId &&
    !blockedState &&
    !listErrorProblem &&
    !listQuery.isPending &&
    !appliedSearch &&
    pageIndex === 0 &&
    listItems.length === 0;

  const showHeaderCreateButton = !selectedId && canShowCreateEntry && !isWholePageEmpty;
  const total = !appliedSearch && pageIndex === 0 && !nextCursor ? listItems.length : 0;

  useEffect(() => {
    if (selectedId && !blockedState) return;
    setHeaderSlots({
      title: '行动类型',
      titleSlot: total > 0 ? (
        <span className={styles.headerTitle}>行动类型<span className={styles.count}>{total}</span></span>
      ) : undefined,
      primaryActionSlot: showHeaderCreateButton ? (
        <Button
          kind="primary"
          size="sm"
          icon={IconPlus}
          data-testid="actions-create-btn"
          onClick={() => handleRequestCreateRef.current()}
        >
          新建行动类型
        </Button>
      ) : undefined,
    });
    return () => {
      setHeaderSlots({});
    };
  }, [setHeaderSlots, showHeaderCreateButton, total, selectedId, blockedState]);

  function scheduleSearch(raw: string): void {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
    }
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      setAppliedSearch(raw.trim());
      setCursorStack([undefined]);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
  }

  function commitSearchImmediately(raw: string): void {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setAppliedSearch(raw.trim());
    setCursorStack([undefined]);
    setPageIndex(0);
  }

  const showBriefSavedNotice = useCallback((text: string) => {
    setSavedNotice(text);
    if (savedNoticeTimerRef.current !== null) {
      window.clearTimeout(savedNoticeTimerRef.current);
    }
    savedNoticeTimerRef.current = window.setTimeout(() => {
      setSavedNotice(null);
      savedNoticeTimerRef.current = null;
    }, 5000);
  }, []);

  const handleOpenAction = useCallback(
    (item: DefinitionHit) => {
      setSavedNotice(null);
      setAutoEditStableId(null);
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set('select', item.id);
        return next;
      });
    },
    [setSearchParams],
  );

  const handleBackToList = useCallback(() => {
    setSavedNotice(null);
    setAutoEditStableId(null);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('select');
      return next;
    });
  }, [setSearchParams]);

  const handleWizardCommitted = useCallback(
    (receipt: ActionDraftReceipt) => {
      setWizardDomainId(null);
      showBriefSavedNotice('已加入草稿');
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('change', receipt.changeId);
          next.set('select', receipt.id);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams, showBriefSavedNotice],
  );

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
        <div className={styles.noticeStrip} role="status" data-testid="actions-context-strip">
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
        <div className={styles.noticeStrip} role="status" data-testid="actions-context-strip">
          <span className={styles.noticeText}>
            当前分组「{activeDomainName}」为只读，无法在此新建行动类型。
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
    activeChangeRequestedId,
    hasWritableChange,
    activeChangeReadonlyReason,
    activeChangeTitle,
    activeChangeAuthorName,
    activeChangeErrorDetail,
    canOpenChange,
    leaveChange,
    activeDomainId,
    activeDomainName,
    canEditActiveDomain,
    recommendedWritableDomain,
    selectedId,
    selectDomain,
    setPendingIntentSync,
  ]);

  return (
    <div className={styles.page} data-testid="action-types-page">
      {contextStrip}

      {blockedState ? (
        <div className={styles.emptyWrap}>
          {blockedState.kind === 'loading' ? (
            <div className={styles.loadingBox} role="status">
              {blockedState.message}
            </div>
          ) : (
            <EmptyState
              icon={GAction}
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
        <ActionTypeDetailView
          stableId={selectedId}
          verifiedChangeId={verifiedChangeId}
          hasWritableChange={hasWritableChange}
          canOpenChange={canOpenChange}
          savedNotice={savedNotice}
          autoEditOnReady={autoEditStableId === selectedId}
          onConsumeAutoEdit={() => setAutoEditStableId(null)}
          onBackToList={handleBackToList}
          onRequestChangeToEdit={(stableId, domainId) => {
            setPendingIntentSync({
              kind: 'edit',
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
          onDraftSaved={() => showBriefSavedNotice('草稿已保存')}
        />
      ) : isWholePageEmpty ? (
        <div className={styles.emptyWrap} data-testid="actions-empty-state">
          <EmptyState
            icon={GAction}
            message="还没有行动类型"
            action={
              canShowCreateEntry ? (
                <Button
                  kind="primary"
                  size="sm"
                  icon={IconPlus}
                  data-testid="actions-empty-create-btn"
                  onClick={handleRequestCreate}
                >
                  新建行动类型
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
                  aria-label="搜索行动类型"
                  placeholder="搜索行动类型"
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
              正在加载行动类型…
            </div>
          ) : listItems.length === 0 ? (
            <div className={styles.emptyWrap}>
              <EmptyState
                icon={GAction}
                message="没有匹配的行动类型。"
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
                data-testid="actions-list-table"
              >
                <table className={styles.table} aria-label="行动类型列表">
                  <thead>
                    <tr>
                      <th>名称</th>
                      {isAllDomainsSelected && <th>分组</th>}
                      <th>作用于</th>
                      <th className={styles.numCol}>参数</th>
                      <th className={styles.numCol}>提交条件</th>
                      <th className={styles.statusCol}>状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {listItems.map((item) => {
                      const isDraft = item.model && typeof item.revision === 'number';
                      const statusMeta = DEFINITION_STATUS_META[item.status] ?? {
                        label: item.status,
                        tone: 'idle' as const,
                      };
                      const domainLabel = resolveDomainName(session.domains, item.domainId);
                    const domain = session.domains.find((d) => d.id === item.domainId);
                      return (
                        <tr
                          key={item.id}
                          className={styles.tableRow}
                          data-action-row-id={item.id}
                          onClick={(event) => {
                            if ((event.target as HTMLElement).closest('button, a')) {
                              return;
                            }
                            handleOpenAction(item);
                          }}
                        >
                          <td>
                            <button
                              type="button"
                              className={styles.nameCellButton}
                              onClick={() => handleOpenAction(item)}
                            >
                            <span className={styles.actionMark} style={{ backgroundColor: domainColor(domain) }}>
                              <GAction size={15} />
                            </span>
                              <span className={styles.nameCellInner}>
                                <span className={styles.nameLine}>
                                  <span>{item.name || '未命名行动'}</span>
                                  {isDraft && <StatusDot tone="info" label="草稿" />}
                                </span>
                                {item.model && item.apiName && (
                                  <code className={styles.subMono}>{item.apiName}</code>
                                )}
                              </span>
                            </button>
                          </td>
                          {isAllDomainsSelected && (
                          <td>
                            <span className={styles.objectRefCell}>
                              <GroupMark domain={domain ?? null} size={16} />{domainLabel}
                            </span>
                          </td>
                          )}
                          <td>
                            <span className={styles.objectRefCell}>
                              <GObject size={14} className={styles.nameIcon} />
                              <span>{item.objectTypeName || '—'}</span>
                            </span>
                          </td>
                          <td className={styles.numCol}>
                            {typeof item.parameterCount === 'number' ? item.parameterCount : '—'}
                          </td>
                          <td className={styles.numCol}>
                            {typeof item.conditionCount === 'number' ? item.conditionCount : '—'}
                          </td>
                          <td className={styles.statusCol}>
                            <StatusDot tone={statusMeta.tone} label={statusMeta.label} />
                          </td>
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

      {wizardDomainId && (writableChange || activeChangeStatus === 'none') && (
        <ActionTypeWizardDialog
          open={Boolean(wizardDomainId)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setWizardDomainId(null);
            }
          }}
          domainId={wizardDomainId}
          initialObjectTypeId={contextObjectTypeId}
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
        subjectLabel="行动类型"
        onConfirmInPlace={(domainId) => {
          setWizardDomainId(domainId);
        }}
        onConfirmSwitchDomain={(domainId) => {
          setPendingIntentSync({
            kind: 'create',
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
