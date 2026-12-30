// 可复用定义显式确认编辑事务钩子：管理值类型/共享属性/接口表单状态、API 名核重、条件保存、幂等重试、在途编辑保护与 412 冲突恢复。
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace, useWritableChange } from '../../app/WorkspaceContext';
import {
  checkDefinitionName,
  type DefinitionNameCheck,
  formatDefinitionRevisionEtag,
  type SaveObjectDraftPrecondition,
} from '../../shared/api/definitions';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
} from '../../shared/api/requests';
import {
  createReusableDraft,
  type DraftFinding,
  getReusableDefinition,
  type InterfaceDraft,
  type InterfaceProperty,
  invalidateReusableQueries,
  type ReusableDetailRecord,
  type ReusableDraft,
  type ReusableDraftReceipt,
  type ReusableKind,
  saveReusableDraft,
  type SharedPropertyDraft,
  type ValueTypeDraft,
} from '../../shared/api/reusable';
import {
  extractConstraintsState,
  getModelingReusableDocument,
  isInterfaceDraft,
  isSharedPropertyDraft,
  isValueTypeDraft,
  mapReusablePointerToField,
  normalizeAllowedValues,
  normalizeDefinitionLabels,
  normalizeValueRange,
  validateInterfacePropertyApiName,
  validatePatternConstraint,
  validateReusableApiNameFormat,
} from '../../shared/reusable';
import {
  buildReusableScopeKey,
  buildReusableTargetKey,
  clearScopedReusablePendingSession,
  type EditableInterfacePropertyRow,
  getScopedReusablePendingSession,
  type ReusableFormState,
  type ReusablePendingCommitPlan,
  type ReusablePendingSession,
  type ReusableScopeDescriptor,
  setScopedReusablePendingSession,
} from './reusableStore';

export type { EditableInterfacePropertyRow, ReusableFormState };

export interface ReusableFieldIssue {
  readonly pointer: string;
  readonly fieldName: string;
  readonly label: string;
  readonly reason: string;
}

export interface ReusableConflictState {
  readonly latestRecord: ReusableDetailRecord | null;
  readonly message: string;
}

export type ReusableSavePhase = 'idle' | 'saving' | 'uncertain' | 'conflict' | 'error';
export type ReusableApiNameCheckState =
  | 'idle'
  | 'checking'
  | DefinitionNameCheck['result']
  | 'error';

export interface UseReusableEditorOptions {
  scope: ReusableScopeDescriptor;
  kind: ReusableKind;
  domainId: string;
  existingRecord: ReusableDetailRecord | null;
  hasPublishedBaseline: boolean;
  onCommitted: (receipt: ReusableDraftReceipt) => void;
}

export interface UseReusableEditorResult {
  form: ReusableFormState;
  updateForm: (updater: (prev: ReusableFormState) => ReusableFormState) => void;
  addInterfaceProperty: (mode: 'shared' | 'custom') => void;
  updateInterfaceProperty: (
    rowKey: string,
    updater: (row: EditableInterfacePropertyRow) => EditableInterfacePropertyRow,
  ) => void;
  removeInterfaceProperty: (rowKey: string) => void;
  apiNameState: ReusableApiNameCheckState;
  localIssues: readonly ReusableFieldIssue[];
  serverFieldIssues: readonly ReusableFieldIssue[];
  serverFindings: readonly DraftFinding[];
  savePhase: ReusableSavePhase;
  saveError: ParsedProblem | null;
  conflict: ReusableConflictState | null;
  hasPendingUncertainPlan: boolean;
  hasDirtyInputs: boolean;
  submit: () => Promise<void>;
  acceptLatestConflict: () => void;
  rebaseAndResaveConflict: () => Promise<void>;
  discardPendingPlan: () => void;
}

let rowKeySeq = 1;
function createRowKey(): string {
  rowKeySeq += 1;
  return `iface-row-${rowKeySeq}`;
}

function parseAliases(raw: string): string[] | undefined {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[,，、\n]/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result.length > 0 ? result : undefined;
}

function isUncertainError(error: unknown): boolean {
  if (!(error instanceof ApiProblemError)) {
    return true;
  }
  const status = error.problem.status;
  return status === 0 || status === 408 || status === 429 || status >= 500 || error.problem.retryable;
}

