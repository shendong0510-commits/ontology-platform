// 链接类型主页面：按可见范围与改动单分页检索、展示双向短句与基数、查看连接依据，并按权发起新建或编辑链接向导。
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
  canEditDefinitionsForDomainId,
  canEditDefinitionsInDomain,
  canReadModelingForDomainId,
  getWritableDefinitionDomains,
  hasAnyModelingAccess,
} from '../../shared/api/definitions';
import {
  type HealthFixNavigationState,
  type HealthReturnedNavigationState,
  isHealthReturnInScope,
  readHealthFixNavigationState,
} from '../../shared/api/healthChecks';
import {
  buildLinkDetailQueryKey,
  getLink,
  type LinkDetail,
  type LinkDetailRecord,
  type LinkSummary,
} from '../../shared/api/links';
import {
  ApiProblemError,
  isAbortOrStaleError,
  parseProblem,
  type SessionDomain,
} from '../../shared/api/requests';
import { GroupMark } from '../../shared/visuals';
import {
  buildLinkScopeKey,
  LINK_CARDINALITY_LABELS,
  LINK_SOURCE_KIND_LABELS,
  LinkChangePickerDialog,
  LinkDetailContent,
  type LinkDetailReadonlyNotice,
  type LinkScopeDescriptor,
  LinkTargetDomainDialog,
  type LinkWizardCommittedPayload,
  LinkWizardDialog,
  pruneOtherLinkAuthScopes,
  LinkEndpoint,
  linkEndpoint,
} from '../../shared/links';
import {
  ALL_LABELS_FILTER,
  UNGROUPED_FILTER,
  UNGROUPED_LABEL,
} from '../../shared/reusable';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GLink,
  GSearch,
  IconPlus,
  Input,
  Select,
  type SelectOption,
  StatusDot,
} from '../../shared/ui';
import {
  getScopedLinkListTaskState,
  type LinkListMode,
  pruneOtherLinkListAuthScopes,
  useLinkTypeList,
} from './useLinkTypeList';
import styles from './LinkTypesPage.module.css';

export interface LinkTypesCreateChangeRenderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (changeId: string) => void;
}

export interface LinkTypesPageProps {
  /** 由应用装配层注入已有的新建改动单弹窗，避免跨功能目录直接引用内部组件。 */
  renderCreateChangeDialog?: (props: LinkTypesCreateChangeRenderProps) => ReactNode;
}

interface PendingLinkCreateIntent {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly targetDomainId: string | null;
  readonly waitingForChange: boolean;
}

interface PendingLinkEditIntent {
  readonly initialEditStep: 'naming' | 'keys';
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly linkId: string;
  readonly domainId: string;
}

interface LinkWizardLaunchState {
  readonly initialEditStep?: 'naming' | 'keys';
  readonly mode: 'create' | 'edit';
  readonly domainId: string;
  readonly existingDetail: LinkDetail | null;
  readonly existingEtag: string | null;
  readonly scopeKey: string;
}

