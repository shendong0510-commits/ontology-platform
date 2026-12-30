// 当前发布可手填样例，进入改动单后还可按授权对象读取并对照草稿。
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { formatChangeTimestamp } from '../../../shared/api/changes';
import {
  lookupObjects,
  type ObjectCandidate,
  type ObjectItem,
  queryObjects,
} from '../../../shared/api/objects';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
} from '../../../shared/api/requests';
import {
  type FunctionOutputValue,
  type FunctionReferenceMap,
  type FunctionTrialResponseRecord,
  type FunctionTrialValues,
  type ObjectKey,
  runFunctionTrial,
  type SavedFunctionDraft,
} from '../../../shared/api/rules';
import {
  Button,
  cx,
  ErrorNotice,
  GSearch,
  IconCheck,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconPlus,
  type IconProps,
  Input,
  Select,
  type SelectOption,
} from '../../../shared/ui';
import { formatTypeWithUnit } from '../model/ruleModel';
import styles from './RuleTrialCard.module.css';
import {
  buildObjectTrialPayload,
  buildSampleTrialPayload,
  collectTrialInputs,
  collectTrialOutputs,
  createEmptySampleGroup,
  createEmptySampleObjectRow,
  describeTrialProblem,
  encodeObjectKey,
  formatBusinessTimezoneBadge,
  formatFreshnessLine,
  formatMissingObjectReason,
  formatObjectKeyText,
  formatOutputMissingLabels,
  formatRowScopeLine,
  formatTrialInputSummary,
  formatTrialValueText,
  formatValueIssueLine,
  formatWithheldLine,
  MAX_TRIAL_BATCH,
  resolveSubjectDisplayName,
  type SampleGroupDraft,
  TRIAL_BOOL_NULL_VALUE,
  type TrialInputField,
  type TrialObjectColumn,
} from '../model/trialModel';

export interface RuleTrialCardProps {
  stableId: string;
  draftDoc: SavedFunctionDraft;
  draftRevision: number | null;
  publishedDoc: SavedFunctionDraft | null;
  publishedLoading: boolean;
  isDraftInChange: boolean;
  verifiedChangeId: string | null;
  currentRelease: number | null;
  canOpenChange: boolean;
  viewModeKind: 'change' | 'published';
  refMap: FunctionReferenceMap;
  referencesLoading: boolean;
  onSwitchToChangeView: () => void;
  onRequestChangeToTrial?: () => void;
}

type TrialInputMode = 'object' | 'sample';

interface CandidateOption {
  readonly encodedKey: string;
  readonly key: ObjectKey;
  readonly title: string;
  readonly code?: string;
}

const CANDIDATE_PAGE_SIZE = 20;

const REQUIRED_BOOL_OPTIONS: readonly SelectOption<string>[] = [
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
];

const NULLABLE_BOOL_OPTIONS: readonly SelectOption<string>[] = [
  { value: TRIAL_BOOL_NULL_VALUE, label: '无值' },
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
];

function IconRun({ size = 15, strokeWidth = 1.6, className }: IconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <polygon points="6.5 4.5 15.5 10 6.5 15.5 6.5 4.5" />
    </svg>
  );
}