/** 根据已有详情或新建参数构造可复用定义编辑初始表单状态。 */
export function buildInitialReusableForm(
  kind: ReusableKind,
  domainId: string,
  existingRecord: ReusableDetailRecord | null,
  hasPublishedBaseline: boolean,
): ReusableFormState {
  const doc = getModelingReusableDocument(existingRecord?.data);
  const stableId = doc?.stableId ?? null;
  const revision =
    typeof existingRecord?.data.revision === 'number' ? existingRecord.data.revision : null;
  const etag =
    existingRecord?.etag ??
    (revision !== null ? formatDefinitionRevisionEtag(revision) : null);
  const isPublished = Boolean(
    stableId && (hasPublishedBaseline || revision === null),
  );

  const base: ReusableFormState = {
    kind,
    stableId,
    domainId: doc?.domainId ?? domainId,
    isPublished,
    revision,
    etag,
    name: doc?.name ?? '',
    apiName: doc?.apiName ?? '',
    description: doc?.description ?? '',
    aliasesText: (doc?.aliases ?? []).join('、'),
    labels: doc?.labels,
    visibility: doc?.visibility ?? 'normal',
    status: doc?.status ?? 'trial',
    baseType: 'string',
    namespace: '',
    oneOf: [],
    range: undefined,
    pattern: '',
    scaleText: '',
    valueType: null,
    unitFixed: '',
    role: '',
    displayFormat: '',
    properties: [],
  };

  if (!doc) {
    return base;
  }

  if (isValueTypeDraft(doc)) {
    const c = extractConstraintsState({
      oneOf: doc.oneOf,
      range: doc.range,
      pattern: doc.pattern,
    });
    return {
      ...base,
      kind: 'valueType',
      baseType: doc.baseType,
      namespace: doc.namespace ?? '',
      oneOf: c.oneOf,
      range: c.range,
      pattern: c.pattern,
      scaleText: typeof doc.scale === 'number' ? String(doc.scale) : '',
    };
  }

  if (isSharedPropertyDraft(doc)) {
    return {
      ...base,
      kind: 'sharedProperty',
      baseType: doc.baseType,
      valueType: doc.valueType ?? null,
      unitFixed: doc.unit?.fixed ?? '',
      role: doc.role ?? '',
      displayFormat: doc.displayFormat ?? '',
    };
  }

  if (isInterfaceDraft(doc)) {
    return {
      ...base,
      kind: 'interface',
      properties: doc.properties.map((prop) => ({
        rowKey: prop.stableId ? `sp:${prop.stableId}` : createRowKey(),
        stableId: prop.stableId ?? null,
        mode: prop.sharedProperty ? 'shared' : 'custom',
        sharedProperty: prop.sharedProperty ?? null,
        name: prop.name ?? '',
        apiName: prop.apiName ?? '',
        baseType: prop.baseType ?? 'string',
        valueType: prop.valueType ?? null,
        role: prop.role ?? '',
        required: Boolean(prop.required),
      })),
    };
  }

  return base;
}

