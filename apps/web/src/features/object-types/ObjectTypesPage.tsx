// 对象类型建模主页面：协调域与改动单上下文、角色视图裁剪、分页列表、实时草稿编辑、属性抽屉与返回定位。
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { buildExplorePath } from '../../app/router/explorePath';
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
import type { DataTableDetailRecord } from '../../shared/api/dataTables';
import {
  buildDefinitionDetailQueryKey,
  canEditDefinitionsForDomainId,
  canEditDefinitionsInDomain,
  canReadModelingForDomainId,
  type DefinitionDetailRecord,
  type DefinitionSummary,
  getDefinition,
  getWritableDefinitionDomains,
  hasAnyModelingAccess,
  type ObjectDraftReceipt,
  patchDefinitionsListCache,
  type PropertyDraft,
  type TableSource,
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
import { ObjectRelationsPanel } from '../../shared/links';
import { VisualMark } from '../../shared/visuals';
import { StatusDot } from '../../shared/ui/StatusDot';
import { ALL_LABELS_FILTER } from '../../shared/reusable';
import { Button } from '../../shared/ui/Button';
import { cx } from '../../shared/ui/cx';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { GData, GObject, IconPlus } from '../../shared/ui/icons';
import { ChangeSelectDialog } from './components/ChangeSelectDialog';
import { CreateDomainDialog } from './components/CreateDomainDialog';
import { useObjectDetailReturn } from './hooks/useObjectDetailReturn';
import { ObjectDetailReadonly } from './components/ObjectDetailReadonly';
import {
  type CapturedLiveEditorState,
  type EditorDraftRequireAction,
  type LiveDraftStateReport,
  ObjectDraftEditor,
  type ObjectDraftEditorBridge,
} from './components/ObjectDraftEditor';
import type { DraftStep } from './components/ObjectDraftGuide';
import { ObjectTypeListPane } from './components/ObjectTypeListPane';
import { ReadonlyPropertyDrawer } from './components/PropertyDrawer';
import { useObjectCounts } from './hooks/useObjectCounts';
import { useObjectDetailLinks } from './hooks/useObjectDetailLinks';
import {
  type ObjectListMode,
  type ObjectTypeListRow,
  useObjectTypeList,
} from './hooks/useObjectTypeList';
import {
  type MappingWizardMode,
} from './mapping/mappingModel';
import { pruneOtherMappingAuthScopes } from './mapping/mappingStore';
import { abortOtherAuthProposalFlights } from './mapping/proposalFlight';
import { TableMappingWizard } from './mapping/TableMappingWizard';
import type { ActiveTableHandoff } from './mapping/preselectedTableHandoff';
import {
  type ReadyPreselectedWizardTarget,
  usePreselectedTableHandoff,
} from './mapping/usePreselectedTableHandoff';
import type { MappingWizardCommitPayload } from './mapping/useTableMappingWizard';
import {
  anchorDraftFindings,
  type AnchoredFinding,
  createEmptyObjectDraft,
  draftFromDefinitionDetail,
  type EditableObjectDraft,
} from './model/draftModel';
import {
  type EditorExitDestination,
  shouldAllowPreDraftEditing,
} from './model/editorExit';
import {
  buildObjectTypesScopeKey,
  getScopedDraftEntry,
  getScopedListTaskState,
  migrateScopedDraftKey,
  type ObjectTypesListTaskState,
  type ObjectTypesViewMode,
  type ObjectTypesScopeDescriptor,
  type PreservedObjectDraftEntry,
  pruneOtherAuthScopes,
  setScopedDraftEntry,
} from './model/scopeStore';
import styles from './ObjectTypesPage.module.css';

export interface ObjectTypesCreateChangeRenderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (changeId: string) => void;
}

export interface ObjectTypesPageProps {
  /** 由应用装配层注入已有的新建改动单弹窗，避免跨功能目录直接引用内部组件。 */
  renderCreateChangeDialog?: (props: ObjectTypesCreateChangeRenderProps) => ReactNode;
}

interface ActiveEditorSession {
  readonly editorKey: string;
  /** 仅在向导显式确认覆盖草稿时递增以同步新映射状态，普通编辑与自动保存期间恒定不变。 */
  readonly sessionRevision: number;
  readonly stableId: string | null;
  readonly initialDraft: EditableObjectDraft;
  readonly initialFindings: readonly AnchoredFinding[];
  readonly preservedEntry: PreservedObjectDraftEntry | null;
  readonly autoFocusName: boolean;
  readonly scopeKey: string;
  readonly initialStep?: DraftStep;
  readonly initialActiveTab?: 'definition' | 'relations';
  readonly initialMoreSettingsOpen?: boolean;
  readonly initialPublishDetailsOpen?: boolean;
  readonly initialOpenRemoveDialog?: boolean;
  readonly initialApiNameTouched?: boolean;
}

interface DraftContinuationState {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly action: EditorDraftRequireAction;
  readonly captured: CapturedLiveEditorState;
  readonly targetChangeId: string | null;
}

type CreateEntryKind = 'manual' | 'from-table';

interface PendingCreateIntent {
  readonly selectedTable?: DataTableDetailRecord;
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly kind: CreateEntryKind;
  readonly targetDomainId: string | null;
  readonly waitingForChange: boolean;
  readonly changePickerPrompted?: boolean;
  readonly handoff?: ActiveTableHandoff | null;
}

interface DomainPickerState {
  readonly reason: 'all-domains' | 'readonly-domain';
  readonly kind: CreateEntryKind;
  readonly handoff?: ActiveTableHandoff | null;
}

interface MappingWizardTarget {
  readonly mode: MappingWizardMode;
  readonly domainId: string;
  readonly existingDraft: EditableObjectDraft | null;
  readonly scopeKey: string;
  readonly preselectedTable?: DataTableDetailRecord | null;
  readonly returnToDataAssets?: string | null;
  readonly arrivalChangeSetId?: string | null;
}

interface InspectedReadonlyProperty {
  readonly key: string;
  readonly property: PropertyDraft;
  readonly allProperties: readonly PropertyDraft[];
  readonly tableSource: TableSource | null;
  readonly isPrimaryKey: boolean;
  readonly isTitle: boolean;
  readonly isPlantProperty: boolean;
}

interface PendingPropertyTarget {
  readonly objectId: string;
  readonly propertyId: string;
  readonly scopeKey: string;
  readonly requestKey: number;
}

function resolveRestoredViewMode(
  restored: ObjectTypesListTaskState | null,
  hasExplicitSelect: boolean,
): ObjectTypesViewMode {
  if (hasExplicitSelect) {
    return 'detail';
  }
  return restored?.selectedId && restored.viewMode === 'detail' ? 'detail' : 'list';
}

function getSettledReceiptId(entry: PreservedObjectDraftEntry | null): string | null {
  return entry?.settledPendingOutcome?.kind === 'succeeded'
    ? entry.settledPendingOutcome.result.receipt.id
    : null;
}