/** 渲染链接类型列表、详情与四步向导入口，遵循角色裁剪、域显式切换与作用域隔离。 */
export function LinkTypesPage({
  renderCreateChangeDialog,
}: LinkTypesPageProps = {}): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlSelectParam = searchParams.get('select');

  const currentHealthScope = useMemo(
    () => ({
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainScope: workspace.selectedDomainValue,
      changeSetId: activeChange.requestedChangeId,
      release: sessionState.currentRelease,
    }),
    [
      session.member.id,
      session.authzGeneration,
      workspace.selectedDomainValue,
      activeChange.requestedChangeId,
      sessionState.currentRelease,
    ],
  );

  const [healthContext, setHealthContext] = useState<HealthFixNavigationState | null>(() =>
    readHealthFixNavigationState(location.state, currentHealthScope),
  );
  const [healthEditMutated, setHealthEditMutated] = useState(false);
  const consumedHealthStateRef = useRef<unknown>(location.state);

  useEffect(() => {
    if (location.state === consumedHealthStateRef.current) {
      return;
    }
    consumedHealthStateRef.current = location.state;
    const incoming = readHealthFixNavigationState(location.state, currentHealthScope);
    if (incoming) {
      setHealthContext(incoming);
      setHealthEditMutated(false);
    }
  }, [location.state, currentHealthScope]);

  // 换人、授权更新、换域、换单或发布推进后立即清理旧范围返回条
  useEffect(() => {
    if (healthContext && !isHealthReturnInScope(healthContext.healthReturn, currentHealthScope)) {
      setHealthContext(null);
      setHealthEditMutated(false);
    }
  }, [healthContext, currentHealthScope]);

  // 提取稳定标量与回调，防止页头与副作用因上下文对象新引用陷入重绘循环
  const {
    activeDomain,
    isAllDomainsSelected,
    queryScope,
    selectDomain,
    selectedDomainValue,
    setHeaderSlots,
    setInspector,
  } = workspace;
  const hasWritableChange = Boolean(writableChange);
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

  const activeDomainId = activeDomain?.id ?? null;
  const activeDomainName = activeDomain?.name ?? null;

  const scope = useMemo<LinkScopeDescriptor>(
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
  const scopeKey = useMemo(() => buildLinkScopeKey(scope), [scope]);

  const selectedRowRef = useRef<HTMLButtonElement | null>(null);
  const backButtonRef = useRef<HTMLButtonElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const pickerActionTakenRef = useRef(false);
  const createdChangeInTurnRef = useRef(false);

  const [changePickerOpen, setChangePickerOpen] = useState(false);
  const [createChangeOpen, setCreateChangeOpen] = useState(false);
  const [domainPickerReason, setDomainPickerReason] = useState<
    'all-domains' | 'readonly-domain' | null
  >(null);
  const [pendingCreateIntent, setPendingCreateIntent] =
    useState<PendingLinkCreateIntent | null>(null);
  const [pendingEditIntent, setPendingEditIntent] = useState<PendingLinkEditIntent | null>(null);
  const [wizardState, setWizardState] = useState<LinkWizardLaunchState | null>(null);

  // 首次挂载同步还原当前作用域记忆的选中项，或优先定位来自全局搜索的 ?select= 目标
  const [selectionState, setSelectionState] = useState<{
    id: string | null;
    scopeKey: string;
  }>(() => ({
    id: urlSelectParam || getScopedLinkListTaskState(scope)?.selectedId || null,
    scopeKey,
  }));
  const selectedId = selectionState.scopeKey === scopeKey ? selectionState.id : null;

  // 进入链接类型页时清理可能残留的检查抽屉
  useEffect(() => {
    setInspector(null);
  }, [setInspector]);

  // 身份或授权代次变化时清理其他身份/代次的内存暂存与任务位
  useEffect(() => {
    pruneOtherLinkAuthScopes(session.member.id, session.authzGeneration);
    pruneOtherLinkListAuthScopes(session.member.id, session.authzGeneration);
  }, [session.member.id, session.authzGeneration]);

  const writableDomains = useMemo<SessionDomain[]>(
    () => getWritableDefinitionDomains(session),
    [session],
  );
  const editableChangeDomains = useMemo<SessionDomain[]>(
    () => getEditableChangeDomains(session),
    [session],
  );
  const canOpenChange = canAccessChanges(session) && editableChangeDomains.length > 0;
  const hasModelingChrome = useMemo(
    () =>
      hasAnyModelingAccess(session) || canAccessChanges(session) || writableDomains.length > 0,
    [session, writableDomains.length],
  );

  const canEditActiveDomain = Boolean(activeDomain && canEditDefinitionsInDomain(activeDomain));
  const canShowCreateEntry =
    writableDomains.length > 0 && (canOpenChange || hasWritableChange);

  const recommendedWritableDomain = useMemo<SessionDomain | null>(() => {
    if (activeChangeMainDomainId) {
      const matched = writableDomains.find((domain) => domain.id === activeChangeMainDomainId);
      if (matched) {
        return matched;
      }
    }
    return writableDomains.find((domain) => !domain.isPublic) ?? writableDomains[0] ?? null;
  }, [activeChangeMainDomainId, writableDomains]);

  const { listMode, verifiedChangeId, blockedListState } = useMemo<{
    listMode: LinkListMode;
    verifiedChangeId: string | null;
    blockedListState: {
      kind: 'loading' | 'blocked';
      message: string;
      actionLabel?: string;
      onAction?: () => void;
    } | null;
  }>(() => {
    if (activeChangeStatus === 'none') {
      return { listMode: 'published', verifiedChangeId: null, blockedListState: null };
    }
    if (activeChangeStatus === 'loading') {
      return {
        listMode: 'disabled',
        verifiedChangeId: null,
        blockedListState: { kind: 'loading', message: '正在核验改动单与访问权限…' },
      };
    }
    if (activeChangeStatus === 'ready' && activeChangeId) {
      return {
        listMode: 'change',
        verifiedChangeId: activeChangeId,
        blockedListState: null,
      };
    }
    if (activeChangeStatus === 'readonly') {
      if (draftReadBlock) {
        return {
          listMode: 'disabled',
          verifiedChangeId: null,
          blockedListState: draftReadBlock,
        };
      }
      if (activeChangeId) {
        return {
          listMode: 'change',
          verifiedChangeId: activeChangeId,
          blockedListState: null,
        };
      }
    }
    return {
      listMode: 'disabled',
      verifiedChangeId: null,
      blockedListState: {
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

  // 消费来自全局搜索或可复用定义反查的 ?select= 定位参数，应用后从 URL 清除避免影响后续切换
  useEffect(() => {
    if (!urlSelectParam) {
      return;
    }
    setWizardState(null);
    setSelectionState({ id: urlSelectParam, scopeKey });
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('select');
        return next;
      },
      { replace: true },
    );
  }, [urlSelectParam, scopeKey, setSearchParams]);

  // 作用域切换时隔离旧向导并还原目标作用域选中项；若因点击“编辑链接”刚接上改动单则保留所选链接
  const prevScopeKeyRef = useRef<string>(scopeKey);
  const pendingEditIntentRef = useRef<PendingLinkEditIntent | null>(pendingEditIntent);
  pendingEditIntentRef.current = pendingEditIntent;
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    setWizardState(null);
    const edit = pendingEditIntentRef.current;
    if (
      edit &&
      edit.memberId === session.member.id &&
      edit.authzGeneration === session.authzGeneration
    ) {
      setSelectionState({ id: edit.linkId, scopeKey });
      return;
    }
    const restored = getScopedLinkListTaskState(scope);
    setSelectionState({ id: urlSelectParam || restored?.selectedId || null, scopeKey });
  }, [scope, scopeKey, session.member.id, session.authzGeneration, urlSelectParam]);

  // 失去写权限时关闭打开的向导
  useEffect(() => {
    if (!hasWritableChange && wizardState &&
        !(wizardState.mode === 'create' && activeChangeStatus === 'none')) {
      setWizardState(null);
    }
  }, [activeChangeStatus, hasWritableChange, wizardState]);

  const openCreateWizard = useCallback(
    (targetDomainId: string) => {
      setWizardState({
        mode: 'create',
        domainId: targetDomainId,
        existingDetail: null,
        existingEtag: null,
        scopeKey,
      });
    },
    [scopeKey],
  );

  // 执行选单或切域后的待衔接新建链接动作
  useEffect(() => {
    if (!pendingCreateIntent) {
      return;
    }
    if (
      pendingCreateIntent.memberId !== session.member.id ||
      pendingCreateIntent.authzGeneration !== session.authzGeneration
    ) {
      setPendingCreateIntent(null);
      return;
    }
    if (activeChangeStatus === 'loading') {
      return;
    }
    if (pendingCreateIntent.waitingForChange) {
      if (!hasWritableChange) {
        return;
      }
      const targetId = pendingCreateIntent.targetDomainId;
      if (targetId) {
        if (activeDomainId === targetId) {
          setPendingCreateIntent(null);
          openCreateWizard(targetId);
        }
        return;
      }
      if (activeDomainId && canEditActiveDomain) {
        setPendingCreateIntent(null);
        openCreateWizard(activeDomainId);
        return;
      }
      setPendingCreateIntent(null);
      if (isAllDomainsSelected) {
        setDomainPickerReason('all-domains');
      } else if (writableDomains.length > 0) {
        setDomainPickerReason('readonly-domain');
      }
      return;
    }

    if (
      pendingCreateIntent.targetDomainId &&
      (hasWritableChange || activeChangeStatus === 'none') &&
      activeDomainId === pendingCreateIntent.targetDomainId &&
      canEditActiveDomain
    ) {
      const targetId = pendingCreateIntent.targetDomainId;
      setPendingCreateIntent(null);
      openCreateWizard(targetId);
    }
  }, [
    pendingCreateIntent,
    session.member.id,
    session.authzGeneration,
    activeChangeStatus,
    hasWritableChange,
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    writableDomains.length,
    openCreateWizard,
  ]);

  const handleRequestCreate = useCallback(() => {
    if (!canShowCreateEntry) {
      return;
    }
    if (!hasWritableChange && activeChangeStatus !== 'none') {
      setPendingCreateIntent({
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        targetDomainId: activeDomainId && canEditActiveDomain ? activeDomainId : null,
        waitingForChange: true,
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
    canShowCreateEntry,
    activeChangeStatus,
    hasWritableChange,
    session.member.id,
    session.authzGeneration,
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    openCreateWizard,
  ]);

  const handleRequestCreateRef = useRef(handleRequestCreate);
  handleRequestCreateRef.current = handleRequestCreate;

  const list = useLinkTypeList({
    scope,
    queryScope,
    activeDomainId,
    listMode,
    verifiedChangeId,
    selectedId,
    selectedIdScopeKey: selectionState.scopeKey,
  });

  // 恢复列表滚动位
  useEffect(() => {
    if (listScrollRef.current && list.initialScrollTop > 0) {
      listScrollRef.current.scrollTop = list.initialScrollTop;
    }
  }, [scopeKey, list.initialScrollTop]);

  const isWholePageEmpty =
    !blockedListState &&
    !list.error &&
    !list.isLoading &&
    !list.searchInput &&
    !list.appliedSearch &&
    list.labelFilter === ALL_LABELS_FILTER &&
    list.items.length === 0;

  const labelFilterOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = [
      { value: ALL_LABELS_FILTER, label: '全部标签' },
      { value: UNGROUPED_FILTER, label: UNGROUPED_LABEL },
      ...list.labelSuggestions.map((label) => ({ value: label, label })),
    ];
    if (
      list.labelFilter !== ALL_LABELS_FILTER &&
      list.labelFilter !== UNGROUPED_FILTER &&
      !list.labelSuggestions.includes(list.labelFilter)
    ) {
      opts.push({ value: list.labelFilter, label: list.labelFilter });
    }
    return opts;
  }, [list.labelSuggestions, list.labelFilter]);

  const showHeaderCreateButton = canShowCreateEntry && !isWholePageEmpty && !selectedId;
  const createButtonLabel = '新建链接';

  // 页头槽位仅依赖稳定标量与 setHeaderSlots
  useEffect(() => {
    setHeaderSlots({
      title: '链接类型',
      primaryActionSlot: showHeaderCreateButton ? (
        <Button
          kind="primary"
          size="sm"
          icon={IconPlus}
          data-testid="link-types-create-btn"
          onClick={() => handleRequestCreateRef.current()}
        >
          {createButtonLabel}
        </Button>
      ) : undefined,
    });
    return () => {
      setHeaderSlots({});
    };
  }, [setHeaderSlots, showHeaderCreateButton, createButtonLabel]);

  const detailChangeParam = listMode === 'change' ? verifiedChangeId : null;
  const detailQueryKey = useMemo(
    () =>
      selectedId
        ? buildLinkDetailQueryKey(queryScope, selectedId, detailChangeParam, {
            domainScope: selectedDomainValue,
          })
        : (['links:detail:idle', scopeKey] as const),
    [queryScope, selectedDomainValue, selectedId, detailChangeParam, scopeKey],
  );

  const detailQuery = useQuery<LinkDetailRecord>({
    queryKey: detailQueryKey,
    enabled: Boolean(selectedId && listMode !== 'disabled'),
    staleTime: 0,
    queryFn: ({ signal }) => {
      if (!selectedId) {
        return Promise.reject(new Error('缺少链接类型标识。'));
      }
      return getLink(requestClient, selectedId, {
        change: detailChangeParam,
        signal,
      });
    },
  });

  const listErrorProblem = useMemo(() => {
    if (!list.error) {
      return null;
    }
    return list.error instanceof ApiProblemError ? list.error.problem : parseProblem(null);
  }, [list.error]);

  const detailErrorProblem = useMemo(() => {
    if (!detailQuery.error || isAbortOrStaleError(detailQuery.error)) {
      return null;
    }
    return detailQuery.error instanceof ApiProblemError
      ? detailQuery.error.problem
      : parseProblem(null);
  }, [detailQuery.error]);

  // 接通可写改动单后，待目标链接在新改动单视图下的最新详情载入即自动打开编辑向导
  useEffect(() => {
    if (!pendingEditIntent) {
      return;
    }
    if (
      pendingEditIntent.memberId !== session.member.id ||
      pendingEditIntent.authzGeneration !== session.authzGeneration
    ) {
      setPendingEditIntent(null);
      return;
    }
    if (activeChangeStatus === 'loading' || !hasWritableChange) {
      return;
    }
    const record = detailQuery.data;
    if (
      !record ||
      detailQuery.isFetching ||
      record.data.summary.id !== pendingEditIntent.linkId
    ) {
      return;
    }
    const targetDomainId = pendingEditIntent.domainId;
    setPendingEditIntent(null);
    if (!canEditDefinitionsForDomainId(session, targetDomainId)) {
      return;
    }
    setWizardState({
      mode: 'edit',
      domainId: targetDomainId,
      existingDetail: record.data,
      initialEditStep: pendingEditIntent.initialEditStep,
      existingEtag: record.etag,
      scopeKey,
    });
  }, [
    pendingEditIntent,
    session,
    activeChangeStatus,
    hasWritableChange,
    detailQuery.data,
    detailQuery.isFetching,
    scopeKey,
  ]);

  useEffect(() => {
    if (selectedId) {
      backButtonRef.current?.focus({ preventScroll: true });
    } else if (selectedRowRef.current) {
      selectedRowRef.current.focus({ preventScroll: true });
      selectedRowRef.current = null;
    }
  }, [selectedId]);

  const handleBackToList = useCallback(() => {
    setPendingEditIntent(null);
    setSelectionState({ id: null, scopeKey });
  }, [scopeKey]);

  const handleWizardCommitted = useCallback(
    (payload: LinkWizardCommittedPayload) => {
      setWizardState(null);
      if (!hasWritableChange) {
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev);
          next.set('change', payload.receipt.changeId);
          next.set('select', payload.receipt.id);
          return next;
        }, { replace: true });
      } else {
        setSelectionState({ id: payload.receipt.id, scopeKey });
      }
      setHealthEditMutated(true);
    },
    [hasWritableChange, scopeKey, setSearchParams],
  );

  const handleSelectChangeFromDialog = useCallback(
    (change: ChangeSet) => {
      pickerActionTakenRef.current = true;
      selectChangeIfScopeCurrent(change.id, activeChangeScopeKey);
    },
    [selectChangeIfScopeCurrent, activeChangeScopeKey],
  );

  // 仅在只读域、未选改动单或异常改动单时显示简短操作条；正常可写态不重复堆叠
  const actionBanner = useMemo(() => {
    if (!hasModelingChrome || activeChangeStatus === 'loading') {
      return null;
    }

    const isReadonlyDomainWithWritable = Boolean(
      activeDomainId && !canEditActiveDomain && recommendedWritableDomain,
    );

    if (isReadonlyDomainWithWritable && recommendedWritableDomain) {
      const targetName = recommendedWritableDomain.name;
      return (
        <div className={styles.noticeStrip} role="status" data-testid="link-types-context-strip">
          <span className={styles.noticeText}>
            当前分组「{activeDomainName}」为只读，无法在此新建或修改链接。
          </span>
          <div className={styles.noticeActions}>
            <Button
              size="sm"
              kind="secondary"
              data-testid="link-types-switch-writable-domain"
              onClick={() => selectDomain(recommendedWritableDomain.id)}
            >
              切换到「{targetName}」
            </Button>
          </div>
        </div>
      );
    }

    if (hasWritableChange || activeChangeStatus === 'none') {
      return null;
    }

    if (activeChangeRequestedId) {
      let message = '当前改动单不可编辑。';
      if (activeChangeStatus === 'readonly') {
        if (activeChangeReadonlyReason === 'abandoned') {
          message = `改动单「${activeChangeTitle ?? ''}」已放弃，无法继续编辑。`;
        } else if (activeChangeReadonlyReason === 'not_author') {
          message = `改动单「${activeChangeTitle ?? ''}」由 ${activeChangeAuthorName ?? '其他成员'} 创建，非作者不可修改。`;
        } else {
          message = '当前改动单无编辑权限，仅可查看。';
        }
      } else if (activeChangeStatus === 'forbidden') {
        message = '当前身份无权查看所选改动单。';
      } else if (activeChangeStatus === 'not_found') {
        message = '未找到所选改动单，可能已关闭或无权访问。';
      } else if (activeChangeStatus === 'error') {
        message = activeChangeErrorDetail || '读取当前改动单失败。';
      }

      return (
        <div className={styles.noticeStrip} role="status" data-testid="link-types-context-strip">
          <span className={styles.noticeText}>{message}</span>
          <div className={styles.noticeActions}>
            {canOpenChange && (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  setPendingCreateIntent(null);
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

    return null;
  }, [
    hasModelingChrome,
    activeChangeStatus,
    activeDomainId,
    activeDomainName,
    canEditActiveDomain,
    recommendedWritableDomain,
    selectDomain,
    hasWritableChange,
    canOpenChange,
    activeChangeRequestedId,
    activeChangeReadonlyReason,
    activeChangeTitle,
    activeChangeAuthorName,
    activeChangeErrorDetail,
    leaveChange,
  ]);

  const renderDetailPane = (): ReactElement | null => {
    if (blockedListState) {
      return (
        <div className={styles.detailPlaceholder}>
          <EmptyState
            icon={GLink}
            message={blockedListState.message}
            action={
              blockedListState.actionLabel && blockedListState.onAction ? (
                <Button size="sm" kind="primary" onClick={blockedListState.onAction}>
                  {blockedListState.actionLabel}
                </Button>
              ) : undefined
            }
          />
        </div>
      );
    }

    if (!selectedId) {
      return null;
    }

    if (detailQuery.isPending) {
      return (
        <div className={styles.detailLoading} role="status">
          <span>正在加载链接详情…</span>
        </div>
      );
    }

    if (detailErrorProblem) {
      return (
        <div className={styles.detailError}>
          <ErrorNotice
            message={detailErrorProblem.detail || detailErrorProblem.title}
            requestId={detailErrorProblem.requestId ?? undefined}
            action={
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  void detailQuery.refetch();
                }}
              >
                重试
              </Button>
            }
          />
        </div>
      );
    }

    const record = detailQuery.data;
    if (!record) {
      return (
        <div className={styles.detailPlaceholder}>
          未找到该链接类型，可能已被移除或无权查看。
        </div>
      );
    }

    const detail = record.data;
    const linkDomainId = detail.summary.domainId;
    // 跨域发布链接可能仅返回业务说明且无 document.source；无 source 时严格按业务只读展示，不呈现编辑或草稿动作
    const hasDetailSource = Boolean(detail.document.source);
    const isModelingView =
      hasDetailSource && canReadModelingForDomainId(session, linkDomainId);
    const canEditThisDomain = canEditDefinitionsForDomainId(session, linkDomainId);
    const domainName = resolveDomainName(session.domains, linkDomainId);
    const canEditNow = isModelingView && canEditThisDomain && hasWritableChange;
    const canStartEdit = canEditNow || (isModelingView && canEditThisDomain && canOpenChange);

    // 顶部 actionBanner 已就当前只读分组或改动单状态给出提示与入口，这里仅补充顶部未涵盖的只读分组说明
    const topBannerCoversReadonlyDomain = Boolean(
      activeDomainId === linkDomainId && !canEditActiveDomain && recommendedWritableDomain,
    );
    const readonlyNotice: LinkDetailReadonlyNotice | null =
      isModelingView && !canStartEdit && !canEditThisDomain && !topBannerCoversReadonlyDomain
        ? {
            message: `归属分组「${domainName}」为只读，无法直接修改。`,
          }
        : null;

    return (
      <LinkDetailContent
        detail={detail}
        domainName={domainName}
        isModelingView={isModelingView}
        changeId={detailChangeParam}
        canEdit={canStartEdit}
        onEdit={(initialEditStep) => {
          if (!hasWritableChange) {
            setPendingCreateIntent(null);
            setPendingEditIntent({
              initialEditStep,
              memberId: session.member.id,
              authzGeneration: session.authzGeneration,
              linkId: detail.summary.id,
              domainId: linkDomainId,
            });
            setChangePickerOpen(true);
            return;
          }
          setWizardState({
            mode: 'edit',
            domainId: linkDomainId,
            existingDetail: detail,
            initialEditStep,
            existingEtag: record.etag,
            scopeKey,
          });
        }}
        readonlyNotice={readonlyNotice}
      />
    );
  };

  const showOwner = isAllDomainsSelected || list.items.some((item) => item.domainId !== activeDomainId);

  const handleReturnToHealth = useCallback(() => {
    if (!healthContext) {
      return;
    }
    const returnedState: HealthReturnedNavigationState = {
      healthReturned: {
        fromDefinitionId: healthContext.healthFix.definitionId,
        didEdit: healthEditMutated,
        latestChangeRevision: activeChange.revision,
      },
    };
    void navigate(healthContext.healthReturn.path, { state: returnedState });
  }, [healthContext, healthEditMutated, activeChange.revision, navigate]);

  return (
    <div className={styles.page} data-testid="link-types-page">
      {healthContext && (
        <div
          className={styles.noticeStrip}
          role="region"
          aria-label="健康检查返回条"
          data-testid="health-return-banner"
        >
          <span className={styles.noticeText}>
            来自健康检查：{healthContext.healthFix.title}
          </span>
          <div className={styles.noticeActions}>
            <Button
              size="sm"
              kind="secondary"
              data-testid="return-to-health-btn"
              onClick={handleReturnToHealth}
            >
              返回健康检查
            </Button>
          </div>
        </div>
      )}

      {actionBanner}

      {selectedId && (
        <section key={selectedId} className={styles.detail} aria-label="链接类型详情">
          <Button
            ref={backButtonRef}
            size="sm"
            kind="ghost"
            onClick={handleBackToList}
            data-testid="link-detail-back"
          >
            <span aria-hidden="true">←</span> 返回链接类型
          </Button>
          {renderDetailPane()}
        </section>
      )}

      {isWholePageEmpty ? (
        <section hidden={Boolean(selectedId)} className={styles.emptyWorkspace} aria-label="链接类型空状态">
          <EmptyState
            icon={GLink}
            message="还没有可用的链接类型。"
            action={
              canShowCreateEntry ? (
                <Button
                  size="md"
                  kind="primary"
                  icon={IconPlus}
                  data-testid="link-types-empty-create"
                  onClick={handleRequestCreate}
                >
                  {createButtonLabel}
                </Button>
              ) : undefined
            }
          />
        </section>
      ) : (
        <section hidden={Boolean(selectedId)} className={styles.workspace} aria-label="链接类型列表">
          <div className={styles.filterWrap}>
            <div className={styles.searchBar}>
              <div className={styles.searchField}>
                <Input
                  size="sm"
                  leadingIcon={GSearch}
                  aria-label="搜索链接类型"
                  placeholder="筛选链接或对象类型"
                  value={list.searchInput}
                  onChange={(event) => list.setSearchInput(event.target.value)}
                  onCompositionStart={list.onCompositionStart}
                  onCompositionEnd={(event) => list.onCompositionEnd(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      list.commitSearchNow();
                    }
                  }}
                />
              </div>
              {(list.searchInput || list.labelFilter !== ALL_LABELS_FILTER) && (
                <Button size="sm" kind="ghost" onClick={list.clearSearch}>
                  清除
                </Button>
              )}
            </div>
            {(list.labelSuggestions.length > 0 || list.labelFilter !== ALL_LABELS_FILTER) && (
              <Select
                className={styles.labelFilter}
                aria-label="按标签筛选链接类型"
                size="sm"
                options={labelFilterOptions}
                value={list.labelFilter}
                onValueChange={(next) => {
                  if (next) {
                    list.setLabelFilter(next);
                  }
                }}
              />
            )}
          </div>

          <div
            ref={listScrollRef}
            className={cx(styles.scrollArea, list.isResultsStale && styles.stale)}
            onScroll={(event) => list.recordScrollTop(event.currentTarget.scrollTop)}
          >
            {blockedListState ? (
              <div className={styles.loadingBox} role="status">
                {blockedListState.message}
              </div>
            ) : listErrorProblem ? (
              <div className={styles.errorWrap}>
                <ErrorNotice
                  message={listErrorProblem.detail || listErrorProblem.title}
                  requestId={listErrorProblem.requestId ?? undefined}
                  action={
                    <Button size="sm" kind="secondary" onClick={() => void list.refetch()}>
                      重试
                    </Button>
                  }
                />
              </div>
            ) : list.isLoading ? (
              <div className={styles.loadingBox} role="status">
                正在读取链接类型…
              </div>
            ) : list.items.length === 0 ? (
              <div className={styles.loadingBox}>
                {list.appliedSearch || list.labelFilter !== ALL_LABELS_FILTER
                  ? '没有匹配的链接类型。'
                  : '当前范围暂无链接类型。'}
              </div>
            ) : (
              <LinkTable
                items={list.items}
                domains={session.domains}
                showOwner={showOwner}
                selectedId={selectedId}
                canViewSource={(domainId) => canReadModelingForDomainId(session, domainId)}
                onSelect={(id, button) => {
                  selectedRowRef.current = button;
                  setSelectionState({ id, scopeKey });
                }}
              />
            )}
          </div>

          {(list.hasPrevPage || list.hasNextPage) && (
            <div className={styles.pagination}>
              <Button
                size="sm"
                kind="secondary"
                disabled={!list.hasPrevPage || list.isFetching}
                onClick={list.goPrevPage}
              >
                上一页
              </Button>
              <span className={styles.pageInfo}>第 {list.pageIndex + 1} 页</span>
              <Button
                size="sm"
                kind="secondary"
                disabled={!list.hasNextPage || list.isFetching}
                onClick={list.goNextPage}
              >
                下一页
              </Button>
            </div>
          )}
        </section>
      )}

      <LinkChangePickerDialog
        open={changePickerOpen}
        onOpenChange={(nextOpen) => {
          setChangePickerOpen(nextOpen);
          if (!nextOpen) {
            queueMicrotask(() => {
              const actionTaken = pickerActionTakenRef.current;
              pickerActionTakenRef.current = false;
              if (!actionTaken) {
                setPendingCreateIntent((current) =>
                  current?.waitingForChange ? null : current,
                );
                setPendingEditIntent(null);
              }
            });
          }
        }}
        canCreateChange={Boolean(canOpenChange && renderCreateChangeDialog)}
        onSelectChange={handleSelectChangeFromDialog}
        onRequestCreateChange={() => {
          pickerActionTakenRef.current = true;
          createdChangeInTurnRef.current = false;
          setCreateChangeOpen(true);
        }}
      />

      {renderCreateChangeDialog?.({
        open: createChangeOpen,
        onOpenChange: (nextOpen) => {
          setCreateChangeOpen(nextOpen);
          if (!nextOpen) {
            queueMicrotask(() => {
              const created = createdChangeInTurnRef.current;
              createdChangeInTurnRef.current = false;
              if (!created) {
                setPendingCreateIntent((current) =>
                  current?.waitingForChange ? null : current,
                );
                setPendingEditIntent(null);
              }
            });
          }
        },
        onCreated: () => {
          createdChangeInTurnRef.current = true;
        },
      })}

      {domainPickerReason && (
        <LinkTargetDomainDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setDomainPickerReason(null);
            }
          }}
          reason={domainPickerReason}
          currentDomainName={activeDomainName ?? '全部分组'}
          writableDomains={writableDomains}
          preferredDomainId={recommendedWritableDomain?.id ?? null}
          onConfirmInPlace={
            domainPickerReason === 'all-domains'
              ? (targetDomainId) => openCreateWizard(targetDomainId)
              : undefined
          }
          onConfirmSwitchDomain={(targetDomainId) => {
            setPendingCreateIntent({
              memberId: session.member.id,
              authzGeneration: session.authzGeneration,
              targetDomainId,
              waitingForChange: false,
            });
            selectDomain(targetDomainId);
          }}
        />
      )}

      {wizardState && wizardState.scopeKey === scopeKey &&
        (writableChange || (wizardState.mode === 'create' && activeChangeStatus === 'none')) && (
        <LinkWizardDialog
          open
          mode={wizardState.mode}
          scope={scope}
          queryScope={queryScope}
          domains={session.domains}
          domainId={wizardState.domainId}
          domainName={resolveDomainName(session.domains, wizardState.domainId)}
          isAdmin={session.member.isAdmin}
          writableChange={writableChange}
          initialEditStep={wizardState.initialEditStep}
          existingDetail={wizardState.existingDetail}
          existingEtag={wizardState.existingEtag}
          onCommitted={handleWizardCommitted}
          onClose={() => setWizardState(null)}
        />
      )}
    </div>
  );
}

