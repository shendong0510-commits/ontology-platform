// 函数与查询详情视图：区分读者业务视图（model=false）与建模视图（model=true），支持版本切换、查询视图对照、指针定位与试算。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
} from '../../../app/session/SessionContext';
import { useWorkspace, useWritableChange } from '../../../app/WorkspaceContext';
import { domainColor } from '../../../shared/domainColor';
import { formatChangeTimestamp, resolveDomainName } from '../../../shared/api/changes';
import {
  canEditDefinitionsForDomainId,
  formatDefinitionRevisionEtag,
} from '../../../shared/api/definitions';
import {
  buildHealthFindingsQueryKey,
  type HealthFixNavigationState,
  invalidateHealthQueries,
  rerunHealthChecks,
} from '../../../shared/api/healthChecks';
import {
  buildReleasesListQueryKey,
  listReleasesWithMeta,
  type ReleaseListResult,
  type ReleaseSummary,
} from '../../../shared/api/releases';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
} from '../../../shared/api/requests';
import {
  type AttributionDetail,
  buildRuleDetailQueryKey,
  buildRuleReferencesQueryKey,
  EMPTY_FUNCTION_REFERENCES,
  extractFunctionReferenceIds,
  fetchFunctionReferences,
  type FunctionReferenceMap,
  getQueryHealthReport,
  getRuleDefinition,
  type HealthReport,
  isModelingAttributionDetail,
  isModelingFunctionDetail,
  isModelingQueryDetail,
  isQueryDetail,
  type QueryManualDocument,
  type RuleDetailRecord,
  type SavedFunctionDraft,
  type SavedQueryDraft,
  type SavedRuleOrQueryDraft,
} from '../../../shared/api/rules';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GRule,
  IconCheck,
  IconChevronRight,
  IconCopy,
  IconRefresh,
  Select,
  type SelectOption,
  StatusDot,
} from '../../../shared/ui';
import {
  buildQueryColumnMappings,
  buildQueryMismatchDisplay,
  evaluateQueryComparisonStatus,
  formatComparisonFindingResolution,
  formatQueryFilter,
  formatQueryMetric,
  formatViewPath,
  mapQueryPointerToSection,
  queryCategoryLabel,
  resolveQueryPropertyName,
} from '../model/queryModel';
import {
  formatAttributionBasisDisplay,
  formatExpressionCasesSummary,
  formatFunctionInputSource,
  formatTypeWithUnit,
  formatValidRange,
  mapFunctionPointerToField,
  METRIC_DIRECTION_LABELS,
  resolveObjectDisplayName,
  RULE_CATEGORY_LABELS,
  RULE_IMPL_KIND_LABELS,
  RULE_STATUS_LABELS,
} from '../model/ruleModel';
import styles from '../RulesPage.module.css';
import { FunctionSourcePanel } from './FunctionSourcePanel';
import { QueryTrialCard } from './QueryTrialCard';
import { RuleTrialCard } from './RuleTrialCard';

export type RuleDetailViewMode =
  | { readonly kind: 'change' }
  | { readonly kind: 'published' }
  | { readonly kind: 'release'; readonly release: number };

export interface RuleDetailViewProps {
  stableId: string;
  verifiedChangeId: string | null;
  activeChangeTitle: string | null;
  hasWritableChange: boolean;
  canOpenChange: boolean;
  canAccessHistory: boolean;
  viewMode: RuleDetailViewMode;
  onViewModeChange: (next: RuleDetailViewMode) => void;
  savedNotice: string | null;
  reregisterLoading?: boolean;
  healthFixState?: HealthFixNavigationState | null;
  onReturnToHealth?: () => void;
  onOpenHealthPage?: () => void;
  onBackToList: () => void;
  onRequestReregister: (record: RuleDetailRecord) => void;
  onRequestChangeToReregister: (stableId: string, domainId: string) => void;
  onRequestChangeToTrial?: () => void;
}

async function copyDigestText(value: string): Promise<boolean> {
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

function versionLabel(record: ReleaseSummary): string {
  return [record.implementationVersion, `发布 ${record.release}`].filter(Boolean).join(' · ');
}

function encodeViewModeValue(mode: RuleDetailViewMode): string {
  if (mode.kind === 'change') {
    return 'change';
  }
  if (mode.kind === 'published') {
    return 'published';
  }
  return `release:${mode.release}`;
}

function decodeViewModeValue(raw: string): RuleDetailViewMode | null {
  if (raw === 'change') {
    return { kind: 'change' };
  }
  if (raw === 'published') {
    return { kind: 'published' };
  }
  if (raw.startsWith('release:')) {
    const parsed = Number.parseInt(raw.slice('release:'.length), 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return { kind: 'release', release: parsed };
    }
  }
  return null;
}

interface DigestLineProps {
  label: string;
  digest: string;
}

function DigestLine({ label, digest }: DigestLineProps): ReactElement {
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
    const ok = await copyDigestText(digest);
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
    <div className={styles.digestRow}>
      <code className={styles.digestCode}>{digest}</code>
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
    </div>
  );
}

