// 类型图原地新建对象宿主：复用对象建模的选单/开单、目标域确认、从表向导与手动草稿编辑器，不离开当前画布页。
import { useQueryClient } from '@tanstack/react-query';
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useAuthenticatedSession,
  useSessionState,
} from '../../../app/session/SessionContext';
import {
  useActiveChange,
  useWorkspace,
  useWritableChange,
} from '../../../app/WorkspaceContext';
import {
  canAccessChanges,
  type ChangeSet,
  getEditableChangeDomains,
  resolveDomainName,
} from '../../../shared/api/changes';
import {
  canEditDefinitionsInDomain,
  type DefinitionSummary,
  getWritableDefinitionDomains,
  type ObjectDraftReceipt,
  patchDefinitionsListCache,
} from '../../../shared/api/definitions';
import type { DataTableDetailRecord } from '../../../shared/api/dataTables';
import type { SessionDomain } from '../../../shared/api/requests';
import { Button, cx, Dialog } from '../../../shared/ui';
import type { MappingWizardMode } from '../mapping/mappingModel';
import { pruneOtherMappingAuthScopes } from '../mapping/mappingStore';
import { abortOtherAuthProposalFlights } from '../mapping/proposalFlight';
import { TableMappingWizard } from '../mapping/TableMappingWizard';
import type { MappingWizardCommitPayload } from '../mapping/useTableMappingWizard';
import {
  pickRecommendedWritableDomain,
  resolveCreateObjectTargetDomain,
} from '../model/createTargetDomain';
import {
  type AnchoredFinding,
  createEmptyObjectDraft,
  type EditableObjectDraft,
} from '../model/draftModel';
import {
  buildObjectTypesScopeKey,
  getScopedDraftEntry,
  migrateScopedDraftKey,
  type ObjectTypesScopeDescriptor,
  type PreservedObjectDraftEntry,
  pruneOtherAuthScopes,
  setScopedDraftEntry,
} from '../model/scopeStore';
import { ChangeSelectDialog } from './ChangeSelectDialog';
import { CreateDomainDialog } from './CreateDomainDialog';
import {
  ObjectDraftEditor,
  type ObjectDraftEditorSessionSnapshot,
} from './ObjectDraftEditor';
import styles from './CreateObjectInPlaceHost.module.css';

export type InPlaceObjectCreateMode = 'from-table' | 'manual';

export interface InPlaceCreatePoint {
  readonly x: number;
  readonly y: number;
}

export interface InPlaceCreateBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface InPlaceObjectCreateRequest {
  readonly requestId: number;
  readonly mode: InPlaceObjectCreateMode;
  readonly preferredWorldPos: InPlaceCreatePoint | null;
  readonly viewportBounds: InPlaceCreateBounds | null;
}

export interface InPlaceObjectCreatedPayload {
  readonly objectId: string;
  readonly domainId: string;
  readonly changeId: string;
  readonly primaryLabel: string | null;
  readonly preferredWorldPos: InPlaceCreatePoint | null;
  readonly viewportBounds: InPlaceCreateBounds | null;
}

export interface CreateObjectInPlaceHostProps {
  readonly request: InPlaceObjectCreateRequest | null;
  readonly onRequestConsumed: (requestId: number) => void;
  readonly onObjectCreated: (payload: InPlaceObjectCreatedPayload) => void;
  readonly renderCreateChangeDialog?: (props: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onCreated?: (changeId: string) => void;
  }) => ReactNode;
}

interface PendingCreateIntent {
  readonly selectedTable?: DataTableDetailRecord;
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly mode: InPlaceObjectCreateMode;
  readonly targetDomainId: string | null;
  readonly preferredWorldPos: InPlaceCreatePoint | null;
  readonly viewportBounds: InPlaceCreateBounds | null;
  readonly waitingForChange: boolean;
  readonly changePickerPrompted: boolean;
}

interface DomainPickerState {
  readonly reason: 'all-domains' | 'readonly-domain';
  readonly mode: InPlaceObjectCreateMode;
  readonly preferredDomainId: string | null;
  readonly preferredWorldPos: InPlaceCreatePoint | null;
  readonly viewportBounds: InPlaceCreateBounds | null;
}

interface MappingTargetState {
  readonly selectedTable?: DataTableDetailRecord;
  readonly mode: MappingWizardMode;
  readonly domainId: string;
  readonly existingDraft: EditableObjectDraft | null;
  readonly scopeKey: string;
  readonly preferredWorldPos: InPlaceCreatePoint | null;
  readonly viewportBounds: InPlaceCreateBounds | null;
}

