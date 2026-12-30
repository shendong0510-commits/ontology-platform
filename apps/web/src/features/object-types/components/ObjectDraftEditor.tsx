// 对象类型草稿编辑器：页面内分步编辑与图内原地创建共用自动保存、冲突处理及属性抽屉。
import {
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import {
  type ActiveChangeContextValue,
  useWorkspace,
  type WritableChangeContext,
} from '../../../app/WorkspaceContext';
import type {
  DefinitionSummary,
  Deprecation,
  ObjectDraftReceipt,
} from '../../../shared/api/definitions';
import { extractHealthPointerFieldName } from '../../../shared/api/healthChecks';
import type { SharedPropertyDraft } from '../../../shared/api/reusable';
import { domainColor } from '../../../shared/domainColor';
import {
  applySharedPropertyToLocalFields,
  LabelsEditor,
  normalizeDefinitionLabels,
  SharedPropertyPickerDialog,
  suggestApiName,
  suggestLocalPropertyApiNameFromShared,
} from '../../../shared/reusable';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { Dialog } from '../../../shared/ui/Dialog';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { buildFieldSelector, focusFieldInContainer } from '../../../shared/ui/focusTarget';
import { IconChevronDown, IconChevronRight, IconClose } from '../../../shared/ui/icons';
import { Input, Textarea } from '../../../shared/ui/Input';
import { Menu, type MenuEntry } from '../../../shared/ui/Menu';
import { Popover } from '../../../shared/ui/Popover';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import { StatusDot, type StatusTone } from '../../../shared/ui/StatusDot';
import { useObjectDraftAutoSave } from '../hooks/useObjectDraftAutoSave';
import { usePublishedDefinitionBaseline } from '../hooks/usePublishedDefinitionBaseline';
import { isReplacementHidden } from '../model/deprecation';
import {
  classifyEditorExitAction,
  type EditorExitDestination,
  resolveExitDestination,
} from '../model/editorExit';
import { shouldCheckPropertyRemovalImpact } from '../model/propertyRemoval';
import {
  type AnchoredFinding,
  createEmptyProperty,
  DATA_SCOPE_LABELS,
  DEFINITION_STATUS_LABELS,
  DEFINITION_VISIBILITY_LABELS,
  type EditableObjectDraft,
  type EditableProperty,
  formatFindingLocation,
  hasMeaningfulDraftContent,
  LOW_FREQUENCY_OBJECT_FIELDS,
  type ObjectDataScope,
  parseDraftPointer,
  type PropertyRef,
  publicationFindings,
} from '../model/draftModel';
import {
  isScopedIdentifierPointerField,
  validateScopedIdentifierCandidate,
} from '../model/scopedIdentifier';
import type { ObjectSaveStatus } from '../model/saveEngine';
import {
  buildObjectTypesScopeKey,
  type ObjectTypesScopeDescriptor,
  type PreservedObjectDraftEntry,
} from '../model/scopeStore';
import { ConflictDiffPanel } from './ConflictDiffPanel';
import { DeprecationDialog } from './DeprecationDialog';
import { DeprecationNotice } from './DeprecationNotice';
import { LookupRequiresSection } from './LookupRequiresSection';
import { PropertyTableSection, SourceAndScopeSection } from './ObjectDraftSections';
import { ObjectInterfacesSection } from './ObjectReuseControls';
import { EditablePropertyDrawer } from './PropertyDrawer';
import {
  RemoveObjectDialog,
  RemovePropertyDialog,
  RestoreActiveDialog,
  WithdrawObjectDraftDialog,
} from './RetireObjectDialogs';
import { ScopedIdentifierSection } from './ScopedIdentifierSection';
import { ObjectVisualField } from './ObjectVisualField';
import { type DraftStep, ObjectDraftGuide, ObjectDraftReview } from './ObjectDraftGuide';
import styles from './ObjectDraftEditor.module.css';

const UNSET_VALUE = '__unset__';

const PUBLISH_DETAIL_FIELDS = new Set<string>([
  'grain',
  'source',
  'dataScope',
  'primaryKey',
  'title',
  'plantPropertyId',
]);

function stepForField(field: string): DraftStep {
  if (field === 'properties' || field === 'primaryKey' || field === 'title') return 'properties';
  if (PUBLISH_DETAIL_FIELDS.has(field)) return 'source';
  return 'naming';
}

type DraftEditorTab = 'definition' | 'relations';

const VISIBILITY_OPTIONS: readonly SelectOption<string>[] = [
  { value: UNSET_VALUE, label: '暂不指定' },
  { value: 'prominent', label: DEFINITION_VISIBILITY_LABELS.prominent },
  { value: 'normal', label: DEFINITION_VISIBILITY_LABELS.normal },
  { value: 'hidden', label: DEFINITION_VISIBILITY_LABELS.hidden },
];

export interface LiveDraftStateReport {
  readonly editorKey: string;
  readonly stableId: string | null;
  readonly summary: DefinitionSummary;
  readonly hasUnsavedChanges: boolean;
}

export interface ObjectDraftEditorSessionSnapshot {
  readonly editorKey: string;
  readonly stableId: string | null;
  readonly domainId: string;
  readonly name: string;
  readonly primaryLabel: string | null;
  readonly saveStatus: ObjectSaveStatus;
  readonly hasUnsavedChanges: boolean;
  readonly hasMeaningfulContent: boolean;
  readonly hasConflict: boolean;
  readonly hasRetryPlan: boolean;
  readonly hasError: boolean;
  readonly permissionBlocked: boolean;
  readonly hiddenReplacementBlocked: boolean;
  readonly propertyDrawerOpen: boolean;
  readonly saveNow: () => void;
  readonly retryLastSave: () => void;
  readonly cancelPendingAutoSave: () => void;
}

export type EditorDraftRequireAction =
  | 'save'
  | 'mapping-attach'
  | 'mapping-edit'
  | 'remove';

export interface CapturedLiveEditorState {
  readonly draft: EditableObjectDraft;
  readonly activeFindings: readonly AnchoredFinding[];
  readonly hasUnsavedChanges: boolean;
  readonly step: DraftStep;
  readonly activeTab: DraftEditorTab;
  readonly selectedPropertyRowKey: string | null;
  readonly moreSettingsOpen: boolean;
  readonly publishDetailsOpen: boolean;
  readonly apiNameTouched: boolean;
}

export interface ObjectDraftEditorBridge {
  readonly requestExit: (destination: EditorExitDestination) => void;
  readonly captureLiveState: () => CapturedLiveEditorState;
}

export interface ObjectDraftEditorProps {
  scope: ObjectTypesScopeDescriptor;
  domainName: string;
  activeChange: ActiveChangeContextValue;
  writableChange: WritableChangeContext | null;
  initialDraft: EditableObjectDraft;
  initialFindings: readonly AnchoredFinding[];
  preservedEntry: PreservedObjectDraftEntry | null;
  /** 新建空白草稿时自动聚焦名称输入，点击新建后可直接录入。 */
  autoFocusName?: boolean;
  initialKeys?: boolean;
  initialStep?: DraftStep;
  initialActiveTab?: DraftEditorTab;
  initialMoreSettingsOpen?: boolean;
  initialPublishDetailsOpen?: boolean;
  initialOpenRemoveDialog?: boolean;
  initialApiNameTouched?: boolean;
  /** 已发布预编辑首次触发改动单选择/建单期间暂停重复唤起。 */
  draftRequestPending?: boolean;
  /** 在未挂载可写改动单的预编辑状态下，首次真实保存/映射/移除动作时按需申请可写改动单。 */
  onRequireWritableChange?: (action: EditorDraftRequireAction) => void;
  /** 分步编辑已保存后返回当前对象概览。图内弹窗沿用宿主的收口操作。 */
  onFinishEditing?: () => void;
  /** 分步编辑统一退出回调（区分新建未落库回列表、已有/已保存回详情）。 */
  onExitEditing?: (payload: {
    destination: EditorExitDestination;
    stableId: string | null;
    discardedLocal: boolean;
  }) => void;
  /** 向外层页面暴露统一退出保护与实时状态捕获桥接（供面包屑返回和延后开单无缝接续）。 */
  editorBridgeRef?: MutableRefObject<ObjectDraftEditorBridge | null>;
  onDraftSaved: (payload: {
    summary: DefinitionSummary;
    receipt: ObjectDraftReceipt;
    etag: string;
    wasNew: boolean;
    editorKey: string;
  }) => void;
  onLiveDraftChange: (report: LiveDraftStateReport) => void;
  onLocalDraftMutated: () => void;
  /** 映射向导打开期间暂停后台自动保存，防止确认前串入保存。 */
  autoSavePaused?: boolean;
  /** 打开从表接入来源或查看修改表映射向导。 */
  onOpenMappingWizard?: (mode: 'attach' | 'edit', currentDraft: EditableObjectDraft) => void;
  /** 来自健康检查的外部字段定位请求（按 stableId 匹配属性，绝不把旧序号套给换序后的项）。 */
  externalFocusTarget?: {
    readonly requestKey: number;
    readonly definitionId: string;
    readonly stableId: string;
    readonly pointer: string;
    readonly rule: string;
  } | null;
  /** 来自通知或外部深链的属性定位请求（仅当该属性属于当前已载入对象时打开属性抽屉）。 */
  externalPropertyTarget?: {
    readonly requestKey: number;
    readonly objectId: string;
    readonly propertyId: string;
  } | null;
  onExternalPropertyConsumed?: () => void;
  /** 对象详情内“关系”页签内容；切换页签时不卸载定义表单以保留未保存输入。 */
  relationsContent?: ReactNode;
  onActiveTabChange?: (tab: DraftEditorTab) => void;
  /** 属性编辑抽屉载体：默认挂到工作台右侧检查栏；弹窗内复用时采用内嵌侧栏，避免被模态遮罩阻塞焦点。 */
  propertyDrawerMode?: 'inspector' | 'embedded';
  /** 弹窗内嵌紧凑头部模式：省略外层重复标题并收紧外边距，保留状态与保存动作。 */
  compactHeader?: boolean;
  /** 向外层宿主同步草稿保存状态与收口操作（供类型图原地新建弹窗判断完成/关闭安全边界）。 */
  onEditorStateChange?: (snapshot: ObjectDraftEditorSessionSnapshot) => void;
  /** 对象在本单中被申请移除或撤回本项改动后的收口回调。 */
  onObjectRemovedOrWithdrawn?: (payload: {
    stableId: string;
    kind: 'removed' | 'withdrawn';
    wasPublished: boolean;
  }) => void;
}

function resolveRowKeyInProperties(
  properties: readonly EditableProperty[],
  ref: PropertyRef | null,
): string | null {
  if (!ref) {
    return null;
  }
  if (ref.rowKey && properties.some((prop) => prop.rowKey === ref.rowKey)) {
    return ref.rowKey;
  }
  if (ref.fallbackStableId) {
    return properties.find((prop) => prop.stableId === ref.fallbackStableId)?.rowKey ?? null;
  }
  return null;
}

function getActiveSaveStatusMeta(
  status: ObjectSaveStatus,
  itemRevision: number | null,
): { tone: StatusTone; label: string } | null {
  switch (status) {
    case 'saving':
      return { tone: 'info', label: '正在保存…' };
    case 'saved':
      return { tone: 'ok', label: itemRevision === null ? '与发布版一致' : '已保存' };
    case 'dirty':
      return { tone: 'warn', label: '未保存' };
    case 'conflict':
      return { tone: 'bad', label: '有更新冲突' };
    case 'error':
      return { tone: 'bad', label: '保存失败' };
    default:
      return itemRevision !== null ? { tone: 'ok', label: '已保存' } : null;
  }
}

/** 渲染当前可写改动单中的对象类型草稿编辑器，并托管右侧属性抽屉。 */
export function ObjectDraftEditor({
  scope,
  domainName,
  activeChange,
  writableChange,
  initialDraft,
  initialFindings,
  preservedEntry,
  autoFocusName = false,
  initialKeys = false,
  initialStep,
  initialActiveTab,
  initialMoreSettingsOpen = false,
  initialPublishDetailsOpen,
  initialOpenRemoveDialog = false,
  initialApiNameTouched,
  draftRequestPending = false,
  onRequireWritableChange,
  onFinishEditing,
  onExitEditing,
  editorBridgeRef,
  onDraftSaved,
  onLiveDraftChange,
  onLocalDraftMutated,
  autoSavePaused = false,
  onOpenMappingWizard,
  externalFocusTarget = null,
  externalPropertyTarget = null,
  onExternalPropertyConsumed,
  relationsContent,
  onActiveTabChange,
  propertyDrawerMode = 'inspector',
  compactHeader = false,
  onEditorStateChange,
  onObjectRemovedOrWithdrawn,
}: ObjectDraftEditorProps): ReactElement {
  const session = useAuthenticatedSession();
  const { setInspector } = useWorkspace();
  const useEmbeddedPropertyDrawer = propertyDrawerMode === 'embedded';
  const initialSeedDraft = preservedEntry?.draft ?? initialDraft;
  const nameFieldId = useId();

  const guided = Boolean(onFinishEditing || onExitEditing);
  const writableChangeId = writableChange?.id ?? null;
  const isNewObject = !initialSeedDraft.stableId;
  const [step, setStep] = useState<DraftStep>(
    initialStep ??
      (initialKeys || preservedEntry?.selectedPropertyRowKey ? 'properties' : 'naming'),
  );
  const [activeTab, setActiveTab] = useState<DraftEditorTab>(initialActiveTab ?? 'definition');
  const [selectedPropertyRowKey, setSelectedPropertyRowKey] = useState<string | null>(
    preservedEntry?.selectedPropertyRowKey ?? null,
  );
  const [drawerFocusRequest, setDrawerFocusRequest] = useState<{
    fieldName: string;
    requestKey: number;
  } | null>(null);
  const [publishDetailsOpen, setPublishDetailsOpen] = useState(
    initialPublishDetailsOpen ?? initialKeys,
  );
  const [moreSettingsOpen, setMoreSettingsOpen] = useState(initialMoreSettingsOpen);
  const [scopedIdentifierEditing, setScopedIdentifierEditing] = useState(false);
  const [linksRefreshToken, setLinksRefreshToken] = useState(0);
  const [findingsExpanded, setFindingsExpanded] = useState(false);
  const [aliasInput, setAliasInput] = useState('');
  const [sharedPickerOpen, setSharedPickerOpen] = useState(false);
  const [objectDeprecateMode, setObjectDeprecateMode] = useState<'deprecate' | 'edit' | null>(null);
  const [objectRestoreOpen, setObjectRestoreOpen] = useState(false);
  const [objectRemoveOpen, setObjectRemoveOpen] = useState(
    Boolean(initialOpenRemoveDialog && writableChange && initialSeedDraft.stableId),
  );
  const [objectWithdrawOpen, setObjectWithdrawOpen] = useState(false);
  const [exitGuard, setExitGuard] = useState<{
    readonly kind: 'saving' | 'unsaved';
    readonly destination: EditorExitDestination;
  } | null>(null);
  const [pendingExitDestination, setPendingExitDestination] =
    useState<EditorExitDestination | null>(null);
  const [propertyLifecycleDialog, setPropertyLifecycleDialog] = useState<
    | { readonly kind: 'deprecate'; readonly mode: 'deprecate' | 'edit'; readonly rowKey: string }
    | { readonly kind: 'restore'; readonly rowKey: string }
    | { readonly kind: 'remove'; readonly rowKey: string }
    | null
  >(null);

  const scopeKey = useMemo(() => buildObjectTypesScopeKey(scope), [scope]);

  const editorRootRef = useRef<HTMLDivElement | null>(null);
  const embeddedDrawerBodyRef = useRef<HTMLDivElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const lifecycleMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const editDeprecationBtnRef = useRef<HTMLButtonElement | null>(null);
  const restoreActiveBtnRef = useRef<HTMLButtonElement | null>(null);
  const focusRequestSeqRef = useRef(0);
  const lastHandledExternalFocusRef = useRef(0);
  const lastHandledExternalPropertyRef = useRef(0);
  const hadInspectorRef = useRef(false);
  const lastLiveSummarySigRef = useRef<string | null>(null);
  const apiNameTouchedRef = useRef(
    initialApiNameTouched ?? Boolean(initialSeedDraft.apiName.trim()),
  );
  const draftRequestPendingRef = useRef(draftRequestPending);
  draftRequestPendingRef.current = draftRequestPending;
  const onRequireWritableChangeRef = useRef(onRequireWritableChange);
  onRequireWritableChangeRef.current = onRequireWritableChange;

  const handleRequireSaveChange = useCallback(() => {
    if (draftRequestPendingRef.current) {
      return;
    }
    onRequireWritableChangeRef.current?.('save');
  }, []);

  const baseline = usePublishedDefinitionBaseline(initialDraft);
  const publishedPropertyIds = useMemo(
    () => new Set(baseline.publishedPropsById.keys()),
    [baseline.publishedPropsById],
  );

  const autoSave = useObjectDraftAutoSave({
    scope,
    activeChange,
    writableChange,
    initialDraft,
    initialFindings,
    preservedEntry,
    selectedPropertyRowKey,
    paused: autoSavePaused || exitGuard !== null || draftRequestPending,
    onRequireWritableChange: handleRequireSaveChange,
    onDraftSaved,
    onLocalDraftMutated,
  });

  const {
    draft,
    saveStatus,
    hasUnsavedChanges,
    activeFindings,
    lastError,
    failedRetryPlan,
    permissionBlocked,
    hiddenReplacementBlocker,
    hiddenReplacementSaveAttempted,
    conflict,
    nameCheck,
    updateDraft,
    saveNow,
    cancelPendingAutoSave,
    discardLocalDraft,
    retryLastSave,
    reloadConflictLatest,
    acceptServerLatestOnConflict,
    overwriteWithLocalOnConflict,
  } = autoSave;

  // 新建空白草稿打开后立即聚焦名称输入
  useEffect(() => {
    if (!autoFocusName) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      nameInputRef.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [autoFocusName]);

  // 仅当列表可见摘要或未保存标记变化时同步给左侧列表，避免连续编辑说明等正文触发整页重绘
  const {
    editorKey,
    stableId,
    domainId,
    name,
    icon,
    colorHue,
    status,
    isPublished,
    itemRevision,
    apiName,
    sourceKind,
    tableSource,
    labels,
    grain,
    properties,
    primaryKey,
    title,
    plantProperty,
  } = draft;

  const draftRef = useRef(draft);
  draftRef.current = draft;

  const liveSummary = useMemo<DefinitionSummary>(
    () => ({
      id: stableId ?? editorKey,
      domainId,
      name: name.trim() || '未命名对象类型',
      status,
      revision: itemRevision ?? undefined,
      apiName: apiName.trim() || undefined,
      icon,
      colorHue,
      sourceName: sourceKind === 'table' ? tableSource?.main.name : undefined,
      hasSource: sourceKind === 'action' || (sourceKind === 'table' && Boolean(tableSource)),
      labels: normalizeDefinitionLabels(labels),
      grain: grain.trim() || undefined,
    }),
    [
      editorKey,
      stableId,
      domainId,
      name,
      icon,
      colorHue,
      status,
      itemRevision,
      apiName,
      sourceKind,
      tableSource,
      labels,
      grain,
    ],
  );

  useEffect(() => {
    const labelsSig = liveSummary.labels
      ? `${liveSummary.labels.primary ?? ''}|${(liveSummary.labels.others ?? []).join(',')}`
      : '';
    const nextSig = `${editorKey}|${stableId ?? ''}|${liveSummary.id}|${liveSummary.domainId}|${liveSummary.name}|${liveSummary.apiName ?? ''}|${liveSummary.icon ?? ''}|${liveSummary.colorHue ?? ''}|${liveSummary.sourceName ?? ''}|${liveSummary.status}|${liveSummary.revision ?? ''}|${String(liveSummary.hasSource)}|${labelsSig}|${liveSummary.grain ?? ''}|${String(hasUnsavedChanges)}`;
    if (nextSig === lastLiveSummarySigRef.current) {
      return;
    }
    lastLiveSummarySigRef.current = nextSig;
    onLiveDraftChange({
      editorKey,
      stableId,
      summary: liveSummary,
      hasUnsavedChanges,
    });
  }, [editorKey, stableId, liveSummary, hasUnsavedChanges, onLiveDraftChange]);

  // 单次解析主键/标题/范围属性对应的前端行键，避免在多属性表每行重复扫描
  const { primaryKeyRowKey, titleRowKey, plantRowKey } = useMemo(
    () => ({
      primaryKeyRowKey: resolveRowKeyInProperties(properties, primaryKey),
      titleRowKey: resolveRowKeyInProperties(properties, title),
      plantRowKey: resolveRowKeyInProperties(properties, plantProperty),
    }),
    [properties, primaryKey, title, plantProperty],
  );

  const selectedProperty = useMemo(
    () =>
      selectedPropertyRowKey
        ? draft.properties.find((prop) => prop.rowKey === selectedPropertyRowKey) ?? null
        : null,
    [draft.properties, selectedPropertyRowKey],
  );

  // 属性被删除后同步关闭抽屉
  useEffect(() => {
    if (selectedPropertyRowKey && !selectedProperty) {
      setSelectedPropertyRowKey(null);
    }
  }, [selectedProperty, selectedPropertyRowKey]);

  const handleUpdateProperty = useCallback(
    (rowKey: string, updater: (prev: EditableProperty) => EditableProperty) => {
      updateDraft((prev) => ({
        ...prev,
        properties: prev.properties.map((prop) => (prop.rowKey === rowKey ? updater(prop) : prop)),
      }));
    },
    [updateDraft],
  );

  const handleDeleteProperty = useCallback(
    (rowKey: string) => {
      updateDraft((prev) => {
        const nextProperties = prev.properties.filter((prop) => prop.rowKey !== rowKey);
        return {
          ...prev,
          primaryKey: prev.primaryKey?.rowKey === rowKey ? null : prev.primaryKey,
          title: prev.title?.rowKey === rowKey ? null : prev.title,
          plantProperty: prev.plantProperty?.rowKey === rowKey ? null : prev.plantProperty,
          properties: nextProperties,
        };
      });
      setSelectedPropertyRowKey((current) => (current === rowKey ? null : current));
    },
    [updateDraft],
  );

  const handleMoveProperty = useCallback(
    (rowKey: string, direction: -1 | 1) => {
      updateDraft((prev) => {
        const index = prev.properties.findIndex((prop) => prop.rowKey === rowKey);
        const targetIndex = index + direction;
        if (index < 0 || targetIndex < 0 || targetIndex >= prev.properties.length) {
          return prev;
        }
        const next = [...prev.properties];
        const moved = next[index];
        const swapped = next[targetIndex];
        if (!moved || !swapped) {
          return prev;
        }
        next[index] = swapped;
        next[targetIndex] = moved;
        return {
          ...prev,
          properties: next,
        };
      });
    },
    [updateDraft],
  );

  const handleTogglePrimaryKey = useCallback(
    (rowKey: string, nextChecked: boolean) => {
      updateDraft((prev) => ({
        ...prev,
        primaryKey: nextChecked ? { rowKey, fallbackStableId: null } : null,
      }));
    },
    [updateDraft],
  );

  const handleToggleTitle = useCallback(
    (rowKey: string, nextChecked: boolean) => {
      updateDraft((prev) => ({
        ...prev,
        title: nextChecked ? { rowKey, fallbackStableId: null } : null,
      }));
    },
    [updateDraft],
  );

  const handleTogglePlantProperty = useCallback(
    (rowKey: string, nextChecked: boolean) => {
      updateDraft((prev) => ({
        ...prev,
        plantProperty: nextChecked ? { rowKey, fallbackStableId: null } : null,
      }));
    },
    [updateDraft],
  );

  const handleSourceKindChange = useCallback(
    (next: '' | 'action') => {
      updateDraft((prev) => ({
        ...prev,
        sourceKind: next,
        tableSource: null,
      }));
    },
    [updateDraft],
  );

  const handleOpenMappingWizard = useCallback(
    (mode: 'attach' | 'edit') => {
      if (!writableChange) {
        if (!draftRequestPendingRef.current) {
          onRequireWritableChangeRef.current?.(
            mode === 'attach' ? 'mapping-attach' : 'mapping-edit',
          );
        }
        return;
      }
      onOpenMappingWizard?.(mode, draftRef.current);
    },
    [onOpenMappingWizard, writableChange],
  );

  const handleOpenMappingFromDrawer = useCallback(() => {
    const current = draftRef.current;
    const mode: 'attach' | 'edit' =
      current.sourceKind === 'table' && current.tableSource ? 'edit' : 'attach';
    if (!writableChange) {
      if (!draftRequestPendingRef.current) {
        onRequireWritableChangeRef.current?.(
          mode === 'attach' ? 'mapping-attach' : 'mapping-edit',
        );
      }
      return;
    }
    onOpenMappingWizard?.(mode, current);
  }, [onOpenMappingWizard, writableChange]);

  const handleDataScopeChange = useCallback(
    (next: ObjectDataScope | '') => {
      updateDraft((prev) => ({
        ...prev,
        dataScope: next,
        plantProperty: next === 'plant' ? prev.plantProperty : null,
      }));
    },
    [updateDraft],
  );

  const handlePrimaryKeyRowChange = useCallback(
    (rowKey: string | null) => {
      updateDraft((prev) => ({
        ...prev,
        primaryKey: rowKey ? { rowKey, fallbackStableId: null } : null,
      }));
    },
    [updateDraft],
  );

  const handleTitleRowChange = useCallback(
    (rowKey: string | null) => {
      updateDraft((prev) => ({
        ...prev,
        title: rowKey ? { rowKey, fallbackStableId: null } : null,
      }));
    },
    [updateDraft],
  );

  const handlePlantRowChange = useCallback(
    (rowKey: string | null) => {
      updateDraft((prev) => ({
        ...prev,
        plantProperty: rowKey ? { rowKey, fallbackStableId: null } : null,
      }));
    },
    [updateDraft],
  );

  const handleAddProperty = useCallback(() => {
    const newProp = createEmptyProperty();
    updateDraft((prev) => ({
      ...prev,
      properties: [...prev.properties, newProp],
    }));
    focusRequestSeqRef.current += 1;
    setSelectedPropertyRowKey(newProp.rowKey);
    setDrawerFocusRequest({ fieldName: 'name', requestKey: focusRequestSeqRef.current });
  }, [updateDraft]);

  const handleOpenAddSharedProperty = useCallback(() => {
    setSharedPickerOpen(true);
  }, []);

  const handleConfirmAddSharedProperty = useCallback(
    (sharedId: string, shared: SharedPropertyDraft) => {
      const emptyProp = createEmptyProperty();
      const boundBase = applySharedPropertyToLocalFields(emptyProp, sharedId, shared);
      updateDraft((prev) => {
        // 仅在新增属性且本地 API 名为空时生成不冲突小驼峰默认值，不覆盖已有属性或手填值
        const suggestedApiName = suggestLocalPropertyApiNameFromShared(
          shared.apiName,
          prev.properties.map((p) => p.apiName),
        );
        const boundProp: EditableProperty = suggestedApiName
          ? { ...boundBase, apiName: suggestedApiName }
          : boundBase;
        return {
          ...prev,
          properties: [...prev.properties, boundProp],
        };
      });
      focusRequestSeqRef.current += 1;
      setSelectedPropertyRowKey(emptyProp.rowKey);
      setDrawerFocusRequest({ fieldName: 'apiName', requestKey: focusRequestSeqRef.current });
    },
    [updateDraft],
  );

  const handleOpenProperty = useCallback((rowKey: string, focusFieldName?: string) => {
    setStep('properties');
    setSelectedPropertyRowKey(rowKey);
    if (focusFieldName) {
      focusRequestSeqRef.current += 1;
      setDrawerFocusRequest({
        fieldName: focusFieldName,
        requestKey: focusRequestSeqRef.current,
      });
    } else {
      setDrawerFocusRequest(null);
    }
  }, []);

  const handleSelectPropertyByStableId = useCallback((targetStableId: string) => {
    const matched = draftRef.current.properties.find((prop) => prop.stableId === targetStableId);
    if (matched) {
      setStep('properties');
      setSelectedPropertyRowKey(matched.rowKey);
      setDrawerFocusRequest(null);
    }
  }, []);

  const handleRequestDeprecateProperty = useCallback(
    (rowKey: string, mode: 'deprecate' | 'edit') => {
      setPropertyLifecycleDialog({ kind: 'deprecate', mode, rowKey });
    },
    [],
  );

  const handleRequestRestoreProperty = useCallback((rowKey: string) => {
    setPropertyLifecycleDialog({ kind: 'restore', rowKey });
  }, []);

  const handleRequestDeleteProperty = useCallback(
    (rowKey: string) => {
      const target = draftRef.current.properties.find((prop) => prop.rowKey === rowKey);
      if (!target) {
        return;
      }
      // 未保存新属性直接删除不多拦一步；已保存属性进入单属性影响核对弹窗
      if (!shouldCheckPropertyRemovalImpact(target)) {
        handleDeleteProperty(rowKey);
        return;
      }
      setPropertyLifecycleDialog({ kind: 'remove', rowKey });
    },
    [handleDeleteProperty],
  );

  const handleRequestRemovePublishedProperty = useCallback((rowKey: string) => {
    setPropertyLifecycleDialog({ kind: 'remove', rowKey });
  }, []);

  const handleConfirmObjectDeprecation = useCallback(
    (deprecation: Deprecation) => {
      updateDraft((prev) => ({
        ...prev,
        status: 'deprecated',
        deprecation,
      }));
      saveNow();
    },
    [updateDraft, saveNow],
  );

  const handleConfirmObjectRestore = useCallback(() => {
    updateDraft((prev) => ({
      ...prev,
      status: 'active',
      deprecation: undefined,
    }));
    saveNow();
  }, [updateDraft, saveNow]);

  const effectiveObjectIsPublished =
    baseline.status === 'ready' ? baseline.isPublished : Boolean(isPublished);

  const objectLifecycleMenuItems = useMemo<MenuEntry[]>(() => {
    if (permissionBlocked) {
      return [];
    }
    const items: MenuEntry[] = [];
    const canManagePublished = baseline.status === 'ready' && baseline.isPublished && Boolean(stableId);
    if (canManagePublished) {
      if (status !== 'deprecated') {
        items.push({
          id: 'deprecate',
          label: '停用',
          onSelect: () => setObjectDeprecateMode('deprecate'),
        });
      } else if (!draft.deprecation) {
        // 停用提示块已直接提供“变更停用信息 / 恢复使用”，仅在缺少停用详情时保留兜底入口
        items.push(
          {
            id: 'edit-deprecation',
            label: '变更停用信息',
            onSelect: () => setObjectDeprecateMode('edit'),
          },
          {
            id: 'restore-active',
            label: '恢复使用',
            onSelect: () => setObjectRestoreOpen(true),
          },
        );
      }
      items.push({
        id: 'remove',
        label: '申请移除',
        danger: true,
        onSelect: () => {
          if (!writableChange) {
            if (!draftRequestPendingRef.current) {
              onRequireWritableChangeRef.current?.('remove');
            }
            return;
          }
          setObjectRemoveOpen(true);
        },
      });
    }
    if (stableId && draft.itemEtag && writableChange) {
      if (items.length > 0) {
        items.push({ kind: 'separator', id: 'sep-withdraw' });
      }
      items.push({
        id: 'withdraw-draft',
        label: '撤回本项改动',
        danger: true,
        onSelect: () => setObjectWithdrawOpen(true),
      });
    }
    return items;
  }, [
    permissionBlocked,
    baseline.status,
    baseline.isPublished,
    stableId,
    status,
    draft.deprecation,
    draft.itemEtag,
    writableChange,
  ]);

  // 将选中的属性挂载到工作台右侧信息栏（仅在 inspector 模式下使用，弹窗内嵌模式由同容器侧栏承载以保证焦点可达）
  useEffect(() => {
    if (useEmbeddedPropertyDrawer) {
      return;
    }
    if (!selectedProperty) {
      if (hadInspectorRef.current) {
        hadInspectorRef.current = false;
        setInspector(null);
      }
      return;
    }
    hadInspectorRef.current = true;
    const rowKey = selectedProperty.rowKey;
    const propFindings = activeFindings.filter(
      (item) => item.target.kind === 'property' && item.target.rowKey === rowKey,
    );

    setInspector({
      open: true,
      title: '编辑属性',
      description:
        selectedProperty.name.trim() || selectedProperty.apiName.trim() || '未命名属性',
      mode: 'pinned',
      modal: false,
      focusField: drawerFocusRequest,
      onOpenChange: (nextOpen) => {
        if (!nextOpen) {
          setSelectedPropertyRowKey(null);
        }
      },
      content: (
        <EditablePropertyDrawer
          key={rowKey}
          property={selectedProperty}
          allProperties={draft.properties}
          changeId={writableChangeId}
          objectSourceKind={sourceKind}
          objectStatus={status}
          objectIsPublished={effectiveObjectIsPublished}
          tableSource={tableSource ?? null}
          isPrimaryKey={primaryKeyRowKey === rowKey}
          isTitle={titleRowKey === rowKey}
          isPlantProperty={plantRowKey === rowKey}
          showPlantOption={draft.dataScope === 'plant'}
          disabled={permissionBlocked}
          findings={propFindings}
          requestedField={drawerFocusRequest?.fieldName ?? null}
          onChange={(updater) => handleUpdateProperty(rowKey, updater)}
          onTogglePrimaryKey={(checked) => handleTogglePrimaryKey(rowKey, checked)}
          onToggleTitle={(checked) => handleToggleTitle(rowKey, checked)}
          onTogglePlantProperty={(checked) => handleTogglePlantProperty(rowKey, checked)}
          onOpenMappingWizard={onOpenMappingWizard ? handleOpenMappingFromDrawer : undefined}
          mappingBusy={saveStatus === 'saving'}
          isPropertyPublished={
            baseline.status === 'ready'
              ? Boolean(selectedProperty.stableId && publishedPropertyIds.has(selectedProperty.stableId))
              : Boolean(selectedProperty.isPublished)
          }
          onSelectPropertyByStableId={handleSelectPropertyByStableId}
          onOpenDeprecateProperty={(mode) => handleRequestDeprecateProperty(rowKey, mode)}
          onOpenRestoreProperty={() => handleRequestRestoreProperty(rowKey)}
          onOpenRemovePublishedProperty={() => handleRequestRemovePublishedProperty(rowKey)}
          onDelete={() => handleRequestDeleteProperty(rowKey)}
        />
      ),
      footer: (
        <div className={styles.drawerFooter}>
          <Button size="sm" kind="secondary" onClick={() => setSelectedPropertyRowKey(null)}>
            完成
          </Button>
        </div>
      ),
    });
  }, [
    useEmbeddedPropertyDrawer,
    selectedProperty,
    draft.properties,
    draft.dataScope,
    writableChangeId,
    sourceKind,
    status,
    effectiveObjectIsPublished,
    baseline.status,
    publishedPropertyIds,
    tableSource,
    primaryKeyRowKey,
    titleRowKey,
    plantRowKey,
    activeFindings,
    drawerFocusRequest,
    permissionBlocked,
    saveStatus,
    setInspector,
    handleUpdateProperty,
    handleTogglePrimaryKey,
    handleToggleTitle,
    handleTogglePlantProperty,
    handleOpenMappingFromDrawer,
    handleSelectPropertyByStableId,
    handleRequestDeprecateProperty,
    handleRequestRestoreProperty,
    handleRequestRemovePublishedProperty,
    handleRequestDeleteProperty,
    onOpenMappingWizard,
  ]);

  // 弹窗内嵌属性面板打开或定位特定字段时，自动将键盘焦点移至对应输入框
  const embeddedFocusKey = drawerFocusRequest?.requestKey ?? 0;
  const embeddedFocusField = drawerFocusRequest?.fieldName ?? '';
  const selectedPropRowKeyForFocus = selectedProperty?.rowKey ?? null;
  useEffect(() => {
    if (!useEmbeddedPropertyDrawer || !selectedPropRowKeyForFocus || embeddedFocusKey <= 0) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      if (embeddedDrawerBodyRef.current && embeddedFocusField) {
        focusFieldInContainer(embeddedDrawerBodyRef.current, embeddedFocusField);
      }
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [useEmbeddedPropertyDrawer, selectedPropRowKeyForFocus, embeddedFocusKey, embeddedFocusField]);

  const hasMeaningfulContent = useMemo(() => hasMeaningfulDraftContent(draft), [draft]);
  const primaryLabelValue = draft.labels?.primary?.trim() || null;

  const completeExit = useCallback(
    (requestedDestination: EditorExitDestination, discardedLocal: boolean) => {
      cancelPendingAutoSave();
      setExitGuard(null);
      setPendingExitDestination(null);
      setSelectedPropertyRowKey(null);
      const currentStableId = draftRef.current.stableId;
      const resolvedDestination = resolveExitDestination({
        requestedDestination,
        stableId: currentStableId,
      });
      if (onExitEditing) {
        onExitEditing({
          destination: resolvedDestination,
          stableId: currentStableId,
          discardedLocal,
        });
        return;
      }
      onFinishEditing?.();
    },
    [cancelPendingAutoSave, onExitEditing, onFinishEditing],
  );

  const requestExit = useCallback(
    (requestedDestination: EditorExitDestination) => {
      const current = draftRef.current;
      const decision = classifyEditorExitAction({
        saveStatus: draftRequestPendingRef.current ? 'saving' : saveStatus,
        hasUnsavedChanges,
        hasRetryPlan: Boolean(failedRetryPlan),
        hasConflict: Boolean(conflict),
        hasError: Boolean(lastError),
        isNewObject,
        hasStableId: Boolean(current.stableId),
        hasMeaningfulContent: hasMeaningfulDraftContent(current),
      });
      if (decision === 'exit-direct') {
        completeExit(requestedDestination, false);
        return;
      }
      setExitGuard({
        kind: decision === 'guard-saving' ? 'saving' : 'unsaved',
        destination: requestedDestination,
      });
    },
    [
      saveStatus,
      hasUnsavedChanges,
      failedRetryPlan,
      conflict,
      lastError,
      isNewObject,
      completeExit,
    ],
  );

  // 等待在途保存完成后自动退出；若保存失败、发生冲突或受阻则立即留在编辑器让用户继续修改
  useEffect(() => {
    if (!pendingExitDestination) {
      return;
    }
    if (saveStatus === 'saving' || draftRequestPending) {
      return;
    }
    if (
      saveStatus === 'error' ||
      Boolean(conflict) ||
      permissionBlocked ||
      hiddenReplacementBlocker.hasHiddenReplacement
    ) {
      setPendingExitDestination(null);
      return;
    }
    if (!hasUnsavedChanges && !failedRetryPlan) {
      const destination = pendingExitDestination;
      setPendingExitDestination(null);
      completeExit(destination, false);
      return;
    }
    setPendingExitDestination(null);
  }, [
    pendingExitDestination,
    saveStatus,
    draftRequestPending,
    conflict,
    permissionBlocked,
    hiddenReplacementBlocker.hasHiddenReplacement,
    hasUnsavedChanges,
    failedRetryPlan,
    completeExit,
  ]);

  // 存在未落库修改、在途保存或未解冲突时拦截浏览器整页刷新或关闭，避免意外丢稿
  const shouldWarnBeforeUnload = Boolean(
    hasUnsavedChanges ||
      saveStatus === 'saving' ||
      conflict ||
      failedRetryPlan ||
      (isNewObject && !draft.stableId && hasMeaningfulContent),
  );
  useEffect(() => {
    if (!shouldWarnBeforeUnload) {
      return;
    }
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [shouldWarnBeforeUnload]);

  const liveBridgeStateRef = useRef({
    activeFindings,
    hasUnsavedChanges,
    step,
    activeTab,
    selectedPropertyRowKey,
    moreSettingsOpen,
    publishDetailsOpen,
    requestExit,
  });
  liveBridgeStateRef.current = {
    activeFindings,
    hasUnsavedChanges,
    step,
    activeTab,
    selectedPropertyRowKey,
    moreSettingsOpen,
    publishDetailsOpen,
    requestExit,
  };

  useEffect(() => {
    if (!editorBridgeRef) {
      return;
    }
    editorBridgeRef.current = {
      requestExit: (destination) => {
        liveBridgeStateRef.current.requestExit(destination);
      },
      captureLiveState: () => {
        const snapshot = liveBridgeStateRef.current;
        return {
          draft: draftRef.current,
          activeFindings: snapshot.activeFindings,
          hasUnsavedChanges: snapshot.hasUnsavedChanges,
          step: snapshot.step,
          activeTab: snapshot.activeTab,
          selectedPropertyRowKey: snapshot.selectedPropertyRowKey,
          moreSettingsOpen: snapshot.moreSettingsOpen,
          publishDetailsOpen: snapshot.publishDetailsOpen,
          apiNameTouched: apiNameTouchedRef.current,
        };
      },
    };
    return () => {
      editorBridgeRef.current = null;
    };
  }, [editorBridgeRef]);

  useEffect(() => {
    if (!onEditorStateChange) {
      return;
    }
    onEditorStateChange({
      editorKey,
      stableId,
      domainId,
      name,
      primaryLabel: primaryLabelValue,
      saveStatus,
      hasUnsavedChanges,
      hasMeaningfulContent,
      hasConflict: Boolean(conflict),
      hasRetryPlan: Boolean(failedRetryPlan),
      hasError: Boolean(lastError),
      permissionBlocked,
      hiddenReplacementBlocked: hiddenReplacementBlocker.hasHiddenReplacement,
      propertyDrawerOpen: Boolean(selectedProperty),
      saveNow,
      retryLastSave,
      cancelPendingAutoSave,
    });
  }, [
    onEditorStateChange,
    editorKey,
    stableId,
    domainId,
    name,
    primaryLabelValue,
    saveStatus,
    hasUnsavedChanges,
    hasMeaningfulContent,
    conflict,
    failedRetryPlan,
    lastError,
    permissionBlocked,
    hiddenReplacementBlocker.hasHiddenReplacement,
    selectedProperty,
    saveNow,
    retryLastSave,
    cancelPendingAutoSave,
  ]);

  useEffect(() => {
    return () => {
      if (hadInspectorRef.current) {
        hadInspectorRef.current = false;
        setInspector(null);
      }
    };
  }, [setInspector]);

  const showKeySelectors =
    draft.properties.length > 0 ||
    Boolean(draft.primaryKey) ||
    Boolean(draft.title) ||
    (draft.dataScope === 'plant' && Boolean(draft.plantProperty));

  // 短列表可直接在行内设主键和标题，长列表或定位问题时再提供下拉选择。
  const showKeyPickers = showKeySelectors && (
    draft.properties.length > 8 ||
    publishDetailsOpen ||
    Boolean(draft.primaryKey && !primaryKeyRowKey) ||
    Boolean(draft.title && !titleRowKey)
  );

  const handleSelectFinding = useCallback(
    (finding: AnchoredFinding) => {
      setFindingsExpanded(false);
      if (activeTab !== 'definition') {
        setActiveTab('definition');
        onActiveTabChange?.('definition');
      }
      const { target } = finding;
      if (target.kind === 'property') {
        handleOpenProperty(target.rowKey, target.field || 'name');
        return;
      }

      let field = target.field;
      if (
        !showKeySelectors &&
        (field === 'primaryKey' || field === 'title' || field === 'plantPropertyId')
      ) {
        field = 'properties';
      }
      setStep(stepForField(field));
      setSelectedPropertyRowKey(null);
      if (PUBLISH_DETAIL_FIELDS.has(field)) {
        setPublishDetailsOpen(true);
      }
      if (
        LOW_FREQUENCY_OBJECT_FIELDS.has(field) ||
        field === 'apiName' ||
        field === 'implements' ||
        field === 'labels' ||
        field === 'status'
      ) {
        setMoreSettingsOpen(true);
      }
      if (isScopedIdentifierPointerField(field) && !permissionBlocked) {
        setScopedIdentifierEditing(true);
      }

      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (field) {
            const root = editorRootRef.current;
            const fieldNode = root?.querySelector<HTMLElement>(buildFieldSelector(field));
            if (fieldNode && typeof fieldNode.scrollIntoView === 'function') {
              fieldNode.scrollIntoView({ block: 'center' });
            }
            focusFieldInContainer(root, field);
          }
        });
      });
    },
    [activeTab, handleOpenProperty, onActiveTabChange, permissionBlocked, showKeySelectors],
  );

  // 响应来自健康检查的字段定位：依赖稳定标量，仅在目标控件真正就绪并完成聚焦后消费序号，避免父级重绘取消后失焦或普通编辑抢焦
  const externalFocusRequestKey = externalFocusTarget?.requestKey ?? 0;
  const externalFocusDefId = externalFocusTarget?.definitionId ?? '';
  const externalFocusStableId = externalFocusTarget?.stableId ?? '';
  const externalFocusPointer = externalFocusTarget?.pointer ?? '';
  const isSaveInFlight = saveStatus === 'saving';

  useEffect(() => {
    if (
      externalFocusRequestKey <= 0 ||
      externalFocusRequestKey === lastHandledExternalFocusRef.current
    ) {
      return;
    }
    const current = draftRef.current;
    if (!current.stableId || current.stableId !== externalFocusDefId) {
      return;
    }

    if (activeTab !== 'definition') {
      setActiveTab('definition');
      onActiveTabChange?.('definition');
      return;
    }

    const parsedExternal = parseDraftPointer(externalFocusPointer);
    const rawField =
      parsedExternal.propertyIndex === null && isScopedIdentifierPointerField(parsedExternal.field)
        ? parsedExternal.field
        : extractHealthPointerFieldName(externalFocusPointer);
    const isEmbeddedProperty =
      Boolean(externalFocusStableId) && externalFocusStableId !== current.stableId;

    if (isEmbeddedProperty) {
      const matchedProp = current.properties.find(
        (prop) => prop.stableId === externalFocusStableId,
      );
      lastHandledExternalFocusRef.current = externalFocusRequestKey;
      if (matchedProp) {
        const mappedField =
          rawField === 'sourceTimeZone' || rawField === 'sourceTimezone'
            ? 'sourceTimezone'
            : rawField || 'name';
        handleOpenProperty(matchedProp.rowKey, mappedField);
      }
      return;
    }

    let field = rawField;
    if (!field) {
      lastHandledExternalFocusRef.current = externalFocusRequestKey;
      return;
    }
    if (
      !showKeySelectors &&
      (field === 'primaryKey' || field === 'title' || field === 'plantPropertyId')
    ) {
      field = 'properties';
    }
    if (guided && stepForField(field) !== step) {
      setStep(stepForField(field));
      setSelectedPropertyRowKey(null);
      return;
    }
    if (PUBLISH_DETAIL_FIELDS.has(field) && !publishDetailsOpen) {
      setPublishDetailsOpen(true);
      return;
    }
    const needsMoreSettings =
      LOW_FREQUENCY_OBJECT_FIELDS.has(field) ||
      field === 'apiName' ||
      field === 'implements' ||
      field === 'labels' ||
      field === 'status';
    if (needsMoreSettings && !moreSettingsOpen) {
      setMoreSettingsOpen(true);
      return;
    }
    if (isScopedIdentifierPointerField(field) && !permissionBlocked && !scopedIdentifierEditing) {
      setScopedIdentifierEditing(true);
      return;
    }

    const tryFocusTarget = (): boolean => {
      const root = editorRootRef.current;
      if (!root) {
        return false;
      }

      if (field === 'source') {
        const preferredSelector =
          sourceKind === 'table'
            ? '[data-testid="object-open-mapping-wizard"]:not([disabled])'
            : sourceKind === ''
              ? '[data-testid="object-attach-table-source"]:not([disabled])'
              : null;
        if (preferredSelector) {
          const preferredBtn = root.querySelector<HTMLElement>(preferredSelector);
          if (preferredBtn) {
            if (typeof preferredBtn.scrollIntoView === 'function') {
              preferredBtn.scrollIntoView({ block: 'center' });
            }
            preferredBtn.focus();
            if (document.activeElement === preferredBtn) {
              return true;
            }
          }
        }
      }

      const fieldNode = root.querySelector<HTMLElement>(buildFieldSelector(field));
      if (fieldNode && typeof fieldNode.scrollIntoView === 'function') {
        fieldNode.scrollIntoView({ block: 'center' });
      }
      return focusFieldInContainer(root, field);
    };

    let frame2 = 0;
    const frame1 = window.requestAnimationFrame(() => {
      if (tryFocusTarget()) {
        lastHandledExternalFocusRef.current = externalFocusRequestKey;
        return;
      }
      frame2 = window.requestAnimationFrame(() => {
        tryFocusTarget();
        // 第二帧完成尝试后消费本次定位信号，避免只读或禁用控件在后续普通编辑中反复抢焦
        lastHandledExternalFocusRef.current = externalFocusRequestKey;
      });
    });

    return () => {
      window.cancelAnimationFrame(frame1);
      if (frame2) {
        window.cancelAnimationFrame(frame2);
      }
    };
  }, [
    externalFocusRequestKey,
    externalFocusDefId,
    externalFocusStableId,
    externalFocusPointer,
    draft.stableId,
    activeTab,
    guided,
    step,
    publishDetailsOpen,
    moreSettingsOpen,
    scopedIdentifierEditing,
    showKeySelectors,
    sourceKind,
    permissionBlocked,
    isSaveInFlight,
    handleOpenProperty,
    onActiveTabChange,
  ]);

  // 响应来自提醒深链的 ?property= 定位：仅当目标属性确属当前已载入对象时打开抽屉，缺失时保持现状
  const externalPropertyRequestKey = externalPropertyTarget?.requestKey ?? 0;
  const externalPropertyObjectId = externalPropertyTarget?.objectId ?? '';
  const externalPropertyId = externalPropertyTarget?.propertyId ?? '';

  useEffect(() => {
    if (
      externalPropertyRequestKey <= 0 ||
      externalPropertyRequestKey === lastHandledExternalPropertyRef.current
    ) {
      return;
    }
    const current = draftRef.current;
    if (!current.stableId || current.stableId !== externalPropertyObjectId) {
      return;
    }
    lastHandledExternalPropertyRef.current = externalPropertyRequestKey;
    const matchedProp = current.properties.find((prop) => prop.stableId === externalPropertyId);
    if (matchedProp) {
      if (activeTab !== 'definition') {
        setActiveTab('definition');
        onActiveTabChange?.('definition');
      }
      setStep('properties');
      setSelectedPropertyRowKey(matchedProp.rowKey);
      setDrawerFocusRequest(null);
    }
    onExternalPropertyConsumed?.();
  }, [
    externalPropertyRequestKey,
    externalPropertyObjectId,
    externalPropertyId,
    draft.stableId,
    activeTab,
    onActiveTabChange,
    onExternalPropertyConsumed,
  ]);

  const objectFindingFor = (field: string): AnchoredFinding | undefined =>
    activeFindings.find((item) => item.target.kind === 'object' && item.target.field === field);

  const hasName = draft.name.trim().length > 0;
  const hasApiName = draft.apiName.trim().length > 0;
  const nameFinding = objectFindingFor('name');
  const apiNameFinding = objectFindingFor('apiName');
  const dataScopeFinding = objectFindingFor('dataScope');
  const plantPropertyFinding = objectFindingFor('plantPropertyId');
  const scopedIdentifierFindings = useMemo(
    () =>
      activeFindings.filter(
        (item) => item.target.kind === 'object' && isScopedIdentifierPointerField(item.target.field),
      ),
    [activeFindings],
  );
  const committedScopedValidation = useMemo(
    () =>
      draft.scopedIdentifier
        ? validateScopedIdentifierCandidate(draft, draft.scopedIdentifier)
        : null,
    [draft],
  );
  const inlineDataScopeError =
    committedScopedValidation?.dataScopeError ??
    (dataScopeFinding?.severity === 'blocking' ? dataScopeFinding.reason : undefined);
  const inlinePlantPropertyError =
    committedScopedValidation?.plantPropertyError ??
    (plantPropertyFinding?.severity === 'blocking' ? plantPropertyFinding.reason : undefined);

  const handleJumpToScope = useCallback(() => {
    const targetField =
      draftRef.current.dataScope === 'plant' && showKeySelectors ? 'plantPropertyId' : 'dataScope';
    if (guided) {
      setStep('source');
    } else {
      setPublishDetailsOpen(true);
    }
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const root = editorRootRef.current;
        const fieldNode = root?.querySelector<HTMLElement>(buildFieldSelector(targetField));
        if (fieldNode && typeof fieldNode.scrollIntoView === 'function') {
          fieldNode.scrollIntoView({ block: 'center' });
        }
        focusFieldInContainer(root, targetField);
      });
    });
  }, [guided, showKeySelectors]);

  // 未输入时不显示无关报错；输入后展示格式、重名或后端明确阻断错误
  const apiNameError = hasApiName
    ? nameCheck.status === 'invalid' || nameCheck.status === 'taken'
      ? nameCheck.message ?? undefined
      : apiNameFinding?.severity === 'blocking'
        ? apiNameFinding.reason
        : undefined
    : apiNameFinding?.severity === 'blocking'
      ? apiNameFinding.reason
      : undefined;
  const apiNameHint =
    !apiNameError && hasApiName
      ? nameCheck.message ??
        (apiNameFinding?.severity === 'warning' ? apiNameFinding.reason : undefined)
      : undefined;

  // API 名收在“更多设置”内；当 API 名格式/重名或后端校验报错时自动展开以便直接修改
  useEffect(() => {
    if (apiNameError) {
      setMoreSettingsOpen(true);
    }
  }, [apiNameError]);

  const statusMeta = getActiveSaveStatusMeta(saveStatus, draft.itemRevision);
  const domain = session.domains.find((d) => d.id === draft.domainId);
  const domainSwatchColor = domainColor(domain);
  const publishDetailsHint = useMemo(() => {
    const parts: string[] = [];
    if (sourceKind === 'table' && tableSource) {
      parts.push(`数据表 ${tableSource.main.name}`);
    } else if (sourceKind === 'action') {
      parts.push('行动供数');
    }
    if (draft.dataScope) {
      parts.push(DATA_SCOPE_LABELS[draft.dataScope]);
    }
    if (draft.grain.trim()) {
      parts.push('已填记录粒度');
    }
    return parts.join(' · ');
  }, [sourceKind, tableSource, draft.dataScope, draft.grain]);
  const hasImplementedInterfaces = (draft.implements?.length ?? 0) > 0;

  function handleAddAlias(): void {
    const trimmed = aliasInput.trim();
    if (!trimmed) {
      return;
    }
    if (!draft.aliases.some((existing) => existing.trim() === trimmed)) {
      updateDraft((prev) => ({
        ...prev,
        aliases: [...prev.aliases, trimmed],
      }));
    }
    setAliasInput('');
  }

  const showEmbeddedDrawer = Boolean(useEmbeddedPropertyDrawer && selectedProperty);
  const embeddedPropFindings = useMemo(
    () =>
      selectedProperty
        ? activeFindings.filter(
            (item) =>
              item.target.kind === 'property' && item.target.rowKey === selectedProperty.rowKey,
          )
        : [],
    [activeFindings, selectedProperty],
  );

  const apiNameInput = (
    <Input
      name="apiName"
      data-field="apiName"
      label="API 名"
      monospace
      disabled={permissionBlocked || status === 'active' || status === 'deprecated'}
      placeholder="自动生成，可修改"
      value={draft.apiName}
      error={apiNameError}
      hint={apiNameHint}
      onChange={(event) => {
        const value = event.target.value;
        apiNameTouchedRef.current = value.trim().length > 0;
        updateDraft((prev) => ({ ...prev, apiName: value }));
      }}
    />
  );

  const publication = publicationFindings(activeFindings);
  const editorTools = (
    <div className={styles.headerRight}>
      {/* 唯一待完善项入口并入标题栏右侧：多属性时随时可见，弹层展开且首存不推开名称框 */}
      {activeFindings.length > 0 && (
        <span data-testid="object-findings-panel">
          <Popover
            open={findingsExpanded}
            onOpenChange={setFindingsExpanded}
            align="end"
            side="bottom"
            sideOffset={6}
            className={styles.findingsPopover}
            trigger={
              <button
                type="button"
                className={styles.findingsTrigger}
                data-testid="object-findings-toggle"
              >
                <span>{publication.summary}</span>
                {findingsExpanded ? (
                  <IconChevronDown size={14} />
                ) : (
                  <IconChevronRight size={14} />
                )}
              </button>
            }
          >
            {findingsExpanded && (
              publication.groups.map((group) => (
                <ul key={group.label} className={styles.findingsList} aria-label={group.label}>
                  {group.items.map((finding) => {
                    const location = formatFindingLocation(finding, draft);
                    return (
                      <li key={finding.id} className={styles.findingItem}>
                        <button
                          type="button"
                          className={styles.findingButton}
                          onClick={() => handleSelectFinding(finding)}
                        >
                          <span className={styles.findingKind}>
                            {group.label}
                          </span>
                          <span className={styles.findingText}>
                            <span className={styles.findingReason}>{finding.reason}</span>
                            {location && !finding.reason.includes(location) && (
                              <span className={styles.findingLocation}>{location}</span>
                            )}
                          </span>
                          <span className={styles.findingJump}>定位</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ))
            )}
          </Popover>
        </span>
      )}

      {!guided && (
        <>
          <span data-testid="object-save-status" data-save-status={saveStatus}>
            {statusMeta ? <StatusDot tone={statusMeta.tone} label={statusMeta.label} /> : null}
          </span>
          {(saveStatus === 'dirty' ||
            (saveStatus === 'error' && !permissionBlocked && !conflict)) && (
            <Button
              size="sm"
              kind="secondary"
              data-testid="object-save-now"
              onClick={failedRetryPlan ? retryLastSave : saveNow}
            >
              {failedRetryPlan ? '重试上次保存' : '立即保存'}
            </Button>
          )}
        </>
      )}
      {objectLifecycleMenuItems.length > 0 && (
        <Menu
          trigger={
            <Button
              ref={lifecycleMenuTriggerRef}
              size="sm"
              kind="secondary"
              data-testid="object-lifecycle-menu"
            >
              更多
            </Button>
          }
          items={objectLifecycleMenuItems}
        />
      )}
    </div>
  );

  function selectStep(next: DraftStep): void {
    if (next !== 'properties') setSelectedPropertyRowKey(null);
    if (activeTab === 'relations') {
      setLinksRefreshToken((tick) => tick + 1);
      setActiveTab('definition');
      onActiveTabChange?.('definition');
    }
    setStep(next);
  }

  const editorMainContent = (
    <>
      {!guided && (
        <header className={cx(styles.header, compactHeader && styles.headerCompact)}>
          <div className={styles.titleRow}>
            <span className={styles.domainText}>
              <span
                className={styles.domainSwatch}
                style={{ backgroundColor: domainSwatchColor }}
                aria-hidden="true"
              />
              <span>所属分组：{domainName}</span>
            </span>
            <StatusDot
              tone={status === 'active' ? 'ok' : status === 'deprecated' ? 'warn' : 'idle'}
              label={DEFINITION_STATUS_LABELS[status]}
            />
          </div>
          {editorTools}
        </header>
      )}

      {draft.inOtherDraft && (
        <div className={styles.otherDraftNote} role="status">
          另一张改动单也在修改此对象类型。
        </div>
      )}

      {conflict && (
        <ConflictDiffPanel
          conflict={conflict}
          onReloadLatest={reloadConflictLatest}
          onAcceptLatest={acceptServerLatestOnConflict}
          onOverwriteWithLocal={overwriteWithLocalOnConflict}
        />
      )}

      {/* 保持定义区挂载（仅以 hidden 切换显示），防止切去“关系”页签时丢弃未保存输入或中断自动保存 */}
      <div className={styles.definitionPane} hidden={activeTab !== 'definition'}>
        {draft.status === 'deprecated' && draft.deprecation && (
          <DeprecationNotice
            targetKind="objectType"
            deprecation={draft.deprecation}
            changeId={writableChangeId}
            onEditDeprecation={!permissionBlocked ? () => setObjectDeprecateMode('edit') : undefined}
            onRestoreActive={!permissionBlocked ? () => setObjectRestoreOpen(true) : undefined}
            editButtonRef={editDeprecationBtnRef}
            restoreButtonRef={restoreActiveBtnRef}
            disabled={permissionBlocked}
          />
        )}

        {hiddenReplacementSaveAttempted &&
          hiddenReplacementBlocker.hasHiddenReplacement &&
          !conflict &&
          !permissionBlocked && (
            <div
              role="alert"
              className={styles.hiddenSaveGuard}
              data-testid="object-hidden-replacement-save-notice"
            >
              <p className={styles.hiddenSaveGuardText}>
                {hiddenReplacementBlocker.hasHiddenObjectReplacement
                  ? '原替代项当前无权查看，暂无法保存。请由有权查看替代项的成员处理，或主动变更停用信息后再保存。'
                  : `属性「${hiddenReplacementBlocker.hiddenPropertyNames.join('、')}」的原替代项当前无权查看，暂无法保存。请由有权查看替代项的成员处理，或主动变更其停用信息后再保存。`}
              </p>
              <Button
                size="sm"
                kind="secondary"
                data-testid="object-hidden-replacement-edit-action"
                onClick={() => {
                  if (hiddenReplacementBlocker.hasHiddenObjectReplacement) {
                    setObjectDeprecateMode('edit');
                  } else if (hiddenReplacementBlocker.hiddenPropertyRowKeys[0]) {
                    setPropertyLifecycleDialog({
                      kind: 'deprecate',
                      mode: 'edit',
                      rowKey: hiddenReplacementBlocker.hiddenPropertyRowKeys[0],
                    });
                  }
                }}
              >
                变更停用信息
              </Button>
            </div>
          )}

        {lastError && !conflict && (
          <ErrorNotice
            message={
              permissionBlocked
                ? `${lastError.detail || lastError.title} 本地输入已保留，可刷新改动单状态或返回发布版。`
                : lastError.detail || lastError.title
            }
            requestId={lastError.requestId ?? undefined}
            action={
              permissionBlocked ? (
                <div className={styles.errorActions}>
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      void activeChange.refresh();
                    }}
                  >
                    刷新改动单
                  </Button>
                  <Button size="sm" kind="ghost" onClick={activeChange.leaveChange}>
                    回到发布版
                  </Button>
                </div>
              ) : failedRetryPlan ? (
                <Button
                  size="sm"
                  kind="primary"
                  data-testid="object-retry-same-request"
                  onClick={retryLastSave}
                >
                  重试上次保存
                </Button>
              ) : (
                <Button size="sm" kind="secondary" onClick={saveNow}>
                  重新保存
                </Button>
              )
            }
          />
        )}


        {/* 隐藏非当前分区，保留别名输入、属性编辑和低频设置的展开状态。 */}
        <div className={styles.stepPane} hidden={guided && step !== 'naming'}>
          <section className={styles.section} aria-label="基本信息">
            <div className={styles.namingRow}>
              <ObjectVisualField
                value={{ icon, colorHue }}
                domainId={draft.domainId}
                disabled={permissionBlocked}
                onChange={(next) => updateDraft((prev) => ({
                  ...prev,
                  icon: next.icon,
                  colorHue: next.colorHue,
                }))}
              />
              <div className={styles.fieldStack}>
                <label htmlFor={nameFieldId} className={styles.fieldLabel}>
                  名称
                  <span className={styles.requiredMark} aria-hidden="true">
                    *
                  </span>
                </label>
                <Input
                  id={nameFieldId}
                  ref={nameInputRef}
                  name="name"
                  data-field="name"
                  required
                  aria-required="true"
                  disabled={permissionBlocked}
                  placeholder="输入对象名称"
                  value={draft.name}
                  error={hasName && nameFinding?.severity === 'blocking' ? nameFinding.reason : undefined}
                  onChange={(event) => {
                    const value = event.target.value;
                    updateDraft((prev) => {
                      if (apiNameTouchedRef.current || prev.status === 'active' || prev.status === 'deprecated') {
                        return { ...prev, name: value };
                      }
                      const nextApiName = value.trim()
                        ? suggestApiName(value, { style: 'pascal', fallbackPrefix: 'Object' })
                        : '';
                      return { ...prev, name: value, apiName: nextApiName };
                    });
                  }}
                />
              </div>
            </div>
            <Textarea
              name="description"
              data-field="description"
              label="说明"
              disabled={permissionBlocked}
              rows={2}
              placeholder="说明这个对象在业务中代表什么"
              value={draft.description}
              onChange={(event) => {
                const value = event.target.value;
                updateDraft((prev) => ({ ...prev, description: value }));
              }}
            />
          </section>

          {/* 已实现接口保持可见；未实现接口时收进更多设置避免新建首屏堆空段 */}
          {hasImplementedInterfaces && (
            <div data-field="implements">
              <ObjectInterfacesSection
                implementsList={draft.implements ?? []}
                properties={draft.properties}
                changeId={writableChangeId}
                disabled={permissionBlocked}
                onChangeImplements={(nextImplements) =>
                  updateDraft((prev) => ({
                    ...prev,
                    implements: nextImplements.length > 0 ? nextImplements : undefined,
                  }))
                }
              />
            </div>
          )}

          {/* 低频设置折叠区：API 名，与接口、标签、别名、查找前提、权威来源、可见性与状态 */}
          <section className={styles.disclosureSection} aria-label="更多对象设置">
            <button
              type="button"
              className={styles.disclosureTrigger}
              aria-expanded={moreSettingsOpen}
              data-testid="object-more-settings-toggle"
              onClick={() => setMoreSettingsOpen((open) => !open)}
            >
              {moreSettingsOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
              <span>更多设置</span>
            </button>

            {moreSettingsOpen && (
              <div className={styles.disclosureContent}>
                {apiNameInput}
                {!hasImplementedInterfaces && (
                  <div data-field="implements">
                    <ObjectInterfacesSection
                      implementsList={draft.implements ?? []}
                      properties={draft.properties}
                      changeId={writableChangeId}
                      disabled={permissionBlocked}
                      onChangeImplements={(nextImplements) =>
                        updateDraft((prev) => ({
                          ...prev,
                          implements: nextImplements.length > 0 ? nextImplements : undefined,
                        }))
                      }
                    />
                  </div>
                )}
                <div data-field="labels">
                  <LabelsEditor
                    value={draft.labels}
                    disabled={permissionBlocked}
                    onChange={(nextLabels) => updateDraft((prev) => ({ ...prev, labels: nextLabels }))}
                  />
                </div>

                <div data-field="aliases" className={styles.aliasSection}>
                  <div className={styles.aliasInputRow}>
                    <Input
                      name="aliases"
                      label="别名"
                      disabled={permissionBlocked}
                      placeholder="输入别名后点击添加或按回车"
                      value={aliasInput}
                      onChange={(event) => setAliasInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          handleAddAlias();
                        }
                      }}
                    />
                    <Button
                      size="sm"
                      kind="secondary"
                      disabled={permissionBlocked || !aliasInput.trim()}
                      onClick={handleAddAlias}
                    >
                      添加别名
                    </Button>
                    {draft.aliases.length > 0 && !permissionBlocked && (
                      <Button
                        size="sm"
                        kind="ghost"
                        onClick={() => updateDraft((prev) => ({ ...prev, aliases: [] }))}
                      >
                        清空
                      </Button>
                    )}
                  </div>

                  {draft.aliases.length > 0 && (
                    <div className={styles.aliasTags}>
                      {draft.aliases.map((alias, idx) => (
                        <span key={`${alias}-${idx}`} className={styles.aliasChip}>
                          <span>{alias}</span>
                          {!permissionBlocked && (
                            <button
                              type="button"
                              className={styles.aliasRemove}
                              aria-label={`移除别名 ${alias}`}
                              onClick={() =>
                                updateDraft((prev) => ({
                                  ...prev,
                                  aliases: prev.aliases.filter((_, i) => i !== idx),
                                }))
                              }
                            >
                              ×
                            </button>
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div data-field="lookupRequires">
                  <LookupRequiresSection
                    scopeKey={scopeKey}
                    changeId={writableChangeId}
                    objectStableId={draft.stableId}
                    properties={draft.properties}
                    value={draft.lookupRequires ?? []}
                    disabled={permissionBlocked}
                    refreshToken={linksRefreshToken}
                    findingMessage={objectFindingFor('lookupRequires')?.reason}
                    onChange={(nextRequires) =>
                      updateDraft((prev) => ({
                        ...prev,
                        lookupRequires: nextRequires.length > 0 ? nextRequires : undefined,
                      }))
                    }
                  />
                </div>

                <ScopedIdentifierSection
                  draft={draft}
                  disabled={permissionBlocked}
                  editing={scopedIdentifierEditing}
                  onEditingChange={setScopedIdentifierEditing}
                  findings={scopedIdentifierFindings}
                  onApply={(nextScoped) =>
                    updateDraft((prev) => ({
                      ...prev,
                      scopedIdentifier: nextScoped,
                    }))
                  }
                  onRemove={() =>
                    updateDraft((prev) => ({
                      ...prev,
                      scopedIdentifier: undefined,
                    }))
                  }
                  onJumpToScope={handleJumpToScope}
                />

                <div className={styles.twoColGrid}>
                  <div className={styles.selectWithClear}>
                    <Input
                      name="systemOfRecord"
                      data-field="systemOfRecord"
                      label="权威来源"
                      disabled={permissionBlocked}
                      placeholder="最初记录该数据的业务系统名称"
                      value={draft.systemOfRecord}
                      onChange={(event) => {
                        const value = event.target.value;
                        updateDraft((prev) => ({ ...prev, systemOfRecord: value }));
                      }}
                    />
                    {draft.systemOfRecord && !permissionBlocked && (
                      <Button
                        size="sm"
                        kind="ghost"
                        onClick={() => updateDraft((prev) => ({ ...prev, systemOfRecord: '' }))}
                      >
                        清除
                      </Button>
                    )}
                  </div>

                  <div data-field="visibility">
                    <Select
                      label="可见性"
                      disabled={permissionBlocked}
                      options={VISIBILITY_OPTIONS}
                      value={draft.visibility || UNSET_VALUE}
                      onValueChange={(nextValue) => {
                        const resolved =
                          !nextValue || nextValue === UNSET_VALUE
                            ? ''
                            : (nextValue as EditableObjectDraft['visibility']);
                        updateDraft((prev) => ({ ...prev, visibility: resolved }));
                      }}
                    />
                  </div>
                </div>

                <div className={styles.metaFooterRow}>
                  <span className={styles.metaLabel}>当前状态</span>
                  <StatusDot
                    tone={
                      draft.status === 'active'
                        ? 'ok'
                        : draft.status === 'deprecated'
                          ? 'warn'
                          : 'idle'
                    }
                    label={DEFINITION_STATUS_LABELS[draft.status]}
                  />
                </div>
              </div>
            )}
          </section>
        </div>

        <div className={styles.stepPane} hidden={guided && step !== 'properties'}>
          {/* 记忆化属性区：仅在属性或关键标记变动时重绘 */}
          <PropertyTableSection
            properties={draft.properties}
            objectSourceKind={sourceKind}
            objectStatus={status}
            objectIsPublished={effectiveObjectIsPublished}
            tableSource={tableSource ?? null}
            primaryKeyRowKey={primaryKeyRowKey}
            titleRowKey={titleRowKey}
            plantRowKey={plantRowKey}
            selectedPropertyRowKey={selectedPropertyRowKey}
            showPlantOption={draft.dataScope === 'plant'}
            disabled={permissionBlocked}
            publishedPropertyIds={baseline.status === 'ready' ? publishedPropertyIds : undefined}
            onAddProperty={handleAddProperty}
            onAddSharedProperty={handleOpenAddSharedProperty}
            onOpenProperty={handleOpenProperty}
            onTogglePrimaryKey={handleTogglePrimaryKey}
            onToggleTitle={handleToggleTitle}
            onTogglePlantProperty={handleTogglePlantProperty}
            onMoveProperty={handleMoveProperty}
            onDeleteProperty={handleRequestDeleteProperty}
            onRequestDeprecateProperty={handleRequestDeprecateProperty}
            onRequestRestoreProperty={handleRequestRestoreProperty}
            onRequestRemovePublishedProperty={handleRequestRemovePublishedProperty}
          />
        </div>

        {(!guided || step === 'source' || (step === 'properties' && showKeyPickers)) && (
          <div className={guided ? styles.stepPane : styles.disclosureSection}>
            {!guided && (
              <button
                type="button"
                className={styles.disclosureTrigger}
                aria-expanded={publishDetailsOpen}
                data-testid="object-publish-details-toggle"
                onClick={() => setPublishDetailsOpen((open) => !open)}
              >
                {publishDetailsOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
                <span>来源与数据范围</span>
                <span className={styles.disclosureHint}>{publishDetailsHint}</span>
              </button>
            )}
            {(guided || publishDetailsOpen) && (
              <div className={styles.disclosureContent}>
                <SourceAndScopeSection
                  properties={draft.properties}
                  sourceKind={sourceKind}
                  tableSource={tableSource ?? null}
                  objectStatus={status}
                  objectIsPublished={effectiveObjectIsPublished}
                  dataScope={draft.dataScope}
                  primaryKeyRowKey={primaryKeyRowKey}
                  hasPrimaryKeyRef={Boolean(draft.primaryKey)}
                  titleRowKey={titleRowKey}
                  hasTitleRef={Boolean(draft.title)}
                  plantRowKey={plantRowKey}
                  hasPlantRef={Boolean(draft.plantProperty)}
                  disabled={permissionBlocked}
                  sectionPart={guided ? (step === 'properties' ? 'keys' : 'source') : 'all'}
                  hideHeading
                  onSourceKindChange={handleSourceKindChange}
                  onDataScopeChange={handleDataScopeChange}
                  onPrimaryKeyRowChange={handlePrimaryKeyRowChange}
                  onTitleRowChange={handleTitleRowChange}
                  onPlantRowChange={handlePlantRowChange}
                  onOpenMappingWizard={onOpenMappingWizard ? handleOpenMappingWizard : undefined}
                  mappingBusy={saveStatus === 'saving'}
                  dataScopeError={inlineDataScopeError}
                  plantPropertyError={inlinePlantPropertyError}
                />
                {(!guided || step === 'source') && (
                  <Input
                    name="grain"
                    data-field="grain"
                    label="一条记录代表什么"
                    disabled={permissionBlocked}
                    placeholder="每行记录什么，用哪个编号区分"
                    value={draft.grain}
                    onChange={(event) => {
                      const value = event.target.value;
                      updateDraft((prev) => ({ ...prev, grain: value }));
                    }}
                  />
                )}
              </div>
            )}
          </div>
        )}

        {guided && step === 'review' && (
          <ObjectDraftReview
            draft={draft}
            domainName={domainName}
            primaryKey={primaryKeyRowKey}
            title={titleRowKey}
            scopeProperty={plantRowKey}
            onStepChange={selectStep}
          />
        )}
      </div>

      {relationsContent && activeTab === 'relations' && (
        <div className={styles.relationsPane} data-testid="object-draft-relations-tab">
          {relationsContent}
        </div>
      )}

      <SharedPropertyPickerDialog
        open={sharedPickerOpen}
        onOpenChange={setSharedPickerOpen}
        changeId={writableChangeId}
        title="使用共享属性添加新属性"
        onSelect={handleConfirmAddSharedProperty}
      />

      <DeprecationDialog
        open={objectDeprecateMode !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setObjectDeprecateMode(null);
          }
        }}
        mode={objectDeprecateMode ?? 'deprecate'}
        targetKind="objectType"
        targetName={draft.name.trim() || draft.apiName.trim() || '未命名对象类型'}
        targetStableId={draft.stableId}
        changeId={writableChangeId}
        initialDeprecation={objectDeprecateMode === 'edit' ? draft.deprecation : undefined}
        initialHiddenReplacement={
          objectDeprecateMode === 'edit' && isReplacementHidden(draft.status, draft.deprecation)
        }
        finalFocus={
          objectDeprecateMode === 'edit' && editDeprecationBtnRef.current
            ? editDeprecationBtnRef
            : lifecycleMenuTriggerRef
        }
        onConfirm={handleConfirmObjectDeprecation}
      />

      <RestoreActiveDialog
        open={objectRestoreOpen}
        onOpenChange={setObjectRestoreOpen}
        targetKind="objectType"
        targetName={draft.name.trim() || draft.apiName.trim() || '未命名对象类型'}
        finalFocus={restoreActiveBtnRef.current ? restoreActiveBtnRef : lifecycleMenuTriggerRef}
        onConfirm={handleConfirmObjectRestore}
      />

      {draft.stableId && writableChange && (
        <RemoveObjectDialog
          open={objectRemoveOpen}
          onOpenChange={setObjectRemoveOpen}
          stableId={draft.stableId}
          objectName={draft.name.trim() || draft.apiName.trim() || '未命名对象类型'}
          draftStatus={draft.status}
          itemEtag={draft.itemEtag}
          isSaveInFlight={saveStatus === 'saving'}
          baseline={baseline}
          activeChange={activeChange}
          writableChange={writableChange}
          finalFocus={lifecycleMenuTriggerRef}
          onBeforeMutate={cancelPendingAutoSave}
          onSwitchToDeprecate={() => setObjectDeprecateMode('deprecate')}
          onRemoved={() => {
            if (draft.stableId) {
              onObjectRemovedOrWithdrawn?.({
                stableId: draft.stableId,
                kind: 'removed',
                wasPublished: baseline.isPublished,
              });
            }
          }}
        />
      )}

      {draft.stableId && draft.itemEtag && writableChange && (
        <WithdrawObjectDraftDialog
          open={objectWithdrawOpen}
          onOpenChange={setObjectWithdrawOpen}
          stableId={draft.stableId}
          objectName={draft.name.trim() || draft.apiName.trim() || '未命名对象类型'}
          itemEtag={draft.itemEtag}
          isPublished={baseline.isPublished}
          hasUnsavedChanges={hasUnsavedChanges}
          isSaveInFlight={saveStatus === 'saving'}
          activeChange={activeChange}
          writableChange={writableChange}
          finalFocus={lifecycleMenuTriggerRef}
          onBeforeMutate={cancelPendingAutoSave}
          onWithdrawn={() => {
            if (draft.stableId) {
              onObjectRemovedOrWithdrawn?.({
                stableId: draft.stableId,
                kind: 'withdrawn',
                wasPublished: baseline.isPublished,
              });
            }
          }}
        />
      )}

      {(() => {
        if (!propertyLifecycleDialog) {
          return null;
        }
        const targetProp = draft.properties.find(
          (prop) => prop.rowKey === propertyLifecycleDialog.rowKey,
        );
        if (!targetProp) {
          return null;
        }
        const propName = targetProp.name.trim() || targetProp.apiName.trim() || '未命名属性';
        if (propertyLifecycleDialog.kind === 'deprecate') {
          const candidates = draft.properties
            .filter(
              (prop): prop is EditableProperty & { stableId: string } =>
                Boolean(prop.stableId) &&
                prop.rowKey !== targetProp.rowKey &&
                prop.status !== 'deprecated',
            )
            .map((prop) => ({
              stableId: prop.stableId,
              name: prop.name.trim() || prop.apiName.trim() || '未命名属性',
              apiName: prop.apiName.trim(),
            }));
          return (
            <DeprecationDialog
              open
              onOpenChange={(nextOpen) => {
                if (!nextOpen) {
                  setPropertyLifecycleDialog(null);
                }
              }}
              mode={propertyLifecycleDialog.mode}
              targetKind="property"
              targetName={propName}
              targetStableId={targetProp.stableId ?? null}
              changeId={writableChangeId}
              initialDeprecation={
                propertyLifecycleDialog.mode === 'edit' ? targetProp.deprecation : undefined
              }
              initialHiddenReplacement={
                propertyLifecycleDialog.mode === 'edit' &&
                isReplacementHidden(targetProp.status, targetProp.deprecation)
              }
              propertyCandidates={candidates}
              onConfirm={(deprecation) => {
                handleUpdateProperty(targetProp.rowKey, (prev) => ({
                  ...prev,
                  status: 'deprecated',
                  deprecation,
                }));
                saveNow();
              }}
            />
          );
        }
        if (propertyLifecycleDialog.kind === 'restore') {
          return (
            <RestoreActiveDialog
              open
              onOpenChange={(nextOpen) => {
                if (!nextOpen) {
                  setPropertyLifecycleDialog(null);
                }
              }}
              targetKind="property"
              targetName={propName}
              onConfirm={() => {
                handleUpdateProperty(targetProp.rowKey, (prev) => ({
                  ...prev,
                  status: 'active',
                  deprecation: undefined,
                }));
                saveNow();
              }}
            />
          );
        }
        const publishedPropBaseline = targetProp.stableId
          ? (baseline.publishedPropsById.get(targetProp.stableId) ?? null)
          : null;
        return (
          <RemovePropertyDialog
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                setPropertyLifecycleDialog(null);
              }
            }}
            draft={draft}
            property={targetProp}
            publishedBaseline={publishedPropBaseline}
            changeId={writableChangeId}
            isPrimaryKey={primaryKeyRowKey === targetProp.rowKey}
            isTitle={titleRowKey === targetProp.rowKey}
            isPlantProperty={plantRowKey === targetProp.rowKey}
            onSwitchToDeprecate={() =>
              setPropertyLifecycleDialog({
                kind: 'deprecate',
                mode: 'deprecate',
                rowKey: targetProp.rowKey,
              })
            }
            onConfirmRemove={() => {
              handleDeleteProperty(targetProp.rowKey);
              saveNow();
            }}
          />
        );
      })()}

      {exitGuard && (
        <Dialog
          open
          size="sm"
          title={exitGuard.kind === 'saving' ? '正在保存草稿' : '有未保存的修改'}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setExitGuard(null);
            }
          }}
          footer={
            <div className={styles.exitGuardFooter}>
              <Button
                size="sm"
                kind="secondary"
                data-testid="object-exit-stay"
                onClick={() => setExitGuard(null)}
              >
                继续编辑
              </Button>
              {exitGuard.kind === 'saving' ? (
                <Button
                  size="sm"
                  kind="primary"
                  data-testid="object-exit-wait-finish"
                  onClick={() => {
                    const targetDest = exitGuard.destination;
                    setExitGuard(null);
                    setPendingExitDestination(targetDest);
                  }}
                >
                  保存完成后退出
                </Button>
              ) : (
                <Button
                  size="sm"
                  kind="danger"
                  data-testid="object-exit-discard"
                  onClick={() => {
                    const targetDest = exitGuard.destination;
                    discardLocalDraft();
                    completeExit(targetDest, true);
                  }}
                >
                  放弃未保存修改
                </Button>
              )}
            </div>
          }
        >
          <p className={styles.exitGuardText} data-testid="object-exit-guard-dialog">
            {exitGuard.kind === 'saving'
              ? '当前修改正在保存，可等待保存完成后自动退出，或继续留在编辑页。'
              : conflict
                ? '当前草稿存在版本冲突。退出将仅放弃本次未解决的本地修改，不会删除已保存草稿。'
                : lastError
                  ? '上次保存尚未成功。退出将仅放弃本次未保存的本地修改，不会影响已保存版本。'
                  : '退出将仅放弃本次未保存的本地修改，已保存草稿、改动单及其他对象保持不变。'}
          </p>
        </Dialog>
      )}
    </>
  );

  if (!useEmbeddedPropertyDrawer) {
    return (
      <div
        ref={editorRootRef}
        className={cx(styles.root, compactHeader && styles.rootCompact, guided && styles.guided)}
        data-testid="object-draft-editor"
      >
        {guided ? (
          <ObjectDraftGuide
            step={step}
            onStepChange={selectStep}
            domainName={domainName}
            newObject={isNewObject}
            hasWritableChange={Boolean(writableChange)}
            draft={draft}
            saveStatus={saveStatus}
            dirty={hasUnsavedChanges}
            canSave={
              !permissionBlocked &&
              !conflict &&
              !autoSavePaused &&
              !draftRequestPending &&
              hasMeaningfulContent
            }
            retry={Boolean(failedRetryPlan)}
            pendingExit={pendingExitDestination !== null}
            onSave={failedRetryPlan ? retryLastSave : saveNow}
            onFinish={() => requestExit('detail')}
            onExit={() => requestExit('detail')}
            tools={editorTools}
            showRelations={activeTab === 'relations'}
            onShowRelations={
              relationsContent
                ? () => {
                    setSelectedPropertyRowKey(null);
                    setActiveTab('relations');
                    onActiveTabChange?.('relations');
                  }
                : undefined
            }
          >
            {editorMainContent}
          </ObjectDraftGuide>
        ) : (
          editorMainContent
        )}
      </div>
    );
  }

  return (
    <div
      ref={editorRootRef}
      className={cx(
        styles.embeddedShell,
        showEmbeddedDrawer && styles.embeddedShellSplit,
      )}
      data-testid="object-draft-editor"
    >
      <div className={cx(styles.embeddedMain, compactHeader && styles.rootCompact)}>
        {editorMainContent}
      </div>
      {showEmbeddedDrawer && selectedProperty && (
        <aside
          className={styles.embeddedDrawer}
          aria-label="编辑属性"
          data-testid="object-embedded-property-drawer"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setSelectedPropertyRowKey(null);
            }
          }}
        >
          <div className={styles.embeddedDrawerHeader}>
            <div className={styles.embeddedDrawerHeading}>
              <h3 className={styles.embeddedDrawerTitle}>编辑属性</h3>
              <span className={styles.embeddedDrawerSubtitle}>
                {selectedProperty.name.trim() || selectedProperty.apiName.trim() || '未命名属性'}
              </span>
            </div>
            <button
              type="button"
              className={styles.embeddedDrawerClose}
              aria-label="关闭属性编辑"
              onClick={() => setSelectedPropertyRowKey(null)}
            >
              <IconClose size={15} />
            </button>
          </div>
          <div ref={embeddedDrawerBodyRef} className={styles.embeddedDrawerBody}>
            <EditablePropertyDrawer
              key={selectedProperty.rowKey}
              property={selectedProperty}
              allProperties={draft.properties}
              changeId={writableChangeId}
              objectSourceKind={sourceKind}
              objectStatus={status}
              objectIsPublished={effectiveObjectIsPublished}
              tableSource={tableSource ?? null}
              isPrimaryKey={primaryKeyRowKey === selectedProperty.rowKey}
              isTitle={titleRowKey === selectedProperty.rowKey}
              isPlantProperty={plantRowKey === selectedProperty.rowKey}
              showPlantOption={draft.dataScope === 'plant'}
              disabled={permissionBlocked}
              findings={embeddedPropFindings}
              requestedField={drawerFocusRequest?.fieldName ?? null}
              onChange={(updater) => handleUpdateProperty(selectedProperty.rowKey, updater)}
              onTogglePrimaryKey={(checked) =>
                handleTogglePrimaryKey(selectedProperty.rowKey, checked)
              }
              onToggleTitle={(checked) => handleToggleTitle(selectedProperty.rowKey, checked)}
              onTogglePlantProperty={(checked) =>
                handleTogglePlantProperty(selectedProperty.rowKey, checked)
              }
              onOpenMappingWizard={onOpenMappingWizard ? handleOpenMappingFromDrawer : undefined}
              mappingBusy={saveStatus === 'saving'}
              isPropertyPublished={
                baseline.status === 'ready'
                  ? Boolean(
                      selectedProperty.stableId &&
                        publishedPropertyIds.has(selectedProperty.stableId),
                    )
                  : Boolean(selectedProperty.isPublished)
              }
              onSelectPropertyByStableId={handleSelectPropertyByStableId}
              onOpenDeprecateProperty={(mode) =>
                handleRequestDeprecateProperty(selectedProperty.rowKey, mode)
              }
              onOpenRestoreProperty={() => handleRequestRestoreProperty(selectedProperty.rowKey)}
              onOpenRemovePublishedProperty={() =>
                handleRequestRemovePublishedProperty(selectedProperty.rowKey)
              }
              onDelete={() => handleRequestDeleteProperty(selectedProperty.rowKey)}
            />
          </div>
          <div className={styles.embeddedDrawerFooter}>
            <Button
              size="sm"
              kind="secondary"
              data-testid="object-embedded-property-done"
              onClick={() => setSelectedPropertyRowKey(null)}
            >
              完成属性编辑
            </Button>
          </div>
        </aside>
      )}
    </div>
  );
}
