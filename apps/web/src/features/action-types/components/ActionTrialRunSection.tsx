// 行动试运行工作区：针对已保存配置填写参数、查找已发布对象或补充未发布纯行动对象示例，并排呈现旧值到预计值差异与条件结果。
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import {
  type ActionParameter,
  type ActionTrialInput,
  type ActionTrialResult,
  type ActionValues,
  type PropertyBaseType,
  type ResolvedActionObjectBundle,
  runActionTrial,
  type SavedActionDraft,
} from '../../../shared/api/actionTypes';
import {
  lookupObjects,
  type LookupResult,
  type ObjectCandidate,
  type ObjectKey,
} from '../../../shared/api/objects';
import { ApiProblemError, isAbortOrStaleError, parseProblem } from '../../../shared/api/requests';
import {
  Button,
  cx,
  ErrorNotice,
  GSearch,
  IconAlertCircle,
  IconAlertTriangle,
  IconRefresh,
  Input,
  Select,
  type SelectOption,
  StatusDot,
} from '../../../shared/ui';
import { resolveConditionDisplay } from '../../../shared/actions/conditionPresentation';
import {
  areTrialScalarsEqual,
  BASE_TYPE_LABELS,
  computeTrialRequiredSampleFields,
  formatConditionReadable,
  formatNowWithLocalOffset,
  formatScalarDisplay,
  getObjectPrimaryKeyProperty,
  getObjectPropertyLabelByApiName,
  getObjectPropertyMap,
  parseTypedScalar,
  resolveLookupPrerequisites,
  TRIAL_OVERALL_STATUS_META,
} from '../model/actionModel';
import styles from '../ActionTypesPage.module.css';

export interface ActionTrialRunSectionProps {
  document: SavedActionDraft;
  changeId: string | null;
  changeRevision?: number;
  detailRevision?: number;
  hasBlockingFindings?: boolean;
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>;
  onReloadAction?: () => void;
}

interface ParamInputState {
  /** 'omit' 表示省略不传；'null' 表示清空（仅可空项可用）；'value' 表示按 rawText 解析。 */
  readonly mode: 'omit' | 'value' | 'null';
  readonly rawText: string;
  readonly selectedTitle?: string;
}

interface SampleFieldInputState {
  readonly isNull: boolean;
  readonly rawText: string;
}

interface LookupWidgetState {
  readonly keyInputMode: boolean;
  /** 已选对象后自动收起查找区，点“重选”再展开，避免重复展示同一对象。 */
  readonly pickerOpen: boolean;
  readonly queryText: string;
  readonly by: 'auto' | 'name' | 'code';
  readonly constraints: Record<string, string>;
  readonly loading: boolean;
  readonly result: LookupResult | null;
  readonly error: string | null;
}

const LOOKUP_BY_OPTIONS: readonly SelectOption<'auto' | 'name' | 'code'>[] = [
  { value: 'auto', label: '名称或编码' },
  { value: 'name', label: '按名称' },
  { value: 'code', label: '按编码' },
];

const BOOLEAN_SAMPLE_OPTIONS: readonly SelectOption<string>[] = [
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
];

const MATCH_KIND_LABELS: Record<ObjectCandidate['match'], string> = {
  name: '名称',
  alias: '别名',
  code: '编码',
  similar: '近似',
};

function defaultLookupState(): LookupWidgetState {
  return {
    keyInputMode: false,
    pickerOpen: true,
    queryText: '',
    by: 'auto',
    constraints: {},
    loading: false,
    result: null,
    error: null,
  };
}