/** 渲染单条函数与查询详情：自动按服务端 model 标记裁剪读者/建模视图并支持版本切换。 */
export function RuleDetailView({
  stableId,
  verifiedChangeId,
  activeChangeTitle,
  hasWritableChange,
  canOpenChange,
  canAccessHistory,
  viewMode,
  onViewModeChange,
  savedNotice,
  reregisterLoading = false,
  healthFixState = null,
  onReturnToHealth,
  onOpenHealthPage,
  onBackToList,
  onRequestReregister,
  onRequestChangeToReregister,
  onRequestChangeToTrial,
}: RuleDetailViewProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const writableChange = useWritableChange();

  const businessTimezone = session.settings.businessTimezone;

  // change 与 release 严格互斥，避免组合出非法请求参数
  const detailReleaseParam = viewMode.kind === 'release' ? viewMode.release : null;
  const detailChangeParam =
    detailReleaseParam === null && viewMode.kind === 'change' ? verifiedChangeId : null;

  const detailQueryKey = useMemo(
    () =>
      buildRuleDetailQueryKey(
        workspace.queryScope,
        stableId,
        { changeId: detailChangeParam, release: detailReleaseParam },
        { domainScope: workspace.selectedDomainValue },
      ),
    [
      workspace.queryScope,
      workspace.selectedDomainValue,
      stableId,
      detailChangeParam,
      detailReleaseParam,
    ],
  );

  const detailQuery = useQuery<RuleDetailRecord>({
    queryKey: detailQueryKey,
    enabled: Boolean(stableId),
    staleTime: 0,
    queryFn: ({ signal }) =>
      getRuleDefinition(requestClient, stableId, {
        change: detailChangeParam,
        release: detailReleaseParam,
        signal,
      }),
  });

  // 确认本条定义在当前身份与域范围内具备建模读取权后再拉取历史发布列表，避免对读者或无权域发出多余 /releases 请求
  const modelConfirmScopeKey = `${workspace.queryScope.memberId}:${workspace.queryScope.authzGeneration}:${workspace.selectedDomainValue ?? 'none'}:${stableId}`;
  const [confirmedModelKey, setConfirmedModelKey] = useState<string | null>(null);
  const currentRecord = detailQuery.data ?? null;
  const { setHeaderSlots } = workspace;
  const definition = currentRecord?.data.document;
  const title = definition?.name || (definition?.kind === 'query' ? '未命名查询' : '未命名定义');
  const markColor = domainColor(session.domains.find((domain) => domain.id === definition?.domainId));
  const hasDefinition = Boolean(definition && !detailQuery.isError);
  useEffect(() => {
    setHeaderSlots({
      title: hasDefinition ? title : '函数与查询',
      titleSlot: hasDefinition ? (
        <span className={styles.headerTitle}>
          <button type="button" className={styles.crumb} onClick={onBackToList}>函数与查询</button>
          <IconChevronRight size={14} />
          <span className={styles.ruleMark} style={{ backgroundColor: markColor }}>
            <GRule size={15} />
          </span>
          <span className={styles.headerName}>{title}</span>
        </span>
      ) : undefined,
    });
    return () => setHeaderSlots({});
  }, [hasDefinition, title, markColor, onBackToList, setHeaderSlots]);
  const isModelingFunc = Boolean(currentRecord && isModelingFunctionDetail(currentRecord.data));
  const isModelingAttr = Boolean(currentRecord && isModelingAttributionDetail(currentRecord.data));
  const isModelingQuery = Boolean(currentRecord && isModelingQueryDetail(currentRecord.data));
  const isModeling = isModelingFunc || isModelingAttr || isModelingQuery;

  useEffect(() => {
    if (isModeling) {
      setConfirmedModelKey(modelConfirmScopeKey);
    }
  }, [isModeling, modelConfirmScopeKey]);

  const hasConfirmedModel = confirmedModelKey === modelConfirmScopeKey || isModeling;

  const releasesScopeKey = `${stableId}:${workspace.queryScope.memberId}:${workspace.queryScope.authzGeneration}:${workspace.selectedDomainValue ?? 'none'}:${workspace.queryScope.release ?? 'none'}`;
  const [extraReleases, setExtraReleases] = useState<ReleaseSummary[]>([]);
  const [extraNextCursor, setExtraNextCursor] = useState<string | null | undefined>(undefined);
  const [loadingMoreReleases, setLoadingMoreReleases] = useState(false);
  const [loadMoreReleasesError, setLoadMoreReleasesError] = useState<string | null>(null);

  const loadMoreMountedRef = useRef(true);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const loadMoreSeqRef = useRef(0);
  const visitedReleaseCursorsRef = useRef<Set<string>>(new Set());
  const releasesScopeKeyRef = useRef(releasesScopeKey);
  releasesScopeKeyRef.current = releasesScopeKey;

  useEffect(() => {
    loadMoreMountedRef.current = true;
    return () => {
      loadMoreMountedRef.current = false;
      loadMoreAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    loadMoreAbortRef.current?.abort();
    loadMoreSeqRef.current += 1;
    visitedReleaseCursorsRef.current = new Set();
    setExtraReleases([]);
    setExtraNextCursor(undefined);
    setLoadingMoreReleases(false);
    setLoadMoreReleasesError(null);
  }, [releasesScopeKey, canAccessHistory]);

  const releasesQueryKey = useMemo(
    () =>
      buildReleasesListQueryKey(
        workspace.queryScope,
        { functionId: stableId, pageSize: 100 },
        workspace.selectedDomainValue,
      ),
    [workspace.queryScope, workspace.selectedDomainValue, stableId],
  );

  const releasesQuery = useQuery<ReleaseListResult>({
    queryKey: releasesQueryKey,
    enabled: Boolean(canAccessHistory && (hasConfirmedModel || viewMode.kind === 'release')),
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) => listReleasesWithMeta(requestClient, { functionId: stableId, pageSize: 100 }, signal),
  });

  const nextReleaseCursor =
    extraNextCursor !== undefined ? extraNextCursor : (releasesQuery.data?.page.next ?? null);

  const allReleases = useMemo<ReleaseSummary[]>(() => {
    const firstItems = releasesQuery.data?.page.items ?? [];
    if (extraReleases.length === 0) {
      return firstItems;
    }
    const seen = new Set<number>();
    const merged: ReleaseSummary[] = [];
    for (const rel of firstItems) {
      if (!seen.has(rel.release)) {
        seen.add(rel.release);
        merged.push(rel);
      }
    }
    for (const rel of extraReleases) {
      if (!seen.has(rel.release)) {
        seen.add(rel.release);
        merged.push(rel);
      }
    }
    return merged;
  }, [releasesQuery.data?.page.items, extraReleases]);

  const handleLoadMoreReleases = useCallback(async () => {
    if (!canAccessHistory || loadingMoreReleases || !nextReleaseCursor) {
      return;
    }
    if (visitedReleaseCursorsRef.current.has(nextReleaseCursor)) {
      setExtraNextCursor(null);
      return;
    }

    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    const seq = loadMoreSeqRef.current + 1;
    loadMoreSeqRef.current = seq;
    const launchScopeKey = releasesScopeKeyRef.current;
    const cursorToFetch = nextReleaseCursor;

    setLoadingMoreReleases(true);
    setLoadMoreReleasesError(null);

    try {
      const result = await listReleasesWithMeta(
        requestClient,
        { functionId: stableId, cursor: cursorToFetch, pageSize: 100 },
        controller.signal,
      );
      if (
        !loadMoreMountedRef.current ||
        controller.signal.aborted ||
        loadMoreSeqRef.current !== seq ||
        releasesScopeKeyRef.current !== launchScopeKey
      ) {
        return;
      }
      visitedReleaseCursorsRef.current.add(cursorToFetch);
      setExtraReleases((prev) => {
        const seen = new Set(prev.map((item) => item.release));
        const additions = result.page.items.filter((item) => !seen.has(item.release));
        return additions.length > 0 ? [...prev, ...additions] : prev;
      });
      const upcomingCursor = result.page.next ?? null;
      setExtraNextCursor(
        upcomingCursor && !visitedReleaseCursorsRef.current.has(upcomingCursor)
          ? upcomingCursor
          : null,
      );
    } catch (err) {
      if (
        !loadMoreMountedRef.current ||
        controller.signal.aborted ||
        loadMoreSeqRef.current !== seq ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setLoadMoreReleasesError(problem.detail || problem.title);
    } finally {
      if (loadMoreMountedRef.current && loadMoreSeqRef.current === seq) {
        setLoadingMoreReleases(false);
      }
    }
  }, [canAccessHistory, loadingMoreReleases, nextReleaseCursor, requestClient, stableId]);

  const modelingFuncDoc: SavedFunctionDraft | null =
    currentRecord && isModelingFunctionDetail(currentRecord.data)
      ? currentRecord.data.document
      : null;
  const modelingAttrDetail: AttributionDetail | null =
    currentRecord && isModelingAttributionDetail(currentRecord.data)
      ? currentRecord.data
      : null;
  const modelingQueryDoc: SavedQueryDraft | null =
    currentRecord && isModelingQueryDetail(currentRecord.data)
      ? currentRecord.data.document
      : null;
  const modelingDoc: SavedRuleOrQueryDraft | null =
    modelingFuncDoc ?? modelingAttrDetail?.document ?? modelingQueryDoc;

  const isHistoricalView = viewMode.kind === 'release';
  const isDraftInChange = Boolean(
    modelingDoc &&
      !isHistoricalView &&
      viewMode.kind === 'change' &&
      typeof currentRecord?.data.revision === 'number' &&
      currentRecord.data.changeId === verifiedChangeId,
  );
  const canEditTargetDomain = Boolean(
    modelingDoc && canEditDefinitionsForDomainId(session, modelingDoc.domainId),
  );
  const shouldFetchPublishedForTrial = Boolean(
    (modelingFuncDoc || modelingQueryDoc) &&
      isDraftInChange &&
      canEditTargetDomain &&
      verifiedChangeId &&
      viewMode.kind === 'change',
  );

  const publishedForTrialQueryKey = useMemo(
    () =>
      buildRuleDetailQueryKey(
        workspace.queryScope,
        stableId,
        { changeId: null, release: null },
        { domainScope: workspace.selectedDomainValue },
      ),
    [workspace.queryScope, workspace.selectedDomainValue, stableId],
  );

  const publishedForTrialQuery = useQuery<RuleDetailRecord>({
    queryKey: publishedForTrialQueryKey,
    enabled: shouldFetchPublishedForTrial,
    staleTime: 15_000,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) =>
      getRuleDefinition(requestClient, stableId, {
        change: null,
        release: null,
        signal,
      }),
  });

  const publishedFuncDocForTrial: SavedFunctionDraft | null =
    shouldFetchPublishedForTrial &&
    publishedForTrialQuery.data &&
    isModelingFunctionDetail(publishedForTrialQuery.data.data)
      ? publishedForTrialQuery.data.data.document
      : null;

  const publishedQueryDocForTrial: SavedQueryDraft | null =
    shouldFetchPublishedForTrial &&
    publishedForTrialQuery.data &&
    isModelingQueryDetail(publishedForTrialQuery.data.data)
      ? publishedForTrialQuery.data.data.document
      : null;

  const referenceIds = useMemo(
    () =>
      modelingDoc
        ? extractFunctionReferenceIds([
            modelingDoc,
            publishedFuncDocForTrial ?? publishedQueryDocForTrial,
          ])
        : { objectTypeIds: [], linkIds: [] },
    [modelingDoc, publishedFuncDocForTrial, publishedQueryDocForTrial],
  );
  const hasReferences =
    referenceIds.objectTypeIds.length > 0 || referenceIds.linkIds.length > 0;

  const referencesQueryKey = useMemo(
    () =>
      buildRuleReferencesQueryKey(
        workspace.queryScope,
        referenceIds,
        { changeId: detailChangeParam, release: detailReleaseParam },
        { domainScope: workspace.selectedDomainValue },
      ),
    [
      workspace.queryScope,
      workspace.selectedDomainValue,
      referenceIds,
      detailChangeParam,
      detailReleaseParam,
    ],
  );

  const referencesQuery = useQuery<FunctionReferenceMap>({
    queryKey: referencesQueryKey,
    enabled: Boolean(modelingDoc && hasReferences),
    staleTime: 15_000,
    queryFn: ({ signal }) =>
      fetchFunctionReferences(
        requestClient,
        referenceIds,
        { change: detailChangeParam, release: detailReleaseParam },
        signal,
      ),
  });

  const refMap = referencesQuery.data ?? EMPTY_FUNCTION_REFERENCES;

  // 登记查询视图对照：只读 GET /health/findings?definitionId=...&change=...，不自动触发昂贵重查
  const queryHealthEnabled = Boolean(modelingQueryDoc && !isHistoricalView);
  const queryHealthQueryKey = useMemo(
    () =>
      buildHealthFindingsQueryKey(
        workspace.queryScope,
        {
          changeId: detailChangeParam,
          domainId: null,
          definitionId: stableId,
          severity: null,
          includeSnoozed: false,
          cursor: null,
          pageSize: 50,
        },
        { domainScope: workspace.selectedDomainValue },
      ),
    [workspace.queryScope, workspace.selectedDomainValue, detailChangeParam, stableId],
  );

  const queryHealthQuery = useQuery<HealthReport>({
    queryKey: queryHealthQueryKey,
    enabled: queryHealthEnabled,
    staleTime: 0,
    retry: false,
    refetchInterval: (query) => {
      const state = evaluateQueryComparisonStatus(query.state.data, stableId).state;
      return state === 'running' ? 2500 : false;
    },
    queryFn: ({ signal }) =>
      getQueryHealthReport(
        requestClient,
        { definitionId: stableId, change: detailChangeParam, pageSize: 50 },
        signal,
      ),
  });

  const comparisonEval = useMemo(
    () => evaluateQueryComparisonStatus(queryHealthQuery.data, stableId),
    [queryHealthQuery.data, stableId],
  );

  const queryHealthErrorProblem = useMemo(() => {
    if (!queryHealthQuery.error || isAbortOrStaleError(queryHealthQuery.error)) {
      return null;
    }
    return queryHealthQuery.error instanceof ApiProblemError
      ? queryHealthQuery.error.problem
      : parseProblem(null);
  }, [queryHealthQuery.error]);

  const [rerunSubmitting, setRerunSubmitting] = useState(false);
  const [rerunError, setRerunError] = useState<ParsedProblem | null>(null);
  const rerunAbortRef = useRef<AbortController | null>(null);
  const rerunSeqRef = useRef(0);
  const queryDetailScopeKey = `${modelConfirmScopeKey}:${detailChangeParam ?? 'pub'}:${detailReleaseParam ?? 'cur'}`;
  const queryDetailScopeKeyRef = useRef(queryDetailScopeKey);
  queryDetailScopeKeyRef.current = queryDetailScopeKey;

  useEffect(() => {
    rerunAbortRef.current?.abort();
    rerunSeqRef.current += 1;
    setRerunSubmitting(false);
    setRerunError(null);
  }, [queryDetailScopeKey]);

  useEffect(
    () => () => {
      rerunAbortRef.current?.abort();
    },
    [],
  );

  const canRerunDraftComparison = Boolean(
    queryHealthEnabled &&
      detailChangeParam &&
      writableChange &&
      writableChange.id === detailChangeParam &&
      typeof writableChange.change.revision === 'number',
  );

  const handleRerunQueryComparison = useCallback(async () => {
    if (
      !canRerunDraftComparison ||
      !writableChange ||
      rerunSubmitting ||
      comparisonEval.state === 'running'
    ) {
      return;
    }
    rerunAbortRef.current?.abort();
    const controller = new AbortController();
    rerunAbortRef.current = controller;
    const seq = rerunSeqRef.current + 1;
    rerunSeqRef.current = seq;
    const launchScope = queryDetailScopeKeyRef.current;

    setRerunSubmitting(true);
    setRerunError(null);

    try {
      await rerunHealthChecks(requestClient, {
        changeId: writableChange.id,
        changeEtag: formatDefinitionRevisionEtag(writableChange.change.revision),
        idempotencyKey: createIdempotencyKey(),
        signal: controller.signal,
      });
      if (
        !loadMoreMountedRef.current ||
        controller.signal.aborted ||
        rerunSeqRef.current !== seq ||
        queryDetailScopeKeyRef.current !== launchScope
      ) {
        return;
      }
      await invalidateHealthQueries(queryClient, workspace.queryScope);
      await queryHealthQuery.refetch();
    } catch (err) {
      if (
        !loadMoreMountedRef.current ||
        controller.signal.aborted ||
        rerunSeqRef.current !== seq ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      setRerunError(err instanceof ApiProblemError ? err.problem : parseProblem(null));
    } finally {
      if (loadMoreMountedRef.current && rerunSeqRef.current === seq) {
        setRerunSubmitting(false);
      }
    }
  }, [
    canRerunDraftComparison,
    writableChange,
    rerunSubmitting,
    comparisonEval.state,
    requestClient,
    queryClient,
    workspace.queryScope,
    queryHealthQuery,
  ]);

  // 指针跳转高亮与键盘焦点定位（支持来自健康检查的 /view、/request、/columns 及详情页内就地点击）
  const detailRootRef = useRef<HTMLDivElement | null>(null);
  const highlightSeqRef = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);
  const focusRafRef = useRef<number | null>(null);
  const consumedHealthFixKeyRef = useRef<string | null>(null);
  const [highlightedTarget, setHighlightedTarget] = useState<{
    readonly anchor: 'view' | 'request' | 'columns' | 'meta';
    readonly columnName: string | null;
    readonly seq: number;
  } | null>(null);

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (focusRafRef.current !== null) {
        window.cancelAnimationFrame(focusRafRef.current);
      }
    },
    [],
  );

  const jumpToQueryPointer = useCallback((pointer: string) => {
    const loc = mapQueryPointerToSection(pointer);
    highlightSeqRef.current += 1;
    const seq = highlightSeqRef.current;
    setHighlightedTarget({
      anchor: loc.anchor,
      columnName: loc.columnName,
      seq,
    });
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedTarget((prev) => (prev && prev.seq === seq ? null : prev));
      highlightTimerRef.current = null;
    }, 3600);

    if (focusRafRef.current !== null) {
      window.cancelAnimationFrame(focusRafRef.current);
    }
    focusRafRef.current = window.requestAnimationFrame(() => {
      focusRafRef.current = null;
      const root = detailRootRef.current;
      if (!root || !root.isConnected) {
        return;
      }
      let targetEl: Element | null = null;
      if (loc.anchor === 'columns' && loc.columnName) {
        const rows = root.querySelectorAll('[data-health-column]');
        for (const row of rows) {
          if (row.getAttribute('data-health-column') === loc.columnName) {
            targetEl = row;
            break;
          }
        }
      }
      if (!targetEl && loc.anchor !== 'meta') {
        targetEl = root.querySelector(`[data-health-anchor="${loc.anchor}"]`);
      }
      if (targetEl instanceof HTMLElement) {
        const section = targetEl.closest('details');
        if (section) section.open = true;
        if (typeof targetEl.focus === 'function') {
          targetEl.focus({ preventScroll: true });
        }
        if (typeof targetEl.scrollIntoView === 'function') {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
    });
  }, []);

  useEffect(() => {
    const fix = healthFixState?.healthFix;
    if (!fix || !modelingQueryDoc || fix.definitionId !== modelingQueryDoc.stableId) {
      return;
    }
    const token = `${fix.findingKey}:${fix.pointer}:${modelingQueryDoc.stableId}`;
    if (consumedHealthFixKeyRef.current === token) {
      return;
    }
    consumedHealthFixKeyRef.current = token;
    jumpToQueryPointer(fix.pointer);
  }, [healthFixState, modelingQueryDoc, jumpToQueryPointer]);

  const detailErrorProblem = useMemo(() => {
    if (!detailQuery.error || isAbortOrStaleError(detailQuery.error)) {
      return null;
    }
    return detailQuery.error instanceof ApiProblemError
      ? detailQuery.error.problem
      : parseProblem(null);
  }, [detailQuery.error]);

  // 最新一次直接编辑可能早于平台当前发布，避免把无关发布当作新的函数版本。
  const latestVersion = canAccessHistory ? allReleases[0] : undefined;

  const versionOptions = useMemo<SelectOption<string>[]>(() => {
    const options: SelectOption<string>[] = [];
    const seenReleaseValues = new Set<string>();
    if (verifiedChangeId) {
      options.push({
        value: 'change',
        label: '当前改动单',
        description: activeChangeTitle ?? undefined,
      });
    }
    options.push({
      value: 'published',
      label: latestVersion ? `当前 · ${versionLabel(latestVersion)}` : '当前发布',
    });
    if (canAccessHistory) {
      for (const rel of allReleases) {
        if (rel.release === latestVersion?.release) {
          continue;
        }
        const value = `release:${rel.release}`;
        seenReleaseValues.add(value);
        options.push({
          value,
          label: versionLabel(rel),
          description: `${rel.title} · ${formatChangeTimestamp(rel.publishedAt, businessTimezone)}`,
        });
      }
    }
    if (viewMode.kind === 'release') {
      const currentKey = `release:${viewMode.release}`;
      if (!seenReleaseValues.has(currentKey)) {
        options.push({
          value: currentKey,
          label: `发布 ${viewMode.release}`,
        });
      }
    }
    return options;
  }, [
    verifiedChangeId,
    activeChangeTitle,
    latestVersion,
    canAccessHistory,
    allReleases,
    businessTimezone,
    viewMode,
  ]);

  const hasMoreReleases = Boolean(canAccessHistory && nextReleaseCursor);
  const showVersionSwitcher =
    (versionOptions.length > 1 || hasMoreReleases) &&
    (hasConfirmedModel ||
      viewMode.kind === 'release' ||
      (viewMode.kind === 'published' && Boolean(verifiedChangeId)));

  const currentViewValue = encodeViewModeValue(viewMode);

  const renderVersionSwitcher = (): ReactElement | null => {
    if (!showVersionSwitcher) {
      return null;
    }
    return (
      <div className={styles.versionControlRow}>
        <div className={styles.versionSelectWrap}>
          <Select
            size="sm"
            aria-label="切换定义版本"
            options={versionOptions}
            value={currentViewValue}
            onValueChange={(next) => {
              if (!next) {
                return;
              }
              const parsed = decodeViewModeValue(next);
              if (parsed) {
                onViewModeChange(parsed);
              }
            }}
          />
        </div>
        {hasMoreReleases && (
          <Button
            size="sm"
            kind="ghost"
            loading={loadingMoreReleases}
            disabled={loadingMoreReleases}
            data-testid="rule-load-more-releases"
            onClick={() => {
              void handleLoadMoreReleases();
            }}
          >
            {loadingMoreReleases ? '加载中…' : '加载更早发布'}
          </Button>
        )}
        {loadMoreReleasesError && (
          <span role="alert" className={styles.loadMoreError}>
            {loadMoreReleasesError}
          </span>
        )}
      </div>
    );
  };

  if (detailQuery.isPending) {
    return (
      <div className={styles.detailRoot} data-testid="rule-detail-loading">
        <div className={styles.detailTopBar}>
          <div className={styles.backRow}>
            <Button size="sm" kind="ghost" onClick={onBackToList}>
              ← 返回列表
            </Button>
          </div>
          {renderVersionSwitcher()}
        </div>
        <div className={styles.loadingBox} role="status">
          正在读取函数与查询详情…
        </div>
      </div>
    );
  }

  if (detailErrorProblem) {
    const isNotFound = detailErrorProblem.status === 404;
    if (isNotFound && viewMode.kind === 'release') {
      return (
        <div className={styles.detailRoot} data-testid="rule-detail-missing-release">
          <div className={styles.detailTopBar}>
            <div className={styles.backRow}>
              <Button size="sm" kind="ghost" onClick={onBackToList}>
                ← 返回列表
              </Button>
              <span className={styles.tagNeutral}>
                {showVersionSwitcher ? '历史只读' : `发布 ${viewMode.release} · 历史只读`}
              </span>
            </div>
            {renderVersionSwitcher()}
          </div>
          <EmptyState
            icon={GRule}
            message={`发布 ${viewMode.release} 中尚未包含此定义。`}
            action={
              <Button
                size="sm"
                kind="primary"
                onClick={() =>
                  onViewModeChange(verifiedChangeId ? { kind: 'change' } : { kind: 'published' })
                }
              >
                {verifiedChangeId ? '回到当前改动单' : '切换到当前发布'}
              </Button>
            }
          />
        </div>
      );
    }

    if (isNotFound && viewMode.kind === 'published' && verifiedChangeId) {
      return (
        <div className={styles.detailRoot} data-testid="rule-detail-unpublished-draft">
          <div className={styles.detailTopBar}>
            <div className={styles.backRow}>
              <Button size="sm" kind="ghost" onClick={onBackToList}>
                ← 返回列表
              </Button>
            </div>
            {renderVersionSwitcher()}
          </div>
          <EmptyState
            icon={GRule}
            message="此定义仅存在于当前改动单草稿，尚未发布。"
            action={
              <Button
                size="sm"
                kind="primary"
                onClick={() => onViewModeChange({ kind: 'change' })}
              >
                回到当前改动单
              </Button>
            }
          />
        </div>
      );
    }

    return (
      <div className={styles.detailRoot} data-testid="rule-detail-error">
        <div className={styles.detailTopBar}>
          <div className={styles.backRow}>
            <Button size="sm" kind="ghost" onClick={onBackToList}>
              ← 返回列表
            </Button>
          </div>
          {renderVersionSwitcher()}
        </div>
        {isNotFound ? (
          <EmptyState
            icon={GRule}
            message="未找到该函数或查询，可能已被移除或无权查看。"
            action={
              <Button size="sm" kind="secondary" onClick={onBackToList}>
                返回列表
              </Button>
            }
          />
        ) : (
          <ErrorNotice
            message={detailErrorProblem.detail || detailErrorProblem.title}
            requestId={detailErrorProblem.requestId ?? undefined}
            action={
              <Button size="sm" kind="secondary" onClick={() => void detailQuery.refetch()}>
                重试
              </Button>
            }
          />
        )}
      </div>
    );
  }

  if (
    !currentRecord ||
    (currentRecord.data.document?.kind !== 'function' &&
      currentRecord.data.document?.kind !== 'query')
  ) {
    return (
      <div className={styles.detailRoot}>
        <div className={styles.detailTopBar}>
          <Button size="sm" kind="ghost" onClick={onBackToList}>
            ← 返回列表
          </Button>
        </div>
        <EmptyState
          icon={GRule}
          message="未找到对应的规则、口径或查询定义。"
          action={
            <Button size="sm" kind="secondary" onClick={onBackToList}>
              返回列表
            </Button>
          }
        />
      </div>
    );
  }

  // ── 登记查询详情（区分读者业务视图 model=false 与建模视图 model=true） ──
  if (isQueryDetail(currentRecord.data)) {
    // 读者业务视图（model = false）：严格只展示业务手册字段，不暴露视图路径、等价读法、API 名或摘要
    if (!isModelingQueryDetail(currentRecord.data)) {
      const manualDoc = currentRecord.data.document as QueryManualDocument;
      const domainName = resolveDomainName(session.domains, manualDoc.domainId);
      const statusLabel = RULE_STATUS_LABELS[manualDoc.status] ?? manualDoc.status;
      const inputLabels = manualDoc.inputLabels ?? [];
      const outputLabels = manualDoc.outputLabels ?? [];

      return (
        <div className={styles.detailRoot} data-testid="rule-detail-reader">
          <div className={styles.detailTopBar}>
            <div className={styles.detailTitleArea}>
              <div className={styles.detailHeadingRow}>
                <span className={cx(styles.categoryBadge, styles.categoryQuery)}>{queryCategoryLabel(manualDoc.operation)}</span>
                <span className={styles.tagNeutral}>{statusLabel}</span>
              </div>
            </div>
            {renderVersionSwitcher()}
          </div>

          <div className={styles.metaGrid}>
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>分组</span>
              <span className={styles.metaValue}>{domainName}</span>
            </div>
            {manualDoc.aliases && manualDoc.aliases.length > 0 && (
              <div className={styles.metaItem}>
                <span className={styles.metaLabel}>别名</span>
                <span className={styles.metaValue}>{manualDoc.aliases.join('、')}</span>
              </div>
            )}
          </div>

          {manualDoc.description && (
            <section className={styles.section}>
              <h3 className={styles.sectionTitle}>业务说明</h3>
              <p className={styles.detailDescription}>{manualDoc.description}</p>
            </section>
          )}

          {inputLabels.length > 0 && (
            <section className={styles.section}>
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>来源范围</h3>
                <span className={styles.sectionCount}>{inputLabels.length} 项</span>
              </div>
              <ul className={styles.chipList} aria-label="来源范围列表">
                {inputLabels.map((label, idx) => (
                  <li key={`${label}-${idx}`} className={styles.tagNeutral}>
                    {label}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>输出列</h3>
              <span className={styles.sectionCount}>{outputLabels.length} 项</span>
            </div>
            {outputLabels.length === 0 ? (
              <span className={styles.metaLabel}>无输出列</span>
            ) : (
              <ul className={styles.chipList} aria-label="输出列列表">
                {outputLabels.map((label, idx) => (
                  <li key={`${label}-${idx}`} className={styles.tagNeutral}>
                    {label}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      );
    }

    // 查询建模视图（model = true）
    const qDoc = currentRecord.data.document;
    const domainName = resolveDomainName(session.domains, qDoc.domainId);
    const statusLabel = (isDraftInChange ? '发布后 · ' : '') + (RULE_STATUS_LABELS[qDoc.status] ?? qDoc.status);
    const subjectName = resolveObjectDisplayName(qDoc.objectType, refMap);
    const viewPathText = formatViewPath(qDoc.view);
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
    const columnRows = buildQueryColumnMappings(qDoc, refMap);
    const dependencies = qDoc.implementation.dependencies ?? [];
    const draftFindings = currentRecord.data.findings ?? [];

    const canReregisterNow = Boolean(!isHistoricalView && canEditTargetDomain && hasWritableChange);
    const canRequestChangeForReregister = Boolean(
      !isHistoricalView && canEditTargetDomain && !hasWritableChange && canOpenChange,
    );
    const mismatchDisplay =
      comparisonEval.state === 'mismatch'
        ? buildQueryMismatchDisplay(comparisonEval.log006Findings)
        : null;
    const visibleLog006Findings =
      comparisonEval.state === 'mismatch'
        ? (mismatchDisplay?.detailFindings ?? [])
        : comparisonEval.state === 'running' || comparisonEval.state === 'stale'
          ? []
          : comparisonEval.log006Findings;
    const visibleBlockingFindings =
      comparisonEval.state === 'running' || comparisonEval.state === 'stale'
        ? []
        : comparisonEval.blockingFindings;

    const isViewHighlighted = highlightedTarget?.anchor === 'view';
    const isRequestHighlighted = highlightedTarget?.anchor === 'request';
    const isColumnsHighlighted =
      highlightedTarget?.anchor === 'columns' && !highlightedTarget.columnName;

    return (
      <div
        ref={detailRootRef}
        className={styles.detailRoot}
        data-testid="rule-detail-model"
        data-definition-kind="query"
      >
        <div className={styles.detailTopBar}>
          <div className={styles.detailTitleArea}>
            <div className={styles.backRow}>
              {onReturnToHealth && (
                <Button
                  size="sm"
                  kind="ghost"
                  data-testid="rule-return-health-btn"
                  onClick={onReturnToHealth}
                >
                  ← 返回健康检查
                </Button>
              )}
              {isHistoricalView && (
                <span className={styles.tagNeutral}>
                  {showVersionSwitcher ? '历史只读' : `发布 ${viewMode.release} · 历史只读`}
                </span>
              )}
              {savedNotice ? (
                <span role="status" className={styles.savedInlineNote}>
                  {savedNotice}
                </span>
              ) : (
                <>
                  {isDraftInChange && <StatusDot tone="info" label="草稿" />}
                  {!isHistoricalView && !isDraftInChange && viewMode.kind === 'change' && (
                    <span className={styles.tagNeutral}>
                      {latestVersion
                        ? `沿用发布 ${latestVersion.release}`
                        : '沿用已发布版本'}
                    </span>
                  )}
                  {!isHistoricalView &&
                    !isDraftInChange &&
                    viewMode.kind === 'published' &&
                    !showVersionSwitcher && (
                      <span className={styles.tagNeutral}>
                        {latestVersion
                          ? versionLabel(latestVersion)
                          : '已发布'}
                      </span>
                    )}
                </>
              )}
            </div>
            <div className={styles.detailHeadingRow}>
              <span className={cx(styles.categoryBadge, styles.categoryQuery)}>{queryCategoryLabel(qDoc.operation)}</span>
              <span className={styles.tagNeutral}>{statusLabel}</span>
            </div>
          </div>

          <div className={styles.detailControls}>
            {renderVersionSwitcher()}
            {canReregisterNow && (
              <Button
                size="sm"
                kind="primary"
                loading={reregisterLoading}
                disabled={reregisterLoading}
                data-testid="rule-reregister-btn"
                onClick={() => onRequestReregister(currentRecord)}
              >
                重新登记
              </Button>
            )}
            {canRequestChangeForReregister && (
              <Button
                size="sm"
                kind="secondary"
                data-testid="rule-reregister-btn"
                onClick={() => onRequestChangeToReregister(qDoc.stableId, qDoc.domainId)}
              >
                重新登记
              </Button>
            )}
          </div>
        </div>

        {currentRecord.data.inOtherDraft && !isHistoricalView && (
          <div className={styles.calloutInfo} role="status">
            另有其他进行中的改动单也在修改此定义。
          </div>
        )}

        {qDoc.description && <p className={styles.detailDescription}>{qDoc.description}</p>}

        <dl className={styles.factsRow}>
          <div className={styles.factPair}>
            <dt>版本</dt>
            <dd>{qDoc.implementation.version}</dd>
          </div>
          {workspace.isAllDomainsSelected && (
            <div className={styles.factPair}>
              <dt>分组</dt>
              <dd>{domainName}</dd>
            </div>
          )}
          {qDoc.aliases && qDoc.aliases.length > 0 && (
            <div className={styles.factPair}>
              <dt>别名</dt>
              <dd>{qDoc.aliases.join('、')}</dd>
            </div>
          )}
        </dl>

        <section
          className={cx(
            styles.flatSection,
            styles.healthAnchorBox,
            isRequestHighlighted && styles.healthFocusTarget,
          )}
          data-health-anchor="request"
          tabIndex={-1}
          aria-label="查询内容"
        >
          <h3 className={styles.sectionTitle}>查询内容</h3>
          <dl className={styles.factsRow}>
            <div className={styles.factPair}>
              <dt>读取对象</dt>
              <dd>{subjectName}</dd>
            </div>
            {whereText && (
              <div className={styles.factPair}>
                <dt>筛选条件</dt>
                <dd>{whereText}</dd>
              </div>
            )}
            {qDoc.operation === 'objects' ? (
              <div className={styles.factPair}>
                <dt>读取属性</dt>
                <dd>{selectLabels.length > 0 ? selectLabels.join('、') : '全部可见属性'}</dd>
              </div>
            ) : (
              <>
                <div className={styles.factPair}>
                  <dt>分组依据</dt>
                  <dd>{groupLabels.length > 0 ? groupLabels.join('、') : '不分组（整体统计）'}</dd>
                </div>
                <div className={styles.factPair}>
                  <dt>统计项</dt>
                  <dd>
                    {metricItems.length > 0
                      ? metricItems
                          .map((item) => (item.unit ? `${item.label}（${item.unit}）` : item.label))
                          .join('、')
                      : '—'}
                  </dd>
                </div>
              </>
            )}
          </dl>
        </section>

        {!isHistoricalView && canEditTargetDomain && (
          <QueryTrialCard
            stableId={qDoc.stableId}
            draftDoc={qDoc}
            draftRevision={
              typeof currentRecord.data.revision === 'number' ? currentRecord.data.revision : null
            }
            publishedDoc={publishedQueryDocForTrial}
            isDraftInChange={isDraftInChange}
            verifiedChangeId={verifiedChangeId}
            canOpenChange={canOpenChange || canAccessHistory}
            viewModeKind={viewMode.kind === 'published' ? 'published' : 'change'}
            refMap={refMap}
            onSwitchToChangeView={() => onViewModeChange({ kind: 'change' })}
            onRequestChangeToTrial={onRequestChangeToTrial}
          />
        )}

        {!isHistoricalView && (
          <section
            className={styles.comparisonCard}
            aria-label="视图对照"
            data-testid="query-view-comparison"
          >
            <div className={styles.comparisonHeader}>
              <div className={styles.sectionTitleGroup}>
                <h3 className={styles.sectionTitle}>视图对照</h3>
                {comparisonEval.finishedAt && comparisonEval.state !== 'running' && (
                  <span className={styles.sectionCount}>
                    {formatChangeTimestamp(comparisonEval.finishedAt, businessTimezone)}
                  </span>
                )}
              </div>
              <div className={styles.detailControls}>
                {canRerunDraftComparison && (
                  <Button
                    size="sm"
                    kind="secondary"
                    icon={IconRefresh}
                    loading={rerunSubmitting}
                    disabled={rerunSubmitting || comparisonEval.state === 'running'}
                    data-testid="query-comparison-rerun-btn"
                    onClick={() => {
                      void handleRerunQueryComparison();
                    }}
                  >
                    {comparisonEval.state === 'running' ? '检查中…' : '重新检查'}
                  </Button>
                )}
                {onOpenHealthPage && (
                  <Button
                    size="sm"
                    kind="ghost"
                    data-testid="query-open-health-btn"
                    onClick={onOpenHealthPage}
                  >
                    健康检查
                  </Button>
                )}
              </div>
            </div>

            {rerunError && (
              <ErrorNotice
                message={rerunError.detail || rerunError.title}
                requestId={rerunError.requestId ?? undefined}
              />
            )}

            {queryHealthQuery.isPending ? (
              <span className={styles.metaLabel}>正在读取视图对照结果…</span>
            ) : queryHealthErrorProblem ? (
              <ErrorNotice
                message={queryHealthErrorProblem.detail || queryHealthErrorProblem.title}
                requestId={queryHealthErrorProblem.requestId ?? undefined}
                action={
                  <Button size="sm" kind="secondary" onClick={() => void queryHealthQuery.refetch()}>
                    重试
                  </Button>
                }
              />
            ) : (
              <>
                <div className={styles.comparisonStatusRow} data-comparison-state={comparisonEval.state}>
                  {comparisonEval.state === 'consistent' && (
                    <StatusDot tone="ok" label="视图与等价读法一致" />
                  )}
                  {comparisonEval.state === 'mismatch' && (
                    <StatusDot tone="bad" label="视图与等价读法存在差异" />
                  )}
                  {comparisonEval.state === 'cannot_compare' && (
                    <StatusDot tone="bad" label="无法完成视图对照" />
                  )}
                  {comparisonEval.state === 'running' && (
                    <StatusDot tone="info" label="正在执行视图对照…" />
                  )}
                  {comparisonEval.state === 'stale' && (
                    <StatusDot tone="warn" label="定义已变更，原对照结果已过时" />
                  )}
                  {comparisonEval.state === 'failed' && (
                    <StatusDot tone="bad" label="最近一次检查未完成" />
                  )}
                  {comparisonEval.state === 'unchecked' && (
                    <StatusDot tone="idle" label="尚未完成视图对照" />
                  )}

                  {comparisonEval.comparison &&
                    (comparisonEval.state === 'consistent' || comparisonEval.state === 'mismatch') && (
                      <div className={styles.comparisonMetrics} data-testid="query-comparison-counts">
                        <span
                          className={cx(
                            comparisonEval.comparison.onlyInView > 0 && styles.comparisonMetricAlert,
                          )}
                        >
                          只在视图 {comparisonEval.comparison.onlyInView}
                        </span>
                        <span
                          className={cx(
                            comparisonEval.comparison.onlyInRequest > 0 &&
                              styles.comparisonMetricAlert,
                          )}
                        >
                          只在读法 {comparisonEval.comparison.onlyInRequest}
                        </span>
                        <span
                          className={cx(
                            comparisonEval.comparison.duplicateKeys > 0 &&
                              styles.comparisonMetricAlert,
                          )}
                        >
                          重复键 {comparisonEval.comparison.duplicateKeys}
                        </span>
                      </div>
                    )}

                  {mismatchDisplay &&
                    mismatchDisplay.locatorActions.map((action) => (
                      <Button
                        key={action.key}
                        size="sm"
                        kind="ghost"
                        data-jump-anchor={action.anchor}
                        onClick={() => jumpToQueryPointer(action.pointer)}
                      >
                        {action.label}
                      </Button>
                    ))}
                </div>

                {comparisonEval.state === 'failed' && comparisonEval.activeRun?.message && (
                  <span className={styles.comparisonFindingMeta}>
                    {comparisonEval.activeRun.message}
                  </span>
                )}

                {visibleLog006Findings.length > 0 && (
                  <div className={styles.findingsList}>
                    {visibleLog006Findings.map((finding) => {
                      const loc = mapQueryPointerToSection(finding.pointer);
                      const primary = finding.detail?.trim() || finding.title;
                      const resolutionText = formatComparisonFindingResolution(
                        finding.resolution,
                        comparisonEval.state,
                      );
                      return (
                        <div
                          key={finding.key}
                          className={styles.comparisonFindingRow}
                          data-testid="query-comparison-finding"
                        >
                          <div className={styles.comparisonFindingMain}>
                            <span className={styles.comparisonFindingTitle}>{primary}</span>
                            {resolutionText && resolutionText !== primary && (
                              <span className={styles.comparisonFindingMeta}>
                                {resolutionText}
                              </span>
                            )}
                          </div>
                          {loc.anchor !== 'meta' && (
                            <Button
                              size="sm"
                              kind="ghost"
                              data-jump-anchor={loc.anchor}
                              onClick={() => jumpToQueryPointer(finding.pointer)}
                            >
                              定位{loc.label}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {visibleBlockingFindings.length > 0 && (
                  <div className={styles.findingsList}>
                    {visibleBlockingFindings.map((finding) => {
                      const loc = mapQueryPointerToSection(finding.pointer);
                      const primary = finding.detail?.trim() || finding.title;
                      return (
                        <div key={finding.key} className={styles.comparisonFindingRow}>
                          <div className={styles.comparisonFindingMain}>
                            <span className={styles.comparisonFindingTitle}>
                              {loc.label}：{primary}
                            </span>
                            {finding.resolution && finding.resolution !== primary && (
                              <span className={styles.comparisonFindingMeta}>
                                {finding.resolution}
                              </span>
                            )}
                          </div>
                          {loc.anchor !== 'meta' && (
                            <Button
                              size="sm"
                              kind="ghost"
                              data-jump-anchor={loc.anchor}
                              onClick={() => jumpToQueryPointer(finding.pointer)}
                            >
                              定位{loc.label}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </section>
        )}

        {draftFindings.length > 0 && (
          <section className={styles.flatSection} aria-label="草稿检查项">
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>检查项</h3>
              <span className={styles.sectionCount}>{draftFindings.length} 项</span>
            </div>
            <ul className={styles.findingsList}>
              {draftFindings.map((finding, idx) => {
                const mapped = mapQueryPointerToSection(finding.pointer);
                return (
                  <li key={`${finding.pointer}-${idx}`} className={styles.findingItem}>
                    <StatusDot
                      tone={finding.severity === 'blocking' ? 'bad' : 'warn'}
                      label={finding.severity === 'blocking' ? '阻断' : '提醒'}
                    />
                    <span className={styles.findingField}>{mapped.label}</span>
                    <span className={styles.findingReason}>{finding.reason}</span>
                    {mapped.anchor !== 'meta' && (
                      <Button
                        size="sm"
                        kind="ghost"
                        onClick={() => jumpToQueryPointer(finding.pointer)}
                      >
                        定位
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <details className={styles.techDetails} data-testid="rule-tech-details">
          <summary className={styles.techSummary}>
            <span className={styles.techSummaryLeft}>
              <IconChevronRight size={14} className={styles.techChevron} />
              <span>视图与列映射</span>
            </span>
          </summary>
          <div className={styles.techBody}>
            <section
              className={cx(
                styles.flatSection,
                styles.healthAnchorBox,
                isColumnsHighlighted && styles.healthFocusTarget,
              )}
              data-health-anchor="columns"
              tabIndex={-1}
              aria-label="列映射"
            >
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>列映射</h3>
                <span className={styles.sectionCount}>{columnRows.length} 列</span>
              </div>
              {columnRows.length === 0 ? (
                <span className={styles.metaLabel}>无列映射</span>
              ) : (
                <div className={styles.flatTableScroller}>
                  <table className={styles.flatTable} aria-label="视图列映射">
                    <thead>
                      <tr>
                        <th>视图列</th>
                        <th>对应业务项</th>
                        <th>单位</th>
                      </tr>
                    </thead>
                    <tbody>
                      {columnRows.map((row) => {
                        const isRowHighlighted =
                          highlightedTarget?.anchor === 'columns' &&
                          highlightedTarget.columnName === row.viewColumn;
                        return (
                          <tr
                            key={row.viewColumn}
                            data-health-column={row.viewColumn}
                            tabIndex={-1}
                            className={cx(isRowHighlighted && styles.healthFocusRow)}
                          >
                            <td className={styles.metaMono}>{row.viewColumn}</td>
                            <td>{row.targetLabel}</td>
                            <td className={styles.cellMuted}>{row.unit || '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
            <dl className={styles.kvList}>
              <dt>分组</dt>
              <dd>{domainName}</dd>
              <dt>API 名</dt>
              <dd className={styles.metaMono}>{qDoc.apiName || '—'}</dd>
              <dt>Doris 视图</dt>
              <dd
                className={cx(styles.metaMono, isViewHighlighted && styles.healthFocusInline)}
                data-health-anchor="view"
                tabIndex={-1}
                aria-label="Doris 视图"
              >
                {viewPathText}
              </dd>
              <dt>来源包</dt>
              <dd className={styles.metaMono}>{qDoc.implementation.package}</dd>
              <dt>包版本</dt>
              <dd className={styles.metaMono}>{qDoc.implementation.version}</dd>
              <dt>入口名</dt>
              <dd className={styles.metaMono}>{qDoc.implementation.entry}</dd>
              <dt>清单摘要 (SHA-256)</dt>
              <dd>
                <DigestLine label="清单摘要" digest={qDoc.implementation.manifest} />
              </dd>
              <dt>视图定义摘要 (SHA-256)</dt>
              <dd>
                <DigestLine label="视图定义摘要" digest={qDoc.view.createSha256} />
              </dd>
              <dt>依赖清单</dt>
              <dd>
                {dependencies.length === 0 ? (
                  <span>无第三方依赖</span>
                ) : (
                  <ul className={styles.chipList}>
                    {dependencies.map((dep) => (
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
  }

  // ── 分摊规则建模详情（model = true，无主体、输入输出、口径设置或试算） ──
  if (isModelingAttributionDetail(currentRecord.data)) {
    const aDoc = currentRecord.data.document;
    const domainName = resolveDomainName(session.domains, aDoc.domainId);
    const statusLabel = (isDraftInChange ? '发布后 · ' : '') + (RULE_STATUS_LABELS[aDoc.status] ?? aDoc.status);
    const implKindLabel = RULE_IMPL_KIND_LABELS[aDoc.implementation.kind] ?? aDoc.implementation.kind;
    const basisText = formatAttributionBasisDisplay(currentRecord.data.basisLabel, aDoc.basis);
    const dependencies = aDoc.implementation.dependencies ?? [];
    const findings = currentRecord.data.findings ?? [];

    const canReregisterNow = Boolean(!isHistoricalView && canEditTargetDomain && hasWritableChange);
    const canRequestChangeForReregister = Boolean(
      !isHistoricalView && canEditTargetDomain && !hasWritableChange && canOpenChange,
    );

    return (
      <div
        className={styles.detailRoot}
        data-testid="rule-detail-model"
        data-definition-kind="attribution"
      >
        <div className={styles.detailTopBar}>
          <div className={styles.detailTitleArea}>
            <div className={styles.backRow}>
              {onReturnToHealth && (
                <Button
                  size="sm"
                  kind="ghost"
                  data-testid="rule-return-health-btn"
                  onClick={onReturnToHealth}
                >
                  ← 返回健康检查
                </Button>
              )}
              {isHistoricalView && (
                <span className={styles.tagNeutral}>
                  {showVersionSwitcher ? '历史只读' : `发布 ${viewMode.release} · 历史只读`}
                </span>
              )}
              {savedNotice ? (
                <span role="status" className={styles.savedInlineNote}>
                  {savedNotice}
                </span>
              ) : (
                <>
                  {isDraftInChange && <StatusDot tone="info" label="草稿" />}
                  {!isHistoricalView && !isDraftInChange && viewMode.kind === 'change' && (
                    <span className={styles.tagNeutral}>
                      {latestVersion
                        ? `沿用发布 ${latestVersion.release}`
                        : '沿用已发布版本'}
                    </span>
                  )}
                  {!isHistoricalView &&
                    !isDraftInChange &&
                    viewMode.kind === 'published' &&
                    !showVersionSwitcher && (
                      <span className={styles.tagNeutral}>
                        {latestVersion
                          ? versionLabel(latestVersion)
                          : '已发布'}
                      </span>
                    )}
                </>
              )}
            </div>
            <div className={styles.detailHeadingRow}>
              <span className={cx(styles.categoryBadge, styles.categoryRule)}>分摊规则</span>
              <span className={styles.tagNeutral}>{statusLabel}</span>
            </div>
          </div>

          <div className={styles.detailControls}>
            {renderVersionSwitcher()}
            {canReregisterNow && (
              <Button
                size="sm"
                kind="primary"
                loading={reregisterLoading}
                disabled={reregisterLoading}
                data-testid="rule-reregister-btn"
                onClick={() => onRequestReregister(currentRecord)}
              >
                重新登记
              </Button>
            )}
            {canRequestChangeForReregister && (
              <Button
                size="sm"
                kind="secondary"
                data-testid="rule-reregister-btn"
                onClick={() => onRequestChangeToReregister(aDoc.stableId, aDoc.domainId)}
              >
                重新登记
              </Button>
            )}
          </div>
        </div>

        {currentRecord.data.inOtherDraft && !isHistoricalView && (
          <div className={styles.calloutInfo} role="status">
            另有其他进行中的改动单也在修改此定义。
          </div>
        )}

        {aDoc.description && <p className={styles.detailDescription}>{aDoc.description}</p>}

        <dl className={styles.factsRow}>
          <div className={styles.factPair}>
            <dt>实现</dt>
            <dd>
              {implKindLabel} · {aDoc.implementation.version}
            </dd>
          </div>
          <div className={styles.factPair}>
            <dt>分摊依据</dt>
            <dd data-testid="attribution-detail-basis">{basisText}</dd>
          </div>
          {workspace.isAllDomainsSelected && (
            <div className={styles.factPair}>
              <dt>分组</dt>
              <dd>{domainName}</dd>
            </div>
          )}
          {aDoc.aliases && aDoc.aliases.length > 0 && (
            <div className={styles.factPair}>
              <dt>别名</dt>
              <dd>{aDoc.aliases.join('、')}</dd>
            </div>
          )}
        </dl>

        {findings.length > 0 && (
          <section className={styles.flatSection} aria-label="草稿检查项">
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>检查项</h3>
              <span className={styles.sectionCount}>{findings.length} 项</span>
            </div>
            <ul className={styles.findingsList}>
              {findings.map((finding, idx) => {
                const mapped = mapFunctionPointerToField(finding.pointer, null);
                return (
                  <li key={`${finding.pointer}-${idx}`} className={styles.findingItem}>
                    <StatusDot
                      tone={finding.severity === 'blocking' ? 'bad' : 'warn'}
                      label={finding.severity === 'blocking' ? '阻断' : '提醒'}
                    />
                    <span className={styles.findingField}>{mapped.label}</span>
                    <span className={styles.findingReason}>{finding.reason}</span>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <details className={styles.techDetails} data-testid="rule-tech-details">
          <summary className={styles.techSummary}>
            <span className={styles.techSummaryLeft}>
              <IconChevronRight size={14} className={styles.techChevron} />
              <span>实现详情与清单摘要</span>
            </span>
          </summary>
          <div className={styles.techBody}>
            <dl className={styles.kvList}>
              <dt>分组</dt>
              <dd>{domainName}</dd>
              <dt>API 名</dt>
              <dd className={styles.metaMono}>{aDoc.apiName || '—'}</dd>
              <dt>来源包</dt>
              <dd className={styles.metaMono}>{aDoc.implementation.package}</dd>
              <dt>包版本</dt>
              <dd className={styles.metaMono}>{aDoc.implementation.version}</dd>
              <dt>入口名</dt>
              <dd className={styles.metaMono}>{aDoc.implementation.entry}</dd>
              <dt>清单摘要 (SHA-256)</dt>
              <dd>
                <DigestLine label="清单摘要" digest={aDoc.implementation.manifest} />
              </dd>
              {dependencies.length > 0 && (
                <>
                  <dt>依赖清单</dt>
                  <dd>
                    <ul className={styles.chipList}>
                      {dependencies.map((dep) => (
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
  }

  // 读者业务视图（model = false）：严格只展示业务字段，不暴露实现、API 名、摘要或内部编号
  if (!isModelingFunctionDetail(currentRecord.data)) {
    const rawDoc = currentRecord.data.document;
    if (!('inputLabels' in rawDoc)) {
      return (
        <div className={styles.detailRoot}>
          <div className={styles.detailTopBar}>
            <Button size="sm" kind="ghost" onClick={onBackToList}>
              ← 返回列表
            </Button>
          </div>
          <EmptyState
            icon={GRule}
            message="未找到该函数。"
            action={
              <Button size="sm" kind="secondary" onClick={onBackToList}>
                返回列表
              </Button>
            }
          />
        </div>
      );
    }
    const manualDoc = rawDoc;
    const domainName = resolveDomainName(session.domains, manualDoc.domainId);
    const categoryLabel = RULE_CATEGORY_LABELS[manualDoc.category] ?? manualDoc.category;
    const statusLabel = RULE_STATUS_LABELS[manualDoc.status] ?? manualDoc.status;
    const inputLabels = Array.isArray(manualDoc.inputLabels) ? manualDoc.inputLabels : [];
    const outputLabels = Array.isArray(manualDoc.outputLabels) ? manualDoc.outputLabels : [];
    const showInputOutputSections = inputLabels.length > 0 || outputLabels.length > 0;

    return (
      <div className={styles.detailRoot} data-testid="rule-detail-reader">
        <div className={styles.detailTopBar}>
          <div className={styles.detailTitleArea}>
            <div className={styles.detailHeadingRow}>
              <span
                className={cx(
                  styles.categoryBadge,
                  manualDoc.category === 'metric' ? styles.categoryMetric : styles.categoryRule,
                )}
              >
                {categoryLabel}
              </span>
              <span className={styles.tagNeutral}>{statusLabel}</span>
            </div>
          </div>
          {renderVersionSwitcher()}
        </div>

        <div className={styles.metaGrid}>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>分组</span>
            <span className={styles.metaValue}>{domainName}</span>
          </div>
          {manualDoc.aliases && manualDoc.aliases.length > 0 && (
            <div className={styles.metaItem}>
              <span className={styles.metaLabel}>别名</span>
              <span className={styles.metaValue}>{manualDoc.aliases.join('、')}</span>
            </div>
          )}
        </div>

        {manualDoc.description && (
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>业务说明</h3>
            <p className={styles.detailDescription}>{manualDoc.description}</p>
          </section>
        )}

        {showInputOutputSections && (
          <>
            <section className={styles.section}>
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>输入</h3>
                <span className={styles.sectionCount}>{inputLabels.length} 项</span>
              </div>
              {inputLabels.length === 0 ? (
                <span className={styles.metaLabel}>无输入</span>
              ) : (
                <ul className={styles.chipList} aria-label="输入列表">
                  {inputLabels.map((label, idx) => (
                    <li key={`${label}-${idx}`} className={styles.tagNeutral}>
                      {label}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className={styles.section}>
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>输出</h3>
                <span className={styles.sectionCount}>{outputLabels.length} 项</span>
              </div>
              {outputLabels.length === 0 ? (
                <span className={styles.metaLabel}>无输出</span>
              ) : (
                <ul className={styles.chipList} aria-label="输出列表">
                  {outputLabels.map((label, idx) => (
                    <li key={`${label}-${idx}`} className={styles.tagNeutral}>
                      {label}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    );
  }

  // 建模视图（model = true）
  const doc = currentRecord.data.document;
  const domainName = resolveDomainName(session.domains, doc.domainId);
  const canPreviewSource = (doc.implementation.kind === 'python' || doc.implementation.kind === 'expression') &&
    session.domains.some((domain) => domain.id === doc.domainId && domain.operations.includes('rule.register'));
  const categoryLabel = RULE_CATEGORY_LABELS[doc.category] ?? doc.category;
  const statusLabel = (isDraftInChange ? '发布后 · ' : '') + (RULE_STATUS_LABELS[doc.status] ?? doc.status);
  const implKindLabel = RULE_IMPL_KIND_LABELS[doc.implementation.kind] ?? doc.implementation.kind;
  const subjectName = resolveObjectDisplayName(doc.objectType, refMap);

  const canReregisterNow = Boolean(!isHistoricalView && canEditTargetDomain && hasWritableChange);
  const canRequestChangeForReregister = Boolean(
    !isHistoricalView && canEditTargetDomain && !hasWritableChange && canOpenChange,
  );

  const inputEntries = Object.entries(doc.inputs ?? {});
  const outputEntries = Object.entries(doc.outputs ?? {});
  const hasAnyCutoff = inputEntries.some(([, input]) => Boolean(input.cutoff));
  const appliesAtLabel = doc.appliesAt
    ? (doc.inputs?.[doc.appliesAt]?.label ?? doc.appliesAt)
    : null;

  const dependencies = doc.implementation.dependencies ?? [];
  const findings = currentRecord.data.findings ?? [];

  const expressionOutputsWithCases =
    doc.implementation.kind === 'expression'
      ? outputEntries.filter(([, out]) => Array.isArray(out.cases) && out.cases.length > 0)
      : [];

  return (
    <div className={styles.detailRoot} data-testid="rule-detail-model">
      <div className={styles.detailTopBar}>
        <div className={styles.detailTitleArea}>
          <div className={styles.backRow}>
            {isHistoricalView && (
              <span className={styles.tagNeutral}>
                {showVersionSwitcher ? '历史只读' : `发布 ${viewMode.release} · 历史只读`}
              </span>
            )}
            {savedNotice ? (
              <span role="status" className={styles.savedInlineNote}>
                {savedNotice}
              </span>
            ) : (
              <>
                {isDraftInChange && <StatusDot tone="info" label="草稿" />}
                {!isHistoricalView && !isDraftInChange && viewMode.kind === 'change' && (
                  <span className={styles.tagNeutral}>
                    {latestVersion
                      ? `沿用发布 ${latestVersion.release}`
                      : '沿用已发布版本'}
                  </span>
                )}
                {!isHistoricalView &&
                  !isDraftInChange &&
                  viewMode.kind === 'published' &&
                  !showVersionSwitcher && (
                    <span className={styles.tagNeutral}>
                      {latestVersion
                        ? versionLabel(latestVersion)
                        : '已发布'}
                    </span>
                  )}
              </>
            )}
          </div>
          <div className={styles.detailHeadingRow}>
            <span
              className={cx(
                styles.categoryBadge,
                doc.category === 'metric' ? styles.categoryMetric : styles.categoryRule,
              )}
            >
              {categoryLabel}
            </span>
            <span className={styles.tagNeutral}>{statusLabel}</span>
          </div>
        </div>

        <div className={styles.detailControls}>
          {renderVersionSwitcher()}
          {canReregisterNow && (
            <Button
              size="sm"
              kind="primary"
              loading={reregisterLoading}
              disabled={reregisterLoading}
              data-testid="rule-reregister-btn"
              onClick={() => onRequestReregister(currentRecord)}
            >
              重新登记
            </Button>
          )}
          {canRequestChangeForReregister && (
            <Button
              size="sm"
              kind="secondary"
              data-testid="rule-reregister-btn"
              onClick={() => onRequestChangeToReregister(doc.stableId, doc.domainId)}
            >
              重新登记
            </Button>
          )}
        </div>
      </div>

      {currentRecord.data.inOtherDraft && !isHistoricalView && (
        <div className={styles.calloutInfo} role="status">
          另有其他进行中的改动单也在修改此定义。
        </div>
      )}

      <section className={styles.functionSummary} aria-label="函数概览">
        <div className={styles.functionBusiness}>
          {doc.description && <p className={styles.detailDescription}>{doc.description}</p>}
          <dl className={styles.factsRow}>
            <div className={styles.factPair}>
              <dt>主体对象</dt>
              <dd>{subjectName}</dd>
            </div>
            {workspace.isAllDomainsSelected && (
              <div className={styles.factPair}>
                <dt>分组</dt>
                <dd>{domainName}</dd>
              </div>
            )}
            {doc.aliases && doc.aliases.length > 0 && (
              <div className={styles.factPair}>
                <dt>别名</dt>
                <dd>{doc.aliases.join('、')}</dd>
              </div>
            )}
          </dl>
        </div>
        <dl className={styles.functionSource}>
          <dt>实现</dt>
          <dd>{implKindLabel} · {doc.implementation.version}</dd>
          <dt>有效区间</dt>
          <dd>{formatValidRange(doc.validFrom, doc.validUntil, businessTimezone)}</dd>
          {appliesAtLabel && (
            <>
              <dt>适用时刻</dt>
              <dd>{appliesAtLabel}</dd>
            </>
          )}
        </dl>
      </section>

      {findings.length > 0 && (
        <section className={styles.flatSection} aria-label="草稿检查项">
          <div className={styles.sectionHeader}>
            <h3 className={styles.sectionTitle}>检查项</h3>
            <span className={styles.sectionCount}>{findings.length} 项</span>
          </div>
          <ul className={styles.findingsList}>
            {findings.map((finding, idx) => {
              const mapped = mapFunctionPointerToField(finding.pointer, doc);
              return (
                <li key={`${finding.pointer}-${idx}`} className={styles.findingItem}>
                  <StatusDot
                    tone={finding.severity === 'blocking' ? 'bad' : 'warn'}
                    label={finding.severity === 'blocking' ? '阻断' : '提醒'}
                  />
                  <span className={styles.findingField}>{mapped.label}</span>
                  <span className={styles.findingReason}>{finding.reason}</span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div className={cx(styles.signature, doc.category === 'rule' && !hasAnyCutoff && styles.signatureSplit)}>
        <section className={styles.flatSection}>
          <h3 className={styles.sectionTitle}>
            输入<span className={styles.count}>{inputEntries.length}</span>
          </h3>
          {inputEntries.length === 0 ? (
            <span className={styles.metaLabel}>无输入</span>
          ) : (
            <div className={styles.flatTableScroller}>
              <table className={styles.flatTable}>
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>类型与单位</th>
                    <th>来源</th>
                    {hasAnyCutoff && <th>截止依据</th>}
                  </tr>
                </thead>
                <tbody>
                  {inputEntries.map(([key, input]) => (
                    <tr key={key}>
                      <td>{input.label}</td>
                      <td>{formatTypeWithUnit(input.type, input.unit)}</td>
                      <td>
                        {formatFunctionInputSource(input.source, doc.objectType, refMap, doc.inputs)}
                      </td>
                      {hasAnyCutoff && (
                        <td>
                          {input.cutoff
                            ? (doc.inputs?.[input.cutoff]?.label ?? input.cutoff)
                            : '—'}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className={styles.flatSection}>
          <h3 className={styles.sectionTitle}>
            输出<span className={styles.count}>{outputEntries.length}</span>
          </h3>
          {outputEntries.length === 0 ? (
            <span className={styles.metaLabel}>无输出</span>
          ) : doc.category !== 'metric' && outputEntries.length === 1 ? (
            <p className={styles.singleOutputLine}>
              <span className={styles.singleOutputName}>{outputEntries[0][1].label}</span>
              <span className={styles.singleOutputType}>
                {formatTypeWithUnit(
                  outputEntries[0][1].type,
                  outputEntries[0][1].unit,
                  outputEntries[0][1].milliseconds,
                )}
              </span>
            </p>
          ) : (
            <div className={styles.flatTableScroller}>
              <table className={styles.flatTable}>
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>类型与单位</th>
                    {doc.category === 'metric' && (
                      <>
                        <th>优劣方向</th>
                        <th>预报</th>
                        <th>比较标准</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {outputEntries.map(([key, output]) => (
                    <tr key={key}>
                      <td>{output.label}</td>
                      <td>{formatTypeWithUnit(output.type, output.unit, output.milliseconds)}</td>
                      {doc.category === 'metric' && (
                        <>
                          <td>
                            {output.metric
                              ? METRIC_DIRECTION_LABELS[output.metric.direction]
                              : '未设置'}
                          </td>
                          <td>{output.metric ? (output.metric.forecast ? '是' : '否') : '—'}</td>
                          <td>{output.metric?.standard || '未设置'}</td>
                        </>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      {doc.category === 'metric' && doc.group && (
        <section className={styles.flatSection}>
          <h3 className={styles.sectionTitle}>可比组</h3>
          <dl className={styles.factsRow}>
            <div className={styles.factPair}>
              <dt>强制标准</dt>
              <dd>
                {doc.group.mandatory
                  ? (doc.outputs?.[doc.group.mandatory]?.label ?? doc.group.mandatory)
                  : '无'}
              </dd>
            </div>
            <div className={styles.factPair}>
              <dt>可选偏好</dt>
              <dd>
                {doc.group.preferences.length > 0
                  ? doc.group.preferences
                      .map((k) => doc.outputs?.[k]?.label ?? k)
                      .join('、')
                  : '无'}
              </dd>
            </div>
            <div className={styles.factPair}>
              <dt>默认标准</dt>
              <dd>
                {doc.group.defaultMetric
                  ? (doc.outputs?.[doc.group.defaultMetric]?.label ?? doc.group.defaultMetric)
                  : '无'}
              </dd>
            </div>
          </dl>
        </section>
      )}

      {!isHistoricalView && canEditTargetDomain && (
        <RuleTrialCard
          stableId={doc.stableId}
          draftDoc={doc}
          draftRevision={
            typeof currentRecord.data.revision === 'number' ? currentRecord.data.revision : null
          }
          publishedDoc={publishedFuncDocForTrial}
          publishedLoading={shouldFetchPublishedForTrial && publishedForTrialQuery.isPending}
          isDraftInChange={isDraftInChange}
          verifiedChangeId={verifiedChangeId}
          currentRelease={currentRecord.headerRelease}
          canOpenChange={canOpenChange || canAccessHistory}
          viewModeKind={viewMode.kind === 'published' ? 'published' : 'change'}
          refMap={refMap}
          referencesLoading={hasReferences && referencesQuery.isPending}
          onSwitchToChangeView={() => onViewModeChange({ kind: 'change' })}
          onRequestChangeToTrial={onRequestChangeToTrial}
        />
      )}

      {canPreviewSource && (
        <FunctionSourcePanel
          key={JSON.stringify([
            queryDetailScopeKey, currentRecord.headerRelease, currentRecord.data.revision,
            doc.domainId, doc.implementation.kind, doc.implementation.manifest, doc.implementation.entry,
            doc.implementation.package, doc.implementation.version,
          ])}
          stableId={doc.stableId}
          implementation={doc.implementation}
          change={detailChangeParam}
          release={detailReleaseParam}
          onReloadDetail={() => void detailQuery.refetch()}
        />
      )}

      <details className={styles.techDetails} data-testid="rule-tech-details">
        <summary className={styles.techSummary}>
          <span className={styles.techSummaryLeft}>
            <IconChevronRight size={14} className={styles.techChevron} />
            <span>实现详情与制品摘要</span>
          </span>
        </summary>
        <div className={styles.techBody}>
          <dl className={styles.kvList}>
            <dt>分组</dt>
            <dd>{domainName}</dd>
            <dt>API 名</dt>
            <dd className={styles.metaMono}>{doc.apiName || '—'}</dd>
            <dt>来源包</dt>
            <dd className={styles.metaMono}>{doc.implementation.package}</dd>
            <dt>包版本</dt>
            <dd className={styles.metaMono}>{doc.implementation.version}</dd>
            <dt>入口名</dt>
            <dd className={styles.metaMono}>{doc.implementation.entry}</dd>
            {doc.implementation.kind === 'python' && (
              <>
                <dt>Python 模块</dt>
                <dd className={styles.metaMono}>{doc.implementation.module || '—'}</dd>
                <dt>Python 函数</dt>
                <dd className={styles.metaMono}>{doc.implementation.function || '—'}</dd>
              </>
            )}
            <dt>清单摘要 (SHA-256)</dt>
            <dd>
              <DigestLine label="清单摘要" digest={doc.implementation.manifest} />
            </dd>
            {doc.implementation.artifact && (
              <>
                <dt>制品摘要 (SHA-256)</dt>
                <dd>
                  <DigestLine label="制品摘要" digest={doc.implementation.artifact} />
                </dd>
              </>
            )}
            <dt>依赖清单</dt>
            <dd>
              {dependencies.length === 0 ? (
                <span>无第三方依赖</span>
              ) : (
                <ul className={styles.chipList}>
                  {dependencies.map((dep) => (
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
                        <span>{input.label}</span>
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
                        <span>{output.label}</span>
                        <code>&nbsp;{key}</code>
                      </li>
                    ))}
                  </ul>
                </dd>
              </>
            )}
          </dl>

          {expressionOutputsWithCases.length > 0 && (
            <div className={styles.section}>
              <span className={styles.metaLabel}>表达式分支</span>
              <ul className={styles.exprList}>
                {expressionOutputsWithCases.map(([key, output]) => (
                  <li key={key} className={styles.exprItem}>
                    <span className={styles.exprLabel}>{output.label}：</span>
                    <span>{formatExpressionCasesSummary(output.cases, doc.inputs)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
