// 按名称或编码查找对象栏：内联于标题行，支持防抖实时检索、中文输入法保护、查找前提与紧凑浮层候选。
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  assertReadContext,
  type LookupResult,
  lookupObjects,
  type ObjectCandidate,
  type ObjectItem,
  type ObjectKey,
  type ObjectLookup,
  queryObjects,
} from '../../../shared/api/objects';
import { isAbortOrStaleError, type RequestClient } from '../../../shared/api/requests';
import {
  Button,
  cx,
  ErrorNotice,
  GSearch,
  IconChevronDown,
  IconClose,
  Input,
  Popover,
} from '../../../shared/ui';
import {
  type ClassifiedReadError,
  classifyReadError,
  formatPropertyValue,
  getWithheldPropertySet,
  indexValueIssues,
  type LookupPrerequisiteMeta,
  MATCH_KIND_LABELS,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
} from '../model/exploreQuery';
import {
  buildResultStatusSignature,
  type VisibleResultStatusSignature,
} from '../model/receiptReview';
import styles from '../ExplorePage.module.css';

export interface SelectedConstraintValue {
  key: ObjectKey;
  title: string;
}

export interface ObjectLookupBarProps {
  requestClient: RequestClient;
  ontology: string;
  meta: ResolvedObjectTypeMeta;
  selectedDetailKey: string | null;
  /** 同屏列表当前可见的状态签名；当隐藏属性集合一致时避免在候选区重复展示。 */
  visibleTableStatus?: VisibleResultStatusSignature | null;
  /** 读取依据弹窗开启时暂停外部点击与 Esc 自动收起，避免误关候选上下文。 */
  receiptDialogOpen?: boolean;
  /** 递增信号：打开详情或点选表格行时自然收起候选浮层。 */
  dismissSignal?: number;
  lookupInputRef?: RefObject<HTMLInputElement | null>;
  onSelectCandidate: (candidate: ObjectCandidate, result: LookupResult) => void;
  onOpenReceipt: (result: LookupResult) => void;
}

interface PrereqPickerProps {
  requestClient: RequestClient;
  ontology: string;
  release: number;
  prerequisite: LookupPrerequisiteMeta;
  displayLabel: string;
  selected: SelectedConstraintValue | null;
  allSelectedConstraints: Readonly<Record<string, SelectedConstraintValue>>;
  allPrerequisites: readonly LookupPrerequisiteMeta[];
  onSelect: (value: SelectedConstraintValue) => void;
  onClear: () => void;
}