/** 渲染已保存行动配置的试运行表单与即时结果对比区。 */
export function ActionTrialRunSection({
  document: doc,
  changeId,
  changeRevision,
  detailRevision,
  hasBlockingFindings = false,
  objectsById,
  onReloadAction,
}: ActionTrialRunSectionProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();

  const actionSignature = `${doc.stableId}::${changeId ?? 'pub'}::${changeRevision ?? 'pub'}::${detailRevision ?? 'pub'}`;

  const [paramInputs, setParamInputs] = useState<Record<string, ParamInputState>>({});
  const [sampleInputs, setSampleInputs] = useState<
    Record<string, Record<string, SampleFieldInputState>>
  >({});
  const [lookupStates, setLookupStates] = useState<Record<string, LookupWidgetState>>({});
  const [localInputErrors, setLocalInputErrors] = useState<Record<string, string>>({});

  const [running, setRunning] = useState(false);
  const [trialResult, setTrialResult] = useState<ActionTrialResult | null>(null);
  const [trialError, setTrialError] = useState<{
    status: number;
    code: string;
    message: string;
    requestId?: string;
    fieldErrors: ReadonlyArray<{ pointer: string; reason: string }>;
  } | null>(null);
  const [resultTab, setResultTab] = useState<'changes' | 'details'>('changes');

  const trialAbortRef = useRef<AbortController | null>(null);
  const trialSeqRef = useRef(0);
  const lookupAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const lookupSeqsRef = useRef<Map<string, number>>(new Map());
  const prevActionIdRef = useRef(doc.stableId);
  const resultPanelRef = useRef<HTMLDivElement | null>(null);

  /** 任何输入或上下文变动后立即作废在途试运行并清除旧结果，防止慢响应覆盖新选择。 */
  const invalidateTrialRun = useCallback(() => {
    trialSeqRef.current += 1;
    trialAbortRef.current?.abort();
    trialAbortRef.current = null;
    setRunning(false);
    setTrialResult(null);
    setTrialError(null);
  }, []);

  /** 取消单个对象参数的在途查找，防止旧候选覆盖新输入或已选对象。 */
  const cancelParamLookup = useCallback((paramKey: string) => {
    lookupSeqsRef.current.set(paramKey, (lookupSeqsRef.current.get(paramKey) ?? 0) + 1);
    const ctrl = lookupAbortsRef.current.get(paramKey);
    if (ctrl) {
      ctrl.abort();
      lookupAbortsRef.current.delete(paramKey);
    }
  }, []);

  const scrollResultIntoViewIfNeeded = useCallback(() => {
    window.requestAnimationFrame(() => {
      const el = resultPanelRef.current;
      if (!el) {
        return;
      }
      const rect = el.getBoundingClientRect();
      if (rect.top < 0 || rect.top > window.innerHeight - 120) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }, []);

  // 切换行动或修订更新时取消旧试运行与全部旧查找，防止迟到响应覆盖当前选择
  useEffect(() => {
    invalidateTrialRun();
    for (const [k, ctrl] of lookupAbortsRef.current.entries()) {
      lookupSeqsRef.current.set(k, (lookupSeqsRef.current.get(k) ?? 0) + 1);
      ctrl.abort();
    }
    lookupAbortsRef.current.clear();
    setLocalInputErrors({});

    if (prevActionIdRef.current !== doc.stableId) {
      prevActionIdRef.current = doc.stableId;
      setParamInputs({});
      setSampleInputs({});
      setLookupStates({});
    }
  }, [actionSignature, doc.stableId, invalidateTrialRun]);

  useEffect(() => {
    return () => {
      trialAbortRef.current?.abort();
      for (const ctrl of lookupAbortsRef.current.values()) {
        ctrl.abort();
      }
    };
  }, []);

  const targetBundle = objectsById.get(doc.objectType);
  const targetPropMap = useMemo(
    () => getObjectPropertyMap(targetBundle?.document),
    [targetBundle?.document],
  );

  const paramEntries = useMemo(() => Object.entries(doc.parameters ?? {}), [doc.parameters]);

  const condExprById = useMemo(() => {
    const map = new Map<string, string>();
    for (const cond of doc.conditions ?? []) {
      map.set(cond.id, formatConditionReadable(cond, doc, objectsById));
    }
    return map;
  }, [doc, objectsById]);

  const resolveParamBaseType = useCallback(
    (param: ActionParameter): PropertyBaseType => {
      if (param.object?.objectType) {
        const refObj = objectsById.get(param.object.objectType)?.document;
        const pkProp = getObjectPrimaryKeyProperty(refObj);
        return pkProp?.baseType ?? 'string';
      }
      if (param.property) {
        return targetPropMap.get(param.property)?.baseType ?? 'string';
      }
      return 'string';
    },
    [objectsById, targetPropMap],
  );

  const isParamNullable = useCallback(
    (param: ActionParameter): boolean => {
      if (param.target || param.required) {
        return false;
      }
      const prop = param.property ? targetPropMap.get(param.property) : undefined;
      if (prop?.source?.kind === 'action' && prop.source.required) {
        return false;
      }
      return true;
    },
    [targetPropMap],
  );

  // 实时计算当前表单状态下已传入的参数键与非空对象参数键，用于精准推导未发布纯行动对象的示例属性集合
  const { providedParamKeys, providedObjectKeys } = useMemo(() => {
    const pKeys = new Set<string>();
    const oKeys = new Set<string>();
    for (const [key, param] of paramEntries) {
      const state = paramInputs[key];
      if (!state || state.mode === 'omit') {
        continue;
      }
      if (state.mode === 'null') {
        pKeys.add(key);
        continue;
      }
      const baseType = resolveParamBaseType(param);
      const hasValue =
        baseType === 'string' ? state.rawText.length > 0 : state.rawText.trim().length > 0;
      if (hasValue) {
        pKeys.add(key);
        if (param.object?.objectType && state.rawText.trim().length > 0) {
          oKeys.add(key);
        }
      }
    }
    return { providedParamKeys: pKeys, providedObjectKeys: oKeys };
  }, [paramEntries, paramInputs, resolveParamBaseType]);

  const requiredSamplesByParam = useMemo(
    () =>
      computeTrialRequiredSampleFields(doc, objectsById, providedParamKeys, providedObjectKeys),
    [doc, objectsById, providedParamKeys, providedObjectKeys],
  );

  function getParamState(key: string): ParamInputState {
    return paramInputs[key] ?? { mode: 'omit', rawText: '' };
  }

  function updateParamState(key: string, next: ParamInputState): void {
    invalidateTrialRun();
    setParamInputs((prev) => ({ ...prev, [key]: next }));
    setLocalInputErrors((prev) => {
      if (!(key in prev)) {
        return prev;
      }
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
  }

  function getSampleFieldState(paramKey: string, propId: string): SampleFieldInputState {
    return sampleInputs[paramKey]?.[propId] ?? { isNull: false, rawText: '' };
  }

  function updateSampleFieldState(
    paramKey: string,
    propId: string,
    next: SampleFieldInputState,
  ): void {
    invalidateTrialRun();
    setSampleInputs((prev) => ({
      ...prev,
      [paramKey]: {
        ...(prev[paramKey] ?? {}),
        [propId]: next,
      },
    }));
    const errKey = `sample:${paramKey}:${propId}`;
    setLocalInputErrors((prev) => {
      if (!(errKey in prev)) {
        return prev;
      }
      const copy = { ...prev };
      delete copy[errKey];
      return copy;
    });
  }

  function getLookupState(paramKey: string): LookupWidgetState {
    return lookupStates[paramKey] ?? defaultLookupState();
  }

  function updateLookupState(
    paramKey: string,
    updater: (prev: LookupWidgetState) => LookupWidgetState,
  ): void {
    setLookupStates((prev) => ({
      ...prev,
      [paramKey]: updater(prev[paramKey] ?? defaultLookupState()),
    }));
  }

  async function handleLookupObjects(
    paramKey: string,
    refBundle: ResolvedActionObjectBundle,
  ): Promise<void> {
    const widget = getLookupState(paramKey);
    const queryText = widget.queryText.trim();
    if (!queryText) {
      updateLookupState(paramKey, (prev) => ({ ...prev, error: '请输入名称或编码再查找。' }));
      return;
    }

    const prereqs = resolveLookupPrerequisites(refBundle);
    const constraints: Record<string, ObjectKey> = {};
    const missingPrereqs: string[] = [];
    for (const spec of prereqs) {
      const val = (widget.constraints[spec.constraintKey] ?? '').trim();
      if (!val) {
        missingPrereqs.push(spec.label);
        continue;
      }
      const fromBundle = spec.fromObjectTypeId ? objectsById.get(spec.fromObjectTypeId) : undefined;
      const fromPkType = getObjectPrimaryKeyProperty(fromBundle?.document)?.baseType;
      if (fromPkType === 'integer') {
        const parsedKey = parseTypedScalar('integer', val);
        if (!parsedKey.ok) {
          updateLookupState(paramKey, (prev) => ({
            ...prev,
            error: `查找前提「${spec.label}」：${parsedKey.error}`,
          }));
          return;
        }
        constraints[spec.constraintKey] = parsedKey.value as ObjectKey;
      } else {
        constraints[spec.constraintKey] = val;
      }
    }
    if (missingPrereqs.length > 0) {
      updateLookupState(paramKey, (prev) => ({
        ...prev,
        error: `需先填写查找前提：${missingPrereqs.join('、')}。`,
      }));
      return;
    }

    const objectApiName = refBundle.publishedApiName || refBundle.document.apiName;
    if (!objectApiName) {
      updateLookupState(paramKey, (prev) => ({
        ...prev,
        error: '缺少对象 API 名，请改用按键输入。',
      }));
      return;
    }

    const ontology = session.settings.ontology?.trim() ?? '';
    if (!ontology) {
      updateLookupState(paramKey, (prev) => ({
        ...prev,
        loading: false,
        error: '当前会话未提供本体标识，暂无法按名称或编码查找，请改用按键输入。',
      }));
      return;
    }

    cancelParamLookup(paramKey);
    const ctrl = new AbortController();
    lookupAbortsRef.current.set(paramKey, ctrl);
    const nextSeq = (lookupSeqsRef.current.get(paramKey) ?? 0) + 1;
    lookupSeqsRef.current.set(paramKey, nextSeq);

    updateLookupState(paramKey, (prev) => ({
      ...prev,
      loading: true,
      result: null,
      error: null,
    }));

    try {
      const result = await lookupObjects(
        requestClient,
        {
          ontology,
          objectType: objectApiName,
          text: queryText,
          constraints,
          ...(widget.by !== 'auto' ? { by: widget.by } : {}),
          pageSize: 10,
        },
        ctrl.signal,
      );

      if (lookupSeqsRef.current.get(paramKey) !== nextSeq) {
        return;
      }
      updateLookupState(paramKey, (prev) => ({
        ...prev,
        loading: false,
        result,
        error: null,
      }));
    } catch (err) {
      if (isAbortOrStaleError(err) || lookupSeqsRef.current.get(paramKey) !== nextSeq) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      updateLookupState(paramKey, (prev) => ({
        ...prev,
        loading: false,
        result: null,
        error: problem.detail || problem.title,
      }));
    }
  }

  async function handleRunTrial(): Promise<void> {
    const errors: Record<string, string> = {};
    const parametersPayload: ActionValues = {};

    for (const [key, param] of paramEntries) {
      const state = getParamState(key);
      if (state.mode === 'omit') {
        continue;
      }
      if (state.mode === 'null') {
        if (isParamNullable(param)) {
          parametersPayload[key] = null;
        }
        continue;
      }
      const baseType = resolveParamBaseType(param);
      if (baseType !== 'string' && !state.rawText.trim()) {
        continue;
      }
      if (baseType === 'string' && state.rawText === '') {
        continue;
      }
      const parsed = parseTypedScalar(baseType, state.rawText);
      if (!parsed.ok) {
        errors[key] = parsed.error;
        continue;
      }
      parametersPayload[key] = parsed.value;
    }

    const samplesPayload: Record<string, ActionValues> = {};
    for (const [paramKey, propIds] of requiredSamplesByParam.entries()) {
      const param = doc.parameters[paramKey];
      const refBundle = param?.object?.objectType
        ? objectsById.get(param.object.objectType)
        : undefined;
      const refPropMap = getObjectPropertyMap(refBundle?.document);
      const sampleRecord: ActionValues = {};

      for (const propId of propIds) {
        const fieldState = getSampleFieldState(paramKey, propId);
        const isPlant = refBundle?.document.plantPropertyId === propId;
        if (fieldState.isNull && !isPlant) {
          sampleRecord[propId] = null;
          continue;
        }
        const prop = refPropMap.get(propId);
        const baseType = prop?.baseType ?? 'string';
        const emptyHint = isPlant ? '请填写示例值。' : '请填写示例值，或勾选“为空”。';
        if (fieldState.rawText.trim() === '' && baseType !== 'string') {
          errors[`sample:${paramKey}:${propId}`] = emptyHint;
          continue;
        }
        if (baseType === 'string' && fieldState.rawText === '') {
          errors[`sample:${paramKey}:${propId}`] = emptyHint;
          continue;
        }
        const parsed = parseTypedScalar(baseType, fieldState.rawText);
        if (!parsed.ok) {
          errors[`sample:${paramKey}:${propId}`] = parsed.error;
          continue;
        }
        sampleRecord[propId] = parsed.value;
      }
      samplesPayload[paramKey] = sampleRecord;
    }

    if (Object.keys(errors).length > 0) {
      setLocalInputErrors(errors);
      return;
    }

    setLocalInputErrors({});
    setTrialError(null);

    trialAbortRef.current?.abort();
    const ctrl = new AbortController();
    trialAbortRef.current = ctrl;
    const seq = trialSeqRef.current + 1;
    trialSeqRef.current = seq;
    setRunning(true);

    const input: ActionTrialInput = {
      ...(changeId ? { change: changeId } : {}),
      ...(changeId && typeof changeRevision === 'number' ? { changeRevision } : {}),
      parameters: parametersPayload,
      ...(Object.keys(samplesPayload).length > 0 ? { samples: samplesPayload } : {}),
    };

    try {
      const res = await runActionTrial(requestClient, doc.stableId, input, ctrl.signal);
      if (trialSeqRef.current !== seq) {
        return;
      }
      setTrialResult(res);
      setResultTab('changes');
      scrollResultIntoViewIfNeeded();
    } catch (err) {
      if (isAbortOrStaleError(err) || trialSeqRef.current !== seq) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setTrialResult(null);
      setTrialError({
        status: problem.status,
        code: problem.code,
        message: problem.detail || problem.title,
        requestId: problem.requestId ?? undefined,
        fieldErrors: problem.fieldErrors,
      });
      scrollResultIntoViewIfNeeded();
    } finally {
      if (trialSeqRef.current === seq) {
        setRunning(false);
      }
    }
  }

  function getOmitLabel(param: ActionParameter): string {
    if (param.default) {
      return '留空（使用默认值）';
    }
    if (doc.template === 'modifyObject') {
      return '不修改';
    }
    return '留空';
  }

  function renderValueParamInput(key: string, param: ActionParameter): ReactElement {
    const state = getParamState(key);
    const prop = param.property ? targetPropMap.get(param.property) : undefined;
    const baseType = resolveParamBaseType(param);
    const error = localInputErrors[key];
    const oneOf = prop?.constraints?.oneOf;
    const canClear = isParamNullable(param);
    const allowOmit = !param.required || Boolean(param.default);

    if (baseType === 'boolean') {
      const options: SelectOption<string>[] = [
        ...(allowOmit ? [{ value: '__omit__', label: getOmitLabel(param) }] : []),
        { value: 'true', label: '是' },
        { value: 'false', label: '否' },
        ...(canClear ? [{ value: '__null__', label: '清空' }] : []),
      ];
      const selectVal =
        state.mode === 'null' && canClear
          ? '__null__'
          : state.mode === 'value' && state.rawText
            ? state.rawText
            : allowOmit
              ? '__omit__'
              : null;
      return (
        <Select
          size="sm"
          aria-label={param.name}
          placeholder="请选择"
          options={options}
          value={selectVal}
          error={error}
          onValueChange={(next) => {
            if (!next || next === '__omit__') {
              updateParamState(key, { mode: 'omit', rawText: '' });
            } else if (next === '__null__' && canClear) {
              updateParamState(key, { mode: 'null', rawText: '' });
            } else {
              updateParamState(key, { mode: 'value', rawText: next });
            }
          }}
        />
      );
    }

    if (oneOf && oneOf.length > 0) {
      const options: SelectOption<string>[] = [
        ...(allowOmit ? [{ value: '__omit__', label: getOmitLabel(param) }] : []),
        ...oneOf.map((entry) => ({
          value: entry.value,
          label: entry.label ? `${entry.label} (${entry.value})` : entry.value,
        })),
        ...(canClear ? [{ value: '__null__', label: '清空' }] : []),
      ];
      const selectVal =
        state.mode === 'null' && canClear
          ? '__null__'
          : state.mode === 'value' && state.rawText
            ? state.rawText
            : allowOmit
              ? '__omit__'
              : null;
      return (
        <Select
          size="sm"
          aria-label={param.name}
          placeholder="请选择"
          options={options}
          value={selectVal}
          error={error}
          onValueChange={(next) => {
            if (!next || next === '__omit__') {
              updateParamState(key, { mode: 'omit', rawText: '' });
            } else if (next === '__null__' && canClear) {
              updateParamState(key, { mode: 'null', rawText: '' });
            } else {
              updateParamState(key, { mode: 'value', rawText: next });
            }
          }}
        />
      );
    }

    if (baseType === 'date') {
      return (
        <Input
          size="sm"
          type="date"
          aria-label={param.name}
          disabled={state.mode === 'null'}
          value={state.mode === 'value' ? state.rawText : ''}
          error={error}
          onChange={(event) => {
            const val = event.target.value;
            updateParamState(
              key,
              val ? { mode: 'value', rawText: val } : { mode: 'omit', rawText: '' },
            );
          }}
        />
      );
    }

    if (baseType === 'timestamp') {
      return (
        <div className={styles.inlineFieldRow}>
          <div className={styles.inlineFieldGrow}>
            <Input
              size="sm"
              aria-label={param.name}
              monospace
              disabled={state.mode === 'null'}
              placeholder={
                state.mode === 'null'
                  ? '已设为清空'
                  : param.default
                    ? '留空使用默认值，或填带时区时间'
                    : '2026-12-19T12:00:00+08:00'
              }
              value={state.mode === 'value' ? state.rawText : ''}
              error={error}
              onChange={(event) => {
                const val = event.target.value;
                updateParamState(
                  key,
                  val ? { mode: 'value', rawText: val } : { mode: 'omit', rawText: '' },
                );
              }}
            />
          </div>
          <Button
            size="sm"
            kind="ghost"
            disabled={state.mode === 'null'}
            onClick={() =>
              updateParamState(key, { mode: 'value', rawText: formatNowWithLocalOffset() })
            }
          >
            当前时刻
          </Button>
        </div>
      );
    }

    let placeholder: string;
    if (state.mode === 'null') {
      placeholder = '已设为清空';
    } else if (param.default) {
      placeholder = '留空使用默认值';
    } else if (doc.template === 'modifyObject' && !param.required) {
      placeholder =
        baseType === 'integer'
          ? '输入整数，留空不修改'
          : baseType === 'decimal'
            ? '输入小数，留空不修改'
            : '留空不修改';
    } else if (baseType === 'integer') {
      placeholder = '输入整数';
    } else if (baseType === 'decimal') {
      placeholder = '输入十进制小数';
    } else {
      placeholder = param.required ? '请输入' : '选填';
    }

    return (
      <Input
        size="sm"
        aria-label={param.name}
        monospace={baseType === 'integer' || baseType === 'decimal'}
        disabled={state.mode === 'null'}
        placeholder={placeholder}
        value={state.mode === 'value' ? state.rawText : ''}
        error={error}
        onChange={(event) => {
          const val = event.target.value;
          updateParamState(
            key,
            val.length > 0 ? { mode: 'value', rawText: val } : { mode: 'omit', rawText: '' },
          );
        }}
      />
    );
  }

  function renderObjectParamInput(key: string, param: ActionParameter): ReactElement {
    const state = getParamState(key);
    const refId = param.object?.objectType ?? '';
    const refBundle = objectsById.get(refId);
    const baseType = resolveParamBaseType(param);
    const error = localInputErrors[key];

    if (!refBundle) {
      return (
        <Input
          size="sm"
          aria-label={param.name}
          monospace
          disabled={state.mode === 'null'}
          placeholder={baseType === 'integer' ? '输入整数对象主键' : '输入对象主键'}
          value={state.mode === 'value' ? state.rawText : ''}
          error={error}
          onChange={(event) => {
            const val = event.target.value;
            updateParamState(
              key,
              val.trim() ? { mode: 'value', rawText: val } : { mode: 'omit', rawText: '' },
            );
          }}
        />
      );
    }

    // 1. 已发布对象：名称/编码查找（选中后收起重复候选）+ 按键输入回退
    if (refBundle.isPublished) {
      const widget = getLookupState(key);
      const prereqs = resolveLookupPrerequisites(refBundle);
      const propLabelByApi = getObjectPropertyLabelByApiName(refBundle.document);
      if (state.mode === 'null') {
        return <span className={styles.fieldHint}>已设为清空</span>;
      }
      const hasSelected = state.mode === 'value' && state.rawText.trim().length > 0;
      const showLookupControls = !widget.keyInputMode && (!hasSelected || widget.pickerOpen);

      return (
        <div className={styles.lookupBox}>
          {hasSelected && !widget.keyInputMode && (
            <div className={styles.lookupSelectedChip}>
              <span className={styles.lookupSelectedMain}>
                {state.selectedTitle ? `${state.selectedTitle} · ` : ''}
                <code className={styles.subMono}>{state.rawText}</code>
              </span>
              <span className={styles.trialParamActions}>
                <Button
                  size="sm"
                  kind="ghost"
                  onClick={() => {
                    cancelParamLookup(key);
                    updateLookupState(key, (prev) => ({
                      ...prev,
                      loading: false,
                      pickerOpen: !prev.pickerOpen,
                      result: null,
                      error: null,
                    }));
                  }}
                >
                  {widget.pickerOpen ? '收起' : '重选'}
                </Button>
                <Button
                  size="sm"
                  kind="ghost"
                  onClick={() => {
                    cancelParamLookup(key);
                    updateParamState(key, { mode: 'omit', rawText: '' });
                    updateLookupState(key, (prev) => ({
                      ...prev,
                      loading: false,
                      pickerOpen: true,
                      result: null,
                      error: null,
                    }));
                  }}
                >
                  清除
                </Button>
              </span>
            </div>
          )}

          {widget.keyInputMode ? (
            <Input
              size="sm"
              aria-label={`${param.name} 主键`}
              monospace
              placeholder={baseType === 'integer' ? '输入整数主键' : '输入对象主键'}
              value={state.mode === 'value' ? state.rawText : ''}
              error={error}
              onChange={(event) => {
                const val = event.target.value;
                updateParamState(
                  key,
                  val.trim() ? { mode: 'value', rawText: val } : { mode: 'omit', rawText: '' },
                );
              }}
            />
          ) : (
            showLookupControls && (
              <>
                {prereqs.length > 0 && (
                  <div className={styles.editorRowGrid}>
                    {prereqs.map((spec) => (
                      <Input
                        key={spec.constraintKey}
                        size="sm"
                        label={`查找前提 · ${spec.label}`}
                        placeholder={`输入「${spec.targetObjectName}」主键`}
                        value={widget.constraints[spec.constraintKey] ?? ''}
                        onChange={(event) => {
                          const val = event.target.value;
                          cancelParamLookup(key);
                          updateLookupState(key, (prev) => ({
                            ...prev,
                            loading: false,
                            result: null,
                            error: null,
                            constraints: { ...prev.constraints, [spec.constraintKey]: val },
                          }));
                        }}
                      />
                    ))}
                  </div>
                )}

                <div className={styles.inlineFieldRow}>
                  <div className={styles.inlineFieldGrow}>
                    <Input
                      size="sm"
                      leadingIcon={GSearch}
                      aria-label={`查找 ${param.name}`}
                      placeholder="按名称或编码查找对象"
                      value={widget.queryText}
                      onChange={(event) => {
                        const val = event.target.value;
                        cancelParamLookup(key);
                        updateLookupState(key, (prev) => ({
                          ...prev,
                          loading: false,
                          result: null,
                          error: null,
                          queryText: val,
                        }));
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          void handleLookupObjects(key, refBundle);
                        }
                      }}
                    />
                  </div>
                  <Select
                    size="sm"
                    aria-label="查找方式"
                    options={LOOKUP_BY_OPTIONS}
                    value={widget.by}
                    onValueChange={(next) => {
                      cancelParamLookup(key);
                      updateLookupState(key, (prev) => ({
                        ...prev,
                        loading: false,
                        result: null,
                        error: null,
                        by: next ?? 'auto',
                      }));
                    }}
                  />
                  <Button
                    size="sm"
                    kind="secondary"
                    loading={widget.loading}
                    onClick={() => void handleLookupObjects(key, refBundle)}
                  >
                    查找
                  </Button>
                </div>

                {widget.error && (
                  <span className={styles.fieldError} role="alert">
                    {widget.error}
                  </span>
                )}

                {widget.result && (
                  <>
                    {widget.result.status === 'no_index' ? (
                      <span className={styles.fieldHint}>
                        该对象尚未建立名称/编码索引，请改用按键输入。
                      </span>
                    ) : widget.result.items.length === 0 ? (
                      <span className={styles.fieldHint}>未找到匹配的可见对象。</span>
                    ) : (
                      <ul className={styles.lookupCandidateList} aria-label="查找结果">
                        {widget.result.items.map((cand) => {
                          const propSummary = Object.entries(cand.properties)
                            .slice(0, 4)
                            .map(([propKey, propVal]) => {
                              const label = propLabelByApi.get(propKey) ?? propKey;
                              return `${label}：${formatScalarDisplay(propVal)}`;
                            })
                            .join(' · ');
                          return (
                            <li key={String(cand.key)}>
                              <button
                                type="button"
                                className={styles.lookupCandidateBtn}
                                onClick={() => {
                                  cancelParamLookup(key);
                                  updateParamState(key, {
                                    mode: 'value',
                                    rawText: String(cand.key),
                                    selectedTitle: cand.title,
                                  });
                                  updateLookupState(key, (prev) => ({
                                    ...prev,
                                    loading: false,
                                    pickerOpen: false,
                                    result: null,
                                    error: null,
                                  }));
                                }}
                              >
                                <span className={styles.lookupCandidateHeader}>
                                  <span className={styles.lookupCandidateTitle}>
                                    {cand.title || String(cand.key)}
                                  </span>
                                  <code className={styles.subMono}>{String(cand.key)}</code>
                                  <span className={styles.tagNeutral}>
                                    {MATCH_KIND_LABELS[cand.match]}
                                  </span>
                                </span>
                                {propSummary && (
                                  <span className={styles.lookupCandidateProps}>{propSummary}</span>
                                )}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </>
                )}

                {error && (
                  <span className={styles.fieldError} role="alert">
                    {error}
                  </span>
                )}
              </>
            )
          )}
        </div>
      );
    }

    // 2. 未发布但由数据表供数：不支持示例
    if (refBundle.document.source?.kind !== 'action') {
      return (
        <div className={styles.calloutWarn}>
          <div className={styles.calloutMain}>
            <IconAlertTriangle size={15} className={styles.calloutIconWarn} />
            <span>
              对象类型「{refBundle.document.name || refBundle.document.apiName}
              」尚未发布且由数据表供数，暂无法读取或填写示例。
            </span>
          </div>
        </div>
      );
    }

    // 3. 未发布的纯行动供数对象：显式输入示例对象键及本次确切需要的属性
    const neededPropIds = requiredSamplesByParam.get(key) ?? [];
    const refPropMap = getObjectPropertyMap(refBundle.document);

    return (
      <div className={styles.section}>
        <Input
          size="sm"
          aria-label={`${param.name} 示例对象键`}
          monospace
          disabled={state.mode === 'null'}
          placeholder={
            state.mode === 'null'
              ? '已设为清空'
              : baseType === 'integer'
                ? '输入示例整数主键'
                : '输入示例对象主键'
          }
          value={state.mode === 'value' ? state.rawText : ''}
          error={error}
          onChange={(event) => {
            const val = event.target.value;
            updateParamState(
              key,
              val.trim() ? { mode: 'value', rawText: val } : { mode: 'omit', rawText: '' },
            );
          }}
        />

        {state.mode === 'value' && state.rawText.trim().length > 0 && (
          <div className={styles.sampleSection} data-testid={`trial-sample-${key}`}>
            <div className={styles.sectionHeader}>
              <span className={styles.fieldLabel}>
                示例对象属性（{refBundle.document.name || refBundle.document.apiName} · 未发布）
              </span>
              <span className={styles.tagWarn}>示例</span>
            </div>

            {neededPropIds.length === 0 ? (
              <span className={styles.fieldHint}>本次无需补充示例属性。</span>
            ) : (
              neededPropIds.map((propId) => {
                const prop = refPropMap.get(propId);
                const propType: PropertyBaseType = prop?.baseType ?? 'string';
                const fieldState = getSampleFieldState(key, propId);
                const fieldErr = localInputErrors[`sample:${key}:${propId}`];
                const isPlant = refBundle.document.plantPropertyId === propId;
                const isSubmitTimeOld =
                  Boolean(param.target) && doc.submitTime.includes(propId);

                return (
                  <div key={propId} className={styles.sampleRow}>
                    <div className={styles.trialParamHeader}>
                      <span className={styles.trialParamTitleGroup}>
                        <span className={styles.fieldLabel}>
                          {prop?.name || prop?.apiName || propId}
                        </span>
                        <span className={styles.tagNeutral}>{BASE_TYPE_LABELS[propType]}</span>
                        {isPlant && <span className={styles.tagWarn}>范围属性</span>}
                        {isSubmitTimeOld && <span className={styles.tagNeutral}>时间旧值</span>}
                      </span>
                      {!isPlant && (
                        <label className={styles.nullToggle}>
                          <input
                            type="checkbox"
                            checked={fieldState.isNull}
                            onChange={(event) =>
                              updateSampleFieldState(key, propId, {
                                isNull: event.target.checked,
                                rawText: event.target.checked ? '' : fieldState.rawText,
                              })
                            }
                          />
                          <span>为空</span>
                        </label>
                      )}
                    </div>

                    {!fieldState.isNull && (
                      <>
                        {propType === 'boolean' ? (
                          <Select
                            size="sm"
                            aria-label={`${prop?.name || propId} 示例值`}
                            options={BOOLEAN_SAMPLE_OPTIONS}
                            value={
                              fieldState.rawText === 'true' || fieldState.rawText === 'false'
                                ? fieldState.rawText
                                : null
                            }
                            placeholder="选择是/否"
                            error={fieldErr}
                            onValueChange={(next) =>
                              updateSampleFieldState(key, propId, {
                                isNull: false,
                                rawText: next ?? '',
                              })
                            }
                          />
                        ) : propType === 'date' ? (
                          <Input
                            size="sm"
                            type="date"
                            aria-label={`${prop?.name || propId} 示例值`}
                            value={fieldState.rawText}
                            error={fieldErr}
                            onChange={(event) =>
                              updateSampleFieldState(key, propId, {
                                isNull: false,
                                rawText: event.target.value,
                              })
                            }
                          />
                        ) : propType === 'timestamp' ? (
                          <div className={styles.inlineFieldRow}>
                            <div className={styles.inlineFieldGrow}>
                              <Input
                                size="sm"
                                monospace
                                aria-label={`${prop?.name || propId} 示例值`}
                                placeholder="2026-12-19T12:00:00+08:00"
                                value={fieldState.rawText}
                                error={fieldErr}
                                onChange={(event) =>
                                  updateSampleFieldState(key, propId, {
                                    isNull: false,
                                    rawText: event.target.value,
                                  })
                                }
                              />
                            </div>
                            <Button
                              size="sm"
                              kind="ghost"
                              onClick={() =>
                                updateSampleFieldState(key, propId, {
                                  isNull: false,
                                  rawText: formatNowWithLocalOffset(),
                                })
                              }
                            >
                              当前时刻
                            </Button>
                          </div>
                        ) : (
                          <Input
                            size="sm"
                            monospace={propType === 'integer' || propType === 'decimal'}
                            aria-label={`${prop?.name || propId} 示例值`}
                            placeholder="填写当前示例值"
                            value={fieldState.rawText}
                            error={fieldErr}
                            onChange={(event) =>
                              updateSampleFieldState(key, propId, {
                                isNull: false,
                                rawText: event.target.value,
                              })
                            }
                          />
                        )}
                      </>
                    )}
                    {fieldState.isNull && fieldErr && (
                      <span className={styles.fieldError} role="alert">
                        {fieldErr}
                      </span>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    );
  }

  function renderDiffPanel(result: ActionTrialResult): ReactElement {
    const overallMeta = TRIAL_OVERALL_STATUS_META[result.status];
    const changeSummaryText =
      result.changes.length === 0
        ? result.status === 'met'
          ? '无变化'
          : null
        : result.changes
            .map((ch) =>
              ch.created
                ? `预计新建 1 条${objectsById.get(ch.objectType)?.document.name || '对象'}`
                : `预计修改 1 条${objectsById.get(ch.objectType)?.document.name || '对象'}`,
            )
            .join('，');

    const createdPreviewKeys = result.changes
      .filter((ch) => ch.created)
      .map((ch) => ({
        objectName: objectsById.get(ch.objectType)?.document.name || '对象',
        key: formatScalarDisplay(ch.key),
      }));

    return (
      <>
        <div className={styles.resultHeader}>
          <div className={styles.sectionTitleGroup}>
            <StatusDot tone={overallMeta.tone} label={overallMeta.label} />
            {changeSummaryText && <span className={styles.fieldHint}>{changeSummaryText}</span>}
            {result.sample && <span className={styles.tagWarn}>基于示例</span>}
          </div>
        </div>

        <div className={styles.segmentedTabs} role="tablist" aria-label="试运行结果视图">
          <button
            type="button"
            role="tab"
            aria-selected={resultTab === 'changes'}
            className={cx(
              styles.segmentedTab,
              resultTab === 'changes' && styles.segmentedTabActive,
            )}
            onClick={() => setResultTab('changes')}
          >
            预计变更
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={resultTab === 'details'}
            className={cx(
              styles.segmentedTab,
              resultTab === 'details' && styles.segmentedTabActive,
            )}
            onClick={() => setResultTab('details')}
          >
            运行明细
          </button>
        </div>

        {resultTab === 'changes' ? (
          <>
            {result.status === 'unknown' && (
              <div className={styles.calloutWarn} role="status">
                <div className={styles.calloutMain}>
                  <IconAlertTriangle size={15} className={styles.calloutIconWarn} />
                  <span>
                    对象不存在、不在当前授权范围内，或所需属性无法读取，未生成预计变更。
                  </span>
                </div>
              </div>
            )}

            {result.parameterErrors.length > 0 && (
              <div className={styles.calloutBad} role="alert">
                <div className={styles.section}>
                  {result.parameterErrors.map((pe, idx) => {
                    const paramLabel = doc.parameters[pe.parameter]?.name || pe.parameter;
                    return (
                      <div key={`${pe.parameter}-${idx}`} className={styles.calloutMain}>
                        <IconAlertCircle size={15} className={styles.calloutIconBad} />
                        <span>
                          <strong>{paramLabel}</strong>：{pe.message}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {result.changes.length > 0 ? (
              result.changes.map((change, idx) => {
                const changeObjBundle = objectsById.get(change.objectType);
                const changePropMap = getObjectPropertyMap(changeObjBundle?.document);
                const objDisplayName =
                  changeObjBundle?.document.name || changeObjBundle?.document.apiName || '对象';

                const setKeys = Object.keys(change.set ?? {});
                const submitTimeKeys = change.submitTime ?? [];
                const orderedPropIds: string[] = [];
                const seen = new Set<string>();
                for (const p of changeObjBundle?.document.properties ?? []) {
                  if (
                    p.stableId &&
                    (setKeys.includes(p.stableId) || submitTimeKeys.includes(p.stableId))
                  ) {
                    orderedPropIds.push(p.stableId);
                    seen.add(p.stableId);
                  }
                }
                for (const id of [...setKeys, ...submitTimeKeys]) {
                  if (!seen.has(id)) {
                    orderedPropIds.push(id);
                    seen.add(id);
                  }
                }

                return (
                  <div
                    key={`${change.objectType}-${String(change.key)}-${idx}`}
                    className={styles.diffCard}
                    data-testid="trial-diff-card"
                  >
                    <div className={styles.diffCardHeader}>
                      <span className={styles.diffCardTitle}>
                        <span className={change.created ? styles.tagOk : styles.tagAccent}>
                          {change.created ? '新建' : '修改'}
                        </span>
                        <span>{objDisplayName}</span>
                        {!change.created && (
                          <code className={styles.subMono}>{formatScalarDisplay(change.key)}</code>
                        )}
                      </span>
                      {!result.sample && change.sample && (
                        <span className={styles.tagWarn}>示例</span>
                      )}
                    </div>

                    {orderedPropIds.length === 0 ? (
                      <div className={styles.diffRow}>
                        <span className={styles.fieldHint}>无属性变化。</span>
                      </div>
                    ) : (
                      <ul className={styles.diffRows}>
                        {orderedPropIds.map((propId) => {
                          const prop = changePropMap.get(propId);
                          const propLabel = prop?.name || prop?.apiName || propId;
                          const isSubmitTime = submitTimeKeys.includes(propId);
                          const hasBefore =
                            !change.created &&
                            Boolean(change.before && propId in change.before);
                          const beforeVal = hasBefore ? change.before?.[propId] : undefined;

                          if (isSubmitTime) {
                            return (
                              <li key={propId} className={styles.diffRow}>
                                <span className={styles.diffFieldLabel}>{propLabel}</span>
                                <span className={styles.diffValueFlow}>
                                  {hasBefore && (
                                    <>
                                      <span className={styles.diffOldPill}>
                                        {formatScalarDisplay(beforeVal)}
                                      </span>
                                      <span className={styles.diffArrow}>→</span>
                                    </>
                                  )}
                                  <span className={styles.diffNeutralPill}>提交时刻写入</span>
                                </span>
                              </li>
                            );
                          }

                          const nextVal = change.set[propId];
                          const unchanged =
                            hasBefore && areTrialScalarsEqual(beforeVal, nextVal, prop?.baseType);

                          return (
                            <li key={propId} className={styles.diffRow}>
                              <span className={styles.diffFieldLabel}>{propLabel}</span>
                              <span className={styles.diffValueFlow}>
                                {!change.created && hasBefore && !unchanged && (
                                  <>
                                    <span className={styles.diffOldPill}>
                                      {formatScalarDisplay(beforeVal)}
                                    </span>
                                    <span className={styles.diffArrow}>→</span>
                                  </>
                                )}
                                {unchanged ? (
                                  <>
                                    <span className={styles.diffNeutralPill}>
                                      {formatScalarDisplay(nextVal)}
                                    </span>
                                    <span className={styles.fieldHint}>无变化</span>
                                  </>
                                ) : nextVal === null ? (
                                  <span className={styles.diffNeutralPill}>
                                    {!change.created ? '清空' : '—'}
                                  </span>
                                ) : (
                                  <span className={styles.diffNewPill}>
                                    {formatScalarDisplay(nextVal)}
                                  </span>
                                )}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                );
              })
            ) : (
              result.status === 'met' && (
                <div className={styles.calloutInfo}>无预计属性变化。</div>
              )
            )}

            {result.conditions.length > 0 && (
              <div className={styles.section}>
                <span className={styles.fieldLabel}>提交条件结果</span>
                <ul className={styles.trialCondList} data-testid="trial-conditions-list">
                  {result.conditions.map((cond, idx) => {
                    const { label, status, detail } = resolveConditionDisplay(
                      cond,
                      idx,
                      condExprById.get(cond.id),
                    );
                    return (
                      <li key={`${cond.id}:${idx}`} className={styles.trialCondRow}>
                        <div className={styles.trialCondLine}>
                          <span className={styles.trialCondExpr}>{label}</span>
                          <span className={styles.trialCondStatus}>
                            <StatusDot tone={status.tone} label={status.label} />
                          </span>
                        </div>
                        {detail && (
                          <span
                            className={
                              cond.status === 'failed'
                                ? styles.trialCondFailMsg
                                : styles.fieldHint
                            }
                          >
                            {detail}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </>
        ) : (
          <dl className={styles.kvList}>
            <dt>发布号</dt>
            <dd>{result.release === 0 ? '尚未发布' : `发布 ${result.release}`}</dd>
            {typeof result.changeRevision === 'number' && (
              <>
                <dt>改动单修订</dt>
                <dd>r{result.changeRevision}</dd>
              </>
            )}
            {typeof result.version === 'number' && (
              <>
                <dt>行动版本</dt>
                <dd>v{result.version}</dd>
              </>
            )}
            {typeof result.conditionVersion === 'number' && (
              <>
                <dt>条件组版本</dt>
                <dd>v{result.conditionVersion}</dd>
              </>
            )}
            {createdPreviewKeys.length > 0 && (
              <>
                <dt>临时预览键</dt>
                <dd>
                  {createdPreviewKeys.map((item, idx) => (
                    <div key={`${item.key}-${idx}`}>
                      {item.objectName}：<code className={styles.subMono}>{item.key}</code>
                      <span className={styles.fieldHint}>（不保留）</span>
                    </div>
                  ))}
                </dd>
              </>
            )}
            <dt>补齐后参数</dt>
            <dd>
              {Object.keys(result.parameters).length === 0
                ? '无'
                : Object.entries(result.parameters)
                    .map(
                      ([k, v]) =>
                        `${doc.parameters[k]?.name || k}：${
                          v === null
                            ? doc.template === 'modifyObject'
                              ? '清空'
                              : '—'
                            : formatScalarDisplay(v)
                        }`,
                    )
                    .join('；')}
            </dd>
          </dl>
        )}
      </>
    );
  }

  return (
    <section
      id="action-trial-section"
      className={styles.section}
      aria-label="试运行"
      data-testid="action-trial-section"
    >
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <h3 className={styles.sectionTitle}>试填参数</h3>
          {changeId && typeof changeRevision === 'number' && (
            <span className={styles.tagNeutral}>改动单 r{changeRevision}</span>
          )}
          <span className={styles.fieldHint}>试运行不会写入数据</span>
        </div>
      </div>

      {hasBlockingFindings && (
        <div className={styles.calloutWarn} role="status">
          <div className={styles.calloutMain}>
            <IconAlertTriangle size={15} className={styles.calloutIconWarn} />
            <span>当前草稿存在阻断项，修复并保存后方可通过试运行。</span>
          </div>
        </div>
      )}

      <div className={styles.trialLayout}>
        <div className={styles.trialFormCol}>
          {paramEntries.length === 0 ? (
            <span className={styles.fieldHint}>本行动无需输入参数。</span>
          ) : (
            paramEntries.map(([key, param]) => {
              const state = getParamState(key);
              const baseType = resolveParamBaseType(param);
              const isObjectParam = Boolean(param.object?.objectType);
              const refBundle = param.object?.objectType
                ? objectsById.get(param.object.objectType)
                : undefined;
              const isPublishedObject = Boolean(isObjectParam && refBundle?.isPublished);
              const lookupWidget = isPublishedObject ? getLookupState(key) : null;
              const canClear = isParamNullable(param);
              const hasInlineNullSelect =
                !isObjectParam &&
                (baseType === 'boolean' ||
                  Boolean(
                    param.property && targetPropMap.get(param.property)?.constraints?.oneOf?.length,
                  ));
              const showClearCheckbox = canClear && !hasInlineNullSelect;

              return (
                <div key={key} className={styles.trialParamBlock}>
                  <div className={styles.trialParamHeader}>
                    <div className={styles.trialParamTitleGroup}>
                      <span className={styles.fieldLabel}>{param.name}</span>
                      {param.required && <span className={styles.requiredStar} aria-label="必填">*</span>}
                      {param.default && <span className={styles.tagNeutral}>有默认值</span>}
                    </div>
                    <div className={styles.trialParamActions}>
                      {isPublishedObject && lookupWidget && state.mode !== 'null' && (
                        <Button
                          size="sm"
                          kind="ghost"
                          onClick={() => {
                            cancelParamLookup(key);
                            invalidateTrialRun();
                            updateLookupState(key, (prev) => ({
                              ...prev,
                              loading: false,
                              keyInputMode: !prev.keyInputMode,
                              pickerOpen: true,
                              result: null,
                              error: null,
                            }));
                          }}
                        >
                          {lookupWidget.keyInputMode ? '按名称查找' : '按键输入'}
                        </Button>
                      )}
                      {showClearCheckbox && (
                        <label className={styles.nullToggle}>
                          <input
                            type="checkbox"
                            checked={state.mode === 'null'}
                            onChange={(event) => {
                              if (isPublishedObject) {
                                cancelParamLookup(key);
                                updateLookupState(key, (prev) => ({
                                  ...prev,
                                  loading: false,
                                  result: null,
                                  error: null,
                                }));
                              }
                              if (event.target.checked) {
                                updateParamState(key, { mode: 'null', rawText: '' });
                              } else {
                                updateParamState(key, { mode: 'omit', rawText: '' });
                              }
                            }}
                          />
                          <span>清空</span>
                        </label>
                      )}
                    </div>
                  </div>

                  {param.description && (
                    <span className={styles.fieldHint}>{param.description}</span>
                  )}

                  {isObjectParam
                    ? renderObjectParamInput(key, param)
                    : renderValueParamInput(key, param)}
                </div>
              );
            })
          )}

          <div className={styles.inlineFieldRow}>
            <Button
              kind="primary"
              size="sm"
              loading={running}
              data-testid="run-trial-btn"
              onClick={() => void handleRunTrial()}
            >
              {running ? '试运行中…' : '试运行'}
            </Button>
            {(trialResult || trialError) && (
              <Button
                kind="ghost"
                size="sm"
                onClick={() => invalidateTrialRun()}
              >
                清除结果
              </Button>
            )}
          </div>
        </div>

        <div
          ref={resultPanelRef}
          className={cx(
            styles.trialResultCol,
            !trialResult && !trialError && styles.trialResultColEmpty,
          )}
          data-testid="trial-result-panel"
        >
          {trialError ? (
            <div className={styles.section}>
              <ErrorNotice
                message={
                  trialError.code === 'data_not_ready' || trialError.status === 503
                    ? `读取未就绪：${trialError.message}`
                    : trialError.message
                }
                requestId={trialError.requestId}
                action={
                  trialError.status === 412 && onReloadAction ? (
                    <Button
                      size="sm"
                      kind="secondary"
                      icon={IconRefresh}
                      onClick={onReloadAction}
                    >
                      重新载入
                    </Button>
                  ) : undefined
                }
              />
              {trialError.fieldErrors.length > 0 && (
                <ul className={styles.findingsList}>
                  {trialError.fieldErrors.map((fe, idx) => (
                    <li key={`${fe.pointer}-${idx}`} className={styles.findingItem}>
                      <span className={styles.findingField}>{fe.pointer}</span>
                      <span className={styles.findingReason}>{fe.reason}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : trialResult ? (
            renderDiffPanel(trialResult)
          ) : (
            <div className={styles.trialEmptyResult}>
              <span>运行后查看预计变更</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
