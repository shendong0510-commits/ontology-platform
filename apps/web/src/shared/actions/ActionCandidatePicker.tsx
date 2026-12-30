// 行动参数候选选择与批量预检组件：按授权目录起点与行动候选范围分页列举可见对象，支持单选、1–50 项批量预检并切回单项预检确认。
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type ActionBatchValidation,
  type ActionCandidateItem,
  type ActionScalar,
  type ActionValues,
  type CandidateOriginResolution,
  type CatalogDefinition,
  listActionCandidates,
  type ObjectKey,
  validateActionsBatch,
} from '../api/actionExecution';
import { lookupObjects, type ObjectCandidate } from '../api/objects';
import {
  ApiProblemError,
  isAbortOrStaleError,
  parseProblem,
  type RequestClient,
} from '../api/requests';
import { Button, ErrorNotice, GSearch, Input, StatusDot } from '../ui';
import {
  type ActionCatalogLookup,
  type ActionLaunchContext,
  buildCandidateDistinguishers,
  CANDIDATE_PAGE_SIZE,
  CHECK_STATUS_META,
  deriveSelectedObjectSubLabel,
  formatAppliedTimestamp,
  formatExecutionScalar,
  MAX_BATCH_VALIDATE_OPTIONS,
  type ParsedCatalogActionParam,
  type ParsedCatalogCondition,
  resolveCatalogObjectName,
  toFullCatalogPropertyId,
} from './actionExecutionModel';
import { ActionMetricsComparison } from './ActionMetricsComparison';
import styles from './ActionExecuteDialog.module.css';

export type CandidatePickerFooterMode = 'select' | 'batch' | 'results' | 'compare';

export interface CandidatePickPayload {
  readonly item: ActionCandidateItem;
  readonly distinguisher: string;
  readonly release: number;
  readonly dataSnapshot: string;
  /** 为 true 时选定后立即执行单项预检；为 false 时仅填入表单并收起候选区。 */
  readonly validateImmediately?: boolean;
}

export interface SelectedOriginObject {
  readonly key: ObjectKey;
  readonly title: string;
  readonly distinguisher?: string;
  readonly properties?: Readonly<Record<string, ActionScalar>>;
  readonly fromLaunch: boolean;
}

export interface CandidateBatchActionState {
  readonly mode: CandidatePickerFooterMode;
  readonly selectedCount: number;
  readonly loading: boolean;
  readonly ready: boolean;
  readonly run: (() => Promise<void>) | null;
}

export interface ActionCandidatePickerProps {
  readonly param: ParsedCatalogActionParam;
  readonly definition: CatalogDefinition;
  readonly params: readonly ParsedCatalogActionParam[];
  readonly conditions: readonly ParsedCatalogCondition[];
  readonly ontology: string;
  readonly businessTimezone: string | null;
  readonly scopeKey: string;
  readonly requestClient: RequestClient;
  readonly catalogLookup: ActionCatalogLookup;
  readonly originResolution: CandidateOriginResolution;
  readonly originLoading: boolean;
  readonly onRetryResolveOrigin: () => void;
  readonly launchContext?: ActionLaunchContext;
  readonly initialOrigin?: SelectedOriginObject | null;
  readonly onOriginChange?: (origin: SelectedOriginObject | null) => void;
  readonly buildCommonParameters: () =>
    | {
        readonly ok: true;
        readonly parameters: ActionValues;
        readonly explicitKeys: ReadonlySet<string>;
      }
    | { readonly ok: false; readonly errors: Record<string, string> };
  readonly comparisonParameters: ActionValues;
  readonly commonParamsVersion: number;
  readonly canCancel: boolean;
  readonly onCancel: () => void;
  readonly onSelectCandidate: (payload: CandidatePickPayload) => void;
  readonly onInvalidateSelection?: () => void;
  readonly onCommonParamErrors?: (errors: Record<string, string>) => void;
  readonly onBatchActionStateChange?: (state: CandidateBatchActionState) => void;
}

interface OriginPrereqState {
  readonly selectedKey?: ObjectKey;
  readonly selectedTitle?: string;
  readonly selectedDistinguisher?: string;
  readonly queryText: string;
  readonly loading: boolean;
  readonly candidates: readonly ObjectCandidate[];
  readonly searched: boolean;
  readonly error: string | null;
}

interface CachedCandidatePage {
  readonly items: readonly ActionCandidateItem[];
  readonly next?: string;
}

interface CandidateBaseRequest {
  readonly ontology: string;
  readonly action: string;
  readonly pageSize: number;
  readonly from?: ObjectKey;
  readonly release?: number;
  readonly dataSnapshot?: string;
}

interface FailedPageRetry {
  readonly targetPageIndex: number;
  readonly cursor: string;
}

interface PickerErrorState {
  readonly code: string;
  readonly message: string;
  readonly requestId?: string;
}

function emptyOriginPrereqState(): OriginPrereqState {
  return {
    queryText: '',
    loading: false,
    candidates: [],
    searched: false,
    error: null,
  };
}