/** 单个查找前提选择器：支持按名称/编码查找或浏览前提类型候选，禁止自动代选。 */
function PrerequisitePicker({
  requestClient,
  ontology,
  release,
  prerequisite,
  displayLabel,
  selected,
  allSelectedConstraints,
  allPrerequisites,
  onSelect,
  onClear,
}: PrereqPickerProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [queryText, setQueryText] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ClassifiedReadError | null>(null);
  const [mode, setMode] = useState<'browse' | 'lookup'>('browse');
  const [browseItems, setBrowseItems] = useState<ObjectItem[]>([]);
  const [browseNext, setBrowseNext] = useState<string | undefined>(undefined);
  const [lookupItems, setLookupItems] = useState<ObjectCandidate[]>([]);
  const [lookupStatus, setLookupStatus] = useState<'ok' | 'no_index' | null>(null);
  const [lookupNext, setLookupNext] = useState<string | undefined>(undefined);
  const [lastLookupReq, setLastLookupReq] = useState<ObjectLookup | null>(null);
  const browseSnapshot = useRef<string | undefined>(undefined);
  const lookupSnapshot = useRef<string | undefined>(undefined);

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const abortInFlight = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => () => abortInFlight(), [abortInFlight]);

  // 核对当前前提类型自身是否依赖尚未选定的前置角色
  const upstreamCheck = useMemo(() => {
    const missingNames: string[] = [];
    const upstreamConstraints: Record<string, ObjectKey> = {};
    for (const nested of prerequisite.nestedRequires) {
      const chosen = allSelectedConstraints[nested.role];
      if (!chosen) {
        const matched = allPrerequisites.find((item) => item.role === nested.role);
        missingNames.push(matched?.objectTypeName ?? nested.objectType);
      } else {
        upstreamConstraints[nested.role] = chosen.key;
      }
    }
    return { missingNames, upstreamConstraints };
  }, [prerequisite.nestedRequires, allSelectedConstraints, allPrerequisites]);

  const loadBrowsePage = useCallback(
    async (cursor?: string) => {
      abortInFlight();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqSeq = ++seqRef.current;

      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setError(null);
      }

      try {
        const res = await queryObjects(
          requestClient,
          {
            ontology,
            release,
            objectSet: { objectType: prerequisite.objectType },
            pageSize: 20,
            ...(cursor ? { cursor } : {}),
          },
          controller.signal,
        );
        if (controller.signal.aborted || reqSeq !== seqRef.current) {
          return;
        }
        if (cursor) assertReadContext({ dataSnapshot: browseSnapshot.current }, res);
        browseSnapshot.current = res.dataSnapshot;
        setMode('browse');
        setBrowseItems((prev) => (cursor ? [...prev, ...res.items] : res.items));
        setBrowseNext(res.next);
      } catch (err: unknown) {
        if (controller.signal.aborted || reqSeq !== seqRef.current || isAbortOrStaleError(err)) {
          return;
        }
        setError(classifyReadError(err));
      } finally {
        if (reqSeq === seqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [abortInFlight, ontology, prerequisite.objectType, release, requestClient],
  );

  const runLookup = useCallback(
    async (text: string, cursor?: string) => {
      const trimmed = text.trim();
      if (!trimmed) {
        if (prerequisite.nestedRequires.length === 0) {
          void loadBrowsePage();
        }
        return;
      }
      if (upstreamCheck.missingNames.length > 0) {
        return;
      }

      abortInFlight();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqSeq = ++seqRef.current;

      const baseReq: ObjectLookup =
        cursor && lastLookupReq
          ? lastLookupReq
          : {
              ontology,
              release,
              objectType: prerequisite.objectType,
              text: trimmed,
              constraints: upstreamCheck.upstreamConstraints,
              pageSize: 20,
            };

      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setError(null);
        setLookupStatus(null);
        setLastLookupReq(baseReq);
      }

      try {
        const res = await lookupObjects(
          requestClient,
          cursor ? { ...baseReq, cursor } : baseReq,
          controller.signal,
        );
        if (controller.signal.aborted || reqSeq !== seqRef.current) {
          return;
        }
        if (cursor) assertReadContext({ dataSnapshot: lookupSnapshot.current }, res);
        lookupSnapshot.current = res.dataSnapshot;
        setMode('lookup');
        setLookupStatus(res.status);
        setLookupItems((prev) => (cursor ? [...prev, ...res.items] : res.items));
        setLookupNext(res.next);
      } catch (err: unknown) {
        if (controller.signal.aborted || reqSeq !== seqRef.current || isAbortOrStaleError(err)) {
          return;
        }
        setError(classifyReadError(err));
      } finally {
        if (reqSeq === seqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [
      abortInFlight,
      lastLookupReq,
      loadBrowsePage,
      ontology,
      prerequisite.nestedRequires.length,
      prerequisite.objectType,
      release,
      requestClient,
      upstreamCheck,
    ],
  );

  function handleOpenChange(nextOpen: boolean): void {
    setOpen(nextOpen);
    if (!nextOpen) {
      abortInFlight();
      return;
    }
    setError(null);
    if (
      prerequisite.nestedRequires.length === 0 &&
      browseItems.length === 0 &&
      queryText.trim().length === 0
    ) {
      void loadBrowsePage();
    }
  }

  function handleSearchSubmit(event: FormEvent): void {
    event.preventDefault();
    event.stopPropagation();
    void runLookup(queryText);
  }

  function handleChoose(key: ObjectKey, title: string): void {
    onSelect({ key, title: title || objectKeyToString(key) });
    setOpen(false);
  }

  const triggerElement = selected ? (
    <button type="button" className={styles.prereqChipTrigger}>
      <span>
        {displayLabel}：{selected.title}
      </span>
      <IconChevronDown size={13} />
    </button>
  ) : (
    <button type="button" className={styles.prereqTrigger}>
      <span>选择{displayLabel}</span>
      <IconChevronDown size={13} />
    </button>
  );

  const popover = (
    <Popover
      open={open}
      onOpenChange={handleOpenChange}
      trigger={triggerElement}
      title={`选择${displayLabel}`}
      showClose
      closeLabel={`关闭${displayLabel}选择器`}
      className={styles.prereqPopover}
    >
      <div className={styles.prereqPopoverBody}>
        {upstreamCheck.missingNames.length > 0 ? (
          <div className={styles.inlineError}>
            请先选择前置条件：{upstreamCheck.missingNames.join('、')}
          </div>
        ) : (
          <>
            <form className={styles.prereqSearchRow} onSubmit={handleSearchSubmit}>
              <Input
                size="sm"
                leadingIcon={GSearch}
                placeholder={`按名称或编码找${displayLabel}`}
                aria-label={`按名称或编码查找${displayLabel}`}
                value={queryText}
                wrapperClassName={styles.typeSearchInput}
                onChange={(event) => setQueryText(event.target.value)}
              />
              <Button type="submit" kind="secondary" size="sm" loading={loading && mode === 'lookup'}>
                查找
              </Button>
            </form>

            {error && (
              <ErrorNotice
                message={error.message}
                requestId={error.requestId}
                action={
                  <Button
                    kind="secondary"
                    size="sm"
                    onClick={() => {
                      if (queryText.trim()) {
                        void runLookup(queryText);
                      } else if (prerequisite.nestedRequires.length === 0) {
                        void loadBrowsePage();
                      }
                    }}
                  >
                    重试
                  </Button>
                }
              />
            )}

            {loading ? (
              <div role="status" className={styles.lookupEmptyMeta}>
                正在加载候选…
              </div>
            ) : mode === 'lookup' ? (
              lookupStatus === 'no_index' ? (
                <div className={styles.lookupEmptyMeta}>
                  该类型暂无可用的名称或编码查找索引。
                  {prerequisite.nestedRequires.length === 0 && (
                    <>
                      {' '}
                      <Button
                        kind="ghost"
                        size="sm"
                        onClick={() => {
                          setQueryText('');
                          void loadBrowsePage();
                        }}
                      >
                        浏览列表
                      </Button>
                    </>
                  )}
                </div>
              ) : lookupItems.length === 0 ? (
                <div className={styles.lookupEmptyMeta}>未找到匹配的{displayLabel}</div>
              ) : (
                <>
                  <ul className={styles.prereqCandidateList}>
                    {lookupItems.map((item) => {
                      const keyText = objectKeyToString(item.key);
                      const isActive = selected && objectKeyToString(selected.key) === keyText;
                      const matchText = MATCH_KIND_LABELS[item.match] ?? item.match;
                      return (
                        <li key={keyText}>
                          <button
                            type="button"
                            className={cx(
                              styles.prereqCandidateBtn,
                              isActive && styles.prereqCandidateBtnActive,
                            )}
                            onClick={() => handleChoose(item.key, item.title)}
                          >
                            <span className={styles.lookupCandidateTitleRow}>
                              <span className={styles.lookupCandidateTitle}>
                                {item.title || keyText}
                              </span>
                              <span
                                className={cx(
                                  styles.statusTag,
                                  item.match === 'similar'
                                    ? styles.statusTagWarn
                                    : styles.statusTagInfo,
                                )}
                              >
                                {matchText}
                              </span>
                            </span>
                            <span className={styles.lookupCandidateCode}>
                              {item.code ? `编码 ${item.code} · ` : ''}主键 {keyText}
                            </span>
                            {Object.keys(item.properties).length > 0 && (
                              <span className={styles.lookupCandidateProps}>
                                {Object.entries(item.properties)
                                  .filter(([, val]) => val !== null && val !== undefined && String(val) !== '')
                                  .slice(0, 3)
                                  .map(([k, val]) => (
                                    <span key={k} className={styles.lookupCandidatePropPair}>
                                      <span className={styles.lookupCandidatePropVal}>
                                        {typeof val === 'boolean' ? (val ? '是' : '否') : String(val)}
                                      </span>
                                    </span>
                                  ))}
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {lookupNext && (
                    <Button
                      kind="ghost"
                      size="sm"
                      loading={loadingMore}
                      onClick={() => void runLookup(queryText, lookupNext)}
                    >
                      加载更多
                    </Button>
                  )}
                </>
              )
            ) : browseItems.length === 0 ? (
              <div className={styles.lookupEmptyMeta}>
                {prerequisite.nestedRequires.length === 0
                  ? `暂无可选的${displayLabel}`
                  : `请输入名称或编码查找${displayLabel}`}
              </div>
            ) : (
              <>
                <ul className={styles.prereqCandidateList}>
                  {browseItems.map((item) => {
                    const keyText = objectKeyToString(item.key);
                    const isActive = selected && objectKeyToString(selected.key) === keyText;
                    return (
                      <li key={keyText}>
                        <button
                          type="button"
                          className={cx(
                            styles.prereqCandidateBtn,
                            isActive && styles.prereqCandidateBtnActive,
                          )}
                          onClick={() => handleChoose(item.key, item.title)}
                        >
                          <span className={styles.lookupCandidateTitle}>
                            {item.title || keyText}
                          </span>
                          <span className={styles.lookupCandidateCode}>主键 {keyText}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {browseNext && (
                  <Button
                    kind="ghost"
                    size="sm"
                    loading={loadingMore}
                    onClick={() => void loadBrowsePage(browseNext)}
                  >
                    加载更多
                  </Button>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Popover>
  );

  if (selected) {
    return (
      <span className={styles.prereqChipGroup}>
        {popover}
        <button
          type="button"
          className={styles.prereqChipClear}
          aria-label={`清除${displayLabel}`}
          onClick={onClear}
        >
          <IconClose size={12} />
        </button>
      </span>
    );
  }

  return popover;
}

/** 渲染内联于标题行的名称/编码查找输入、按需查找前提与紧凑浮层候选列表。 */
export function ObjectLookupBar({
  requestClient,
  ontology,
  meta,
  selectedDetailKey,
  visibleTableStatus = null,
  receiptDialogOpen = false,
  dismissSignal = 0,
  lookupInputRef,
  onSelectCandidate,
  onOpenReceipt,
}: ObjectLookupBarProps): ReactElement {
  const [text, setText] = useState('');
  const [constraints, setConstraints] = useState<Record<string, SelectedConstraintValue>>({});
  const [validationError, setValidationError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [lookupResult, setLookupResult] = useState<LookupResult | null>(null);
  const [candidates, setCandidates] = useState<ObjectCandidate[]>([]);
  const [lookupError, setLookupError] = useState<ClassifiedReadError | null>(null);
  const [lastBaseRequest, setLastBaseRequest] = useState<ObjectLookup | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [withheldPopoverOpen, setWithheldPopoverOpen] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);
  const isComposingRef = useRef(false);
  const lastQuerySignatureRef = useRef<string | null>(null);

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const abortInFlight = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  // 切换对象类型时彻底清空查找输入、前提与旧候选
  useEffect(() => {
    clearDebounce();
    abortInFlight();
    seqRef.current += 1;
    lastQuerySignatureRef.current = null;
    setText('');
    setConstraints({});
    setValidationError(null);
    setSearching(false);
    setLoadingMore(false);
    setLookupResult(null);
    setCandidates([]);
    setLookupError(null);
    setLastBaseRequest(null);
    setPanelOpen(false);
    setWithheldPopoverOpen(false);
  }, [meta.apiName, meta.id, ontology, abortInFlight, clearDebounce]);

  useEffect(
    () => () => {
      clearDebounce();
      abortInFlight();
    },
    [abortInFlight, clearDebounce],
  );

  // 表格选行或外部打开详情时自然收起候选浮层并取消在途查找，防止迟到响应弹出覆盖表格
  useEffect(() => {
    if (dismissSignal > 0) {
      clearDebounce();
      abortInFlight();
      seqRef.current += 1;
      setSearching(false);
      setLoadingMore(false);
      setPanelOpen(false);
      setWithheldPopoverOpen(false);
    }
  }, [dismissSignal, abortInFlight, clearDebounce]);

  // 点击浮层外部或按 Esc 自然关闭候选浮层
  useEffect(() => {
    if (!panelOpen || receiptDialogOpen) {
      return;
    }
    function handlePointerDown(event: MouseEvent): void {
      if (withheldPopoverOpen) {
        return;
      }
      const targetNode = event.target;
      if (
        targetNode instanceof Node &&
        containerRef.current &&
        !containerRef.current.contains(targetNode)
      ) {
        setPanelOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !withheldPopoverOpen) {
        event.stopPropagation();
        setPanelOpen(false);
      }
    }
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [panelOpen, receiptDialogOpen, withheldPopoverOpen]);

  const duplicateObjectTypes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const req of meta.lookupRequires) {
      counts.set(req.objectType, (counts.get(req.objectType) ?? 0) + 1);
    }
    return counts;
  }, [meta.lookupRequires]);

  const getPrereqLabel = useCallback(
    (req: LookupPrerequisiteMeta): string => {
      if ((duplicateObjectTypes.get(req.objectType) ?? 0) > 1) {
        return `${req.objectTypeName}（${req.role}）`;
      }
      return req.objectTypeName;
    },
    [duplicateObjectTypes],
  );

  const buildConstraintPayload = useCallback(
    (
      sourceConstraints: Readonly<Record<string, SelectedConstraintValue>> = constraints,
    ):
      | {
          ok: true;
          payload: Record<string, ObjectKey>;
        }
      | {
          ok: false;
          missingLabels: string[];
        } => {
      const payload: Record<string, ObjectKey> = {};
      const missingLabels: string[] = [];
      for (const req of meta.lookupRequires) {
        const selected = sourceConstraints[req.role];
        if (!selected) {
          missingLabels.push(getPrereqLabel(req));
        } else {
          payload[req.role] = selected.key;
        }
      }
      if (missingLabels.length > 0) {
        return { ok: false, missingLabels };
      }
      return { ok: true, payload };
    },
    [constraints, getPrereqLabel, meta.lookupRequires],
  );

  const executeLookup = useCallback(
    async (options: {
      queryText: string;
      by?: 'name' | 'code';
      cursor?: string;
      dataSnapshot?: string;
      constraintsOverride?: Readonly<Record<string, SelectedConstraintValue>>;
      force?: boolean;
    }) => {
      const trimmed = options.queryText.trim();
      const constraintCheck = buildConstraintPayload(options.constraintsOverride);
      if (!constraintCheck.ok) {
        setValidationError(`请先选择前提：${constraintCheck.missingLabels.join('、')}`);
        setPanelOpen(true);
        return;
      }
      if (!trimmed) {
        setValidationError(null);
        setPanelOpen(false);
        return;
      }

      const querySignature = `${trimmed}::${options.by ?? ''}::${JSON.stringify(constraintCheck.payload)}`;
      if (
        !options.cursor &&
        !options.force &&
        lastQuerySignatureRef.current === querySignature &&
        lookupResult
      ) {
        setValidationError(null);
        setPanelOpen(true);
        return;
      }

      setValidationError(null);
      abortInFlight();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqSeq = ++seqRef.current;

      const baseReq: ObjectLookup =
        options.cursor && lastBaseRequest
          ? lastBaseRequest
          : {
              ontology,
              objectType: meta.apiName,
              text: trimmed,
              constraints: constraintCheck.payload,
              ...(options.by ? { by: options.by } : {}),
              release: meta.release,
              ...(options.dataSnapshot ? { dataSnapshot: options.dataSnapshot } : {}),
              pageSize: 20,
            };

      if (options.cursor) {
        setLoadingMore(true);
      } else {
        setSearching(true);
        setLookupError(null);
        setLookupResult(null);
        setCandidates([]);
        setLastBaseRequest(baseReq);
        lastQuerySignatureRef.current = querySignature;
        setPanelOpen(true);
      }

      try {
        const res = await lookupObjects(
          requestClient,
          options.cursor ? { ...baseReq, cursor: options.cursor } : baseReq,
          controller.signal,
        );
        if (controller.signal.aborted || reqSeq !== seqRef.current) {
          return;
        }
        if (options.cursor && lookupResult) assertReadContext(lookupResult, res);
        setLookupResult(res);
        setCandidates((prev) => (options.cursor ? [...prev, ...res.items] : res.items));
        setLookupError(null);
      } catch (err: unknown) {
        if (controller.signal.aborted || reqSeq !== seqRef.current || isAbortOrStaleError(err)) {
          return;
        }
        lastQuerySignatureRef.current = null;
        setLookupResult(null);
        setCandidates([]);
        setLookupError(classifyReadError(err));
      } finally {
        if (reqSeq === seqRef.current) {
          setSearching(false);
          setLoadingMore(false);
        }
      }
    },
    [
      abortInFlight,
      buildConstraintPayload,
      lastBaseRequest,
      lookupResult,
      meta.apiName,
      meta.release,
      ontology,
      requestClient,
    ],
  );

  const scheduleLiveLookup = useCallback(
    (nextText: string, constraintsOverride?: Readonly<Record<string, SelectedConstraintValue>>) => {
      clearDebounce();
      const trimmed = nextText.trim();
      if (!trimmed) {
        abortInFlight();
        seqRef.current += 1;
        lastQuerySignatureRef.current = null;
        setValidationError(null);
        setSearching(false);
        setLoadingMore(false);
        setLookupResult(null);
        setCandidates([]);
        setLookupError(null);
        setLastBaseRequest(null);
        setPanelOpen(false);
        return;
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        if (!isComposingRef.current) {
          void executeLookup({ queryText: nextText, constraintsOverride });
        }
      }, 260);
    },
    [abortInFlight, clearDebounce, executeLookup],
  );

  function handleSubmit(event: FormEvent): void {
    event.preventDefault();
    if (isComposingRef.current) {
      return;
    }
    clearDebounce();
    void executeLookup({ queryText: text, force: true });
  }

  function handleInputKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter' && (isComposingRef.current || event.nativeEvent.isComposing)) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && panelOpen) {
      event.preventDefault();
      event.stopPropagation();
      setPanelOpen(false);
    }
  }

  function handleSelectConstraint(role: string, value: SelectedConstraintValue): void {
    const next: Record<string, SelectedConstraintValue> = { ...constraints, [role]: value };
    // 上游前提变化时清除依赖它的下游前提选择
    for (const req of meta.lookupRequires) {
      if (req.role !== role && req.nestedRequires.some((nested) => nested.role === role)) {
        delete next[req.role];
      }
    }
    setConstraints(next);
    lastQuerySignatureRef.current = null;
    setValidationError(null);
    setLookupResult(null);
    setCandidates([]);
    setLookupError(null);

    if (text.trim()) {
      const check = buildConstraintPayload(next);
      if (check.ok) {
        clearDebounce();
        void executeLookup({ queryText: text, constraintsOverride: next, force: true });
        return;
      }
    }
    setPanelOpen(false);
  }

  function handleClearConstraint(role: string): void {
    const next: Record<string, SelectedConstraintValue> = { ...constraints };
    delete next[role];
    for (const req of meta.lookupRequires) {
      if (req.nestedRequires.some((nested) => nested.role === role)) {
        delete next[req.role];
      }
    }
    clearDebounce();
    abortInFlight();
    seqRef.current += 1;
    lastQuerySignatureRef.current = null;
    setConstraints(next);
    setLookupResult(null);
    setCandidates([]);
    setLookupError(null);
    setPanelOpen(false);
  }

  function handleClearLookup(): void {
    clearDebounce();
    abortInFlight();
    seqRef.current += 1;
    lastQuerySignatureRef.current = null;
    setText('');
    setValidationError(null);
    setSearching(false);
    setLoadingMore(false);
    setLookupResult(null);
    setCandidates([]);
    setLookupError(null);
    setLastBaseRequest(null);
    setPanelOpen(false);
    setWithheldPopoverOpen(false);
  }

  function handleChooseCandidate(candidate: ObjectCandidate, result: LookupResult): void {
    clearDebounce();
    abortInFlight();
    seqRef.current += 1;
    setSearching(false);
    setLoadingMore(false);
    setPanelOpen(false);
    setWithheldPopoverOpen(false);
    onSelectCandidate(candidate, result);
  }

  const lookupWithheldSet = useMemo(
    () => getWithheldPropertySet(lookupResult?.withheld, meta.apiName),
    [lookupResult?.withheld, meta.apiName],
  );

  const lookupWithheldNames = useMemo(
    () =>
      Array.from(lookupWithheldSet).map(
        (propApi) => meta.propertyByApiName.get(propApi)?.name ?? propApi,
      ),
    [lookupWithheldSet, meta.propertyByApiName],
  );

  const lookupStatusSignature = useMemo(
    () => (lookupResult ? buildResultStatusSignature(lookupResult, meta.apiName) : null),
    [lookupResult, meta.apiName],
  );

  const showLookupWithheld =
    lookupWithheldNames.length > 0 &&
    (!visibleTableStatus ||
      !lookupStatusSignature ||
      lookupStatusSignature.withheldKey !== visibleTableStatus.withheldKey);

  const lookupIssueIndex = useMemo(
    () => indexValueIssues(lookupResult?.issues, meta.apiName),
    [lookupResult?.issues, meta.apiName],
  );

  const searchedPropertyLabels = useMemo(() => {
    if (!lookupResult || lookupResult.searched.length === 0) {
      return [];
    }
    return lookupResult.searched.map(
      (apiName) => meta.propertyByApiName.get(apiName)?.name ?? apiName,
    );
  }, [lookupResult, meta.propertyByApiName]);

  const hasSimilarOnly =
    candidates.length > 0 && candidates.every((item) => item.match === 'similar');
  const hasMixedMatchKinds =
    candidates.length > 1 &&
    candidates.some((item) => item.match !== candidates[0]?.match);

  const hasClearableInput = text.length > 0;
  const hasReopenableDropdown =
    text.trim().length > 0 && Boolean(lookupResult || lookupError || validationError);

  return (
    <div ref={containerRef} className={styles.lookupInlineHost}>
      {meta.lookupRequires.length > 0 && (
        <div className={styles.prereqList} role="group" aria-label="查找前提">
          {meta.lookupRequires.map((req) => (
            <PrerequisitePicker
              key={`${meta.apiName}:${req.role}`}
              requestClient={requestClient}
              ontology={ontology}
              release={meta.release}
              prerequisite={req}
              displayLabel={getPrereqLabel(req)}
              selected={constraints[req.role] ?? null}
              allSelectedConstraints={constraints}
              allPrerequisites={meta.lookupRequires}
              onSelect={(val) => handleSelectConstraint(req.role, val)}
              onClear={() => handleClearConstraint(req.role)}
            />
          ))}
        </div>
      )}

      <form className={styles.lookupForm} onSubmit={handleSubmit}>
        <Input
          ref={lookupInputRef}
          size="sm"
          leadingIcon={GSearch}
          placeholder={`在${meta.name}里搜索`}
          aria-label={`按名称或编码查找${meta.name}`}
          value={text}
          wrapperClassName={styles.lookupInputWrap}
          onCompositionStart={() => {
            isComposingRef.current = true;
            clearDebounce();
          }}
          onCompositionEnd={(event) => {
            isComposingRef.current = false;
            const committed = event.currentTarget.value;
            setText(committed);
            scheduleLiveLookup(committed);
          }}
          onChange={(event) => {
            const nextVal = event.target.value;
            setText(nextVal);
            if (!isComposingRef.current) {
              scheduleLiveLookup(nextVal);
            }
          }}
          onClick={() => {
            if (!panelOpen && hasReopenableDropdown) {
              setPanelOpen(true);
            }
          }}
          onKeyDown={handleInputKeyDown}
        />

        {hasClearableInput && (
          <Button
            kind="ghost"
            size="sm"
            icon={IconClose}
            aria-label="清除搜索"
            onClick={handleClearLookup}
          />
        )}
      </form>

      {panelOpen && (
        <div className={styles.lookupDropdown} role="region" aria-label="查找候选结果">
          {validationError ? (
            <div role="alert" className={styles.lookupEmptyBody}>
              <span className={styles.inlineError}>{validationError}</span>
            </div>
          ) : lookupError ? (
            <div className={styles.lookupEmptyBody}>
              <ErrorNotice
                message={lookupError.message}
                requestId={lookupError.requestId}
                action={
                  <Button
                    kind="secondary"
                    size="sm"
                    onClick={() => void executeLookup({ queryText: text, force: true })}
                  >
                    重新查找
                  </Button>
                }
              />
            </div>
          ) : searching && !lookupResult ? (
            <div role="status" className={styles.lookupEmptyBody}>
              正在查找候选…
            </div>
          ) : lookupResult ? (
            <>
              <div className={styles.lookupResultsHeader}>
                <div className={styles.lookupResultsSummary}>
                  {lookupResult.status === 'no_index' ? (
                    <span className={cx(styles.statusTag, styles.statusTagWarn)}>无查找索引</span>
                  ) : lookupResult.unique ? (
                    <span className={cx(styles.statusTag, styles.statusTagOk)}>唯一精确匹配</span>
                  ) : candidates.length === 0 ? (
                    <span>未找到匹配对象</span>
                  ) : hasSimilarOnly ? (
                    <>
                      <span className={cx(styles.statusTag, styles.statusTagWarn)}>相似建议</span>
                      <span>{candidates.length} 条</span>
                    </>
                  ) : (
                    <span>精确匹配 · {candidates.length} 条</span>
                  )}
                  {lookupResult.coverage === 'partial' && (
                    <span className={styles.statusTag}>未完全列出</span>
                  )}
                  {showLookupWithheld && (
                    <Popover
                      open={withheldPopoverOpen}
                      onOpenChange={setWithheldPopoverOpen}
                      align="start"
                      title={`已隐藏 ${lookupWithheldNames.length} 项属性`}
                      showClose
                      closeLabel="关闭已隐藏属性"
                      className={styles.withheldPopover}
                      trigger={
                        <button type="button" className={styles.withheldTagButton}>
                          已隐藏 {lookupWithheldNames.length} 项
                        </button>
                      }
                    >
                      <div className={styles.withheldPopoverList}>
                        {lookupWithheldNames.join('、')}
                      </div>
                    </Popover>
                  )}
                </div>

                <div className={styles.lookupResultsActions}>
                  <Button
                    kind="ghost"
                    size="sm"
                    onClick={() => onOpenReceipt(lookupResult)}
                  >
                    读取依据
                  </Button>
                  <Button
                    kind="ghost"
                    size="sm"
                    icon={IconClose}
                    aria-label="收起查找结果"
                    onClick={() => setPanelOpen(false)}
                  />
                </div>
              </div>

              {lookupResult.status === 'no_index' ? (
                <div className={styles.lookupEmptyBody}>
                  <span>当前类型暂无可用的名称或编码查找索引。</span>
                </div>
              ) : candidates.length === 0 ? (
                <div className={styles.lookupEmptyBody}>
                  <span>未找到与“{lookupResult.request.text}”匹配的对象。</span>
                  {searchedPropertyLabels.length > 0 && (
                    <span className={styles.lookupEmptyMeta}>
                      已按以下属性查找：{searchedPropertyLabels.join('、')}
                    </span>
                  )}
                </div>
              ) : (
                <>
                  <ul className={styles.lookupCandidateList}>
                    {candidates.map((candidate) => {
                      const keyStr = objectKeyToString(candidate.key);
                      const isActive = selectedDetailKey === keyStr;
                      const matchLabel = MATCH_KIND_LABELS[candidate.match] ?? candidate.match;
                      const isSimilar = candidate.match === 'similar';

                      const visibleProminentEntries = Object.entries(candidate.properties).filter(
                        ([propKey, propVal]) => {
                          if (
                            lookupWithheldSet.has(propKey) ||
                            propKey === meta.titleApiName ||
                            propKey === meta.primaryKeyApiName
                          ) {
                            return false;
                          }
                          const propMeta = meta.propertyByApiName.get(propKey);
                          if (
                            propMeta?.role === 'code' &&
                            candidate.code !== undefined &&
                            String(propVal ?? '') === candidate.code
                          ) {
                            return false;
                          }
                          return true;
                        },
                      );

                      const exactRecheckTarget =
                        isSimilar && lookupResult.corrections.includes('code') && candidate.code
                          ? { by: 'code' as const, value: candidate.code, label: '按编码精确重查' }
                          : isSimilar &&
                              lookupResult.corrections.includes('name') &&
                              candidate.title
                            ? {
                                by: 'name' as const,
                                value: candidate.title,
                                label: '按名称精确重查',
                              }
                            : null;

                      return (
                        <li
                          key={keyStr}
                          className={cx(
                            styles.lookupCandidateRow,
                            isActive && styles.lookupCandidateRowActive,
                          )}
                        >
                          <button
                            type="button"
                            className={styles.lookupCandidateMain}
                            onClick={() => handleChooseCandidate(candidate, lookupResult)}
                          >
                            <span className={styles.lookupCandidateTitleRow}>
                              <span className={styles.lookupCandidateTitle}>
                                {candidate.title || keyStr}
                              </span>
                              {hasMixedMatchKinds && (
                                <span
                                  className={cx(
                                    styles.statusTag,
                                    isSimilar ? styles.statusTagWarn : styles.statusTagInfo,
                                  )}
                                >
                                  {matchLabel}
                                </span>
                              )}
                              {candidate.code && (
                                <span className={styles.lookupCandidateCode}>
                                  编码 {candidate.code}
                                </span>
                              )}
                              <span className={styles.lookupCandidateCode}>主键 {keyStr}</span>
                            </span>

                            {visibleProminentEntries.length > 0 && (
                              <span className={styles.lookupCandidateProps}>
                                {visibleProminentEntries.map(([propKey, propVal]) => {
                                  const propMeta = meta.propertyByApiName.get(propKey);
                                  const issue = lookupIssueIndex.get(`${keyStr}::${propKey}`);
                                  const formatted = formatPropertyValue(
                                    propVal,
                                    propMeta,
                                    candidate.properties,
                                    Boolean(issue),
                                    { withheld: lookupWithheldSet },
                                  );
                                  return (
                                    <span key={propKey} className={styles.lookupCandidatePropPair}>
                                      <span className={styles.lookupCandidatePropName}>
                                        {propMeta?.name ?? propKey}：
                                      </span>
                                      <span className={styles.lookupCandidatePropVal} title={formatted.exactText}>
                                        {formatted.text}
                                      </span>
                                      {issue && (
                                        <span
                                          className={cx(styles.statusTag, styles.statusTagWarn)}
                                          title={`违反约束：${issue.constraint}`}
                                        >
                                          值域外
                                        </span>
                                      )}
                                    </span>
                                  );
                                })}
                              </span>
                            )}
                          </button>

                          {exactRecheckTarget && (
                            <div className={styles.lookupCandidateActions}>
                              <Button
                                kind="ghost"
                                size="sm"
                                onClick={() => {
                                  clearDebounce();
                                  setText(exactRecheckTarget.value);
                                  void executeLookup({
                                    queryText: exactRecheckTarget.value,
                                    by: exactRecheckTarget.by,
                                    dataSnapshot: lookupResult.dataSnapshot,
                                    force: true,
                                  });
                                }}
                              >
                                {exactRecheckTarget.label}
                              </Button>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>

                  {lookupResult.next && (
                    <div className={styles.lookupLoadMore}>
                      <Button
                        kind="ghost"
                        size="sm"
                        loading={loadingMore}
                        onClick={() =>
                          void executeLookup({
                            queryText: lookupResult.request.text,
                            cursor: lookupResult.next,
                            force: true,
                          })
                        }
                      >
                        加载更多候选
                      </Button>
                    </div>
                  )}
                </>
              )}
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
