// 从表建对象与确认映射向导主 Hook：协调作用域恢复、向导编辑操作与幂等提交重试；查询与扩展表检索拆分至专用 Hook。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WizardObjectFieldPatch } from './MappingDetailsStep';
import { useRequestClient } from '../../../app/session/SessionContext';
import type { WritableChangeContext } from '../../../app/WorkspaceContext';
import type { DataTableDetailRecord } from '../../../shared/api/dataTables';
import {
  createObjectDraft,
  type DataProfile,
  type DataTableDetail,
  type DefinitionSummary,
  type ObjectDraftReceipt,
  type ObjectProposal,
  saveObjectDraft,
  type SourceColumn,
} from '../../../shared/api/definitions';
import type { ParsedProblem, QueryKeyScope } from '../../../shared/api/requests';
import {
  mapSourceColumnBaseType,
  type TableProfileLoader,
  type TableSelectionPayload,
} from '../../../shared/data-assets';
import { suggestApiName } from '../../../shared/reusable';
import {
  type AnchoredFinding,
  buildSummaryFromDraft,
  createLocalStableKey,
  type EditableObjectDraft,
  serializeObjectDraft,
} from '../model/draftModel';
import {
  buildSavePlan,
  extractSaveProblem,
  isUncertainSaveFailure,
  type ObjectSavePlan,
  reconcileReceiptIntoDraft,
} from '../model/saveEngine';
import {
  buildObjectTypesScopeKey,
  type ObjectTypesScopeDescriptor,
} from '../model/scopeStore';
import {
  acceptRenamedColumnInWizard,
  addExtensionTableToWizard,
  applyMainTableSelection,
  bindWizardPropertyToColumn,
  buildDraftFromWizardState,
  createInitialMappingWizardState,
  type MappingWizardMode,
  type MappingWizardState,
  type MappingWizardStepId,
  removeExtensionTableFromWizard,
  validateWizardBeforeCommit,
  type WizardCommitValidation,
  type WizardMappingProperty,
} from './mappingModel';
import {
  buildMappingWizardTargetKey,
  getScopedMappingWizardState,
  hasMeaningfulWizardDraft,
  setScopedMappingWizardState,
} from './mappingStore';
import {
  buildProposalFlightKey,
  releaseProposalFlightIfIdle,
} from './proposalFlight';
import {
  type ExtensionPreviewEntry,
  type MainPrimaryKeyTarget,
  useExtensionCandidates,
} from './useExtensionCandidates';
import { useMappingQueries } from './useMappingQueries';
import { useTitlePreview } from './useTitlePreview';

export { buildExtensionPreviewMapKey, type ExtensionPreviewEntry } from './useExtensionCandidates';

export interface MappingWizardCommitPayload {
  readonly draft: EditableObjectDraft;
  readonly activeFindings: readonly AnchoredFinding[];
  readonly summary: DefinitionSummary;
  readonly receipt: ObjectDraftReceipt;
  readonly etag: string;
  readonly wasNew: boolean;
  readonly editorKey: string;
  readonly hasPendingEditsAfterCommit: boolean;
}

export interface UseTableMappingWizardOptions {
  open: boolean;
  mode: MappingWizardMode;
  scope: ObjectTypesScopeDescriptor;
  queryScope: QueryKeyScope;
  domainId: string;
  writableChange: WritableChangeContext | null;
  existingDraft: EditableObjectDraft | null;
  /** 从数据资产直达时已重新核验的主表详情，用于跳过重复选表直接进入主键与映射配置。 */
  preselectedTable?: DataTableDetailRecord | null;
  onCommitted: (payload: MappingWizardCommitPayload) => void;
  /** 用户明确点击“取消”放弃本次未提交草稿时触发（不含待确认提交的“稍后确认”）。 */
  onCancel?: () => void;
  onClose: () => void;
}

