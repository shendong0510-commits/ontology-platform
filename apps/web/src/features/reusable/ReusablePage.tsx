// 可复用定义主页面：提供接口、共享属性与值类型三类页签、分类列表、详情与使用位置反查，以及显式确认编辑工作流。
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
  ApiProblemError,
  isAbortOrStaleError,
  parseProblem,
  type SessionDomain,
} from '../../shared/api/requests';
import {
  buildReusableDetailQueryKey,
  type DefinitionHit,
  getReusableDefinition,
  type ReusableDetailRecord,
  type ReusableDraftReceipt,
  type ReusableKind,
} from '../../shared/api/reusable';
import { GroupMark } from '../../shared/visuals';
import { LinkChangePickerDialog, LinkTargetDomainDialog } from '../../shared/links';
import {
  ALL_LABELS_FILTER,
  REUSABLE_BASE_TYPE_LABELS,
  REUSABLE_KIND_LABELS,
  REUSABLE_STATUS_LABELS,
  UNGROUPED_FILTER,
  UNGROUPED_LABEL,
} from '../../shared/reusable';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GReusable,
  GSearch,
  IconPlus,
  Input,
  Select,
  type SelectOption,
  StatusDot,
  Tabs,
  type TabItem,
} from '../../shared/ui';
import { ReusableDetailPane } from './ReusableDetailPane';
import { ReusableForms } from './ReusableForms';
import { ReusableMark } from './ReusableMark';
import {
  buildReusableScopeKey,
  clearScopedReusablePendingSessions,
  getScopedReusableListState,
  pruneOtherReusableAuthScopes,
  type ReusableScopeDescriptor,
} from './reusableStore';
import { useReusableEditor } from './useReusableEditor';
import { type ReusableListMode, useReusableList } from './useReusableList';
import styles from './ReusablePage.module.css';

export interface ReusableCreateChangeRenderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (changeId: string) => void;
}

export interface ReusablePageProps {
  /** 由应用路由层注入新建改动单弹窗，不跨功能目录引用内部组件。 */
  renderCreateChangeDialog?: (props: ReusableCreateChangeRenderProps) => ReactNode;
}

interface PendingReusableIntent {
  readonly kind: 'create' | 'edit';
  readonly reusableKind: ReusableKind;
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly targetDomainId: string | null;
  readonly waitingForChange: boolean;
  readonly editStableId?: string;
  readonly hasPublishedBaseline?: boolean;
}

interface EditorSessionState {
  readonly mode: 'create' | 'edit';
  readonly kind: ReusableKind;
  readonly domainId: string;
  readonly existingRecord: ReusableDetailRecord | null;
  readonly hasPublishedBaseline: boolean;
  readonly scopeKey: string;
}

interface DomainPickerState {
  readonly reason: 'all-domains' | 'readonly-domain';
  readonly kind: ReusableKind;
}

const REUSABLE_TABS: readonly TabItem[] = [
  { id: 'interface', label: '接口' },
  { id: 'sharedProperty', label: '共享属性' },
  { id: 'valueType', label: '值类型' },
];

function isReusableKind(raw: string | null): raw is ReusableKind {
  return raw === 'interface' || raw === 'sharedProperty' || raw === 'valueType';
}

interface ReusableEditorHostProps {
  scope: ReusableScopeDescriptor;
  session: EditorSessionState;
  changeId: string;
  initialFocusTarget?: {
    readonly requestKey: number;
    readonly stableId: string;
    readonly pointer: string;
  } | null;
  onCommitted: (receipt: ReusableDraftReceipt) => void;
  onCancel: () => void;
}

/** 独立宿主组件：按作用域与目标稳定挂载编辑钩子，切换对象或域时彻底隔离状态。 */
function ReusableEditorHost({
  scope,
  session,
  changeId,
  initialFocusTarget = null,
  onCommitted,
  onCancel,
}: ReusableEditorHostProps): ReactElement {
  const editor = useReusableEditor({
    scope,
    kind: session.kind,
    domainId: session.domainId,
    existingRecord: session.existingRecord,
    hasPublishedBaseline: session.hasPublishedBaseline,
    onCommitted,
  });

  return (
    <ReusableForms
      editor={editor}
      changeId={changeId}
      initialFocusTarget={initialFocusTarget}
      onCancel={onCancel}
    />
  );
}

