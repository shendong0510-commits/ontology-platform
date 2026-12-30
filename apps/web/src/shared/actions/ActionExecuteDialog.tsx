// 已发布行动 520px 单窗执行组件：承接纵向业务表单、对象查找、单项预检与差异确认、原子提交及超时查证防重。
import {
  type FormEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useLocation } from 'react-router';
import {
  type ActionApplied,
  type ActionChange,
  type ActionChecks,
  type ActionDescription,
  type ActionInvalid,
  ActionRequestTimeoutError,
  type ActionScalar,
  type ActionValidation,
  type ActionValues,
  type CandidateOriginResolution,
  checkAction,
  fetchCatalogEntriesInBatches,
  isUncertainSubmissionError,
  resolveCandidateOriginType,
  submitAction,
  validateAction,
} from '../api/actionExecution';
import {
  type CatalogDefinition,
  type CatalogRef,
  lookupObjects,
  type ObjectCandidate,
  type ObjectItem,
  type ObjectKey,
  queryObjects,
  type WithheldColumn,
} from '../api/objects';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
  parseProblem,
  type RequestClient,
} from '../api/requests';
import {
  Button,
  Dialog,
  ErrorNotice,
  GSearch,
  Input,
  Select,
  type SelectOption,
  StatusDot,
} from '../ui';
import {
  type ActionCatalogLookup,
  type ActionLaunchContext,
  areExecutionScalarsEqual,
  buildActionCatalogLookup,
  buildCandidateDistinguishers,
  collectCatalogRefsForAction,
  deriveParamDefaultHint,
  deriveSelectedObjectSubLabel,
  EMPTY_ACTION_CATALOG_LOOKUP,
  formatAppliedTimestamp,
  formatCatalogConditionReadable,
  formatExecutionScalar,
  formatLocalNowWithOffset,
  isConfirmationExpired,
  parseCatalogActionConditions,
  parseCatalogActionParameters,
  type ParsedCatalogActionParam,
  type ParsedCatalogCondition,
  parseExecutionScalar,
  resolveActionObjectPrefill,
  resolveCatalogObjectName,
  resolveCatalogPropertyName,
  resolveSubmitMainObjectKey,
  stripObjectTypePrefix,
  toFullCatalogPropertyId,
} from './actionExecutionModel';
import { resolveConditionDisplay } from './conditionPresentation';
import {
  ActionCandidatePicker,
  type CandidateBatchActionState,
  type CandidatePickerFooterMode,
  type CandidatePickPayload,
  type SelectedOriginObject,
} from './ActionCandidatePicker';
import styles from './ActionExecuteDialog.module.css';

export interface AppliedObjectTarget {
  readonly objectType: string;
  readonly key: ObjectKey;
  readonly title: string;
}

export interface ActionExecuteDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly description: ActionDescription | null;
  readonly ontology: string;
  readonly businessTimezone: string | null;
  readonly scopeKey: string;
  readonly requestClient: RequestClient;
  readonly launchContext?: ActionLaunchContext;
  readonly onApplied?: (outcome: ActionApplied) => void;
  readonly onOpenAppliedObject?: (target: AppliedObjectTarget) => void;
}

interface ParamFieldState {
  readonly mode: 'omit' | 'value' | 'null';
  readonly rawText: string;
  readonly objectKey?: ObjectKey;
  readonly objectTitle?: string;
  readonly objectDistinguisher?: string;
  readonly objectProperties?: Readonly<Record<string, ActionScalar>>;
  /** 通过候选列表选定对象时保留的选项键及对应清单，单项预检时原样回传。 */
  readonly candidateOptionKey?: string;
  readonly candidateRelease?: number;
  readonly candidateDataSnapshot?: string;
}

interface PrereqLookupState {
  readonly selectedKey?: ObjectKey;
  readonly selectedTitle?: string;
  readonly selectedDistinguisher?: string;
  readonly queryText: string;
  readonly loading: boolean;
  readonly candidates: readonly ObjectCandidate[];
  readonly searched: boolean;
  readonly error: string | null;
}

interface ParamLookupState {
  readonly pickerOpen: boolean;
  readonly queryText: string;
  readonly loading: boolean;
  readonly candidates: readonly ObjectCandidate[];
  readonly searched: boolean;
  readonly hasMore: boolean;
  readonly error: string | null;
  readonly prereqs: Readonly<Record<string, PrereqLookupState>>;
}

interface SubmissionSession {
  readonly status:
    | 'submitting'
    | 'checking'
    | 'unknown'
    | 'conflict'
    | 'invalid'
    | 'submit_error'
    | 'check_error';
  readonly intentId: string;
  readonly idempotencyKey: string;
  readonly attemptId: string;
  readonly mainObjectKey: ObjectKey;
  readonly message?: string;
  readonly requestId?: string;
  readonly invalidOutcome?: ActionInvalid;
}

interface ValidateErrorState {
  readonly code: string;
  readonly message: string;
  readonly requestId?: string;
}

type DialogPhase = 'form' | 'confirm' | 'applied';

function emptyPrereqState(): PrereqLookupState {
  return {
    queryText: '',
    loading: false,
    candidates: [],
    searched: false,
    error: null,
  };
}

function emptyLookupState(pickerOpen: boolean): ParamLookupState {
  return {
    pickerOpen,
    queryText: '',
    loading: false,
    candidates: [],
    searched: false,
    hasMore: false,
    error: null,
    prereqs: {},
  };
}

function formatAuthorizedObjectDisplay(
  title: string,
  objectTypeApiName: string,
  properties: Readonly<Record<string, ActionScalar>> | undefined,
  lookup: ActionCatalogLookup,
): string {
  const sub = deriveSelectedObjectSubLabel(properties, title, objectTypeApiName, lookup);
  return sub ? `${title} · ${sub}` : title;
}

function formatChangeScalarValue(
  value: ActionScalar | undefined,
  propRef: string,
  objectTypeApiName: string,
  params: readonly ParsedCatalogActionParam[],
  validationObjects: Readonly<Record<string, ObjectItem>> | undefined,
  selectedObjects: ReadonlyMap<
    string,
    {
      readonly key: ObjectKey;
      readonly title: string;
      readonly properties?: Readonly<Record<string, ActionScalar>>;
    }
  >,
  lookup: ActionCatalogLookup,
  businessTimezone: string | null,
): string {
  if (value === undefined || value === null) {
    return '—';
  }

  const fullPropId = toFullCatalogPropertyId(propRef, objectTypeApiName);
  const matchedParam = params.find(
    (p) =>
      p.property &&
      toFullCatalogPropertyId(p.property, objectTypeApiName) === fullPropId,
  );

  // 若该属性由对象参数写入外键，优先展示授权对象标题及已提供的业务区分属性而非原始技术键
  if (matchedParam?.objectType) {
    const valObj = validationObjects?.[matchedParam.apiName];
    if (valObj && String(valObj.key) === String(value) && valObj.title) {
      return formatAuthorizedObjectDisplay(
        valObj.title,
        matchedParam.objectType,
        valObj.properties,
        lookup,
      );
    }
    const localObj = selectedObjects.get(matchedParam.apiName);
    if (localObj && String(localObj.key) === String(value) && localObj.title) {
      return formatAuthorizedObjectDisplay(
        localObj.title,
        matchedParam.objectType,
        localObj.properties,
        lookup,
      );
    }
  }

  if (matchedParam?.oneOf && typeof value === 'string') {
    const opt = matchedParam.oneOf.find((o) => o.value === value);
    if (opt?.label) {
      return opt.label;
    }
  }

  const baseType = matchedParam?.baseType ?? lookup.propertyBaseTypes.get(fullPropId);
  if (baseType === 'timestamp' && typeof value === 'string') {
    return formatAppliedTimestamp(value, businessTimezone);
  }

  const text = formatExecutionScalar(value);
  if (text === '—') {
    return text;
  }
  return matchedParam?.unit ? `${text} ${matchedParam.unit}` : text;
}

function resolveChangeDisplayTitle(
  change: ActionChange,
  lookup: ActionCatalogLookup,
  validationObjects: Readonly<Record<string, ObjectItem>> | undefined,
  launchContext: ActionLaunchContext | undefined,
): string {
  const objDef = lookup.objectTypes.get(change.objectType);
  const displayProp = objDef?.displayProperty?.trim();
  if (displayProp) {
    const fullDisplay = toFullCatalogPropertyId(displayProp, change.objectType);
    const bareDisplay = stripObjectTypePrefix(displayProp, change.objectType);
    const fromSet =
      fullDisplay in change.set
        ? change.set[fullDisplay]
        : bareDisplay in change.set
          ? change.set[bareDisplay]
          : undefined;
    if (typeof fromSet === 'string' && fromSet.trim()) {
      return fromSet.trim();
    }
    if (typeof fromSet === 'number') {
      return String(fromSet);
    }
  }

  if (!change.created && validationObjects) {
    for (const item of Object.values(validationObjects)) {
      if (
        item.objectType === change.objectType &&
        String(item.key) === String(change.key) &&
        item.title
      ) {
        return item.title;
      }
    }
  }

  if (
    !change.created &&
    launchContext &&
    launchContext.objectTypeApiName === change.objectType &&
    String(launchContext.objectKey) === String(change.key) &&
    launchContext.objectTitle
  ) {
    return launchContext.objectTitle;
  }

  return '';
}

function buildWithheldLabelText(
  withheld: readonly WithheldColumn[],
  lookup: ActionCatalogLookup,
): string {
  if (withheld.length === 0) {
    return '';
  }
  const names = withheld.map((w) =>
    resolveCatalogPropertyName(lookup, w.objectType, w.property),
  );
  return Array.from(new Set(names)).join('、');
}

function buildActionReceiptPath(operationId: string, currentSearch: string): string {
  const next = new URLSearchParams();
  const current = new URLSearchParams(currentSearch);
  const domain = current.get('domain');
  if (domain) {
    next.set('domain', domain);
  }
  next.set('operation', operationId);
  return `/action-logs?${next.toString()}`;
}