/** 渲染声明了 candidates 的对象参数候选区：支持起点对象自动沿用或授权查找、候选游标分页、单选及 1–50 项批量预检。 */
export function ActionCandidatePicker({
  param,
  definition,
  params,
  conditions,
  ontology,
  businessTimezone,
  scopeKey,
  requestClient,
  catalogLookup,
  originResolution,
  originLoading,
  onRetryResolveOrigin,
  launchContext,
  initialOrigin,
  onOriginChange,
  buildCommonParameters,
  comparisonParameters,
  commonParamsVersion,
  canCancel,
  onCancel,
  onSelectCandidate,
  onInvalidateSelection,
  onCommonParamErrors,
  onBatchActionStateChange,
}: ActionCandidatePickerProps): ReactElement {
  const targetObjectType = param.objectType ?? '';
  const targetTypeName = resolveCatalogObjectName(catalogLookup, targetObjectType);
  const comparableGroup = definition.comparableGroup?.trim() || '';
  const needsOrigin = Boolean(param.candidateFromLink);
  const originStatus = originResolution.status;
  const resolvedOriginType =
    originResolution.status === 'resolved' ? originResolution.originObjectType : null;
  const originTypeName = resolvedOriginType
    ? resolveCatalogObjectName(catalogLookup, resolvedOriginType)
    : '起点对象';

  const contextSig = `${scopeKey}|${definition.id}|${param.apiName}|${resolvedOriginType ?? ''}|${
    launchContext ? `${launchContext.objectTypeApiName}:${String(launchContext.objectKey)}` : ''
  }`;

  // ── 起点对象选择状态（仅 candidates.from.link 时使用） ──
  const [selectedOrigin, setSelectedOrigin] = useState<SelectedOriginObject | null>(null);
  const [originQueryText, setOriginQueryText] = useState('');
  const [originSearchLoading, setOriginSearchLoading] = useState(false);
  const [originSearchCandidates, setOriginSearchCandidates] = useState<readonly ObjectCandidate[]>(
    [],
  );
  const [originSearched, setOriginSearched] = useState(false);
  const [originSearchHasMore, setOriginSearchHasMore] = useState(false);
  const [originSearchError, setOriginSearchError] = useState<string | null>(null);
  const [originPrereqs, setOriginPrereqs] = useState<Record<string, OriginPrereqState>>({});

  // ── 候选列表与游标分页状态 ──
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [candidatesError, setCandidatesError] = useState<PickerErrorState | null>(null);
  const [pageItems, setPageItems] = useState<readonly ActionCandidateItem[]>([]);
  const [totalCount, setTotalCount] = useState<number | undefined>(undefined);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [pageIndex, setPageIndex] = useState(0);
  const [pinnedSnapshot, setPinnedSnapshot] = useState<{
    readonly release: number;
    readonly dataSnapshot: string;
  } | null>(null);

  // ── 批量多选（严格保序，1–50 项）与批量预检结果 ──
  const [selectedOrder, setSelectedOrder] = useState<readonly string[]>([]);
  const [selectedByOptionKey, setSelectedByOptionKey] = useState<
    ReadonlyMap<string, ActionCandidateItem>
  >(() => new Map());
  const [selectedDistinguisherByKey, setSelectedDistinguisherByKey] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [batchLoading, setBatchLoading] = useState(false);
  const [batchError, setBatchError] = useState<PickerErrorState | null>(null);
  const [batchResult, setBatchResult] = useState<ActionBatchValidation | null>(null);
  const [batchExplicitKeys, setBatchExplicitKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [compareOpen, setCompareOpen] = useState(false);

  const originLookupAbortRef = useRef<AbortController | null>(null);
  const originLookupSeqRef = useRef(0);
  const prereqAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const prereqSeqsRef = useRef<Map<string, number>>(new Map());
  const candidatesAbortRef = useRef<AbortController | null>(null);
  const candidatesSeqRef = useRef(0);
  const pageBaseRequestRef = useRef<CandidateBaseRequest | null>(null);
  const pageCacheRef = useRef<Map<number, CachedCandidatePage>>(new Map());
  const failedPageRetryRef = useRef<FailedPageRetry | null>(null);
  const batchAbortRef = useRef<AbortController | null>(null);
  const batchSeqRef = useRef(0);
  const batchResultAnchorRef = useRef<HTMLDivElement | null>(null);
  const compareTriggerRef = useRef<HTMLButtonElement | null>(null);
  const candidateListRef = useRef<HTMLUListElement | null>(null);
  const prevCommonVersionRef = useRef(commonParamsVersion);
  const initialOriginRef = useRef<SelectedOriginObject | null | undefined>(initialOrigin);
  initialOriginRef.current = initialOrigin;
  const onOriginChangeRef = useRef(onOriginChange);
  onOriginChangeRef.current = onOriginChange;
  const onBatchActionStateChangeRef = useRef(onBatchActionStateChange);
  onBatchActionStateChangeRef.current = onBatchActionStateChange;

  const abortOriginLookups = useCallback(() => {
    originLookupSeqRef.current += 1;
    originLookupAbortRef.current?.abort();
    originLookupAbortRef.current = null;
    for (const [k, ctrl] of prereqAbortsRef.current.entries()) {
      prereqSeqsRef.current.set(k, (prereqSeqsRef.current.get(k) ?? 0) + 1);
      ctrl.abort();
    }
    prereqAbortsRef.current.clear();
  }, []);

  const invalidateBatchValidation = useCallback(() => {
    batchSeqRef.current += 1;
    batchAbortRef.current?.abort();
    batchAbortRef.current = null;
    setBatchLoading(false);
    setBatchError(null);
    setBatchResult(null);
  }, []);

  const abortCandidatesAndBatch = useCallback(() => {
    candidatesSeqRef.current += 1;
    candidatesAbortRef.current?.abort();
    candidatesAbortRef.current = null;
    setCandidatesLoading(false);
    invalidateBatchValidation();
  }, [invalidateBatchValidation]);

  const clearCandidateListState = useCallback(() => {
    abortCandidatesAndBatch();
    pageBaseRequestRef.current = null;
    pageCacheRef.current = new Map();
    failedPageRetryRef.current = null;
    setCompareOpen(false);
    setCandidatesError(null);
    setPageItems([]);
    setTotalCount(undefined);
    setNextCursor(undefined);
    setPageIndex(0);
    setPinnedSnapshot(null);
    setSelectedOrder([]);
    setSelectedByOptionKey(new Map());
    setSelectedDistinguisherByKey(new Map());
  }, [abortCandidatesAndBatch]);

  useEffect(() => {
    return () => {
      abortOriginLookups();
      abortCandidatesAndBatch();
      onBatchActionStateChangeRef.current?.({
        mode: 'select',
        selectedCount: 0,
        loading: false,
        ready: false,
        run: null,
      });
    };
  }, [abortOriginLookups, abortCandidatesAndBatch]);

  // 共用表单输入变化时立即废弃旧批量预检结果并中止在途批量请求
  useEffect(() => {
    if (prevCommonVersionRef.current === commonParamsVersion) {
      return;
    }
    prevCommonVersionRef.current = commonParamsVersion;
    invalidateBatchValidation();
  }, [commonParamsVersion, invalidateBatchValidation]);

  // 发起一次候选列表查询：首页记录原始请求体，续页严格复用同一请求体仅追加 cursor，避免游标验签失效
  const loadCandidatesPage = useCallback(
    async (opts: {
      readonly baseRequest: CandidateBaseRequest;
      readonly cursor?: string;
      readonly targetPageIndex: number;
      readonly resetSelection: boolean;
    }): Promise<void> => {
      if (!ontology) {
        return;
      }

      candidatesAbortRef.current?.abort();
      const ctrl = new AbortController();
      candidatesAbortRef.current = ctrl;
      const seq = ++candidatesSeqRef.current;

      if (opts.resetSelection) {
        invalidateBatchValidation();
        setCompareOpen(false);
        pageBaseRequestRef.current = null;
        pageCacheRef.current = new Map();
        failedPageRetryRef.current = null;
        setSelectedOrder([]);
        setSelectedByOptionKey(new Map());
        setSelectedDistinguisherByKey(new Map());
        setPinnedSnapshot(null);
        setTotalCount(undefined);
      }

      setCandidatesLoading(true);
      setCandidatesError(null);

      try {
        const res = await listActionCandidates(
          requestClient,
          opts.cursor ? { ...opts.baseRequest, cursor: opts.cursor } : opts.baseRequest,
          ctrl.signal,
        );

        if (ctrl.signal.aborted || seq !== candidatesSeqRef.current) {
          return;
        }

        if (opts.targetPageIndex === 0) {
          pageBaseRequestRef.current = opts.baseRequest;
          pageCacheRef.current = new Map([[0, { items: res.items, next: res.next }]]);
        } else {
          pageCacheRef.current.set(opts.targetPageIndex, {
            items: res.items,
            next: res.next,
          });
        }
        failedPageRetryRef.current = null;

        setPageItems(res.items);
        setNextCursor(res.next);
        setPageIndex(opts.targetPageIndex);
        setPinnedSnapshot({
          release: res.release,
          dataSnapshot: res.dataSnapshot,
        });
        if (res.total !== undefined) {
          setTotalCount(res.total);
        }
      } catch (err) {
        if (ctrl.signal.aborted || seq !== candidatesSeqRef.current || isAbortOrStaleError(err)) {
          return;
        }
        const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
        const requiresFreshReload =
          problem.code === 'snapshot_expired' || problem.code === 'invalid_cursor';
        failedPageRetryRef.current =
          !requiresFreshReload && opts.cursor && opts.targetPageIndex > 0
            ? { targetPageIndex: opts.targetPageIndex, cursor: opts.cursor }
            : null;
        setCandidatesError({
          code: problem.code,
          message: problem.detail || problem.title || '读取候选列表失败。',
          requestId: problem.requestId ?? undefined,
        });
        if (opts.resetSelection) {
          setPageItems([]);
          setNextCursor(undefined);
          setPageIndex(0);
          setPinnedSnapshot(null);
        }
      } finally {
        if (seq === candidatesSeqRef.current) {
          setCandidatesLoading(false);
        }
      }
    },
    [invalidateBatchValidation, ontology, requestClient],
  );

  // 上下文、起点类型或作用域变化时彻底重置，并在可确定起点或无需起点时自动拉取首页候选
  useEffect(() => {
    abortOriginLookups();
    clearCandidateListState();
    setOriginQueryText('');
    setOriginSearchLoading(false);
    setOriginSearchCandidates([]);
    setOriginSearched(false);
    setOriginSearchHasMore(false);
    setOriginSearchError(null);
    setOriginPrereqs({});

    if (!needsOrigin) {
      setSelectedOrigin(null);
      void loadCandidatesPage({
        baseRequest: {
          ontology,
          action: definition.id,
          pageSize: CANDIDATE_PAGE_SIZE,
        },
        targetPageIndex: 0,
        resetSelection: true,
      });
      return;
    }

    if (originStatus !== 'resolved' || !resolvedOriginType) {
      setSelectedOrigin(null);
      return;
    }

    if (launchContext && launchContext.objectTypeApiName === resolvedOriginType) {
      const autoOrigin: SelectedOriginObject = {
        key: launchContext.objectKey,
        title: launchContext.objectTitle,
        properties: launchContext.objectProperties,
        fromLaunch: true,
      };
      setSelectedOrigin(autoOrigin);
      void loadCandidatesPage({
        baseRequest: {
          ontology,
          action: definition.id,
          pageSize: CANDIDATE_PAGE_SIZE,
          from: autoOrigin.key,
          ...(launchContext.release !== undefined ? { release: launchContext.release } : {}),
          ...(launchContext.dataSnapshot ? { dataSnapshot: launchContext.dataSnapshot } : {}),
        },
        targetPageIndex: 0,
        resetSelection: true,
      });
      return;
    }

    const remembered = initialOriginRef.current;
    if (remembered) {
      setSelectedOrigin(remembered);
      void loadCandidatesPage({
        baseRequest: {
          ontology,
          action: definition.id,
          pageSize: CANDIDATE_PAGE_SIZE,
          from: remembered.key,
        },
        targetPageIndex: 0,
        resetSelection: true,
      });
      return;
    }

    setSelectedOrigin(null);
  }, [
    abortOriginLookups,
    clearCandidateListState,
    contextSig,
    definition.id,
    launchContext,
    loadCandidatesPage,
    needsOrigin,
    ontology,
    originStatus,
    resolvedOriginType,
  ]);

  const pageDistinguishers = useMemo(
    () =>
      buildCandidateDistinguishers(pageItems, targetObjectType, catalogLookup, {
        includeKeyFallback: false,
      }),
    [catalogLookup, pageItems, targetObjectType],
  );

  const originObjDef = resolvedOriginType
    ? catalogLookup.objectTypes.get(resolvedOriginType)
    : undefined;
  const originLookupRequires = originObjDef?.lookupRequires ?? [];

  const originSearchDistinguishers = useMemo(
    () =>
      resolvedOriginType
        ? buildCandidateDistinguishers(originSearchCandidates, resolvedOriginType, catalogLookup)
        : new Map<string, string>(),
    [catalogLookup, originSearchCandidates, resolvedOriginType],
  );

  const condById = useMemo(() => {
    const map = new Map<string, ParsedCatalogCondition>();
    for (const cond of conditions) {
      map.set(cond.id, cond);
    }
    return map;
  }, [conditions]);

  // 严格按勾选顺序映射选中的原始候选行，供批量区分摘要与按需指标比较共用
  const orderedSelectedOptions = useMemo<readonly ActionCandidateItem[]>(() => {
    const ordered: ActionCandidateItem[] = [];
    for (const optKey of selectedOrder) {
      const found = selectedByOptionKey.get(optKey);
      if (found) {
        ordered.push(found);
      }
    }
    return ordered;
  }, [selectedByOptionKey, selectedOrder]);

  // 针对批量已选候选项按最新目录计算区分摘要，确保跨页同名项与异步加载后的中文属性名均准确呈现
  const selectedBatchDistinguishers = useMemo(() => {
    const rawMap = buildCandidateDistinguishers(
      orderedSelectedOptions,
      targetObjectType,
      catalogLookup,
      {
        includeKeyFallback: false,
      },
    );
    const byOptionKey = new Map<string, string>();
    for (let i = 0; i < orderedSelectedOptions.length; i += 1) {
      const item = orderedSelectedOptions[i];
      if (!item) {
        continue;
      }
      const dist = rawMap.get(`${String(item.key)}::${i}`) ?? '';
      if (dist) {
        byOptionKey.set(item.optionKey, dist);
      }
    }
    return byOptionKey;
  }, [catalogLookup, orderedSelectedOptions, targetObjectType]);

  // ── 起点前置条件对象查找 ──
  const handleSearchOriginPrereq = async (
    role: string,
    prereqObjectType: string,
  ): Promise<void> => {
    const prereq = originPrereqs[role] ?? emptyOriginPrereqState();
    const text = prereq.queryText.trim();
    if (!text) {
      setOriginPrereqs((prev) => ({
        ...prev,
        [role]: { ...(prev[role] ?? emptyOriginPrereqState()), error: '请输入名称或编码再查找。' },
      }));
      return;
    }

    prereqAbortsRef.current.get(role)?.abort();
    const ctrl = new AbortController();
    prereqAbortsRef.current.set(role, ctrl);
    const nextSeq = (prereqSeqsRef.current.get(role) ?? 0) + 1;
    prereqSeqsRef.current.set(role, nextSeq);

    setOriginPrereqs((prev) => ({
      ...prev,
      [role]: { ...(prev[role] ?? emptyOriginPrereqState()), loading: true, error: null },
    }));

    try {
      const res = await lookupObjects(
        requestClient,
        {
          ontology,
          objectType: prereqObjectType,
          text,
          constraints: {},
          pageSize: 8,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted || prereqSeqsRef.current.get(role) !== nextSeq) {
        return;
      }
      setOriginPrereqs((prev) => ({
        ...prev,
        [role]: {
          ...(prev[role] ?? emptyOriginPrereqState()),
          loading: false,
          candidates: res.items,
          searched: true,
          error: null,
        },
      }));
    } catch (err) {
      if (isAbortOrStaleError(err) || prereqSeqsRef.current.get(role) !== nextSeq) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setOriginPrereqs((prev) => ({
        ...prev,
        [role]: {
          ...(prev[role] ?? emptyOriginPrereqState()),
          loading: false,
          candidates: [],
          searched: true,
          error: problem.detail || problem.title,
        },
      }));
    } finally {
      if (prereqAbortsRef.current.get(role) === ctrl) {
        prereqAbortsRef.current.delete(role);
      }
    }
  };

  // ── 起点对象查找（仅查授权目录推导出的起点类型，绝不放开宽查目标对象） ──
  const handleSearchOrigin = async (): Promise<void> => {
    if (!resolvedOriginType) {
      return;
    }
    const text = originQueryText.trim();
    if (!text) {
      setOriginSearchError('请输入名称或编码再查找。');
      return;
    }

    const constraints: Record<string, ObjectKey> = {};
    const missingNames: string[] = [];
    for (const req of originLookupRequires) {
      const selectedKey = originPrereqs[req.role]?.selectedKey;
      if (selectedKey === undefined) {
        missingNames.push(resolveCatalogObjectName(catalogLookup, req.objectType));
      } else {
        constraints[req.role] = selectedKey;
      }
    }
    if (missingNames.length > 0) {
      setOriginSearchError(`请先选择${missingNames.join('、')}。`);
      return;
    }

    originLookupAbortRef.current?.abort();
    const ctrl = new AbortController();
    originLookupAbortRef.current = ctrl;
    const nextSeq = ++originLookupSeqRef.current;

    setOriginSearchLoading(true);
    setOriginSearchError(null);

    try {
      const res = await lookupObjects(
        requestClient,
        {
          ontology,
          objectType: resolvedOriginType,
          text,
          constraints,
          pageSize: 10,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted || nextSeq !== originLookupSeqRef.current) {
        return;
      }
      setOriginSearchCandidates(res.items);
      setOriginSearched(true);
      setOriginSearchHasMore(Boolean(res.next));
      setOriginSearchError(null);
    } catch (err) {
      if (isAbortOrStaleError(err) || nextSeq !== originLookupSeqRef.current) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setOriginSearchCandidates([]);
      setOriginSearched(true);
      setOriginSearchHasMore(false);
      setOriginSearchError(problem.detail || problem.title);
    } finally {
      if (originLookupAbortRef.current === ctrl) {
        originLookupAbortRef.current = null;
      }
      if (nextSeq === originLookupSeqRef.current) {
        setOriginSearchLoading(false);
      }
    }
  };

  const handleChooseOrigin = (candidate: ObjectCandidate, distinguisher: string): void => {
    abortOriginLookups();
    const nextOrigin: SelectedOriginObject = {
      key: candidate.key,
      title: candidate.title || String(candidate.key),
      distinguisher: distinguisher || undefined,
      properties: candidate.properties,
      fromLaunch: false,
    };
    setSelectedOrigin(nextOrigin);
    setOriginSearchCandidates([]);
    setOriginSearched(false);
    setOriginSearchError(null);
    onOriginChangeRef.current?.(nextOrigin);
    onInvalidateSelection?.();
    void loadCandidatesPage({
      baseRequest: {
        ontology,
        action: definition.id,
        pageSize: CANDIDATE_PAGE_SIZE,
        from: nextOrigin.key,
      },
      targetPageIndex: 0,
      resetSelection: true,
    });
  };

  const handleChangeOrigin = (): void => {
    abortOriginLookups();
    clearCandidateListState();
    setSelectedOrigin(null);
    setOriginSearchError(null);
    onOriginChangeRef.current?.(null);
    onInvalidateSelection?.();
  };

  const handleReloadFreshCandidates = (): void => {
    onInvalidateSelection?.();
    void loadCandidatesPage({
      baseRequest: {
        ontology,
        action: definition.id,
        pageSize: CANDIDATE_PAGE_SIZE,
        ...(selectedOrigin ? { from: selectedOrigin.key } : {}),
      },
      targetPageIndex: 0,
      resetSelection: true,
    });
  };

  const handleNextPage = (): void => {
    if (!nextCursor || candidatesLoading) {
      return;
    }
    const targetIdx = pageIndex + 1;
    const cached = pageCacheRef.current.get(targetIdx);
    if (cached) {
      failedPageRetryRef.current = null;
      setCandidatesError(null);
      setPageItems(cached.items);
      setNextCursor(cached.next);
      setPageIndex(targetIdx);
      return;
    }
    const baseRequest = pageBaseRequestRef.current;
    if (!baseRequest) {
      return;
    }
    void loadCandidatesPage({
      baseRequest,
      cursor: nextCursor,
      targetPageIndex: targetIdx,
      resetSelection: false,
    });
  };

  const handlePrevPage = (): void => {
    if (pageIndex <= 0 || candidatesLoading) {
      return;
    }
    const targetIdx = pageIndex - 1;
    const cached = pageCacheRef.current.get(targetIdx);
    if (cached) {
      failedPageRetryRef.current = null;
      setCandidatesError(null);
      setPageItems(cached.items);
      setNextCursor(cached.next);
      setPageIndex(targetIdx);
      return;
    }
    handleReloadFreshCandidates();
  };

  const handleRetryCandidatesError = (): void => {
    const failedPage = failedPageRetryRef.current;
    const baseRequest = pageBaseRequestRef.current;
    if (failedPage && baseRequest) {
      void loadCandidatesPage({
        baseRequest,
        cursor: failedPage.cursor,
        targetPageIndex: failedPage.targetPageIndex,
        resetSelection: false,
      });
      return;
    }
    handleReloadFreshCandidates();
  };

  const handleToggleOption = (item: ActionCandidateItem, distinguisher: string): void => {
    const alreadySelected = selectedOrder.includes(item.optionKey);
    if (!alreadySelected && selectedOrder.length >= MAX_BATCH_VALIDATE_OPTIONS) {
      return;
    }
    invalidateBatchValidation();
    setCompareOpen(false);

    if (alreadySelected) {
      setSelectedOrder((prev) => prev.filter((k) => k !== item.optionKey));
      setSelectedByOptionKey((prevMap) => {
        const nextMap = new Map(prevMap);
        nextMap.delete(item.optionKey);
        return nextMap;
      });
      setSelectedDistinguisherByKey((prevDist) => {
        const nextDist = new Map(prevDist);
        nextDist.delete(item.optionKey);
        return nextDist;
      });
      return;
    }

    setSelectedOrder((prev) =>
      prev.includes(item.optionKey) || prev.length >= MAX_BATCH_VALIDATE_OPTIONS
        ? prev
        : [...prev, item.optionKey],
    );
    setSelectedByOptionKey((prevMap) => {
      const nextMap = new Map(prevMap);
      nextMap.set(item.optionKey, item);
      return nextMap;
    });
    setSelectedDistinguisherByKey((prevDist) => {
      const nextDist = new Map(prevDist);
      if (distinguisher) {
        nextDist.set(item.optionKey, distinguisher);
      }
      return nextDist;
    });
  };

  const handleClearBatchSelection = (): void => {
    invalidateBatchValidation();
    setCompareOpen(false);
    setSelectedOrder([]);
    setSelectedByOptionKey(new Map());
    setSelectedDistinguisherByKey(new Map());
  };

  const handleCloseCompare = (): void => {
    setCompareOpen(false);
    window.requestAnimationFrame(() => {
      compareTriggerRef.current?.focus();
    });
  };

  const handleEditBatchSelection = (): void => {
    invalidateBatchValidation();
    window.requestAnimationFrame(() => {
      const target =
        candidateListRef.current?.querySelector<HTMLInputElement>('input[type="checkbox"]:checked') ??
        candidateListRef.current?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      target?.focus();
    });
  };

  const handleRunBatchValidate = async (): Promise<void> => {
    if (!pinnedSnapshot || selectedOrder.length === 0 || batchLoading) {
      return;
    }

    const built = buildCommonParameters();
    if (!built.ok) {
      onCommonParamErrors?.(built.errors);
      return;
    }

    batchAbortRef.current?.abort();
    const ctrl = new AbortController();
    batchAbortRef.current = ctrl;
    const seq = ++batchSeqRef.current;

    setBatchLoading(true);
    setBatchError(null);
    setBatchResult(null);
    setBatchExplicitKeys(built.explicitKeys);

    try {
      const res = await validateActionsBatch(
        requestClient,
        {
          ontology,
          action: definition.id,
          optionKeys: [...selectedOrder],
          release: pinnedSnapshot.release,
          dataSnapshot: pinnedSnapshot.dataSnapshot,
          ...(selectedOrigin ? { from: selectedOrigin.key } : {}),
          ...(Object.keys(built.parameters).length > 0 ? { parameters: built.parameters } : {}),
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted || seq !== batchSeqRef.current) {
        return;
      }
      setBatchResult(res);
      window.requestAnimationFrame(() => {
        batchResultAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    } catch (err) {
      if (ctrl.signal.aborted || seq !== batchSeqRef.current || isAbortOrStaleError(err)) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setBatchError({
        code: problem.code,
        message: problem.detail || problem.title || '批量预检失败，请重试。',
        requestId: problem.requestId ?? undefined,
      });
    } finally {
      if (seq === batchSeqRef.current) {
        setBatchLoading(false);
      }
    }
  };

  const handleRunBatchValidateRef = useRef(handleRunBatchValidate);
  handleRunBatchValidateRef.current = handleRunBatchValidate;
  const triggerBatchValidate = useCallback(
    () => handleRunBatchValidateRef.current(),
    [],
  );

  const canCompare = Boolean(
    comparableGroup && pinnedSnapshot && orderedSelectedOptions.length > 0,
  );
  const isShowingCompare = compareOpen && canCompare;
  const isShowingBatchResults =
    !isShowingCompare && Boolean(batchResult && batchResult.items.length > 0);
  const footerMode: CandidatePickerFooterMode = isShowingCompare
    ? 'compare'
    : isShowingBatchResults
      ? 'results'
      : selectedOrder.length > 0
        ? 'batch'
        : 'select';

  // 将当前视图模式与批量预检状态同步给弹窗底栏，确保任何时刻只出现唯一明确主操作，比较或已有结果时不显示竞争按钮
  useEffect(() => {
    onBatchActionStateChangeRef.current?.({
      mode: footerMode,
      selectedCount: selectedOrder.length,
      loading: batchLoading,
      ready: Boolean(pinnedSnapshot) && selectedOrder.length > 0 && !batchLoading,
      run: footerMode === 'batch' ? triggerBatchValidate : null,
    });
  }, [batchLoading, footerMode, pinnedSnapshot, selectedOrder.length, triggerBatchValidate]);

  const formatFilledParamValue = (p: ParsedCatalogActionParam, val: ActionScalar): string => {
    if (p.oneOf && typeof val === 'string') {
      const matched = p.oneOf.find((o) => o.value === val);
      if (matched?.label) {
        return matched.label;
      }
    }
    const baseType =
      p.baseType ??
      (p.property
        ? catalogLookup.propertyBaseTypes.get(
            toFullCatalogPropertyId(p.property, definition.objectType),
          )
        : undefined);
    if (baseType === 'timestamp' && typeof val === 'string') {
      return formatAppliedTimestamp(val, businessTimezone);
    }
    const text = formatExecutionScalar(val);
    return p.unit ? `${text} ${p.unit}` : text;
  };

  const renderOriginSelector = (): ReactElement | null => {
    if (!needsOrigin) {
      return null;
    }

    if (originLoading) {
      return <span className={styles.lookupNote}>正在解析候选范围…</span>;
    }

    if (originResolution.status === 'unavailable' || originResolution.status === 'ambiguous') {
      return (
        <ErrorNotice
          message={originResolution.reason}
          action={
            <Button
              type="button"
              size="sm"
              kind="secondary"
              onClick={(e) => {
                e.preventDefault();
                onRetryResolveOrigin();
              }}
            >
              重试
            </Button>
          }
        />
      );
    }

    if (originResolution.status !== 'resolved' || !resolvedOriginType) {
      return null;
    }

    if (selectedOrigin) {
      const subText =
        selectedOrigin.distinguisher ||
        deriveSelectedObjectSubLabel(
          selectedOrigin.properties,
          selectedOrigin.title,
          resolvedOriginType,
          catalogLookup,
        );
      return (
        <div className={styles.candidateOriginBar} data-testid="action-candidate-origin-selected">
          <span className={styles.selectedChipMain}>
            <span className={styles.fieldMeta}>{originTypeName}</span>
            <span className={styles.selectedChipTitle}>{selectedOrigin.title}</span>
            {subText && <span className={styles.selectedChipSub}>{subText}</span>}
          </span>
          <button
            type="button"
            className={styles.inlineActionBtn}
            data-testid="action-candidate-origin-change"
            onClick={(e) => {
              e.preventDefault();
              handleChangeOrigin();
            }}
          >
            更换
          </button>
        </div>
      );
    }

    return (
      <div className={styles.prereqBlock} data-testid="action-candidate-origin-picker">
        <span className={styles.prereqLabel}>先选择{originTypeName}</span>

        {originLookupRequires.map((req) => {
          const prereqName = resolveCatalogObjectName(catalogLookup, req.objectType);
          const prereqState = originPrereqs[req.role] ?? emptyOriginPrereqState();
          const prereqDists = buildCandidateDistinguishers(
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
                      setOriginSearchCandidates([]);
                      setOriginSearched(false);
                      setOriginPrereqs((prev) => ({
                        ...prev,
                        [req.role]: {
                          ...emptyOriginPrereqState(),
                          queryText: prereqState.queryText,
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
                        setOriginPrereqs((prev) => ({
                          ...prev,
                          [req.role]: {
                            ...(prev[req.role] ?? emptyOriginPrereqState()),
                            queryText: val,
                            error: null,
                          },
                        }));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleSearchOriginPrereq(req.role, req.objectType);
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
                        void handleSearchOriginPrereq(req.role, req.objectType);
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
                      {prereqState.candidates.map((cand, idx) => {
                        const dist = prereqDists.get(`${String(cand.key)}::${idx}`) ?? '';
                        return (
                          <li key={`${String(cand.key)}-${idx}`}>
                            <button
                              type="button"
                              className={styles.candidateBtn}
                              onClick={(e) => {
                                e.preventDefault();
                                setOriginSearchError(null);
                                setOriginPrereqs((prev) => ({
                                  ...prev,
                                  [req.role]: {
                                    ...emptyOriginPrereqState(),
                                    selectedKey: cand.key,
                                    selectedTitle: cand.title || String(cand.key),
                                    selectedDistinguisher: dist || undefined,
                                  },
                                }));
                              }}
                            >
                              <span className={styles.candidateTitle}>
                                {cand.title || String(cand.key)}
                              </span>
                              {dist && <span className={styles.candidateSummary}>{dist}</span>}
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
            value={originQueryText}
            placeholder={`搜索${originTypeName}名称或编码`}
            leadingIcon={GSearch}
            data-testid="action-candidate-origin-input"
            onChange={(e) => {
              setOriginQueryText(e.target.value);
              setOriginSearchError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleSearchOrigin();
              }
            }}
          />
          <Button
            type="button"
            size="sm"
            kind="secondary"
            loading={originSearchLoading}
            data-testid="action-candidate-origin-search-btn"
            onClick={(e) => {
              e.preventDefault();
              void handleSearchOrigin();
            }}
          >
            查找
          </Button>
          {canCancel && (
            <Button
              type="button"
              size="sm"
              kind="ghost"
              onClick={(e) => {
                e.preventDefault();
                onCancel();
              }}
            >
              取消
            </Button>
          )}
        </div>

        {originSearchError && <span className={styles.fieldError}>{originSearchError}</span>}

        {originSearchCandidates.length > 0 && (
          <ul className={styles.candidateList}>
            {originSearchCandidates.map((cand, idx) => {
              const dist = originSearchDistinguishers.get(`${String(cand.key)}::${idx}`) ?? '';
              return (
                <li key={`${String(cand.key)}-${idx}`}>
                  <button
                    type="button"
                    className={styles.candidateBtn}
                    data-testid={`action-candidate-origin-option-${String(cand.key)}`}
                    onClick={(e) => {
                      e.preventDefault();
                      handleChooseOrigin(cand, dist);
                    }}
                  >
                    <span className={styles.candidateTitle}>{cand.title || String(cand.key)}</span>
                    {dist && <span className={styles.candidateSummary}>{dist}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {originSearched && !originSearchLoading && !originSearchError && (
          <>
            {originSearchCandidates.length === 0 ? (
              <span className={styles.lookupNote}>未找到匹配的{originTypeName}</span>
            ) : originSearchHasMore ? (
              <span className={styles.lookupNote}>
                匹配结果较多，可补充更具体的名称或编码
              </span>
            ) : null}
          </>
        )}
      </div>
    );
  };

  const canShowCandidates = !needsOrigin || (originResolution.status === 'resolved' && Boolean(selectedOrigin));
  const hasPrevPage = pageIndex > 0;
  const hasNextPage = Boolean(nextCursor);
  const selectedCount = selectedOrder.length;

  return (
    <div className={styles.lookupBox} data-testid={`action-candidate-picker-${param.apiName}`}>
      {renderOriginSelector()}

      {canShowCandidates && (
        <>
          {isShowingCompare && pinnedSnapshot ? (
            <ActionMetricsComparison
              ontology={ontology}
              action={definition.id}
              group={comparableGroup}
              release={pinnedSnapshot.release}
              dataSnapshot={pinnedSnapshot.dataSnapshot}
              parameter={param.apiName}
              from={selectedOrigin?.key}
              options={orderedSelectedOptions}
              parameters={comparisonParameters}
              onClose={handleCloseCompare}
            />
          ) : isShowingBatchResults && batchResult ? (
            <div
              ref={batchResultAnchorRef}
              className={styles.batchResultView}
              data-testid="action-batch-results"
            >
              <div className={styles.candidateToolbar}>
                <span className={styles.candidateToolbarMeta}>
                  已选 {batchResult.items.length} 项 · 批量预检结果
                </span>
                <div className={styles.candidateToolbarActions}>
                  {canCompare && (
                    <Button
                      ref={compareTriggerRef}
                      type="button"
                      size="sm"
                      kind="secondary"
                      data-testid="action-candidate-compare"
                      onClick={(e) => {
                        e.preventDefault();
                        setCompareOpen(true);
                      }}
                    >
                      比较
                    </Button>
                  )}
                  <button
                    type="button"
                    className={styles.inlineActionBtn}
                    data-testid="action-batch-edit-selection"
                    onClick={(e) => {
                      e.preventDefault();
                      handleEditBatchSelection();
                    }}
                  >
                    修改选择
                  </button>
                  {canCancel && (
                    <Button
                      type="button"
                      size="sm"
                      kind="ghost"
                      onClick={(e) => {
                        e.preventDefault();
                        onCancel();
                      }}
                    >
                      取消
                    </Button>
                  )}
                </div>
              </div>

              <ul className={styles.batchResultList}>
                {batchResult.items.map((item, idx) => {
                  const statusMeta = CHECK_STATUS_META[item.status] ?? {
                    label: item.status,
                    tone: 'idle' as const,
                  };
                  const cand =
                    selectedByOptionKey.get(item.optionKey) ??
                    pageItems.find((entry) => entry.optionKey === item.optionKey);
                  const candDist =
                    selectedBatchDistinguishers.get(item.optionKey) ??
                    selectedDistinguisherByKey.get(item.optionKey) ??
                    '';
                  const candTitle = cand?.title.trim() || targetTypeName;

                  // 展示服务端为该候选补齐的非候选参数值（排除用户手填的共用项以减少重复）
                  const filledPairs: string[] = [];
                  for (const otherParam of params) {
                    if (otherParam.apiName === param.apiName) {
                      continue;
                    }
                    if (batchExplicitKeys.has(otherParam.apiName)) {
                      continue;
                    }
                    if (
                      Object.prototype.hasOwnProperty.call(item.parameters, otherParam.apiName)
                    ) {
                      const val = item.parameters[otherParam.apiName];
                      if (val !== undefined) {
                        filledPairs.push(
                          `${otherParam.name}：${formatFilledParamValue(otherParam, val)}`,
                        );
                      }
                    }
                  }

                  const reasons: string[] = [];
                  const pushUnique = (msg: string | undefined): void => {
                    const trimmed = msg?.trim();
                    if (trimmed && !reasons.includes(trimmed)) {
                      reasons.push(trimmed);
                    }
                  };

                  for (const pe of item.parameterErrors) {
                    const pName =
                      params.find((p) => p.apiName === pe.parameter)?.name ?? pe.parameter;
                    pushUnique(`${pName}：${pe.message}`);
                  }
                  for (const cond of item.conditions) {
                    if (cond.status === 'failed') {
                      const fallback = condById.get(cond.id)?.message;
                      pushUnique(cond.message || fallback);
                    } else if (cond.status === 'unknown') {
                      pushUnique(cond.reason);
                    }
                  }
                  pushUnique(item.reason);

                  if (reasons.length === 0) {
                    if (item.status === 'not_applicable') {
                      reasons.push('不在当前候选范围内。');
                    } else if (item.status === 'unknown') {
                      reasons.push('当前无法核验该候选。');
                    }
                  }

                  const canPickForSingle = item.status === 'met' && Boolean(cand);

                  return (
                    <li
                      key={`${item.optionKey}-${idx}`}
                      className={styles.batchResultItem}
                      data-testid={`action-batch-result-${idx}`}
                      data-status={item.status}
                    >
                      <div className={styles.batchResultTop}>
                        <div className={styles.batchResultIdentity}>
                          <StatusDot tone={statusMeta.tone} label={statusMeta.label} />
                          <span className={styles.candidateTitle}>{candTitle}</span>
                          {candDist && <span className={styles.candidateSummary}>{candDist}</span>}
                        </div>
                        {canPickForSingle && cand && (
                          <Button
                            type="button"
                            size="sm"
                            kind="secondary"
                            data-testid={`action-batch-pick-${idx}`}
                            onClick={(e) => {
                              e.preventDefault();
                              onSelectCandidate({
                                item: cand,
                                distinguisher: candDist,
                                release: batchResult.release,
                                dataSnapshot: batchResult.dataSnapshot,
                                validateImmediately: true,
                              });
                            }}
                          >
                            选用并预检
                          </Button>
                        )}
                      </div>

                      {filledPairs.length > 0 && (
                        <div className={styles.batchFilledValues}>{filledPairs.join(' · ')}</div>
                      )}

                      {reasons.length > 0 && (
                        <div
                          className={
                            item.status === 'failed'
                              ? styles.batchReasonBad
                              : styles.batchReasonMuted
                          }
                        >
                          {reasons.join(' ')}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <>
              <div className={styles.candidateToolbar}>
                <span className={styles.candidateToolbarMeta}>
                  {candidatesLoading && pageItems.length === 0
                    ? `正在加载可选${targetTypeName}…`
                    : totalCount !== undefined
                      ? `共 ${totalCount} 项`
                      : `本页 ${pageItems.length} 项`}
                  {selectedCount > 0 && ` · 已选 ${selectedCount} 项`}
                  {selectedCount >= MAX_BATCH_VALIDATE_OPTIONS && '（已达 50 项上限）'}
                </span>
                <div className={styles.candidateToolbarActions}>
                  {canCompare && (
                    <Button
                      ref={compareTriggerRef}
                      type="button"
                      size="sm"
                      kind="secondary"
                      disabled={batchLoading}
                      data-testid="action-candidate-compare"
                      onClick={(e) => {
                        e.preventDefault();
                        setCompareOpen(true);
                      }}
                    >
                      比较
                    </Button>
                  )}
                  {selectedCount > 0 && (
                    <button
                      type="button"
                      className={styles.inlineActionBtn}
                      onClick={(e) => {
                        e.preventDefault();
                        handleClearBatchSelection();
                      }}
                    >
                      清空选择
                    </button>
                  )}
                  {canCancel && (
                    <Button
                      type="button"
                      size="sm"
                      kind="ghost"
                      onClick={(e) => {
                        e.preventDefault();
                        onCancel();
                      }}
                    >
                      取消
                    </Button>
                  )}
                </div>
              </div>

              {candidatesError && (
                <ErrorNotice
                  message={candidatesError.message}
                  requestId={candidatesError.requestId}
                  action={
                    <Button
                      type="button"
                      size="sm"
                      kind="secondary"
                      onClick={(e) => {
                        e.preventDefault();
                        handleRetryCandidatesError();
                      }}
                    >
                      {candidatesError.code === 'snapshot_expired' ||
                      candidatesError.code === 'invalid_cursor'
                        ? '按最新数据重读'
                        : '重试'}
                    </Button>
                  }
                />
              )}

              {!candidatesError && !candidatesLoading && pageItems.length === 0 && (
                <span className={styles.lookupNote}>当前范围内没有可选的{targetTypeName}</span>
              )}

              {pageItems.length > 0 && (
                <ul
                  ref={candidateListRef}
                  className={styles.candidatePickerList}
                  data-testid="action-candidate-list"
                >
                  {pageItems.map((item, idx) => {
                    const dist = pageDistinguishers.get(`${String(item.key)}::${idx}`) ?? '';
                    const isChecked = selectedOrder.includes(item.optionKey);
                    const disableCheck = !isChecked && selectedCount >= MAX_BATCH_VALIDATE_OPTIONS;
                    const displayTitle = item.title.trim() || targetTypeName;

                    return (
                      <li key={item.optionKey} className={styles.candidateCheckRow}>
                        <label className={styles.candidateCheckboxWrap}>
                          <input
                            type="checkbox"
                            className={styles.candidateCheckbox}
                            checked={isChecked}
                            disabled={disableCheck || batchLoading}
                            aria-label={`选择 ${displayTitle}${dist ? ` ${dist}` : ''}`}
                            data-testid={`action-candidate-check-${String(item.key)}`}
                            onChange={() => handleToggleOption(item, dist)}
                          />
                        </label>
                        <button
                          type="button"
                          className={styles.candidateSelectMain}
                          disabled={!pinnedSnapshot || batchLoading}
                          data-testid={`action-candidate-item-${String(item.key)}`}
                          onClick={(e) => {
                            e.preventDefault();
                            if (!pinnedSnapshot) {
                              return;
                            }
                            onSelectCandidate({
                              item,
                              distinguisher: dist,
                              release: pinnedSnapshot.release,
                              dataSnapshot: pinnedSnapshot.dataSnapshot,
                              validateImmediately: false,
                            });
                          }}
                        >
                          <span className={styles.candidateRowTop}>
                            <span className={styles.candidateTitle}>{displayTitle}</span>
                          </span>
                          {dist && <span className={styles.candidateSummary}>{dist}</span>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              {(hasPrevPage || hasNextPage) && (
                <div className={styles.candidatePager} data-testid="action-candidate-pager">
                  <span className={styles.candidateToolbarMeta}>第 {pageIndex + 1} 页</span>
                  <div className={styles.candidateToolbarActions}>
                    <Button
                      type="button"
                      size="sm"
                      kind="secondary"
                      disabled={!hasPrevPage || candidatesLoading}
                      onClick={(e) => {
                        e.preventDefault();
                        handlePrevPage();
                      }}
                    >
                      上一页
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      kind="secondary"
                      disabled={!hasNextPage || candidatesLoading}
                      onClick={(e) => {
                        e.preventDefault();
                        handleNextPage();
                      }}
                    >
                      下一页
                    </Button>
                  </div>
                </div>
              )}

              {batchError && (
                <ErrorNotice
                  message={batchError.message}
                  requestId={batchError.requestId}
                  action={
                    batchError.code === 'snapshot_expired' ? (
                      <Button
                        type="button"
                        size="sm"
                        kind="secondary"
                        onClick={(e) => {
                          e.preventDefault();
                          handleReloadFreshCandidates();
                        }}
                      >
                        按最新数据重读
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        kind="secondary"
                        onClick={(e) => {
                          e.preventDefault();
                          void handleRunBatchValidate();
                        }}
                      >
                        重试
                      </Button>
                    )
                  }
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