/** 渲染可复用定义工作区：三类页签、标签检索、详情与使用位置反查及显式确认编辑。 */
export function ReusablePage({ renderCreateChangeDialog }: ReusablePageProps = {}): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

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
  const [healthFocusNonce, setHealthFocusNonce] = useState<number>(() =>
    readHealthFixNavigationState(location.state, currentHealthScope) ? 1 : 0,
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
      setHealthFocusNonce((n) => n + 1);
    }
  }, [location.state, currentHealthScope]);

  // 换人、授权更新、换域、换单或发布推进后立即清理旧范围返回条
  useEffect(() => {
    if (healthContext && !isHealthReturnInScope(healthContext.healthReturn, currentHealthScope)) {
      setHealthContext(null);
      setHealthEditMutated(false);
    }
  }, [healthContext, currentHealthScope]);

  // 提取稳定标量与回调，防止页头与副作用因上下文对象引用变化陷入循环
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

  const activeDomainId = activeDomain?.id ?? null;
  const activeDomainName = activeDomain?.name ?? null;

  const scope = useMemo<ReusableScopeDescriptor>(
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
  const scopeKey = useMemo(() => buildReusableScopeKey(scope), [scope]);

  const urlKindParam = searchParams.get('kind');
  const urlSelectParam = searchParams.get('select');
  const initialKind: ReusableKind = isReusableKind(urlKindParam) ? urlKindParam : 'interface';

  const selectedRowRef = useRef<HTMLButtonElement | null>(null);
  const backButtonRef = useRef<HTMLButtonElement | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const pickerActionTakenRef = useRef(false);
  const createdChangeInTurnRef = useRef(false);

  const [changePickerOpen, setChangePickerOpen] = useState(false);
  const [createChangeOpen, setCreateChangeOpen] = useState(false);
  const [domainPicker, setDomainPicker] = useState<DomainPickerState | null>(null);
  const [pendingIntent, setPendingIntent] = useState<PendingReusableIntent | null>(null);
  const [editorSession, setEditorSession] = useState<EditorSessionState | null>(null);
  const pendingIntentRef = useRef<PendingReusableIntent | null>(null);
  pendingIntentRef.current = pendingIntent;

  const [selectionState, setSelectionState] = useState<{
    id: string | null;
    scopeKey: string;
  }>(() => ({
    id: urlSelectParam || getScopedReusableListState(scope)?.selectedId || null,
    scopeKey,
  }));
  const selectedId = selectionState.scopeKey === scopeKey ? selectionState.id : null;

  useEffect(() => {
    setInspector(null);
  }, [setInspector]);

  useEffect(() => {
    if (selectedId) {
      backButtonRef.current?.focus({ preventScroll: true });
    } else if (selectedRowRef.current) {
      selectedRowRef.current.focus({ preventScroll: true });
      selectedRowRef.current = null;
    }
  }, [selectedId]);

  useEffect(() => {
    pruneOtherReusableAuthScopes(session.member.id, session.authzGeneration);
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
      const matched = writableDomains.find((d) => d.id === activeChangeMainDomainId);
      if (matched) {
        return matched;
      }
    }
    return writableDomains.find((d) => !d.isPublic) ?? writableDomains[0] ?? null;
  }, [activeChangeMainDomainId, writableDomains]);

  const { listMode, verifiedChangeId, blockedListState } = useMemo<{
    listMode: ReusableListMode;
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
      return { listMode: 'change', verifiedChangeId: activeChangeId, blockedListState: null };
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
        return { listMode: 'change', verifiedChangeId: activeChangeId, blockedListState: null };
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

  const list = useReusableList({
    scope,
    queryScope,
    activeDomainId,
    listMode,
    verifiedChangeId,
    selectedId,
    selectedIdScopeKey: selectionState.scopeKey,
    initialKind,
  });
  const activeKind = list.activeKind;
  const setActiveKind = list.setActiveKind;
  const activeKindRef = useRef<ReusableKind>(activeKind);
  activeKindRef.current = activeKind;

  // 消费来自全局搜索或引用反查的 ?kind=&select= 定位参数，应用后从地址栏移除避免影响后续切换
  useEffect(() => {
    if (!urlKindParam && !urlSelectParam) {
      return;
    }
    if (isReusableKind(urlKindParam)) {
      setActiveKind(urlKindParam);
    }
    if (urlSelectParam) {
      setSelectionState({ id: urlSelectParam, scopeKey });
      setEditorSession(null);
    }
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('kind');
        next.delete('select');
        return next;
      },
      { replace: true },
    );
  }, [urlKindParam, urlSelectParam, scopeKey, setActiveKind, setSearchParams]);

  // 作用域切换时隔离旧编辑态并恢复目标作用域的选中项；若正承接本轮新建/编辑意图则保留目标页签，避免新作用域缓存覆盖
  const prevScopeKeyRef = useRef<string>(scopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    setEditorSession(null);
    setDomainPicker(null);

    const intent = pendingIntentRef.current;
    const matchesIntent =
      intent !== null &&
      intent.memberId === session.member.id &&
      intent.authzGeneration === session.authzGeneration &&
      (intent.kind === 'edit'
        ? !intent.targetDomainId || isAllDomainsSelected || activeDomainId === intent.targetDomainId
        : !intent.targetDomainId || activeDomainId === intent.targetDomainId);

    if (matchesIntent && intent) {
      setActiveKind(intent.reusableKind);
      if (intent.kind === 'edit' && intent.editStableId) {
        setSelectionState({ id: intent.editStableId, scopeKey });
      } else {
        setSelectionState({ id: null, scopeKey });
      }
      return;
    }

    const restored = getScopedReusableListState(scope);
    setSelectionState({ id: urlSelectParam || restored?.selectedId || null, scopeKey });
  }, [
    scope,
    scopeKey,
    session.member.id,
    session.authzGeneration,
    activeDomainId,
    isAllDomainsSelected,
    setActiveKind,
    urlSelectParam,
  ]);

  // 失去写权限时退出编辑态，并在改动单确认不可写时清理当前作用域内的未决临时会话
  useEffect(() => {
    if (!hasWritableChange && editorSession) {
      setEditorSession(null);
    }
    if (
      activeChangeStatus === 'readonly' ||
      activeChangeStatus === 'forbidden' ||
      activeChangeStatus === 'not_found'
    ) {
      clearScopedReusablePendingSessions(scope);
    }
  }, [hasWritableChange, editorSession, activeChangeStatus, scope]);

  // 恢复列表滚动位
  useEffect(() => {
    if (listScrollRef.current && list.initialScrollTop > 0) {
      listScrollRef.current.scrollTop = list.initialScrollTop;
    }
  }, [scopeKey, list.initialScrollTop]);

  const openCreateEditor = useCallback(
    (
      targetKind: ReusableKind,
      targetDomainId: string,
      options?: { readonly clearSelection?: boolean },
    ) => {
      setActiveKind(targetKind);
      if (options?.clearSelection || activeKindRef.current !== targetKind) {
        setSelectionState({ id: null, scopeKey });
      }
      setEditorSession({
        mode: 'create',
        kind: targetKind,
        domainId: targetDomainId,
        existingRecord: null,
        hasPublishedBaseline: false,
        scopeKey,
      });
    },
    [scopeKey, setActiveKind],
  );

  const detailChangeParam = listMode === 'change' ? verifiedChangeId : null;
  const detailQueryKey = useMemo(
    () =>
      selectedId
        ? buildReusableDetailQueryKey(queryScope, selectedId, detailChangeParam, {
            domainScope: selectedDomainValue,
          })
        : (['reusable:detail:idle', scopeKey] as const),
    [queryScope, selectedDomainValue, selectedId, detailChangeParam, scopeKey],
  );

  const detailQuery = useQuery<ReusableDetailRecord>({
    queryKey: detailQueryKey,
    enabled: Boolean(selectedId && listMode !== 'disabled' && !editorSession),
    staleTime: 0,
    queryFn: ({ signal }) => {
      if (!selectedId) {
        return Promise.reject(new Error('缺少定义标识。'));
      }
      return getReusableDefinition(requestClient, selectedId, {
        change: detailChangeParam,
        signal,
      });
    },
  });

  // 选单或切域完成后衔接新建/编辑动作（编辑时读取新改动单下的最新草稿，避免拿旧发布基线直接保存）
  useEffect(() => {
    if (!pendingIntent) {
      return;
    }
    if (
      pendingIntent.memberId !== session.member.id ||
      pendingIntent.authzGeneration !== session.authzGeneration ||
      (pendingIntent.kind === 'create' && !canShowCreateEntry)
    ) {
      setPendingIntent(null);
      return;
    }
    if (activeChangeStatus === 'loading') {
      return;
    }

    if (pendingIntent.kind === 'edit') {
      if (!hasWritableChange || !pendingIntent.editStableId) {
        if (!changePickerOpen && !createChangeOpen && activeChangeStatus !== 'none') {
          setPendingIntent(null);
        }
        return;
      }
      if (
        pendingIntent.targetDomainId &&
        !canEditDefinitionsForDomainId(session, pendingIntent.targetDomainId)
      ) {
        setPendingIntent(null);
        return;
      }
      if (selectedId !== pendingIntent.editStableId) {
        setActiveKind(pendingIntent.reusableKind);
        setSelectionState({ id: pendingIntent.editStableId, scopeKey });
        return;
      }
      if (
        detailQuery.isFetching ||
        !detailQuery.data ||
        detailQuery.data.data.document.stableId !== pendingIntent.editStableId
      ) {
        return;
      }
      const freshRecord = detailQuery.data;
      const hadPublished = Boolean(pendingIntent.hasPublishedBaseline);
      setPendingIntent(null);
      setActiveKind(freshRecord.data.document.kind);
      setEditorSession({
        mode: 'edit',
        kind: freshRecord.data.document.kind,
        domainId: freshRecord.data.document.domainId,
        existingRecord: freshRecord,
        hasPublishedBaseline: hadPublished || freshRecord.data.revision === undefined,
        scopeKey,
      });
      return;
    }

    if (pendingIntent.waitingForChange) {
      if (!hasWritableChange) {
        if (!changePickerOpen && !createChangeOpen && activeChangeStatus !== 'none') {
          setPendingIntent(null);
        }
        return;
      }
      const targetId = pendingIntent.targetDomainId;
      if (targetId) {
        setPendingIntent(null);
        if (activeDomainId === targetId && canEditActiveDomain) {
          openCreateEditor(pendingIntent.reusableKind, targetId, { clearSelection: true });
        }
        return;
      }
      if (activeDomainId && canEditActiveDomain) {
        setPendingIntent(null);
        openCreateEditor(pendingIntent.reusableKind, activeDomainId, { clearSelection: true });
        return;
      }
      const targetKind = pendingIntent.reusableKind;
      setPendingIntent(null);
      setActiveKind(targetKind);
      if (isAllDomainsSelected) {
        setDomainPicker({ reason: 'all-domains', kind: targetKind });
      } else if (writableDomains.length > 0) {
        setDomainPicker({ reason: 'readonly-domain', kind: targetKind });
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
      const targetKind = pendingIntent.reusableKind;
      setPendingIntent(null);
      openCreateEditor(targetKind, targetId, { clearSelection: true });
    }
  }, [
    pendingIntent,
    session,
    canShowCreateEntry,
    activeChangeStatus,
    changePickerOpen,
    createChangeOpen,
    hasWritableChange,
    selectedId,
    detailQuery.data,
    detailQuery.isFetching,
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    writableDomains.length,
    scopeKey,
    openCreateEditor,
    setActiveKind,
  ]);

  const handleRequestCreate = useCallback(() => {
    if (!canShowCreateEntry) {
      return;
    }
    if (!hasWritableChange) {
      pickerActionTakenRef.current = false;
      setPendingIntent({
        kind: 'create',
        reusableKind: activeKind,
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        targetDomainId: activeDomainId && canEditActiveDomain ? activeDomainId : null,
        waitingForChange: true,
      });
      setChangePickerOpen(true);
      return;
    }
    if (activeDomainId && canEditActiveDomain) {
      openCreateEditor(activeKind, activeDomainId);
      return;
    }
    setDomainPicker({
      reason: isAllDomainsSelected ? 'all-domains' : 'readonly-domain',
      kind: activeKind,
    });
  }, [
    canShowCreateEntry,
    hasWritableChange,
    activeKind,
    session.member.id,
    session.authzGeneration,
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    openCreateEditor,
  ]);

  const handleRequestCreateRef = useRef(handleRequestCreate);
  handleRequestCreateRef.current = handleRequestCreate;

  const hasActiveFilters = Boolean(
    list.searchInput || list.appliedSearch || list.labelFilter !== ALL_LABELS_FILTER,
  );
  const isWholePageEmpty =
    !blockedListState &&
    !list.error &&
    !list.isLoading &&
    !hasActiveFilters &&
    list.items.length === 0;

  const activeKindLabel = REUSABLE_KIND_LABELS[activeKind];
  const createButtonLabel = `新建${activeKindLabel}`;
  const showHeaderCreateButton = canShowCreateEntry && !isWholePageEmpty && !selectedId;

  // 页头槽位仅依赖稳定标量，避免切换导航时渲染饥饿
  useEffect(() => {
    setHeaderSlots({
      title: '可复用定义',
      primaryActionSlot: showHeaderCreateButton ? (
        <Button
          kind="primary"
          size="sm"
          icon={IconPlus}
          data-testid="reusable-create-btn"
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

  const labelFilterOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = [
      { value: ALL_LABELS_FILTER, label: '全部标签' },
      { value: UNGROUPED_FILTER, label: UNGROUPED_LABEL },
    ];
    const seen = new Set<string>();
    for (const label of list.labelSuggestions) {
      seen.add(label);
      opts.push({ value: label, label });
    }
    if (
      list.labelFilter !== ALL_LABELS_FILTER &&
      list.labelFilter !== UNGROUPED_FILTER &&
      !seen.has(list.labelFilter)
    ) {
      opts.push({ value: list.labelFilter, label: list.labelFilter });
    }
    return opts;
  }, [list.labelSuggestions, list.labelFilter]);

  const handleSelectHit = useCallback(
    (item: DefinitionHit, opener: HTMLButtonElement) => {
      selectedRowRef.current = opener;
      setEditorSession(null);
      setSelectionState({ id: item.id, scopeKey });
    },
    [scopeKey],
  );

  const handleTabChange = useCallback(
    (nextTab: string) => {
      if (!isReusableKind(nextTab) || nextTab === activeKind) {
        return;
      }
      setEditorSession(null);
      setActiveKind(nextTab);
      setSelectionState({ id: null, scopeKey });
    },
    [activeKind, setActiveKind, scopeKey],
  );

  const activeEditorKind = editorSession?.kind ?? null;
  const handleEditorCommitted = useCallback(
    (receipt: ReusableDraftReceipt) => {
      if (activeEditorKind && activeKindRef.current !== activeEditorKind) {
        setActiveKind(activeEditorKind);
      }
      setEditorSession(null);
      setSelectionState({ id: receipt.id, scopeKey });
      setHealthEditMutated(true);
    },
    [activeEditorKind, scopeKey, setActiveKind],
  );

  const handleSelectChangeFromDialog = useCallback(
    (change: ChangeSet) => {
      pickerActionTakenRef.current = true;
      selectChangeIfScopeCurrent(change.id, activeChangeScopeKey);
    },
    [selectChangeIfScopeCurrent, activeChangeScopeKey],
  );

  const actionBanner = useMemo(() => {
    if (!hasModelingChrome || activeChangeStatus === 'loading') {
      return null;
    }
    const isReadonlyDomainWithWritable = Boolean(
      activeDomainId && !canEditActiveDomain && recommendedWritableDomain,
    );
    if (isReadonlyDomainWithWritable && recommendedWritableDomain) {
      return (
        <div className={styles.noticeStrip} role="status" data-testid="reusable-context-strip">
          <span className={styles.noticeText}>
            当前分组「{activeDomainName}」为只读，无法在此新建或修改可复用定义。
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
        <div className={styles.noticeStrip} role="status" data-testid="reusable-context-strip">
          <span className={styles.noticeText}>{message}</span>
          <div className={styles.noticeActions}>
            {canOpenChange && (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  setPendingIntent(null);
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

  const editingReusableStableId = editorSession?.existingRecord?.data.document.stableId ?? null;
  const reusableHealthDefId = healthContext?.healthFix.definitionId ?? null;
  const reusableHealthStableId = healthContext?.healthFix.stableId ?? null;
  const reusableHealthPointer = healthContext?.healthFix.pointer ?? null;

  const editorInitialFocusTarget = useMemo(() => {
    if (
      !reusableHealthDefId ||
      !editingReusableStableId ||
      editingReusableStableId !== reusableHealthDefId ||
      healthFocusNonce <= 0
    ) {
      return null;
    }
    return {
      requestKey: healthFocusNonce,
      stableId: reusableHealthStableId ?? reusableHealthDefId,
      pointer: reusableHealthPointer ?? '',
    };
  }, [
    healthFocusNonce,
    editingReusableStableId,
    reusableHealthDefId,
    reusableHealthStableId,
    reusableHealthPointer,
  ]);

  const renderDetail = (): ReactElement | null => {
    if (blockedListState) {
      return (
        <div className={styles.detailPlaceholder}>
          <EmptyState
            icon={GReusable}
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

    if (!selectedId) return null;

    if (detailQuery.isPending) {
      return (
        <div className={styles.detailLoading} role="status">
          <span>正在加载详情…</span>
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
          <p className={styles.placeholderText}>未找到该定义，可能已被移除或无权查看。</p>
        </div>
      );
    }

    const docDomainId = record.data.document.domainId;
    const canEditTargetDomain = canEditDefinitionsForDomainId(session, docDomainId);
    const canEditNow = Boolean(record.data.model && canEditTargetDomain && hasWritableChange);
    const canRequestChangeForEdit = Boolean(
      record.data.model && canEditTargetDomain && !hasWritableChange && canOpenChange,
    );

    const bannerAlreadyShowsReadonlyDomain = Boolean(
      hasModelingChrome &&
        activeChangeStatus !== 'loading' &&
        activeDomainId &&
        !canEditActiveDomain &&
        recommendedWritableDomain &&
        activeDomainId === docDomainId,
    );
    let readonlyReason: string | null = null;
    if (record.data.model && !canEditNow) {
      if (!canEditTargetDomain) {
        if (!bannerAlreadyShowsReadonlyDomain) {
          readonlyReason = `所属分组「${resolveDomainName(session.domains, docDomainId)}」当前为只读，无法修改此定义。`;
        }
      } else if (!hasWritableChange && !canOpenChange) {
        readonlyReason = '当前身份缺少草稿编辑权限，仅可查看。';
      }
    }

    return (
      <ReusableDetailPane
        record={record}
        changeId={detailChangeParam}
        canEdit={canEditNow}
        canRequestChangeForEdit={canRequestChangeForEdit}
        readonlyReason={readonlyReason}
        onStartEdit={(hasPublishedBaseline) => {
          setEditorSession({
            mode: 'edit',
            kind: record.data.document.kind,
            domainId: docDomainId,
            existingRecord: record,
            hasPublishedBaseline,
            scopeKey,
          });
        }}
        onRequestChangeToEdit={() => {
          pickerActionTakenRef.current = false;
          setPendingIntent({
            kind: 'edit',
            reusableKind: record.data.document.kind,
            memberId: session.member.id,
            authzGeneration: session.authzGeneration,
            targetDomainId: docDomainId,
            waitingForChange: true,
            editStableId: record.data.document.stableId,
            hasPublishedBaseline: record.data.revision === undefined,
          });
          setChangePickerOpen(true);
        }}
      />
    );
  };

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

  const canQuickEditHealthTarget = Boolean(
    healthContext &&
      !editorSession &&
      hasWritableChange &&
      detailQuery.data?.data.model &&
      detailQuery.data.data.document.stableId === healthContext.healthFix.definitionId &&
      canEditDefinitionsForDomainId(session, detailQuery.data.data.document.domainId),
  );

  return (
    <div className={styles.page} data-testid="reusable-page">
      <div className={styles.tabsStrip} hidden={Boolean(selectedId)}>
        <Tabs
          aria-label="可复用定义类别"
          items={REUSABLE_TABS}
          value={activeKind}
          onValueChange={handleTabChange}
        />
      </div>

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
            {canQuickEditHealthTarget && detailQuery.data && (
              <Button
                size="sm"
                kind="primary"
                onClick={() => {
                  const record = detailQuery.data;
                  if (!record) {
                    return;
                  }
                  setHealthFocusNonce((n) => n + 1);
                  setEditorSession({
                    mode: 'edit',
                    kind: record.data.document.kind,
                    domainId: record.data.document.domainId,
                    existingRecord: record,
                    hasPublishedBaseline: record.data.revision === undefined,
                    scopeKey,
                  });
                }}
              >
                定位并编辑
              </Button>
            )}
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
        <section key={selectedId} className={styles.detailCol} aria-label={`${activeKindLabel}详情`}>
          <Button
            ref={backButtonRef}
            kind="ghost"
            size="sm"
            data-testid="reusable-detail-back"
            onClick={() => setSelectionState({ id: null, scopeKey })}
          >
            <span aria-hidden="true">←</span> 返回可复用定义
          </Button>
          {renderDetail()}
        </section>
      )}

      {isWholePageEmpty ? (
        <div hidden={Boolean(selectedId)} className={styles.emptyWorkspace}>
          <EmptyState
            icon={GReusable}
            message={`当前范围尚无${activeKindLabel}定义。`}
            action={
              canShowCreateEntry ? (
                <Button
                  kind="primary"
                  size="sm"
                  icon={IconPlus}
                  data-testid="reusable-empty-create"
                  onClick={handleRequestCreate}
                >
                  {createButtonLabel}
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <section className={styles.listCol} aria-label={`${activeKindLabel}列表`} hidden={Boolean(selectedId)}>
          <div className={styles.filterBar}>
            <div className={styles.searchRow}>
              <div className={styles.searchField}>
                <Input
                  size="sm"
                  leadingIcon={GSearch}
                  aria-label={`搜索${activeKindLabel}`}
                  placeholder={`筛选${activeKindLabel}`}
                  value={list.searchInput}
                  onChange={(event) => list.handleSearchInputChange(event.target.value)}
                  onCompositionStart={list.handleCompositionStart}
                  onCompositionEnd={(event) =>
                    list.handleCompositionEnd(event.currentTarget.value)
                  }
                />
              </div>
              {(list.searchInput || list.labelFilter !== ALL_LABELS_FILTER) && (
                <Button size="sm" kind="ghost" onClick={list.clearFilters}>
                  清除
                </Button>
              )}
            </div>

            {(list.labelSuggestions.length > 0 || list.labelFilter !== ALL_LABELS_FILTER) && (
              <Select
                className={styles.labelFilter}
                aria-label="按标签筛选"
                size="sm"
                options={labelFilterOptions}
                value={list.labelFilter}
                onValueChange={(next) => {
                  if (next) list.setLabelFilter(next);
                }}
              />
            )}
          </div>

          <div
            ref={listScrollRef}
            className={cx(styles.scrollArea, list.isPlaceholderData && styles.stale)}
            onScroll={(event) => list.setScrollTop(event.currentTarget.scrollTop)}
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
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => {
                        void list.refetch();
                      }}
                    >
                      重试
                    </Button>
                  }
                />
              </div>
            ) : list.isLoading ? (
              <div className={styles.loadingBox} role="status">
                正在加载{activeKindLabel}列表…
              </div>
            ) : list.items.length === 0 ? (
              <EmptyState
                icon={GReusable}
                message={
                  hasActiveFilters
                    ? `没有匹配的${activeKindLabel}。`
                    : `当前范围尚无${activeKindLabel}定义。`
                }
                action={
                  hasActiveFilters ? (
                    <Button size="sm" kind="secondary" onClick={list.clearFilters}>
                      清除筛选
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <table className={styles.table} aria-label={activeKindLabel}>
                <thead>
                  <tr>
                    <th scope="col">{activeKindLabel}</th>
                    {activeKind !== 'interface' && <th scope="col" className={styles.baseCol}>基础类型</th>}
                    <th scope="col">说明</th>
                    <th scope="col" className={styles.ownerCol}>所属分组</th>
                    <th scope="col" className={styles.statusCol}>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {list.items.map((item) => {
                    const group = session.domains.find((d) => d.id === item.domainId);
                    return (
                      <tr key={item.id} className={styles.row}>
                        <td>
                          <button
                            type="button"
                            data-reusable-row-id={item.id}
                            className={styles.rowButton}
                            onClick={(event) => handleSelectHit(item, event.currentTarget)}
                          >
                            <ReusableMark kind={activeKind} size={22} />
                            <span className={styles.rowName}>{item.name}</span>
                            {item.model && item.apiName && <code>{item.apiName}</code>}
                          </button>
                        </td>
                        {activeKind !== 'interface' && (
                          <td>{item.baseType ? REUSABLE_BASE_TYPE_LABELS[item.baseType] : '—'}</td>
                        )}
                        <td><span className={styles.rowDescription}>{item.description || '—'}</span></td>
                        <td>
                          <span className={styles.domainInline}>
                            <GroupMark domain={group ?? null} size={16} />
                            {resolveDomainName(session.domains, item.domainId)}
                          </span>
                        </td>
                        <td>
                          {item.model && typeof item.revision === 'number' ? (
                            <StatusDot tone="info" label="草稿" />
                          ) : (
                            <StatusDot
                              tone={item.status === 'active' ? 'ok' : item.status === 'deprecated' ? 'warn' : 'idle'}
                              label={REUSABLE_STATUS_LABELS[item.status]}
                            />
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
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

      {editorSession?.scopeKey === scopeKey && writableChangeId && (
        <ReusableEditorHost
          key={`${scopeKey}:${editorSession.mode}:${editorSession.kind}:${editorSession.domainId}:${editorSession.existingRecord?.data.document.stableId ?? 'new'}`}
          scope={scope}
          session={editorSession}
          changeId={writableChangeId}
          initialFocusTarget={editorInitialFocusTarget}
          onCommitted={handleEditorCommitted}
          onCancel={() => setEditorSession(null)}
        />
      )}

      <LinkChangePickerDialog
        open={changePickerOpen}
        onOpenChange={(open) => {
          setChangePickerOpen(open);
          if (!open) {
            queueMicrotask(() => {
              const actionTaken = pickerActionTakenRef.current;
              pickerActionTakenRef.current = false;
              if (!actionTaken) {
                setPendingIntent((current) => (current?.waitingForChange ? null : current));
              }
            });
          }
        }}
        title="选择改动单继续"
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
        onOpenChange: (open) => {
          setCreateChangeOpen(open);
          if (!open) {
            queueMicrotask(() => {
              const created = createdChangeInTurnRef.current;
              createdChangeInTurnRef.current = false;
              if (!created) {
                setPendingIntent((current) => (current?.waitingForChange ? null : current));
              }
            });
          }
        },
        onCreated: (changeId) => {
          createdChangeInTurnRef.current = true;
          selectChangeIfScopeCurrent(changeId, activeChangeScopeKey);
        },
      })}

      <LinkTargetDomainDialog
        open={domainPicker !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDomainPicker(null);
          }
        }}
        reason={domainPicker?.reason ?? 'all-domains'}
        currentDomainName={activeDomainName ?? '全部分组'}
        writableDomains={writableDomains}
        preferredDomainId={recommendedWritableDomain?.id ?? null}
        subjectLabel={REUSABLE_KIND_LABELS[domainPicker?.kind ?? activeKind]}
        onConfirmInPlace={(domainId) => {
          const targetKind = domainPicker?.kind ?? activeKind;
          openCreateEditor(targetKind, domainId);
        }}
        onConfirmSwitchDomain={(domainId) => {
          const targetKind = domainPicker?.kind ?? activeKind;
          setPendingIntent({
            kind: 'create',
            reusableKind: targetKind,
            memberId: session.member.id,
            authzGeneration: session.authzGeneration,
            targetDomainId: domainId,
            waitingForChange: false,
          });
          selectDomain(domainId);
        }}
      />
    </div>
  );
}