/** 将编辑表单序列化为严格符合契约的可复用定义草稿与接口行键映射。 */
export function serializeReusableForm(form: ReusableFormState): {
  payload: ReusableDraft;
  interfaceRowKeys: string[];
} {
  const aliases = parseAliases(form.aliasesText);
  const labels = normalizeDefinitionLabels(form.labels);
  const name = form.name.trim();
  const apiName = form.apiName.trim();
  const description = form.description.trim();

  const common = {
    domainId: form.domainId,
    ...(form.stableId ? { stableId: form.stableId } : {}),
    ...(name ? { name } : {}),
    ...(apiName ? { apiName } : {}),
    ...(description ? { description } : {}),
    ...(aliases ? { aliases } : {}),
    ...(labels ? { labels } : {}),
    visibility: form.visibility,
    status: form.status,
  };

  if (form.kind === 'valueType') {
    const oneOf = normalizeAllowedValues(form.oneOf);
    const range = form.baseType === 'boolean' ? undefined : normalizeValueRange(form.range);
    const pattern = form.baseType === 'string' ? form.pattern.trim() || undefined : undefined;
    const scaleTrimmed = form.scaleText.trim();
    const parsedScale =
      form.baseType === 'decimal' && /^\d+$/.test(scaleTrimmed)
        ? Number.parseInt(scaleTrimmed, 10)
        : undefined;
    const namespace = form.namespace.trim() || undefined;

    const payload: ValueTypeDraft = {
      kind: 'valueType',
      ...common,
      baseType: form.baseType,
      ...(namespace ? { namespace } : {}),
      ...(oneOf ? { oneOf } : {}),
      ...(range ? { range } : {}),
      ...(pattern ? { pattern } : {}),
      ...(parsedScale !== undefined ? { scale: parsedScale } : {}),
    };
    return { payload, interfaceRowKeys: [] };
  }

  if (form.kind === 'sharedProperty') {
    const unitFixed = form.unitFixed.trim();
    const displayFormat = form.displayFormat.trim();
    const payload: SharedPropertyDraft = {
      kind: 'sharedProperty',
      ...common,
      baseType: form.baseType,
      ...(form.valueType ? { valueType: form.valueType } : {}),
      ...(unitFixed ? { unit: { fixed: unitFixed } } : {}),
      ...(form.role ? { role: form.role } : {}),
      ...(displayFormat ? { displayFormat } : {}),
    };
    return { payload, interfaceRowKeys: [] };
  }

  const interfaceRowKeys: string[] = [];
  const properties: InterfaceProperty[] = form.properties.map((row) => {
    interfaceRowKeys.push(row.rowKey);
    const rowApiName = row.apiName.trim();
    const stablePart = row.stableId ? { stableId: row.stableId } : {};

    if (row.mode === 'shared' && row.sharedProperty) {
      return {
        ...stablePart,
        sharedProperty: row.sharedProperty,
        ...(rowApiName ? { apiName: rowApiName } : {}),
        required: row.required,
      };
    }

    const rowName = row.name.trim();
    return {
      ...stablePart,
      ...(rowName ? { name: rowName } : {}),
      ...(rowApiName ? { apiName: rowApiName } : {}),
      baseType: row.baseType,
      ...(row.valueType ? { valueType: row.valueType } : {}),
      ...(row.role ? { role: row.role } : {}),
      required: row.required,
    };
  });

  const payload: InterfaceDraft = {
    kind: 'interface',
    ...common,
    properties,
  };
  return { payload, interfaceRowKeys };
}

/** 校验表单本地必填项与格式约束，返回可定位字段的问题清单。 */
export function validateReusableForm(form: ReusableFormState): ReusableFieldIssue[] {
  const issues: ReusableFieldIssue[] = [];
  if (!form.name.trim()) {
    issues.push({ pointer: '/name', fieldName: 'name', label: '名称', reason: '请填写名称。' });
  }
  const apiErr = validateReusableApiNameFormat(form.apiName);
  if (apiErr) {
    issues.push({ pointer: '/apiName', fieldName: 'apiName', label: 'API 名', reason: apiErr });
  }

  if (form.kind === 'valueType') {
    if (form.baseType === 'string') {
      const patternErr = validatePatternConstraint(form.pattern);
      if (patternErr) {
        issues.push({
          pointer: '/pattern',
          fieldName: 'pattern',
          label: '正则',
          reason: patternErr,
        });
      }
    }
    if (form.baseType === 'decimal' && form.scaleText.trim() && !/^\d+$/.test(form.scaleText.trim())) {
      issues.push({
        pointer: '/scale',
        fieldName: 'scale',
        label: '小数位',
        reason: '小数位须为非负整数。',
      });
    }
  }

  if (form.kind === 'interface') {
    const seenApiNames = new Set<string>();
    form.properties.forEach((row, index) => {
      if (row.mode === 'shared') {
        if (!row.sharedProperty) {
          issues.push({
            pointer: `/properties/${index}/sharedProperty`,
            fieldName: `ifaceProp-${index}-sharedProperty`,
            label: `接口属性 #${index + 1}`,
            reason: '请选择要复用的共享属性，或切换为自定义属性。',
          });
        }
      } else if (!row.name.trim()) {
        issues.push({
          pointer: `/properties/${index}/name`,
          fieldName: `ifaceProp-${index}-name`,
          label: `接口属性 #${index + 1}`,
          reason: '请填写自定义属性名称。',
        });
      }
      const rowApiErr = validateInterfacePropertyApiName(row.apiName);
      if (rowApiErr) {
        issues.push({
          pointer: `/properties/${index}/apiName`,
          fieldName: `ifaceProp-${index}-apiName`,
          label: `接口属性 #${index + 1}`,
          reason: rowApiErr,
        });
      } else {
        const lower = row.apiName.trim().toLowerCase();
        if (lower) {
          if (seenApiNames.has(lower)) {
            issues.push({
              pointer: `/properties/${index}/apiName`,
              fieldName: `ifaceProp-${index}-apiName`,
              label: `接口属性 #${index + 1}`,
              reason: '同一接口内的属性 API 名不能重复。',
            });
          } else {
            seenApiNames.add(lower);
          }
        }
      }
    });
  }

  return issues;
}