export interface UseTableMappingWizardResult {
  state: MappingWizardState;
  validation: WizardCommitValidation;
  proposal: ObjectProposal | null;
  proposalLoading: boolean;
  proposalError: ParsedProblem | null;
  retryProposal: () => void;
  mainProfile: DataProfile | null;
  titlePreviewTitles: readonly string[];
  reviewLoading: boolean;
  reviewError: ParsedProblem | null;
  retryReview: () => void;
  extensionReviewErrors: Readonly<Record<string, ParsedProblem>>;
  retryExtensionReview: (extensionTableId: string) => void;
  loadTablePickerProfile: TableProfileLoader;
  handleTablePicked: (payload: TableSelectionPayload, candidateKey?: string) => void;
  goToStep: (step: MappingWizardStepId) => void;
  updateProperty: (
    rowKey: string,
    updater: (prop: WizardMappingProperty) => WizardMappingProperty,
  ) => void;
  togglePropertySelected: (rowKey: string, selected: boolean) => void;
  addActionProperty: () => void;
  removeActionProperty: (rowKey: string) => void;
  bindPropertyToColumn: (rowKey: string, tableId: string, column: SourceColumn) => void;
  convertPropertyToAction: (rowKey: string) => void;
  acceptRenamedColumn: (rowKey: string) => void;
  selectAllSupportedColumns: (selected: boolean) => void;
  setObjectField: (patch: WizardObjectFieldPatch) => void;
  extensionsPanelOpen: boolean;
  setExtensionsPanelOpen: (open: boolean) => void;
  canQueryExtensions: boolean;
  extSearchInput: string;
  setExtSearchInput: (value: string) => void;
  extCandidates: readonly DataTableDetail[];
  extLoading: boolean;
  extError: ParsedProblem | null;
  extPageIndex: number;
  extHasNextPage: boolean;
  extHasPrevPage: boolean;
  goToNextExtPage: () => void;
  goToPrevExtPage: () => void;
  retryExtCandidates: () => void;
  extensionPreviews: Readonly<Record<string, ExtensionPreviewEntry>>;
  previewExtensionKey: (extDetail: DataTableDetail, keyColumn: SourceColumn) => void;
  addExtensionTable: (extDetail: DataTableDetail, keyColumn: SourceColumn) => void;
  removeExtensionTable: (extensionTableId: string) => void;
  committing: boolean;
  commitError: ParsedProblem | null;
  canRetryCommit: boolean;
  baseDraftConflict: boolean;
  resetFromLatestDraft: () => void;
  confirmAndCommit: () => void;
  retryCommit: () => void;
  cancelWizard: () => void;
  dismissWizard: () => void;
}

function serializeDraftFingerprint(draft: EditableObjectDraft): string {
  const serialized = serializeObjectDraft(draft, {
    includeObjectStableId: Boolean(draft.stableId),
    usePropertyRefs: true,
  });
  return JSON.stringify(serialized.document);
}

/** 判定当前编辑器草稿相对向导基线是否已变更：优先 O(1) 核对修订/ETag，版本一致时按需序列化正文比对。 */
function hasBaseDraftDrifted(
  baseline: EditableObjectDraft | null,
  current: EditableObjectDraft | null,
): boolean {
  if (!baseline || !current || baseline === current) {
    return false;
  }
  if (
    baseline.stableId !== current.stableId ||
    baseline.itemRevision !== current.itemRevision ||
    baseline.itemEtag !== current.itemEtag ||
    baseline.isPublished !== current.isPublished ||
    baseline.status !== current.status ||
    baseline.domainId !== current.domainId
  ) {
    return true;
  }
  return serializeDraftFingerprint(baseline) !== serializeDraftFingerprint(current);
}

function resolveInitialWizardState(
  mode: MappingWizardMode,
  scope: ObjectTypesScopeDescriptor,
  targetKey: string,
  domainId: string,
  existingDraft: EditableObjectDraft | null,
  preselectedTable: DataTableDetailRecord | null,
): MappingWizardState {
  const restored = getScopedMappingWizardState(scope, targetKey);
  if (restored && restored.mode === mode && restored.domainId === domainId) {
    // 严格保留恢复时原有的基线草稿与版本，绝不偷换成最新 ETag/修订
    if (
      preselectedTable &&
      !restored.pendingCommitPlan &&
      restored.mainTableBinding?.tableId === preselectedTable.data.table.id
    ) {
      const refreshed =
        restored.mainTableDetail?.table.revision !== preselectedTable.data.table.revision
          ? applyMainTableSelection(restored, preselectedTable.data, preselectedTable.etag)
          : restored;
      return refreshed.step === 'table' ? { ...refreshed, step: mode === 'create' ? 'naming' : 'properties' } : refreshed;
    }
    if (preselectedTable && mode === 'create' && !hasMeaningfulWizardDraft(restored)) {
      const base = createInitialMappingWizardState(mode, domainId, existingDraft);
      return {
        ...applyMainTableSelection(base, preselectedTable.data, preselectedTable.etag),
        step: 'naming',
      };
    }
    return restored;
  }
  const initial = createInitialMappingWizardState(mode, domainId, existingDraft);
  if (preselectedTable && mode === 'create') {
    return {
      ...applyMainTableSelection(initial, preselectedTable.data, preselectedTable.etag),
      step: 'naming',
    };
  }
  return initial;
}