/** 渲染已发布行动的 520px 单窗执行面板：录入参数 -> 单项预检与差异确认 -> 提交与超时查证 -> 生效结果。 */
export function ActionExecuteDialog({
  open,
  onOpenChange,
  description,
  ontology,
  businessTimezone,
  scopeKey,
  requestClient,
  launchContext,
  onApplied,
  onOpenAppliedObject,
}: ActionExecuteDialogProps): ReactElement | null {
  const location = useLocation();
  const definition = description?.definition ?? null;

  const params = useMemo<ParsedCatalogActionParam[]>(
    () => (definition ? parseCatalogActionParameters(definition) : []),
    [definition],
  );
  const conditions = useMemo<ParsedCatalogCondition[]>(
    () => (definition ? parseCatalogActionConditions(definition) : []),
    [definition],
  );
  const prefill = useMemo(
    () => resolveActionObjectPrefill(params, launchContext),
    [params, launchContext],
  );
  const candidateParam = useMemo(
    () => params.find((p) => p.hasCandidates && p.objectType) ?? null,
    [params],
  );

  const actionId = definition?.id ?? '';
  const launchKeySig = launchContext
    ? `${launchContext.objectTypeApiName}:${String(launchContext.objectKey)}`
    : '';
  const sessionSig = open && definition ? `${scopeKey}|${actionId}|${launchKeySig}` : '';

  const [catalogLookup, setCatalogLookup] = useState<ActionCatalogLookup>(
    EMPTY_ACTION_CATALOG_LOOKUP,
  );
  const [originResolution, setOriginResolution] = useState<CandidateOriginResolution>({
    status: 'none',
  });
  const [originLoading, setOriginLoading] = useState(false);
  const [originResolveTick, setOriginResolveTick] = useState(0);
  const [commonParamsVersion, setCommonParamsVersion] = useState(0);
  const [rememberedOrigins, setRememberedOrigins] = useState<
    Record<string, SelectedOriginObject | null>
  >({});
  const [candidateBatchState, setCandidateBatchState] = useState<{
    readonly mode: CandidatePickerFooterMode;
    readonly selectedCount: number;
    readonly loading: boolean;
    readonly ready: boolean;
  }>({ mode: 'select', selectedCount: 0, loading: false, ready: false });
  const candidateBatchRunRef = useRef<(() => Promise<void>) | null>(null);
  const [phase, setPhase] = useState<DialogPhase>('form');
  const [paramFields, setParamFields] = useState<Record<string, ParamFieldState>>({});
  const [lookupStates, setLookupStates] = useState<Record<string, ParamLookupState>>({});
  const [disambigAssigned, setDisambigAssigned] = useState(false);
  const [useLatestSnapshot, setUseLatestSnapshot] = useState(false);
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});

  const [validating, setValidating] = useState(false);
  const [validation, setValidation] = useState<ActionValidation | null>(null);
  const [sentParamKeys, setSentParamKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [validateError, setValidateError] = useState<ValidateErrorState | null>(null);
  const [submission, setSubmission] = useState<SubmissionSession | null>(null);
  const [appliedOutcome, setAppliedOutcome] = useState<ActionApplied | null>(null);

  const catalogAbortRef = useRef<AbortController | null>(null);
  const catalogSeqRef = useRef(0);
  const validateAbortRef = useRef<AbortController | null>(null);
  const validateSeqRef = useRef(0);
  const submitAbortRef = useRef<AbortController | null>(null);
  const submitSeqRef = useRef(0);
  const checkAbortRef = useRef<AbortController | null>(null);
  const checkSeqRef = useRef(0);
  const lookupAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const lookupSeqsRef = useRef<Map<string, number>>(new Map());
  const hydrateAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const appliedNotifiedRef = useRef(false);
  const feedbackAnchorRef = useRef<HTMLDivElement | null>(null);
  const onAppliedRef = useRef(onApplied);
  onAppliedRef.current = onApplied;

  const abortAllRequests = useCallback(() => {
    catalogSeqRef.current += 1;
    catalogAbortRef.current?.abort();
    catalogAbortRef.current = null;

    validateSeqRef.current += 1;
    validateAbortRef.current?.abort();
    validateAbortRef.current = null;

    submitSeqRef.current += 1;
    submitAbortRef.current?.abort();
    submitAbortRef.current = null;

    checkSeqRef.current += 1;
    checkAbortRef.current?.abort();
    checkAbortRef.current = null;

    for (const [k, ctrl] of lookupAbortsRef.current.entries()) {
      lookupSeqsRef.current.set(k, (lookupSeqsRef.current.get(k) ?? 0) + 1);
      ctrl.abort();
    }
    lookupAbortsRef.current.clear();

    for (const ctrl of hydrateAbortsRef.current.values()) {
      ctrl.abort();
    }
    hydrateAbortsRef.current.clear();
  }, []);

  useEffect(() => abortAllRequests, [abortAllRequests]);

  // 每次打开弹窗、切换行动或作用域变化时彻底重置状态并中止旧请求，防止跨用户/跨对象污染
  useEffect(() => {
    abortAllRequests();
    appliedNotifiedRef.current = false;

    if (!sessionSig || !definition) {
      setPhase('form');
      setParamFields({});
      setLookupStates({});
      setOriginResolution({ status: 'none' });
      setOriginLoading(false);
      setCommonParamsVersion(0);
      setRememberedOrigins({});
      setCandidateBatchState({ mode: 'select', selectedCount: 0, loading: false, ready: false });
      candidateBatchRunRef.current = null;
      setDisambigAssigned(false);
      setUseLatestSnapshot(false);
      setLocalErrors({});
      setValidating(false);
      setValidation(null);
      setSentParamKeys(new Set());
      setValidateError(null);
      setSubmission(null);
      setAppliedOutcome(null);
      return;
    }

    const initialFields: Record<string, ParamFieldState> = {};
    const initialLookups: Record<string, ParamLookupState> = {};

    for (const p of params) {
      if (p.objectType) {
        if (prefill.autoBindParamApiName === p.apiName && launchContext) {
          initialFields[p.apiName] = {
            mode: 'value',
            rawText: String(launchContext.objectKey),
            objectKey: launchContext.objectKey,
            objectTitle: launchContext.objectTitle,
            objectProperties: launchContext.objectProperties,
          };
          initialLookups[p.apiName] = emptyLookupState(false);
        } else {
          initialLookups[p.apiName] = emptyLookupState(true);
        }
      }
    }

    setPhase('form');
    setParamFields(initialFields);
    setLookupStates(initialLookups);
    setOriginResolution({ status: 'none' });
    setOriginLoading(Boolean(candidateParam?.candidateFromLink));
    setCommonParamsVersion(0);
    setRememberedOrigins({});
    setCandidateBatchState({ mode: 'select', selectedCount: 0, loading: false, ready: false });
    candidateBatchRunRef.current = null;
    setDisambigAssigned(false);
    setUseLatestSnapshot(false);
    setLocalErrors({});
    setValidating(false);
    setValidation(null);
    setSentParamKeys(new Set());
    setValidateError(null);
    setSubmission(null);
    setAppliedOutcome(null);
  }, [
    sessionSig,
    abortAllRequests,
    definition,
    params,
    prefill.autoBindParamApiName,
    launchContext,
    candidateParam?.candidateFromLink,
  ]);

  // 弹窗打开时按当前目录补取目标类型、引用对象类型、候选起点类型及其全部属性名称与查找前提，确保界面仅呈现中文业务名
  useEffect(() => {
    if (!sessionSig || !definition || !ontology) {
      setCatalogLookup(EMPTY_ACTION_CATALOG_LOOKUP);
      setOriginResolution({ status: 'none' });
      setOriginLoading(false);
      return;
    }

    catalogAbortRef.current?.abort();
    const ctrl = new AbortController();
    catalogAbortRef.current = ctrl;
    const seq = ++catalogSeqRef.current;

    const needsOriginLink = Boolean(candidateParam?.candidateFromLink);
    setOriginLoading(needsOriginLink);
    if (!needsOriginLink) {
      setOriginResolution({ status: 'none' });
    }

    const loadCatalog = async (): Promise<void> => {
      try {
        const wave1Refs = collectCatalogRefsForAction(definition, params, conditions);
        const [wave1, resolvedOrigin] = await Promise.all([
          fetchCatalogEntriesInBatches(
            requestClient,
            ontology,
            wave1Refs,
            description?.release,
            ctrl.signal,
          ),
          needsOriginLink
            ? resolveCandidateOriginType(
                requestClient,
                {
                  ontology,
                  actionDefinition: definition,
                  release: description?.release,
                },
                ctrl.signal,
              ).catch((err): CandidateOriginResolution => {
                if (ctrl.signal.aborted || isAbortOrStaleError(err)) {
                  throw err;
                }
                const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
                return {
                  status: 'unavailable',
                  reason:
                    problem.detail ||
                    problem.title ||
                    '无法从当前授权目录确定候选起点类型，请重试。',
                };
              })
            : Promise.resolve<CandidateOriginResolution>({ status: 'none' }),
        ]);
        if (ctrl.signal.aborted || seq !== catalogSeqRef.current) {
          return;
        }

        const allDefs = new Map<string, CatalogDefinition>();
        const wave2Refs: CatalogRef[] = [];
        const seenWave2 = new Set<string>(wave1Refs.map((r) => `${r.kind}:${r.id}`));

        const enqueueWave2 = (kind: CatalogRef['kind'], id: string): void => {
          const key = `${kind}:${id}`;
          if (id.trim() && !seenWave2.has(key)) {
            seenWave2.add(key);
            wave2Refs.push({ kind, id: id.trim() });
          }
        };

        if (resolvedOrigin.status === 'resolved') {
          enqueueWave2('objectType', resolvedOrigin.originObjectType);
        }

        for (const entry of wave1) {
          allDefs.set(`${entry.definition.kind}:${entry.definition.id}`, entry.definition);
          if (entry.definition.kind === 'objectType') {
            for (const rel of entry.related) {
              if (rel.kind === 'property') {
                enqueueWave2('property', rel.id);
              }
            }
            for (const req of entry.definition.lookupRequires ?? []) {
              if (req.objectType) {
                enqueueWave2('objectType', req.objectType);
              }
            }
          }
        }

        if (wave2Refs.length > 0) {
          const wave2 = await fetchCatalogEntriesInBatches(
            requestClient,
            ontology,
            wave2Refs,
            description?.release,
            ctrl.signal,
          );
          if (ctrl.signal.aborted || seq !== catalogSeqRef.current) {
            return;
          }
          const wave3Refs: CatalogRef[] = [];
          for (const entry of wave2) {
            allDefs.set(`${entry.definition.kind}:${entry.definition.id}`, entry.definition);
            if (entry.definition.kind === 'objectType') {
              for (const rel of entry.related) {
                if (rel.kind === 'property') {
                  const key = `property:${rel.id}`;
                  if (!seenWave2.has(key)) {
                    seenWave2.add(key);
                    wave3Refs.push({ kind: 'property', id: rel.id });
                  }
                }
              }
              for (const req of entry.definition.lookupRequires ?? []) {
                if (req.objectType) {
                  const key = `objectType:${req.objectType}`;
                  if (!seenWave2.has(key)) {
                    seenWave2.add(key);
                    wave3Refs.push({ kind: 'objectType', id: req.objectType });
                  }
                }
              }
            }
          }
          if (wave3Refs.length > 0) {
            const wave3 = await fetchCatalogEntriesInBatches(
              requestClient,
              ontology,
              wave3Refs,
              description?.release,
              ctrl.signal,
            );
            if (ctrl.signal.aborted || seq !== catalogSeqRef.current) {
              return;
            }
            for (const entry of wave3) {
              allDefs.set(`${entry.definition.kind}:${entry.definition.id}`, entry.definition);
            }
          }
        }

        setCatalogLookup(buildActionCatalogLookup(Array.from(allDefs.values())));
        setOriginResolution(resolvedOrigin);
      } catch (err) {
        if (ctrl.signal.aborted || seq !== catalogSeqRef.current || isAbortOrStaleError(err)) {
          return;
        }
        if (needsOriginLink) {
          const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
          setOriginResolution({
            status: 'unavailable',
            reason:
              problem.detail ||
              problem.title ||
              '无法从当前授权目录确定候选起点类型，请重试。',
          });
        }
        // 目录补取失败不阻断普通执行，降级使用行动定义自带名称
      } finally {
        if (seq === catalogSeqRef.current) {
          setOriginLoading(false);
        }
      }
    };

    void loadCatalog();
  }, [
    sessionSig,
    definition,
    description?.release,
    ontology,
    params,
    conditions,
    requestClient,
    candidateParam?.candidateFromLink,
    originResolveTick,
  ]);

  // 实时构建已选对象表，供 default.fromObject 推导与 modifyObject 当前值展示使用
  const selectedObjectsMap = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly key: ObjectKey;
        readonly title: string;
        readonly properties?: Readonly<Record<string, ActionScalar>>;
      }
    >();
    for (const p of params) {
      if (!p.objectType) {
        continue;
      }
      const field = paramFields[p.apiName];
      if (field?.mode === 'value' && field.objectKey !== undefined) {
        map.set(p.apiName, {
          key: field.objectKey,
          title: field.objectTitle || String(field.objectKey),
          properties: field.objectProperties,
        });
      }
    }
    return map;
  }, [params, paramFields]);

  const condById = useMemo(() => {
    const map = new Map<string, ParsedCatalogCondition>();
    for (const cond of conditions) {
      map.set(cond.id, cond);
    }
    return map;
  }, [conditions]);

  const targetParam = useMemo(() => params.find((p) => p.target) ?? null, [params]);

  /** 任何输入变化后立即清除旧预检与确认凭据，并中止在途预检请求，防止旧响应覆盖新输入。 */
  const invalidateCurrentValidation = useCallback(() => {
    validateSeqRef.current += 1;
    validateAbortRef.current?.abort();
    validateAbortRef.current = null;
    setValidating(false);
    setValidation(null);
    setValidateError(null);
    setSubmission(null);
  }, []);

  const cancelLookupByKey = useCallback((lookupKey: string) => {
    lookupSeqsRef.current.set(lookupKey, (lookupSeqsRef.current.get(lookupKey) ?? 0) + 1);
    const ctrl = lookupAbortsRef.current.get(lookupKey);
    if (ctrl) {
      ctrl.abort();
      lookupAbortsRef.current.delete(lookupKey);
    }
  }, []);

  const notifyAppliedOnce = useCallback((outcome: ActionApplied) => {
    if (appliedNotifiedRef.current) {
      return;
    }
    appliedNotifiedRef.current = true;
    onAppliedRef.current?.(outcome);
  }, []);

  /** 当用户经查找选中某个对象时，若有其他参数依赖其属性作默认值或为修改目标，静默按主键补读完整属性以实时展示推导值。 */
  const hydrateObjectPropertiesIfNeeded = useCallback(
    (
      paramApiName: string,
      objectTypeApiName: string,
      objectKey: ObjectKey,
      existingProps: Readonly<Record<string, ActionScalar>> | undefined,
    ) => {
      const neededProps: string[] = [];
      for (const other of params) {
        if (other.defaultFromObject?.parameter === paramApiName) {
          const bare = stripObjectTypePrefix(other.defaultFromObject.property, objectTypeApiName);
          if (!existingProps || !(bare in existingProps)) {
            neededProps.push(bare);
          }
        }
      }
      const isModifyTarget =
        definition?.template === 'modifyObject' && targetParam?.apiName === paramApiName;
      if (neededProps.length === 0 && !isModifyTarget) {
        return;
      }

      hydrateAbortsRef.current.get(paramApiName)?.abort();
      const ctrl = new AbortController();
      hydrateAbortsRef.current.set(paramApiName, ctrl);

      void (async () => {
        try {
          const res = await queryObjects(
            requestClient,
            {
              ontology,
              objectSet: {
                objectType: objectTypeApiName,
                keys: [objectKey],
              },
              pageSize: 1,
            },
            ctrl.signal,
          );
          if (ctrl.signal.aborted) {
            return;
          }
          const item = res.items[0];
          if (!item) {
            return;
          }
          setParamFields((prev) => {
            const current = prev[paramApiName];
            if (
              !current ||
              current.mode !== 'value' ||
              String(current.objectKey) !== String(objectKey)
            ) {
              return prev;
            }
            return {
              ...prev,
              [paramApiName]: {
                ...current,
                objectTitle: item.title || current.objectTitle,
                objectProperties: {
                  ...(current.objectProperties ?? {}),
                  ...item.properties,
                },
              },
            };
          });
        } catch {
          // 补读失败或被扣下时不阻断，表单仍由服务端预检权威补齐默认值
        } finally {
          if (hydrateAbortsRef.current.get(paramApiName) === ctrl) {
            hydrateAbortsRef.current.delete(paramApiName);
          }
        }
      })();
    },
    [definition?.template, ontology, params, requestClient, targetParam?.apiName],
  );

  function getFieldState(apiName: string): ParamFieldState {
    return paramFields[apiName] ?? { mode: 'omit', rawText: '' };
  }

  function updateFieldState(apiName: string, next: ParamFieldState): void {
    invalidateCurrentValidation();
    if (apiName !== candidateParam?.apiName) {
      setCommonParamsVersion((v) => v + 1);
    }
    setParamFields((prev) => ({ ...prev, [apiName]: next }));
    setLocalErrors((prev) => {
      if (!(apiName in prev)) {
        return prev;
      }
      const copy = { ...prev };
      delete copy[apiName];
      return copy;
    });
  }

  function getLookupState(apiName: string): ParamLookupState {
    return lookupStates[apiName] ?? emptyLookupState(true);
  }

  function updateLookupState(
    apiName: string,
    updater: (prev: ParamLookupState) => ParamLookupState,
  ): void {
    setLookupStates((prev) => ({
      ...prev,
      [apiName]: updater(prev[apiName] ?? emptyLookupState(true)),
    }));
  }

  function handleAssignDisambiguatedParam(paramApiName: string): void {
    if (!launchContext) {
      return;
    }
    cancelLookupByKey(paramApiName);
    updateFieldState(paramApiName, {
      mode: 'value',
      rawText: String(launchContext.objectKey),
      objectKey: launchContext.objectKey,
      objectTitle: launchContext.objectTitle,
      objectProperties: launchContext.objectProperties,
    });
    updateLookupState(paramApiName, (prev) => ({
      ...prev,
      pickerOpen: false,
      error: null,
    }));
    setDisambigAssigned(true);
  }

  async function handleSearchPrereq(
    paramApiName: string,
    role: string,
    prereqObjectType: string,
  ): Promise<void> {
    const widget = getLookupState(paramApiName);
    const prereq = widget.prereqs[role] ?? emptyPrereqState();
    const queryText = prereq.queryText.trim();
    if (!queryText) {
      updateLookupState(paramApiName, (prev) => ({
        ...prev,
        prereqs: {
          ...prev.prereqs,
          [role]: { ...(prev.prereqs[role] ?? emptyPrereqState()), error: '请输入名称或编码再查找。' },
        },
      }));
      return;
    }

    const lookupKey = `${paramApiName}::prereq::${role}`;
    cancelLookupByKey(lookupKey);
    const ctrl = new AbortController();
    lookupAbortsRef.current.set(lookupKey, ctrl);
    const nextSeq = (lookupSeqsRef.current.get(lookupKey) ?? 0) + 1;
    lookupSeqsRef.current.set(lookupKey, nextSeq);

    updateLookupState(paramApiName, (prev) => ({
      ...prev,
      prereqs: {
        ...prev.prereqs,
        [role]: {
          ...(prev.prereqs[role] ?? emptyPrereqState()),
          loading: true,
          error: null,
        },
      },
    }));

    try {
      const res = await lookupObjects(
        requestClient,
        {
          ontology,
          objectType: prereqObjectType,
          text: queryText,
          constraints: {},
          pageSize: 8,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted || lookupSeqsRef.current.get(lookupKey) !== nextSeq) {
        return;
      }
      updateLookupState(paramApiName, (prev) => ({
        ...prev,
        prereqs: {
          ...prev.prereqs,
          [role]: {
            ...(prev.prereqs[role] ?? emptyPrereqState()),
            loading: false,
            candidates: res.items,
            searched: true,
            error: null,
          },
        },
      }));
    } catch (err) {
      if (isAbortOrStaleError(err) || lookupSeqsRef.current.get(lookupKey) !== nextSeq) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      updateLookupState(paramApiName, (prev) => ({
        ...prev,
        prereqs: {
          ...prev.prereqs,
          [role]: {
            ...(prev.prereqs[role] ?? emptyPrereqState()),
            loading: false,
            candidates: [],
            searched: true,
            error: problem.detail || problem.title,
          },
        },
      }));
    } finally {
      if (lookupAbortsRef.current.get(lookupKey) === ctrl) {
        lookupAbortsRef.current.delete(lookupKey);
      }
    }
  }

  async function handleSearchObjectParam(
    param: ParsedCatalogActionParam,
  ): Promise<void> {
    if (!param.objectType) {
      return;
    }
    const widget = getLookupState(param.apiName);
    const queryText = widget.queryText.trim();
    if (!queryText) {
      updateLookupState(param.apiName, (prev) => ({
        ...prev,
        error: '请输入名称或编码再查找。',
      }));
      return;
    }

    const objDef = catalogLookup.objectTypes.get(param.objectType);
    const requires = objDef?.lookupRequires ?? [];
    const constraints: Record<string, ObjectKey> = {};
    const missingNames: string[] = [];

    for (const req of requires) {
      const selected = widget.prereqs[req.role]?.selectedKey;
      if (selected === undefined) {
        missingNames.push(resolveCatalogObjectName(catalogLookup, req.objectType));
      } else {
        constraints[req.role] = selected;
      }
    }
    if (missingNames.length > 0) {
      updateLookupState(param.apiName, (prev) => ({
        ...prev,
        error: `请先选择${missingNames.join('、')}。`,
      }));
      return;
    }

    cancelLookupByKey(param.apiName);
    const ctrl = new AbortController();
    lookupAbortsRef.current.set(param.apiName, ctrl);
    const nextSeq = (lookupSeqsRef.current.get(param.apiName) ?? 0) + 1;
    lookupSeqsRef.current.set(param.apiName, nextSeq);

    updateLookupState(param.apiName, (prev) => ({
      ...prev,
      loading: true,
      error: null,
    }));

    try {
      const res = await lookupObjects(
        requestClient,
        {
          ontology,
          objectType: param.objectType,
          text: queryText,
          constraints,
          pageSize: 10,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted || lookupSeqsRef.current.get(param.apiName) !== nextSeq) {
        return;
      }
      updateLookupState(param.apiName, (prev) => ({
        ...prev,
        loading: false,
        candidates: res.items,
        searched: true,
        hasMore: Boolean(res.next),
        error: null,
      }));
    } catch (err) {
      if (isAbortOrStaleError(err) || lookupSeqsRef.current.get(param.apiName) !== nextSeq) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      updateLookupState(param.apiName, (prev) => ({
        ...prev,
        loading: false,
        candidates: [],
        searched: true,
        hasMore: false,
        error: problem.detail || problem.title,
      }));
    } finally {
      if (lookupAbortsRef.current.get(param.apiName) === ctrl) {
        lookupAbortsRef.current.delete(param.apiName);
      }
    }
  }

  function handleSelectObjectCandidate(
    param: ParsedCatalogActionParam,
    candidate: ObjectCandidate,
    distinguisher: string,
  ): void {
    if (!param.objectType) {
      return;
    }
    cancelLookupByKey(param.apiName);
    const title = candidate.title || String(candidate.key);
    const candidateProps: Readonly<Record<string, ActionScalar>> = candidate.properties;

    // 若从启动对象改选为其他对象，后续预检不再沿用原对象的旧数据快照
    if (
      launchContext &&
      param.objectType === launchContext.objectTypeApiName &&
      String(candidate.key) !== String(launchContext.objectKey)
    ) {
      setUseLatestSnapshot(true);
    }

    updateFieldState(param.apiName, {
      mode: 'value',
      rawText: String(candidate.key),
      objectKey: candidate.key,
      objectTitle: title,
      objectDistinguisher: distinguisher || undefined,
      objectProperties: candidateProps,
    });
    updateLookupState(param.apiName, (prev) => ({
      ...prev,
      pickerOpen: false,
      error: null,
    }));
    hydrateObjectPropertiesIfNeeded(param.apiName, param.objectType, candidate.key, candidateProps);
  }

  /** 从候选列表单选或自批量预检结果“选用并预检”切回单项预检，携带原 optionKey 与同一清单。 */
  function handleSelectFromCandidatePicker(
    param: ParsedCatalogActionParam,
    payload: CandidatePickPayload,
  ): void {
    if (!param.objectType) {
      return;
    }
    cancelLookupByKey(param.apiName);
    const title = payload.item.title || String(payload.item.key);
    const candidateProps: Readonly<Record<string, ActionScalar>> = payload.item.properties;

    if (
      launchContext &&
      param.objectType === launchContext.objectTypeApiName &&
      String(payload.item.key) !== String(launchContext.objectKey)
    ) {
      setUseLatestSnapshot(true);
    }

    const nextField: ParamFieldState = {
      mode: 'value',
      rawText: String(payload.item.key),
      objectKey: payload.item.key,
      objectTitle: title,
      objectDistinguisher: payload.distinguisher || undefined,
      objectProperties: candidateProps,
      candidateOptionKey: payload.item.optionKey,
      candidateRelease: payload.release,
      candidateDataSnapshot: payload.dataSnapshot,
    };

    updateFieldState(param.apiName, nextField);
    updateLookupState(param.apiName, (prev) => ({
      ...prev,
      pickerOpen: false,
      error: null,
    }));
    hydrateObjectPropertiesIfNeeded(param.apiName, param.objectType, payload.item.key, candidateProps);

    if (payload.validateImmediately) {
      void runValidate(false, { [param.apiName]: nextField });
    }
  }

  /** 为 POST /api/v1/actions/validate-batch 构造共用参数：省略候选参数、未改默认值与未填项，仅保留用户明确覆盖项。 */
  function buildBatchCommonParameters(
    candidateParamApiName: string,
  ):
    | {
        readonly ok: true;
        readonly parameters: ActionValues;
        readonly explicitKeys: ReadonlySet<string>;
      }
    | { readonly ok: false; readonly errors: Record<string, string> } {
    const parameters: ActionValues = {};
    const explicitKeys = new Set<string>();
    const errors: Record<string, string> = {};

    for (const p of params) {
      if (p.apiName === candidateParamApiName) {
        continue;
      }
      const state = getFieldState(p.apiName);
      const hasDefault = p.hasDefaultValue || Boolean(p.defaultFromObject);

      if (state.mode === 'omit') {
        continue;
      }
      if (state.mode === 'null') {
        if (p.required || p.target) {
          errors[p.apiName] = '该项为必填项，不能清空。';
          continue;
        }
        parameters[p.apiName] = null;
        explicitKeys.add(p.apiName);
        continue;
      }

      if (p.objectType) {
        if (state.objectKey !== undefined) {
          parameters[p.apiName] = state.objectKey;
          explicitKeys.add(p.apiName);
        }
        continue;
      }

      const baseType = p.baseType ?? 'string';
      const raw = state.rawText;
      const isEffectivelyEmpty = baseType === 'string' ? raw.length === 0 : raw.trim().length === 0;
      if (isEffectivelyEmpty) {
        if (hasDefault) {
          errors[p.apiName] = `请填写${p.name}，或点击“恢复默认”。`;
        }
        continue;
      }

      const parsed = parseExecutionScalar(baseType, raw);
      if (!parsed.ok) {
        errors[p.apiName] = parsed.error;
        continue;
      }
      parameters[p.apiName] = parsed.value;
      explicitKeys.add(p.apiName);
    }

    if (Object.keys(errors).length > 0) {
      return { ok: false, errors };
    }
    return { ok: true, parameters, explicitKeys };
  }

  /** 将当前表单状态按契约序列化为 /actions/validate 的 parameters（严格区分省略默认值、显式清空、候选 optionKey 与覆盖值）。 */
  function buildValidateParameters(
    fieldOverrides?: Readonly<Record<string, ParamFieldState>>,
  ):
    | {
        readonly ok: true;
        readonly parameters: ActionValues;
        readonly sentKeys: Set<string>;
        readonly optionKey?: string;
        readonly candidateRelease?: number;
        readonly candidateDataSnapshot?: string;
      }
    | { readonly ok: false; readonly errors: Record<string, string> } {
    const parameters: ActionValues = {};
    const sentKeys = new Set<string>();
    const errors: Record<string, string> = {};
    let optionKey: string | undefined;
    let candidateRelease: number | undefined;
    let candidateDataSnapshot: string | undefined;

    for (const p of params) {
      const state = fieldOverrides?.[p.apiName] ?? getFieldState(p.apiName);
      const hasDefault = p.hasDefaultValue || Boolean(p.defaultFromObject);

      if (state.mode === 'null') {
        if (p.required || p.target) {
          errors[p.apiName] = '该项为必填项，不能清空。';
          continue;
        }
        parameters[p.apiName] = null;
        sentKeys.add(p.apiName);
        continue;
      }

      if (p.objectType) {
        if (state.mode === 'value' && state.objectKey !== undefined) {
          if (state.candidateOptionKey) {
            optionKey = state.candidateOptionKey;
            candidateRelease = state.candidateRelease;
            candidateDataSnapshot = state.candidateDataSnapshot;
          } else {
            parameters[p.apiName] = state.objectKey;
          }
          sentKeys.add(p.apiName);
        } else if (p.required && !hasDefault) {
          errors[p.apiName] = `请选择${p.name}。`;
        }
        continue;
      }

      const baseType = p.baseType ?? 'string';
      if (state.mode === 'omit') {
        if (p.required && !hasDefault) {
          errors[p.apiName] = `请填写${p.name}。`;
        }
        continue;
      }

      // mode === 'value'
      const raw = state.rawText;
      const isEffectivelyEmpty = baseType === 'string' ? raw.length === 0 : raw.trim().length === 0;
      if (isEffectivelyEmpty) {
        // 用户主动清空有默认值的输入框时，不静默发空串覆写默认，就地提示补填或恢复默认
        if (hasDefault) {
          errors[p.apiName] = `请填写${p.name}，或点击“恢复默认”。`;
        } else if (p.required) {
          errors[p.apiName] = `请填写${p.name}。`;
        }
        continue;
      }

      const parsed = parseExecutionScalar(baseType, raw);
      if (!parsed.ok) {
        errors[p.apiName] = parsed.error;
        continue;
      }
      parameters[p.apiName] = parsed.value;
      sentKeys.add(p.apiName);
    }

    if (Object.keys(errors).length > 0) {
      return { ok: false, errors };
    }
    return {
      ok: true,
      parameters,
      sentKeys,
      optionKey,
      candidateRelease,
      candidateDataSnapshot,
    };
  }

  /** 执行正式单项预检 POST /api/v1/actions/validate。 */
  async function runValidate(
    forceLatestSnapshot = false,
    fieldOverrides?: Readonly<Record<string, ParamFieldState>>,
  ): Promise<void> {
    if (!definition || !ontology || (validating && !fieldOverrides)) {
      return;
    }

    const built = buildValidateParameters(fieldOverrides);
    if (!built.ok) {
      setLocalErrors(built.errors);
      setPhase('form');
      return;
    }

    setLocalErrors({});
    setValidateError(null);
    setSubmission(null);
    if (forceLatestSnapshot) {
      setUseLatestSnapshot(true);
    }

    validateAbortRef.current?.abort();
    const ctrl = new AbortController();
    validateAbortRef.current = ctrl;
    const seq = ++validateSeqRef.current;

    const shouldAttachLaunchSnapshot =
      !built.optionKey &&
      Boolean(launchContext?.dataSnapshot) &&
      !useLatestSnapshot &&
      !forceLatestSnapshot;

    const validateBody = built.optionKey
      ? {
          ontology,
          action: definition.id,
          parameters: built.parameters,
          optionKey: built.optionKey,
          ...(!forceLatestSnapshot && built.candidateRelease !== undefined
            ? { release: built.candidateRelease }
            : {}),
          ...(!forceLatestSnapshot && built.candidateDataSnapshot
            ? { dataSnapshot: built.candidateDataSnapshot }
            : {}),
        }
      : {
          ontology,
          action: definition.id,
          parameters: built.parameters,
          ...(shouldAttachLaunchSnapshot && launchContext?.release !== undefined
            ? { release: launchContext.release }
            : {}),
          ...(shouldAttachLaunchSnapshot && launchContext?.dataSnapshot
            ? { dataSnapshot: launchContext.dataSnapshot }
            : {}),
        };

    setValidating(true);

    try {
      const res = await validateAction(requestClient, validateBody, ctrl.signal);

      if (ctrl.signal.aborted || seq !== validateSeqRef.current) {
        return;
      }

      setValidation(res);
      setSentParamKeys(built.sentKeys);

      if (res.parameterErrors.length > 0) {
        const nextFieldErrors: Record<string, string> = {};
        for (const pe of res.parameterErrors) {
          if (!nextFieldErrors[pe.parameter]) {
            nextFieldErrors[pe.parameter] = pe.message;
          }
        }
        setLocalErrors(nextFieldErrors);
      }

      const readyToConfirm =
        res.status === 'met' &&
        res.submittable &&
        Boolean(res.confirmation) &&
        res.parameterErrors.length === 0;

      setPhase(readyToConfirm ? 'confirm' : 'form');

      if (!readyToConfirm) {
        window.requestAnimationFrame(() => {
          feedbackAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        });
      }
    } catch (err) {
      if (ctrl.signal.aborted || seq !== validateSeqRef.current || isAbortOrStaleError(err)) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setValidateError({
        code: problem.code,
        message: problem.detail || problem.title,
        requestId: problem.requestId ?? undefined,
      });
      setPhase('form');
    } finally {
      if (seq === validateSeqRef.current) {
        setValidating(false);
      }
    }
  }

  /** 按同一意图查证行动提交状态 POST /api/v1/actions/check（先查证、不盲目重试）。 */
  async function runCheckIntent(sessionToCheck: SubmissionSession): Promise<void> {
    if (!ontology) {
      return;
    }

    checkAbortRef.current?.abort();
    const ctrl = new AbortController();
    checkAbortRef.current = ctrl;
    const seq = ++checkSeqRef.current;

    setSubmission({
      ...sessionToCheck,
      status: 'checking',
      message: undefined,
      requestId: undefined,
    });

    try {
      const checked = await checkAction(
        requestClient,
        {
          ontology,
          intentId: sessionToCheck.intentId,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted || seq !== checkSeqRef.current) {
        return;
      }

      if (checked.status === 'applied') {
        setAppliedOutcome(checked);
        setSubmission(null);
        setPhase('applied');
        notifyAppliedOnce(checked);
        return;
      }

      if (checked.status === 'invalid') {
        setSubmission({
          ...sessionToCheck,
          status: 'invalid',
          invalidOutcome: checked,
        });
        return;
      }

      // status === 'unknown'：保留同一意图、同幂等键与同参数，允许用户明确重试（换 attemptId）或重新预检
      setSubmission({
        ...sessionToCheck,
        status: 'unknown',
      });
    } catch (err) {
      if (ctrl.signal.aborted || seq !== checkSeqRef.current || isAbortOrStaleError(err)) {
        return;
      }
      if (err instanceof ActionRequestTimeoutError) {
        setSubmission({
          ...sessionToCheck,
          status: 'check_error',
          message: err.message,
        });
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setSubmission({
        ...sessionToCheck,
        status: 'check_error',
        message: problem.detail || problem.title,
        requestId: problem.requestId ?? undefined,
      });
    }
  }

  /** 执行正式原子提交 POST /api/v1/actions/submit（严格原样使用预检结果；超时/断网自动转入 /actions/check 查证）。 */
  async function runSubmit(retryExisting?: SubmissionSession): Promise<void> {
    if (!description || !definition || !validation || !validation.confirmation || !ontology) {
      return;
    }
    if (
      submission?.status === 'submitting' ||
      submission?.status === 'checking'
    ) {
      return;
    }

    if (!retryExisting && isConfirmationExpired(validation.confirmationExpiresAt)) {
      setSubmission({
        status: 'conflict',
        intentId: createIdempotencyKey(),
        idempotencyKey: createIdempotencyKey(),
        attemptId: createIdempotencyKey(),
        mainObjectKey: resolveSubmitMainObjectKey(description, params, validation) ?? '',
        message: '确认凭据已过期，请重新预检后再提交。',
      });
      return;
    }

    const mainObjectKey =
      retryExisting?.mainObjectKey ??
      resolveSubmitMainObjectKey(description, params, validation);
    if (mainObjectKey === null) {
      setSubmission({
        status: 'conflict',
        intentId: createIdempotencyKey(),
        idempotencyKey: createIdempotencyKey(),
        attemptId: createIdempotencyKey(),
        mainObjectKey: '',
        message: '未能确定提交目标对象，请重新预检。',
      });
      return;
    }

    // 首次提交生成意图/幂等键/尝试号；unknown 后明确重试沿用同意图同键同参，仅换新 attemptId
    const nextSession: SubmissionSession = retryExisting
      ? {
          status: 'submitting',
          intentId: retryExisting.intentId,
          idempotencyKey: retryExisting.idempotencyKey,
          attemptId: createIdempotencyKey(),
          mainObjectKey: retryExisting.mainObjectKey,
        }
      : {
          status: 'submitting',
          intentId: createIdempotencyKey(),
          idempotencyKey: createIdempotencyKey(),
          attemptId: createIdempotencyKey(),
          mainObjectKey,
        };

    submitAbortRef.current?.abort();
    const ctrl = new AbortController();
    submitAbortRef.current = ctrl;
    const seq = ++submitSeqRef.current;

    setSubmission(nextSession);

    try {
      const { outcome } = await submitAction(
        requestClient,
        {
          ontology,
          action: definition.id,
          version: validation.version,
          object: nextSession.mainObjectKey,
          parameters: validation.parameters,
          confirmation: validation.confirmation,
          intentId: nextSession.intentId,
          attemptId: nextSession.attemptId,
        },
        {
          idempotencyKey: nextSession.idempotencyKey,
          signal: ctrl.signal,
        },
      );

      if (ctrl.signal.aborted || seq !== submitSeqRef.current) {
        return;
      }

      if (outcome.status === 'applied') {
        setAppliedOutcome(outcome);
        setSubmission(null);
        setPhase('applied');
        notifyAppliedOnce(outcome);
        return;
      }

      setSubmission({
        ...nextSession,
        status: 'invalid',
        invalidOutcome: outcome,
      });
    } catch (err) {
      if (ctrl.signal.aborted || seq !== submitSeqRef.current || isAbortOrStaleError(err)) {
        return;
      }

      if (isUncertainSubmissionError(err)) {
        // 超时、断网或回包丢失：绝不盲目重试，立即按同一意图查证状态
        await runCheckIntent(nextSession);
        return;
      }

      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      if (
        problem.status === 409 ||
        problem.code === 'confirmation_invalid' ||
        problem.code === 'state_conflict'
      ) {
        setSubmission({
          ...nextSession,
          status: 'conflict',
          message:
            problem.detail ||
            '确认凭据已失效或对象状态已变化，请重新预检并确认。',
          requestId: problem.requestId ?? undefined,
        });
        return;
      }

      setSubmission({
        ...nextSession,
        status: 'submit_error',
        message: problem.detail || problem.title,
        requestId: problem.requestId ?? undefined,
      });
    }
  }

  // 为按需指标比较构造当前已填共同参数值（允许为空，不含候选参数，不因无关参数未填阻塞比较）
  const comparisonCommonParameters = useMemo<ActionValues>(() => {
    const out: ActionValues = {};
    for (const p of params) {
      if (p.apiName === candidateParam?.apiName) {
        continue;
      }
      const state = paramFields[p.apiName];
      if (!state || state.mode === 'omit') {
        continue;
      }
      if (state.mode === 'null') {
        if (!p.required && !p.target) {
          out[p.apiName] = null;
        }
        continue;
      }
      if (p.objectType) {
        if (state.objectKey !== undefined) {
          out[p.apiName] = state.objectKey;
        }
        continue;
      }
      const baseType = p.baseType ?? 'string';
      const raw = state.rawText;
      const isEffectivelyEmpty = baseType === 'string' ? raw.length === 0 : raw.trim().length === 0;
      if (isEffectivelyEmpty) {
        continue;
      }
      const parsed = parseExecutionScalar(baseType, raw);
      if (parsed.ok) {
        out[p.apiName] = parsed.value;
      }
    }
    return out;
  }, [params, paramFields, candidateParam?.apiName]);

  const isCandidatePickerOpen = Boolean(
    candidateParam &&
      getFieldState(candidateParam.apiName).mode !== 'null' &&
      (!(
        getFieldState(candidateParam.apiName).mode === 'value' &&
        getFieldState(candidateParam.apiName).objectKey !== undefined
      ) ||
        getLookupState(candidateParam.apiName).pickerOpen),
  );
  const activePickerMode: CandidatePickerFooterMode =
    phase === 'form' && isCandidatePickerOpen ? candidateBatchState.mode : 'select';

  const handleCandidateBatchStateChange = useCallback(
    (paramApiName: string, next: CandidateBatchActionState): void => {
      candidateBatchRunRef.current = next.run;
      setCandidateBatchState((prev) =>
        prev.mode === next.mode &&
        prev.selectedCount === next.selectedCount &&
        prev.loading === next.loading &&
        prev.ready === next.ready
          ? prev
          : {
              mode: next.mode,
              selectedCount: next.selectedCount,
              loading: next.loading,
              ready: next.ready,
            },
      );
      if (next.selectedCount > 0 || next.mode !== 'select') {
        setLocalErrors((prev) => {
          if (!(paramApiName in prev)) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[paramApiName];
          return copy;
        });
      }
    },
    [],
  );

  function handleFormSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (activePickerMode === 'batch') {
      if (candidateBatchState.ready && !candidateBatchState.loading) {
        void candidateBatchRunRef.current?.();
      }
      return;
    }
    if (activePickerMode === 'results' || activePickerMode === 'compare') {
      return;
    }
    void runValidate(false);
  }

  // 计算预检中哪些目标属性由服务端默认值补齐，以及未出现在 changes 中但被服务端补齐的独立参数
  const confirmMeta = useMemo(() => {
    if (!validation || !definition) {
      return {
        autoFilledPropIds: new Set<string>(),
        extraContextRows: [] as Array<{
          readonly label: string;
          readonly value: string;
          readonly auto: boolean;
        }>,
      };
    }

    const autoFilledPropIds = new Set<string>();
    const changeWrittenPropIds = new Set<string>();
    for (const ch of validation.changes) {
      for (const propRef of Object.keys(ch.set ?? {})) {
        changeWrittenPropIds.add(toFullCatalogPropertyId(propRef, ch.objectType));
      }
    }

    const extraContextRows: Array<{
      readonly label: string;
      readonly value: string;
      readonly auto: boolean;
    }> = [];

    for (const p of params) {
      const wasOmitted = !sentParamKeys.has(p.apiName);
      const hasVal = p.apiName in validation.parameters;
      if (!hasVal) {
        continue;
      }

      const fullPropId = p.property
        ? toFullCatalogPropertyId(p.property, definition.objectType)
        : '';

      if (wasOmitted && fullPropId) {
        autoFilledPropIds.add(fullPropId);
      }

      // 已经通过修改卡片标题或变更行呈现过的不再重复展示
      if (p.target && validation.changes.length > 0) {
        continue;
      }
      if (fullPropId && changeWrittenPropIds.has(fullPropId)) {
        continue;
      }

      if (p.objectType) {
        const objItem = validation.objects[p.apiName];
        if (objItem) {
          const displayVal = objItem.title
            ? formatAuthorizedObjectDisplay(
                objItem.title,
                p.objectType,
                objItem.properties,
                catalogLookup,
              )
            : String(objItem.key);
          extraContextRows.push({
            label: p.name,
            value: displayVal,
            auto: wasOmitted,
          });
        }
      } else if (wasOmitted) {
        extraContextRows.push({
          label: p.name,
          value: formatExecutionScalar(validation.parameters[p.apiName]),
          auto: true,
        });
      }
    }

    return { autoFilledPropIds, extraContextRows };
  }, [validation, definition, params, sentParamKeys, catalogLookup]);

  // 解析已生效后的主目标对象，供“查看对象”直接跳转读取
  const appliedOpenTarget: AppliedObjectTarget | null = useMemo(() => {
    if (!appliedOutcome || !onOpenAppliedObject) {
      return null;
    }
    const firstChange = appliedOutcome.changes[0];
    if (!firstChange) {
      return null;
    }
    const title =
      resolveChangeDisplayTitle(
        firstChange,
        catalogLookup,
        validation?.objects,
        launchContext,
      ) || resolveCatalogObjectName(catalogLookup, firstChange.objectType);
    return {
      objectType: firstChange.objectType,
      key: firstChange.key,
      title,
    };
  }, [appliedOutcome, onOpenAppliedObject, catalogLookup, validation?.objects, launchContext]);

  if (!open || !description || !definition) {
    return null;
  }

  const isLocked =
    submission?.status === 'submitting' || submission?.status === 'checking';

  const handleDialogOpenChange = (nextOpen: boolean): void => {
    if (!nextOpen && isLocked) {
      return;
    }
    onOpenChange(nextOpen);
  };

  const showDisambigBar =
    Boolean(launchContext) &&
    prefill.ambiguousParams.length > 1 &&
    !disambigAssigned;

  // 渲染差异卡片（预检确认与已生效复用同一清晰排版）
  const renderChangeCards = (
    changes: readonly ActionChange[],
    validationObjects: Readonly<Record<string, ObjectItem>> | undefined,
    autoFilledPropIds: ReadonlySet<string> | null,
  ): ReactElement => {
    if (changes.length === 0) {
      return <div className={styles.diffEmptyNote}>本次提交未产生属性变化。</div>;
    }

    return (
      <>
        {changes.map((change, idx) => {
          const objTypeName = resolveCatalogObjectName(catalogLookup, change.objectType);
          const displayTitle = resolveChangeDisplayTitle(
            change,
            catalogLookup,
            validationObjects,
            launchContext,
          );
          let headingTitle = displayTitle;
          if (!change.created && displayTitle && validationObjects) {
            for (const item of Object.values(validationObjects)) {
              if (
                item.objectType === change.objectType &&
                String(item.key) === String(change.key) &&
                item.title
              ) {
                headingTitle = formatAuthorizedObjectDisplay(
                  displayTitle,
                  change.objectType,
                  item.properties,
                  catalogLookup,
                );
                break;
              }
            }
          }
          const heading = change.created
            ? `新建 ${objTypeName}${headingTitle ? ` · ${headingTitle}` : ''}`
            : `修改 ${objTypeName}${headingTitle ? ` · ${headingTitle}` : ''}`;

          const setEntries = Object.entries(change.set ?? {});
          const setKeySet = new Set(setEntries.map(([k]) => k));
          const submitTimePending = (change.submitTime ?? []).filter(
            (stProp) => !setKeySet.has(stProp),
          );

          return (
            <div key={`${change.objectType}-${idx}`} className={styles.diffCard}>
              <div className={styles.diffCardHead}>{heading}</div>
              {setEntries.length === 0 && submitTimePending.length === 0 ? (
                <div className={styles.diffEmptyNote}>无属性变化</div>
              ) : (
                <ul className={styles.diffRows}>
                  {setEntries.map(([propRef, nextVal]) => {
                    const propLabel = resolveCatalogPropertyName(
                      catalogLookup,
                      change.objectType,
                      propRef,
                    );
                    const fullPropId = toFullCatalogPropertyId(propRef, change.objectType);
                    const isAutoFilled = Boolean(autoFilledPropIds?.has(fullPropId));
                    const baseType = catalogLookup.propertyBaseTypes.get(fullPropId);
                    const formattedNext = formatChangeScalarValue(
                      nextVal,
                      propRef,
                      change.objectType,
                      params,
                      validationObjects,
                      selectedObjectsMap,
                      catalogLookup,
                      businessTimezone,
                    );

                    if (change.created) {
                      return (
                        <li key={propRef} className={styles.diffRow}>
                          <span className={styles.diffFieldLabel}>
                            <span>{propLabel}</span>
                            {isAutoFilled && <span className={styles.autoBadge}>默认补齐</span>}
                          </span>
                          <span className={styles.diffValueFlow}>
                            {nextVal === null ? (
                              <span className={styles.diffNeutralPill}>—</span>
                            ) : (
                              <span className={styles.diffNewPill}>{formattedNext}</span>
                            )}
                          </span>
                        </li>
                      );
                    }

                    const hasBefore = Boolean(change.before && propRef in change.before);
                    const beforeVal = hasBefore ? change.before?.[propRef] : undefined;
                    const unchanged =
                      hasBefore && areExecutionScalarsEqual(beforeVal, nextVal, baseType);
                    const formattedBefore = formatChangeScalarValue(
                      beforeVal,
                      propRef,
                      change.objectType,
                      params,
                      validationObjects,
                      selectedObjectsMap,
                      catalogLookup,
                      businessTimezone,
                    );

                    return (
                      <li key={propRef} className={styles.diffRow}>
                        <span className={styles.diffFieldLabel}>
                          <span>{propLabel}</span>
                          {isAutoFilled && <span className={styles.autoBadge}>默认补齐</span>}
                        </span>
                        <span className={styles.diffValueFlow}>
                          {unchanged ? (
                            <>
                              <span className={styles.diffNeutralPill}>{formattedBefore}</span>
                              <span className={styles.fieldMeta}>无变化</span>
                            </>
                          ) : (
                            <>
                              {hasBefore && (
                                <>
                                  <span className={styles.diffOldPill}>{formattedBefore}</span>
                                  <span className={styles.diffArrow} aria-hidden="true">
                                    →
                                  </span>
                                </>
                              )}
                              {nextVal === null ? (
                                <span className={styles.diffNeutralPill}>清空</span>
                              ) : (
                                <span className={styles.diffNewPill}>{formattedNext}</span>
                              )}
                            </>
                          )}
                        </span>
                      </li>
                    );
                  })}

                  {submitTimePending.map((stProp) => {
                    const propLabel = resolveCatalogPropertyName(
                      catalogLookup,
                      change.objectType,
                      stProp,
                    );
                    const hasBefore = Boolean(
                      !change.created && change.before && stProp in change.before,
                    );
                    const formattedBefore = hasBefore
                      ? formatChangeScalarValue(
                          change.before?.[stProp],
                          stProp,
                          change.objectType,
                          params,
                          validationObjects,
                          selectedObjectsMap,
                          catalogLookup,
                          businessTimezone,
                        )
                      : '';
                    return (
                      <li key={`st-${stProp}`} className={styles.diffRow}>
                        <span className={styles.diffFieldLabel}>{propLabel}</span>
                        <span className={styles.diffValueFlow}>
                          {hasBefore && (
                            <>
                              <span className={styles.diffOldPill}>{formattedBefore}</span>
                              <span className={styles.diffArrow} aria-hidden="true">
                                →
                              </span>
                            </>
                          )}
                          <span className={styles.diffNeutralPill}>提交时刻写入</span>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );
        })}
      </>
    );
  };

  // 渲染条件结论：左侧展示业务条件表达式或序号，右侧右对齐不折行展示状态，失败/未判断原因独立成行
  const renderConditionsList = (
    checks: ActionChecks,
    options?: { readonly onlyNonMet?: boolean },
  ): ReactElement | null => {
    const indexed = checks
      .map((item, originalIndex) => ({ item, originalIndex }))
      .filter(({ item }) => !options?.onlyNonMet || item.status !== 'met');
    if (indexed.length === 0) {
      return null;
    }
    return (
      <ul className={styles.condList}>
        {indexed.map(({ item, originalIndex }) => {
          const parsedCond = condById.get(item.id);
          const readableExpr = parsedCond
            ? formatCatalogConditionReadable(parsedCond, params, catalogLookup)
            : undefined;
          const { label, status, detail } = resolveConditionDisplay(
            item,
            originalIndex,
            readableExpr,
          );

          return (
            <li key={`${item.id}:${originalIndex}`} className={styles.condItem}>
              <div className={styles.condLine}>
                <span className={styles.condExpr}>{label}</span>
                <span className={styles.condStatus}>
                  <StatusDot tone={status.tone} label={status.label} />
                </span>
              </div>
              {detail && (
                <span
                  className={item.status === 'failed' ? styles.condFailMsg : styles.fieldMeta}
                >
                  {detail}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    );
  };

  const confirmationExpiredNow = Boolean(
    validation && isConfirmationExpired(validation.confirmationExpiresAt),
  );

  const footerContent = (() => {
    if (phase === 'form') {
      return (
        <div key="footer-form" className={styles.footerRow}>
          <Button
            key="btn-form-cancel"
            type="button"
            kind="secondary"
            size="sm"
            disabled={validating || (activePickerMode === 'batch' && candidateBatchState.loading)}
            onClick={(e) => {
              e.preventDefault();
              handleDialogOpenChange(false);
            }}
          >
            取消
          </Button>
          {activePickerMode === 'batch' ? (
            <Button
              key="btn-form-batch-validate"
              type="button"
              kind="primary"
              size="sm"
              loading={candidateBatchState.loading}
              disabled={!candidateBatchState.ready || candidateBatchState.loading}
              data-testid="action-candidate-batch-btn"
              onClick={(e) => {
                e.preventDefault();
                void candidateBatchRunRef.current?.();
              }}
            >
              {candidateBatchState.loading
                ? '批量预检中…'
                : `批量预检 (${candidateBatchState.selectedCount})`}
            </Button>
          ) : activePickerMode === 'select' ? (
            <Button
              key="btn-form-validate"
              type="button"
              kind="primary"
              size="sm"
              loading={validating}
              data-testid="action-execute-validate-btn"
              onClick={(e) => {
                e.preventDefault();
                void runValidate(false);
              }}
            >
              {validating ? '预检中…' : '预检'}
            </Button>
          ) : null}
        </div>
      );
    }

    if (phase === 'confirm') {
      if (submission?.status === 'submitting' || submission?.status === 'checking') {
        return (
          <div key="footer-confirm-busy" className={styles.footerRow}>
            <span className={styles.footerStatus} role="status">
              {submission.status === 'submitting' ? '正在提交…' : '正在查证提交状态…'}
            </span>
            <Button key="btn-confirm-busy" type="button" kind="primary" size="sm" loading disabled>
              {submission.status === 'submitting' ? '提交中…' : '查证中…'}
            </Button>
          </div>
        );
      }

      if (submission?.status === 'unknown') {
        return (
          <div key="footer-confirm-unknown" className={styles.footerRow}>
            <Button
              key="btn-unknown-recheck"
              type="button"
              kind="secondary"
              size="sm"
              onClick={(e) => {
                e.preventDefault();
                void runCheckIntent(submission);
              }}
              data-testid="action-execute-recheck-btn"
            >
              再次查证
            </Button>
            {confirmationExpiredNow ? (
              <Button
                key="btn-unknown-revalidate"
                type="button"
                kind="primary"
                size="sm"
                loading={validating}
                onClick={(e) => {
                  e.preventDefault();
                  void runValidate(true);
                }}
                data-testid="action-execute-revalidate-btn"
              >
                重新预检
              </Button>
            ) : (
              <Button
                key="btn-unknown-retry"
                type="button"
                kind="primary"
                size="sm"
                onClick={(e) => {
                  e.preventDefault();
                  void runSubmit(submission);
                }}
                data-testid="action-execute-retry-submit-btn"
              >
                重试提交
              </Button>
            )}
          </div>
        );
      }

      if (
        submission?.status === 'conflict' ||
        submission?.status === 'invalid' ||
        submission?.status === 'submit_error'
      ) {
        return (
          <div key="footer-confirm-recover" className={styles.footerRow}>
            <Button
              key="btn-recover-back"
              type="button"
              kind="secondary"
              size="sm"
              onClick={(e) => {
                e.preventDefault();
                setSubmission(null);
                setValidation(null);
                setPhase('form');
              }}
            >
              返回修改
            </Button>
            <Button
              key="btn-recover-revalidate"
              type="button"
              kind="primary"
              size="sm"
              loading={validating}
              onClick={(e) => {
                e.preventDefault();
                void runValidate(true);
              }}
              data-testid="action-execute-revalidate-btn"
            >
              重新预检
            </Button>
          </div>
        );
      }

      if (submission?.status === 'check_error') {
        return (
          <div key="footer-confirm-check-error" className={styles.footerRow}>
            <Button
              key="btn-check-error-close"
              type="button"
              kind="secondary"
              size="sm"
              onClick={(e) => {
                e.preventDefault();
                handleDialogOpenChange(false);
              }}
            >
              关闭
            </Button>
            <Button
              key="btn-check-error-recheck"
              type="button"
              kind="primary"
              size="sm"
              onClick={(e) => {
                e.preventDefault();
                void runCheckIntent(submission);
              }}
              data-testid="action-execute-recheck-btn"
            >
              再次查证
            </Button>
          </div>
        );
      }

      return (
        <div key="footer-confirm-ready" className={styles.footerRow}>
          <Button
            key="btn-confirm-cancel"
            type="button"
            kind="ghost"
            size="sm"
            onClick={(e) => {
              e.preventDefault();
              handleDialogOpenChange(false);
            }}
          >
            取消
          </Button>
          <Button
            key="btn-confirm-back"
            type="button"
            kind="secondary"
            size="sm"
            onClick={(e) => {
              e.preventDefault();
              setValidation(null);
              setSubmission(null);
              setPhase('form');
            }}
            data-testid="action-execute-back-btn"
          >
            返回修改
          </Button>
          <Button
            key="btn-confirm-submit"
            type="button"
            kind="primary"
            size="sm"
            onClick={(e) => {
              e.preventDefault();
              void runSubmit();
            }}
            data-testid="action-execute-submit-btn"
          >
            确认提交
          </Button>
        </div>
      );
    }

    // phase === 'applied'
    return (
      <div key="footer-applied" className={styles.footerRow}>
        {appliedOpenTarget && onOpenAppliedObject && (
          <Button
            key="btn-applied-open-object"
            type="button"
            kind="secondary"
            size="sm"
            data-testid="action-execute-open-object-btn"
            onClick={(e) => {
              e.preventDefault();
              onOpenChange(false);
              onOpenAppliedObject(appliedOpenTarget);
            }}
          >
            查看对象
          </Button>
        )}
        <Button
          key="btn-applied-done"
          type="button"
          kind="primary"
          size="sm"
          data-testid="action-execute-done-btn"
          onClick={(e) => {
            e.preventDefault();
            onOpenChange(false);
          }}
        >
          完成
        </Button>
      </div>
    );
  })();

  return (
    <Dialog
      open={open}
      onOpenChange={handleDialogOpenChange}
      title={definition.name}
      closeLabel="关闭行动弹窗"
      className={
        activePickerMode === 'compare'
          ? `${styles.dialogPopup} ${styles.dialogPopupCompare}`
          : styles.dialogPopup
      }
      footer={footerContent}
    >
      {phase === 'form' && (
        <form
          id="action-execute-form"
          className={styles.formBody}
          onSubmit={handleFormSubmit}
          data-testid="action-execute-form"
        >
          <button type="submit" hidden tabIndex={-1} aria-hidden="true" />
          {showDisambigBar && launchContext && (
            <div className={styles.disambigBar} data-testid="action-object-disambig">
              <span>将「{launchContext.objectTitle}」填入：</span>
              <div className={styles.disambigActions}>
                {prefill.ambiguousParams.map((p) => (
                  <Button
                    key={p.apiName}
                    type="button"
                    size="sm"
                    kind="secondary"
                    onClick={(e) => {
                      e.preventDefault();
                      handleAssignDisambiguatedParam(p.apiName);
                    }}
                  >
                    {p.name}
                  </Button>
                ))}
              </div>
            </div>
          )}

          {params.map((param) => {
            const fieldState = getFieldState(param.apiName);
            const fieldError = localErrors[param.apiName];
            const defaultHint = deriveParamDefaultHint(
              param,
              selectedObjectsMap,
              params,
              catalogLookup,
            );
            const canClear = !param.required && !param.target;

            // 修改模板下若目标对象已有该属性当前值，低调展示“当前：xxx”供核对，输入保持未改动态以免无谓覆写
            let modifyCurrentText: string | null = null;
            if (
              definition.template === 'modifyObject' &&
              !param.target &&
              !defaultHint.hasDefault &&
              param.property &&
              targetParam
            ) {
              const targetObj = selectedObjectsMap.get(targetParam.apiName);
              const bareProp = stripObjectTypePrefix(param.property, definition.objectType);
              if (targetObj?.properties && bareProp in targetObj.properties) {
                const curVal = targetObj.properties[bareProp];
                if (curVal !== undefined && curVal !== null && curVal !== '') {
                  modifyCurrentText = formatExecutionScalar(curVal);
                }
              }
            }

            const metaText = (() => {
              const parts: string[] = [];
              if (defaultHint.hasDefault) {
                // 默认值已直接带入控件时不再重复显示“默认：xxx”小字；仅在尚未选定源对象无法解析时提示来源
                if (defaultHint.resolvedInputValue === null && defaultHint.sourceLabel) {
                  parts.push(`默认取自${defaultHint.sourceLabel}`);
                }
              } else if (modifyCurrentText !== null) {
                parts.push(`当前：${modifyCurrentText}`);
              } else if (!param.required && !param.target) {
                parts.push('可选');
              }
              if (param.unit) {
                parts.push(param.unit);
              }
              return parts.join(' · ');
            })();

            // ── 1. 对象参数 ──
            if (param.objectType) {
              const objTypeApi = param.objectType;
              const objTypeName = resolveCatalogObjectName(catalogLookup, objTypeApi);
              const widget = getLookupState(param.apiName);
              const objDef = catalogLookup.objectTypes.get(objTypeApi);
              const requires = objDef?.lookupRequires ?? [];
              const hasSelectedObject =
                fieldState.mode === 'value' && fieldState.objectKey !== undefined;
              const selectedTitleText =
                fieldState.objectTitle || String(fieldState.objectKey ?? '');
              const selectedSubText =
                fieldState.objectDistinguisher ||
                deriveSelectedObjectSubLabel(
                  fieldState.objectProperties,
                  selectedTitleText,
                  objTypeApi,
                  catalogLookup,
                );
              const mainDistinguishers = buildCandidateDistinguishers(
                widget.candidates,
                objTypeApi,
                catalogLookup,
              );

              return (
                <div key={param.apiName} className={styles.field}>
                  <div className={styles.fieldHead}>
                    <div className={styles.fieldLabelGroup}>
                      <span className={styles.fieldLabel}>{param.name}</span>
                      {metaText && <span className={styles.fieldMeta}>{metaText}</span>}
                    </div>
                    {canClear && fieldState.mode !== 'null' && (
                      <button
                        type="button"
                        className={styles.inlineActionBtn}
                        onClick={(e) => {
                          e.preventDefault();
                          cancelLookupByKey(param.apiName);
                          updateFieldState(param.apiName, { mode: 'null', rawText: '' });
                          updateLookupState(param.apiName, (prev) => ({
                            ...prev,
                            pickerOpen: false,
                          }));
                        }}
                      >
                        清空
                      </button>
                    )}
                  </div>

                  {param.description && (
                    <p className={styles.fieldDesc}>{param.description}</p>
                  )}

                  {fieldState.mode === 'null' ? (
                    <div className={styles.clearedChip}>
                      <span>提交时将清空{param.name}</span>
                      <button
                        type="button"
                        className={styles.inlineActionBtn}
                        onClick={(e) => {
                          e.preventDefault();
                          updateFieldState(param.apiName, { mode: 'omit', rawText: '' });
                          updateLookupState(param.apiName, (prev) => ({
                            ...prev,
                            pickerOpen: true,
                          }));
                        }}
                      >
                        取消
                      </button>
                    </div>
                  ) : hasSelectedObject && !widget.pickerOpen ? (
                    <div
                      className={styles.selectedChip}
                      data-testid={`action-param-selected-${param.apiName}`}
                    >
                      <span className={styles.selectedChipMain}>
                        <span className={styles.selectedChipTitle}>{selectedTitleText}</span>
                        {selectedSubText && (
                          <span className={styles.selectedChipSub}>{selectedSubText}</span>
                        )}
                      </span>
                      <span className={styles.chipActions}>
                        <button
                          type="button"
                          className={styles.inlineActionBtn}
                          onClick={(e) => {
                            e.preventDefault();
                            updateLookupState(param.apiName, (prev) => ({
                              ...prev,
                              pickerOpen: true,
                              error: null,
                            }));
                          }}
                        >
                          更换
                        </button>
                        {!param.required && !param.target && (
                          <button
                            type="button"
                            className={styles.inlineActionBtn}
                            onClick={(e) => {
                              e.preventDefault();
                              cancelLookupByKey(param.apiName);
                              updateFieldState(param.apiName, { mode: 'omit', rawText: '' });
                              updateLookupState(param.apiName, (prev) => ({
                                ...prev,
                                pickerOpen: true,
                              }));
                            }}
                          >
                            移除
                          </button>
                        )}
                      </span>
                    </div>
                  ) : param.hasCandidates ? (
                    <ActionCandidatePicker
                      param={param}
                      definition={definition}
                      params={params}
                      conditions={conditions}
                      ontology={ontology}
                      businessTimezone={businessTimezone}
                      scopeKey={scopeKey}
                      requestClient={requestClient}
                      catalogLookup={catalogLookup}
                      originResolution={originResolution}
                      originLoading={originLoading}
                      onRetryResolveOrigin={() => setOriginResolveTick((n) => n + 1)}
                      launchContext={launchContext}
                      initialOrigin={rememberedOrigins[param.apiName] ?? null}
                      onOriginChange={(nextOrigin) =>
                        setRememberedOrigins((prev) => ({
                          ...prev,
                          [param.apiName]: nextOrigin,
                        }))
                      }
                      buildCommonParameters={() => buildBatchCommonParameters(param.apiName)}
                      comparisonParameters={comparisonCommonParameters}
                      commonParamsVersion={commonParamsVersion}
                      canCancel={hasSelectedObject}
                      onCancel={() => {
                        updateLookupState(param.apiName, (prev) => ({
                          ...prev,
                          pickerOpen: false,
                          error: null,
                        }));
                      }}
                      onSelectCandidate={(payload) =>
                        handleSelectFromCandidatePicker(param, payload)
                      }
                      onInvalidateSelection={() => {
                        updateFieldState(param.apiName, { mode: 'omit', rawText: '' });
                      }}
                      onCommonParamErrors={(errs) => {
                        setLocalErrors((prev) => ({ ...prev, ...errs }));
                      }}
                      onBatchActionStateChange={(next) =>
                        handleCandidateBatchStateChange(param.apiName, next)
                      }
                    />
                  ) : (
                    <div className={styles.lookupBox}>
                      {requires.map((req) => {
                        const prereqName = resolveCatalogObjectName(
                          catalogLookup,
                          req.objectType,
                        );
                        const prereqState = widget.prereqs[req.role] ?? emptyPrereqState();
                        const prereqDistinguishers = buildCandidateDistinguishers(
                          prereqState.candidates,
                          req.objectType,
                          catalogLookup,
                        );
                        return (
                          <div key={req.role} className={styles.prereqBlock}>
                            <span className={styles.prereqLabel}>先选择{prereqName}</span>
                            {prereqState.selectedKey !== undefined ? (
                              <div className={styles.selectedChip}>
                                <span className={styles.selectedChipMain}>
                                  <span className={styles.selectedChipTitle}>
                                    {prereqState.selectedTitle || String(prereqState.selectedKey)}
                                  </span>
                                  {prereqState.selectedDistinguisher && (
                                    <span className={styles.selectedChipSub}>
                                      {prereqState.selectedDistinguisher}
                                    </span>
                                  )}
                                </span>
                                <button
                                  type="button"
                                  className={styles.inlineActionBtn}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    updateLookupState(param.apiName, (prev) => ({
                                      ...prev,
                                      candidates: [],
                                      searched: false,
                                      prereqs: {
                                        ...prev.prereqs,
                                        [req.role]: {
                                          ...emptyPrereqState(),
                                          queryText: prereqState.queryText,
                                        },
                                      },
                                    }));
                                  }}
                                >
                                  更换
                                </button>
                              </div>
                            ) : (
                              <>
                                <div className={styles.controlRow}>
                                  <Input
                                    size="sm"
                                    wrapperClassName={styles.controlGrow}
                                    value={prereqState.queryText}
                                    placeholder={`搜索${prereqName}名称或编码`}
                                    leadingIcon={GSearch}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      updateLookupState(param.apiName, (prev) => ({
                                        ...prev,
                                        prereqs: {
                                          ...prev.prereqs,
                                          [req.role]: {
                                            ...(prev.prereqs[req.role] ?? emptyPrereqState()),
                                            queryText: val,
                                            error: null,
                                          },
                                        },
                                      }));
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        void handleSearchPrereq(
                                          param.apiName,
                                          req.role,
                                          req.objectType,
                                        );
                                      }
                                    }}
                                  />
                                  <Button
                                    type="button"
                                    size="sm"
                                    kind="secondary"
                                    loading={prereqState.loading}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      void handleSearchPrereq(
                                        param.apiName,
                                        req.role,
                                        req.objectType,
                                      );
                                    }}
                                  >
                                    查找
                                  </Button>
                                </div>
                                {prereqState.error && (
                                  <span className={styles.fieldError}>{prereqState.error}</span>
                                )}
                                {prereqState.candidates.length > 0 && (
                                  <ul className={styles.candidateList}>
                                    {prereqState.candidates.map((cand, candIdx) => {
                                      const candDist =
                                        prereqDistinguishers.get(
                                          `${String(cand.key)}::${candIdx}`,
                                        ) ?? '';
                                      return (
                                        <li key={`${String(cand.key)}-${candIdx}`}>
                                          <button
                                            type="button"
                                            className={styles.candidateBtn}
                                            onClick={(e) => {
                                              e.preventDefault();
                                              updateLookupState(param.apiName, (prev) => ({
                                                ...prev,
                                                error: null,
                                                prereqs: {
                                                  ...prev.prereqs,
                                                  [req.role]: {
                                                    ...emptyPrereqState(),
                                                    selectedKey: cand.key,
                                                    selectedTitle: cand.title || String(cand.key),
                                                    selectedDistinguisher: candDist || undefined,
                                                  },
                                                },
                                              }));
                                            }}
                                          >
                                            <span className={styles.candidateTitle}>
                                              {cand.title || String(cand.key)}
                                            </span>
                                            {candDist && (
                                              <span className={styles.candidateSummary}>
                                                {candDist}
                                              </span>
                                            )}
                                          </button>
                                        </li>
                                      );
                                    })}
                                  </ul>
                                )}
                                {prereqState.searched &&
                                  !prereqState.loading &&
                                  !prereqState.error &&
                                  prereqState.candidates.length === 0 && (
                                    <span className={styles.lookupNote}>未找到匹配项</span>
                                  )}
                              </>
                            )}
                          </div>
                        );
                      })}

                      <div className={styles.controlRow}>
                        <Input
                          size="sm"
                          wrapperClassName={styles.controlGrow}
                          value={widget.queryText}
                          placeholder={`搜索${objTypeName}名称或编码`}
                          leadingIcon={GSearch}
                          data-testid={`action-param-lookup-${param.apiName}`}
                          onChange={(e) => {
                            const val = e.target.value;
                            updateLookupState(param.apiName, (prev) => ({
                              ...prev,
                              queryText: val,
                              error: null,
                            }));
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleSearchObjectParam(param);
                            }
                          }}
                        />
                        <Button
                          type="button"
                          size="sm"
                          kind="secondary"
                          loading={widget.loading}
                          data-testid={`action-param-lookup-btn-${param.apiName}`}
                          onClick={(e) => {
                            e.preventDefault();
                            void handleSearchObjectParam(param);
                          }}
                        >
                          查找
                        </Button>
                        {hasSelectedObject && (
                          <Button
                            type="button"
                            size="sm"
                            kind="ghost"
                            onClick={(e) => {
                              e.preventDefault();
                              updateLookupState(param.apiName, (prev) => ({
                                ...prev,
                                pickerOpen: false,
                                error: null,
                              }));
                            }}
                          >
                            取消
                          </Button>
                        )}
                      </div>

                      {widget.error && (
                        <span className={styles.fieldError}>{widget.error}</span>
                      )}

                      {widget.candidates.length > 0 && (
                        <ul className={styles.candidateList}>
                          {widget.candidates.map((cand, candIdx) => {
                            const candDist =
                              mainDistinguishers.get(`${String(cand.key)}::${candIdx}`) ?? '';
                            return (
                              <li key={`${String(cand.key)}-${candIdx}`}>
                                <button
                                  type="button"
                                  className={styles.candidateBtn}
                                  data-testid={`action-param-candidate-${param.apiName}-${String(cand.key)}`}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    handleSelectObjectCandidate(param, cand, candDist);
                                  }}
                                >
                                  <span className={styles.candidateTitle}>
                                    {cand.title || String(cand.key)}
                                  </span>
                                  {candDist && (
                                    <span className={styles.candidateSummary}>{candDist}</span>
                                  )}
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}

                      {widget.searched && !widget.loading && !widget.error && (
                        <>
                          {widget.candidates.length === 0 ? (
                            <span className={styles.lookupNote}>未找到匹配的{objTypeName}</span>
                          ) : widget.hasMore ? (
                            <span className={styles.lookupNote}>
                              匹配结果较多，可补充更具体的名称或编码
                            </span>
                          ) : null}
                        </>
                      )}
                    </div>
                  )}

                  {fieldError && (
                    <span className={styles.fieldError} role="alert">
                      {fieldError}
                    </span>
                  )}
                </div>
              );
            }

            // ── 2. 值参数 ──
            const baseType = param.baseType ?? 'string';
            const inputId = `action-exec-param-${param.apiName}`;
            const isSelectControl = baseType === 'boolean' || Boolean(param.oneOf?.length);
            const showResetDefault = defaultHint.hasDefault && fieldState.mode !== 'omit';
            const showInputHeaderReset = defaultHint.hasDefault && fieldState.mode === 'value';

            if (isSelectControl) {
              const hasResolvedSelectDefault =
                defaultHint.hasDefault && defaultHint.resolvedInputValue !== null;
              const needsOmitOption = !hasResolvedSelectDefault;
              const selectOptions: SelectOption<string>[] = [
                ...(needsOmitOption
                  ? [
                      {
                        value: '__omit__',
                        label: defaultHint.hasDefault
                          ? '沿用默认值'
                          : param.required
                            ? '请选择'
                            : definition.template === 'modifyObject'
                              ? '不修改'
                              : '不填写',
                      },
                    ]
                  : []),
                ...(baseType === 'boolean'
                  ? [
                      { value: 'true', label: '是' },
                      { value: 'false', label: '否' },
                    ]
                  : (param.oneOf ?? []).map((opt) => ({
                      value: opt.value,
                      label: opt.label || opt.value,
                    }))),
                ...(canClear ? [{ value: '__clear__', label: '清空' }] : []),
              ];

              const selectVal =
                fieldState.mode === 'null'
                  ? '__clear__'
                  : fieldState.mode === 'value'
                    ? fieldState.rawText
                    : hasResolvedSelectDefault && defaultHint.resolvedInputValue !== null
                      ? defaultHint.resolvedInputValue
                      : '__omit__';

              return (
                <div key={param.apiName} className={styles.field}>
                  <div className={styles.fieldHead}>
                    <div className={styles.fieldLabelGroup}>
                      <span className={styles.fieldLabel}>{param.name}</span>
                      {metaText && <span className={styles.fieldMeta}>{metaText}</span>}
                    </div>
                    {showResetDefault && (
                      <button
                        type="button"
                        className={styles.inlineActionBtn}
                        data-testid={`action-param-reset-default-${param.apiName}`}
                        onClick={(e) => {
                          e.preventDefault();
                          updateFieldState(param.apiName, { mode: 'omit', rawText: '' });
                        }}
                      >
                        恢复默认
                      </button>
                    )}
                  </div>
                  {param.description && (
                    <p className={styles.fieldDesc}>{param.description}</p>
                  )}
                  <Select
                    aria-label={param.name}
                    options={selectOptions}
                    value={selectVal}
                    error={fieldError}
                    onValueChange={(nextVal) => {
                      if (!nextVal || nextVal === '__omit__') {
                        updateFieldState(param.apiName, { mode: 'omit', rawText: '' });
                      } else if (nextVal === '__clear__') {
                        updateFieldState(param.apiName, { mode: 'null', rawText: '' });
                      } else {
                        updateFieldState(param.apiName, { mode: 'value', rawText: nextVal });
                      }
                    }}
                  />
                </div>
              );
            }

            // 未手动修改且存在解析默认值时，直接带入控件展示，底层保持 omit 由服务端计算
            const displayedInputValue =
              fieldState.mode === 'omit'
                ? (defaultHint.resolvedInputValue ?? '')
                : fieldState.rawText;

            return (
              <div key={param.apiName} className={styles.field}>
                <div className={styles.fieldHead}>
                  <div className={styles.fieldLabelGroup}>
                    <label htmlFor={inputId} className={styles.fieldLabel}>
                      {param.name}
                    </label>
                    {metaText && <span className={styles.fieldMeta}>{metaText}</span>}
                  </div>
                  {(showInputHeaderReset || (canClear && fieldState.mode !== 'null')) && (
                    <span className={styles.fieldActions}>
                      {showInputHeaderReset && (
                        <button
                          type="button"
                          className={styles.inlineActionBtn}
                          data-testid={`action-param-reset-default-${param.apiName}`}
                          onClick={(e) => {
                            e.preventDefault();
                            updateFieldState(param.apiName, { mode: 'omit', rawText: '' });
                          }}
                        >
                          恢复默认
                        </button>
                      )}
                      {canClear && (
                        <button
                          type="button"
                          className={styles.inlineActionBtn}
                          data-testid={`action-param-clear-${param.apiName}`}
                          onClick={(e) => {
                            e.preventDefault();
                            updateFieldState(param.apiName, { mode: 'null', rawText: '' });
                          }}
                        >
                          清空
                        </button>
                      )}
                    </span>
                  )}
                </div>

                {param.description && (
                  <p className={styles.fieldDesc}>{param.description}</p>
                )}

                {fieldState.mode === 'null' ? (
                  <div className={styles.clearedChip}>
                    <span>提交时将清空{param.name}</span>
                    <button
                      type="button"
                      className={styles.inlineActionBtn}
                      data-testid={
                        defaultHint.hasDefault
                          ? `action-param-reset-default-${param.apiName}`
                          : undefined
                      }
                      onClick={(e) => {
                        e.preventDefault();
                        updateFieldState(param.apiName, { mode: 'omit', rawText: '' });
                      }}
                    >
                      {defaultHint.hasDefault ? '恢复默认' : '取消'}
                    </button>
                  </div>
                ) : baseType === 'timestamp' ? (
                  <div className={styles.controlRow}>
                    <Input
                      id={inputId}
                      type="text"
                      monospace
                      wrapperClassName={styles.controlGrow}
                      value={displayedInputValue}
                      error={fieldError}
                      placeholder="YYYY-MM-DDTHH:mm:ss+08:00"
                      data-testid={`action-param-input-${param.apiName}`}
                      onChange={(e) => {
                        const val = e.target.value;
                        updateFieldState(
                          param.apiName,
                          defaultHint.hasDefault || val.length > 0
                            ? { mode: 'value', rawText: val }
                            : { mode: 'omit', rawText: '' },
                        );
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      kind="secondary"
                      onClick={(e) => {
                        e.preventDefault();
                        updateFieldState(param.apiName, {
                          mode: 'value',
                          rawText: formatLocalNowWithOffset(),
                        });
                      }}
                    >
                      当前时刻
                    </Button>
                  </div>
                ) : (
                  <Input
                    id={inputId}
                    type={baseType === 'date' ? 'date' : 'text'}
                    inputMode={
                      baseType === 'integer'
                        ? 'numeric'
                        : baseType === 'decimal'
                          ? 'decimal'
                          : undefined
                    }
                    monospace={baseType === 'integer' || baseType === 'decimal'}
                    value={displayedInputValue}
                    error={fieldError}
                    data-testid={`action-param-input-${param.apiName}`}
                    onChange={(e) => {
                      const val = e.target.value;
                      updateFieldState(
                        param.apiName,
                        defaultHint.hasDefault || val.length > 0
                          ? { mode: 'value', rawText: val }
                          : { mode: 'omit', rawText: '' },
                      );
                    }}
                  />
                )}
              </div>
            );
          })}

          {validateError && (
            <div ref={feedbackAnchorRef}>
              <ErrorNotice
                message={validateError.message}
                requestId={validateError.requestId}
                action={
                  validateError.code === 'snapshot_expired' ? (
                    <Button
                      type="button"
                      size="sm"
                      kind="secondary"
                      onClick={(e) => {
                        e.preventDefault();
                        void runValidate(true);
                      }}
                    >
                      按最新数据预检
                    </Button>
                  ) : undefined
                }
              />
            </div>
          )}

          {validation && (
            <div ref={feedbackAnchorRef} className={styles.sectionBlock} data-testid="action-validate-blocked">
              {!validation.submittable && (
                <div className={styles.calloutBad} role="alert">
                  当前身份或数据范围不允许提交此行动。
                </div>
              )}
              {validation.conditions.some((c) => c.status !== 'met') &&
                renderConditionsList(validation.conditions, { onlyNonMet: true })}
              {validation.parameterErrors
                .filter((pe) => !params.some((p) => p.apiName === pe.parameter))
                .map((pe, idx) => (
                  <div key={`${pe.parameter}-${idx}`} className={styles.calloutBad} role="alert">
                    {pe.message}
                  </div>
                ))}
              {validation.submittable &&
                validation.parameterErrors.length === 0 &&
                !validation.conditions.some((c) => c.status !== 'met') &&
                (!validation.confirmation || validation.status !== 'met') && (
                  <div className={styles.calloutWarn} role="alert">
                    预检未通过，暂无法确认提交，请核对输入后重试。
                  </div>
                )}
            </div>
          )}
        </form>
      )}

      {phase === 'confirm' && validation && (
        <div className={styles.formBody} data-testid="action-execute-confirm">
          {confirmMeta.extraContextRows.length > 0 && (
            <div className={styles.contextList}>
              {confirmMeta.extraContextRows.map((row) => (
                <div key={row.label} className={styles.contextRow}>
                  <span className={styles.contextKey}>{row.label}</span>
                  <span className={styles.contextVal}>
                    {row.value}
                    {row.auto && <span className={styles.autoBadge}> 默认补齐</span>}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div className={styles.sectionBlock}>
            <h3 className={styles.sectionHeading}>预计变化</h3>
            {renderChangeCards(
              validation.changes,
              validation.objects,
              confirmMeta.autoFilledPropIds,
            )}
            {validation.withheld.length > 0 && (
              <span className={styles.withheldNote}>
                部分属性因权限未展示：{buildWithheldLabelText(validation.withheld, catalogLookup)}
              </span>
            )}
          </div>

          {validation.conditions.length > 0 && (
            <div className={styles.sectionBlock}>
              <h3 className={styles.sectionHeading}>提交条件</h3>
              {renderConditionsList(validation.conditions)}
            </div>
          )}

          {submission?.status === 'unknown' && (
            <div className={styles.calloutWarn} role="alert" data-testid="action-submit-unknown">
              <span>
                {confirmationExpiredNow
                  ? '尚未查到本次提交结果，原确认已过期，可再次查证或重新预检。'
                  : '尚未查到本次提交结果，可再次查证或沿用原确认重试提交。'}
              </span>
            </div>
          )}

          {submission?.status === 'conflict' && (
            <div className={styles.calloutWarn} role="alert" data-testid="action-submit-conflict">
              <span>{submission.message || '确认凭据已失效或目标已变化，请重新预检。'}</span>
            </div>
          )}

          {submission?.status === 'invalid' && submission.invalidOutcome && (
            <div className={styles.sectionBlock} data-testid="action-submit-invalid">
              <div className={styles.calloutBad} role="alert">
                提交时校验未通过，未写入数据。
              </div>
              {submission.invalidOutcome.parameterErrors.length > 0 && (
                <ul className={styles.condList}>
                  {submission.invalidOutcome.parameterErrors.map((pe, idx) => {
                    const pLabel =
                      params.find((p) => p.apiName === pe.parameter)?.name ?? pe.parameter;
                    return (
                      <li key={`${pe.parameter}-${idx}`} className={styles.condItem}>
                        <span className={styles.condFailMsg}>
                          {pLabel}：{pe.message}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
              {renderConditionsList(submission.invalidOutcome.conditions, { onlyNonMet: true })}
            </div>
          )}

          {(submission?.status === 'submit_error' || submission?.status === 'check_error') && (
            <ErrorNotice
              message={
                submission.message ||
                (submission.status === 'check_error'
                  ? '查证提交状态失败，请重试查证。'
                  : '提交失败，请重新预检后再试。')
              }
              requestId={submission.requestId}
            />
          )}
        </div>
      )}

      {phase === 'applied' && appliedOutcome && (
        <div className={styles.formBody} data-testid="action-execute-applied">
          <div className={styles.appliedBanner} role="status">
            <StatusDot tone="ok" label="已生效" />
            <span className={styles.appliedTime}>
              {formatAppliedTimestamp(appliedOutcome.appliedAt, businessTimezone)}
            </span>
          </div>

          <div className={styles.sectionBlock}>
            <h3 className={styles.sectionHeading}>生效变化</h3>
            {renderChangeCards(appliedOutcome.changes, validation?.objects, null)}
            {appliedOutcome.withheld.length > 0 && (
              <span className={styles.withheldNote}>
                部分属性因权限未展示：
                {buildWithheldLabelText(appliedOutcome.withheld, catalogLookup)}
              </span>
            )}
          </div>

          <details className={styles.receiptDetails}>
            <summary>行动记录 · {appliedOutcome.operationId}</summary>
            <dl className={styles.receiptGrid}>
              <dt>操作号</dt>
              <dd>{appliedOutcome.operationId}</dd>
              <dt>回执</dt>
              <dd>{appliedOutcome.receipt}</dd>
              <dt>行动记录</dt>
              <dd>
                <Link
                  to={buildActionReceiptPath(appliedOutcome.operationId, location.search)}
                  onClick={() => onOpenChange(false)}
                  style={{
                    color: 'var(--ui-accent)',
                    textDecoration: 'underline',
                    textUnderlineOffset: '2px',
                  }}
                >
                  查看行动记录
                </Link>
              </dd>
            </dl>
          </details>
        </div>
      )}
    </Dialog>
  );
}