/** 回执合入：仅补齐服务端分配的 stableId、修订号与接口属性编号，保留用户在途输入。 */
function reconcileReusableReceipt(
  currentForm: ReusableFormState,
  receipt: ReusableDraftReceipt,
  etag: string,
  submittedRowKeys: readonly string[],
): ReusableFormState {
  const assignedByRowKey = new Map<string, string>();
  const savedProps = receipt.document.properties;
  if (Array.isArray(savedProps)) {
    submittedRowKeys.forEach((rowKey, idx) => {
      const assignedId = savedProps[idx]?.stableId;
      if (assignedId) {
        assignedByRowKey.set(rowKey, assignedId);
      }
    });
  }

  const nextProperties =
    currentForm.kind === 'interface' && assignedByRowKey.size > 0
      ? currentForm.properties.map((row) => {
          const assigned = assignedByRowKey.get(row.rowKey);
          return assigned && !row.stableId ? { ...row, stableId: assigned } : row;
        })
      : currentForm.properties;

  return {
    ...currentForm,
    stableId: receipt.id,
    revision: receipt.revision,
    etag,
    properties: nextProperties,
  };
}

function resolveMatchingPendingSession(
  scope: ReusableScopeDescriptor,
  targetKey: string,
  expectedChangeId: string | null,
): ReusablePendingSession | null {
  const saved = getScopedReusablePendingSession(scope, targetKey);
  if (!saved) {
    return null;
  }
  if (expectedChangeId && saved.plan.changeId !== expectedChangeId) {
    return null;
  }
  return saved;
}

interface PendingFollowUpSave {
  readonly plan: ReusablePendingCommitPlan;
  readonly minChangeRevision: number;
}