/** 渲染对象类型建模与业务浏览页面，严格遵循权限裁剪、稳定引用与上下文隔离。 */
export function ObjectTypesPage({
  renderCreateChangeDialog,
}: ObjectTypesPageProps = {}): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const editKeys = searchParams.get('edit') === 'keys';
  const createManual = searchParams.get('create') === 'manual';
  const urlSelectParam = searchParams.get('select')?.trim() || null;
  const urlPropertyParam = searchParams.get('property')?.trim() || null;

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
  const reviewFilter = healthContext?.healthReturn.reviewFilter;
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

  // 换人、授权更新、换域、换单或发布推进后立即清理旧范围返回条，避免残留过时标题或错误定位
  useEffect(() => {
    if (healthContext && !isHealthReturnInScope(healthContext.healthReturn, currentHealthScope)) {
      setHealthContext(null);
      setHealthEditMutated(false);
    }
  }, [healthContext, currentHealthScope]);

  // 提取稳定标量与稳定回调，避免依赖每次渲染变动的上下文对象导致页头或副作用重入循环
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

  const scope = useMemo<ObjectTypesScopeDescriptor>(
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
  const scopeKey = useMemo(() => buildObjectTypesScopeKey(scope), [scope]);

  const pickerActionTakenRef = useRef(false);
  const createdChangeInTurnRef = useRef(false);
  const domainActionTakenRef = useRef(false);
  const hadReadonlyInspectorRef = useRef(false);
  const editorBridgeRef = useRef<ObjectDraftEditorBridge | null>(null);
  const pendingEditTargetRef = useRef<{
    readonly memberId: string;
    readonly authzGeneration: number;
    readonly objectId: string;
  } | null>(null);

  const [editTarget, setEditTarget] = useState<{ scopeKey: string; id: string; keys?: boolean } | null>(null);
  const [dismissedHealthEditKey, setDismissedHealthEditKey] = useState<string | null>(null);
  const [draftContinuation, setDraftContinuation] = useState<DraftContinuationState | null>(null);
  const draftContinuationRef = useRef<DraftContinuationState | null>(null);
  draftContinuationRef.current = draftContinuation;
  const [restoreListFocusTick, setRestoreListFocusTick] = useState(0);

  const [changePickerOpen, setChangePickerOpen] = useState(false);
  const [createChangeOpen, setCreateChangeOpen] = useState(false);
  const [domainPickerState, setDomainPickerState] = useState<DomainPickerState | null>(null);
  const [pendingCreateIntent, setPendingCreateIntent] = useState<PendingCreateIntent | null>(null);
  const [mappingWizardTarget, setMappingWizardTarget] = useState<MappingWizardTarget | null>(null);
  const editorSessionRevRef = useRef(0);
  const pendingCreateIntentRef = useRef<PendingCreateIntent | null>(null);
  pendingCreateIntentRef.current = pendingCreateIntent;
  const domainPickerStateRef = useRef<DomainPickerState | null>(null);
  domainPickerStateRef.current = domainPickerState;

  // 首次挂载时同步还原同作用域记忆的选中项与视图位置，显式 ?select= 优先进入详情
  const [selectionState, setSelectionState] = useState<{
    id: string | null;
    scopeKey: string;
  }>(() => ({
    id: urlSelectParam || getScopedListTaskState(scope)?.selectedId || null,
    scopeKey,
  }));
  const selectedId = selectionState.scopeKey === scopeKey ? selectionState.id : null;

  const [viewState, setViewState] = useState<{
    mode: ObjectTypesViewMode;
    scopeKey: string;
  }>(() => ({
    mode: resolveRestoredViewMode(getScopedListTaskState(scope), Boolean(urlSelectParam)),
    scopeKey,
  }));
  const viewMode: ObjectTypesViewMode =
    viewState.scopeKey === scopeKey && selectedId ? viewState.mode : 'list';

  const detailReturn = useObjectDetailReturn(scopeKey, selectedId, viewMode === 'detail');
  const [activeEditorSession, setActiveEditorSession] = useState<ActiveEditorSession | null>(null);
  const [liveDraftOverlay, setLiveDraftOverlay] = useState<LiveDraftStateReport | null>(null);
  const [draftOverlayVersion, setDraftOverlayVersion] = useState(0);
  const [inspectedReadonlyProp, setInspectedReadonlyProp] =
    useState<InspectedReadonlyProperty | null>(null);
  const [pendingPropertyTarget, setPendingPropertyTarget] =
    useState<PendingPropertyTarget | null>(null);
  const [focusedBusinessPropertyId, setFocusedBusinessPropertyId] = useState<string | null>(null);
  const propertyTargetSeqRef = useRef(0);

  // 成员或授权代次变化时立即清理其他身份/代次的内存缓存、向导暂存与在途建议请求
  useEffect(() => {
    pruneOtherAuthScopes(session.member.id, session.authzGeneration);
    pruneOtherMappingAuthScopes(session.member.id, session.authzGeneration);
    abortOtherAuthProposalFlights(session.member.id, session.authzGeneration);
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

  // 优先推荐当前改动单的主域（若可写），其次首个可写具体域
  const recommendedWritableDomain = useMemo<SessionDomain | null>(() => {
    if (activeChangeMainDomainId) {
      const matched = writableDomains.find((domain) => domain.id === activeChangeMainDomainId);
      if (matched) {
        return matched;
      }
    }
    return writableDomains.find((domain) => !domain.isPublic) ?? writableDomains[0] ?? null;
  }, [activeChangeMainDomainId, writableDomains]);

  // 严格按服务端核验后的改动单状态决定列表数据源，绝不展示旧单或无权单内容
  const { listMode, verifiedChangeId, blockedListState } = useMemo<{
    listMode: ObjectListMode;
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
        listMode: 'workspace',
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
          listMode: 'workspace',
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

  // 作用域切换（切人、撤权、切域、切单或发布号变化）时先彻底隔离旧编辑会话并还原新作用域选中项；若本次导航携带 ?select= 则交由下方深链效应接管
  const prevScopeKeyRef = useRef<string>(scopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    setEditTarget(null);
    setActiveEditorSession(null);
    setLiveDraftOverlay(null);
    setInspectedReadonlyProp(null);
    setPendingPropertyTarget(null);
    setFocusedBusinessPropertyId(null);
    setMappingWizardTarget(null);
    setInspector(null);

    if (!urlSelectParam) {
      const continuation = draftContinuationRef.current;
      if (
        continuation?.targetChangeId &&
        continuation.memberId === session.member.id &&
        continuation.authzGeneration === session.authzGeneration &&
        activeChangeRequestedId === continuation.targetChangeId
      ) {
        const targetId = continuation.captured.draft.stableId ?? continuation.captured.draft.editorKey;
        setSelectionState({ id: targetId, scopeKey });
        setViewState({ mode: 'detail', scopeKey });
        return;
      }
      if (continuation) {
        draftContinuationRef.current = null;
        setDraftContinuation(null);
      }

      const pendingEdit = pendingEditTargetRef.current;
      if (
        pendingEdit &&
        pendingEdit.memberId === session.member.id &&
        pendingEdit.authzGeneration === session.authzGeneration
      ) {
        pendingEditTargetRef.current = null;
        setEditTarget({ id: pendingEdit.objectId, scopeKey });
        setSelectionState({ id: pendingEdit.objectId, scopeKey });
        setViewState({ mode: 'detail', scopeKey });
      } else {
        pendingEditTargetRef.current = null;
        const restored = getScopedListTaskState(scope);
        setSelectionState({ id: restored?.selectedId ?? null, scopeKey });
        setViewState({
          mode: resolveRestoredViewMode(restored, false),
          scopeKey,
        });
      }
    }
  }, [
    scope,
    scopeKey,
    activeChangeRequestedId,
    session.member.id,
    session.authzGeneration,
    setInspector,
    urlSelectParam,
  ]);

  // 消费来自全局搜索、替代项跳转或站内提醒的 ?select= / ?property= 定位参数，应用后从 URL 清除避免影响后续切项
  useEffect(() => {
    if (!urlSelectParam && !urlPropertyParam) {
      return;
    }
    const isSwitchingObject = Boolean(urlSelectParam && urlSelectParam !== selectedId);
    if (urlSelectParam && (isSwitchingObject || !urlPropertyParam)) {
      setInspectedReadonlyProp(null);
      setFocusedBusinessPropertyId(null);
      setMappingWizardTarget(null);
      setActiveEditorSession(null);
      setLiveDraftOverlay(null);
      setInspector(null);
      setEditTarget(editKeys && activeChangeRequestedId ? { id: urlSelectParam, scopeKey, keys: true } : null);
      setSelectionState({ id: urlSelectParam, scopeKey });
      setViewState({ mode: 'detail', scopeKey });
    } else if (urlSelectParam) {
      setViewState({ mode: 'detail', scopeKey });
    }

    const targetObjectId = urlSelectParam || selectedId;
    if (urlPropertyParam && targetObjectId) {
      propertyTargetSeqRef.current += 1;
      setPendingPropertyTarget({
        objectId: targetObjectId,
        propertyId: urlPropertyParam,
        scopeKey,
        requestKey: propertyTargetSeqRef.current,
      });
    } else if (urlSelectParam) {
      setPendingPropertyTarget(null);
    }

    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('select');
        next.delete('property');
        if (editKeys) next.delete('edit');
        if (createManual) next.delete('create');
        return next;
      },
      { replace: true },
    );
  }, [urlSelectParam, urlPropertyParam, selectedId, scopeKey, setInspector, setSearchParams, editKeys, createManual, activeChangeRequestedId]);

  const canPreEditActiveSession = Boolean(
    activeEditorSession &&
      shouldAllowPreDraftEditing({
        activeChangeStatus,
        canOpenChange,
        canEditTargetDomain: canEditDefinitionsForDomainId(
          session,
          activeEditorSession.initialDraft.domainId,
        ),
      }),
  );

  // 若失去当前改动单写权限（例如转交、放弃或权限刷新），立即关闭可写编辑会话与映射向导回到权威状态
  useEffect(() => {
    if (!hasWritableChange) {
      if (activeEditorSession && !canPreEditActiveSession) {
        setActiveEditorSession(null);
        setLiveDraftOverlay(null);
        setInspector(null);
      }
      if (mappingWizardTarget && (activeChangeStatus !== 'none' || mappingWizardTarget.mode !== 'create')) {
        setMappingWizardTarget(null);
      }
    }
  }, [
    hasWritableChange,
    activeEditorSession,
    canPreEditActiveSession,
    mappingWizardTarget,
    activeChangeStatus,
    setInspector,
  ]);

  // 预编辑首次产生真实修改或映射/移除动作并接通工作草稿后，完整恢复实时输入、步骤与后续动作
  useEffect(() => {
    if (!draftContinuation || !draftContinuation.targetChangeId) {
      return;
    }
    if (
      draftContinuation.memberId !== session.member.id ||
      draftContinuation.authzGeneration !== session.authzGeneration
    ) {
      draftContinuationRef.current = null;
      setDraftContinuation(null);
      return;
    }
    // 选单回调后地址栏 ?change= 尚未提交前 activeChangeStatus 仍短暂为 none，继续等待直至 loading/ready
    if (
      activeChangeStatus === 'loading' ||
      (activeChangeStatus === 'none' && activeChangeRequestedId === null)
    ) {
      return;
    }
    if (
      activeChangeStatus !== 'ready' ||
      !writableChange ||
      writableChange.id !== draftContinuation.targetChangeId
    ) {
      draftContinuationRef.current = null;
      setDraftContinuation(null);
      return;
    }

    const { captured, action } = draftContinuation;
    draftContinuationRef.current = null;
    setDraftContinuation(null);
    if (!canEditDefinitionsForDomainId(session, captured.draft.domainId)) {
      return;
    }

    const shouldResumeSave =
      action === 'save' || captured.hasUnsavedChanges || captured.draft.stableId === null;
    const preserved: PreservedObjectDraftEntry | null = shouldResumeSave
      ? {
          draft: captured.draft,
          localVersion: 1,
          confirmedVersion: 0,
          status: 'dirty',
          activeFindings: captured.activeFindings,
          pendingSavePlan: null,
          settledPendingOutcome: null,
          failedRetryPlan: null,
          lastError: null,
          conflictActive: false,
          selectedPropertyRowKey: captured.selectedPropertyRowKey,
        }
      : null;

    editorSessionRevRef.current += 1;
    const targetSelectionId = captured.draft.stableId ?? captured.draft.editorKey;
    setSelectionState({ id: targetSelectionId, scopeKey });
    setViewState({ mode: 'detail', scopeKey });
    setActiveEditorSession({
      editorKey: captured.draft.editorKey,
      sessionRevision: editorSessionRevRef.current,
      stableId: captured.draft.stableId,
      initialDraft: captured.draft,
      initialFindings: captured.activeFindings,
      preservedEntry: preserved,
      autoFocusName: false,
      scopeKey,
      initialStep: captured.step,
      initialActiveTab: captured.activeTab,
      initialMoreSettingsOpen: captured.moreSettingsOpen,
      initialPublishDetailsOpen: captured.publishDetailsOpen,
      initialOpenRemoveDialog: action === 'remove',
      initialApiNameTouched: captured.apiNameTouched,
    });
    if (action === 'mapping-attach' || action === 'mapping-edit') {
      setMappingWizardTarget({
        mode: action === 'mapping-attach' ? 'attach' : 'edit',
        domainId: captured.draft.domainId,
        existingDraft: captured.draft,
        scopeKey,
      });
    }
  }, [
    draftContinuation,
    session,
    activeChangeStatus,
    activeChangeRequestedId,
    writableChange,
    scopeKey,
  ]);

  const openNewObjectEditor = useCallback(
    (targetDomainId: string) => {
      const freshDraft = createEmptyObjectDraft(targetDomainId);
      setInspectedReadonlyProp(null);
      setPendingPropertyTarget(null);
      setFocusedBusinessPropertyId(null);
      setInspector(null);
      setSelectionState({ id: freshDraft.editorKey, scopeKey });
      setActiveEditorSession({
        editorKey: freshDraft.editorKey,
        sessionRevision: 0,
        stableId: null,
        initialDraft: freshDraft,
        initialFindings: [],
        preservedEntry: null,
        autoFocusName: true,
        scopeKey,
      });
      setViewState({ mode: 'detail', scopeKey });
    },
    [scopeKey, setInspector],
  );

  const openFromTableWizard = useCallback(
    (targetDomainId: string, preselectedTable?: DataTableDetailRecord) => {
      setMappingWizardTarget({
        mode: 'create',
        domainId: targetDomainId,
        existingDraft: null,
        scopeKey,
        preselectedTable,
      });
    },
    [scopeKey],
  );

  const handleReadyPreselectedWizard = useCallback(
    (target: ReadyPreselectedWizardTarget) => {
      setMappingWizardTarget({
        mode: 'create',
        domainId: target.domainId,
        existingDraft: null,
        scopeKey,
        preselectedTable: target.preselectedTable,
        returnToDataAssets: target.returnToDataAssets,
        arrivalChangeSetId: target.arrivalChangeSetId,
      });
    },
    [scopeKey],
  );

  const requestCreateWithHandoffRef = useRef<(handoff: ActiveTableHandoff) => void>(() => {});

  const {
    isActive: isHandoffActive,
    startVerification: startTableVerification,
    showBlocked: showHandoffBlocked,
    returnToDataAssets,
    renderHandoffDialog,
  } = usePreselectedTableHandoff({
    scope,
    queryScope,
    selectedDomainValue,
    currentChangeSetId: activeChangeRequestedId,
    hasWritableChange,
    onHandoffArrived: (handoff) => requestCreateWithHandoffRef.current(handoff),
    onReadyToOpenWizard: handleReadyPreselectedWizard,
  });

  const isHandoffBusyRef = useRef(false);
  isHandoffBusyRef.current = Boolean(
    isHandoffActive || pendingCreateIntent?.handoff || domainPickerState?.handoff,
  );

  const launchCreateFlow = useCallback(
    (
      kind: CreateEntryKind,
      targetDomainId: string,
      handoff?: ActiveTableHandoff | null,
    ) => {
      if (handoff) {
        startTableVerification(handoff, targetDomainId);
        return;
      }
      if (kind === 'from-table') {
        openFromTableWizard(targetDomainId);
      } else {
        openNewObjectEditor(targetDomainId);
      }
    },
    [openFromTableWizard, openNewObjectEditor, startTableVerification],
  );

  // 统一执行原地选单/建单或显式切域后的新建与预选表衔接，严格核对身份与授权代次
  useEffect(() => {
    if (!pendingCreateIntent) {
      return;
    }
    const intentHandoff = pendingCreateIntent.handoff ?? null;
    if (pendingCreateIntent.memberId !== session.member.id) {
      setPendingCreateIntent(null);
      return;
    }
    if (pendingCreateIntent.authzGeneration !== session.authzGeneration) {
      setPendingCreateIntent(null);
      setChangePickerOpen(false);
      setCreateChangeOpen(false);
      if (intentHandoff) {
        showHandoffBlocked(
          intentHandoff,
          '权限已更新',
          '当前权限已更新，请返回数据资产重新核对表状态后再创建对象。',
        );
      }
      return;
    }
    if (activeChangeStatus === 'loading') {
      return;
    }
    if (pendingCreateIntent.waitingForChange) {
      if (!hasWritableChange) {
        if (!canOpenChange) {
          setPendingCreateIntent(null);
          if (intentHandoff) {
            showHandoffBlocked(
              intentHandoff,
              '无法从此表新建对象',
              '当前改动单不可编辑，且当前账号没有新建改动单权限。',
            );
          }
          return;
        }
        if (!pendingCreateIntent.changePickerPrompted) {
          setPendingCreateIntent({ ...pendingCreateIntent, changePickerPrompted: true });
          setChangePickerOpen(true);
        }
        return;
      }
      const targetId = pendingCreateIntent.targetDomainId;
      const intentKind = pendingCreateIntent.kind;
      if (targetId) {
        if (activeDomainId === targetId && canEditActiveDomain) {
          setPendingCreateIntent(null);
          if (pendingCreateIntent.selectedTable) {
            openFromTableWizard(targetId, pendingCreateIntent.selectedTable);
          } else {
            launchCreateFlow(intentKind, targetId, intentHandoff);
          }
        }
        return;
      }
      if (activeDomainId && canEditActiveDomain) {
        setPendingCreateIntent(null);
        launchCreateFlow(intentKind, activeDomainId, intentHandoff);
        return;
      }
      setPendingCreateIntent(null);
      if (writableDomains.length === 0) {
        if (intentHandoff) {
          showHandoffBlocked(
            intentHandoff,
            '无法从此表新建对象',
            '当前账号缺少可写分组，无法新建对象类型。',
          );
        }
        return;
      }
      setDomainPickerState({
        reason: isAllDomainsSelected || !activeDomainId ? 'all-domains' : 'readonly-domain',
        kind: intentKind,
        handoff: intentHandoff,
      });
      return;
    }

    const deferChangeCreation =
      !intentHandoff &&
      activeChangeStatus === 'none' &&
      canOpenChange &&
      (pendingCreateIntent.kind === 'from-table' || pendingCreateIntent.kind === 'manual');
    if (pendingCreateIntent.targetDomainId && !hasWritableChange && !deferChangeCreation) {
      setPendingCreateIntent({
        ...pendingCreateIntent,
        waitingForChange: true,
        changePickerPrompted: false,
      });
      return;
    }

    if (
      pendingCreateIntent.targetDomainId &&
      (hasWritableChange || deferChangeCreation) &&
      activeDomainId === pendingCreateIntent.targetDomainId &&
      canEditActiveDomain
    ) {
      const targetId = pendingCreateIntent.targetDomainId;
      const intentKind = pendingCreateIntent.kind;
      setPendingCreateIntent(null);
      launchCreateFlow(intentKind, targetId, intentHandoff);
    }
  }, [
    pendingCreateIntent,
    session.member.id,
    session.authzGeneration,
    activeChangeStatus,
    hasWritableChange,
    canOpenChange,
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    writableDomains.length,
    launchCreateFlow,
    openFromTableWizard,
    showHandoffBlocked,
  ]);

  // 选域弹窗打开期间若成员或授权代次变化，立即关闭弹窗并按权限变化收口
  useEffect(() => {
    const pickerHandoff = domainPickerState?.handoff;
    if (!pickerHandoff) {
      return;
    }
    if (pickerHandoff.payload.memberId !== session.member.id) {
      setDomainPickerState(null);
      return;
    }
    if (pickerHandoff.payload.authzGeneration !== session.authzGeneration) {
      setDomainPickerState(null);
      showHandoffBlocked(
        pickerHandoff,
        '权限已更新',
        '当前权限已更新，请返回数据资产重新核对表状态后再创建对象。',
      );
    }
  }, [domainPickerState, showHandoffBlocked, session.authzGeneration, session.member.id]);

  const handleRequestCreate = useCallback(
    (kind: CreateEntryKind = 'manual', handoff?: ActiveTableHandoff | null) => {
      if (!handoff && isHandoffBusyRef.current) {
        return;
      }
      if (!canShowCreateEntry) {
        if (handoff) {
          showHandoffBlocked(
            handoff,
            '无法从此表新建对象',
            '当前账号缺少可写分组或改动单权限，无法新建对象类型。',
          );
        }
        return;
      }
      if (activeChangeStatus === 'loading') {
        setPendingCreateIntent({
          memberId: session.member.id,
          authzGeneration: session.authzGeneration,
          kind,
          targetDomainId: activeDomainId && canEditActiveDomain ? activeDomainId : null,
          waitingForChange: true,
          changePickerPrompted: false,
          handoff: handoff ?? null,
        });
        return;
      }
      // 仅浏览选表或打开空白手动定义时延后建单，真正选定来源或首次修改后再申请工作草稿。
      const deferChangeCreation =
        !handoff &&
        activeChangeStatus === 'none' &&
        canOpenChange &&
        (kind === 'from-table' || kind === 'manual');
      if (!hasWritableChange && !deferChangeCreation) {
        if (!canOpenChange) {
          if (handoff) {
            showHandoffBlocked(
              handoff,
              '无法从此表新建对象',
              '当前改动单不可编辑，且当前账号没有新建改动单权限。',
            );
          }
          return;
        }
        setPendingCreateIntent({
          memberId: session.member.id,
          authzGeneration: session.authzGeneration,
          kind,
          targetDomainId: activeDomainId && canEditActiveDomain ? activeDomainId : null,
          waitingForChange: true,
          changePickerPrompted: true,
          handoff: handoff ?? null,
        });
        setChangePickerOpen(true);
        return;
      }
      if (activeDomainId && canEditActiveDomain) {
        launchCreateFlow(kind, activeDomainId, handoff);
        return;
      }
      setDomainPickerState({
        reason: isAllDomainsSelected || !activeDomainId ? 'all-domains' : 'readonly-domain',
        kind,
        handoff: handoff ?? null,
      });
    },
    [
      canShowCreateEntry,
      activeChangeStatus,
      hasWritableChange,
      canOpenChange,
      session.member.id,
      session.authzGeneration,
      activeDomainId,
      canEditActiveDomain,
      isAllDomainsSelected,
      launchCreateFlow,
      showHandoffBlocked,
    ],
  );

  requestCreateWithHandoffRef.current = (handoff) => {
    handleRequestCreate('from-table', handoff);
  };

  // 外部建模页只允许在已核实的可写草稿里直接进入新建，不因打开地址自动建单。
  useEffect(() => {
    if (!createManual || urlSelectParam || activeChangeStatus === 'loading') return;
    setSearchParams((old) => {
      const next = new URLSearchParams(old);
      next.delete('create');
      return next;
    }, { replace: true });
    if (hasWritableChange && activeDomainId && canEditActiveDomain) openNewObjectEditor(activeDomainId);
  }, [createManual, urlSelectParam, activeChangeStatus, setSearchParams, hasWritableChange, activeDomainId,
    canEditActiveDomain, openNewObjectEditor]);

  const handleRequestCreateRef = useRef(handleRequestCreate);
  handleRequestCreateRef.current = handleRequestCreate;

  const handleOpenMappingFromEditor = useCallback(
    (mode: 'attach' | 'edit', currentDraft: EditableObjectDraft) => {
      if (!hasWritableChange || isHandoffBusyRef.current) {
        return;
      }
      setMappingWizardTarget({
        mode,
        domainId: currentDraft.domainId,
        existingDraft: currentDraft,
        scopeKey,
      });
    },
    [hasWritableChange, scopeKey],
  );

  const list = useObjectTypeList({
    scope,
    queryScope,
    activeDomainId,
    listMode,
    verifiedChangeId,
    selectedId,
    selectedIdScopeKey: selectionState.scopeKey,
    viewMode,
    viewScopeKey: viewState.scopeKey,
    activeDraftOverlay: liveDraftOverlay,
    draftOverlayVersion,
  });

  // 空白列表时用单一全页空态与唯一主入口，避免页头重复“新建对象类型”
  const isWholePageEmpty =
    viewMode === 'list' &&
    !blockedListState &&
    !list.error &&
    !list.isLoading &&
    !list.appliedSearch &&
    list.labelFilter === ALL_LABELS_FILTER &&
    list.rows.length === 0 &&
    !activeEditorSession;

  const showHeaderCreateButton = viewMode === 'list' && canShowCreateEntry && !isWholePageEmpty;
  const createFromTableLabel = '从数据表创建';
  const createButtonLabel = '先定义对象';

  const editorOwnsSelectedId = Boolean(
    activeEditorSession &&
      activeEditorSession.scopeKey === scopeKey &&
      (activeEditorSession.editorKey === selectedId ||
        (activeEditorSession.stableId !== null && activeEditorSession.stableId === selectedId) ||
        getSettledReceiptId(activeEditorSession.preservedEntry) === selectedId),
  );

  const selectedPreservedEntry = useMemo(() => {
    void draftOverlayVersion;
    if (!selectedId) {
      return null;
    }
    return getScopedDraftEntry(scope, selectedId);
  }, [scope, selectedId, draftOverlayVersion]);

  const isSelectedUnsavedNew = Boolean(
    selectedPreservedEntry &&
      selectedPreservedEntry.draft.stableId === null &&
      selectedPreservedEntry.settledPendingOutcome?.kind !== 'succeeded',
  );

  // 同作用域存在本地未保存/未决草稿且当前可写时，直接恢复编辑会话（含原未决保存计划）
  useEffect(() => {
    if (
      viewMode !== 'detail' ||
      !selectedId ||
      editorOwnsSelectedId ||
      !hasWritableChange ||
      !selectedPreservedEntry
    ) {
      return;
    }
    if (!canEditDefinitionsForDomainId(session, selectedPreservedEntry.draft.domainId)) {
      return;
    }
    setActiveEditorSession({
      editorKey: selectedPreservedEntry.draft.editorKey,
      sessionRevision: 0,
      stableId: selectedPreservedEntry.draft.stableId,
      initialDraft: selectedPreservedEntry.draft,
      initialFindings: selectedPreservedEntry.activeFindings,
      preservedEntry: selectedPreservedEntry,
      autoFocusName: false,
      scopeKey,
    });
  }, [
    viewMode,
    selectedId,
    editorOwnsSelectedId,
    hasWritableChange,
    selectedPreservedEntry,
    session,
    scopeKey,
  ]);

  const shouldFetchDetail = Boolean(
    viewMode === 'detail' &&
      selectedId &&
      !editorOwnsSelectedId &&
      !draftContinuation?.targetChangeId &&
      !isSelectedUnsavedNew &&
      !selectedPreservedEntry &&
      listMode !== 'disabled',
  );

  const detailChangeParam = listMode === 'workspace' ? verifiedChangeId : null;
  const clearReadonlyPropInspector = useCallback(() => {
    setInspectedReadonlyProp(null);
  }, []);

  const detailLinks = useObjectDetailLinks({
    scope,
    currentObjectId: selectedId,
    changeId: detailChangeParam,
    writableDomains,
    recommendedWritableDomain,
    canOpenChange,
    canShowCreateEntry,
    renderCreateChangeDialog,
    onClearOtherInspector: clearReadonlyPropInspector,
  });
  const {
    closeLinkInspector,
    inspectLink,
    inspectedLinkId,
    requestCreateLinkForObject,
    renderDialogs: renderLinkDialogs,
  } = detailLinks;

  const detailQueryKey = useMemo(
    () =>
      selectedId
        ? buildDefinitionDetailQueryKey(queryScope, selectedId, detailChangeParam, {
            domainScope: selectedDomainValue,
          })
        : (['definitions:detail:idle', scopeKey] as const),
    [queryScope, selectedDomainValue, selectedId, detailChangeParam, scopeKey],
  );

  const detailQuery = useQuery<DefinitionDetailRecord>({
    queryKey: detailQueryKey,
    enabled: shouldFetchDetail,
    staleTime: 0,
    gcTime: 0,
    queryFn: ({ signal }) => {
      if (!selectedId) {
        return Promise.reject(new Error('缺少目标对象类型标识。'));
      }
      return getDefinition(requestClient, selectedId, {
        change: detailChangeParam,
        signal,
      });
    },
  });

  const currentHealthEditKey =
    healthContext && !reviewFilter?.readOnly
      ? `${scopeKey}|${healthContext.healthFix.definitionId}|${healthFocusNonce}`
      : null;

  const wantsHealthAutoEdit = Boolean(
    currentHealthEditKey &&
      currentHealthEditKey !== dismissedHealthEditKey &&
      healthContext?.healthFix.definitionId === selectedId,
  );

  const wantsEditor = Boolean(
    selectedId &&
      ((editTarget?.scopeKey === scopeKey && editTarget.id === selectedId) || wantsHealthAutoEdit),
  );

  // 仅在主动编辑或从健康检查进入修复时移交给编辑会话。普通浏览不启动草稿，已发布态允许预编辑延后建单。
  useEffect(() => {
    if (
      !wantsEditor ||
      !shouldFetchDetail ||
      editorOwnsSelectedId ||
      !detailQuery.data ||
      detailQuery.isFetching
    ) {
      return;
    }
    const loadedDoc = detailQuery.data.data.document;
    if (!loadedDoc.stableId || loadedDoc.stableId !== selectedId) {
      return;
    }
    const canEditTargetDomain = canEditDefinitionsForDomainId(session, loadedDoc.domainId);
    if (!canEditTargetDomain) {
      return;
    }
    const canOpenInWritableChange = hasWritableChange && activeChangeStatus === 'ready';
    const canOpenInPreDraft = shouldAllowPreDraftEditing({
      activeChangeStatus,
      canOpenChange,
      canEditTargetDomain,
    });
    if (!canOpenInWritableChange && !canOpenInPreDraft) {
      return;
    }
    const existingPreserved = canOpenInWritableChange
      ? getScopedDraftEntry(scope, loadedDoc.stableId)
      : null;
    const initialDraft =
      existingPreserved?.draft ??
      draftFromDefinitionDetail(detailQuery.data.data, detailQuery.data.etag);
    const initialFindings = existingPreserved
      ? existingPreserved.activeFindings
      : anchorDraftFindings(
          detailQuery.data.data.findings,
          initialDraft,
          initialDraft.properties.map((p) => p.rowKey),
        );
    setActiveEditorSession({
      editorKey: initialDraft.editorKey,
      sessionRevision: 0,
      stableId: loadedDoc.stableId,
      initialDraft,
      initialFindings,
      preservedEntry: existingPreserved,
      autoFocusName: false,
      scopeKey,
    });
  }, [
    wantsEditor,
    shouldFetchDetail,
    editorOwnsSelectedId,
    hasWritableChange,
    activeChangeStatus,
    canOpenChange,
    detailQuery.data,
    detailQuery.isFetching,
    selectedId,
    session,
    scope,
    scopeKey,
  ]);

  // 挂载只读建模视图下的属性检查抽屉
  useEffect(() => {
    if (editorOwnsSelectedId) {
      return;
    }
    if (!inspectedReadonlyProp) {
      if (hadReadonlyInspectorRef.current) {
        hadReadonlyInspectorRef.current = false;
        setInspector(null);
      }
      return;
    }
    hadReadonlyInspectorRef.current = true;
    setInspector({
      open: true,
      title: '属性详情',
      description:
        inspectedReadonlyProp.property.name?.trim() ||
        inspectedReadonlyProp.property.apiName?.trim() ||
        '未命名属性',
      mode: 'pinned',
      modal: false,
      onOpenChange: (nextOpen) => {
        if (!nextOpen) {
          setInspectedReadonlyProp(null);
        }
      },
      content: (
        <ReadonlyPropertyDrawer
          property={inspectedReadonlyProp.property}
          allProperties={inspectedReadonlyProp.allProperties}
          tableSource={inspectedReadonlyProp.tableSource}
          isPrimaryKey={inspectedReadonlyProp.isPrimaryKey}
          isTitle={inspectedReadonlyProp.isTitle}
          isPlantProperty={inspectedReadonlyProp.isPlantProperty}
          onSelectPropertyByStableId={(targetStableId) => {
            const targetIndex = inspectedReadonlyProp.allProperties.findIndex(
              (item) => item.stableId === targetStableId,
            );
            const targetProp =
              targetIndex >= 0 ? inspectedReadonlyProp.allProperties[targetIndex] : undefined;
            const currentDoc = detailQuery.data?.data.document;
            if (!targetProp || !currentDoc) {
              return;
            }
            setInspectedReadonlyProp({
              key: targetProp.stableId ?? `ro-prop-${targetIndex}`,
              property: targetProp,
              allProperties: inspectedReadonlyProp.allProperties,
              tableSource: inspectedReadonlyProp.tableSource,
              isPrimaryKey: Boolean(
                currentDoc.primaryKey && targetProp.stableId === currentDoc.primaryKey,
              ),
              isTitle: Boolean(currentDoc.title && targetProp.stableId === currentDoc.title),
              isPlantProperty: Boolean(
                currentDoc.dataScope === 'plant' &&
                  currentDoc.plantPropertyId &&
                  targetProp.stableId === currentDoc.plantPropertyId,
              ),
            });
          }}
        />
      ),
    });
  }, [detailQuery.data, editorOwnsSelectedId, inspectedReadonlyProp, setInspector]);

  useEffect(() => {
    return () => {
      if (hadReadonlyInspectorRef.current) {
        hadReadonlyInspectorRef.current = false;
        setInspector(null);
      }
    };
  }, [setInspector]);

  const handleSelectRow = useCallback(
    (row: ObjectTypeListRow) => {
      if (
        activeEditorSession &&
        activeEditorSession.scopeKey === scopeKey &&
        (activeEditorSession.editorKey === row.id ||
          activeEditorSession.stableId === row.id ||
          getSettledReceiptId(activeEditorSession.preservedEntry) === row.id)
      ) {
        setViewState({ mode: 'detail', scopeKey });
        return;
      }

      setInspectedReadonlyProp(null);
      setPendingPropertyTarget(null);
      setFocusedBusinessPropertyId(null);
      closeLinkInspector();
      setInspector(null);
      setSelectionState({ id: row.id, scopeKey });
      setViewState({ mode: 'detail', scopeKey });

      const preserved = getScopedDraftEntry(scope, row.id);
      if (
        preserved &&
        hasWritableChange &&
        canEditDefinitionsForDomainId(session, preserved.draft.domainId)
      ) {
        setActiveEditorSession({
          editorKey: preserved.draft.editorKey,
          sessionRevision: 0,
          stableId: preserved.draft.stableId,
          initialDraft: preserved.draft,
          initialFindings: preserved.activeFindings,
          preservedEntry: preserved,
          autoFocusName: false,
          scopeKey,
        });
        return;
      }

      setActiveEditorSession(null);
      setLiveDraftOverlay(null);
    },
    [activeEditorSession, closeLinkInspector, scopeKey, scope, hasWritableChange, session, setInspector],
  );

  const completeBackToList = useCallback(() => {
    draftContinuationRef.current = null;
    setDraftContinuation(null);
    setEditTarget(null);
    setActiveEditorSession(null);
    setLiveDraftOverlay(null);
    setDraftOverlayVersion((previous) => previous + 1);
    setViewState({ mode: 'list', scopeKey });
    setInspectedReadonlyProp(null);
    setPendingPropertyTarget(null);
    setFocusedBusinessPropertyId(null);
    closeLinkInspector();
    setInspector(null);
    setRestoreListFocusTick((tick) => tick + 1);
  }, [closeLinkInspector, scopeKey, setInspector]);

  const handleBackToList = useCallback(() => {
    if (editorOwnsSelectedId && editorBridgeRef.current) {
      editorBridgeRef.current.requestExit('list');
      return;
    }
    completeBackToList();
  }, [completeBackToList, editorOwnsSelectedId]);

  const handleEditorExit = useCallback(
    (payload: {
      destination: EditorExitDestination;
      stableId: string | null;
      discardedLocal: boolean;
    }) => {
      draftContinuationRef.current = null;
      setDraftContinuation(null);
      if (currentHealthEditKey) {
        setDismissedHealthEditKey(currentHealthEditKey);
      }
      if (payload.destination === 'list' || !payload.stableId) {
        if (!payload.stableId) {
          setSelectionState({ id: null, scopeKey });
        }
        completeBackToList();
        return;
      }
      setEditTarget(null);
      setActiveEditorSession(null);
      setLiveDraftOverlay(null);
      setInspectedReadonlyProp(null);
      setPendingPropertyTarget(null);
      setFocusedBusinessPropertyId(null);
      setSelectionState({ id: payload.stableId, scopeKey });
      setViewState({ mode: 'detail', scopeKey });
      setDraftOverlayVersion((version) => version + 1);
      closeLinkInspector();
      setInspector(null);
    },
    [closeLinkInspector, completeBackToList, currentHealthEditKey, scopeKey, setInspector],
  );

  const handleRequireWritableChangeFromEditor = useCallback(
    (action: EditorDraftRequireAction) => {
      if (hasWritableChange || !canOpenChange) {
        return;
      }
      const captured = editorBridgeRef.current?.captureLiveState();
      if (!captured) {
        return;
      }
      const nextContinuation: DraftContinuationState = {
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        action,
        captured,
        targetChangeId: null,
      };
      draftContinuationRef.current = nextContinuation;
      setPendingCreateIntent(null);
      setDraftContinuation(nextContinuation);
      setChangePickerOpen(true);
    },
    [hasWritableChange, canOpenChange, session.member.id, session.authzGeneration],
  );

  const handleDraftSaved = useCallback(
    (payload: {
      summary: DefinitionSummary;
      receipt: ObjectDraftReceipt;
      etag: string;
      wasNew: boolean;
      editorKey: string;
    }) => {
      patchDefinitionsListCache(
        queryClient,
        queryScope,
        payload.receipt.changeId,
        payload.summary,
        payload.receipt.changeRevision,
        selectedDomainValue,
      );

      if (payload.wasNew) {
        setSelectionState((prev) =>
          prev.scopeKey === scopeKey ? { id: payload.receipt.id, scopeKey } : prev,
        );
        setActiveEditorSession((prev) =>
          prev && prev.editorKey === payload.editorKey
            ? {
                ...prev,
                stableId: payload.receipt.id,
              }
            : prev,
        );
      }
      setHealthEditMutated(true);
      setDraftOverlayVersion((v) => v + 1);
    },
    [queryClient, queryScope, selectedDomainValue, scopeKey],
  );

  const handleLiveDraftChange = useCallback((report: LiveDraftStateReport) => {
    setLiveDraftOverlay(report);
  }, []);

  const handleLocalDraftMutated = useCallback(() => {
    setDraftOverlayVersion((v) => v + 1);
  }, []);

  const refetchObjectList = list.refetch;
  const handleObjectRemovedOrWithdrawn = useCallback(
    (payload: { stableId: string; kind: 'removed' | 'withdrawn'; wasPublished: boolean }) => {
      setEditTarget(null);
      setActiveEditorSession(null);
      setLiveDraftOverlay(null);
      setInspectedReadonlyProp(null);
      setPendingPropertyTarget(null);
      setFocusedBusinessPropertyId(null);
      closeLinkInspector();
      setInspector(null);

      if (payload.kind === 'removed' || !payload.wasPublished) {
        setSelectionState({ id: null, scopeKey });
        setViewState({ mode: 'list', scopeKey });
      } else {
        setSelectionState({ id: payload.stableId, scopeKey });
      }
      setHealthEditMutated(true);
      setDraftOverlayVersion((v) => v + 1);
      void refetchObjectList();
    },
    [closeLinkInspector, refetchObjectList, scopeKey, setInspector],
  );

  const handleMappingCommitted = useCallback(
    (payload: MappingWizardCommitPayload) => {
      setMappingWizardTarget(null);
      patchDefinitionsListCache(
        queryClient,
        queryScope,
        payload.receipt.changeId,
        payload.summary,
        payload.receipt.changeRevision,
        selectedDomainValue,
      );

      if (payload.wasNew) {
        migrateScopedDraftKey(scope, payload.editorKey, payload.receipt.id);
      }
      if (payload.hasPendingEditsAfterCommit) {
        setScopedDraftEntry(scope, payload.receipt.id, {
          draft: payload.draft,
          localVersion: 2,
          confirmedVersion: 1,
          status: 'dirty',
          activeFindings: payload.activeFindings,
          pendingSavePlan: null,
          settledPendingOutcome: null,
          failedRetryPlan: null,
          lastError: null,
          conflictActive: false,
          selectedPropertyRowKey: null,
        });
      } else {
        setScopedDraftEntry(scope, payload.receipt.id, null);
        setScopedDraftEntry(scope, payload.editorKey, null);
      }

      const restoredAfterCommit = payload.hasPendingEditsAfterCommit
        ? getScopedDraftEntry(scope, payload.receipt.id)
        : null;

      editorSessionRevRef.current += 1;
      setInspectedReadonlyProp(null);
      setInspector(null);
      setLiveDraftOverlay(null);
      setSelectionState({ id: payload.receipt.id, scopeKey });
      setActiveEditorSession({
        editorKey: payload.editorKey,
        sessionRevision: editorSessionRevRef.current,
        stableId: payload.receipt.id,
        initialDraft: payload.draft,
        initialFindings: payload.activeFindings,
        preservedEntry: restoredAfterCommit,
        autoFocusName: false,
        scopeKey,
      });
      setViewState({ mode: 'detail', scopeKey });
      setHealthEditMutated(true);
      setDraftOverlayVersion((v) => v + 1);
    },
    [queryClient, queryScope, scope, scopeKey, selectedDomainValue, setInspector],
  );

  const handleSelectChangeFromDialog = useCallback(
    (change: ChangeSet) => {
      pickerActionTakenRef.current = true;
      const pendingDraft = draftContinuationRef.current;
      if (
        pendingDraft &&
        pendingDraft.memberId === session.member.id &&
        pendingDraft.authzGeneration === session.authzGeneration
      ) {
        const latestCaptured =
          editorBridgeRef.current?.captureLiveState() ?? pendingDraft.captured;
        const nextContinuation: DraftContinuationState = {
          ...pendingDraft,
          captured: latestCaptured,
          targetChangeId: change.id,
        };
        draftContinuationRef.current = nextContinuation;
        setDraftContinuation(nextContinuation);
      }
      selectChangeIfScopeCurrent(change.id, activeChangeScopeKey);
    },
    [
      selectChangeIfScopeCurrent,
      activeChangeScopeKey,
      session.member.id,
      session.authzGeneration,
    ],
  );

  const canReadModelingForRowDomain = useCallback(
    (domainId: string) => canReadModelingForDomainId(session, domainId),
    [session],
  );

  const detailErrorProblem = useMemo(() => {
    if (!detailQuery.error || isAbortOrStaleError(detailQuery.error)) {
      return null;
    }
    if (detailQuery.error instanceof ApiProblemError) {
      return detailQuery.error.problem;
    }
    return parseProblem(null);
  }, [detailQuery.error]);

  // 页头已显示当前域与改动单，日常可写态不堆叠重复横条；仅在只读域、未选单或异常单时给出一句明确动作提示
  const actionBanner = useMemo(() => {
    if (!hasModelingChrome || activeChangeStatus === 'loading') {
      return null;
    }

    const isReadonlyDomainWithWritable =
      Boolean(activeDomainId && !canEditActiveDomain && recommendedWritableDomain);

    // 1. 当前具体分组只读（如公共分组）且用户有可写分组：明确告知只读并提供显式切换动作
    if (isReadonlyDomainWithWritable && recommendedWritableDomain) {
      const targetName = recommendedWritableDomain.name;
      return (
        <div className={styles.noticeStrip} role="status" data-testid="object-types-context-strip">
          <span className={styles.noticeText}>
            当前分组「{activeDomainName}」为只读，无法在此新建或修改。
          </span>
          <div className={styles.noticeActions}>
            <Button
              size="sm"
              kind="secondary"
              data-testid="object-types-switch-writable-domain"
              onClick={() => selectDomain(recommendedWritableDomain.id)}
            >
              切换到「{targetName}」
            </Button>
          </div>
        </div>
      );
    }

    // 2. 正常可写或未选改动单发布视图：直接提供新建/编辑入口，不再堆叠前置提示横条
    if (hasWritableChange || activeChangeStatus === 'none') {
      return null;
    }

    // 3. 当前改动单不可写或不可访问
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
        <div className={styles.noticeStrip} role="status" data-testid="object-types-context-strip">
          <span className={styles.noticeText}>{message}</span>
          <div className={styles.noticeActions}>
            {canOpenChange && (
              <Button
                size="sm"
                kind="secondary"
                data-testid="object-types-select-change"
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

  const activeEditorObjectId = activeEditorSession
    ? (activeEditorSession.stableId ?? getSettledReceiptId(activeEditorSession.preservedEntry))
    : null;

  // 仅对当前有效可见页的已发布对象类型（排除草稿、未保存项、过时占位页及受阻态）批量读取授权对象数
  const countsEnabled = !blockedListState && listMode !== 'disabled';
  const isListPageValid =
    countsEnabled && !list.isLoading && !list.isResultsStale && !list.error;
  const pagePublishedIds = useMemo(() => {
    if (!isListPageValid) {
      return [];
    }
    const ids: string[] = [];
    for (const row of list.rows) {
      if (
        row.stableId &&
        !row.isUnsavedNew &&
        !row.isDraftInChange &&
        !row.hasUnsavedChanges &&
        typeof row.summary.revision !== 'number'
      ) {
        ids.push(row.stableId);
      }
    }
    return ids;
  }, [isListPageValid, list.rows]);

  // 仅在只读详情已成功载入、确为已发布定义且不会立即移交编辑器时纳入补查，避免无效/无权/草稿 ID 触发请求
  const loadedReadonlyDetail =
    shouldFetchDetail && !detailQuery.isPending && !detailErrorProblem
      ? (detailQuery.data?.data ?? null)
      : null;
  const loadedDetailStableId = loadedReadonlyDetail?.document.stableId?.trim() || null;
  const willHandoffDetailToEditor = Boolean(
    wantsEditor &&
      loadedReadonlyDetail &&
      loadedDetailStableId &&
      !detailQuery.isFetching &&
      loadedDetailStableId === selectedId &&
      canEditDefinitionsForDomainId(session, loadedReadonlyDetail.document.domainId) &&
      ((hasWritableChange && activeChangeStatus === 'ready') ||
        shouldAllowPreDraftEditing({
          activeChangeStatus,
          canOpenChange,
          canEditTargetDomain: true,
        })),
  );

  const detailDoc = loadedReadonlyDetail?.document;
  const detailDomain = session.domains.find((domain) => domain.id === detailDoc?.domainId);
  const canEditDetail = Boolean(
    loadedDetailStableId && detailDoc &&
      canReadModelingForDomainId(session, detailDoc.domainId) &&
      canEditDefinitionsForDomainId(session, detailDoc.domainId) &&
      (hasWritableChange || canOpenChange),
  );
  const handleEditDetail = useCallback(() => {
    if (!canEditDetail || !loadedDetailStableId || !detailDoc) {
      return;
    }
    const inspectedPropId = inspectedReadonlyProp?.property.stableId?.trim() || null;
    closeLinkInspector();
    setInspectedReadonlyProp(null);
    setInspector(null);
    const canPreEdit = shouldAllowPreDraftEditing({
      activeChangeStatus,
      canOpenChange,
      canEditTargetDomain: canEditDefinitionsForDomainId(session, detailDoc.domainId),
    });
    if (hasWritableChange || canPreEdit) {
      if (inspectedPropId) {
        propertyTargetSeqRef.current += 1;
        setPendingPropertyTarget({
          objectId: loadedDetailStableId,
          propertyId: inspectedPropId,
          scopeKey,
          requestKey: propertyTargetSeqRef.current,
        });
      }
      setEditTarget({ scopeKey, id: loadedDetailStableId });
      return;
    }
    setPendingCreateIntent(null);
    pendingEditTargetRef.current = {
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      objectId: loadedDetailStableId,
    };
    setChangePickerOpen(true);
  }, [
    canEditDetail,
    loadedDetailStableId,
    detailDoc,
    inspectedReadonlyProp,
    closeLinkInspector,
    setInspector,
    activeChangeStatus,
    canOpenChange,
    hasWritableChange,
    scopeKey,
    session,
  ]);
  const showDetailTitle = viewMode === 'detail';
  const editingDraft = editorOwnsSelectedId ? activeEditorSession?.initialDraft : null;
  const detailDraft = typeof loadedReadonlyDetail?.revision === 'number';
  // 只读页的计数和实例入口共用同一次发布身份核对，编辑中或草稿详情不能进入实例。
  const detailPublishedId =
    countsEnabled && !editorOwnsSelectedId && !willHandoffDetailToEditor &&
    detailDoc?.kind === 'objectType' && loadedDetailStableId === selectedId && !detailDraft
      ? loadedDetailStableId
      : null;
  const detailExplorePath = detailPublishedId && detailDomain
    ? buildExplorePath(detailDomain.id, detailPublishedId)
    : null;
  const liveEditingName =
    editingDraft && liveDraftOverlay?.editorKey === activeEditorSession?.editorKey
      ? liveDraftOverlay?.summary.name
      : null;
  const detailName = editingDraft
    ? (editingDraft.stableId || liveDraftOverlay?.stableId
        ? liveEditingName || editingDraft.name.trim() || '编辑对象类型'
        : '新建对象类型')
    : detailDoc?.name?.trim() || '未命名对象类型';
  const detailIcon = editingDraft?.icon ?? detailDoc?.icon;
  const detailColor = editingDraft?.colorHue ?? detailDoc?.colorHue;
  const detailLoaded = Boolean(detailDoc || editingDraft);
  const showDraftMark = !editingDraft && detailDraft && detailDoc &&
    canReadModelingForDomainId(session, detailDoc.domainId);

  // 页头不直接依赖每次查询重建的详情对象，避免更新工作台时反复重绘。
  useEffect(() => {
    setHeaderSlots({
      title: showDetailTitle && detailLoaded ? detailName : '对象类型',
      titleSlot: showDetailTitle ? (
        <span className={styles.crumbs}>
          <button
            type="button"
            className={styles.crumbBack}
            onClick={handleBackToList}
            data-testid="object-detail-back"
            aria-label="返回对象类型列表"
          >
            对象类型
          </button>
          {detailLoaded && (
            <>
              <span className={styles.crumbDivider} aria-hidden="true">/</span>
              {!editorOwnsSelectedId && (
                <VisualMark domain={detailDomain} icon={detailIcon} colorHue={detailColor} size={26} />
              )}
              <span className={styles.detailName}>{detailName}</span>
              {showDraftMark && <StatusDot tone="info" label="草稿" />}
            </>
          )}
        </span>
      ) : undefined,
      primaryActionSlot: showHeaderCreateButton ? (
        <div className={styles.headerActionGroup}>
          <Button
            kind="primary"
            size="sm"
            icon={GData}
            data-testid="object-types-create-from-table"
            onClick={() => handleRequestCreateRef.current('from-table')}
          >
            {createFromTableLabel}
          </Button>
          <Button
            kind="secondary"
            size="sm"
            icon={IconPlus}
            data-testid="object-types-create-btn"
            onClick={() => handleRequestCreateRef.current('manual')}
          >
            {createButtonLabel}
          </Button>
        </div>
      ) : detailExplorePath || canEditDetail ? (
        <div className={styles.headerActionGroup}>
          {detailExplorePath && (
            <Button
              size="sm"
              kind="secondary"
              onClick={() => void navigate(detailExplorePath)}
            >
              查看对象
            </Button>
          )}
          {canEditDetail && (
            <Button size="sm" kind="secondary" data-testid="object-readonly-edit" onClick={handleEditDetail}>
              编辑
            </Button>
          )}
        </div>
      ) : undefined,
    });
    return () => {
      setHeaderSlots({});
    };
  }, [
    setHeaderSlots, showHeaderCreateButton, createFromTableLabel, createButtonLabel,
    showDetailTitle, editorOwnsSelectedId, detailLoaded, detailName, detailDomain, detailIcon, detailColor,
    showDraftMark, handleBackToList, canEditDetail, handleEditDetail, detailExplorePath, navigate,
  ]);

  const objectCounts = useObjectCounts({
    queryScope,
    domainScope: selectedDomainValue,
    changeSetId: listMode === 'workspace' ? verifiedChangeId : null,
    enabled: countsEnabled,
    pagePublishedIds,
    isPageSettling: list.isLoading || list.isResultsStale,
    detailPublishedId,
  });

  // 仅当目标对象已在只读视图成功载入、且目标属性确属该对象时定位属性；缺失或无权读取对象时不改变现有选择
  useEffect(() => {
    if (
      !pendingPropertyTarget ||
      pendingPropertyTarget.scopeKey !== scopeKey ||
      editorOwnsSelectedId ||
      willHandoffDetailToEditor
    ) {
      return;
    }
    if (detailErrorProblem && selectedId === pendingPropertyTarget.objectId) {
      setPendingPropertyTarget(null);
      return;
    }
    if (!loadedReadonlyDetail) {
      return;
    }
    const doc = loadedReadonlyDetail.document;
    if (!doc.stableId || doc.stableId !== pendingPropertyTarget.objectId) {
      return;
    }
    const properties = doc.properties ?? [];
    const targetIndex = properties.findIndex(
      (prop) => prop.stableId === pendingPropertyTarget.propertyId,
    );
    if (targetIndex >= 0) {
      const targetProp = properties[targetIndex];
      if (targetProp) {
        setViewState({ mode: 'detail', scopeKey });
        if (canReadModelingForDomainId(session, doc.domainId)) {
          closeLinkInspector();
          setInspectedReadonlyProp({
            key: targetProp.stableId ?? `ro-prop-${targetIndex}`,
            property: targetProp,
            allProperties: properties,
            tableSource: doc.source?.kind === 'table' ? doc.source : null,
            isPrimaryKey: Boolean(doc.primaryKey && targetProp.stableId === doc.primaryKey),
            isTitle: Boolean(doc.title && targetProp.stableId === doc.title),
            isPlantProperty: Boolean(
              doc.dataScope === 'plant' &&
                doc.plantPropertyId &&
                targetProp.stableId === doc.plantPropertyId,
            ),
          });
        } else if (targetProp.stableId) {
          setFocusedBusinessPropertyId(targetProp.stableId);
        }
      }
    }
    setPendingPropertyTarget(null);
  }, [
    pendingPropertyTarget,
    scopeKey,
    editorOwnsSelectedId,
    willHandoffDetailToEditor,
    detailErrorProblem,
    selectedId,
    loadedReadonlyDetail,
    session,
    closeLinkInspector,
  ]);

  const healthFixDefId = reviewFilter?.readOnly ? null : (healthContext?.healthFix.definitionId ?? null);
  const healthFixStableId = healthContext?.healthFix.stableId ?? null;
  const healthFixPointer = healthContext?.healthFix.pointer ?? null;
  const healthFixRule = healthContext?.healthFix.rule ?? null;

  // 以稳定标量记忆外部聚焦目标，防止父级重绘产生新引用导致聚焦动画被取消
  const externalFocusTarget = useMemo(() => {
    if (
      !healthFixDefId ||
      !activeEditorObjectId ||
      activeEditorObjectId !== healthFixDefId ||
      healthFocusNonce <= 0
    ) {
      return null;
    }
    return {
      requestKey: healthFocusNonce,
      definitionId: healthFixDefId,
      stableId: healthFixStableId ?? healthFixDefId,
      pointer: healthFixPointer ?? '',
      rule: healthFixRule ?? '',
    };
  }, [
    healthFocusNonce,
    activeEditorObjectId,
    healthFixDefId,
    healthFixStableId,
    healthFixPointer,
    healthFixRule,
  ]);

  const pendingPropRequestKey = pendingPropertyTarget?.requestKey ?? 0;
  const pendingPropScopeKey = pendingPropertyTarget?.scopeKey ?? '';
  const pendingPropObjectId = pendingPropertyTarget?.objectId ?? '';
  const pendingPropId = pendingPropertyTarget?.propertyId ?? '';

  // 编辑态已有带字段指针的 externalFocusTarget 时，让其负责定位具体字段，避免无指针的 ?property= 覆盖聚焦请求
  useEffect(() => {
    if (
      externalFocusTarget &&
      pendingPropertyTarget &&
      pendingPropertyTarget.objectId === externalFocusTarget.definitionId
    ) {
      setPendingPropertyTarget(null);
    }
  }, [externalFocusTarget, pendingPropertyTarget]);

  const externalPropertyTarget = useMemo(() => {
    if (
      externalFocusTarget ||
      pendingPropRequestKey <= 0 ||
      pendingPropScopeKey !== scopeKey ||
      !activeEditorObjectId ||
      activeEditorObjectId !== pendingPropObjectId
    ) {
      return null;
    }
    return {
      requestKey: pendingPropRequestKey,
      objectId: pendingPropObjectId,
      propertyId: pendingPropId,
    };
  }, [
    externalFocusTarget,
    pendingPropRequestKey,
    pendingPropScopeKey,
    scopeKey,
    activeEditorObjectId,
    pendingPropObjectId,
    pendingPropId,
  ]);

  const handleEditorActiveTabChange = useCallback(
    (tab: 'definition' | 'relations') => {
      if (tab === 'definition') {
        closeLinkInspector();
      }
    },
    [closeLinkInspector],
  );

  const handleExternalPropertyConsumed = useCallback(() => {
    setPendingPropertyTarget((prev) =>
      prev && prev.requestKey === pendingPropRequestKey ? null : prev,
    );
  }, [pendingPropRequestKey]);

  const renderDetailContent = (): ReactElement => {
    if (blockedListState) {
      return (
        <div className={styles.detailPlaceholder}>
          <EmptyState
            icon={GObject}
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

    if (draftContinuation?.targetChangeId) {
      return (
        <div className={styles.detailLoading} role="status">
          <span>正在准备工作草稿…</span>
        </div>
      );
    }

    if (
      editorOwnsSelectedId &&
      activeEditorSession &&
      (writableChange || canPreEditActiveSession)
    ) {
      const targetDomainName = resolveDomainName(
        session.domains,
        activeEditorSession.initialDraft.domainId,
      );
      const editorObjectId =
        activeEditorSession.stableId ?? getSettledReceiptId(activeEditorSession.preservedEntry);
      const editorDomainId = activeEditorSession.initialDraft.domainId;
      return (
        <ObjectDraftEditor
          key={`${activeEditorSession.editorKey}:${activeEditorSession.sessionRevision}`}
          scope={scope}
          domainName={targetDomainName}
          activeChange={activeChange}
          writableChange={writableChange}
          initialDraft={activeEditorSession.initialDraft}
          initialFindings={activeEditorSession.initialFindings}
          preservedEntry={activeEditorSession.preservedEntry}
          autoFocusName={activeEditorSession.autoFocusName}
          initialKeys={editTarget?.keys && editTarget.id === editorObjectId && editTarget.scopeKey === scopeKey}
          initialStep={activeEditorSession.initialStep}
          initialActiveTab={activeEditorSession.initialActiveTab}
          initialMoreSettingsOpen={activeEditorSession.initialMoreSettingsOpen}
          initialPublishDetailsOpen={activeEditorSession.initialPublishDetailsOpen}
          initialOpenRemoveDialog={activeEditorSession.initialOpenRemoveDialog}
          initialApiNameTouched={activeEditorSession.initialApiNameTouched}
          draftRequestPending={Boolean(draftContinuation)}
          onRequireWritableChange={handleRequireWritableChangeFromEditor}
          onExitEditing={handleEditorExit}
          editorBridgeRef={editorBridgeRef}
          onDraftSaved={handleDraftSaved}
          onLiveDraftChange={handleLiveDraftChange}
          onLocalDraftMutated={handleLocalDraftMutated}
          onObjectRemovedOrWithdrawn={handleObjectRemovedOrWithdrawn}
          autoSavePaused={Boolean(mappingWizardTarget)}
          onOpenMappingWizard={handleOpenMappingFromEditor}
          externalFocusTarget={externalFocusTarget}
          externalPropertyTarget={externalPropertyTarget}
          onExternalPropertyConsumed={handleExternalPropertyConsumed}
          onActiveTabChange={handleEditorActiveTabChange}
          relationsContent={
            <ObjectRelationsPanel
              objectId={editorObjectId}
              objectDomainId={editorDomainId}
              changeId={detailChangeParam}
              isModelingView
              canCreateLink={canShowCreateEntry}
              selectedLinkId={inspectedLinkId}
              onInspectLink={inspectLink}
              onCreateLink={
                editorObjectId
                  ? () => requestCreateLinkForObject(editorObjectId, editorDomainId)
                  : undefined
              }
            />
          }
        />
      );
    }

    if (detailQuery.isPending) {
      return (
        <div className={styles.detailLoading} role="status">
          <span>正在加载对象类型…</span>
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

    const detail = detailQuery.data?.data;
    if (!detail) {
      return (
        <div className={styles.detailPlaceholder}>
          <p className={styles.placeholderText}>未找到该对象类型，可能已被移除或无权查看。</p>
        </div>
      );
    }

    const doc = detail.document;
    const isModelingView = canReadModelingForDomainId(session, doc.domainId);
    const canEditThisDomain = canEditDefinitionsForDomainId(session, doc.domainId);
    const domainName = resolveDomainName(session.domains, doc.domainId);

    // 顶部 actionBanner 已就当前只读域或改动单状态给出明确提示与入口，这里仅补充“全部域下选中只读域对象”等顶部未涵盖的只读原因
    const topBannerCoversReadonlyDomain = Boolean(
      activeDomainId === doc.domainId && !canEditActiveDomain && recommendedWritableDomain,
    );
    const readonlyNotice =
      isModelingView && !canEditThisDomain && !topBannerCoversReadonlyDomain
        ? {
            message: `所属分组「${domainName}」为只读，无法直接修改。`,
          }
        : null;

    const detailCountState =
      typeof detail.revision !== 'number' && !willHandoffDetailToEditor && doc.stableId?.trim()
        ? objectCounts.getCountState(doc.stableId)
        : null;

    return (
      <ObjectDetailReadonly
        detail={detail}
        domainName={domainName}
        changeId={detailChangeParam}
        draftEtag={detailQuery.data?.etag}
        initialTab={detailReturn.initialTab}
        initialScrollTop={detailReturn.initialScrollTop}
        isModelingView={isModelingView}
        objectCountState={detailCountState}
        readonlyNotice={readonlyNotice}
        onInspectLink={inspectLink}
        onCreateLink={
          isModelingView && canShowCreateEntry && doc.stableId
            ? () => requestCreateLinkForObject(doc.stableId!, doc.domainId)
            : undefined
        }
        selectedPropertyKey={inspectedReadonlyProp?.key ?? null}
        focusedPropertyId={!isModelingView ? focusedBusinessPropertyId : null}
        onSelectFocusedProperty={
          !isModelingView
            ? (targetStableId) => {
                if (doc.properties?.some((prop) => prop.stableId === targetStableId)) {
                  setFocusedBusinessPropertyId(targetStableId);
                }
              }
            : undefined
        }
        onActiveTabChange={(tab) => {
          detailReturn.recordTab(tab);
          if (tab !== 'properties') {
            setInspectedReadonlyProp(null);
          }
          if (tab !== 'relations') {
            closeLinkInspector();
          }
        }}
        relationsContent={
          <ObjectRelationsPanel
            objectId={doc.stableId ?? null}
            objectDomainId={doc.domainId}
            initialLinks={detail.links}
            changeId={detailChangeParam}
            isModelingView={isModelingView}
            canCreateLink={isModelingView && canShowCreateEntry}
            selectedLinkId={inspectedLinkId}
            onInspectLink={inspectLink}
            onCreateLink={
              isModelingView && canShowCreateEntry && doc.stableId
                ? () => requestCreateLinkForObject(doc.stableId!, doc.domainId)
                : undefined
            }
          />
        }
        onInspectProperty={
          isModelingView
            ? (prop, index) => {
                closeLinkInspector();
                const key = prop.stableId ?? `ro-prop-${index}`;
                setInspectedReadonlyProp({
                  key,
                  property: prop,
                  allProperties: doc.properties ?? [],
                  tableSource: doc.source?.kind === 'table' ? doc.source : null,
                  isPrimaryKey: Boolean(doc.primaryKey && prop.stableId === doc.primaryKey),
                  isTitle: Boolean(doc.title && prop.stableId === doc.title),
                  isPlantProperty: Boolean(
                    doc.dataScope === 'plant' &&
                      doc.plantPropertyId &&
                      prop.stableId === doc.plantPropertyId,
                  ),
                });
              }
            : undefined
        }
      />
    );
  };

  const showListPane = viewMode === 'list';
  const showDetailPane = viewMode === 'detail';

  const isReviewReturn = Boolean(reviewFilter);
  const returnOriginPrefix = isReviewReturn ? '来自改动单审阅' : '来自健康检查';
  const returnActionLabel = isReviewReturn ? '返回改动单审阅' : '返回健康检查';

  const handleReturnToHealth = useCallback(() => {
    if (!healthContext) {
      return;
    }
    if (reviewFilter) {
      void navigate(healthContext.healthReturn.path, {
        state: healthEditMutated ? null : { reviewFilter },
      });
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
  }, [reviewFilter, healthContext, healthEditMutated, activeChange.revision, navigate]);

  return (
    <div className={styles.page} data-testid="object-types-page">
      {healthContext && (
        <div
          className={cx(styles.noticeStrip, styles.healthReturnBanner)}
          role="region"
          aria-label={isReviewReturn ? '改动单审阅返回条' : '健康检查返回条'}
          data-testid="health-return-banner"
        >
          <span
            className={cx(styles.noticeText, styles.healthReturnText)}
            title={`${returnOriginPrefix}：${healthContext.healthFix.title}`}
          >
            {returnOriginPrefix}：{healthContext.healthFix.title}
          </span>
          <div className={cx(styles.noticeActions, styles.healthReturnActions)}>
            <Button
              size="sm"
              kind="secondary"
              data-testid="return-to-health-btn"
              onClick={handleReturnToHealth}
            >
              {returnActionLabel}
            </Button>
          </div>
        </div>
      )}

      {actionBanner}

      {isWholePageEmpty ? (
        <section className={styles.emptyWorkspace} aria-label="对象类型空状态">
          <EmptyState
            icon={GObject}
            message="还没有可用的对象类型。"
            action={
              canShowCreateEntry ? (
                <div className={styles.emptyActions}>
                  <Button
                    size="md"
                    kind="primary"
                    icon={GData}
                    data-testid="object-types-empty-create-from-table"
                    onClick={() => handleRequestCreate('from-table')}
                  >
                    {createFromTableLabel}
                  </Button>
                  <Button
                    size="md"
                    kind="secondary"
                    icon={IconPlus}
                    data-testid="object-types-empty-create"
                    onClick={() => handleRequestCreate('manual')}
                  >
                    {createButtonLabel}
                  </Button>
                </div>
              ) : undefined
            }
          />
        </section>
      ) : (
        <div className={styles.workspace}>
          {showListPane && (
            <div className={styles.listCol}>
              <ObjectTypeListPane
                rows={list.rows}
                groups={list.groups}
                labelFilter={list.labelFilter}
                labelSuggestions={list.labelSuggestions}
                onLabelFilterChange={list.setLabelFilter}
                selectedId={selectedId}
                onSelectRow={handleSelectRow}
                canReadModelingForDomain={canReadModelingForRowDomain}
                showDomainBadge={isAllDomainsSelected}
                domains={session.domains}
                searchInput={list.searchInput}
                appliedSearch={list.appliedSearch}
                onSearchInputChange={list.setSearchInput}
                onCompositionStart={list.onCompositionStart}
                onCompositionEnd={list.onCompositionEnd}
                onCommitSearchNow={list.commitSearchNow}
                onClearSearch={list.clearSearch}
                pageIndex={list.pageIndex}
                hasPrevPage={list.hasPrevPage}
                hasNextPage={list.hasNextPage}
                onPrevPage={list.goPrevPage}
                onNextPage={list.goNextPage}
                isLoading={list.isLoading}
                isFetching={list.isFetching}
                isResultsStale={list.isResultsStale}
                error={list.error}
                onRetry={() => {
                  void list.refetch();
                }}
                canCreate={canShowCreateEntry}
                onRequestCreate={() => handleRequestCreate('manual')}
                initialScrollTop={list.initialScrollTop}
                onScrollTopChange={list.recordScrollTop}
                restoreFocusTick={restoreListFocusTick}
                blockedState={blockedListState}
                getObjectCountState={objectCounts.getCountState}
                activeEditedObjectId={activeEditorObjectId}
              />
            </div>
          )}

          {showDetailPane && (
            <section
              ref={detailReturn.pane}
              className={styles.detailCol}
              aria-label="对象类型详情"
            >
              {renderDetailContent()}
            </section>
          )}
        </div>
      )}

      <ChangeSelectDialog
        open={changePickerOpen}
        onOpenChange={(nextOpen) => {
          setChangePickerOpen(nextOpen);
          if (!nextOpen) {
            queueMicrotask(() => {
              const actionTaken = pickerActionTakenRef.current;
              pickerActionTakenRef.current = false;
              if (!actionTaken) {
                pendingEditTargetRef.current = null;
                if (draftContinuationRef.current?.targetChangeId === null) {
                  draftContinuationRef.current = null;
                  setDraftContinuation(null);
                }
                const pending = pendingCreateIntentRef.current;
                if (pending?.waitingForChange) {
                  setPendingCreateIntent(null);
                  if (pending.handoff) {
                    returnToDataAssets(
                      pending.handoff.payload.returnTo,
                      pending.handoff.arrivalChangeSetId,
                    );
                  }
                }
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
                pendingEditTargetRef.current = null;
                if (draftContinuationRef.current?.targetChangeId === null) {
                  draftContinuationRef.current = null;
                  setDraftContinuation(null);
                }
                const pending = pendingCreateIntentRef.current;
                if (pending?.waitingForChange) {
                  setPendingCreateIntent(null);
                  if (pending.handoff) {
                    returnToDataAssets(
                      pending.handoff.payload.returnTo,
                      pending.handoff.arrivalChangeSetId,
                    );
                  }
                }
              }
            });
          }
        },
        onCreated: (createdChangeId) => {
          createdChangeInTurnRef.current = true;
          const pendingDraft = draftContinuationRef.current;
          if (
            pendingDraft &&
            pendingDraft.memberId === session.member.id &&
            pendingDraft.authzGeneration === session.authzGeneration
          ) {
            const latestCaptured =
              editorBridgeRef.current?.captureLiveState() ?? pendingDraft.captured;
            const nextContinuation: DraftContinuationState = {
              ...pendingDraft,
              captured: latestCaptured,
              targetChangeId: createdChangeId,
            };
            draftContinuationRef.current = nextContinuation;
            setDraftContinuation(nextContinuation);
          }
        },
      })}

      {domainPickerState && (
        <CreateDomainDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              const closedHandoff = domainPickerStateRef.current?.handoff ?? null;
              setDomainPickerState(null);
              queueMicrotask(() => {
                const actionTaken = domainActionTakenRef.current;
                domainActionTakenRef.current = false;
                if (!actionTaken && closedHandoff) {
                  returnToDataAssets(
                    closedHandoff.payload.returnTo,
                    closedHandoff.arrivalChangeSetId,
                  );
                }
              });
            }
          }}
          reason={domainPickerState.reason}
          currentDomainName={activeDomainName ?? '全部分组'}
          writableDomains={writableDomains}
          preferredDomainId={recommendedWritableDomain?.id ?? null}
          onConfirmCreateInPlace={
            domainPickerState.reason === 'all-domains' && hasWritableChange
              ? (targetDomainId) => {
                  domainActionTakenRef.current = true;
                  launchCreateFlow(
                    domainPickerState.kind,
                    targetDomainId,
                    domainPickerState.handoff,
                  );
                }
              : undefined
          }
          onConfirmSwitchAndCreate={(targetDomainId) => {
            domainActionTakenRef.current = true;
            setPendingCreateIntent({
              memberId: session.member.id,
              authzGeneration: session.authzGeneration,
              kind: domainPickerState.kind,
              targetDomainId,
              waitingForChange: false,
              handoff: domainPickerState.handoff ?? null,
            });
            selectDomain(targetDomainId);
          }}
        />
      )}

      {mappingWizardTarget && mappingWizardTarget.scopeKey === scopeKey &&
        (writableChange || (mappingWizardTarget.mode === 'create' && activeChangeStatus === 'none')) && (
        <TableMappingWizard
          open
          mode={mappingWizardTarget.mode}
          scope={scope}
          queryScope={queryScope}
          domainId={mappingWizardTarget.domainId}
          domainName={resolveDomainName(session.domains, mappingWizardTarget.domainId)}
          isAdmin={session.member.isAdmin}
          writableChange={writableChange}
          existingDraft={mappingWizardTarget.existingDraft}
          preselectedTable={mappingWizardTarget.preselectedTable ?? null}
          onCommitted={handleMappingCommitted}
          onRequireDraft={(selectedTable) => {
            setMappingWizardTarget(null);
            setPendingCreateIntent({
              memberId: session.member.id, authzGeneration: session.authzGeneration,
              kind: 'from-table', targetDomainId: mappingWizardTarget.domainId,
              waitingForChange: true, changePickerPrompted: true, selectedTable,
            });
            setChangePickerOpen(true);
          }}
          onDefine={() => {
            setMappingWizardTarget(null);
            if (writableChange || (activeChangeStatus === 'none' && canOpenChange)) {
              openNewObjectEditor(mappingWizardTarget.domainId);
            } else {
              handleRequestCreate('manual');
            }
          }}
          onCancel={() => {
            const returnTo = mappingWizardTarget.returnToDataAssets ?? null;
            const arrivalChangeId = mappingWizardTarget.arrivalChangeSetId ?? null;
            setMappingWizardTarget(null);
            if (returnTo) {
              returnToDataAssets(returnTo, arrivalChangeId);
            }
          }}
          onClose={() => setMappingWizardTarget(null)}
        />
      )}

      {renderHandoffDialog()}

      {renderLinkDialogs()}
    </div>
  );
}