/** 驱动从表建对象、手工草稿补来源与已映射对象修改映射的完整向导状态。 */
export function useTableMappingWizard({
  open,
  mode,
  scope,
  queryScope,
  domainId,
  writableChange,
  existingDraft,
  preselectedTable = null,
  onCommitted,
  onCancel,
  onClose,
}: UseTableMappingWizardOptions): UseTableMappingWizardResult {
  const requestClient = useRequestClient();

  const scopeKey = buildObjectTypesScopeKey(scope);
  const targetKey = buildMappingWizardTargetKey(mode, domainId, existingDraft);
  const preselectedSignature = preselectedTable
    ? `${preselectedTable.data.table.id}:${preselectedTable.data.table.revision}`
    : '';
  const instanceIdentity = `${scopeKey}::${mode}::${domainId}::${targetKey}::${preselectedSignature}`;
  const resetToken = `${instanceIdentity}::${open ? '1' : '0'}`;

  const [state, setState] = useState<MappingWizardState>(() =>
    resolveInitialWizardState(mode, scope, targetKey, domainId, existingDraft, preselectedTable),
  );
  const stateRef = useRef<MappingWizardState>(state);
  stateRef.current = state;

  const prevIdentityRef = useRef(instanceIdentity);
  const prevOpenRef = useRef(open);
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;
  const activeIdentityRef = useRef(instanceIdentity);
  activeIdentityRef.current = instanceIdentity;
  const existingDraftRef = useRef<EditableObjectDraft | null>(existingDraft);
  existingDraftRef.current = existingDraft;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 记录正从第 1 步交接给第 2 步的在途建议请求键，确保同表点击继续时复用同一请求而不被选表器卸载取消
  const retainedProposalFlightKeyRef = useRef<string | null>(null);
  // 记录当前实例正在发送中的提交计划，绑定到对应实例身份，防止发送期间新输入覆写或跨作用域串用
  const inFlightCommitRef = useRef<{
    readonly identity: string;
    readonly plan: ObjectSavePlan;
  } | null>(null);

  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<ParsedProblem | null>(
    () => state.pendingCommitError,
  );

  // 更新向导状态并递增本地版本号；绝不自动清除 pendingCommitPlan，保证网络结果未明时同键重试
  const commitState = useCallback(
    (
      updater: (prev: MappingWizardState) => MappingWizardState,
      options?: { readonly bumpVersion?: boolean },
    ) => {
      const bump = options?.bumpVersion ?? true;
      setState((prev) => {
        const rawNext = updater(prev);
        if (rawNext === prev) {
          return prev;
        }
        const next: MappingWizardState = bump
          ? { ...rawNext, localVersion: prev.localVersion + 1 }
          : rawNext;
        stateRef.current = next;
        const inFlight = inFlightCommitRef.current;
        const persisted =
          inFlight &&
          inFlight.identity === activeIdentityRef.current &&
          !next.pendingCommitPlan
            ? { ...next, pendingCommitPlan: inFlight.plan }
            : next;
        setScopedMappingWizardState(scope, targetKey, persisted);
        return next;
      });
    },
    [scope, targetKey],
  );

  // 打开向导或授权/域/改动单/目标变化时恢复或重置状态，切换身份时立即断开在途提交引用
  useEffect(() => {
    const identityChanged = prevIdentityRef.current !== instanceIdentity;
    const justOpened = open && !prevOpenRef.current;
    prevIdentityRef.current = instanceIdentity;
    prevOpenRef.current = open;

    if (identityChanged) {
      inFlightCommitRef.current = null;
    }

    if (!open || (!identityChanged && !justOpened)) {
      return;
    }

    const nextState = resolveInitialWizardState(
      mode,
      scope,
      targetKey,
      domainId,
      existingDraft,
      preselectedTable,
    );
    stateRef.current = nextState;
    setState(nextState);
    setScopedMappingWizardState(scope, targetKey, nextState);
    setCommitError(nextState.pendingCommitError);
    setCommitting(false);
  }, [domainId, existingDraft, instanceIdentity, mode, open, preselectedTable, scope, targetKey]);

  // 关闭向导或卸载时释放已无等待方的在途建议请求
  useEffect(() => {
    if (!open && retainedProposalFlightKeyRef.current) {
      const oldKey = retainedProposalFlightKeyRef.current;
      retainedProposalFlightKeyRef.current = null;
      releaseProposalFlightIfIdle(oldKey);
    }
    return () => {
      if (retainedProposalFlightKeyRef.current) {
        const oldKey = retainedProposalFlightKeyRef.current;
        retainedProposalFlightKeyRef.current = null;
        releaseProposalFlightIfIdle(oldKey);
      }
    };
  }, [open]);

  const queryState = useMappingQueries({
    open,
    domainId,
    queryScope,
    state,
    commitState,
    retainedProposalFlightKeyRef,
    resetToken,
  });

  // 扩展表候选与样本匹配预览
  const mainPrimaryKey = useMemo<MainPrimaryKeyTarget | null>(() => {
    if (!state.mainTableDetail || !state.primaryKeyRowKey) {
      return null;
    }
    const pkProp = state.properties.find((prop) => prop.rowKey === state.primaryKeyRowKey);
    if (
      !pkProp ||
      pkProp.origin !== 'main-column' ||
      !pkProp.columnBinding ||
      (pkProp.baseType !== 'string' && pkProp.baseType !== 'integer')
    ) {
      return null;
    }
    return { binding: pkProp.columnBinding, baseType: pkProp.baseType };
  }, [state.mainTableDetail, state.primaryKeyRowKey, state.properties]);

  const extensionState = useExtensionCandidates({
    open,
    domainId,
    queryScope,
    mainTableDetail: state.mainTableDetail,
    mainPrimaryKey,
    initialPanelOpen: state.extensions.length > 0,
    resetToken,
  });

  const handleTablePicked = useCallback(
    (payload: TableSelectionPayload, candidateKey?: string) => {
      const prevRetained = retainedProposalFlightKeyRef.current;
      const nextRetained =
        domainId && !payload.table.inUse
          ? buildProposalFlightKey(queryScope, {
              domainId,
              tableId: payload.table.id,
              revision: payload.table.revision,
            })
          : null;
      retainedProposalFlightKeyRef.current = nextRetained;
      if (prevRetained && prevRetained !== nextRetained) {
        releaseProposalFlightIfIdle(prevRetained);
      }

      if (!stateRef.current.pendingCommitPlan) {
        setCommitError(null);
      }
      commitState((prev) => ({
        ...applyMainTableSelection(prev, payload.detail, payload.etag, candidateKey),
        step: prev.mode === 'create' ? 'naming' : 'properties',
      }));
    },
    [commitState, domainId, queryScope],
  );

  const goToStep = useCallback(
    (step: MappingWizardStepId) => {
      if (step === 'table' && retainedProposalFlightKeyRef.current) {
        const oldKey = retainedProposalFlightKeyRef.current;
        retainedProposalFlightKeyRef.current = null;
        releaseProposalFlightIfIdle(oldKey);
      }
      if (!stateRef.current.pendingCommitPlan) {
        setCommitError(null);
      }
      commitState((prev) => ({ ...prev, step }), { bumpVersion: false });
    },
    [commitState],
  );

  const updateProperty = useCallback(
    (rowKey: string, updater: (prop: WizardMappingProperty) => WizardMappingProperty) => {
      commitState((prev) => ({
        ...prev,
        properties: prev.properties.map((prop) => (prop.rowKey === rowKey ? updater(prop) : prop)),
      }));
    },
    [commitState],
  );

  const togglePropertySelected = useCallback(
    (rowKey: string, selected: boolean) => {
      commitState((prev) => {
        const target = prev.properties.find((prop) => prop.rowKey === rowKey);
        if (!target) {
          return prev;
        }
        const locked =
          rowKey === prev.primaryKeyRowKey ||
          Boolean(target.isPublished) ||
          target.origin === 'action' ||
          target.origin === 'unmapped-existing';
        if (!selected && locked) {
          return prev;
        }
        return {
          ...prev,
          properties: prev.properties.map((prop) =>
            prop.rowKey === rowKey
              ? { ...prop, selected, userTouchedSelection: true }
              : prop,
          ),
          titleRowKey: !selected && prev.titleRowKey === rowKey ? null : prev.titleRowKey,
          plantRowKey: !selected && prev.plantRowKey === rowKey ? null : prev.plantRowKey,
        };
      });
    },
    [commitState],
  );

  const addActionProperty = useCallback(() => {
    commitState((prev) => {
      const nextProp: WizardMappingProperty = {
        rowKey: createLocalStableKey('prop'),
        stableId: undefined,
        status: undefined,
        isPublished: false,
        selected: true,
        userTouchedSelection: true,
        origin: 'action',
        sourceTableId: undefined,
        columnBinding: null,
        sourceRequired: undefined,
        name: '',
        apiName: '',
        baseType: 'string',
        description: '',
        role: '',
        unitFixed: '',
        displayFormat: '',
        visibility: '',
        searchable: undefined,
        filterable: undefined,
        aggregatable: undefined,
        sensitive: undefined,
        userEditedName: true,
        userEditedApiName: false,
        userEditedDescription: false,
        review: null,
      };
      return { ...prev, properties: [...prev.properties, nextProp] };
    });
  }, [commitState]);

  const removeActionProperty = useCallback(
    (rowKey: string) => {
      commitState((prev) => {
        const target = prev.properties.find((p) => p.rowKey === rowKey);
        if (!target || target.stableId || target.origin !== 'action') {
          return prev;
        }
        return {
          ...prev,
          properties: prev.properties.filter((p) => p.rowKey !== rowKey),
          primaryKeyRowKey: prev.primaryKeyRowKey === rowKey ? null : prev.primaryKeyRowKey,
          titleRowKey: prev.titleRowKey === rowKey ? null : prev.titleRowKey,
          plantRowKey: prev.plantRowKey === rowKey ? null : prev.plantRowKey,
        };
      });
    },
    [commitState],
  );

  const bindPropertyToColumn = useCallback(
    (rowKey: string, tableId: string, column: SourceColumn) => {
      commitState((prev) => bindWizardPropertyToColumn(prev, rowKey, tableId, column));
    },
    [commitState],
  );

  const convertPropertyToAction = useCallback(
    (rowKey: string) => {
      commitState((prev) => ({
        ...prev,
        properties: prev.properties.map<WizardMappingProperty>((prop) => {
          if (prop.rowKey !== rowKey || prop.isPublished) {
            return prop;
          }
          return {
            ...prop,
            selected: true,
            origin: 'action',
            sourceTableId: undefined,
            columnBinding: null,
            review: null,
          };
        }),
      }));
    },
    [commitState],
  );

  const acceptRenamedColumn = useCallback(
    (rowKey: string) => {
      commitState((prev) => acceptRenamedColumnInWizard(prev, rowKey));
    },
    [commitState],
  );

  const selectAllSupportedColumns = useCallback(
    (selected: boolean) => {
      commitState((prev) => {
        // 补来源时「仅留关键列」只精简新增建议，不能连带移除已匹配的原属性。
        const existing = new Set(prev.existingBaseDraft?.properties.map((p) => p.rowKey));
        const properties = prev.properties.map<WizardMappingProperty>((prop) => {
          if (!selected && prev.mode === 'attach' && existing.has(prop.rowKey)) {
            return prop;
          }
          const locked =
            prop.rowKey === prev.primaryKeyRowKey ||
            prop.rowKey === prev.titleRowKey ||
            (prev.dataScope === 'plant' && prop.rowKey === prev.plantRowKey) ||
            Boolean(prop.isPublished) ||
            prop.origin === 'action' ||
            prop.origin === 'unmapped-existing';
          if (locked) {
            return { ...prop, selected: true };
          }
          return { ...prop, selected, userTouchedSelection: true };
        });
        return { ...prev, properties };
      });
    },
    [commitState],
  );

  const setObjectField = useCallback(
    (patch: WizardObjectFieldPatch) => {
      commitState((prev) => {
        const nextPk =
          patch.primaryKeyRowKey !== undefined ? patch.primaryKeyRowKey : prev.primaryKeyRowKey;
        const nextTitle =
          patch.titleRowKey !== undefined ? patch.titleRowKey : prev.titleRowKey;
        const nextScope = patch.dataScope !== undefined ? patch.dataScope : prev.dataScope;
        const nextPlant =
          patch.plantRowKey !== undefined
            ? patch.plantRowKey
            : nextScope !== 'plant'
              ? null
              : prev.plantRowKey;

        const mustEnsureSelected = new Set<string>();
        if (nextPk) {
          mustEnsureSelected.add(nextPk);
        }
        if (nextTitle) {
          mustEnsureSelected.add(nextTitle);
        }
        if (nextScope === 'plant' && nextPlant) {
          mustEnsureSelected.add(nextPlant);
        }

        const nextProperties =
          mustEnsureSelected.size > 0
            ? prev.properties.map((p) =>
                mustEnsureSelected.has(p.rowKey) && !p.selected ? { ...p, selected: true } : p,
              )
            : prev.properties;

        const nextName = patch.name !== undefined ? patch.name : prev.name;
        const shouldAutoApiName =
          patch.name !== undefined &&
          patch.apiName === undefined &&
          !prev.userEditedApiName &&
          prev.existingBaseDraft?.status !== 'active' &&
          prev.existingBaseDraft?.status !== 'deprecated' &&
          !prev.existingBaseDraft?.apiName.trim();
        const nextApiName =
          patch.apiName !== undefined
            ? patch.apiName
            : shouldAutoApiName
              ? nextName.trim()
                ? suggestApiName(nextName, { style: 'pascal', fallbackPrefix: 'Object' })
                : ''
              : prev.apiName;
        const nextUserEditedApiName =
          patch.apiName !== undefined ? patch.apiName.trim().length > 0 : prev.userEditedApiName;

        return {
          ...prev,
          properties: nextProperties,
          name: nextName,
          icon: 'icon' in patch ? patch.icon : prev.icon,
          colorHue: 'colorHue' in patch ? patch.colorHue : prev.colorHue,
          userEditedName: patch.name !== undefined ? true : prev.userEditedName,
          apiName: nextApiName,
          userEditedApiName: nextUserEditedApiName,
          description: patch.description !== undefined ? patch.description : prev.description,
          userEditedDescription:
            patch.description !== undefined ? true : prev.userEditedDescription,
          grain: patch.grain !== undefined ? patch.grain : prev.grain,
          userEditedGrain: patch.grain !== undefined ? true : prev.userEditedGrain,
          systemOfRecord:
            patch.systemOfRecord !== undefined ? patch.systemOfRecord : prev.systemOfRecord,
          userEditedSystemOfRecord:
            patch.systemOfRecord !== undefined ? true : prev.userEditedSystemOfRecord,
          aliases: patch.aliases !== undefined ? [...patch.aliases] : prev.aliases,
          visibility: patch.visibility !== undefined ? patch.visibility : prev.visibility,
          dataScope: nextScope,
          userEditedDataScope: patch.dataScope !== undefined ? true : prev.userEditedDataScope,
          primaryKeyRowKey: nextPk,
          userEditedPrimaryKey:
            patch.primaryKeyRowKey !== undefined ? true : prev.userEditedPrimaryKey,
          titleRowKey: nextTitle,
          userEditedTitle: patch.titleRowKey !== undefined ? true : prev.userEditedTitle,
          plantRowKey: nextPlant,
        };
      });
    },
    [commitState],
  );

  const addExtensionTable = useCallback(
    (extDetail: DataTableDetail, keyColumn: SourceColumn) => {
      const colType = mapSourceColumnBaseType(keyColumn);
      if (colType !== 'string' && colType !== 'integer') {
        return;
      }
      commitState((prev) => addExtensionTableToWizard(prev, extDetail, keyColumn, colType));
    },
    [commitState],
  );

  const removeExtensionTable = useCallback(
    (extensionTableId: string) => {
      commitState((prev) => removeExtensionTableFromWizard(prev, extensionTableId));
    },
    [commitState],
  );

  const validation = useMemo(() => validateWizardBeforeCommit(state), [state]);
  const canRetryCommit = Boolean(state.pendingCommitPlan);
  // 仅在恢复或外部草稿更新时比对基线，不在向导逐字输入期间反复序列化
  const hasBaseDraftChanged = useMemo(
    () => hasBaseDraftDrifted(state.existingBaseDraft, existingDraft),
    [state.existingBaseDraft, existingDraft],
  );
  // 已有待确认提交计划时优先同幂等键核实，不进入草稿变更重置分支，避免丢弃未决计划
  const baseDraftConflict = !canRetryCommit && hasBaseDraftChanged;

  const resetFromLatestDraft = useCallback(() => {
    if (committing || stateRef.current.pendingCommitPlan) {
      return;
    }
    if (retainedProposalFlightKeyRef.current) {
      const oldKey = retainedProposalFlightKeyRef.current;
      retainedProposalFlightKeyRef.current = null;
      releaseProposalFlightIfIdle(oldKey);
    }
    const freshState = createInitialMappingWizardState(
      mode,
      domainId,
      existingDraftRef.current,
    );
    stateRef.current = freshState;
    setState(freshState);
    setScopedMappingWizardState(scope, targetKey, freshState);
    setCommitError(null);
  }, [committing, domainId, mode, scope, targetKey]);

  // 确认提交与幂等重试：若存在网络结果未明的原计划，必须沿用原幂等键/原正文/原行键顺序核实，避免重复新建
  const executeCommit = useCallback(async () => {
    if (!writableChange) {
      setCommitError({
        status: 403,
        code: 'no_writable_change',
        title: '当前没有可写入的改动单，请先新建或切换到本人可写改动单。',
        detail: '当前没有可写入的改动单，请先新建或切换到本人可写改动单。',
        requestId: null,
        retryable: false,
        fieldErrors: [],
      });
      return;
    }

    const currentState = stateRef.current;
    const saveTarget = writableChange.captureSaveTarget();
    const expectedScopeKey = activeScopeKeyRef.current;
    const expectedIdentity = activeIdentityRef.current;

    const existingPending =
      currentState.pendingCommitPlan &&
      currentState.pendingCommitPlan.changeId === saveTarget.changeId
        ? currentState.pendingCommitPlan
        : null;

    if (!existingPending) {
      if (hasBaseDraftDrifted(currentState.existingBaseDraft, existingDraftRef.current)) {
        setCommitError({
          status: 412,
          code: 'base_draft_changed',
          title: '对象草稿已更新，旧配置无法直接保存。',
          detail: '请按最新草稿重新配置后再保存。',
          requestId: null,
          retryable: false,
          fieldErrors: [],
        });
        return;
      }
      const check = validateWizardBeforeCommit(currentState);
      if (check.blocking.length > 0) {
        setCommitError({
          status: 422,
          code: 'wizard_validation_failed',
          title: check.blocking[0] ?? '请先修正阻断项后再加入改动单。',
          detail: check.blocking.join('；'),
          requestId: null,
          retryable: false,
          fieldErrors: [],
        });
        return;
      }
    }

    const plan =
      existingPending ??
      buildSavePlan(
        buildDraftFromWizardState(currentState),
        saveTarget.changeId,
        currentState.localVersion,
        undefined,
        { usePropertyRefs: true },
      );

    // 发请求前按原作用域登记在途未决计划，即使请求期间卸载或切换作用域，回到原作用域重开仍可同键核实
    inFlightCommitRef.current = { identity: expectedIdentity, plan };
    setScopedMappingWizardState(scope, targetKey, {
      ...currentState,
      pendingCommitPlan: plan,
      pendingCommitError: null,
    });

    setCommitting(true);
    setCommitError(null);

    try {
      const result =
        plan.kind === 'create'
          ? await createObjectDraft(requestClient, plan.changeId, plan.payload, {
              idempotencyKey: plan.idempotencyKey,
            })
          : await saveObjectDraft(
              requestClient,
              plan.changeId,
              plan.stableId ?? '',
              plan.payload,
              {
                precondition: plan.precondition ?? { kind: 'first-draft' },
                idempotencyKey: plan.idempotencyKey,
              },
            );

      if (
        inFlightCommitRef.current?.identity === expectedIdentity &&
        inFlightCommitRef.current.plan === plan
      ) {
        inFlightCommitRef.current = null;
      }

      // 已卸载或已切换成员/授权/域/改动单/目标对象时，不得再操作新页面或清除原作用域保留的待核实计划
      if (
        !mountedRef.current ||
        activeIdentityRef.current !== expectedIdentity ||
        activeScopeKeyRef.current !== expectedScopeKey
      ) {
        return;
      }

      writableChange.applyChangeReceipt(
        { id: result.receipt.changeId, revision: result.receipt.changeRevision },
        saveTarget,
      );

      // 以当前最新本地状态按提交时行键顺序合入已分配 ID，期间新增修改绝不被旧回执覆盖，并交由编辑页续存
      const latestState = stateRef.current;
      const latestDraft = buildDraftFromWizardState(latestState);
      const reconciled = reconcileReceiptIntoDraft({
        currentDraft: latestDraft,
        currentLocalVersion: latestState.localVersion,
        previousConfirmedVersion: 0,
        plan,
        receipt: result.receipt,
        itemEtag: result.etag,
      });

      setScopedMappingWizardState(scope, targetKey, null);
      setCommitting(false);

      const summary = buildSummaryFromDraft(reconciled.nextDraft, result.receipt.id);

      onCommitted({
        draft: reconciled.nextDraft,
        activeFindings: reconciled.activeFindings,
        summary,
        receipt: result.receipt,
        etag: result.etag,
        wasNew: plan.kind === 'create',
        editorKey: reconciled.nextDraft.editorKey,
        hasPendingEditsAfterCommit: !reconciled.confirmedLatest,
      });
    } catch (error: unknown) {
      if (
        inFlightCommitRef.current?.identity === expectedIdentity &&
        inFlightCommitRef.current.plan === plan
      ) {
        inFlightCommitRef.current = null;
      }
      if (
        !mountedRef.current ||
        activeIdentityRef.current !== expectedIdentity ||
        activeScopeKeyRef.current !== expectedScopeKey
      ) {
        return;
      }
      const problem = extractSaveProblem(error, '写入改动单失败');
      setCommitting(false);
      setCommitError(problem);
      if (isUncertainSaveFailure(error)) {
        // 网络结果未明：把原计划与原幂等键固定在同作用域状态中，期间编辑不清空，直至拿到确定结果
        commitState(
          (prev) => ({
            ...prev,
            pendingCommitPlan: plan,
            pendingCommitError: problem,
          }),
          { bumpVersion: false },
        );
      } else {
        // 服务端返回确定拒绝（如 409/412/422/403），解除原未决计划供用户修正后重提
        setScopedMappingWizardState(scope, targetKey, {
          ...stateRef.current,
          pendingCommitPlan: null,
          pendingCommitError: null,
        });
        commitState(
          (prev) =>
            prev.pendingCommitPlan || prev.pendingCommitError
              ? { ...prev, pendingCommitPlan: null, pendingCommitError: null }
              : prev,
          { bumpVersion: false },
        );
      }
    }
  }, [commitState, onCommitted, requestClient, scope, targetKey, writableChange]);

  const confirmAndCommit = useCallback(() => {
    if (committing) {
      return;
    }
    void executeCommit();
  }, [committing, executeCommit]);

  const retryCommit = useCallback(() => {
    if (committing) {
      return;
    }
    void executeCommit();
  }, [committing, executeCommit]);

  const cancelWizard = useCallback(() => {
    if (committing) {
      return;
    }
    // 结果未明时不可清空待核实计划，仅关闭弹窗留待同作用域重开继续确认
    if (stateRef.current.pendingCommitPlan) {
      onClose();
      return;
    }
    setScopedMappingWizardState(scope, targetKey, null);
    setCommitError(null);
    if (onCancel) {
      onCancel();
      return;
    }
    onClose();
  }, [committing, onCancel, onClose, scope, targetKey]);

  const dismissWizard = useCallback(() => {
    if (committing) {
      return;
    }
    if (hasMeaningfulWizardDraft(stateRef.current)) {
      setScopedMappingWizardState(scope, targetKey, stateRef.current);
    }
    onClose();
  }, [committing, onClose, scope, targetKey]);

  const titlePreview = useTitlePreview({
    open,
    scope,
    state,
    requestClient,
  });

  return {
    state,
    validation,
    ...queryState,
    titlePreviewTitles: titlePreview.titles,
    handleTablePicked,
    goToStep,
    updateProperty,
    togglePropertySelected,
    addActionProperty,
    removeActionProperty,
    bindPropertyToColumn,
    convertPropertyToAction,
    acceptRenamedColumn,
    selectAllSupportedColumns,
    setObjectField,
    ...extensionState,
    addExtensionTable,
    removeExtensionTable,
    committing,
    commitError,
    canRetryCommit,
    baseDraftConflict,
    resetFromLatestDraft,
    confirmAndCommit,
    retryCommit,
    cancelWizard,
    dismissWizard,
  };
}