/** 可复用定义显式确认编辑钩子：输入仅更新本地表单，点击确认保存后按条件版本与幂等键写入改动单。 */
export function useReusableEditor({
  scope,
  kind,
  domainId,
  existingRecord,
  hasPublishedBaseline,
  onCommitted,
}: UseReusableEditorOptions): UseReusableEditorResult {
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const { queryScope } = useWorkspace();
  const writableChange = useWritableChange();

  const scopeKey = useMemo(() => buildReusableScopeKey(scope), [scope]);
  const initialDoc = getModelingReusableDocument(existingRecord?.data);
  const initialStableId = initialDoc?.stableId ?? null;
  const initialDomainId = initialDoc?.domainId ?? domainId;
  const initialTargetKey = buildReusableTargetKey(kind, initialDomainId, initialStableId);
  const writableChangeId = writableChange?.id ?? null;
  const writableChangeRevision = writableChange?.revision ?? null;

  // 若同一作用域与目标存在未决提交会话，重开编辑时同步恢复其最新手填表单、接口行键与本地版本
  const restoredPending = resolveMatchingPendingSession(scope, initialTargetKey, writableChangeId);

  const [form, setForm] = useState<ReusableFormState>(() => {
    if (restoredPending) {
      return {
        ...restoredPending.form,
        isPublished: restoredPending.form.isPublished || hasPublishedBaseline,
      };
    }
    return buildInitialReusableForm(kind, initialDomainId, existingRecord, hasPublishedBaseline);
  });
  const [apiNameState, setApiNameState] = useState<ReusableApiNameCheckState>('idle');
  const [savePhase, setSavePhase] = useState<ReusableSavePhase>(() =>
    restoredPending ? 'uncertain' : 'idle',
  );
  const [saveError, setSaveError] = useState<ParsedProblem | null>(null);
  const [serverFieldIssues, setServerFieldIssues] = useState<ReusableFieldIssue[]>([]);
  const [serverFindings, setServerFindings] = useState<DraftFinding[]>(
    () => existingRecord?.data.findings ?? [],
  );
  const [conflict, setConflict] = useState<ReusableConflictState | null>(null);
  const [hasPendingUncertainPlan, setHasPendingUncertainPlan] = useState<boolean>(() =>
    Boolean(restoredPending),
  );
  const [localVersion, setLocalVersion] = useState<number>(() =>
    restoredPending ? restoredPending.localVersion : 0,
  );
  const [followUpTick, setFollowUpTick] = useState(0);

  const formRef = useRef(form);
  formRef.current = form;
  const localVersionRef = useRef(localVersion);
  localVersionRef.current = localVersion;
  const activeTargetKeyRef = useRef(initialTargetKey);
  const pendingFollowUpRef = useRef<PendingFollowUpSave | null>(null);
  const writableChangeRef = useRef(writableChange);
  writableChangeRef.current = writableChange;
  const mountedRef = useRef(true);
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;
  const savingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 已发布基线状态晚到时同步更新 baseType 锁定标记，不重置手填输入
  useEffect(() => {
    if (hasPublishedBaseline && !formRef.current.isPublished && formRef.current.stableId) {
      setForm((prev) => {
        const next = { ...prev, isPublished: true };
        formRef.current = next;
        const existingPending = getScopedReusablePendingSession(scope, activeTargetKeyRef.current);
        if (existingPending) {
          setScopedReusablePendingSession(scope, activeTargetKeyRef.current, {
            ...existingPending,
            form: next,
          });
        }
        return next;
      });
    }
  }, [hasPublishedBaseline, scope]);

  // 顶层 API 名防抖核重
  const trimmedApiName = form.apiName.trim();
  const apiFormatError = validateReusableApiNameFormat(trimmedApiName);
  useEffect(() => {
    if (!trimmedApiName || !writableChangeId) {
      setApiNameState('idle');
      return;
    }
    if (apiFormatError) {
      setApiNameState('invalid');
      return;
    }
    const controller = new AbortController();
    setApiNameState('checking');
    const timer = window.setTimeout(() => {
      void checkDefinitionName(
        requestClient,
        {
          change: writableChangeId,
          apiName: trimmedApiName,
          stableId: form.stableId,
        },
        controller.signal,
      )
        .then((res) => {
          if (!controller.signal.aborted && mountedRef.current) {
            setApiNameState(res.result);
          }
        })
        .catch((err) => {
          if (!controller.signal.aborted && mountedRef.current && !isAbortOrStaleError(err)) {
            setApiNameState('error');
          }
        });
    }, 260);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [requestClient, writableChangeId, trimmedApiName, apiFormatError, form.stableId]);

  const updateForm = useCallback(
    (updater: (prev: ReusableFormState) => ReusableFormState) => {
      const nextForm = updater(formRef.current);
      const nextVersion = localVersionRef.current + 1;
      formRef.current = nextForm;
      localVersionRef.current = nextVersion;
      setForm(nextForm);
      setLocalVersion(nextVersion);
      setSaveError(null);
      setServerFieldIssues([]);

      // 在途保存或结果待确认期间的新输入同步写入同作用域会话内存，原提交计划（幂等键/正文/行键/送出版本）保持不动
      const existingPending = getScopedReusablePendingSession(scope, activeTargetKeyRef.current);
      if (existingPending) {
        setScopedReusablePendingSession(scope, activeTargetKeyRef.current, {
          plan: existingPending.plan,
          form: nextForm,
          localVersion: nextVersion,
        });
      }
    },
    [scope],
  );

  const addInterfaceProperty = useCallback(
    (mode: 'shared' | 'custom') => {
      updateForm((prev) => ({
        ...prev,
        properties: [
          ...prev.properties,
          {
            rowKey: createRowKey(),
            stableId: null,
            mode,
            sharedProperty: null,
            name: '',
            apiName: '',
            baseType: 'string',
            valueType: null,
            role: '',
            required: true,
          },
        ],
      }));
    },
    [updateForm],
  );

  const updateInterfaceProperty = useCallback(
    (
      rowKey: string,
      updater: (row: EditableInterfacePropertyRow) => EditableInterfacePropertyRow,
    ) => {
      updateForm((prev) => ({
        ...prev,
        properties: prev.properties.map((row) => (row.rowKey === rowKey ? updater(row) : row)),
      }));
    },
    [updateForm],
  );

  const removeInterfaceProperty = useCallback(
    (rowKey: string) => {
      updateForm((prev) => ({
        ...prev,
        properties: prev.properties.filter((row) => row.rowKey !== rowKey),
      }));
    },
    [updateForm],
  );

  const localIssues = useMemo(() => validateReusableForm(form), [form]);

  const executePlan = useCallback(
    async (
      plan: ReusablePendingCommitPlan,
      overridePrecondition?: SaveObjectDraftPrecondition,
    ): Promise<void> => {
      const currentWritable = writableChangeRef.current;
      if (!currentWritable) {
        return;
      }
      const saveTarget = currentWritable.captureSaveTarget();
      const launchScopeKey = activeScopeKeyRef.current;
      const effectivePlan: ReusablePendingCommitPlan = overridePrecondition
        ? { ...plan, precondition: overridePrecondition }
        : plan;

      savingRef.current = true;
      setSavePhase('saving');
      setSaveError(null);
      setServerFieldIssues([]);
      setConflict(null);

      // 发出前先在当前作用域内存登记未决计划与当前本地表单/版本，防网络中断或短暂切页丢失输入与幂等键
      setScopedReusablePendingSession(scope, activeTargetKeyRef.current, {
        plan: effectivePlan,
        form: formRef.current,
        localVersion: localVersionRef.current,
      });

      try {
        const result =
          effectivePlan.stableId === null
            ? await createReusableDraft(
                requestClient,
                effectivePlan.changeId,
                effectivePlan.payload,
                { idempotencyKey: effectivePlan.idempotencyKey },
              )
            : await saveReusableDraft(
                requestClient,
                effectivePlan.changeId,
                effectivePlan.stableId,
                effectivePlan.payload,
                {
                  precondition: effectivePlan.precondition ?? { kind: 'first-draft' },
                  idempotencyKey: effectivePlan.idempotencyKey,
                },
              );

        // 回执到达后核对作用域与目标是否仍一致，跨域/换人/换单绝不应用旧结果
        if (
          !mountedRef.current ||
          activeScopeKeyRef.current !== launchScopeKey ||
          !writableChangeRef.current?.isSaveTargetCurrent(saveTarget)
        ) {
          return;
        }

        const prevTargetKey = activeTargetKeyRef.current;
        clearScopedReusablePendingSession(scope, prevTargetKey);
        setHasPendingUncertainPlan(false);

        writableChangeRef.current.applyChangeReceipt(
          { id: result.receipt.changeId, revision: result.receipt.changeRevision },
          saveTarget,
        );
        void invalidateReusableQueries(queryClient, queryScope, saveTarget.changeId);

        const reconciled = reconcileReusableReceipt(
          formRef.current,
          result.receipt,
          result.etag,
          effectivePlan.interfaceRowKeys,
        );
        const confirmedTargetKey = buildReusableTargetKey(
          reconciled.kind,
          reconciled.domainId,
          result.receipt.id,
        );
        activeTargetKeyRef.current = confirmedTargetKey;
        formRef.current = reconciled;
        setForm(reconciled);
        setServerFindings(result.receipt.findings ?? []);

        // 若等待回执或暂离恢复期间产生了较新输入，先校验最新表单，再待改动单上下文同步新修订后按新 ETag 与新幂等键补存
        if (localVersionRef.current > effectivePlan.sentLocalVersion) {
          const followUpIssues = validateReusableForm(reconciled);
          if (followUpIssues.length > 0) {
            setServerFieldIssues(followUpIssues);
            setSavePhase('idle');
            return;
          }
          const followUpSerialized = serializeReusableForm(reconciled);
          const followUpPlan: ReusablePendingCommitPlan = {
            kind: reconciled.kind,
            stableId: result.receipt.id,
            domainId: reconciled.domainId,
            changeId: saveTarget.changeId,
            precondition: { kind: 'existing-draft', etag: result.etag },
            idempotencyKey: createIdempotencyKey(),
            payload: followUpSerialized.payload,
            interfaceRowKeys: followUpSerialized.interfaceRowKeys,
            sentLocalVersion: localVersionRef.current,
          };
          setScopedReusablePendingSession(scope, confirmedTargetKey, {
            plan: followUpPlan,
            form: reconciled,
            localVersion: localVersionRef.current,
          });
          pendingFollowUpRef.current = {
            plan: followUpPlan,
            minChangeRevision: result.receipt.changeRevision,
          };
          setFollowUpTick((tick) => tick + 1);
          return;
        }

        setSavePhase('idle');
        onCommitted(result.receipt);
      } catch (err) {
        if (
          !mountedRef.current ||
          activeScopeKeyRef.current !== launchScopeKey ||
          isAbortOrStaleError(err)
        ) {
          return;
        }

        if (err instanceof ApiProblemError && err.problem.status === 412) {
          clearScopedReusablePendingSession(scope, activeTargetKeyRef.current);
          pendingFollowUpRef.current = null;
          setHasPendingUncertainPlan(false);
          let latestRecord: ReusableDetailRecord | null = null;
          if (effectivePlan.stableId) {
            try {
              latestRecord = await getReusableDefinition(requestClient, effectivePlan.stableId, {
                change: saveTarget.changeId,
              });
            } catch {
              latestRecord = null;
            }
          }
          if (!mountedRef.current || activeScopeKeyRef.current !== launchScopeKey) {
            return;
          }
          setSavePhase('conflict');
          setConflict({
            latestRecord,
            message: '该定义已被更新，当前输入已保留。可采用最新版本，或基于最新修订重新保存。',
          });
          return;
        }

        if (isUncertainError(err)) {
          // 保留原幂等键/原正文与最新手填表单/版本，下次重试先核实原计划再补存更新内容
          setScopedReusablePendingSession(scope, activeTargetKeyRef.current, {
            plan: effectivePlan,
            form: formRef.current,
            localVersion: localVersionRef.current,
          });
          setHasPendingUncertainPlan(true);
          setSavePhase('uncertain');
          setSaveError(err instanceof ApiProblemError ? err.problem : parseProblem(null));
          return;
        }

        // 明确业务拒绝（如 422 校验失败或 409 冲突）：清除未决会话并按 pointer 定位错误
        clearScopedReusablePendingSession(scope, activeTargetKeyRef.current);
        pendingFollowUpRef.current = null;
        setHasPendingUncertainPlan(false);
        const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
        setSavePhase('error');
        setSaveError(problem);
        if (problem.fieldErrors && problem.fieldErrors.length > 0) {
          setServerFieldIssues(
            problem.fieldErrors.map((fe) => {
              const mapped = mapReusablePointerToField(fe.pointer);
              return {
                pointer: fe.pointer,
                fieldName: mapped.fieldName,
                label: mapped.label,
                reason: fe.reason,
              };
            }),
          );
        }
      } finally {
        savingRef.current = false;
      }
    },
    [scope, requestClient, queryClient, queryScope, onCommitted],
  );

  // 首步回执推进整单修订后，待改动单上下文同步到不低于回执修订号时再发出补存，确保 captureSaveTarget 与实时修订一致
  useEffect(() => {
    void followUpTick;
    const pendingFollowUp = pendingFollowUpRef.current;
    if (
      !pendingFollowUp ||
      savingRef.current ||
      !writableChangeId ||
      writableChangeRevision === null ||
      writableChangeId !== pendingFollowUp.plan.changeId ||
      writableChangeRevision < pendingFollowUp.minChangeRevision
    ) {
      return;
    }
    pendingFollowUpRef.current = null;
    void executePlan(pendingFollowUp.plan);
  }, [followUpTick, writableChangeId, writableChangeRevision, executePlan]);

  const submit = useCallback(async () => {
    if (savingRef.current) {
      return;
    }
    const currentWritable = writableChangeRef.current;
    if (!currentWritable) {
      return;
    }

    // 存在上次结果未明的会话时，第一步仍沿用原计划的原幂等键、原正文与原行键核实结果
    const pendingSession = getScopedReusablePendingSession(scope, activeTargetKeyRef.current);
    if (pendingSession && pendingSession.plan.changeId === currentWritable.id) {
      await executePlan(pendingSession.plan);
      return;
    }

    const currentForm = formRef.current;
    const issues = validateReusableForm(currentForm);
    if (issues.length > 0) {
      return;
    }

    const serialized = serializeReusableForm(currentForm);
    const precondition: SaveObjectDraftPrecondition | null =
      currentForm.stableId === null
        ? null
        : currentForm.etag
          ? { kind: 'existing-draft', etag: currentForm.etag }
          : { kind: 'first-draft' };

    const plan: ReusablePendingCommitPlan = {
      kind: currentForm.kind,
      stableId: currentForm.stableId,
      domainId: currentForm.domainId,
      changeId: currentWritable.id,
      precondition,
      idempotencyKey: createIdempotencyKey(),
      payload: serialized.payload,
      interfaceRowKeys: serialized.interfaceRowKeys,
      sentLocalVersion: localVersionRef.current,
    };

    await executePlan(plan);
  }, [scope, executePlan]);

  const acceptLatestConflict = useCallback(() => {
    clearScopedReusablePendingSession(scope, activeTargetKeyRef.current);
    pendingFollowUpRef.current = null;
    setHasPendingUncertainPlan(false);
    if (!conflict?.latestRecord) {
      setConflict(null);
      setSavePhase('idle');
      return;
    }
    const nextForm = buildInitialReusableForm(
      formRef.current.kind,
      formRef.current.domainId,
      conflict.latestRecord,
      formRef.current.isPublished,
    );
    formRef.current = nextForm;
    localVersionRef.current = 0;
    setForm(nextForm);
    setLocalVersion(0);
    setServerFindings(conflict.latestRecord.data.findings ?? []);
    setConflict(null);
    setSaveError(null);
    setSavePhase('idle');
  }, [scope, conflict]);

  const rebaseAndResaveConflict = useCallback(async () => {
    if (savingRef.current || !writableChangeRef.current) {
      return;
    }
    const latestRecord = conflict?.latestRecord;
    const nextEtag =
      latestRecord?.etag ??
      (typeof latestRecord?.data.revision === 'number'
        ? formatDefinitionRevisionEtag(latestRecord.data.revision)
        : null);
    if (!nextEtag || !formRef.current.stableId) {
      return;
    }
    const nextForm: ReusableFormState = {
      ...formRef.current,
      revision:
        typeof latestRecord?.data.revision === 'number'
          ? latestRecord.data.revision
          : formRef.current.revision,
      etag: nextEtag,
    };
    formRef.current = nextForm;
    setForm(nextForm);

    const serialized = serializeReusableForm(nextForm);
    const plan: ReusablePendingCommitPlan = {
      kind: nextForm.kind,
      stableId: nextForm.stableId,
      domainId: nextForm.domainId,
      changeId: writableChangeRef.current.id,
      precondition: { kind: 'existing-draft', etag: nextEtag },
      idempotencyKey: createIdempotencyKey(),
      payload: serialized.payload,
      interfaceRowKeys: serialized.interfaceRowKeys,
      sentLocalVersion: localVersionRef.current,
    };
    await executePlan(plan);
  }, [conflict, executePlan]);

  const discardPendingPlan = useCallback(() => {
    clearScopedReusablePendingSession(scope, activeTargetKeyRef.current);
    pendingFollowUpRef.current = null;
    setHasPendingUncertainPlan(false);
    setSavePhase('idle');
    setSaveError(null);
  }, [scope]);

  return {
    form,
    updateForm,
    addInterfaceProperty,
    updateInterfaceProperty,
    removeInterfaceProperty,
    apiNameState,
    localIssues,
    serverFieldIssues,
    serverFindings,
    savePhase,
    saveError,
    conflict,
    hasPendingUncertainPlan,
    hasDirtyInputs: localVersion > 0,
    submit,
    acceptLatestConflict,
    rebaseAndResaveConflict,
    discardPendingPlan,
  };
}