interface ManualSessionState {
  readonly editorKey: string;
  readonly sessionRevision: number;
  readonly stableId: string | null;
  readonly domainId: string;
  readonly initialDraft: EditableObjectDraft;
  readonly initialFindings: readonly AnchoredFinding[];
  readonly preservedEntry: PreservedObjectDraftEntry | null;
  readonly autoFocusName: boolean;
  readonly scopeKey: string;
  readonly preferredWorldPos: InPlaceCreatePoint | null;
  readonly viewportBounds: InPlaceCreateBounds | null;
}

type ManualCloseGuardKind =
  | 'saving-in-flight'
  | 'saved-with-pending'
  | 'uncertain-create'
  | 'discard-unsaved';

/**
 * 原地承载「从数据表新建」与「先定义对象」两条完整创建链路：
 * - 复用工作台已选可写域与改动单，缺单就地接续选单/开单，绝不静默切域；
 * - 从表新建复用 TableMappingWizard（确认前不落库）；
 * - 先定义对象复用 ObjectDraftEditor 内嵌属性栏，支持连续补属性、412 冲突处理、显式完成与安全关闭。
 */
export function CreateObjectInPlaceHost({
  request,
  onRequestConsumed,
  onObjectCreated,
  renderCreateChangeDialog,
}: CreateObjectInPlaceHostProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();

  const {
    activeDomain,
    isAllDomainsSelected,
    queryScope,
    selectDomain,
    selectedDomainValue,
  } = workspace;
  const activeDomainId = activeDomain?.id ?? null;
  const activeDomainName = isAllDomainsSelected
    ? '全部分组'
    : (activeDomain?.name ?? '当前分组');

  const activeChangeStatus = activeChange.status;
  const activeChangeRequestedId = activeChange.requestedChangeId;
  const activeChangeScopeKey = activeChange.scopeKey;
  const activeChangeMainDomainId = activeChange.change?.mainDomainId ?? null;
  const selectChangeIfScopeCurrent = activeChange.selectChangeIfScopeCurrent;
  const hasWritableChange = Boolean(writableChange);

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

  // 身份或授权代次变化时立即清除旧身份的草稿、向导与提案缓存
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
  const canEditActiveDomain = Boolean(activeDomain && canEditDefinitionsInDomain(activeDomain));
  const canShowCreateEntry = writableDomains.length > 0 && (canOpenChange || hasWritableChange);

  const recommendedWritableDomain = useMemo(
    () => pickRecommendedWritableDomain(writableDomains, activeChangeMainDomainId),
    [writableDomains, activeChangeMainDomainId],
  );

  const [changePickerOpen, setChangePickerOpen] = useState(false);
  const [createChangeOpen, setCreateChangeOpen] = useState(false);
  const [domainPickerState, setDomainPickerState] = useState<DomainPickerState | null>(null);
  const [pendingIntent, setPendingIntent] = useState<PendingCreateIntent | null>(null);
  const [mappingTarget, setMappingTarget] = useState<MappingTargetState | null>(null);
  const [manualSession, setManualSession] = useState<ManualSessionState | null>(null);
  const [editorSnapshot, setEditorSnapshot] = useState<ObjectDraftEditorSessionSnapshot | null>(
    null,
  );
  const [pendingFinish, setPendingFinish] = useState(false);
  const [closeGuard, setCloseGuard] = useState<ManualCloseGuardKind | null>(null);

  const pickerActionTakenRef = useRef(false);
  const createdChangeInTurnRef = useRef(false);
  const lastConsumedRequestIdRef = useRef(0);
  const manualRevisionRef = useRef(0);
  const editorSnapshotRef = useRef<ObjectDraftEditorSessionSnapshot | null>(null);
  editorSnapshotRef.current = editorSnapshot;
  const manualSessionRef = useRef<ManualSessionState | null>(null);
  manualSessionRef.current = manualSession;
  const lastSavedChangeIdRef = useRef<string | null>(null);

  // 作用域或写权限变化时立即收口活动弹窗，防止串域、串单或越权写入
  const prevScopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    setDomainPickerState(null);
    setMappingTarget(null);
    setManualSession(null);
    setEditorSnapshot(null);
    setPendingFinish(false);
    setCloseGuard(null);
    lastSavedChangeIdRef.current = null;
  }, [scopeKey]);

  useEffect(() => {
    if (!hasWritableChange && (manualSession || (mappingTarget && activeChangeStatus !== 'none'))) {
      setMappingTarget(null);
      setManualSession(null);
      setEditorSnapshot(null);
      setPendingFinish(false);
      setCloseGuard(null);
      lastSavedChangeIdRef.current = null;
    }
  }, [hasWritableChange, mappingTarget, manualSession, activeChangeStatus]);

  const launchFlow = useCallback(
    (
      mode: InPlaceObjectCreateMode,
      domainId: string,
      preferredWorldPos: InPlaceCreatePoint | null,
      viewportBounds: InPlaceCreateBounds | null,
      selectedTable?: DataTableDetailRecord,
    ) => {
      if (mode === 'from-table') {
        setMappingTarget({
          mode: 'create',
          selectedTable,
          domainId,
          existingDraft: null,
          scopeKey,
          preferredWorldPos,
          viewportBounds,
        });
        return;
      }

      const initialDraft = createEmptyObjectDraft(domainId);
      manualRevisionRef.current += 1;
      lastSavedChangeIdRef.current = null;
      setEditorSnapshot(null);
      setPendingFinish(false);
      setCloseGuard(null);
      setManualSession({
        editorKey: initialDraft.editorKey,
        sessionRevision: manualRevisionRef.current,
        stableId: null,
        domainId,
        initialDraft,
        initialFindings: [],
        preservedEntry: null,
        autoFocusName: true,
        scopeKey,
        preferredWorldPos,
        viewportBounds,
      });
    },
    [scopeKey],
  );

  const resolveDomainAndLaunch = useCallback(
    (
      mode: InPlaceObjectCreateMode,
      preferredWorldPos: InPlaceCreatePoint | null,
      viewportBounds: InPlaceCreateBounds | null,
    ) => {
      const resolution = resolveCreateObjectTargetDomain({
        activeDomainId,
        canEditActiveDomain,
        isAllDomainsSelected,
        writableDomains,
        activeChangeMainDomainId,
      });
      if (resolution.kind === 'none') {
        return;
      }
      if (resolution.kind === 'direct') {
        launchFlow(mode, resolution.domainId, preferredWorldPos, viewportBounds);
        return;
      }
      setDomainPickerState({
        reason: resolution.reason,
        mode,
        preferredDomainId: resolution.preferredDomainId,
        preferredWorldPos,
        viewportBounds,
      });
    },
    [
      activeDomainId,
      canEditActiveDomain,
      isAllDomainsSelected,
      writableDomains,
      activeChangeMainDomainId,
      launchFlow,
    ],
  );

  // 响应来自类型图顶栏或空白画布右键的新建请求
  useEffect(() => {
    if (!request || request.requestId === lastConsumedRequestIdRef.current) {
      return;
    }
    lastConsumedRequestIdRef.current = request.requestId;
    onRequestConsumed(request.requestId);

    if (!canShowCreateEntry) {
      return;
    }

    if (activeChangeStatus === 'loading') {
      setPendingIntent({
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        mode: request.mode,
        targetDomainId: activeDomainId && canEditActiveDomain ? activeDomainId : null,
        preferredWorldPos: request.preferredWorldPos,
        viewportBounds: request.viewportBounds,
        waitingForChange: true,
        changePickerPrompted: false,
      });
      return;
    }

    if (request.mode === 'from-table' && activeChangeStatus === 'none') {
      if (!activeDomainId) {
        setDomainPickerState({
          reason: 'all-domains', mode: request.mode, preferredDomainId: recommendedWritableDomain?.id ?? null,
          preferredWorldPos: request.preferredWorldPos, viewportBounds: request.viewportBounds,
        });
      } else {
        resolveDomainAndLaunch(request.mode, request.preferredWorldPos, request.viewportBounds);
      }
      return;
    }
    if (!hasWritableChange) {
      if (!canOpenChange) {
        return;
      }
      setPendingIntent({
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        mode: request.mode,
        targetDomainId: activeDomainId && canEditActiveDomain ? activeDomainId : null,
        preferredWorldPos: request.preferredWorldPos,
        viewportBounds: request.viewportBounds,
        waitingForChange: true,
        changePickerPrompted: true,
      });
      setChangePickerOpen(true);
      return;
    }

    resolveDomainAndLaunch(request.mode, request.preferredWorldPos, request.viewportBounds);
  }, [
    request,
    recommendedWritableDomain,
    onRequestConsumed,
    canShowCreateEntry,
    activeChangeStatus,
    hasWritableChange,
    canOpenChange,
    session.member.id,
    session.authzGeneration,
    activeDomainId,
    canEditActiveDomain,
    resolveDomainAndLaunch,
  ]);

  // 选单、开单或显式切域完成后，自动衔接目标创建流
  useEffect(() => {
    if (!pendingIntent) {
      return;
    }
    if (
      pendingIntent.memberId !== session.member.id ||
      pendingIntent.authzGeneration !== session.authzGeneration
    ) {
      setPendingIntent(null);
      return;
    }
    if (activeChangeStatus === 'loading') {
      return;
    }

    if (pendingIntent.waitingForChange) {
      if (!hasWritableChange) {
        if (!pendingIntent.changePickerPrompted) {
          if (canOpenChange) {
            setPendingIntent((prev) => (prev ? { ...prev, changePickerPrompted: true } : null));
            setChangePickerOpen(true);
          } else {
            setPendingIntent(null);
          }
        }
        return;
      }

      const { mode, preferredWorldPos, viewportBounds } = pendingIntent;
      setPendingIntent(null);
      if (pendingIntent.selectedTable) {
        if (activeDomainId && activeDomainId === pendingIntent.targetDomainId && canEditActiveDomain) {
          launchFlow(mode, activeDomainId, preferredWorldPos, viewportBounds, pendingIntent.selectedTable);
        }
      } else {
        resolveDomainAndLaunch(mode, preferredWorldPos, viewportBounds);
      }
      return;
    }

    if (
      pendingIntent.targetDomainId &&
      activeDomainId === pendingIntent.targetDomainId &&
      canEditActiveDomain
    ) {
      if (hasWritableChange || (pendingIntent.mode === 'from-table' && activeChangeStatus === 'none')) {
        const { mode, targetDomainId } = pendingIntent;
        setPendingIntent(null);
        // 显式切换到其他业务域后，原只读域画布坐标不再对应新域，交由新域视口自动选空位
        launchFlow(mode, targetDomainId, null, null);
        return;
      }
      // 切到无关分组时旧组改动单已自动清理：若当前无选单，顺畅为新分组准备独立工作草稿；若为只读单则绝不自动替换
      if (activeChangeStatus === 'none' && canOpenChange) {
        setPendingIntent((prev) =>
          prev ? { ...prev, waitingForChange: true, changePickerPrompted: true } : null,
        );
        setChangePickerOpen(true);
      } else {
        setPendingIntent(null);
      }
    }
  }, [
    pendingIntent,
    session.member.id,
    session.authzGeneration,
    activeChangeStatus,
    hasWritableChange,
    canOpenChange,
    activeDomainId,
    canEditActiveDomain,
    resolveDomainAndLaunch,
    launchFlow,
  ]);

  const handleSelectChangeFromDialog = useCallback(
    (change: ChangeSet) => {
      pickerActionTakenRef.current = true;
      selectChangeIfScopeCurrent(change.id, activeChangeScopeKey);
    },
    [selectChangeIfScopeCurrent, activeChangeScopeKey],
  );

  const handleChangeCreated = useCallback(
    (newChangeId: string) => {
      createdChangeInTurnRef.current = true;
      selectChangeIfScopeCurrent(newChangeId, activeChangeScopeKey);
    },
    [selectChangeIfScopeCurrent, activeChangeScopeKey],
  );

  const handleManualDraftSaved = useCallback(
    (payload: {
      summary: DefinitionSummary;
      receipt: ObjectDraftReceipt;
      etag: string;
      wasNew: boolean;
      editorKey: string;
    }) => {
      lastSavedChangeIdRef.current = payload.receipt.changeId;
      patchDefinitionsListCache(
        queryClient,
        queryScope,
        payload.receipt.changeId,
        payload.summary,
        payload.receipt.changeRevision,
        selectedDomainValue,
      );
      if (payload.wasNew) {
        setManualSession((prev) =>
          prev && prev.editorKey === payload.editorKey
            ? { ...prev, stableId: payload.receipt.id }
            : prev,
        );
      }
    },
    [queryClient, queryScope, selectedDomainValue],
  );

  const handleNoopLiveDraft = useCallback(() => {
    // 弹窗内新建不关联对象列表行，无需更新左侧列表覆盖层
  }, []);

  const handleNoopLocalMutated = useCallback(() => {
    // 草稿保存态已由 onEditorStateChange 同步至宿主
  }, []);

  const handleOpenMappingFromManualEditor = useCallback(
    (mode: 'attach' | 'edit', currentDraft: EditableObjectDraft) => {
      if (!hasWritableChange || !manualSessionRef.current) {
        return;
      }
      setMappingTarget({
        mode,
        domainId: currentDraft.domainId,
        existingDraft: currentDraft,
        scopeKey,
        preferredWorldPos: manualSessionRef.current.preferredWorldPos,
        viewportBounds: manualSessionRef.current.viewportBounds,
      });
    },
    [hasWritableChange, scopeKey],
  );

  const completeManualSession = useCallback(
    (objectId: string, domainId: string, primaryLabel: string | null) => {
      const currentSession = manualSessionRef.current;
      const changeId = lastSavedChangeIdRef.current ?? writableChange?.id ?? null;
      setPendingFinish(false);
      setCloseGuard(null);
      setManualSession(null);
      setEditorSnapshot(null);
      lastSavedChangeIdRef.current = null;

      if (currentSession && currentSession.scopeKey === scopeKey && changeId) {
        onObjectCreated({
          objectId,
          domainId,
          changeId,
          primaryLabel,
          preferredWorldPos: currentSession.preferredWorldPos,
          viewportBounds: currentSession.viewportBounds,
        });
      }
    },
    [onObjectCreated, scopeKey, writableChange],
  );

  // 用户点下「完成并返回类型图」或「保存完成后返回」后，等待所有脏输入与在途保存确认落库再收口
  useEffect(() => {
    if (!pendingFinish || !manualSession || !editorSnapshot) {
      return;
    }
    if (
      editorSnapshot.saveStatus === 'saved' &&
      !editorSnapshot.hasUnsavedChanges &&
      editorSnapshot.stableId
    ) {
      completeManualSession(
        editorSnapshot.stableId,
        editorSnapshot.domainId,
        editorSnapshot.primaryLabel,
      );
      return;
    }
    if (
      editorSnapshot.hasConflict ||
      editorSnapshot.permissionBlocked ||
      editorSnapshot.hiddenReplacementBlocked ||
      editorSnapshot.saveStatus === 'error'
    ) {
      setPendingFinish(false);
    }
  }, [pendingFinish, manualSession, editorSnapshot, completeManualSession]);

  // 正在保存或待决状态解除后自动收起过期关闭确认条
  useEffect(() => {
    if (!closeGuard || !editorSnapshot) {
      return;
    }
    if (closeGuard === 'saving-in-flight' && editorSnapshot.saveStatus !== 'saving') {
      setCloseGuard(null);
    } else if (
      closeGuard === 'saved-with-pending' &&
      editorSnapshot.stableId &&
      !editorSnapshot.hasUnsavedChanges &&
      !editorSnapshot.hasConflict &&
      !editorSnapshot.hasError
    ) {
      setCloseGuard(null);
    }
  }, [closeGuard, editorSnapshot]);

  const handleRequestFinish = useCallback(() => {
    const snap = editorSnapshotRef.current;
    if (!snap) {
      return;
    }
    setCloseGuard(null);

    if (snap.hasConflict || snap.permissionBlocked) {
      return;
    }
    if (snap.hiddenReplacementBlocked) {
      snap.saveNow();
      return;
    }

    if (
      snap.stableId &&
      (snap.saveStatus === 'saved' || snap.saveStatus === 'idle') &&
      !snap.hasUnsavedChanges
    ) {
      completeManualSession(snap.stableId, snap.domainId, snap.primaryLabel);
      return;
    }

    if (snap.saveStatus === 'error') {
      setPendingFinish(true);
      if (snap.hasRetryPlan) {
        snap.retryLastSave();
      } else {
        snap.saveNow();
      }
      return;
    }

    if (snap.stableId || snap.hasMeaningfulContent) {
      setPendingFinish(true);
      if (snap.saveStatus !== 'saving') {
        snap.saveNow();
      }
    }
  }, [completeManualSession]);

  const handleRequestCloseManual = useCallback(() => {
    // 上层正在显示表映射向导时，关闭事件归属表映射向导
    if (mappingTarget) {
      return;
    }
    const currentSession = manualSessionRef.current;
    const snap = editorSnapshotRef.current;
    if (!currentSession) {
      return;
    }

    // 1. 空白未编辑且无保存记录：直接关闭，绝不写入空对象也不留幽灵草稿
    if (
      !snap ||
      (!snap.stableId &&
        !snap.hasMeaningfulContent &&
        !snap.hasUnsavedChanges &&
        snap.saveStatus === 'idle' &&
        !snap.hasRetryPlan)
    ) {
      snap?.cancelPendingAutoSave();
      setScopedDraftEntry(scope, currentSession.editorKey, null);
      setPendingFinish(false);
      setCloseGuard(null);
      setManualSession(null);
      setEditorSnapshot(null);
      return;
    }

    // 2. 有在途保存请求：绝不丢弃在途保存，引导等待确认
    if (snap.saveStatus === 'saving') {
      setCloseGuard('saving-in-flight');
      return;
    }

    // 3. 已创建并保存到改动单：无未保存改动时直接回图刷新；有后续未保存改动时明确告知已保存项保留在改动单中
    if (snap.stableId) {
      if (!snap.hasUnsavedChanges && !snap.hasConflict && !snap.hasError && !snap.hasRetryPlan) {
        completeManualSession(snap.stableId, snap.domainId, snap.primaryLabel);
        return;
      }
      setCloseGuard('saved-with-pending');
      return;
    }

    // 4. 首次创建网络结果未明：绝不误报未创建或清除原幂等键
    if (snap.hasRetryPlan) {
      setCloseGuard('uncertain-create');
      return;
    }

    // 5. 仅本地未落库内容：暂停防抖自动保存并确认是否放弃本地输入
    snap.cancelPendingAutoSave();
    setCloseGuard('discard-unsaved');
  }, [completeManualSession, mappingTarget, scope]);

  const handleDiscardUnsavedAndClose = useCallback(() => {
    const currentSession = manualSessionRef.current;
    const snap = editorSnapshotRef.current;
    snap?.cancelPendingAutoSave();
    if (currentSession) {
      setScopedDraftEntry(scope, currentSession.editorKey, null);
    }
    setPendingFinish(false);
    setCloseGuard(null);
    setManualSession(null);
    setEditorSnapshot(null);
    lastSavedChangeIdRef.current = null;
  }, [scope]);

  const handleCloseKeepingSaved = useCallback(() => {
    const snap = editorSnapshotRef.current;
    snap?.cancelPendingAutoSave();
    if (snap?.stableId) {
      completeManualSession(snap.stableId, snap.domainId, snap.primaryLabel);
      return;
    }
    setPendingFinish(false);
    setCloseGuard(null);
    setManualSession(null);
    setEditorSnapshot(null);
  }, [completeManualSession]);

  const handleCloseKeepingUncertainPlan = useCallback(() => {
    setPendingFinish(false);
    setCloseGuard(null);
    setManualSession(null);
    setEditorSnapshot(null);
    lastSavedChangeIdRef.current = null;
  }, []);

  const handleMappingCommitted = useCallback(
    (payload: MappingWizardCommitPayload) => {
      const target = mappingTarget;
      setMappingTarget(null);
      if (!target || target.scopeKey !== scopeKey) {
        return;
      }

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

      // 从「先定义对象」内部接入或修改表映射时，同步回到手动编辑器继续确认后完成
      if (target.mode !== 'create' && manualSessionRef.current) {
        lastSavedChangeIdRef.current = payload.receipt.changeId;
        const restored = payload.hasPendingEditsAfterCommit
          ? getScopedDraftEntry(scope, payload.receipt.id)
          : null;
        manualRevisionRef.current += 1;
        setManualSession((prev) =>
          prev
            ? {
                ...prev,
                editorKey: payload.editorKey,
                sessionRevision: manualRevisionRef.current,
                stableId: payload.receipt.id,
                initialDraft: payload.draft,
                initialFindings: payload.activeFindings,
                preservedEntry: restored,
                autoFocusName: false,
              }
            : null,
        );
        return;
      }

      onObjectCreated({
        objectId: payload.receipt.id,
        domainId: payload.draft.domainId,
        changeId: payload.receipt.changeId,
        primaryLabel: payload.draft.labels?.primary?.trim() || null,
        preferredWorldPos: target.preferredWorldPos,
        viewportBounds: target.viewportBounds,
      });
    },
    [mappingTarget, onObjectCreated, queryClient, queryScope, scope, scopeKey, selectedDomainValue],
  );

  const handleManualObjectRemovedOrWithdrawn = useCallback(() => {
    const currentSession = manualSessionRef.current;
    if (currentSession) {
      setScopedDraftEntry(scope, currentSession.editorKey, null);
      if (currentSession.stableId) {
        setScopedDraftEntry(scope, currentSession.stableId, null);
      }
    }
    setPendingFinish(false);
    setCloseGuard(null);
    setManualSession(null);
    setEditorSnapshot(null);
    lastSavedChangeIdRef.current = null;
  }, [scope]);

  const manualActive = Boolean(
    manualSession && manualSession.scopeKey === scopeKey && writableChange,
  );
  const canClickFinish = Boolean(
    editorSnapshot &&
      !pendingFinish &&
      !editorSnapshot.hasConflict &&
      !editorSnapshot.permissionBlocked &&
      (editorSnapshot.stableId !== null || editorSnapshot.hasMeaningfulContent),
  );
  const finishButtonLabel = pendingFinish ? '正在保存并返回…' : '完成并返回类型图';

  return (
    <>
      <ChangeSelectDialog
        open={changePickerOpen}
        onOpenChange={(nextOpen) => {
          setChangePickerOpen(nextOpen);
          if (!nextOpen) {
            queueMicrotask(() => {
              const actionTaken = pickerActionTakenRef.current;
              pickerActionTakenRef.current = false;
              if (!actionTaken) {
                setPendingIntent((prev) => (prev?.waitingForChange ? null : prev));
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
                setPendingIntent((prev) => (prev?.waitingForChange ? null : prev));
              }
            });
          }
        },
        onCreated: handleChangeCreated,
      })}

      {domainPickerState && (
        <CreateDomainDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setDomainPickerState(null);
            }
          }}
          reason={domainPickerState.reason}
          currentDomainName={activeDomainName}
          writableDomains={writableDomains}
          preferredDomainId={
            domainPickerState.preferredDomainId ?? recommendedWritableDomain?.id ?? null
          }
          onConfirmCreateInPlace={
            domainPickerState.reason === 'all-domains' && hasWritableChange
              ? (targetDomainId) => {
                  const { mode, preferredWorldPos, viewportBounds } = domainPickerState;
                  setDomainPickerState(null);
                  launchFlow(mode, targetDomainId, preferredWorldPos, viewportBounds);
                }
              : undefined
          }
          onConfirmSwitchAndCreate={(targetDomainId) => {
            const { mode } = domainPickerState;
            setDomainPickerState(null);
            setPendingIntent({
              memberId: session.member.id,
              authzGeneration: session.authzGeneration,
              mode,
              targetDomainId,
              preferredWorldPos: null,
              viewportBounds: null,
              waitingForChange: false,
              changePickerPrompted: false,
            });
            selectDomain(targetDomainId);
          }}
        />
      )}

      {mappingTarget && mappingTarget.scopeKey === scopeKey &&
        (writableChange || (mappingTarget.mode === 'create' && activeChangeStatus === 'none')) && (
        <TableMappingWizard
          open
          mode={mappingTarget.mode}
          scope={scope}
          queryScope={queryScope}
          domainId={mappingTarget.domainId}
          domainName={resolveDomainName(session.domains, mappingTarget.domainId)}
          isAdmin={session.member.isAdmin}
          writableChange={writableChange}
          existingDraft={mappingTarget.existingDraft}
          onCommitted={handleMappingCommitted}
          preselectedTable={mappingTarget.selectedTable}
          onDefine={() => {
            setMappingTarget(null);
            const { domainId, preferredWorldPos, viewportBounds } = mappingTarget;
            if (writableChange) {
              launchFlow('manual', domainId, preferredWorldPos, viewportBounds);
            } else {
              setPendingIntent({
                memberId: session.member.id, authzGeneration: session.authzGeneration,
                mode: 'manual', targetDomainId: domainId, preferredWorldPos, viewportBounds,
                waitingForChange: true, changePickerPrompted: false,
              });
            }
          }}
          onRequireDraft={(selectedTable) => {
            setMappingTarget(null);
            setPendingIntent({
              memberId: session.member.id, authzGeneration: session.authzGeneration,
              mode: 'from-table', targetDomainId: mappingTarget.domainId, selectedTable,
              preferredWorldPos: mappingTarget.preferredWorldPos, viewportBounds: mappingTarget.viewportBounds,
              waitingForChange: true, changePickerPrompted: false,
            });
          }}
          onCancel={() => setMappingTarget(null)}
          onClose={() => setMappingTarget(null)}
        />
      )}

      {manualActive && manualSession && writableChange && (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              handleRequestCloseManual();
            }
          }}
          title="先定义对象"
          size="lg"
          closeLabel="关闭新建对象类型"
          className={cx(
            styles.manualDialog,
            editorSnapshot?.propertyDrawerOpen && styles.manualDialogWide,
          )}
          footer={
            <div className={styles.manualFooter} data-testid="type-graph-manual-create-footer">
              {closeGuard === 'saving-in-flight' ? (
                <>
                  <div className={styles.guardNotice} role="status">
                    <span className={styles.guardText}>正在保存对象类型，请等待本次保存完成。</span>
                  </div>
                  <div className={styles.footerActions}>
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => setCloseGuard(null)}
                    >
                      继续编辑
                    </Button>
                    <Button
                      size="sm"
                      kind="primary"
                      data-testid="type-graph-manual-wait-finish"
                      onClick={() => {
                        setCloseGuard(null);
                        setPendingFinish(true);
                      }}
                    >
                      保存完成后返回
                    </Button>
                  </div>
                </>
              ) : closeGuard === 'saved-with-pending' ? (
                <>
                  <div className={styles.guardNotice} role="status">
                    <span className={styles.guardText}>
                      最新修改尚未保存，已保存的对象类型仍留在改动单中。
                    </span>
                  </div>
                  <div className={styles.footerActions}>
                    <Button
                      size="sm"
                      kind="ghost"
                      data-testid="type-graph-manual-return-saved"
                      onClick={handleCloseKeepingSaved}
                    >
                      直接返回类型图
                    </Button>
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => setCloseGuard(null)}
                    >
                      继续编辑
                    </Button>
                    {editorSnapshot &&
                      !editorSnapshot.hasConflict &&
                      !editorSnapshot.permissionBlocked &&
                      !editorSnapshot.hiddenReplacementBlocked && (
                        <Button
                          size="sm"
                          kind="primary"
                          data-testid="type-graph-manual-save-and-return"
                          onClick={handleRequestFinish}
                        >
                          保存并返回
                        </Button>
                      )}
                  </div>
                </>
              ) : closeGuard === 'uncertain-create' ? (
                <>
                  <div className={styles.guardNotice} role="alert">
                    <span className={styles.guardText}>
                      上次保存结果待确认，建议重试以核实是否已加入改动单。
                    </span>
                  </div>
                  <div className={styles.footerActions}>
                    <Button
                      size="sm"
                      kind="ghost"
                      data-testid="type-graph-manual-close-uncertain"
                      onClick={handleCloseKeepingUncertainPlan}
                    >
                      暂先关闭
                    </Button>
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => setCloseGuard(null)}
                    >
                      继续处理
                    </Button>
                    <Button
                      size="sm"
                      kind="primary"
                      onClick={() => {
                        setCloseGuard(null);
                        editorSnapshotRef.current?.retryLastSave();
                      }}
                    >
                      重试上次保存
                    </Button>
                  </div>
                </>
              ) : closeGuard === 'discard-unsaved' ? (
                <>
                  <div className={styles.guardNotice} role="alert">
                    <span className={styles.guardText}>
                      当前输入尚未保存到改动单，关闭将放弃本次草稿。
                    </span>
                  </div>
                  <div className={styles.footerActions}>
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => setCloseGuard(null)}
                    >
                      继续编辑
                    </Button>
                    <Button
                      size="sm"
                      kind="danger"
                      data-testid="type-graph-manual-confirm-discard"
                      onClick={handleDiscardUnsavedAndClose}
                    >
                      放弃并关闭
                    </Button>
                  </div>
                </>
              ) : (
                <div className={styles.footerActions}>
                  {!editorSnapshot?.stableId && (
                    <Button
                      size="sm"
                      kind="secondary"
                      data-testid="type-graph-manual-cancel"
                      onClick={handleRequestCloseManual}
                    >
                      取消
                    </Button>
                  )}
                  <Button
                    size="sm"
                    kind="primary"
                    disabled={!canClickFinish}
                    data-testid="type-graph-manual-done"
                    onClick={handleRequestFinish}
                  >
                    {finishButtonLabel}
                  </Button>
                </div>
              )}
            </div>
          }
        >
          <div className={styles.manualBodyWrap} data-testid="type-graph-manual-create-dialog">
            <ObjectDraftEditor
              key={`${manualSession.editorKey}:${manualSession.sessionRevision}`}
              scope={scope}
              domainName={resolveDomainName(session.domains, manualSession.domainId)}
              activeChange={activeChange}
              writableChange={writableChange}
              initialDraft={manualSession.initialDraft}
              initialFindings={manualSession.initialFindings}
              preservedEntry={manualSession.preservedEntry}
              autoFocusName={manualSession.autoFocusName}
              propertyDrawerMode="embedded"
              compactHeader
              autoSavePaused={Boolean(mappingTarget) || closeGuard === 'discard-unsaved'}
              onDraftSaved={handleManualDraftSaved}
              onLiveDraftChange={handleNoopLiveDraft}
              onLocalDraftMutated={handleNoopLocalMutated}
              onEditorStateChange={setEditorSnapshot}
              onOpenMappingWizard={handleOpenMappingFromManualEditor}
              onObjectRemovedOrWithdrawn={handleManualObjectRemovedOrWithdrawn}
            />
          </div>
        </Dialog>
      )}
    </>
  );
}