async function copyPlainText(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // 权限受限时走降级复制
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

function CopyCodeLine({ label, value }: { label: string; value: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  async function handleCopy(): Promise<void> {
    const ok = await copyPlainText(value);
    if (!ok) {
      return;
    }
    setCopied(true);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1800);
  }

  return (
    <span className={styles.codeRow}>
      <code className={styles.monoCode}>{value}</code>
      <Button
        size="sm"
        kind="ghost"
        icon={copied ? IconCheck : IconCopy}
        aria-label={`复制${label}`}
        onClick={() => {
          void handleCopy();
        }}
      >
        {copied ? '已复制' : '复制'}
      </Button>
    </span>
  );
}

function formatFieldMetaText(
  field: TrialInputField,
  businessTimezone: string | null,
  includeNullableTag: boolean,
): string {
  const parts: string[] = [formatTypeWithUnit(field.type, field.unit)];
  if (field.type === 'timestamp') {
    parts.push(formatBusinessTimezoneBadge(businessTimezone));
  }
  if (field.isAppliesAt) {
    parts.push('适用时刻');
  }
  if (field.versionScope === 'draft') {
    parts.push('仅草稿');
  } else if (field.versionScope === 'published') {
    parts.push('仅当前发布');
  }
  if (includeNullableTag && !field.isParameter) {
    parts.push('可空');
  }
  return parts.join(' · ');
}

function toCandidateFromItem(item: ObjectItem): CandidateOption {
  const keyText = formatObjectKeyText(item.key);
  return {
    encodedKey: encodeObjectKey(item.key),
    key: item.key,
    title: item.title?.trim() || keyText,
  };
}

function toCandidateFromLookup(item: ObjectCandidate): CandidateOption {
  const keyText = formatObjectKeyText(item.key);
  return {
    encodedKey: encodeObjectKey(item.key),
    key: item.key,
    title: item.title?.trim() || keyText,
    code: item.code?.trim() || undefined,
  };
}

/** 渲染规则与口径试算卡片：默认单对象 + 必填参数即点即算，按需扩展至多对象或手填样例。 */
export function RuleTrialCard({
  stableId,
  draftDoc,
  draftRevision,
  publishedDoc,
  publishedLoading,
  isDraftInChange,
  verifiedChangeId,
  currentRelease,
  canOpenChange,
  viewModeKind,
  refMap,
  referencesLoading,
  onSwitchToChangeView,
  onRequestChangeToTrial,
}: RuleTrialCardProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();

  const businessTimezone = session.settings.businessTimezone;
  const ontologyId = session.settings.ontology?.trim() || null;
  const effectiveRelease = currentRelease ?? sessionState.currentRelease;
  const hasPublishedRelease = (effectiveRelease ?? 0) > 0;

  const subjectRef = refMap.objects.get(draftDoc.objectType);
  const subjectApiName = subjectRef?.apiName?.trim() || null;
  const subjectDisplayName = resolveSubjectDisplayName(draftDoc, refMap);

  const allInputs = useMemo(
    () => collectTrialInputs(draftDoc, publishedDoc, refMap),
    [draftDoc, publishedDoc, refMap],
  );
  const parameters = useMemo(
    () => allInputs.filter((field) => field.isParameter),
    [allInputs],
  );
  const inputLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const field of allInputs) {
      map.set(field.key, field.label);
    }
    return map;
  }, [allInputs]);
  const inputTypeMap = useMemo(() => {
    const map = new Map<string, TrialInputField['type']>();
    for (const field of allInputs) {
      map.set(field.key, field.type);
    }
    return map;
  }, [allInputs]);
  const columnLabelMap = useMemo(() => {
    const map = new Map<string, ReadonlyMap<string, string>>();
    for (const field of allInputs) {
      if (field.type === 'objects' && field.objectColumns) {
        const inner = new Map<string, string>();
        for (const col of field.objectColumns) {
          inner.set(col.key, col.label);
        }
        map.set(field.key, inner);
      }
    }
    return map;
  }, [allInputs]);

  const formScopeKey = `${workspace.queryScope.memberId}|${workspace.queryScope.authzGeneration}|${stableId}`;
  const trialContextKey = [
    workspace.queryScope.memberId,
    workspace.queryScope.authzGeneration,
    workspace.selectedDomainValue ?? 'none',
    stableId,
    verifiedChangeId ?? 'none',
    viewModeKind,
    draftRevision ?? 'pub',
    currentRelease ?? 'unknown',
    draftDoc.implementation.manifest,
    publishedDoc?.implementation.manifest ?? 'none',
  ].join('|');
  const candidateScopeKey = [
    workspace.queryScope.memberId,
    workspace.queryScope.authzGeneration,
    workspace.selectedDomainValue ?? 'none',
    ontologyId ?? 'none',
    subjectApiName ?? 'none',
  ].join('|');

  const idCounterRef = useRef(1);
  const nextLocalId = useCallback((prefix: string): string => {
    idCounterRef.current += 1;
    return `${prefix}-${idCounterRef.current}`;
  }, []);

  const [selectedMode, setMode] = useState<TrialInputMode | null>(null);
  const changeId = viewModeKind === 'change' ? verifiedChangeId : null;
  const defaultMode = hasPublishedRelease ? 'object' : 'sample';
  const mode = changeId ? (selectedMode ?? defaultMode) : 'sample';
  const [selectedKeys, setSelectedKeys] = useState<ObjectKey[]>([]);
  const [multiObjectMode, setMultiObjectMode] = useState(false);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [sampleGroups, setSampleGroups] = useState<SampleGroupDraft[]>(() => [
    createEmptySampleGroup('sample-1', allInputs),
  ]);
  const [validationErrors, setValidationErrors] = useState<Readonly<Record<string, string>>>({});

  // 候选对象分页与按需查找状态
  const [candidates, setCandidates] = useState<CandidateOption[]>([]);
  const [candidateMap, setCandidateMap] = useState<Map<string, CandidateOption>>(() => new Map());
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [candidatesLoadingMore, setCandidatesLoadingMore] = useState(false);
  const [candidatesError, setCandidatesError] = useState<ParsedProblem | null>(null);
  const [queryNextCursor, setQueryNextCursor] = useState<string | null>(null);
  const [querySnapshot, setQuerySnapshot] = useState<string | null>(null);

  const [lookupOpen, setLookupOpen] = useState(false);
  const [lookupInput, setLookupInput] = useState('');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupResults, setLookupResults] = useState<CandidateOption[]>([]);
  const [lookupStatusMessage, setLookupStatusMessage] = useState<string | null>(null);

  // 试算运行与结果状态
  const [running, setRunning] = useState(false);
  const [trialResponse, setTrialResponse] = useState<FunctionTrialResponseRecord | null>(null);
  const [trialProblem, setTrialProblem] = useState<ParsedProblem | null>(null);

  const mountedRef = useRef(true);
  const trialAbortRef = useRef<AbortController | null>(null);
  const trialSeqRef = useRef(0);
  const trialContextKeyRef = useRef(trialContextKey);
  trialContextKeyRef.current = trialContextKey;

  const candidatesAbortRef = useRef<AbortController | null>(null);
  const candidatesSeqRef = useRef(0);
  const candidatesLoadedScopeRef = useRef<string | null>(null);
  const candidateScopeKeyRef = useRef(candidateScopeKey);
  candidateScopeKeyRef.current = candidateScopeKey;
  const visitedCursorsRef = useRef<Set<string>>(new Set());
  const userClearedSelectionRef = useRef(false);

  const lookupAbortRef = useRef<AbortController | null>(null);
  const lookupSeqRef = useRef(0);

  const invalidateTrialOutput = useCallback(() => {
    trialAbortRef.current?.abort();
    trialAbortRef.current = null;
    trialSeqRef.current += 1;
    setRunning(false);
    setTrialResponse(null);
    setTrialProblem(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      trialAbortRef.current?.abort();
      candidatesAbortRef.current?.abort();
      lookupAbortRef.current?.abort();
    };
  }, []);

  // 切换规则或身份时重置表单与选择，避免跨规则残留参数和对象键
  const prevFormScopeRef = useRef(formScopeKey);
  useEffect(() => {
    if (prevFormScopeRef.current === formScopeKey) {
      return;
    }
    prevFormScopeRef.current = formScopeKey;
    userClearedSelectionRef.current = false;
    setMode(null);
    setSelectedKeys([]);
    setMultiObjectMode(false);
    setParamValues({});
    setSampleGroups([createEmptySampleGroup(nextLocalId('sample'), allInputs)]);
    setValidationErrors({});
  }, [formScopeKey, allInputs, nextLocalId]);

  // 作用域、规则、改动单、视图或清单变化时丢弃旧结果并中止在途试算
  const prevTrialContextRef = useRef(trialContextKey);
  useEffect(() => {
    if (prevTrialContextRef.current === trialContextKey) {
      return;
    }
    prevTrialContextRef.current = trialContextKey;
    trialAbortRef.current?.abort();
    trialAbortRef.current = null;
    trialSeqRef.current += 1;
    setRunning(false);
    setTrialResponse(null);
    setTrialProblem(null);
    setValidationErrors({});
  }, [trialContextKey]);

  // 当两版定义补齐后，协调已有样例组中的新增输入键（不覆盖用户已填内容）
  useEffect(() => {
    setSampleGroups((prev) => {
      if (prev.length === 0) {
        return [createEmptySampleGroup(nextLocalId('sample'), allInputs)];
      }
      let changed = false;
      const next = prev.map((group) => {
        let groupChanged = false;
        const scalars: Record<string, string> = { ...group.scalars };
        const objectLists = { ...group.objectLists };
        for (const field of allInputs) {
          if (field.type === 'objects') {
            if (!objectLists[field.key]) {
              objectLists[field.key] = { isNull: false, rows: [] };
              groupChanged = true;
            }
          } else if (!(field.key in scalars)) {
            scalars[field.key] =
              !field.isParameter && field.type === 'boolean' ? TRIAL_BOOL_NULL_VALUE : '';
            groupChanged = true;
          }
        }
        if (groupChanged) {
          changed = true;
          return { ...group, scalars, objectLists };
        }
        return group;
      });
      return changed ? next : prev;
    });
  }, [allInputs, nextLocalId]);

  // 对象类型或域/身份变化时重置候选列表缓存
  const prevCandidateScopeRef = useRef(candidateScopeKey);
  useEffect(() => {
    if (prevCandidateScopeRef.current === candidateScopeKey) {
      return;
    }
    prevCandidateScopeRef.current = candidateScopeKey;
    candidatesAbortRef.current?.abort();
    candidatesAbortRef.current = null;
    candidatesSeqRef.current += 1;
    lookupAbortRef.current?.abort();
    lookupAbortRef.current = null;
    lookupSeqRef.current += 1;
    candidatesLoadedScopeRef.current = null;
    visitedCursorsRef.current = new Set();
    userClearedSelectionRef.current = false;
    setCandidates([]);
    setCandidateMap(new Map());
    setSelectedKeys([]);
    setMultiObjectMode(false);
    setCandidatesLoading(false);
    setCandidatesLoadingMore(false);
    setCandidatesError(null);
    setQueryNextCursor(null);
    setQuerySnapshot(null);
    setLookupOpen(false);
    setLookupInput('');
    setLookupResults([]);
    setLookupStatusMessage(null);
  }, [candidateScopeKey]);

  const loadInitialCandidates = useCallback(
    async (force = false) => {
      if (!hasPublishedRelease || !ontologyId || !subjectApiName) {
        return;
      }
      if (!force && candidatesLoadedScopeRef.current === candidateScopeKey) {
        return;
      }
      candidatesAbortRef.current?.abort();
      const controller = new AbortController();
      candidatesAbortRef.current = controller;
      const seq = candidatesSeqRef.current + 1;
      candidatesSeqRef.current = seq;
      const launchScope = candidateScopeKey;

      setCandidatesLoading(true);
      setCandidatesError(null);
      visitedCursorsRef.current = new Set();

      try {
        const result = await queryObjects(
          requestClient,
          {
            ontology: ontologyId,
            objectSet: { objectType: subjectApiName },
            select: [],
            pageSize: CANDIDATE_PAGE_SIZE,
          },
          controller.signal,
        );
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          candidatesSeqRef.current !== seq ||
          candidateScopeKeyRef.current !== launchScope
        ) {
          return;
        }
        const options = result.items.map(toCandidateFromItem);
        candidatesLoadedScopeRef.current = launchScope;
        setCandidates(options);
        setCandidateMap((prev) => {
          const next = new Map(prev);
          for (const opt of options) {
            next.set(opt.encodedKey, opt);
          }
          return next;
        });
        setQueryNextCursor(result.next ?? null);
        setQuerySnapshot(result.dataSnapshot || null);
        setSelectedKeys((prev) => {
          if (prev.length > 0 || userClearedSelectionRef.current || options.length === 0) {
            return prev;
          }
          return [options[0].key];
        });
      } catch (err) {
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          candidatesSeqRef.current !== seq ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        const parsed = err instanceof ApiProblemError ? err.problem : parseProblem(null);
        setCandidatesError(parsed);
      } finally {
        if (mountedRef.current && candidatesSeqRef.current === seq) {
          setCandidatesLoading(false);
        }
      }
    },
    [hasPublishedRelease, ontologyId, subjectApiName, candidateScopeKey, requestClient],
  );

  const canRunInteractiveTrial = Boolean(verifiedChangeId && viewModeKind === 'change');

  useEffect(() => {
    if (
      !canRunInteractiveTrial ||
      mode !== 'object' ||
      !hasPublishedRelease ||
      referencesLoading ||
      !ontologyId ||
      !subjectApiName
    ) {
      return;
    }
    if (candidatesLoadedScopeRef.current === candidateScopeKey) {
      return;
    }
    void loadInitialCandidates(false);
  }, [
    canRunInteractiveTrial,
    mode,
    hasPublishedRelease,
    referencesLoading,
    ontologyId,
    subjectApiName,
    candidateScopeKey,
    loadInitialCandidates,
  ]);

  const handleLoadMoreCandidates = useCallback(async () => {
    if (!ontologyId || !subjectApiName || !queryNextCursor || candidatesLoadingMore) {
      return;
    }
    if (visitedCursorsRef.current.has(queryNextCursor)) {
      setQueryNextCursor(null);
      return;
    }
    candidatesAbortRef.current?.abort();
    const controller = new AbortController();
    candidatesAbortRef.current = controller;
    const seq = candidatesSeqRef.current + 1;
    candidatesSeqRef.current = seq;
    const cursorToFetch = queryNextCursor;
    const launchScope = candidateScopeKey;

    setCandidatesLoadingMore(true);
    setCandidatesError(null);

    try {
      const result = await queryObjects(
        requestClient,
        {
          ontology: ontologyId,
          objectSet: { objectType: subjectApiName },
          select: [],
          pageSize: CANDIDATE_PAGE_SIZE,
          cursor: cursorToFetch,
          ...(querySnapshot ? { dataSnapshot: querySnapshot } : {}),
        },
        controller.signal,
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        candidatesSeqRef.current !== seq ||
        candidateScopeKeyRef.current !== launchScope
      ) {
        return;
      }
      visitedCursorsRef.current.add(cursorToFetch);
      const additions = result.items.map(toCandidateFromItem);
      setCandidates((prev) => {
        const seen = new Set(prev.map((item) => item.encodedKey));
        const unique = additions.filter((item) => !seen.has(item.encodedKey));
        return unique.length > 0 ? [...prev, ...unique] : prev;
      });
      setCandidateMap((prev) => {
        const next = new Map(prev);
        for (const opt of additions) {
          next.set(opt.encodedKey, opt);
        }
        return next;
      });
      const upcoming = result.next ?? null;
      setQueryNextCursor(upcoming && !visitedCursorsRef.current.has(upcoming) ? upcoming : null);
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        candidatesSeqRef.current !== seq ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      const parsed = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setCandidatesError(parsed);
    } finally {
      if (mountedRef.current && candidatesSeqRef.current === seq) {
        setCandidatesLoadingMore(false);
      }
    }
  }, [
    ontologyId,
    subjectApiName,
    queryNextCursor,
    querySnapshot,
    candidatesLoadingMore,
    candidateScopeKey,
    requestClient,
  ]);

  const handleLookupObjects = useCallback(async () => {
    const trimmed = lookupInput.trim();
    if (!ontologyId || !subjectApiName || !trimmed) {
      return;
    }
    lookupAbortRef.current?.abort();
    const controller = new AbortController();
    lookupAbortRef.current = controller;
    const seq = lookupSeqRef.current + 1;
    lookupSeqRef.current = seq;
    const launchScope = candidateScopeKey;

    setLookupLoading(true);
    setLookupStatusMessage(null);

    try {
      const result = await lookupObjects(
        requestClient,
        {
          ontology: ontologyId,
          objectType: subjectApiName,
          text: trimmed,
          constraints: {},
          pageSize: CANDIDATE_PAGE_SIZE,
        },
        controller.signal,
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        lookupSeqRef.current !== seq ||
        candidateScopeKeyRef.current !== launchScope
      ) {
        return;
      }
      if (result.status === 'no_index') {
        setLookupResults([]);
        setLookupStatusMessage('当前类型未建查找索引，请从候选列表翻页选择。');
        return;
      }
      const found = result.items.map(toCandidateFromLookup);
      setLookupResults(found);
      if (found.length === 0) {
        setLookupStatusMessage('未找到匹配对象。');
      } else {
        setCandidateMap((prev) => {
          const next = new Map(prev);
          for (const opt of found) {
            if (!next.has(opt.encodedKey)) {
              next.set(opt.encodedKey, opt);
            }
          }
          return next;
        });
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        lookupSeqRef.current !== seq ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      const parsed = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setLookupResults([]);
      if (
        parsed.code === 'property_not_released' ||
        parsed.code === 'forbidden' ||
        parsed.status === 403
      ) {
        setLookupStatusMessage(`当前身份无权按名查找「${subjectDisplayName}」，请联系管理员核对权限。`);
      } else {
        setLookupStatusMessage(parsed.detail || parsed.title || '查找失败，请稍后重试。');
      }
    } finally {
      if (mountedRef.current && lookupSeqRef.current === seq) {
        setLookupLoading(false);
      }
    }
  }, [lookupInput, ontologyId, subjectApiName, subjectDisplayName, candidateScopeKey, requestClient]);

  // 切换对象/样例模式时立即失效旧试算结果与在途请求，并双向保留已填参数
  const handleSwitchMode = useCallback(
    (nextMode: TrialInputMode) => {
      if (nextMode === mode) {
        return;
      }
      invalidateTrialOutput();
      setValidationErrors({});
      if (nextMode === 'sample') {
        setSampleGroups((prev) => {
          if (prev.length === 0) {
            return [createEmptySampleGroup(nextLocalId('sample'), allInputs, paramValues)];
          }
          const [first, ...rest] = prev;
          const mergedScalars = { ...first.scalars };
          for (const param of parameters) {
            const val = paramValues[param.key];
            if (val !== undefined && val !== '') {
              mergedScalars[param.key] = val;
            }
          }
          return [{ ...first, scalars: mergedScalars }, ...rest];
        });
      } else {
        const firstGroup = sampleGroups[0];
        if (firstGroup) {
          setParamValues((prev) => {
            const next = { ...prev };
            for (const param of parameters) {
              const sampleVal = firstGroup.scalars[param.key];
              if (sampleVal !== undefined) {
                next[param.key] = sampleVal;
              }
            }
            return next;
          });
        }
      }
      setMode(nextMode);
    },
    [mode, invalidateTrialOutput, allInputs, paramValues, parameters, sampleGroups, nextLocalId],
  );

  const selectedEncodedSet = useMemo(
    () => new Set(selectedKeys.map(encodeObjectKey)),
    [selectedKeys],
  );

  const singleSelectOptions = useMemo<SelectOption<string>[]>(() => {
    const merged: CandidateOption[] = [];
    const seen = new Set<string>();
    for (const key of selectedKeys) {
      const encoded = encodeObjectKey(key);
      if (!seen.has(encoded)) {
        seen.add(encoded);
        merged.push(
          candidateMap.get(encoded) ?? {
            encodedKey: encoded,
            key,
            title: formatObjectKeyText(key),
          },
        );
      }
    }
    for (const item of candidates) {
      if (!seen.has(item.encodedKey)) {
        seen.add(item.encodedKey);
        merged.push(item);
      }
    }
    return merged.map((item) => {
      const keyText = formatObjectKeyText(item.key);
      return {
        value: item.encodedKey,
        label: item.title,
        description: item.title !== keyText ? keyText : undefined,
      };
    });
  }, [candidates, selectedKeys, candidateMap]);

  const addableSelectOptions = useMemo<SelectOption<string>[]>(
    () =>
      candidates
        .filter((item) => !selectedEncodedSet.has(item.encodedKey))
        .map((item) => {
          const keyText = formatObjectKeyText(item.key);
          return {
            value: item.encodedKey,
            label: item.title,
            description: item.title !== keyText ? keyText : undefined,
          };
        }),
    [candidates, selectedEncodedSet],
  );

  const handleSelectSingleObject = useCallback(
    (encoded: string | null) => {
      if (!encoded) {
        return;
      }
      const found = candidateMap.get(encoded);
      if (!found) {
        return;
      }
      invalidateTrialOutput();
      userClearedSelectionRef.current = false;
      setSelectedKeys([found.key]);
      setValidationErrors((prev) => {
        if (!prev.keys) {
          return prev;
        }
        const next = { ...prev };
        delete next.keys;
        return next;
      });
    },
    [candidateMap, invalidateTrialOutput],
  );

  const handleAddObjectKey = useCallback(
    (opt: CandidateOption) => {
      invalidateTrialOutput();
      setCandidateMap((prev) => {
        if (prev.has(opt.encodedKey)) {
          return prev;
        }
        const next = new Map(prev);
        next.set(opt.encodedKey, opt);
        return next;
      });
      userClearedSelectionRef.current = false;
      setSelectedKeys((prev) => {
        if (prev.length >= MAX_TRIAL_BATCH) {
          return prev;
        }
        if (prev.some((k) => encodeObjectKey(k) === opt.encodedKey)) {
          return prev;
        }
        return [...prev, opt.key];
      });
      setValidationErrors((prev) => {
        if (!prev.keys) {
          return prev;
        }
        const next = { ...prev };
        delete next.keys;
        return next;
      });
    },
    [invalidateTrialOutput],
  );

  const handleReplaceSingleObject = useCallback(
    (opt: CandidateOption) => {
      invalidateTrialOutput();
      setCandidateMap((prev) => {
        const next = new Map(prev);
        next.set(opt.encodedKey, opt);
        return next;
      });
      userClearedSelectionRef.current = false;
      setSelectedKeys([opt.key]);
      setValidationErrors((prev) => {
        if (!prev.keys) {
          return prev;
        }
        const next = { ...prev };
        delete next.keys;
        return next;
      });
    },
    [invalidateTrialOutput],
  );

  const handleRemoveObjectKey = useCallback(
    (encodedToRemove: string) => {
      invalidateTrialOutput();
      setSelectedKeys((prev) => {
        const next = prev.filter((k) => encodeObjectKey(k) !== encodedToRemove);
        if (next.length === 0) {
          userClearedSelectionRef.current = true;
        }
        if (next.length <= 1) {
          setMultiObjectMode(false);
        }
        return next;
      });
    },
    [invalidateTrialOutput],
  );

  const handleParamChange = useCallback(
    (key: string, value: string) => {
      invalidateTrialOutput();
      setParamValues((prev) => ({ ...prev, [key]: value }));
      setValidationErrors((prev) => {
        const errKey = `param:${key}`;
        if (!prev[errKey]) {
          return prev;
        }
        const next = { ...prev };
        delete next[errKey];
        return next;
      });
    },
    [invalidateTrialOutput],
  );

  const handleSampleScalarChange = useCallback(
    (groupIndex: number, fieldKey: string, value: string) => {
      invalidateTrialOutput();
      setSampleGroups((prev) =>
        prev.map((group, idx) =>
          idx === groupIndex
            ? { ...group, scalars: { ...group.scalars, [fieldKey]: value } }
            : group,
        ),
      );
      setValidationErrors((prev) => {
        const errKey = `sample:${groupIndex}:${fieldKey}`;
        if (!prev[errKey]) {
          return prev;
        }
        const next = { ...prev };
        delete next[errKey];
        return next;
      });
    },
    [invalidateTrialOutput],
  );

  const handleToggleSampleObjectNull = useCallback(
    (groupIndex: number, fieldKey: string, isNull: boolean) => {
      invalidateTrialOutput();
      setSampleGroups((prev) =>
        prev.map((group, idx) => {
          if (idx !== groupIndex) {
            return group;
          }
          const current = group.objectLists[fieldKey] ?? { isNull: false, rows: [] };
          return {
            ...group,
            objectLists: {
              ...group.objectLists,
              [fieldKey]: { ...current, isNull },
            },
          };
        }),
      );
    },
    [invalidateTrialOutput],
  );

  const handleAddSampleObjectRow = useCallback(
    (groupIndex: number, fieldKey: string, columns: readonly TrialObjectColumn[]) => {
      invalidateTrialOutput();
      const newRow = createEmptySampleObjectRow(nextLocalId('row'), columns);
      setSampleGroups((prev) =>
        prev.map((group, idx) => {
          if (idx !== groupIndex) {
            return group;
          }
          const current = group.objectLists[fieldKey] ?? { isNull: false, rows: [] };
          return {
            ...group,
            objectLists: {
              ...group.objectLists,
              [fieldKey]: { isNull: false, rows: [...current.rows, newRow] },
            },
          };
        }),
      );
    },
    [invalidateTrialOutput, nextLocalId],
  );

  const handleRemoveSampleObjectRow = useCallback(
    (groupIndex: number, fieldKey: string, rowId: string) => {
      invalidateTrialOutput();
      setSampleGroups((prev) =>
        prev.map((group, idx) => {
          if (idx !== groupIndex) {
            return group;
          }
          const current = group.objectLists[fieldKey] ?? { isNull: false, rows: [] };
          return {
            ...group,
            objectLists: {
              ...group.objectLists,
              [fieldKey]: {
                ...current,
                rows: current.rows.filter((row) => row.id !== rowId),
              },
            },
          };
        }),
      );
    },
    [invalidateTrialOutput],
  );

  const handleUpdateSampleObjectRowKey = useCallback(
    (groupIndex: number, fieldKey: string, rowId: string, rowIndex: number, value: string) => {
      invalidateTrialOutput();
      setSampleGroups((prev) =>
        prev.map((group, idx) => {
          if (idx !== groupIndex) {
            return group;
          }
          const current = group.objectLists[fieldKey] ?? { isNull: false, rows: [] };
          return {
            ...group,
            objectLists: {
              ...group.objectLists,
              [fieldKey]: {
                ...current,
                rows: current.rows.map((row) =>
                  row.id === rowId ? { ...row, key: value } : row,
                ),
              },
            },
          };
        }),
      );
      setValidationErrors((prev) => {
        const errKey = `sample:${groupIndex}:${fieldKey}:${rowIndex}:key`;
        if (!prev[errKey]) {
          return prev;
        }
        const next = { ...prev };
        delete next[errKey];
        return next;
      });
    },
    [invalidateTrialOutput],
  );

  const handleUpdateSampleObjectRowCol = useCallback(
    (
      groupIndex: number,
      fieldKey: string,
      rowId: string,
      rowIndex: number,
      colKey: string,
      value: string,
    ) => {
      invalidateTrialOutput();
      setSampleGroups((prev) =>
        prev.map((group, idx) => {
          if (idx !== groupIndex) {
            return group;
          }
          const current = group.objectLists[fieldKey] ?? { isNull: false, rows: [] };
          return {
            ...group,
            objectLists: {
              ...group.objectLists,
              [fieldKey]: {
                ...current,
                rows: current.rows.map((row) =>
                  row.id === rowId
                    ? { ...row, values: { ...row.values, [colKey]: value } }
                    : row,
                ),
              },
            },
          };
        }),
      );
      setValidationErrors((prev) => {
        const errKey = `sample:${groupIndex}:${fieldKey}:${rowIndex}:${colKey}`;
        if (!prev[errKey]) {
          return prev;
        }
        const next = { ...prev };
        delete next[errKey];
        return next;
      });
    },
    [invalidateTrialOutput],
  );

  const handleRunTrial = useCallback(async () => {
    const sampleTarget = changeId ? { changeId } : currentRelease ? { release: currentRelease } : null;
    if (running || publishedLoading || !sampleTarget) {
      return;
    }

    const built =
      mode === 'object' && changeId
        ? buildObjectTrialPayload({
            changeId,
            keys: selectedKeys,
            parameters,
            paramValues,
            businessTimezone,
          })
        : buildSampleTrialPayload({
            ...sampleTarget,
            allInputs,
            groups: sampleGroups,
            businessTimezone,
          });

    if (!built.ok) {
      setValidationErrors(built.errors);
      setTrialProblem(null);
      return;
    }

    setValidationErrors({});
    setTrialProblem(null);

    trialAbortRef.current?.abort();
    const controller = new AbortController();
    trialAbortRef.current = controller;
    const seq = trialSeqRef.current + 1;
    trialSeqRef.current = seq;
    const launchContextKey = trialContextKeyRef.current;

    setRunning(true);

    try {
      const response = await runFunctionTrial(
        requestClient,
        stableId,
        built.payload,
        controller.signal,
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        trialSeqRef.current !== seq ||
        trialContextKeyRef.current !== launchContextKey
      ) {
        return;
      }
      setTrialResponse(response);
      setTrialProblem(null);
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        trialSeqRef.current !== seq ||
        trialContextKeyRef.current !== launchContextKey ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      const parsed = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setTrialResponse(null);
      setTrialProblem(parsed);
    } finally {
      if (mountedRef.current && trialSeqRef.current === seq) {
        setRunning(false);
      }
    }
  }, [
    changeId,
    currentRelease,
    running,
    publishedLoading,
    mode,
    selectedKeys,
    parameters,
    paramValues,
    allInputs,
    sampleGroups,
    businessTimezone,
    requestClient,
    stableId,
  ]);

  const describedProblem = useMemo(
    () =>
      trialProblem ? describeTrialProblem(trialProblem, inputLabelMap, columnLabelMap) : null,
    [trialProblem, inputLabelMap, columnLabelMap],
  );

  const result = trialResponse?.result ?? null;
  const multiObjectTitleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!result || result.sample || result.items.length <= 1) {
      return counts;
    }
    for (const item of result.items) {
      if (item.key === undefined) {
        continue;
      }
      const encoded = encodeObjectKey(item.key);
      const title = candidateMap.get(encoded)?.title ?? formatObjectKeyText(item.key);
      counts.set(title, (counts.get(title) ?? 0) + 1);
    }
    return counts;
  }, [result, candidateMap]);

  const renderScalarInput = (
    field: TrialInputField,
    value: string,
    onChange: (next: string) => void,
    error: string | undefined,
    ariaContext: string,
  ): ReactElement => {
    const labelText = ariaContext ? `${ariaContext} ${field.label}` : field.label;

    if (field.type === 'boolean') {
      return (
        <Select
          size="sm"
          aria-label={labelText}
          options={field.isParameter ? REQUIRED_BOOL_OPTIONS : NULLABLE_BOOL_OPTIONS}
          value={value || (field.isParameter ? null : TRIAL_BOOL_NULL_VALUE)}
          placeholder="请选择"
          error={error}
          onValueChange={(next) => onChange(next ?? '')}
        />
      );
    }

    if (field.type === 'date') {
      return (
        <Input
          size="sm"
          type="date"
          aria-label={labelText}
          value={value}
          error={error}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    }

    if (field.type === 'integer') {
      return (
        <Input
          size="sm"
          type="text"
          inputMode="numeric"
          monospace
          aria-label={labelText}
          value={value}
          error={error}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    }

    if (field.type === 'decimal') {
      return (
        <Input
          size="sm"
          type="text"
          inputMode="decimal"
          monospace
          aria-label={labelText}
          value={value}
          error={error}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    }

    if (field.type === 'timestamp') {
      return (
        <Input
          size="sm"
          type="text"
          monospace
          aria-label={labelText}
          placeholder={businessTimezone ? 'YYYY-MM-DD HH:mm:ss' : 'YYYY-MM-DDTHH:mm:ss+08:00'}
          value={value}
          error={error}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    }

    return (
      <Input
        size="sm"
        type="text"
        aria-label={labelText}
        value={value}
        error={error}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  };

  const renderOutputCell = (
    outputVal: FunctionOutputValue | undefined,
    outputType: TrialInputField['type'] | 'duration' | null,
    outputUnit: string | undefined,
    allowExpressionCase: boolean,
  ): ReactElement => {
    if (!outputVal) {
      return <span className={styles.fieldMeta}>—</span>;
    }
    if (outputVal.unknown) {
      const missingText = formatOutputMissingLabels(outputVal, inputLabelMap);
      return (
        <div className={styles.outputValueCell}>
          <span className={styles.outputUnknown}>未知</span>
          {missingText && <span className={styles.outputSubMeta}>{missingText}</span>}
        </div>
      );
    }
    const displayValue = formatTrialValueText(
      outputVal.value,
      outputVal.unit ?? outputUnit,
      outputType,
      businessTimezone,
    );
    return (
      <div className={styles.outputValueCell}>
        <span className={styles.outputPrimary}>{displayValue}</span>
        {((allowExpressionCase && typeof outputVal.case === 'number') || outputVal.generatedAt) && (
          <div className={styles.outputSubMeta}>
            {allowExpressionCase && typeof outputVal.case === 'number' && (
              <span className={styles.tagCase}>分支 #{outputVal.case}</span>
            )}
            {outputVal.generatedAt && (
              <span>生成于 {formatChangeTimestamp(outputVal.generatedAt, businessTimezone)}</span>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderInputsBasisTable = (
    draftValues: FunctionTrialValues,
    publishedValues: FunctionTrialValues | undefined,
    publishedColTitle: string,
    draftColTitle: string,
  ): ReactElement => {
    const keys = new Set<string>([
      ...Object.keys(draftValues.inputs ?? {}),
      ...Object.keys(publishedValues?.inputs ?? {}),
    ]);
    const orderedKeys: string[] = [];
    for (const field of allInputs) {
      if (keys.has(field.key)) {
        orderedKeys.push(field.key);
        keys.delete(field.key);
      }
    }
    for (const extra of keys) {
      orderedKeys.push(extra);
    }

    const showPublishedCol = Boolean(publishedValues);

    return (
      <div className={styles.runTableScroller}>
        <table className={styles.runTable}>
          <thead>
            <tr>
              <th>输入</th>
              {showPublishedCol ? (
                <>
                  <th>{publishedColTitle}</th>
                  <th>{draftColTitle}</th>
                </>
              ) : (
                <th>读取值</th>
              )}
            </tr>
          </thead>
          <tbody>
            {orderedKeys.map((key) => {
              const label = inputLabelMap.get(key) ?? key;
              const fieldType = inputTypeMap.get(key);
              const draftText = formatTrialInputSummary(
                draftValues.inputs?.[key],
                fieldType,
                businessTimezone,
              );
              const pubText = showPublishedCol
                ? formatTrialInputSummary(publishedValues?.inputs?.[key], fieldType, businessTimezone)
                : '';
              return (
                <tr key={key}>
                  <td>{label}</td>
                  {showPublishedCol ? (
                    <>
                      <td>{pubText}</td>
                      <td>{draftText}</td>
                    </>
                  ) : (
                    <td>{draftText}</td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  const hasPublishedComparison = Boolean(
    result &&
      result.changeId &&
      result.publishedVersion &&
      result.items.some((item) => item.published !== undefined),
  );
  // 严格区分包实现版本（implementation.version）与平台定义发布号（publishedVersion）、读取发布号（release）
  const publishedImplVersion = publishedDoc?.implementation.version?.trim() || null;
  const draftImplVersion = draftDoc.implementation.version;
  const publishedColTitle = publishedImplVersion
    ? `已发布（${publishedImplVersion}）`
    : result?.publishedVersion
      ? `已发布（发布 ${result.publishedVersion}）`
      : '已发布';
  const draftColTitle = isDraftInChange
    ? `草稿（${draftImplVersion}）`
    : `当前改动单（${draftImplVersion}）`;
  const singleColTitle = isDraftInChange
    ? `草稿（${draftImplVersion}）`
    : `当前版本（${draftImplVersion}）`;

  const isDraftExpression = draftDoc.implementation.kind === 'expression';
  const isPublishedExpression = publishedDoc
    ? publishedDoc.implementation.kind === 'expression'
    : isDraftExpression;

  const changedItemsCount = result
    ? result.items.filter((item) => Array.isArray(item.changed) && item.changed.length > 0).length
    : 0;

  const canQueryObjects = Boolean(hasPublishedRelease && ontologyId && subjectApiName);
  const objectUnavailableMessage = !hasPublishedRelease
    ? '还没有已发布的对象。'
    : !referencesLoading && !canQueryObjects
      ? `主体对象「${subjectDisplayName}」暂时无法读取。`
      : null;
  const canInlineSubjectWithParam = Boolean(
    canQueryObjects &&
      !referencesLoading &&
      !candidatesLoading &&
      !candidatesError &&
      (candidates.length > 0 || selectedKeys.length > 0) &&
      !multiObjectMode &&
      selectedKeys.length <= 1 &&
      !lookupOpen &&
      parameters.length === 1,
  );
  const isSubjectNotFoundInPublished = Boolean(
    candidatesError &&
      (candidatesError.status === 404 ||
        candidatesError.code === 'not_found' ||
        candidatesError.code === 'object_type_not_found'),
  );
  const candidatesErrorMessage = candidatesError
    ? candidatesError.code === 'property_not_released'
      ? '所需敏感字段当前未开放，请联系管理员开放后再试。'
      : candidatesError.code === 'forbidden' || candidatesError.status === 403
        ? `当前身份无权读取「${subjectDisplayName}」，请联系管理员核对权限。`
        : isSubjectNotFoundInPublished
          ? `当前已发布版本中暂无「${subjectDisplayName}」对象。`
          : candidatesError.detail || candidatesError.title
    : null;

  return (
    <section className={styles.card} aria-label="试算" data-testid="rule-trial-card">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleGroup}>
          <h3 className={styles.cardTitle}>试算</h3>
        </div>
        {changeId ? (
          <div className={styles.modeSwitch} role="tablist" aria-label="试算输入方式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'object'}
              data-testid="rule-trial-mode-object"
              className={cx(styles.modeTab, mode === 'object' && styles.modeTabActive)}
              onClick={() => handleSwitchMode('object')}
            >
              授权对象
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'sample'}
              data-testid="rule-trial-mode-sample"
              className={cx(styles.modeTab, mode === 'sample' && styles.modeTabActive)}
              onClick={() => handleSwitchMode('sample')}
            >
              手填样例
            </button>
          </div>
        ) : (
          <div className={styles.gateRow}>
            <span className={styles.runBarMeta}>手填样例</span>
            {verifiedChangeId ? (
              <Button size="sm" kind="ghost" onClick={onSwitchToChangeView}>
                切回改动单
              </Button>
            ) : canOpenChange && onRequestChangeToTrial ? (
              <Button size="sm" kind="ghost" onClick={onRequestChangeToTrial}>
                选择改动单对照
              </Button>
            ) : null}
          </div>
        )}
      </div>

      <div className={styles.cardBody}>
        {mode === 'object' ? (
          <div className={cx(styles.runForm, canInlineSubjectWithParam && styles.runFormInlinePair)}>
            <div
              className={cx(
                styles.subjectField,
                canInlineSubjectWithParam && styles.subjectFieldInline,
              )}
            >
              <div className={styles.fieldHeader}>
                <span className={styles.fieldLabel}>
                  {subjectDisplayName}
                  <span className={styles.fieldRequired} aria-hidden="true">
                    *
                  </span>
                </span>
                {selectedKeys.length > 1 ? (
                  <span className={styles.fieldMeta}>
                    已选 {selectedKeys.length}/{MAX_TRIAL_BATCH}
                  </span>
                ) : (
                  canQueryObjects &&
                  !referencesLoading &&
                  !candidatesLoading &&
                  !candidatesError &&
                  (candidates.length > 0 || selectedKeys.length > 0) &&
                  !multiObjectMode && (
                    <span className={styles.subjectHeaderActions}>
                      {selectedKeys.length === 1 &&
                        (addableSelectOptions.length > 0 || Boolean(queryNextCursor)) && (
                          <Button
                            size="sm"
                            kind="ghost"
                            icon={IconPlus}
                            data-testid="rule-trial-add-object-btn"
                            onClick={() => setMultiObjectMode(true)}
                          >
                            添加对象
                          </Button>
                        )}
                      {queryNextCursor && (
                        <Button
                          size="sm"
                          kind="ghost"
                          loading={candidatesLoadingMore}
                          disabled={candidatesLoadingMore}
                          onClick={() => void handleLoadMoreCandidates()}
                        >
                          加载更多
                        </Button>
                      )}
                      <Button
                        size="sm"
                        kind="ghost"
                        icon={GSearch}
                        onClick={() => setLookupOpen((prev) => !prev)}
                      >
                        {lookupOpen ? '收起查找' : '按名查找'}
                      </Button>
                    </span>
                  )
                )}
              </div>

              {referencesLoading || candidatesLoading ? (
                <span className={styles.fieldMeta} role="status">
                  正在加载可选「{subjectDisplayName}」…
                </span>
              ) : candidatesError && candidatesErrorMessage && !objectUnavailableMessage &&
                !isSubjectNotFoundInPublished ? (
                <ErrorNotice
                  message={candidatesErrorMessage}
                  requestId={candidatesError.requestId ?? undefined}
                  action={
                    <Button size="sm" kind="secondary" onClick={() => void loadInitialCandidates(true)}>
                      重试
                    </Button>
                  }
                />
              ) : objectUnavailableMessage || isSubjectNotFoundInPublished ||
                (candidates.length === 0 && selectedKeys.length === 0) ? (
                <div className={styles.emptyObjectsRow}>
                  <span>
                    {objectUnavailableMessage ?? candidatesErrorMessage ??
                      `当前范围下没有可读的「${subjectDisplayName}」。`}
                  </span>
                  <div className={styles.runBarLeft}>
                    <Button
                      size="sm"
                      kind="secondary"
                      data-testid="rule-trial-switch-sample-btn"
                      onClick={() => handleSwitchMode('sample')}
                    >
                      改用手填样例
                    </Button>
                    {canQueryObjects && (
                      <Button size="sm" kind="ghost" onClick={() => void loadInitialCandidates(true)}>
                        刷新
                      </Button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  {!multiObjectMode && selectedKeys.length <= 1 ? (
                    <div className={styles.subjectControls}>
                      <div className={styles.subjectSelectWrap}>
                        <Select
                          size="sm"
                          aria-label={`选择${subjectDisplayName}`}
                          options={singleSelectOptions}
                          value={selectedKeys[0] !== undefined ? encodeObjectKey(selectedKeys[0]) : null}
                          placeholder={`选择${subjectDisplayName}`}
                          error={validationErrors.keys}
                          onValueChange={handleSelectSingleObject}
                        />
                      </div>
                    </div>
                  ) : (
                    <>
                      {selectedKeys.length > 0 && (
                        <ul className={styles.selectedChips} aria-label="已选主体对象">
                          {selectedKeys.map((key) => {
                            const encoded = encodeObjectKey(key);
                            const opt = candidateMap.get(encoded);
                            const keyText = formatObjectKeyText(key);
                            const title = opt?.title ?? keyText;
                            return (
                              <li key={encoded} className={styles.selectedChip}>
                                <span>{title}</span>
                                {title !== keyText && (
                                  <code className={styles.chipKey}>{keyText}</code>
                                )}
                                <button
                                  type="button"
                                  className={styles.chipRemove}
                                  aria-label={`移除 ${title}`}
                                  onClick={() => handleRemoveObjectKey(encoded)}
                                >
                                  <IconClose size={12} />
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      <div className={styles.subjectControls}>
                        {selectedKeys.length < MAX_TRIAL_BATCH && addableSelectOptions.length > 0 && (
                          <div className={styles.subjectSelectWrap}>
                            <Select
                              size="sm"
                              aria-label={`继续添加${subjectDisplayName}`}
                              options={addableSelectOptions}
                              value={null}
                              placeholder={`再选一个${subjectDisplayName}加入`}
                              error={validationErrors.keys}
                              onValueChange={(encoded) => {
                                if (!encoded) {
                                  return;
                                }
                                const found = candidateMap.get(encoded);
                                if (found) {
                                  handleAddObjectKey(found);
                                }
                              }}
                            />
                          </div>
                        )}
                        {queryNextCursor && selectedKeys.length < MAX_TRIAL_BATCH && (
                          <Button
                            size="sm"
                            kind="ghost"
                            loading={candidatesLoadingMore}
                            disabled={candidatesLoadingMore}
                            onClick={() => void handleLoadMoreCandidates()}
                          >
                            加载更多
                          </Button>
                        )}
                        {selectedKeys.length < MAX_TRIAL_BATCH && (
                          <Button
                            size="sm"
                            kind="ghost"
                            icon={GSearch}
                            onClick={() => setLookupOpen((prev) => !prev)}
                          >
                            {lookupOpen ? '收起查找' : '按名查找'}
                          </Button>
                        )}
                      </div>
                      {validationErrors.keys && selectedKeys.length === 0 && (
                        <span role="alert" className={styles.fieldError}>
                          {validationErrors.keys}
                        </span>
                      )}
                    </>
                  )}

                  {lookupOpen && (
                    <div className={styles.lookupPanel} data-testid="rule-trial-lookup-panel">
                      <div className={styles.lookupSearchRow}>
                        <div className={styles.lookupInputWrap}>
                          <Input
                            size="sm"
                            leadingIcon={GSearch}
                            aria-label={`按名称或编码查找${subjectDisplayName}`}
                            placeholder={`输入${subjectDisplayName}名称或编码`}
                            value={lookupInput}
                            onChange={(event) => setLookupInput(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                void handleLookupObjects();
                              }
                            }}
                          />
                        </div>
                        <Button
                          size="sm"
                          kind="secondary"
                          loading={lookupLoading}
                          disabled={lookupLoading || !lookupInput.trim()}
                          onClick={() => void handleLookupObjects()}
                        >
                          查找
                        </Button>
                      </div>
                      {lookupStatusMessage && (
                        <span className={styles.lookupStatus} role="status">
                          {lookupStatusMessage}
                        </span>
                      )}
                      {lookupResults.length > 0 && (
                        <ul className={styles.lookupList}>
                          {lookupResults.map((item) => {
                            const isPicked = selectedEncodedSet.has(item.encodedKey);
                            const keyText = formatObjectKeyText(item.key);
                            return (
                              <li key={item.encodedKey} className={styles.lookupItem}>
                                <span className={styles.lookupItemInfo}>
                                  <span className={styles.lookupItemTitle}>{item.title}</span>
                                  {item.code && <code className={styles.chipKey}>{item.code}</code>}
                                  {item.title !== keyText && item.code !== keyText && (
                                    <code className={styles.chipKey}>{keyText}</code>
                                  )}
                                </span>
                                <div className={styles.runBarLeft}>
                                  {isPicked ? (
                                    <span className={styles.fieldMeta}>已选</span>
                                  ) : (
                                    <>
                                      {!multiObjectMode && (
                                        <Button
                                          size="sm"
                                          kind="ghost"
                                          onClick={() => handleReplaceSingleObject(item)}
                                        >
                                          选用
                                        </Button>
                                      )}
                                      {(multiObjectMode || selectedKeys.length >= 1) && (
                                        <Button
                                          size="sm"
                                          kind="ghost"
                                          disabled={selectedKeys.length >= MAX_TRIAL_BATCH}
                                          onClick={() => {
                                            setMultiObjectMode(true);
                                            handleAddObjectKey(item);
                                          }}
                                        >
                                          加入
                                        </Button>
                                      )}
                                    </>
                                  )}
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            {parameters.map((param) => (
              <div key={param.key} className={styles.fieldBlock}>
                <div className={styles.fieldHeader}>
                  <span className={styles.fieldLabel}>
                    {param.label}
                    <span className={styles.fieldRequired} aria-hidden="true">
                      *
                    </span>
                  </span>
                  <span className={styles.fieldMeta}>
                    {formatFieldMetaText(param, businessTimezone, false)}
                  </span>
                </div>
                {renderScalarInput(
                  param,
                  paramValues[param.key] ?? '',
                  (next) => handleParamChange(param.key, next),
                  validationErrors[`param:${param.key}`],
                  '参数',
                )}
              </div>
            ))}
          </div>
        ) : (
          <div className={styles.sampleGroups} data-testid="rule-trial-sample-groups">
            {sampleGroups.map((group, groupIndex) => (
              <div key={group.id} className={styles.sampleGroupCard}>
                <div className={styles.sampleGroupHeader}>
                  <span className={styles.sampleGroupTitle}>样例 {groupIndex + 1}</span>
                  {sampleGroups.length > 1 && (
                    <Button
                      size="sm"
                      kind="ghost"
                      onClick={() => {
                        invalidateTrialOutput();
                        setSampleGroups((prev) => prev.filter((_, idx) => idx !== groupIndex));
                        setValidationErrors({});
                      }}
                    >
                      删除
                    </Button>
                  )}
                </div>

                {allInputs.length === 0 ? (
                  <span className={styles.fieldMeta}>此定义无输入。</span>
                ) : (
                  <div className={styles.runForm}>
                    {allInputs.map((field) => {
                      if (field.type === 'objects') {
                        const listDraft = group.objectLists[field.key] ?? {
                          isNull: false,
                          rows: [],
                        };
                        const columns = field.objectColumns ?? [];
                        return (
                          <div key={field.key} className={styles.sampleObjectListBlock}>
                            <div className={styles.sampleObjectHeader}>
                              <div className={styles.fieldHeader}>
                                <span className={styles.fieldLabel}>{field.label}</span>
                                <span className={styles.fieldMeta}>
                                  {formatFieldMetaText(field, businessTimezone, true)}
                                </span>
                              </div>
                              <div className={styles.sampleObjectActions}>
                                <Button
                                  size="sm"
                                  kind="ghost"
                                  onClick={() =>
                                    handleToggleSampleObjectNull(
                                      groupIndex,
                                      field.key,
                                      !listDraft.isNull,
                                    )
                                  }
                                >
                                  {listDraft.isNull ? '改填列表' : '设为无值'}
                                </Button>
                                {!listDraft.isNull && (
                                  <Button
                                    size="sm"
                                    kind="secondary"
                                    icon={IconPlus}
                                    onClick={() =>
                                      handleAddSampleObjectRow(groupIndex, field.key, columns)
                                    }
                                  >
                                    添加行
                                  </Button>
                                )}
                              </div>
                            </div>

                            {listDraft.isNull ? (
                              <div className={styles.emptyRowsHint}>当前为无值</div>
                            ) : listDraft.rows.length === 0 ? (
                              <div className={styles.emptyRowsHint}>当前为 0 行空列表</div>
                            ) : (
                              <div className={styles.inlineTableScroller}>
                                <table className={styles.inlineTable}>
                                  <thead>
                                    <tr>
                                      <th>
                                        主键
                                        <span className={styles.fieldRequired} aria-hidden="true">
                                          *
                                        </span>
                                      </th>
                                      {columns.map((col) => (
                                        <th key={col.key}>
                                          {col.label}
                                          {col.unit ? `（${col.unit}）` : ''}
                                        </th>
                                      ))}
                                      <th aria-label="操作" />
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {listDraft.rows.map((row, rowIndex) => (
                                      <tr key={row.id}>
                                        <td>
                                          <Input
                                            size="sm"
                                            type="text"
                                            inputMode={
                                              field.objectKeyType === 'integer'
                                                ? 'numeric'
                                                : undefined
                                            }
                                            monospace
                                            aria-label={`样例 ${groupIndex + 1} ${field.label} 第 ${rowIndex + 1} 行主键`}
                                            value={row.key}
                                            error={
                                              validationErrors[
                                                `sample:${groupIndex}:${field.key}:${rowIndex}:key`
                                              ]
                                            }
                                            onChange={(event) =>
                                              handleUpdateSampleObjectRowKey(
                                                groupIndex,
                                                field.key,
                                                row.id,
                                                rowIndex,
                                                event.target.value,
                                              )
                                            }
                                          />
                                        </td>
                                        {columns.map((col) => {
                                          const colErr =
                                            validationErrors[
                                              `sample:${groupIndex}:${field.key}:${rowIndex}:${col.key}`
                                            ];
                                          const colVal = row.values[col.key] ?? '';
                                          const colAria = `样例 ${groupIndex + 1} ${field.label} 第 ${rowIndex + 1} 行 ${col.label}`;
                                          return (
                                            <td key={col.key}>
                                              {col.baseType === 'boolean' ? (
                                                <Select
                                                  size="sm"
                                                  aria-label={colAria}
                                                  options={NULLABLE_BOOL_OPTIONS}
                                                  value={colVal || TRIAL_BOOL_NULL_VALUE}
                                                  error={colErr}
                                                  onValueChange={(next) =>
                                                    handleUpdateSampleObjectRowCol(
                                                      groupIndex,
                                                      field.key,
                                                      row.id,
                                                      rowIndex,
                                                      col.key,
                                                      next ?? TRIAL_BOOL_NULL_VALUE,
                                                    )
                                                  }
                                                />
                                              ) : col.baseType === 'date' ? (
                                                <Input
                                                  size="sm"
                                                  type="date"
                                                  aria-label={colAria}
                                                  value={colVal}
                                                  error={colErr}
                                                  onChange={(event) =>
                                                    handleUpdateSampleObjectRowCol(
                                                      groupIndex,
                                                      field.key,
                                                      row.id,
                                                      rowIndex,
                                                      col.key,
                                                      event.target.value,
                                                    )
                                                  }
                                                />
                                              ) : (
                                                <Input
                                                  size="sm"
                                                  type="text"
                                                  inputMode={
                                                    col.baseType === 'integer'
                                                      ? 'numeric'
                                                      : col.baseType === 'decimal'
                                                        ? 'decimal'
                                                        : undefined
                                                  }
                                                  monospace={
                                                    col.baseType === 'integer' ||
                                                    col.baseType === 'decimal' ||
                                                    col.baseType === 'timestamp'
                                                  }
                                                  placeholder={
                                                    col.baseType === 'timestamp'
                                                      ? businessTimezone
                                                        ? 'YYYY-MM-DD HH:mm:ss'
                                                        : 'YYYY-MM-DDTHH:mm:ss+08:00'
                                                      : undefined
                                                  }
                                                  aria-label={colAria}
                                                  value={colVal}
                                                  error={colErr}
                                                  onChange={(event) =>
                                                    handleUpdateSampleObjectRowCol(
                                                      groupIndex,
                                                      field.key,
                                                      row.id,
                                                      rowIndex,
                                                      col.key,
                                                      event.target.value,
                                                    )
                                                  }
                                                />
                                              )}
                                            </td>
                                          );
                                        })}
                                        <td className={styles.inlineActionCell}>
                                          <Button
                                            size="sm"
                                            kind="ghost"
                                            icon={IconClose}
                                            aria-label={`删除第 ${rowIndex + 1} 行`}
                                            onClick={() =>
                                              handleRemoveSampleObjectRow(
                                                groupIndex,
                                                field.key,
                                                row.id,
                                              )
                                            }
                                          />
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>
                        );
                      }

                      return (
                        <div key={field.key} className={styles.fieldBlock}>
                          <div className={styles.fieldHeader}>
                            <span className={styles.fieldLabel}>
                              {field.label}
                              {field.isParameter && (
                                <span className={styles.fieldRequired} aria-hidden="true">
                                  *
                                </span>
                              )}
                            </span>
                            <span className={styles.fieldMeta}>
                              {formatFieldMetaText(field, businessTimezone, true)}
                            </span>
                          </div>
                          {renderScalarInput(
                            field,
                            group.scalars[field.key] ?? '',
                            (next) => handleSampleScalarChange(groupIndex, field.key, next),
                            validationErrors[`sample:${groupIndex}:${field.key}`],
                            `样例 ${groupIndex + 1}`,
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        <div className={styles.runBar}>
          <div className={styles.runBarLeft}>
            <Button
              size="sm"
              kind="primary"
              icon={IconRun}
              loading={running}
              disabled={
                running ||
                (!changeId && !currentRelease) ||
                publishedLoading ||
                (mode === 'object' && (!canQueryObjects || selectedKeys.length === 0))
              }
              data-testid="rule-trial-run-btn"
              onClick={() => void handleRunTrial()}
            >
              {running ? '试算中…' : '运行'}
            </Button>
            {mode === 'sample' && sampleGroups.length < MAX_TRIAL_BATCH && (
              <Button
                size="sm"
                kind="ghost"
                icon={IconPlus}
                data-testid="rule-trial-add-sample-btn"
                onClick={() => {
                  invalidateTrialOutput();
                  setSampleGroups((prev) => {
                    const seed: Record<string, string> = { ...paramValues };
                    const first = prev[0];
                    if (first) {
                      for (const param of parameters) {
                        const existing = first.scalars[param.key];
                        if (existing !== undefined && existing !== '') {
                          seed[param.key] = existing;
                        }
                      }
                    }
                    return [...prev, createEmptySampleGroup(nextLocalId('sample'), allInputs, seed)];
                  });
                }}
              >
                添加样例（{sampleGroups.length}/{MAX_TRIAL_BATCH}）
              </Button>
            )}
            {result && hasPublishedComparison && changedItemsCount === 0 && (
              <span className={styles.runBarMeta}>两版一致</span>
            )}
            {result && hasPublishedComparison && result.items.length > 1 && changedItemsCount > 0 && (
              <span className={styles.tagChanged}>
                {changedItemsCount}/{result.items.length} 项有变化
              </span>
            )}
          </div>
          {publishedLoading && <span className={styles.runBarMeta}>正在核对已发布版本…</span>}
        </div>

        {describedProblem && trialProblem && (
          <div data-testid="rule-trial-error">
            <ErrorNotice
              message={describedProblem.summary}
              requestId={trialProblem.requestId ?? undefined}
              action={
                trialProblem.retryable ||
                trialProblem.code === 'rate_limited' ||
                trialProblem.code === 'query_timeout' ||
                trialProblem.code === 'dependency_unavailable' ? (
                  <Button size="sm" kind="secondary" onClick={() => void handleRunTrial()}>
                    重试
                  </Button>
                ) : undefined
              }
            />
            {describedProblem.fieldItems.length > 0 && (
              <ul className={styles.fieldErrorList}>
                {describedProblem.fieldItems.map((item, idx) => (
                  <li key={`${item.label}-${idx}`}>
                    {item.label ? (
                      <>
                        <strong>{item.label}</strong>：{item.reason}
                      </>
                    ) : (
                      item.reason
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {result && (
          <div className={styles.runResult} data-testid="rule-trial-result">
            {!result.sample && result.missingKeys && result.missingKeys.length > 0 && (
              <div className={styles.missingBox} role="status">
                <strong>未读到的对象（{result.missingKeys.length}）</strong>
                <ul className={styles.missingList}>
                  {result.missingKeys.map((missing, idx) => {
                    const encoded = encodeObjectKey(missing.key);
                    const opt = candidateMap.get(encoded);
                    const keyText = formatObjectKeyText(missing.key);
                    const label = opt?.title || keyText;
                    return (
                      <li key={`${encoded}-${idx}`}>
                        {label}：{formatMissingObjectReason(missing.reason)}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {result.items.map((item, idx) => {
              const values = item.draft ?? item.published;
              if (!values) return null;
              const changedSet = new Set(item.changed ?? []);
              const outputList = collectTrialOutputs(draftDoc, publishedDoc, item);
              const itemHasPublished = Boolean(hasPublishedComparison && item.published);
              const isSingleItem = result.items.length === 1;
              const keyLabel = (() => {
                if (result.sample) {
                  return `样例 ${item.sampleIndex ?? idx + 1}`;
                }
                if (item.key !== undefined) {
                  const encoded = encodeObjectKey(item.key);
                  const opt = candidateMap.get(encoded);
                  const keyText = formatObjectKeyText(item.key);
                  const title = opt?.title ?? keyText;
                  const duplicatedTitle = (multiObjectTitleCounts.get(title) ?? 0) > 1;
                  return duplicatedTitle && title !== keyText ? `${title}（${keyText}）` : title;
                }
                return `对象 ${idx + 1}`;
              })();

              return (
                <div
                  key={
                    result.sample
                      ? `sample-${item.sampleIndex ?? idx}`
                      : `key-${item.key !== undefined ? encodeObjectKey(item.key) : idx}`
                  }
                  className={isSingleItem ? styles.singleResultBlock : styles.resultItem}
                >
                  {!isSingleItem && (
                    <div className={styles.resultItemHeader}>
                      <span className={styles.resultItemTitle}>{keyLabel}</span>
                    </div>
                  )}

                  {item.published?.failed && (
                    <div className={styles.runFail} role="status">
                      <span className={styles.runFailType}>
                        {publishedColTitle} 运行异常：{item.published.failed.type}
                      </span>
                      <span className={styles.runFailMsg}>{item.published.failed.message}</span>
                    </div>
                  )}

                  {item.draft?.failed && (
                    <div className={styles.runFail} role="status">
                      <span className={styles.runFailType}>
                        {itemHasPublished ? `${draftColTitle} 运行异常：` : '运行异常：'}
                        {item.draft.failed.type}
                      </span>
                      <span className={styles.runFailMsg}>{item.draft.failed.message}</span>
                    </div>
                  )}

                  <div className={styles.runTableScroller}>
                    <table className={styles.runTable}>
                      <thead>
                        <tr>
                          <th>输出</th>
                          {itemHasPublished ? (
                            <>
                              <th>{publishedColTitle}</th>
                              <th>{draftColTitle}</th>
                            </>
                          ) : (
                            <th>{singleColTitle}</th>
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {outputList.map((outMeta) => {
                          const isChanged = itemHasPublished && changedSet.has(outMeta.key);
                          return (
                            <tr
                              key={outMeta.key}
                              className={isChanged ? styles.rowChanged : undefined}
                            >
                              <td>
                                <div className={styles.outputLabelCell}>
                                  <span>{outMeta.label}</span>
                                  {isChanged && <span className={styles.tagChanged}>变化</span>}
                                </div>
                              </td>
                              {itemHasPublished ? (
                                <>
                                  <td>
                                    {renderOutputCell(
                                      item.published?.outputs?.[outMeta.key],
                                      outMeta.type,
                                      outMeta.unit,
                                      isPublishedExpression,
                                    )}
                                  </td>
                                  <td>
                                    {renderOutputCell(
                                      values.outputs?.[outMeta.key],
                                      outMeta.type,
                                      outMeta.unit,
                                      isDraftExpression,
                                    )}
                                  </td>
                                </>
                              ) : (
                                <td>
                                  {renderOutputCell(
                                    values.outputs?.[outMeta.key],
                                    outMeta.type,
                                    outMeta.unit,
                                    isDraftExpression,
                                  )}
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <details className={styles.basisDetails}>
                    <summary className={styles.detailsSummary}>
                      <span className={styles.detailsSummaryLeft}>
                        <IconChevronRight size={13} className={styles.detailsChevron} />
                        <span>输入依据</span>
                      </span>
                    </summary>
                    <div className={styles.detailsBody}>
                      {renderInputsBasisTable(
                        values,
                        itemHasPublished ? item.published : undefined,
                        publishedColTitle,
                        draftColTitle,
                      )}
                    </div>
                  </details>
                </div>
              );
            })}

            <details className={styles.metaDetails} data-testid="rule-trial-meta">
              <summary className={styles.detailsSummary}>
                <span className={styles.detailsSummaryLeft}>
                  <IconChevronRight size={13} className={styles.detailsChevron} />
                  <span>{result.sample ? '执行信息' : '回执、数据范围与水位'}</span>
                </span>
              </summary>
              <div className={styles.detailsBody}>
                <dl className={styles.kvList}>
                  {!result.sample && (
                    <>
                      <dt>读取发布</dt>
                      <dd>发布 {result.release}</dd>
                    </>
                  )}
                  {result.publishedVersion && (
                    <>
                      <dt>已发布定义</dt>
                      <dd>发布 {result.publishedVersion}</dd>
                    </>
                  )}
                  {result.changeRevision !== undefined && (
                    <>
                      <dt>草稿版本</dt>
                      <dd>r{result.changeRevision}</dd>
                    </>
                  )}
                  {trialResponse?.requestId && (
                    <>
                      <dt>请求编号</dt>
                      <dd>
                        <CopyCodeLine label="请求编号" value={trialResponse.requestId} />
                      </dd>
                    </>
                  )}
                  {!result.sample && result.receipt && (
                    <>
                      <dt>试算回执</dt>
                      <dd>
                        <CopyCodeLine label="试算回执" value={result.receipt} />
                      </dd>
                    </>
                  )}
                  {!result.sample && result.dataSnapshot && (
                    <>
                      <dt>读取清单</dt>
                      <dd>
                        <code className={styles.monoCode}>{result.dataSnapshot}</code>
                      </dd>
                    </>
                  )}
                  {!result.sample && result.dataVersion && (
                    <>
                      <dt>数据版本</dt>
                      <dd>
                        <code className={styles.monoCode}>{result.dataVersion}</code>
                      </dd>
                    </>
                  )}
                  {!result.sample && result.rowScope && result.rowScope.length > 0 && (
                    <>
                      <dt>可见数据范围</dt>
                      <dd>
                        <ul className={styles.plainList}>
                          {result.rowScope.map((scope, idx) => (
                            <li key={`${scope.objectType}-${idx}`}>
                              {formatRowScopeLine(scope, refMap)}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </>
                  )}
                  {!result.sample && result.freshness && result.freshness.length > 0 && (
                    <>
                      <dt>数据水位</dt>
                      <dd>
                        <ul className={styles.plainList}>
                          {result.freshness.map((fresh, idx) => (
                            <li key={`${fresh.objectType}-${idx}`}>
                              {formatFreshnessLine(fresh, refMap, businessTimezone)}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </>
                  )}
                  {!result.sample && result.withheld && result.withheld.length > 0 && (
                    <>
                      <dt>未开放字段</dt>
                      <dd>
                        <ul className={styles.plainList}>
                          {result.withheld.map((col, idx) => (
                            <li key={`${col.objectType}-${col.property}-${idx}`}>
                              {formatWithheldLine(col, refMap)}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </>
                  )}
                  {!result.sample && result.issues && result.issues.length > 0 && (
                    <>
                      <dt>数据提醒</dt>
                      <dd>
                        <ul className={styles.plainList}>
                          {result.issues.map((issue, idx) => (
                            <li key={`${issue.objectType}-${idx}`}>
                              {formatValueIssueLine(issue, refMap)}
                            </li>
                          ))}
                        </ul>
                      </dd>
                    </>
                  )}
                </dl>
              </div>
            </details>
          </div>
        )}
      </div>
    </section>
  );
}
