// 函数与查询登记 / 重新登记四步向导：列仓、预检、核对输入输出与换版差异、配置业务与口径字段并按条件版本保存草稿。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useActiveChange, useWorkspace, useWritableChange } from '../../../app/WorkspaceContext';
import { resolveDomainName } from '../../../shared/api/changes';
import {
  checkDefinitionName,
  formatDefinitionRevisionEtag,
  type SaveObjectDraftPrecondition,
} from '../../../shared/api/definitions';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
} from '../../../shared/api/requests';
import {
  buildFunctionRepositoryQueryKey,
  buildRuleReferencesQueryKey,
  createFunctionDraft,
  EMPTY_FUNCTION_REFERENCES,
  extractFunctionReferenceIds,
  fetchFunctionReferences,
  type FunctionEntry,
  type FunctionReferenceMap,
  getRuleDefinition,
  invalidateRuleQueries,
  isAttributionPreview,
  isFunctionPreview,
  isModelingAttributionDetail,
  isModelingFunctionDetail,
  isModelingQueryDetail,
  isQueryPreview,
  isSavedAttributionDraft,
  isSavedFunctionDraft,
  listAllFunctionRepositoryEntries,
  previewFunctionRegistration,
  type RuleDetailRecord,
  type RuleOrQueryDraft,
  type RuleOrQueryDraftReceipt,
  type RuleOrQueryPreview,
  type SavedRuleOrQueryDraft,
  saveFunctionDraft,
} from '../../../shared/api/rules';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GRule,
  GSearch,
  IconAlertTriangle,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconRefresh,
  Input,
  Select,
  type SelectOption,
  StepDialog,
  type StepDialogFocusTarget,
  type StepDialogStep,
  Textarea,
} from '../../../shared/ui';
import {
  areSavedQueryDocsConsistent,
  buildQueryChangeDiffs,
  buildQueryColumnMappings,
  buildQueryConflictComparisonRows,
  buildQueryDraftPayload,
  buildQueryFormFromPreview,
  formatQueryFilter,
  formatQueryMetric,
  formatViewPath,
  mapQueryPointerToSection,
  QUERY_OPERATION_LABELS,
  queryCategoryLabel,
  reconcileQueryFormWithPreview,
  resolveQueryPropertyName,
  validateQueryForm,
} from '../model/queryModel';
import {
  areSavedAttributionDocsConsistent,
  areSavedFunctionDocsConsistent,
  buildAttributionChangeDiffs,
  buildAttributionConflictComparisonRows,
  buildAttributionDraftPayload,
  buildAttributionFormFromPreview,
  buildConflictComparisonRows,
  buildFunctionChangeDiffs,
  buildFunctionDraftPayload,
  buildPreviewRiskNotices,
  buildRuleFormFromPreview,
  formatAttributionBasisDisplay,
  formatComparableGroupSummary,
  ENTRY_TYPE_LABELS,
  formatExpressionCasesSummary,
  formatFunctionInputSource,
  formatTypeWithUnit,
  formatValidRange,
  mapFunctionPointerToField,
  METRIC_DIRECTION_LABELS,
  NONE_OPTION_VALUE,
  parseAliasesText,
  reconcileAttributionFormWithPreview,
  reconcileRuleFormWithPreview,
  resolveObjectDisplayName,
  RULE_CATEGORY_LABELS,
  RULE_IMPL_KIND_LABELS,
  type RuleApiNameCheckState,
  type RuleFieldIssue,
  type RuleFormAutoSnapshot,
  type RuleFormState,
  shouldAutoExpandComparableGroup,
  shouldAutoExpandRuleTechSettings,
  validateRuleApiNameFormat,
  validateRuleForm,
} from '../model/ruleModel';
import styles from '../RulesPage.module.css';

export interface RegisterRuleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: 'create' | 'reregister';
  domainId: string;
  /** 重新登记时须传入当前改动单视图下的最新记录；新建登记为 null。 */
  existingRecord: RuleDetailRecord | null;
  onCommitted: (receipt: RuleOrQueryDraftReceipt, mode: 'create' | 'reregister') => void;
}

type WizardStepId = 'select' | 'review' | 'metadata' | 'confirm';
type SavePhase = 'idle' | 'saving' | 'uncertain' | 'conflict' | 'error';

interface PendingSavePlan {
  readonly mode: 'create' | 'reregister';
  readonly changeId: string;
  readonly stableId: string | null;
  readonly precondition: SaveObjectDraftPrecondition | null;
  readonly idempotencyKey: string;
  readonly payload: RuleOrQueryDraft;
}

type ConflictState =
  | {
      readonly phase: 'blocked';
      readonly message: string;
    }
  | {
      readonly phase: 'rechecking';
    }
  | {
      readonly phase: 'recheck_failed';
      readonly message: string;
      readonly requestId: string | null;
    }
  | {
      readonly phase: 'reviewing';
      readonly latestEtag: string;
      readonly latestDoc: SavedRuleOrQueryDraft;
      readonly latestBasisLabel?: string;
      readonly latestRevision: number | null;
      readonly confirmed: boolean;
    };

interface ServerRuleFieldIssue extends RuleFieldIssue {
  readonly stepId: 'select' | 'review' | 'metadata';
}

type DefinitionVariant = 'function' | 'attribution' | 'query';

function getSavedDocVariant(doc: SavedRuleOrQueryDraft | null): DefinitionVariant | null {
  if (!doc) {
    return null;
  }
  if (doc.kind === 'query') {
    return 'query';
  }
  return doc.implementation.kind === 'attribution' ? 'attribution' : 'function';
}

function getPreviewVariant(preview: RuleOrQueryPreview): DefinitionVariant {
  if (isQueryPreview(preview)) {
    return 'query';
  }
  return isAttributionPreview(preview) ? 'attribution' : 'function';
}

const ALL_IMPL_FILTER_OPTIONS: SelectOption<string>[] = [
  { value: 'all', label: '全部类型' },
  { value: 'expression', label: ENTRY_TYPE_LABELS.expression },
  { value: 'python', label: ENTRY_TYPE_LABELS.python },
  { value: 'view', label: ENTRY_TYPE_LABELS.view },
  { value: 'attribution', label: ENTRY_TYPE_LABELS.attribution },
];

const FUNCTION_IMPL_FILTER_OPTIONS: SelectOption<string>[] = [
  { value: 'all', label: '全部类型' },
  { value: 'expression', label: ENTRY_TYPE_LABELS.expression },
  { value: 'python', label: ENTRY_TYPE_LABELS.python },
];

function areSavedDocsConsistent(
  a: SavedRuleOrQueryDraft,
  b: SavedRuleOrQueryDraft | undefined,
): boolean {
  if (!b) {
    return false;
  }
  if (a.kind === 'query' && b.kind === 'query') {
    return areSavedQueryDocsConsistent(a, b);
  }
  if (isSavedAttributionDraft(a) && isSavedAttributionDraft(b)) {
    return areSavedAttributionDocsConsistent(a, b);
  }
  if (isSavedFunctionDraft(a) && isSavedFunctionDraft(b)) {
    return areSavedFunctionDocsConsistent(a, b);
  }
  return false;
}

const CATEGORY_OPTIONS: SelectOption<'rule' | 'metric'>[] = [
  { value: 'rule', label: RULE_CATEGORY_LABELS.rule },
  { value: 'metric', label: RULE_CATEGORY_LABELS.metric },
];

const DIRECTION_OPTIONS: SelectOption<'min' | 'max'>[] = [
  { value: 'min', label: '越小越好' },
  { value: 'max', label: '越大越好' },
];

const EMPTY_FORM: RuleFormState = {
  name: '',
  apiName: '',
  aliasesText: '',
  description: '',
  category: 'rule',
  outputMetrics: {},
  mandatory: null,
  preferences: [],
  defaultMetric: null,
};

function makeEntryKey(entry: Pick<FunctionEntry, 'package' | 'version' | 'entry'>): string {
  return `${entry.package}\0${entry.version}\0${entry.entry}`;
}

function isUncertainWriteError(error: unknown): boolean {
  if (!(error instanceof ApiProblemError)) {
    return true;
  }
  const status = error.problem.status;
  return status === 0 || status === 408 || status === 429 || status >= 500 || error.problem.retryable;
}

function compareVersionDesc(a: string, b: string): number {
  const partsA = a.split(/[.-]/);
  const partsB = b.split(/[.-]/);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const segA = partsA[i] ?? '';
    const segB = partsB[i] ?? '';
    const numA = /^\d+$/.test(segA) ? Number.parseInt(segA, 10) : null;
    const numB = /^\d+$/.test(segB) ? Number.parseInt(segB, 10) : null;
    if (numA !== null && numB !== null && numA !== numB) {
      return numB - numA;
    }
    if (segA !== segB) {
      return segB.localeCompare(segA, 'en');
    }
  }
  return 0;
}