interface LinkTableProps {
  items: readonly LinkSummary[];
  domains: readonly SessionDomain[];
  showOwner: boolean;
  selectedId: string | null;
  canViewSource: (domainId: string) => boolean;
  onSelect: (id: string, button: HTMLButtonElement) => void;
}

function LinkTable({
  items,
  domains,
  showOwner,
  selectedId,
  canViewSource,
  onSelect,
}: LinkTableProps): ReactElement {
  return (
    <table className={styles.table} aria-label="链接类型">
      <thead>
        <tr>
          <th scope="col">起点</th>
          <th className={styles.arrow} aria-label="方向" />
          <th scope="col">终点</th>
          <th scope="col" className={styles.relation}>关系</th>
          <th scope="col">从起点看</th>
          <th scope="col">从终点看</th>
          {showOwner && <th scope="col">所属分组</th>}
          <th scope="col" className={styles.status}>状态</th>
        </tr>
      </thead>
      <tbody>
        {items.map((item) => {
          const sourceKind = canViewSource(item.domainId) ? item.sourceKind : null;
          const isDraft = sourceKind && typeof item.revision === 'number';
          const owner = domains.find((domain) => domain.id === item.domainId);
          const fromLabel = item.ends.from.name?.trim() || item.toName;
          const toLabel = item.ends.to.name?.trim() || item.fromName;
          return (
            <tr key={item.id} className={styles.row}>
              <td>
                <button
                  type="button"
                  className={styles.rowButton}
                  aria-current={item.id === selectedId ? 'true' : undefined}
                  aria-label={`查看${item.name}，${item.fromName}到${item.toName}，${fromLabel}，${toLabel}`}
                  data-link-row-id={item.id}
                  onClick={(event) => onSelect(item.id, event.currentTarget)}
                >
                  <LinkEndpoint object={linkEndpoint(item, 'from')} domains={domains} linkDomainId={item.domainId} />
                </button>
              </td>
              <td className={styles.arrow} aria-hidden="true">→</td>
              <td>
                <LinkEndpoint object={linkEndpoint(item, 'to')} domains={domains} linkDomainId={item.domainId} />
              </td>
              <td className={styles.relation}>
                {LINK_CARDINALITY_LABELS[item.cardinality]}
                {sourceKind && <span> · {LINK_SOURCE_KIND_LABELS[sourceKind]}</span>}
              </td>
              <td>{fromLabel}</td>
              <td>{toLabel}</td>
              {showOwner && (
                <td>
                  <span className={styles.group}>
                    <GroupMark domain={owner ?? null} size={15} />
                    {owner?.name ?? resolveDomainName(domains, item.domainId)}
                  </span>
                </td>
              )}
              <td className={styles.status}>
                {isDraft ? (
                  <StatusDot tone="info" label="草稿" />
                ) : item.status === 'deprecated' ? (
                  <StatusDot tone="warn" label="已停用" />
                ) : (
                  <StatusDot tone="ok" label="已发布" />
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