/** 渲染四步登记/重新登记向导弹窗，保持输入状态并在保存期间严格防御并发与选单切换串写。 */
export function RegisterRuleDialog({
  open,
  onOpenChange,
  mode,
  domainId,
  existingRecord,
  onCommitted,
}: RegisterRuleDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();

  const businessTimezone = session.settings.businessTimezone;
  const writableChangeId = writableChange?.id ?? null;
  const activeScopeKey = activeChange.scopeKey;

  const existingModelingDoc: SavedRuleOrQueryDraft | null =
    existingRecord && isModelingFunctionDetail(existingRecord.data)
      ? existingRecord.data.document
      : existingRecord && isModelingAttributionDetail(existingRecord.data)
        ? existingRecord.data.document
        : existingRecord && isModelingQueryDetail(existingRecord.data)
          ? existingRecord.data.document
          : null;
  const existingVariant = getSavedDocVariant(existingModelingDoc);
  const existingStableId = mode === 'reregister' ? (existingModelingDoc?.stableId ?? null) : null;
  const lockedApiName = mode === 'reregister' ? (existingModelingDoc?.apiName ?? '') : undefined;
  const currentRegisteredKey = existingModelingDoc
    ? makeEntryKey(existingModelingDoc.implementation)
    : null;

  const initialEtag =
    mode === 'reregister'
      ? (existingRecord?.etag ??
        (typeof existingRecord?.data.revision === 'number'
          ? formatDefinitionRevisionEtag(existingRecord.data.revision)
          : null))
      : null;

  const [stepId, setStepId] = useState<WizardStepId>('select');
  const [focusTarget, setFocusTarget] = useState<StepDialogFocusTarget | null>(null);
  const [repoSearch, setRepoSearch] = useState('');
  const [implFilter, setImplFilter] = useState<string>('all');
  const [selectedEntry, setSelectedEntry] = useState<FunctionEntry | null>(null);
  const [stepSelectHint, setStepSelectHint] = useState<string | null>(null);

  const [preview, setPreview] = useState<RuleOrQueryPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<ParsedProblem | null>(null);

  const [form, setForm] = useState<RuleFormState>(EMPTY_FORM);
  const [apiNameState, setApiNameState] = useState<RuleApiNameCheckState>('idle');
  const [techSettingsUserOpen, setTechSettingsUserOpen] = useState<boolean | null>(null);
  const [comparableGroupUserOpen, setComparableGroupUserOpen] = useState<boolean | null>(null);
  const [touchedFields, setTouchedFields] = useState<ReadonlySet<string>>(() => new Set());
  const [metadataValidationSubmitted, setMetadataValidationSubmitted] = useState(false);

  const markFieldTouched = useCallback((fieldName: string) => {
    setTouchedFields((prev) => {
      if (prev.has(fieldName)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(fieldName);
      return next;
    });
  }, []);

  const [savePhase, setSavePhase] = useState<SavePhase>('idle');
  const [saveError, setSaveError] = useState<ParsedProblem | null>(null);
  const [serverFieldIssues, setServerFieldIssues] = useState<ServerRuleFieldIssue[]>([]);
  const [conflictState, setConflictState] = useState<ConflictState | null>(null);

  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const conflictRecheckSeqRef = useRef(0);
  const conflictRecheckAbortRef = useRef<AbortController | null>(null);
  const pendingPlanRef = useRef<PendingSavePlan | null>(null);
  const activeEtagRef = useRef<string | null>(initialEtag);
  const writableChangeRef = useRef(writableChange);
  writableChangeRef.current = writableChange;
  const activeScopeKeyRef = useRef(activeScopeKey);
  activeScopeKeyRef.current = activeScopeKey;
  const formInitializedRef = useRef(false);
  const lastAutoFormRef = useRef<RuleFormAutoSnapshot | null>(null);
  const conflictStateRef = useRef<ConflictState | null>(conflictState);
  conflictStateRef.current = conflictState;
  const focusSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewAbortRef.current?.abort();
      conflictRecheckAbortRef.current?.abort();
    };
  }, []);

  // 打开周期初始化或关闭清理
  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      previewAbortRef.current?.abort();
      previewSeqRef.current += 1;
      conflictRecheckAbortRef.current?.abort();
      conflictRecheckSeqRef.current += 1;
      savingRef.current = false;
      pendingPlanRef.current = null;
      activeEtagRef.current = initialEtag;
      formInitializedRef.current = false;
      lastAutoFormRef.current = null;
      setStepId('select');
      setFocusTarget(null);
      setRepoSearch('');
      setImplFilter('all');
      setSelectedEntry(null);
      setStepSelectHint(null);
      setPreview(null);
      setPreviewLoading(false);
      setPreviewError(null);
      setForm(EMPTY_FORM);
      setApiNameState('idle');
      setTechSettingsUserOpen(null);
      setComparableGroupUserOpen(null);
      setTouchedFields(new Set());
      setMetadataValidationSubmitted(false);
      setSavePhase('idle');
      setSaveError(null);
      setServerFieldIssues([]);
      setConflictState(null);
    } else if (!open && prevOpenRef.current) {
      previewAbortRef.current?.abort();
      previewSeqRef.current += 1;
      conflictRecheckAbortRef.current?.abort();
      conflictRecheckSeqRef.current += 1;
      pendingPlanRef.current = null;
      formInitializedRef.current = false;
      lastAutoFormRef.current = null;
    }
    prevOpenRef.current = open;
  }, [open, initialEtag]);

  // 打开期间若可写改动单失效或切换，立即作废旧预检与旧提交计划防止跨单提交
  const openChangeIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!open) {
      openChangeIdRef.current = null;
      return;
    }
    if (!writableChangeId) {
      previewAbortRef.current?.abort();
      conflictRecheckAbortRef.current?.abort();
      pendingPlanRef.current = null;
      onOpenChange(false);
      return;
    }
    if (openChangeIdRef.current && openChangeIdRef.current !== writableChangeId) {
      previewAbortRef.current?.abort();
      previewSeqRef.current += 1;
      conflictRecheckAbortRef.current?.abort();
      conflictRecheckSeqRef.current += 1;
      pendingPlanRef.current = null;
      formInitializedRef.current = false;
      lastAutoFormRef.current = null;
      setPreview(null);
      setPreviewError(null);
      setForm(EMPTY_FORM);
      setTechSettingsUserOpen(null);
      setComparableGroupUserOpen(null);
      setTouchedFields(new Set());
      setMetadataValidationSubmitted(false);
      setSavePhase('idle');
      setSaveError(null);
      setConflictState(null);
      setStepId('select');
    }
    openChangeIdRef.current = writableChangeId;
  }, [open, writableChangeId, onOpenChange]);

  // 完整列出批准目录（按 next 续页）
  const repoQueryKey = useMemo(
    () =>
      buildFunctionRepositoryQueryKey(workspace.queryScope, {
        domainScope: workspace.selectedDomainValue,
      }),
    [workspace.queryScope, workspace.selectedDomainValue],
  );

  const repoQuery = useQuery<FunctionEntry[]>({
    queryKey: repoQueryKey,
    enabled: Boolean(open && writableChangeId),
    staleTime: 15_000,
    queryFn: ({ signal }) => listAllFunctionRepositoryEntries(requestClient, signal),
  });

  const repoErrorProblem = useMemo(() => {
    if (!repoQuery.error || isAbortOrStaleError(repoQuery.error)) {
      return null;
    }
    return repoQuery.error instanceof ApiProblemError
      ? repoQuery.error.problem
      : parseProblem(null);
  }, [repoQuery.error]);

  const groupedRepoEntries = useMemo(() => {
    const entries = repoQuery.data ?? [];
    const term = repoSearch.trim().toLowerCase();
    const filtered = entries.filter((item) => {
      // 重新登记严禁跨种类换版：查询仅限 view，分摊规则仅限 attribution，普通函数仅限 expression/python
      if (mode === 'reregister' && existingVariant === 'query' && item.implementation !== 'view') {
        return false;
      }
      if (
        mode === 'reregister' &&
        existingVariant === 'attribution' &&
        item.implementation !== 'attribution'
      ) {
        return false;
      }
      if (
        mode === 'reregister' &&
        existingVariant === 'function' &&
        (item.implementation === 'view' || item.implementation === 'attribution')
      ) {
        return false;
      }
      if (implFilter !== 'all' && item.implementation !== implFilter) {
        return false;
      }
      if (!term) {
        return true;
      }
      return (
        item.package.toLowerCase().includes(term) ||
        item.version.toLowerCase().includes(term) ||
        item.entry.toLowerCase().includes(term) ||
        ENTRY_TYPE_LABELS[item.implementation].toLowerCase().includes(term)
      );
    });

    const map = new Map<string, FunctionEntry[]>();
    for (const entry of filtered) {
      const list = map.get(entry.package);
      if (list) {
        list.push(entry);
      } else {
        map.set(entry.package, [entry]);
      }
    }

    return Array.from(map.entries())
      .sort(([pkgA], [pkgB]) => pkgA.localeCompare(pkgB, 'en'))
      .map(([pkg, items]) => ({
        pkg,
        items: [...items].sort((a, b) => {
          const verDiff = compareVersionDesc(a.version, b.version);
          if (verDiff !== 0) {
            return verDiff;
          }
          return a.entry.localeCompare(b.entry, 'en');
        }),
      }));
  }, [repoQuery.data, repoSearch, implFilter, mode, existingVariant]);

  const runPreview = useCallback(
    async (entry: FunctionEntry): Promise<void> => {
      if (!writableChangeId) {
        return;
      }
      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;
      const seq = previewSeqRef.current + 1;
      previewSeqRef.current = seq;
      const launchChangeId = writableChangeId;

      setStepSelectHint(null);
      setPreviewLoading(true);
      setPreviewError(null);
      setPreview(null);
      // 冲突锁定态下不得通过重选入口绕过核对；仅在非冲突态重置保存状态
      if (conflictStateRef.current === null) {
        setSavePhase('idle');
      }
      setSaveError(null);
      setServerFieldIssues([]);
      setTouchedFields(new Set());
      setMetadataValidationSubmitted(false);
      pendingPlanRef.current = null;

      try {
        const result = await previewFunctionRegistration(
          requestClient,
          {
            change: launchChangeId,
            ...(existingStableId ? { stableId: existingStableId } : {}),
            package: entry.package,
            version: entry.version,
            entry: entry.entry,
          },
          controller.signal,
        );

        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          previewSeqRef.current !== seq ||
          writableChangeRef.current?.id !== launchChangeId
        ) {
          return;
        }

        const resultVariant = getPreviewVariant(result);
        if (mode === 'reregister' && existingVariant && resultVariant !== existingVariant) {
          setPreviewLoading(false);
          setPreview(null);
          setPreviewError({
            status: 400,
            code: 'kind_mismatch',
            title: '不能跨种类重新登记',
            detail:
              existingVariant === 'query'
                ? '当前定义为查询，重新登记仅可选择 Doris 视图入口。'
                : existingVariant === 'attribution'
                  ? '当前定义为分摊规则，重新登记仅可选择分摊规则入口。'
                  : '当前定义为规则或口径，重新登记仅可选择表达式或 Python 入口。',
            requestId: null,
            retryable: false,
            fieldErrors: [],
          });
          return;
        }

        // 在进入 React updater 前捕获首次初始化状态，避免延迟执行 updater 读到已翻转的 ref
        const shouldInitialize = !formInitializedRef.current;
        formInitializedRef.current = true;
        const prevAutoSnapshot = lastAutoFormRef.current ?? undefined;
        const nextAutoForm = isQueryPreview(result)
          ? buildQueryFormFromPreview(result, mode, lockedApiName)
          : isAttributionPreview(result)
            ? buildAttributionFormFromPreview(result, mode, lockedApiName)
            : buildRuleFormFromPreview(result, mode, lockedApiName);
        lastAutoFormRef.current = {
          name: nextAutoForm.name,
          apiName: nextAutoForm.apiName,
          aliasesText: nextAutoForm.aliasesText,
          description: nextAutoForm.description,
          category: nextAutoForm.category,
        };
        setPreview(result);
        setPreviewLoading(false);
        setForm((prev) => {
          if (shouldInitialize) {
            return nextAutoForm;
          }
          if (isQueryPreview(result)) {
            return reconcileQueryFormWithPreview(
              prev,
              result,
              mode,
              lockedApiName,
              prevAutoSnapshot,
            );
          }
          if (isAttributionPreview(result)) {
            return reconcileAttributionFormWithPreview(
              prev,
              result,
              mode,
              lockedApiName,
              prevAutoSnapshot,
            );
          }
          return reconcileRuleFormWithPreview(
            prev,
            result,
            mode,
            lockedApiName,
            prevAutoSnapshot,
          );
        });

        // 若此前已处于冲突核对态，重选版本后必须重新确认；若远端草稿再次变化则退回阻塞重核
        if (conflictStateRef.current?.phase === 'reviewing') {
          const prevReviewed = conflictStateRef.current;
          if (!areSavedDocsConsistent(prevReviewed.latestDoc, result.current)) {
            setConflictState({
              phase: 'blocked',
              message: '该定义再次更新，请重新核对。',
            });
          } else {
            setConflictState({ ...prevReviewed, confirmed: false });
          }
        }
      } catch (err) {
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          previewSeqRef.current !== seq ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        setPreviewLoading(false);
        setPreview(null);
        setPreviewError(err instanceof ApiProblemError ? err.problem : parseProblem(null));
      }
    },
    [writableChangeId, requestClient, existingStableId, existingVariant, mode, lockedApiName],
  );

  // 解析预检结果（以及重登时的 current）引用的对象、属性、链接业务名
  const previewRefIds = useMemo(
    () =>
      preview
        ? extractFunctionReferenceIds([preview.document, preview.current])
        : { objectTypeIds: [], linkIds: [] },
    [preview],
  );
  const hasPreviewRefs =
    previewRefIds.objectTypeIds.length > 0 || previewRefIds.linkIds.length > 0;

  const previewRefsQueryKey = useMemo(
    () =>
      buildRuleReferencesQueryKey(
        workspace.queryScope,
        previewRefIds,
        { changeId: preview?.changeId ?? writableChangeId, release: null },
        { domainScope: workspace.selectedDomainValue },
      ),
    [
      workspace.queryScope,
      workspace.selectedDomainValue,
      previewRefIds,
      preview?.changeId,
      writableChangeId,
    ],
  );

  const previewRefsQuery = useQuery<FunctionReferenceMap>({
    queryKey: previewRefsQueryKey,
    enabled: Boolean(open && preview && hasPreviewRefs),
    staleTime: 15_000,
    queryFn: ({ signal }) =>
      fetchFunctionReferences(
        requestClient,
        previewRefIds,
        { change: preview?.changeId ?? writableChangeId, release: null },
        signal,
      ),
  });

  const refMap = previewRefsQuery.data ?? EMPTY_FUNCTION_REFERENCES;

  // 新建模式下的顶层 API 名实时防抖查重（重登模式锁定 API 名不查重）
  const trimmedApiName = form.apiName.trim();
  const apiFormatError = mode === 'create' ? validateRuleApiNameFormat(trimmedApiName) : null;
  useEffect(() => {
    if (!open || mode !== 'create' || !writableChangeId || !preview) {
      setApiNameState('idle');
      return;
    }
    if (!trimmedApiName) {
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
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, mode, writableChangeId, preview, trimmedApiName, apiFormatError, requestClient]);

  const updateForm = useCallback((updater: (prev: RuleFormState) => RuleFormState) => {
    setForm((prev) => updater(prev));
    pendingPlanRef.current = null;
    setSaveError(null);
    setServerFieldIssues([]);
    setConflictState((prev) =>
      prev?.phase === 'reviewing' ? { ...prev, confirmed: false } : prev,
    );
    setSavePhase((prev) => {
      if (prev === 'saving' || conflictStateRef.current !== null) {
        return prev;
      }
      return 'idle';
    });
  }, []);

  const isQuery = isQueryPreview(preview);
  const isAttribution = isAttributionPreview(preview);
  const functionPreview = isFunctionPreview(preview) ? preview : null;
  const attributionPreview = isAttribution ? preview : null;
  const queryPreview = isQuery ? preview : null;

  const validation = useMemo(
    () =>
      isQuery
        ? validateQueryForm(form, mode, apiNameState)
        : isAttribution
          ? validateRuleForm({ ...form, category: 'rule' }, null, mode, apiNameState)
          : validateRuleForm(form, functionPreview?.document ?? null, mode, apiNameState),
    [isQuery, isAttribution, form, functionPreview?.document, mode, apiNameState],
  );

  const issueByField = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of validation.issues) {
      if (!issue.fieldName || map.has(issue.fieldName)) {
        continue;
      }
      const isEmptyValueIssue =
        (issue.fieldName === 'name' && !form.name.trim()) ||
        (issue.fieldName === 'apiName' && !form.apiName.trim()) ||
        (issue.fieldName.startsWith('metric-') && issue.fieldName.endsWith('-standard'));
      if (
        isEmptyValueIssue &&
        !metadataValidationSubmitted &&
        !touchedFields.has(issue.fieldName)
      ) {
        continue;
      }
      map.set(issue.fieldName, issue.reason);
    }
    for (const issue of serverFieldIssues) {
      if (issue.fieldName && !map.has(issue.fieldName)) {
        map.set(issue.fieldName, issue.reason);
      }
    }
    return map;
  }, [
    validation.issues,
    serverFieldIssues,
    form.name,
    form.apiName,
    metadataValidationSubmitted,
    touchedFields,
  ]);

  const diffRows = useMemo(() => {
    if (!preview || mode !== 'reregister') {
      return [];
    }
    if (isQueryPreview(preview)) {
      return buildQueryChangeDiffs(preview.current, preview.document, preview.changed, refMap);
    }
    if (isAttributionPreview(preview)) {
      return buildAttributionChangeDiffs(preview.current, preview.document, preview.changed, {
        currentBasisLabel: preview.currentBasisLabel,
        nextBasisLabel: preview.basisLabel,
      });
    }
    return buildFunctionChangeDiffs(
      preview.current,
      preview.document,
      preview.changed,
      refMap,
      businessTimezone,
    );
  }, [preview, mode, refMap, businessTimezone]);

  const jumpToField = useCallback(
    (targetStep: WizardStepId, fieldName: string) => {
      if (targetStep === 'metadata') {
        if (fieldName) {
          markFieldTouched(fieldName);
        }
        if (fieldName === 'apiName' || fieldName === 'aliases') {
          setTechSettingsUserOpen(true);
        } else if (fieldName.startsWith('group-')) {
          setComparableGroupUserOpen(true);
        }
      }
      focusSeqRef.current += 1;
      setStepId(targetStep);
      if (fieldName) {
        setFocusTarget({
          stepId: targetStep,
          fieldName,
          requestKey: focusSeqRef.current,
        });
      }
    },
    [markFieldTouched],
  );

  const handleStepChange = useCallback(
    (nextStepRaw: string) => {
      const nextStep = nextStepRaw as WizardStepId;
      if (nextStep === 'select') {
        setStepId('select');
        return;
      }
      if (!selectedEntry) {
        setStepSelectHint('请先从批准目录选择一个函数入口。');
        setStepId('select');
        return;
      }
      if (previewLoading) {
        setStepSelectHint('正在预检所选入口，请等待核验完成。');
        setStepId('select');
        return;
      }
      if (!preview) {
        setStepSelectHint('所选入口未通过预检，请修正或更换入口后继续。');
        setStepId('select');
        return;
      }
      if (nextStep === 'confirm' && stepId === 'metadata' && validation.issues.length > 0) {
        setMetadataValidationSubmitted(true);
        const firstIssue = validation.issues[0];
        if (firstIssue?.fieldName) {
          jumpToField('metadata', firstIssue.fieldName);
        }
        return;
      }
      setStepId(nextStep);
    },
    [selectedEntry, previewLoading, preview, stepId, validation.issues, jumpToField],
  );

  const executeSavePlan = useCallback(
    async (plan: PendingSavePlan): Promise<void> => {
      const currentWritable = writableChangeRef.current;
      if (!currentWritable || currentWritable.id !== plan.changeId) {
        return;
      }
      const saveTarget = currentWritable.captureSaveTarget();
      const launchScopeKey = activeScopeKeyRef.current;

      savingRef.current = true;
      setSavePhase('saving');
      setSaveError(null);
      setServerFieldIssues([]);
      pendingPlanRef.current = plan;

      try {
        const result =
          plan.mode === 'create' || plan.stableId === null
            ? await createFunctionDraft(requestClient, plan.changeId, plan.payload, {
                idempotencyKey: plan.idempotencyKey,
              })
            : await saveFunctionDraft(
                requestClient,
                plan.changeId,
                plan.stableId,
                plan.payload,
                {
                  precondition: plan.precondition ?? { kind: 'first-draft' },
                  idempotencyKey: plan.idempotencyKey,
                },
              );

        if (
          !mountedRef.current ||
          activeScopeKeyRef.current !== launchScopeKey ||
          !writableChangeRef.current?.isSaveTargetCurrent(saveTarget)
        ) {
          return;
        }

        pendingPlanRef.current = null;
        activeEtagRef.current = result.etag;
        setConflictState(null);
        writableChangeRef.current.applyChangeReceipt(
          { id: result.receipt.changeId, revision: result.receipt.changeRevision },
          saveTarget,
        );
        void invalidateRuleQueries(queryClient, workspace.queryScope, saveTarget.changeId);
        setSavePhase('idle');
        onCommitted(result.receipt, plan.mode);
      } catch (err) {
        if (
          !mountedRef.current ||
          activeScopeKeyRef.current !== launchScopeKey ||
          isAbortOrStaleError(err)
        ) {
          return;
        }

        if (err instanceof ApiProblemError && err.problem.status === 412) {
          // 绝不静默提升修订或自动覆盖：保持原 ETag 不变，锁定保存，待用户显式重新核对最新内容与差异后确认
          pendingPlanRef.current = null;
          setSavePhase('conflict');
          setConflictState({
            phase: 'blocked',
            message: '该定义已更新，已保留你的输入。请核对后再保存。',
          });
          return;
        }

        if (isUncertainWriteError(err)) {
          // 保留原幂等键与原载荷，点击重试时复放同一幂等键避免重复写入
          pendingPlanRef.current = plan;
          setSavePhase('uncertain');
          setSaveError(err instanceof ApiProblemError ? err.problem : parseProblem(null));
          return;
        }

        pendingPlanRef.current = null;
        const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
        setSavePhase('error');
        setSaveError(problem);
        if (problem.fieldErrors.length > 0) {
          setServerFieldIssues(
            problem.fieldErrors.map((fe) => {
              const mapped =
                preview && isQueryPreview(preview)
                  ? mapQueryPointerToSection(fe.pointer)
                  : mapFunctionPointerToField(
                      fe.pointer,
                      preview && isFunctionPreview(preview) ? preview.document : null,
                    );
              return {
                pointer: fe.pointer,
                fieldName: mapped.fieldName,
                label: mapped.label,
                reason: fe.reason,
                stepId: mapped.stepId,
              };
            }),
          );
        }
      } finally {
        savingRef.current = false;
      }
    },
    [requestClient, queryClient, workspace.queryScope, onCommitted, preview],
  );

  const isConflictLocked =
    conflictState !== null &&
    !(conflictState.phase === 'reviewing' && conflictState.confirmed);

  const handleRecheckConflict = useCallback(async () => {
    if (savingRef.current || !writableChangeRef.current || !existingStableId) {
      return;
    }
    if (!selectedEntry) {
      setConflictState({
        phase: 'recheck_failed',
        message: '未选定函数入口，请关闭后刷新详情，重新登记。',
        requestId: null,
      });
      return;
    }

    conflictRecheckAbortRef.current?.abort();
    const controller = new AbortController();
    conflictRecheckAbortRef.current = controller;
    const seq = conflictRecheckSeqRef.current + 1;
    conflictRecheckSeqRef.current = seq;
    const launchChangeId = writableChangeRef.current.id;
    const launchScopeKey = activeScopeKeyRef.current;

    setConflictState({ phase: 'rechecking' });
    setSaveError(null);
    setServerFieldIssues([]);
    pendingPlanRef.current = null;

    try {
      const [latestRecord, latestPreview] = await Promise.all([
        getRuleDefinition(requestClient, existingStableId, {
          change: launchChangeId,
          signal: controller.signal,
        }),
        previewFunctionRegistration(
          requestClient,
          {
            change: launchChangeId,
            stableId: existingStableId,
            package: selectedEntry.package,
            version: selectedEntry.version,
            entry: selectedEntry.entry,
          },
          controller.signal,
        ),
      ]);

      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        conflictRecheckSeqRef.current !== seq ||
        activeScopeKeyRef.current !== launchScopeKey ||
        writableChangeRef.current?.id !== launchChangeId
      ) {
        return;
      }

      const latestRevision =
        typeof latestRecord.data.revision === 'number' ? latestRecord.data.revision : null;
      const latestEtag =
        latestRecord.etag ??
        (latestRevision !== null ? formatDefinitionRevisionEtag(latestRevision) : null);

      const latestDoc: SavedRuleOrQueryDraft | null = isModelingFunctionDetail(latestRecord.data)
        ? latestRecord.data.document
        : isModelingAttributionDetail(latestRecord.data)
          ? latestRecord.data.document
          : isModelingQueryDetail(latestRecord.data)
            ? latestRecord.data.document
            : null;
      const latestBasisLabel = isModelingAttributionDetail(latestRecord.data)
        ? latestRecord.data.basisLabel
        : undefined;

      if (
        !latestDoc ||
        !latestEtag ||
        latestRevision === null ||
        latestPreview.changeId !== launchChangeId ||
        getSavedDocVariant(latestDoc) !== getPreviewVariant(latestPreview)
      ) {
        setConflictState({
          phase: 'recheck_failed',
          message: '无法核对当前草稿，请关闭后刷新详情，重新登记。',
          requestId: null,
        });
        return;
      }

      if (!areSavedDocsConsistent(latestDoc, latestPreview.current)) {
        setConflictState({
          phase: 'recheck_failed',
          message: '核对期间定义再次更新，请重新核对。',
          requestId: null,
        });
        return;
      }

      setPreview(latestPreview);
      setPreviewError(null);
      setForm((prev) =>
        isQueryPreview(latestPreview)
          ? reconcileQueryFormWithPreview(prev, latestPreview, mode, lockedApiName)
          : isAttributionPreview(latestPreview)
            ? reconcileAttributionFormWithPreview(prev, latestPreview, mode, lockedApiName)
            : reconcileRuleFormWithPreview(prev, latestPreview, mode, lockedApiName),
      );
      setSavePhase('conflict');
      setConflictState({
        phase: 'reviewing',
        latestEtag,
        latestDoc,
        latestBasisLabel,
        latestRevision,
        confirmed: false,
      });
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        conflictRecheckSeqRef.current !== seq ||
        activeScopeKeyRef.current !== launchScopeKey ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setConflictState({
        phase: 'recheck_failed',
        message: '未能读取最新版本，请重试。',
        requestId: problem.requestId,
      });
    }
  }, [existingStableId, selectedEntry, requestClient, mode, lockedApiName]);

  const handleFinish = useCallback(() => {
    if (savingRef.current || isConflictLocked) {
      return;
    }
    const currentWritable = writableChangeRef.current;
    if (!currentWritable || !preview) {
      return;
    }
    if (preview.changeId !== currentWritable.id) {
      setSavePhase('error');
      setSaveError({
        status: 409,
        code: 'change_mismatch',
        title: '改动单已变化',
        detail: '当前改动单已切换，请返回第一步重新预检。',
        requestId: null,
        retryable: false,
        fieldErrors: [],
      });
      return;
    }

    // 结果未明时优先复用原幂等键与原正文复核，避免产生重复草稿
    if (
      savePhase === 'uncertain' &&
      pendingPlanRef.current &&
      pendingPlanRef.current.changeId === currentWritable.id
    ) {
      void executeSavePlan(pendingPlanRef.current);
      return;
    }

    if (validation.issues.length > 0) {
      setMetadataValidationSubmitted(true);
      const first = validation.issues[0];
      if (first?.fieldName) {
        jumpToField('metadata', first.fieldName);
      }
      return;
    }
    if (mode === 'create' && apiNameState === 'checking') {
      return;
    }

    const reviewedConflict =
      conflictState?.phase === 'reviewing' && conflictState.confirmed ? conflictState : null;

    const payloadOptions = {
      domainId,
      stableId: existingStableId,
      lockedApiName,
      preservedStatus:
        reviewedConflict?.latestDoc.status ??
        preview.current?.status ??
        existingModelingDoc?.status,
      preservedLabels:
        reviewedConflict?.latestDoc.labels ??
        preview.current?.labels ??
        existingModelingDoc?.labels,
    };
    const payload: RuleOrQueryDraft = isQueryPreview(preview)
      ? buildQueryDraftPayload(preview.document, form, payloadOptions)
      : isAttributionPreview(preview)
        ? buildAttributionDraftPayload(preview.document, form, payloadOptions)
        : buildFunctionDraftPayload(preview.document, form, payloadOptions);

    const precondition: SaveObjectDraftPrecondition | null =
      mode === 'create' || !existingStableId
        ? null
        : reviewedConflict
          ? { kind: 'existing-draft', etag: reviewedConflict.latestEtag }
          : activeEtagRef.current
            ? { kind: 'existing-draft', etag: activeEtagRef.current }
            : { kind: 'first-draft' };

    const plan: PendingSavePlan = {
      mode,
      changeId: currentWritable.id,
      stableId: existingStableId,
      precondition,
      idempotencyKey: createIdempotencyKey(),
      payload,
    };

    void executeSavePlan(plan);
  }, [
    isConflictLocked,
    conflictState,
    preview,
    savePhase,
    executeSavePlan,
    validation.issues,
    mode,
    apiNameState,
    form,
    domainId,
    existingStableId,
    lockedApiName,
    existingModelingDoc?.status,
    existingModelingDoc?.labels,
    jumpToField,
  ]);

  const domainName = resolveDomainName(session.domains, domainId);
  const hasUnreleasedInputs = Boolean(preview && !preview.inputsReleased);
  const reviewNotices = useMemo(() => buildPreviewRiskNotices(preview), [preview]);
  const independentWarnings = useMemo(
    () => reviewNotices.filter((notice) => notice.kind !== 'inputs-unreleased'),
    [reviewNotices],
  );

  const conflictComparisonRows = useMemo(() => {
    if (conflictState?.phase !== 'reviewing' || !preview) {
      return [];
    }
    const opts = {
      domainId,
      stableId: existingStableId,
      lockedApiName,
      preservedStatus: conflictState.latestDoc.status,
      preservedLabels: conflictState.latestDoc.labels,
    };
    if (isQueryPreview(preview) && conflictState.latestDoc.kind === 'query') {
      const candidatePayload = buildQueryDraftPayload(preview.document, form, opts);
      return buildQueryConflictComparisonRows(conflictState.latestDoc, candidatePayload, refMap);
    }
    if (isAttributionPreview(preview) && isSavedAttributionDraft(conflictState.latestDoc)) {
      const candidatePayload = buildAttributionDraftPayload(preview.document, form, opts);
      return buildAttributionConflictComparisonRows(conflictState.latestDoc, candidatePayload, {
        latestBasisLabel: conflictState.latestBasisLabel ?? preview.currentBasisLabel,
        candidateBasisLabel: preview.basisLabel,
      });
    }
    if (isFunctionPreview(preview) && isSavedFunctionDraft(conflictState.latestDoc)) {
      const candidatePayload = buildFunctionDraftPayload(preview.document, form, opts);
      return buildConflictComparisonRows(conflictState.latestDoc, candidatePayload);
    }
    return [];
  }, [conflictState, preview, form, domainId, existingStableId, lockedApiName, refMap]);

  const outputEntries = useMemo(
    () => Object.entries(functionPreview?.document.outputs ?? {}),
    [functionPreview?.document.outputs],
  );
  const inputEntries = useMemo(
    () => Object.entries(functionPreview?.document.inputs ?? {}),
    [functionPreview?.document.inputs],
  );
  const queryColumnMappings = useMemo(
    () => (queryPreview ? buildQueryColumnMappings(queryPreview.document, refMap) : []),
    [queryPreview, refMap],
  );

  const implFilterOptions =
    mode === 'reregister' && existingVariant === 'function'
      ? FUNCTION_IMPL_FILTER_OPTIONS
      : ALL_IMPL_FILTER_OPTIONS;
  const showImplFilter = !(
    mode === 'reregister' &&
    (existingVariant === 'query' || existingVariant === 'attribution')
  );

  const outputSelectOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: NONE_OPTION_VALUE, label: '无' },
      ...outputEntries.map(([key, out]) => ({
        value: key,
        label: out.label || key,
        description: key,
      })),
    ],
    [outputEntries],
  );

  const isFinishDisabled =
    savePhase === 'saving' ||
    isConflictLocked ||
    !writableChangeId ||
    !preview ||
    previewLoading ||
    validation.issues.length > 0 ||
    (mode === 'create' && apiNameState === 'checking');

  const finishLabel =
    savePhase === 'saving'
      ? '正在保存…'
      : savePhase === 'uncertain'
        ? '重试提交'
        : mode === 'reregister'
          ? '保存草稿'
          : '加入改动单';

  // ── 步骤 1：选择实现 ──
  const stepSelectContent = (
    <div className={styles.wizardSection} data-testid="rule-wizard-step-select">
      {Boolean(repoQuery.data?.length || repoSearch || implFilter !== 'all') && (
        <div className={styles.wizardFilterRow}>
          <div className={styles.wizardFilterSearch}>
            <Input
              size="sm"
              leadingIcon={GSearch}
              aria-label="搜索包名、版本或入口"
              placeholder="搜索包名、版本或入口"
              value={repoSearch}
              onChange={(event) => setRepoSearch(event.target.value)}
            />
          </div>
          {showImplFilter && (
            <div className={styles.wizardFilterSelect}>
              <Select
                size="sm"
                aria-label="按类型筛选"
                options={implFilterOptions}
                value={implFilter}
                onValueChange={(next) => {
                  if (next) {
                    setImplFilter(next);
                  }
                }}
              />
            </div>
          )}
          <Button
            size="sm"
            kind="ghost"
            icon={IconRefresh}
            disabled={repoQuery.isFetching}
            onClick={() => {
              void repoQuery.refetch();
            }}
          >
            刷新
          </Button>
        </div>
      )}

      {repoErrorProblem ? (
        <ErrorNotice
          message={repoErrorProblem.detail || repoErrorProblem.title}
          requestId={repoErrorProblem.requestId ?? undefined}
          action={
            <Button size="sm" kind="secondary" onClick={() => void repoQuery.refetch()}>
              重试
            </Button>
          }
        />
      ) : repoQuery.isPending ? (
        <div className={styles.loadingBox} role="status">
          正在读取发布目录…
        </div>
      ) : groupedRepoEntries.length === 0 ? (
        <EmptyState
          icon={GRule}
          message={
            repoSearch || implFilter !== 'all'
              ? '没有匹配的入口。'
              : '发布目录中还没有可登记的入口。'
          }
          action={
            repoSearch || implFilter !== 'all' ? (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  setRepoSearch('');
                  setImplFilter('all');
                }}
              >
                清除筛选
              </Button>
            ) : (
              <Button size="sm" kind="secondary" onClick={() => void repoQuery.refetch()}>
                刷新目录
              </Button>
            )
          }
        />
      ) : (
        <div className={styles.repoGroupList} role="region" aria-label="可选函数入口">
          {groupedRepoEntries.map(({ pkg, items }) => (
            <div key={pkg} className={styles.repoGroup}>
              <div className={styles.repoGroupTitle}>{pkg}</div>
              <ul className={styles.repoEntryList}>
                {items.map((entry) => {
                  const key = makeEntryKey(entry);
                  const isSelected =
                    selectedEntry !== null && makeEntryKey(selectedEntry) === key;
                  const isCurrentRegistered = currentRegisteredKey === key;
                  return (
                    <li key={key}>
                      <button
                        type="button"
                        data-repo-entry={`${entry.package}@${entry.version}:${entry.entry}`}
                        aria-pressed={isSelected}
                        className={cx(
                          styles.repoEntryButton,
                          isSelected && styles.repoEntrySelected,
                        )}
                        onClick={() => {
                          setSelectedEntry(entry);
                          void runPreview(entry);
                        }}
                      >
                        <span className={styles.repoEntryMain}>
                          <span className={styles.repoEntryName}>{entry.entry}</span>
                          <span className={styles.tagNeutral}>
                            {ENTRY_TYPE_LABELS[entry.implementation]}
                          </span>
                          {isCurrentRegistered && (
                            <span className={styles.tagOk}>当前已登记</span>
                          )}
                        </span>
                        <span className={styles.repoEntryMeta}>
                          <code className={styles.versionMono}>v{entry.version}</code>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}

      {stepSelectHint && !previewError && !previewLoading && (
        <div className={styles.calloutWarn} role="status">
          <IconAlertTriangle size={15} className={styles.calloutWarnIcon} />
          <span>{stepSelectHint}</span>
        </div>
      )}

      {previewLoading && selectedEntry && (
        <div className={styles.previewStatusBar} role="status">
          <span>
            正在核验 {selectedEntry.package}@{selectedEntry.version} · {selectedEntry.entry}…
          </span>
        </div>
      )}

      {previewError && selectedEntry && (() => {
        const topMessage = (previewError.detail || previewError.title).trim();
        const extraFieldErrors = previewError.fieldErrors.filter((fe) => {
          const reason = fe.reason.trim();
          return Boolean(reason) && !topMessage.includes(reason);
        });
        return (
          <div className={styles.wizardSection} data-testid="rule-preview-error">
            <ErrorNotice
              message={topMessage}
              requestId={previewError.requestId ?? undefined}
              action={
                <Button
                  size="sm"
                  kind="secondary"
                  onClick={() => {
                    void runPreview(selectedEntry);
                  }}
                >
                  重新核验
                </Button>
              }
            />
            {extraFieldErrors.length > 0 && (
              <ul className={styles.findingsList}>
                {extraFieldErrors.map((fe, idx) => {
                  const mapped =
                    selectedEntry.implementation === 'view'
                      ? mapQueryPointerToSection(fe.pointer)
                      : mapFunctionPointerToField(fe.pointer);
                  return (
                    <li key={`${fe.pointer}-${idx}`} className={styles.findingItem}>
                      <span className={styles.findingField}>{mapped.label}</span>
                      <span className={styles.findingReason}>{fe.reason}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })()}

      {preview && !previewLoading && (
        <div className={styles.previewStatusBar} role="status" data-testid="rule-preview-ready">
          <span className={styles.repoEntryMain}>
            <IconCheckCircle size={16} className={styles.previewOkIcon} />
            <span>
              {queryPreview
                ? `${resolveObjectDisplayName(queryPreview.document.objectType, refMap)} · ${queryCategoryLabel(queryPreview.document.operation)} · ${queryColumnMappings.length} 列`
                : attributionPreview
                  ? `分摊依据 · ${formatAttributionBasisDisplay(attributionPreview.basisLabel, attributionPreview.document.basis)}`
                  : `${resolveObjectDisplayName(functionPreview?.document.objectType, refMap)} · ${inputEntries.length} 项输入 · ${outputEntries.length} 项输出`}
            </span>
          </span>
          {(hasUnreleasedInputs || independentWarnings.length > 0) && (
            <span className={styles.repoEntryMain}>
              {hasUnreleasedInputs && <span className={styles.tagWarn}>部分输入未开放</span>}
              {independentWarnings.length > 0 && (
                <span className={styles.tagWarn}>{independentWarnings.length} 项提醒</span>
              )}
            </span>
          )}
        </div>
      )}
    </div>
  );

  // ── 步骤 2：核对输入输出 / 视图映射与换版差异 ──
  const stepReviewContent = !preview ? (
    <EmptyState icon={GRule} message="请先在第一步选择并通过预检。" />
  ) : queryPreview ? (
    (() => {
      const qDoc = queryPreview.document;
      const whereText = formatQueryFilter(qDoc.request.objectSet.where, qDoc.objectType, refMap);
      const selectLabels = (qDoc.request.select ?? []).map((ref) =>
        resolveQueryPropertyName(qDoc.objectType, ref, refMap),
      );
      const groupLabels = (qDoc.request.groupBy ?? []).map((ref) =>
        resolveQueryPropertyName(qDoc.objectType, ref, refMap),
      );
      const metricItems = (qDoc.request.metrics ?? []).map((metric, idx) =>
        formatQueryMetric(metric, idx, qDoc.objectType, refMap),
      );
      return (
        <div className={styles.wizardSection} data-testid="rule-wizard-step-review">
          {independentWarnings.length > 0 && (
            <div className={styles.wizardSection}>
              {independentWarnings.map((notice) => (
                <div
                  key={notice.key}
                  className={styles.calloutWarn}
                  role="status"
                  data-testid="rule-preview-warning"
                >
                  <IconAlertTriangle size={16} className={styles.calloutWarnIcon} />
                  <span>{notice.text}</span>
                </div>
              ))}
            </div>
          )}

          {mode === 'reregister' && (
            <section className={styles.section} data-testid="rule-reregister-diff">
              <div className={styles.sectionHeader}>
                <h4 className={styles.sectionTitle}>换版差异</h4>
                <span className={styles.sectionCount}>
                  {diffRows.length > 0 ? `${diffRows.length} 项变化` : '无计算变化'}
                </span>
              </div>
              {diffRows.length > 0 && (
                <div className={styles.detailTableScroller}>
                  <table className={styles.detailTable}>
                    <thead>
                      <tr>
                        <th>变更项</th>
                        <th>当前版本</th>
                        <th>新版本</th>
                      </tr>
                    </thead>
                    <tbody>
                      {diffRows.map((row) => (
                        <tr key={row.key}>
                          <td>{row.label}</td>
                          <td>
                            <span className={styles.diffBefore}>{row.before}</span>
                          </td>
                          <td>
                            <span className={styles.diffAfter}>{row.after}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          <div className={styles.metaGrid}>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>主体对象</span>
              <span className={styles.metaValue}>
                {resolveObjectDisplayName(qDoc.objectType, refMap)}
              </span>
            </div>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>实现方式</span>
              <span className={styles.metaValue}>
                {RULE_IMPL_KIND_LABELS[qDoc.implementation.kind]}
              </span>
            </div>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>查询方式</span>
              <span className={styles.metaValue}>{QUERY_OPERATION_LABELS[qDoc.operation]}</span>
            </div>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>Doris 视图</span>
              <span className={styles.metaMono}>{formatViewPath(qDoc.view)}</span>
            </div>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>版本</span>
              <span className={styles.metaValue}>{qDoc.implementation.version}</span>
            </div>
          </div>

          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <div className={styles.sectionTitleGroup}>
                <h4 className={styles.sectionTitle}>查询内容</h4>
                {hasUnreleasedInputs && (
                  <span
                    className={styles.tagWarn}
                    role="status"
                    data-testid="rule-inputs-unreleased-warn"
                  >
                    部分未开放
                  </span>
                )}
              </div>
              <span className={styles.sectionCount}>
                {QUERY_OPERATION_LABELS[qDoc.operation]}
              </span>
            </div>
            <dl className={styles.kvList}>
              <dt>读取对象</dt>
              <dd>{resolveObjectDisplayName(qDoc.objectType, refMap)}</dd>
              {whereText && (
                <>
                  <dt>筛选条件</dt>
                  <dd>{whereText}</dd>
                </>
              )}
              {qDoc.operation === 'objects' ? (
                <>
                  <dt>读取属性</dt>
                  <dd>{selectLabels.length > 0 ? selectLabels.join('、') : '全部可见属性'}</dd>
                </>
              ) : (
                <>
                  <dt>分组依据</dt>
                  <dd>{groupLabels.length > 0 ? groupLabels.join('、') : '不分组（整体统计）'}</dd>
                  <dt>统计项</dt>
                  <dd>
                    {metricItems.length === 0 ? (
                      '—'
                    ) : (
                      <ul className={styles.chipList}>
                        {metricItems.map((item, idx) => (
                          <li key={`m-${idx}`} className={styles.tagNeutral}>
                            {item.unit ? `${item.label}（${item.unit}）` : item.label}
                          </li>
                        ))}
                      </ul>
                    )}
                  </dd>
                </>
              )}
            </dl>
          </section>

          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h4 className={styles.sectionTitle}>列映射</h4>
              <span className={styles.sectionCount}>{queryColumnMappings.length} 列</span>
            </div>
            {queryColumnMappings.length === 0 ? (
              <span className={styles.metaLabel}>无列映射</span>
            ) : (
              <div className={styles.detailTableScroller}>
                <table className={styles.detailTable}>
                  <thead>
                    <tr>
                      <th>视图列</th>
                      <th>对应业务项</th>
                      <th>单位</th>
                    </tr>
                  </thead>
                  <tbody>
                    {queryColumnMappings.map((row) => (
                      <tr key={row.viewColumn}>
                        <td className={styles.metaMono}>{row.viewColumn}</td>
                        <td>{row.targetLabel}</td>
                        <td className={styles.cellMuted}>{row.unit || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <details className={styles.techDetails}>
            <summary className={styles.techSummary}>
              <span className={styles.techSummaryLeft}>
                <IconChevronRight size={14} className={styles.techChevron} />
                <span>来源与技术详情</span>
              </span>
            </summary>
            <div className={styles.techBody}>
              <dl className={styles.kvList}>
                <dt>来源包</dt>
                <dd className={styles.metaMono}>{qDoc.implementation.package}</dd>
                <dt>入口</dt>
                <dd className={styles.metaMono}>{qDoc.implementation.entry}</dd>
                <dt>清单摘要</dt>
                <dd>
                  <code className={styles.digestCode}>{qDoc.implementation.manifest}</code>
                </dd>
                <dt>视图定义摘要</dt>
                <dd>
                  <code className={styles.digestCode}>{qDoc.view.createSha256}</code>
                </dd>
                <dt>依赖清单</dt>
                <dd>
                  {(qDoc.implementation.dependencies ?? []).length === 0 ? (
                    <span>无第三方依赖</span>
                  ) : (
                    <ul className={styles.chipList}>
                      {qDoc.implementation.dependencies.map((dep) => (
                        <li key={`${dep.name}@${dep.version}`} className={styles.tagNeutral}>
                          <code>
                            {dep.name}=={dep.version}
                          </code>
                        </li>
                      ))}
                    </ul>
                  )}
                </dd>
              </dl>
            </div>
          </details>
        </div>
      );
    })()
  ) : attributionPreview ? (
    (() => {
      const aDoc = attributionPreview.document;
      const basisText = formatAttributionBasisDisplay(attributionPreview.basisLabel, aDoc.basis);
      const attrDeps = aDoc.implementation.dependencies ?? [];
      const hasBasisDiffRow =
        mode === 'reregister' && diffRows.some((row) => row.key === 'basis');
      const showBasisSection = !hasBasisDiffRow || hasUnreleasedInputs;
      return (
        <div className={styles.wizardSection} data-testid="rule-wizard-step-review">
          {independentWarnings.length > 0 && (
            <div className={styles.wizardSection}>
              {independentWarnings.map((notice) => (
                <div
                  key={notice.key}
                  className={styles.calloutWarn}
                  role="status"
                  data-testid="rule-preview-warning"
                >
                  <IconAlertTriangle size={16} className={styles.calloutWarnIcon} />
                  <span>{notice.text}</span>
                </div>
              ))}
            </div>
          )}

          {mode === 'reregister' && (
            <section className={styles.section} data-testid="rule-reregister-diff">
              <div className={styles.sectionHeader}>
                <h4 className={styles.sectionTitle}>换版差异</h4>
                <span className={styles.sectionCount}>
                  {diffRows.length > 0 ? `${diffRows.length} 项变化` : '无计算变化'}
                </span>
              </div>
              {diffRows.length > 0 && (
                <div className={styles.detailTableScroller}>
                  <table className={styles.detailTable}>
                    <thead>
                      <tr>
                        <th>变更项</th>
                        <th>当前版本</th>
                        <th>新版本</th>
                      </tr>
                    </thead>
                    <tbody>
                      {diffRows.map((row) => (
                        <tr key={row.key}>
                          <td>{row.label}</td>
                          <td>
                            <span className={styles.diffBefore}>{row.before}</span>
                          </td>
                          <td>
                            <span className={styles.diffAfter}>{row.after}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          <div className={styles.metaGrid}>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>实现方式</span>
              <span className={styles.metaValue}>
                {RULE_IMPL_KIND_LABELS[aDoc.implementation.kind]}
              </span>
            </div>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>版本</span>
              <span className={styles.metaValue}>{aDoc.implementation.version}</span>
            </div>
          </div>

          {showBasisSection && (
            <section className={styles.section}>
              <div className={styles.sectionHeader}>
                <div className={styles.sectionTitleGroup}>
                  <h4 className={styles.sectionTitle}>分摊依据</h4>
                  {hasUnreleasedInputs && (
                    <span
                      className={styles.tagWarn}
                      role="status"
                      data-testid="rule-inputs-unreleased-warn"
                    >
                      未开放
                    </span>
                  )}
                </div>
              </div>
              <span className={styles.metaValue} data-testid="attribution-basis-label">
                {basisText}
              </span>
            </section>
          )}

          <details className={styles.techDetails}>
            <summary className={styles.techSummary}>
              <span className={styles.techSummaryLeft}>
                <IconChevronRight size={14} className={styles.techChevron} />
                <span>来源与技术详情</span>
              </span>
            </summary>
            <div className={styles.techBody}>
              <dl className={styles.kvList}>
                <dt>来源包</dt>
                <dd className={styles.metaMono}>{aDoc.implementation.package}</dd>
                <dt>入口</dt>
                <dd className={styles.metaMono}>{aDoc.implementation.entry}</dd>
                <dt>清单摘要</dt>
                <dd>
                  <code className={styles.digestCode}>{aDoc.implementation.manifest}</code>
                </dd>
                {attrDeps.length > 0 && (
                  <>
                    <dt>依赖清单</dt>
                    <dd>
                      <ul className={styles.chipList}>
                        {attrDeps.map((dep) => (
                          <li key={`${dep.name}@${dep.version}`} className={styles.tagNeutral}>
                            <code>
                              {dep.name}=={dep.version}
                            </code>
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
      );
    })()
  ) : !functionPreview ? (
    <EmptyState icon={GRule} message="请先在第一步选择并通过函数预检。" />
  ) : (
    <div className={styles.wizardSection} data-testid="rule-wizard-step-review">
      {independentWarnings.length > 0 && (
        <div className={styles.wizardSection}>
          {independentWarnings.map((notice) => (
            <div
              key={notice.key}
              className={styles.calloutWarn}
              role="status"
              data-testid="rule-preview-warning"
            >
              <IconAlertTriangle size={16} className={styles.calloutWarnIcon} />
              <span>{notice.text}</span>
            </div>
          ))}
        </div>
      )}

      {mode === 'reregister' && (
        <section className={styles.section} data-testid="rule-reregister-diff">
          <div className={styles.sectionHeader}>
            <h4 className={styles.sectionTitle}>换版差异</h4>
            <span className={styles.sectionCount}>
              {diffRows.length > 0 ? `${diffRows.length} 项变化` : '无计算变化'}
            </span>
          </div>
          {diffRows.length > 0 && (
            <div className={styles.detailTableScroller}>
              <table className={styles.detailTable}>
                <thead>
                  <tr>
                    <th>变更项</th>
                    <th>当前版本</th>
                    <th>新版本</th>
                  </tr>
                </thead>
                <tbody>
                  {diffRows.map((row) => (
                    <tr key={row.key}>
                      <td>{row.label}</td>
                      <td>
                        <span className={styles.diffBefore}>{row.before}</span>
                      </td>
                      <td>
                        <span className={styles.diffAfter}>{row.after}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <div className={styles.metaGrid}>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>主体对象</span>
          <span className={styles.metaValue}>
            {resolveObjectDisplayName(functionPreview.document.objectType, refMap)}
          </span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>实现方式</span>
          <span className={styles.metaValue}>
            {RULE_IMPL_KIND_LABELS[functionPreview.document.implementation.kind]}
          </span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>版本</span>
          <span className={styles.metaValue}>{functionPreview.document.implementation.version}</span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>有效区间</span>
          <span className={styles.metaValue}>
            {formatValidRange(
              functionPreview.document.validFrom,
              functionPreview.document.validUntil,
              businessTimezone,
            )}
          </span>
        </div>
        {functionPreview.document.appliesAt && (
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>适用时刻依据</span>
            <span className={styles.metaValue}>
              {functionPreview.document.inputs?.[functionPreview.document.appliesAt]?.label ??
                functionPreview.document.appliesAt}
            </span>
          </div>
        )}
      </div>

      <section className={styles.section}>
        <div className={styles.sectionHeader}>
          <div className={styles.sectionTitleGroup}>
            <h4 className={styles.sectionTitle}>输入</h4>
            {hasUnreleasedInputs && (
              <span
                className={styles.tagWarn}
                role="status"
                data-testid="rule-inputs-unreleased-warn"
              >
                部分未开放
              </span>
            )}
          </div>
          <span className={styles.sectionCount}>{inputEntries.length} 项</span>
        </div>
        {inputEntries.length === 0 ? (
          <span className={styles.metaLabel}>无输入</span>
        ) : (
          <div className={styles.detailTableScroller}>
            <table className={styles.detailTable}>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>类型与单位</th>
                  <th>来源</th>
                </tr>
              </thead>
              <tbody>
                {inputEntries.map(([key, input]) => (
                  <tr key={key}>
                    <td>{input.label || key}</td>
                    <td>{formatTypeWithUnit(input.type, input.unit)}</td>
                    <td>
                      {formatFunctionInputSource(
                        input.source,
                        functionPreview.document.objectType,
                        refMap,
                        functionPreview.document.inputs,
                      )}
                      {input.cutoff
                        ? `；截止：${functionPreview.document.inputs?.[input.cutoff]?.label ?? input.cutoff}`
                        : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className={styles.section}>
        <div className={styles.sectionHeader}>
          <h4 className={styles.sectionTitle}>输出</h4>
          <span className={styles.sectionCount}>{outputEntries.length} 项</span>
        </div>
        <div className={styles.detailTableScroller}>
          <table className={styles.detailTable}>
            <thead>
              <tr>
                <th>名称</th>
                <th>类型与单位</th>
              </tr>
            </thead>
            <tbody>
              {outputEntries.map(([key, output]) => (
                <tr key={key}>
                  <td>{output.label || key}</td>
                  <td>{formatTypeWithUnit(output.type, output.unit, output.milliseconds)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <details className={styles.techDetails}>
        <summary className={styles.techSummary}>
          <span className={styles.techSummaryLeft}>
            <IconChevronRight size={14} className={styles.techChevron} />
            <span>来源与技术详情</span>
          </span>
        </summary>
        <div className={styles.techBody}>
          <dl className={styles.kvList}>
            <dt>来源包</dt>
            <dd className={styles.metaMono}>{functionPreview.document.implementation.package}</dd>
            <dt>入口</dt>
            <dd className={styles.metaMono}>{functionPreview.document.implementation.entry}</dd>
            <dt>清单摘要</dt>
            <dd>
              <code className={styles.digestCode}>
                {functionPreview.document.implementation.manifest}
              </code>
            </dd>
            {functionPreview.document.implementation.artifact && (
              <>
                <dt>制品摘要</dt>
                <dd>
                  <code className={styles.digestCode}>
                    {functionPreview.document.implementation.artifact}
                  </code>
                </dd>
              </>
            )}
            {functionPreview.document.implementation.kind === 'python' && (
              <>
                <dt>Python 入口</dt>
                <dd className={styles.metaMono}>
                  {functionPreview.document.implementation.module}.
                  {functionPreview.document.implementation.function}
                </dd>
              </>
            )}
            <dt>依赖清单</dt>
            <dd>
              {(functionPreview.document.implementation.dependencies ?? []).length === 0 ? (
                <span>无第三方依赖</span>
              ) : (
                <ul className={styles.chipList}>
                  {functionPreview.document.implementation.dependencies.map((dep) => (
                    <li key={`${dep.name}@${dep.version}`} className={styles.tagNeutral}>
                      <code>
                        {dep.name}=={dep.version}
                      </code>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
            {inputEntries.length > 0 && (
              <>
                <dt>输入标识</dt>
                <dd>
                  <ul className={styles.chipList}>
                    {inputEntries.map(([key, input]) => (
                      <li key={key} className={styles.tagNeutral}>
                        <span>{input.label || key}</span>
                        <code>&nbsp;{key}</code>
                      </li>
                    ))}
                  </ul>
                </dd>
              </>
            )}
            {outputEntries.length > 0 && (
              <>
                <dt>输出标识</dt>
                <dd>
                  <ul className={styles.chipList}>
                    {outputEntries.map(([key, output]) => (
                      <li key={key} className={styles.tagNeutral}>
                        <span>{output.label || key}</span>
                        <code>&nbsp;{key}</code>
                      </li>
                    ))}
                  </ul>
                </dd>
              </>
            )}
          </dl>

          {functionPreview.document.implementation.kind === 'expression' &&
            outputEntries.some(([, out]) => Array.isArray(out.cases) && out.cases.length > 0) && (
              <div className={styles.section}>
                <span className={styles.metaLabel}>表达式分支</span>
                <ul className={styles.exprList}>
                  {outputEntries.map(([key, output]) =>
                    output.cases && output.cases.length > 0 ? (
                      <li key={key} className={styles.exprItem}>
                        <span className={styles.exprLabel}>{output.label}：</span>
                        <span>
                          {formatExpressionCasesSummary(
                            output.cases,
                            functionPreview.document.inputs,
                          )}
                        </span>
                      </li>
                    ) : null,
                  )}
                </ul>
              </div>
            )}
        </div>
      </details>
    </div>
  );

  // ── 步骤 3：业务信息与口径设置 ──
  const hasGroupIssue =
    issueByField.has('group-mandatory') ||
    issueByField.has('group-defaultMetric') ||
    issueByField.has('group-preferences');
  const hasBlockingTechIssue =
    issueByField.has('apiName') ||
    issueByField.has('aliases') ||
    (mode === 'create' &&
      (!form.apiName.trim() ||
        apiFormatError !== null ||
        apiNameState === 'taken' ||
        apiNameState === 'invalid'));
  const autoExpandTechSettings = shouldAutoExpandRuleTechSettings({
    mode,
    apiName: form.apiName,
    apiNameState,
    hasApiNameIssue: issueByField.has('apiName'),
    hasAliasesIssue: issueByField.has('aliases'),
  });
  const effectiveTechOpen =
    hasBlockingTechIssue || (techSettingsUserOpen ?? autoExpandTechSettings);
  const autoExpandComparableGroup = shouldAutoExpandComparableGroup({
    mandatory: form.mandatory,
    defaultMetric: form.defaultMetric,
    preferences: form.preferences,
    hasGroupIssue,
  });
  const effectiveGroupOpen =
    hasGroupIssue || (comparableGroupUserOpen ?? autoExpandComparableGroup);
  const aliasCount = parseAliasesText(form.aliasesText)?.length ?? 0;
  const stepMetadataContent = (
    <div className={styles.wizardSection} data-testid="rule-wizard-step-metadata">
      <div className={styles.formGrid}>
        <div className={styles.fieldBlock}>
          <div className={styles.fieldLabelRow}>
            <label htmlFor="rule-wizard-name" className={styles.fieldLabel}>
              显示名称
              <span className={styles.fieldRequired} aria-hidden="true">
                *
              </span>
            </label>
          </div>
          <Input
            id="rule-wizard-name"
            name="name"
            required
            value={form.name}
            error={issueByField.get('name')}
            onBlur={() => markFieldTouched('name')}
            onChange={(event) => {
              const val = event.target.value;
              updateForm((prev) => ({ ...prev, name: val }));
            }}
          />
        </div>

        {isQuery || isAttribution ? (
          <div className={styles.fieldReadonlyBox}>
            <div className={styles.fieldLabelRow}>
              <span className={styles.fieldLabel}>业务用途</span>
            </div>
            <div
              className={styles.readonlyValue}
              data-testid={isQuery ? 'query-fixed-category' : 'attribution-fixed-category'}
            >
              {queryPreview ? queryCategoryLabel(queryPreview.document.operation) : '分摊规则'}
            </div>
          </div>
        ) : (
          <div className={styles.fieldBlock} data-field="category">
            <div className={styles.fieldLabelRow}>
              <span className={styles.fieldLabel}>
                业务用途
                <span className={styles.fieldRequired} aria-hidden="true">
                  *
                </span>
              </span>
            </div>
            <Select
              aria-label="业务用途"
              name="category"
              required
              options={CATEGORY_OPTIONS}
              value={form.category}
              onValueChange={(next) => {
                if (next === 'rule' || next === 'metric') {
                  updateForm((prev) => ({ ...prev, category: next }));
                }
              }}
            />
          </div>
        )}

        <div className={cx(styles.fieldBlock, styles.formSpanFull)}>
          <div className={styles.fieldLabelRow}>
            <label htmlFor="rule-wizard-description" className={styles.fieldLabel}>
              业务说明
            </label>
            <span className={styles.fieldOptional}>选填</span>
          </div>
          <Textarea
            id="rule-wizard-description"
            name="description"
            rows={3}
            value={form.description}
            error={issueByField.get('description')}
            onChange={(event) => {
              const val = event.target.value;
              updateForm((prev) => ({ ...prev, description: val }));
            }}
          />
        </div>
      </div>

      {!isQuery && !isAttribution && form.category === 'metric' && functionPreview && (
        <div className={styles.metricBlock} data-testid="rule-metric-config">
          <div className={styles.sectionHeader}>
            <h4 className={styles.sectionTitle}>指标设置</h4>
            <span className={styles.sectionCount}>{outputEntries.length} 项输出</span>
          </div>

          {outputEntries.map(([key, output]) => {
            const row = form.outputMetrics[key] ?? {
              direction: 'max' as const,
              forecast: false,
              standard: '',
            };
            const standardId = `rule-metric-${key}-standard`;
            return (
              <div key={key} className={styles.metricRowCard} data-metric-output={key}>
                <div className={styles.metricRowHeader}>
                  <span className={styles.metricRowTitle}>{output.label || key}</span>
                  <span className={styles.subMono}>
                    {formatTypeWithUnit(output.type, output.unit, output.milliseconds)}
                  </span>
                </div>
                <div className={styles.metricRowGrid}>
                  <div className={styles.fieldBlock} data-field={`metric-${key}-direction`}>
                    <div className={styles.fieldLabelRow}>
                      <span className={styles.fieldLabel}>
                        优劣方向
                        <span className={styles.fieldRequired} aria-hidden="true">
                          *
                        </span>
                      </span>
                    </div>
                    <Select
                      aria-label={`${output.label || key} 优劣方向`}
                      name={`metric-${key}-direction`}
                      required
                      options={DIRECTION_OPTIONS}
                      value={row.direction || null}
                      error={issueByField.get(`metric-${key}-direction`)}
                      onValueChange={(next) => {
                        if (next === 'min' || next === 'max') {
                          updateForm((prev) => {
                            const prevRow = prev.outputMetrics[key] ?? {
                              direction: 'max' as const,
                              forecast: false,
                              standard: '',
                            };
                            return {
                              ...prev,
                              outputMetrics: {
                                ...prev.outputMetrics,
                                [key]: { ...prevRow, direction: next },
                              },
                            };
                          });
                        }
                      }}
                    />
                  </div>
                  <div className={styles.fieldBlock}>
                    <div className={styles.fieldLabelRow}>
                      <label htmlFor={standardId} className={styles.fieldLabel}>
                        比较标准
                        <span className={styles.fieldRequired} aria-hidden="true">
                          *
                        </span>
                      </label>
                    </div>
                    <Input
                      id={standardId}
                      name={`metric-${key}-standard`}
                      required
                      value={row.standard}
                      error={issueByField.get(`metric-${key}-standard`)}
                      onBlur={() => markFieldTouched(`metric-${key}-standard`)}
                      onChange={(event) => {
                        const val = event.target.value;
                        updateForm((prev) => {
                          const prevRow = prev.outputMetrics[key] ?? {
                            direction: 'max' as const,
                            forecast: false,
                            standard: '',
                          };
                          return {
                            ...prev,
                            outputMetrics: {
                              ...prev.outputMetrics,
                              [key]: { ...prevRow, standard: val },
                            },
                          };
                        });
                      }}
                    />
                  </div>
                  <div className={styles.checkboxFieldWrap}>
                    <div className={styles.fieldLabelRow}>
                      <span className={styles.fieldLabel}>预测值</span>
                      <span className={styles.fieldOptional}>选填</span>
                    </div>
                    <label className={styles.checkboxLabel}>
                      <input
                        type="checkbox"
                        checked={row.forecast}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          updateForm((prev) => {
                            const prevRow = prev.outputMetrics[key] ?? {
                              direction: 'max' as const,
                              forecast: false,
                              standard: '',
                            };
                            return {
                              ...prev,
                              outputMetrics: {
                                ...prev.outputMetrics,
                                [key]: { ...prevRow, forecast: checked },
                              },
                            };
                          });
                        }}
                      />
                      <span>预报</span>
                    </label>
                  </div>
                </div>
              </div>
            );
          })}

          <section className={styles.disclosure}>
            <button
              type="button"
              className={styles.disclosureTrigger}
              aria-expanded={effectiveGroupOpen}
              data-testid="rule-group-disclosure-btn"
              onClick={() => setComparableGroupUserOpen(!effectiveGroupOpen)}
            >
              <span className={styles.disclosureHeading}>
                {effectiveGroupOpen ? (
                  <IconChevronDown size={15} aria-hidden="true" />
                ) : (
                  <IconChevronRight size={15} aria-hidden="true" />
                )}
                <span>可比组</span>
                <span className={styles.fieldOptional}>选填</span>
              </span>
              <span className={styles.disclosureMeta}>
                {formatComparableGroupSummary(form, functionPreview.document.outputs)}
              </span>
            </button>
            {effectiveGroupOpen && (
              <div className={styles.disclosureBody}>
                <div className={styles.formGrid}>
                  <div className={styles.fieldBlock} data-field="group-mandatory">
                    <div className={styles.fieldLabelRow}>
                      <span className={styles.fieldLabel}>强制标准</span>
                      <span className={styles.fieldOptional}>选填</span>
                    </div>
                    <Select
                      aria-label="强制标准"
                      name="group-mandatory"
                      options={outputSelectOptions}
                      value={form.mandatory ?? NONE_OPTION_VALUE}
                      error={issueByField.get('group-mandatory')}
                      onValueChange={(next) => {
                        const nextMandatory =
                          !next || next === NONE_OPTION_VALUE ? null : next;
                        updateForm((prev) => ({
                          ...prev,
                          mandatory: nextMandatory,
                          preferences: nextMandatory ? [] : prev.preferences,
                          defaultMetric: nextMandatory ? null : prev.defaultMetric,
                        }));
                      }}
                    />
                  </div>

                  <div className={styles.fieldBlock} data-field="group-defaultMetric">
                    <div className={styles.fieldLabelRow}>
                      <span className={styles.fieldLabel}>默认标准</span>
                      <span className={styles.fieldOptional}>选填</span>
                    </div>
                    <Select
                      aria-label="默认标准"
                      name="group-defaultMetric"
                      disabled={form.mandatory !== null}
                      options={outputSelectOptions}
                      value={
                        form.mandatory !== null
                          ? NONE_OPTION_VALUE
                          : (form.defaultMetric ?? NONE_OPTION_VALUE)
                      }
                      error={issueByField.get('group-defaultMetric')}
                      onValueChange={(next) => {
                        const nextDefault = !next || next === NONE_OPTION_VALUE ? null : next;
                        updateForm((prev) => ({
                          ...prev,
                          defaultMetric: nextDefault,
                        }));
                      }}
                    />
                  </div>

                  <div
                    className={cx(styles.checkboxFieldWrap, styles.formSpanFull)}
                    data-field="group-preferences"
                  >
                    <div className={styles.fieldLabelRow}>
                      <span className={styles.fieldLabel}>可选偏好</span>
                      <span className={styles.fieldOptional}>选填</span>
                    </div>
                    <div className={styles.prefList} role="group" aria-label="可选偏好指标">
                      {outputEntries.map(([key, output]) => {
                        const checked = form.preferences.includes(key);
                        const disabled = form.mandatory !== null;
                        return (
                          <label
                            key={key}
                            className={cx(
                              styles.checkboxLabel,
                              disabled && styles.checkboxLabelDisabled,
                            )}
                          >
                            <input
                              type="checkbox"
                              name="group-preferences"
                              disabled={disabled}
                              checked={checked}
                              onChange={(event) => {
                                const isChecked = event.target.checked;
                                updateForm((prev) => {
                                  const nextPrefs = isChecked
                                    ? prev.preferences.includes(key)
                                      ? prev.preferences
                                      : [...prev.preferences, key]
                                    : prev.preferences.filter((item) => item !== key);
                                  return { ...prev, preferences: nextPrefs };
                                });
                              }}
                            />
                            <span>{output.label || key}</span>
                          </label>
                        );
                      })}
                    </div>
                    {issueByField.get('group-preferences') && (
                      <span role="alert" className={styles.fieldErrorText}>
                        {issueByField.get('group-preferences')}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>

          {validation.warnings.length > 0 && (
            <div className={styles.wizardSection}>
              {validation.warnings.map((warn, idx) => (
                <div key={`${warn.fieldName}-${idx}`} className={styles.calloutWarn} role="status">
                  <IconAlertTriangle size={15} className={styles.calloutWarnIcon} />
                  <span>{warn.reason}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <section className={styles.disclosure}>
        <button
          type="button"
          className={styles.disclosureTrigger}
          aria-expanded={effectiveTechOpen}
          data-testid="rule-tech-settings-btn"
          onClick={() => setTechSettingsUserOpen(!effectiveTechOpen)}
        >
          <span className={styles.disclosureHeading}>
            {effectiveTechOpen ? (
              <IconChevronDown size={15} aria-hidden="true" />
            ) : (
              <IconChevronRight size={15} aria-hidden="true" />
            )}
            <span>技术标识与别名</span>
          </span>
          <span className={styles.disclosureMeta}>
            {aliasCount > 0 && <span>别名 {aliasCount} 个</span>}
          </span>
        </button>

        {effectiveTechOpen && (
          <div className={styles.disclosureBody}>
            <div className={styles.formGrid}>
              {mode === 'reregister' ? (
                <div className={styles.fieldReadonlyBox}>
                  <span className={styles.fieldLabel}>API 名</span>
                  <div className={styles.readonlyValue} data-testid="rule-locked-apiname">
                    {lockedApiName || form.apiName || '—'}
                  </div>
                </div>
              ) : (
                <div className={styles.fieldBlock}>
                  <div className={styles.fieldLabelRow}>
                    <label htmlFor="rule-wizard-apiname" className={styles.fieldLabel}>
                      API 名
                      <span className={styles.fieldRequired} aria-hidden="true">
                        *
                      </span>
                    </label>
                  </div>
                  <Input
                    id="rule-wizard-apiname"
                    name="apiName"
                    monospace
                    required
                    placeholder="如 ScoreRule"
                    value={form.apiName}
                    error={issueByField.get('apiName')}
                    onBlur={() => markFieldTouched('apiName')}
                    onChange={(event) => {
                      const val = event.target.value;
                      updateForm((prev) => ({ ...prev, apiName: val }));
                    }}
                  />
                  {!issueByField.get('apiName') && apiNameState === 'checking' && (
                    <div className={cx(styles.apiCheckStatus, styles.apiCheckMuted)}>
                      正在核对 API 名…
                    </div>
                  )}
                  {!issueByField.get('apiName') && apiNameState === 'available' && (
                    <div className={cx(styles.apiCheckStatus, styles.apiCheckOk)}>API 名可用</div>
                  )}
                  {!issueByField.get('apiName') && apiNameState === 'otherDraft' && (
                    <div className={cx(styles.apiCheckStatus, styles.apiCheckWarn)}>
                      另一张改动单正在使用此 API 名
                    </div>
                  )}
                </div>
              )}

              <div className={styles.fieldBlock}>
                <div className={styles.fieldLabelRow}>
                  <label htmlFor="rule-wizard-aliases" className={styles.fieldLabel}>
                    别名
                  </label>
                  <span className={styles.fieldOptional}>选填</span>
                </div>
                <Input
                  id="rule-wizard-aliases"
                  name="aliases"
                  placeholder="顿号或逗号分隔"
                  value={form.aliasesText}
                  error={issueByField.get('aliases')}
                  onChange={(event) => {
                    const val = event.target.value;
                    updateForm((prev) => ({ ...prev, aliasesText: val }));
                  }}
                />
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );

  // ── 步骤 4：确认并保存 ──
  const stepConfirmContent = !preview ? (
    <EmptyState icon={GRule} message="请先完成函数选择与预检。" />
  ) : (
    <div className={styles.wizardSection} data-testid="rule-wizard-step-confirm">
      <div className={styles.metaGrid}>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>目标改动单</span>
          <span className={styles.metaValue}>{writableChange?.change.title || '—'}</span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>归属分组</span>
          <span className={styles.metaValue}>{domainName}</span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>名称</span>
          <span className={styles.metaValue}>{form.name.trim() || '未填写'}</span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>业务用途</span>
          <span className={styles.metaValue}>
            {queryPreview
                ? queryCategoryLabel(queryPreview.document.operation)
                : isAttribution ? '分摊规则' : RULE_CATEGORY_LABELS[form.category]}
          </span>
        </div>
        {attributionPreview ? (
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>分摊依据</span>
            <span className={styles.metaValue}>
              {formatAttributionBasisDisplay(
                attributionPreview.basisLabel,
                attributionPreview.document.basis,
              )}
            </span>
          </div>
        ) : (
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>主体对象</span>
            <span className={styles.metaValue}>
              {resolveObjectDisplayName(
                queryPreview
                  ? queryPreview.document.objectType
                  : functionPreview?.document.objectType,
                refMap,
              )}
            </span>
          </div>
        )}
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>版本</span>
          <span className={styles.metaValue}>{preview.document.implementation.version}</span>
        </div>
        {functionPreview && (
          <>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>输入</span>
              <span className={styles.metaValue}>
                {inputEntries.length === 0
                  ? '无输入'
                  : `${inputEntries.length} 项（${inputEntries
                      .slice(0, 4)
                      .map(([key, input]) => input.label || key)
                      .join('、')}${inputEntries.length > 4 ? ' 等' : ''}）`}
              </span>
            </div>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>输出</span>
              <span className={styles.metaValue}>
                {outputEntries.length === 0
                  ? '无输出'
                  : `${outputEntries.length} 项（${outputEntries
                      .slice(0, 4)
                      .map(([key, output]) => output.label || key)
                      .join('、')}${outputEntries.length > 4 ? ' 等' : ''}）`}
              </span>
            </div>
          </>
        )}
        {queryPreview && (
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>列映射</span>
            <span className={styles.metaValue}>{queryColumnMappings.length} 列</span>
          </div>
        )}
      </div>

      <details className={styles.techDetails}>
        <summary className={styles.techSummary}>
          <span className={styles.techSummaryLeft}>
            <IconChevronRight size={14} className={styles.techChevron} />
            <span>技术摘要</span>
          </span>
        </summary>
        <div className={styles.techBody}>
          <dl className={styles.kvList}>
            <dt>API 名</dt>
            <dd className={styles.metaMono}>
              {(mode === 'reregister' ? lockedApiName : form.apiName.trim()) || '未填写'}
            </dd>
            <dt>来源包</dt>
            <dd className={styles.metaMono}>{preview.document.implementation.package}</dd>
            <dt>入口</dt>
            <dd className={styles.metaMono}>
              {preview.document.implementation.entry} · {RULE_IMPL_KIND_LABELS[preview.document.implementation.kind]}
            </dd>
            {queryPreview && (
              <>
                <dt>Doris 视图</dt>
                <dd className={styles.metaMono}>{formatViewPath(queryPreview.document.view)}</dd>
              </>
            )}
            <dt>清单摘要</dt>
            <dd>
              <code className={styles.digestCode}>{preview.document.implementation.manifest}</code>
            </dd>
            {queryPreview && (
              <>
                <dt>视图定义摘要</dt>
                <dd>
                  <code className={styles.digestCode}>{queryPreview.document.view.createSha256}</code>
                </dd>
              </>
            )}
            {functionPreview?.document.implementation.artifact && (
              <>
                <dt>制品摘要</dt>
                <dd>
                  <code className={styles.digestCode}>
                    {functionPreview.document.implementation.artifact}
                  </code>
                </dd>
              </>
            )}
          </dl>
        </div>
      </details>

      {!isQuery && !isAttribution && form.category === 'metric' && functionPreview && (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>口径与可比组摘要</h4>
          <dl className={styles.kvList}>
            <dt>强制标准</dt>
            <dd>
              {form.mandatory
                ? (functionPreview.document.outputs?.[form.mandatory]?.label ?? form.mandatory)
                : '无'}
            </dd>
            <dt>可选偏好</dt>
            <dd>
              {form.mandatory === null && form.preferences.length > 0
                ? form.preferences
                    .map((k) => functionPreview.document.outputs?.[k]?.label ?? k)
                    .join('、')
                : '无'}
            </dd>
            <dt>默认标准</dt>
            <dd>
              {form.mandatory === null && form.defaultMetric
                ? (functionPreview.document.outputs?.[form.defaultMetric]?.label ??
                  form.defaultMetric)
                : '无'}
            </dd>
          </dl>
          <div className={styles.detailTableScroller}>
            <table className={styles.detailTable}>
              <thead>
                <tr>
                  <th>输出指标</th>
                  <th>方向</th>
                  <th>预报</th>
                  <th>比较标准</th>
                </tr>
              </thead>
              <tbody>
                {outputEntries.map(([key, output]) => {
                  const row = form.outputMetrics[key];
                  return (
                    <tr key={key}>
                      <td>{output.label || key}</td>
                      <td>
                        {row?.direction ? METRIC_DIRECTION_LABELS[row.direction] : '未选择'}
                      </td>
                      <td>{row?.forecast ? '是' : '否'}</td>
                      <td>{row?.standard.trim() || '未填写'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {independentWarnings.length > 0 && (
        <div className={styles.wizardSection}>
          {independentWarnings.map((notice) => (
            <div key={`confirm-${notice.key}`} className={styles.calloutWarn} role="status">
              <IconAlertTriangle size={15} className={styles.calloutWarnIcon} />
              <span>{notice.text}</span>
            </div>
          ))}
        </div>
      )}

      {validation.issues.length > 0 && (
        <div className={styles.inlineFieldIssues} role="alert">
          {validation.issues.map((issue) => (
            <div key={`${issue.pointer}-${issue.reason}`} className={styles.issueRow}>
              <span>
                <strong>{issue.label}</strong>：{issue.reason}
              </span>
              <Button
                size="sm"
                kind="ghost"
                onClick={() => jumpToField('metadata', issue.fieldName)}
              >
                去修改
              </Button>
            </div>
          ))}
        </div>
      )}

      {conflictState?.phase === 'blocked' && (
        <div className={styles.conflictBox} role="alert" data-testid="rule-save-conflict">
          <span>{conflictState.message}</span>
          <div className={styles.conflictActions}>
            <Button
              size="sm"
              kind="primary"
              data-testid="rule-conflict-recheck-btn"
              onClick={() => {
                void handleRecheckConflict();
              }}
            >
              重新核对最新版本
            </Button>
          </div>
        </div>
      )}

      {conflictState?.phase === 'rechecking' && (
        <div className={styles.conflictReviewBox} role="status" data-testid="rule-save-conflict">
          <span>正在读取当前改动单最新修订并重新预检…</span>
        </div>
      )}

      {conflictState?.phase === 'recheck_failed' && (
        <div className={styles.wizardSection} data-testid="rule-save-conflict">
          <ErrorNotice
            message={conflictState.message}
            requestId={conflictState.requestId ?? undefined}
            action={
              <div className={styles.conflictActions}>
                <Button
                  size="sm"
                  kind="secondary"
                  data-testid="rule-conflict-recheck-btn"
                  onClick={() => {
                    void handleRecheckConflict();
                  }}
                >
                  再次核对
                </Button>
                <Button size="sm" kind="ghost" onClick={() => onOpenChange(false)}>
                  关闭向导
                </Button>
              </div>
            }
          />
        </div>
      )}

      {conflictState?.phase === 'reviewing' && (
        <div className={styles.conflictReviewBox} role="region" aria-label="冲突核对" data-testid="rule-save-conflict">
          <div className={styles.conflictReviewHeader}>
            <span className={styles.conflictReviewTitle}>
              已核对最新草稿
              {conflictState.latestRevision !== null
                ? `（修订 r${conflictState.latestRevision}）`
                : ''}
            </span>
            <span className={styles.subMono}>
              {conflictState.latestDoc.implementation.package}@
              {conflictState.latestDoc.implementation.version} ·{' '}
              {conflictState.latestDoc.implementation.entry}
            </span>
          </div>

          {conflictComparisonRows.length === 0 ? (
            <span>你的提交与当前最新草稿内容一致。</span>
          ) : (
            <div className={styles.detailTableScroller}>
              <table className={styles.detailTable}>
                <thead>
                  <tr>
                    <th>差异项</th>
                    <th>最新已保存</th>
                    <th>你的提交</th>
                  </tr>
                </thead>
                <tbody>
                  {conflictComparisonRows.map((row) => (
                    <tr key={row.key}>
                      <td>{row.label}</td>
                      <td>
                        <span className={styles.diffBefore}>{row.before}</span>
                      </td>
                      <td>
                        <span className={styles.diffAfter}>{row.after}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <label className={styles.conflictConfirmLabel}>
            <input
              type="checkbox"
              data-testid="rule-conflict-confirm-checkbox"
              checked={conflictState.confirmed}
              onChange={(event) => {
                const checked = event.target.checked;
                setConflictState((prev) =>
                  prev?.phase === 'reviewing' ? { ...prev, confirmed: checked } : prev,
                );
              }}
            />
            <span>确认按最新版本保存</span>
          </label>
        </div>
      )}

      {saveError && savePhase !== 'conflict' && (
        <ErrorNotice
          message={saveError.detail || saveError.title}
          requestId={saveError.requestId ?? undefined}
        />
      )}

      {serverFieldIssues.length > 0 && (() => {
        const topSaveMessage = (saveError?.detail || saveError?.title || '').trim();
        const visibleIssues = serverFieldIssues.filter((issue) => {
          const canJump = Boolean(issue.fieldName || issue.stepId !== 'metadata');
          if (canJump) {
            return true;
          }
          const reason = issue.reason.trim();
          return Boolean(reason) && !topSaveMessage.includes(reason);
        });
        if (visibleIssues.length === 0) {
          return null;
        }
        return (
          <div className={styles.inlineFieldIssues} role="alert">
            {visibleIssues.map((issue, idx) => (
              <div key={`${issue.pointer}-${idx}`} className={styles.issueRow}>
                <span>
                  <strong>{issue.label}</strong>：{issue.reason}
                </span>
                {(issue.fieldName || issue.stepId !== 'metadata') && (
                  <Button
                    size="sm"
                    kind="ghost"
                    onClick={() => jumpToField(issue.stepId, issue.fieldName)}
                  >
                    {issue.fieldName ? '定位字段' : '查看步骤'}
                  </Button>
                )}
              </div>
            ))}
          </div>
        );
      })()}
    </div>
  );

  const steps: readonly StepDialogStep[] = [
    { id: 'select', title: '选择来源', content: stepSelectContent },
    {
      id: 'review',
      title:
        mode === 'reregister'
          ? '核对与差异'
          : isQuery
            ? '核对视图与映射'
            : isAttribution
              ? '核对分摊依据'
              : '核对输入输出',
      content: stepReviewContent,
    },
    {
      id: 'metadata',
      title: isQuery || isAttribution ? '命名与说明' : '命名与用途',
      content: stepMetadataContent,
    },
    { id: 'confirm', title: '确认', hideHeading: true, content: stepConfirmContent },
  ];

  return (
    <StepDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && savingRef.current) {
          return;
        }
        onOpenChange(nextOpen);
      }}
      title={mode === 'reregister'
        ? existingVariant === 'query'
          ? '重新登记查询'
          : existingVariant === 'attribution' ? '重新登记分摊规则' : '重新登记函数'
        : '登记函数或查询'}
      size="lg"
      closeLabel="关闭登记向导"
      steps={steps}
      activeStepId={stepId}
      onStepChange={handleStepChange}
      focusTarget={focusTarget}
      finishLabel={finishLabel}
      finishDisabled={isFinishDisabled}
      onFinish={handleFinish}
    />
  );
}
