// 关联对象按需统计视图：默认不分组仅计数直接复用同清单列表计数与来源依据，按需分组或新增统计指标时调用 POST /api/v1/objects/aggregate。
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  aggregateObjects,
  type AggregateResult,
  type MetricResult,
  type ObjectAggregate,
  type ObjectResult,
} from '../../../shared/api/objects';
import { isAbortOrStaleError, type RequestClient } from '../../../shared/api/requests';
import {
  Button,
  cx,
  ErrorNotice,
  IconClose,
  IconPlus,
  Select,
  type SelectOption,
} from '../../../shared/ui';
import type { RelationDrawerFrame } from '../hooks/useDrawerNavigation';
import {
  buildWhereFilter,
  type ClassifiedReadError,
  classifyReadError,
  type ExploreFilterClause,
  formatFilterChipText,
  formatFreshnessSummary,
  formatRowScopeSummary,
  getWithheldPropertySet,
  NO_DATA_ACCESS_MESSAGE,
  type ResolvedPropertyMeta,
} from '../model/exploreQuery';
import {
  AGGREGATE_DEFAULT_PAGE_SIZE,
  AGGREGATE_OP_LABELS,
  type AggregateMetricDraft,
  type AggregateOp,
  createDefaultMetricDraft,
  ELAPSED_UNIT_LABELS,
  type ElapsedUnit,
  findUnlinkedForKey,
  formatAggregateGroupKeyValue,
  formatAggregateNullCount,
  formatAggregateScalarValue,
  formatAggregateUnit,
  getAggregatableProperties,
  getAvailableAggregateOps,
  getGroupableProperties,
  getMetricCandidateProperties,
  getNumericProperties,
  getTimestampProperties,
  hasCardinalityIssue,
  isDefaultSingleCountConfig,
  MAX_AGGREGATE_GROUP_BY,
  MAX_AGGREGATE_METRICS,
  prepareAggregateMetrics,
  type PreparedAggregateSpec,
} from '../model/exploreRelations';
import styles from '../ExplorePage.module.css';

export interface ActiveAggregateEvidence {
  readonly result: AggregateResult;
  readonly groupByLabels: readonly string[];
  readonly metricLabels: readonly string[];
  readonly page: number;
}

export interface LinkedAggregateViewProps {
  readonly frame: RelationDrawerFrame;
  readonly activeFilters: readonly ExploreFilterClause[];
  /** 与当前筛选、发布号及读取清单完全一致的明细列表结果；仅作默认计数与权威 withheld 来源。 */
  readonly sourceListResult: ObjectResult | null;
  readonly sourceListTotal: number | undefined;
  readonly knownTargetWithheld: ReadonlySet<string>;
  readonly authzReady: boolean;
  readonly ontology: string;
  readonly scopeKey: string;
  readonly requestClient: RequestClient;
  readonly onSaveConfig: (
    groupBy: readonly string[],
    metrics: readonly AggregateMetricDraft[],
  ) => void;
  readonly leadingControls: ReactElement;
  readonly onManifestRenewed: (release: number, dataSnapshot: string) => void;
  readonly onSourceListInvalidated: (reason: 'authz' | 'stale') => void;
  readonly onActiveEvidenceChange: (evidence: ActiveAggregateEvidence | null) => void;
}

interface AggregatePageCursorEntry {
  readonly baseRequest: ObjectAggregate;
  readonly cursor: string | undefined;
}

const ELAPSED_UNIT_OPTIONS: readonly SelectOption<ElapsedUnit>[] = [
  { value: 'second', label: ELAPSED_UNIT_LABELS.second },
  { value: 'minute', label: ELAPSED_UNIT_LABELS.minute },
  { value: 'hour', label: ELAPSED_UNIT_LABELS.hour },
  { value: 'day', label: ELAPSED_UNIT_LABELS.day },
];

const VALUE_MODE_OPTIONS: readonly SelectOption<'property' | 'elapsed'>[] = [
  { value: 'property', label: '按属性' },
  { value: 'elapsed', label: '按时长' },
];

/** 渲染单个 MetricResult 单元格：多单位分别列出不相加，显式标注缺单位、缺失与浮点近似。 */
function AggregateMetricCell({
  metric,
  spec,
}: {
  readonly metric: MetricResult;
  readonly spec: PreparedAggregateSpec | undefined;
}): ReactElement {
  const unitLabel = formatAggregateUnit(metric.unit);
  const hasByUnit = Array.isArray(metric.byUnit);
  const byUnitItems = metric.byUnit ?? [];
  const missingUnit = metric.missingUnit ?? 0;
  const nullCountText = formatAggregateNullCount(metric.nulls);

  return (
    <div className={styles.aggCell}>
      {hasByUnit ? (
        <div className={styles.aggUnitStack}>
          {byUnitItems.length > 0 ? (
            byUnitItems.map((entry, idx) => (
              <span key={`${entry.unit}-${idx}`} className={styles.aggUnitLine}>
                {formatAggregateScalarValue(entry.value, spec?.property)} {entry.unit}
              </span>
            ))
          ) : missingUnit === 0 ? (
            <span className={styles.tdMuted}>—</span>
          ) : null}
          {missingUnit > 0 && (
            <span className={styles.aggSubFact}>缺单位 {missingUnit} 条</span>
          )}
        </div>
      ) : (
        <span className={styles.aggPrimaryVal}>
          {formatAggregateScalarValue(metric.value, spec?.property)}
          {metric.value !== null && unitLabel ? ` ${unitLabel}` : ''}
        </span>
      )}

      {(nullCountText || metric.exact === false) && (
        <div className={styles.aggMetaRow}>
          {nullCountText && <span className={styles.aggSubFact}>{nullCountText}</span>}
          {metric.exact === false && (
            <span className={cx(styles.statusTag, styles.statusTagInfo)}>浮点近似</span>
          )}
        </div>
      )}
    </div>
  );
}

/** 在抽屉内针对当前关联对象集提供按需分组与聚合统计，返回明细时保持原筛选与翻页位置。 */
export function LinkedAggregateView({
  frame,
  activeFilters,
  sourceListResult,
  sourceListTotal,
  knownTargetWithheld,
  authzReady,
  ontology,
  scopeKey,
  requestClient,
  onSaveConfig,
  leadingControls,
  onManifestRenewed,
  onSourceListInvalidated,
  onActiveEvidenceChange,
}: LinkedAggregateViewProps): ReactElement {
  const { targetMeta } = frame;

  const [groupBy, setGroupBy] = useState<string[]>(() => [...frame.savedAggGroupBy]);
  const [metrics, setMetrics] = useState<AggregateMetricDraft[]>(() =>
    frame.savedAggMetrics.length > 0
      ? [...frame.savedAggMetrics]
      : [createDefaultMetricDraft('m-1')],
  );
  const [formError, setFormError] = useState<string | null>(null);

  const [aggResult, setAggResult] = useState<AggregateResult | null>(null);
  const [executedSpecs, setExecutedSpecs] = useState<PreparedAggregateSpec[]>([]);
  const [executedGroupProps, setExecutedGroupProps] = useState<
    Array<{ readonly apiName: string; readonly meta?: ResolvedPropertyMeta }>
  >([]);
  const [loading, setLoading] = useState(false);
  const [queryError, setQueryError] = useState<ClassifiedReadError | null>(null);
  const [pageStack, setPageStack] = useState<AggregatePageCursorEntry[]>([]);
  const [pageIndex, setPageIndex] = useState(0);

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const metricCounterRef = useRef(frame.savedAggMetrics.length + 1);

  const abortInFlight = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => abortInFlight, [abortInFlight]);

  const clearAggregateOutput = useCallback(() => {
    abortInFlight();
    seqRef.current += 1;
    setLoading(false);
    setAggResult(null);
    setExecutedSpecs([]);
    setExecutedGroupProps([]);
    setQueryError(null);
    setPageStack([]);
    setPageIndex(0);
    onActiveEvidenceChange(null);
  }, [abortInFlight, onActiveEvidenceChange]);

  // 筛选条件、清单或会话变化时立即清空旧统计输出，避免旧结果与新范围混显
  const filterSignature = useMemo(
    () =>
      activeFilters
        .map((clause) => `${clause.property}:${clause.op}:${String(clause.value ?? '')}`)
        .join('|'),
    [activeFilters],
  );
  const contextKey = `${scopeKey}|${frame.id}|${filterSignature}`;
  const prevContextKeyRef = useRef(contextKey);
  useEffect(() => {
    if (prevContextKeyRef.current !== contextKey) {
      prevContextKeyRef.current = contextKey;
      clearAggregateOutput();
    }
  }, [clearAggregateOutput, contextKey]);

  const effectiveWithheld = useMemo(() => {
    const merged = new Set<string>(knownTargetWithheld);
    for (const propApi of getWithheldPropertySet(aggResult?.withheld, targetMeta.apiName)) {
      merged.add(propApi);
    }
    return merged;
  }, [aggResult?.withheld, knownTargetWithheld, targetMeta.apiName]);

  // 授权清单就绪前不暴露任何候选属性或指标，且严格剔除已扣下或未开启统计的字段
  const groupableProps = useMemo(
    () => (authzReady ? getGroupableProperties(targetMeta, effectiveWithheld) : []),
    [authzReady, effectiveWithheld, targetMeta],
  );
  const timestampProps = useMemo(
    () => (authzReady ? getTimestampProperties(targetMeta, effectiveWithheld) : []),
    [authzReady, effectiveWithheld, targetMeta],
  );
  const availableOps = useMemo<AggregateOp[]>(
    () => (authzReady ? getAvailableAggregateOps(targetMeta, effectiveWithheld) : ['count']),
    [authzReady, effectiveWithheld, targetMeta],
  );
  const opOptions = useMemo<SelectOption<AggregateOp>[]>(
    () => availableOps.map((op) => ({ value: op, label: AGGREGATE_OP_LABELS[op] })),
    [availableOps],
  );
  const canUseElapsed = timestampProps.length >= 2;
  const hasNonCountMetrics = availableOps.length > 1;

  const availableGroupOptions = useMemo<SelectOption<string>[]>(
    () =>
      groupableProps
        .filter((prop) => !groupBy.includes(prop.apiName))
        .map((prop) => ({
          value: prop.apiName,
          label: prop.unitFixed ? `${prop.name}（${prop.unitFixed}）` : prop.name,
        })),
    [groupBy, groupableProps],
  );

  const timestampOptions = useMemo<SelectOption<string>[]>(
    () =>
      timestampProps.map((prop) => ({
        value: prop.apiName,
        label: prop.name,
      })),
    [timestampProps],
  );

  const isDefaultCount = isDefaultSingleCountConfig(groupBy, metrics);
  const sourceUnlinked = useMemo(
    () => findUnlinkedForKey(sourceListResult, frame.sourceKey),
    [frame.sourceKey, sourceListResult],
  );
  const isSourceUnresolvedEmpty =
    sourceUnlinked?.reason === 'unresolved' && (sourceListResult?.items.length ?? 0) === 0;
  // 仅当列表结果有效且返回了明确 total（绝不拿 items.length 或失败结果猜总数）时直接复用默认计数
  const canReuseListCount =
    isDefaultCount &&
    authzReady &&
    sourceListResult !== null &&
    typeof sourceListTotal === 'number' &&
    !isSourceUnresolvedEmpty;

  const executeAggregate = useCallback(
    async (
      nextGroupBy: readonly string[],
      nextDrafts: readonly AggregateMetricDraft[],
      options?: { readonly useLatestManifest?: boolean },
    ) => {
      if (!ontology || !authzReady) {
        return;
      }

      const cleanGroupBy = nextGroupBy.filter((propApi) => !effectiveWithheld.has(propApi));
      const normalizedDrafts = nextDrafts.map((item) => {
        if (item.op === 'count') {
          return item;
        }
        const candidates = getMetricCandidateProperties(targetMeta, effectiveWithheld, item.op);
        if (!canUseElapsed) {
          return item.valueMode === 'elapsed'
            ? { ...item, valueMode: 'property' as const }
            : item;
        }
        if (candidates.length === 0) {
          return item.valueMode === 'property'
            ? { ...item, valueMode: 'elapsed' as const }
            : item;
        }
        return item;
      });

      const prepared = prepareAggregateMetrics(normalizedDrafts, targetMeta, effectiveWithheld);
      if (!prepared.ok) {
        setFormError(prepared.error);
        return;
      }

      setFormError(null);
      abortInFlight();
      const controller = new AbortController();
      abortRef.current = controller;
      const mySeq = ++seqRef.current;

      const where = buildWhereFilter(activeFilters, effectiveWithheld);
      const useLatest = Boolean(options?.useLatestManifest);

      const baseRequest: ObjectAggregate = {
        ontology,
        ...(!useLatest ? { release: frame.release, dataSnapshot: frame.dataSnapshot } : {}),
        objectSet: {
          objectType: frame.sourceMeta.apiName,
          keys: [frame.sourceKey],
          searchAround: {
            link: frame.direction.endApiName,
            ...(where ? { where } : {}),
          },
        },
        ...(cleanGroupBy.length > 0 ? { groupBy: cleanGroupBy } : {}),
        metrics: prepared.specs.map((item) => item.metric),
        pageSize: AGGREGATE_DEFAULT_PAGE_SIZE,
      };

      const nextGroupCols = cleanGroupBy.map((apiName) => ({
        apiName,
        meta: targetMeta.propertyByApiName.get(apiName),
      }));

      setLoading(true);
      setQueryError(null);

      try {
        const res = await aggregateObjects(requestClient, baseRequest, controller.signal);
        if (controller.signal.aborted || mySeq !== seqRef.current) {
          return;
        }
        setAggResult(res);
        setExecutedSpecs(prepared.specs);
        setExecutedGroupProps(nextGroupCols);
        setPageIndex(0);
        setPageStack([
          {
            baseRequest: {
              ...baseRequest,
              release: res.release,
              dataSnapshot: res.dataSnapshot,
            },
            cursor: undefined,
          },
        ]);
        setQueryError(null);

        if (useLatest && (res.release !== frame.release || res.dataSnapshot !== frame.dataSnapshot)) {
          onManifestRenewed(res.release, res.dataSnapshot);
        }

        const returnedWithheld = getWithheldPropertySet(res.withheld, targetMeta.apiName);
        if (returnedWithheld.size > 0) {
          setGroupBy((prev) => prev.filter((propApi) => !returnedWithheld.has(propApi)));
          for (const propApi of returnedWithheld) {
            if (!knownTargetWithheld.has(propApi)) {
              onSourceListInvalidated('stale');
              break;
            }
          }
        }

        onActiveEvidenceChange({
          result: res,
          groupByLabels: nextGroupCols.map((col) => col.meta?.name ?? col.apiName),
          metricLabels: prepared.specs.map((spec) => spec.label),
          page: res.page || 1,
        });
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          mySeq !== seqRef.current ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        const classified = classifyReadError(err);
        setAggResult(null);
        setQueryError(classified);
        onActiveEvidenceChange(null);
        if (classified.kind === 'forbidden' || classified.kind === 'not_found') {
          onSourceListInvalidated('authz');
        } else if (
          classified.kind === 'snapshot_expired' ||
          classified.kind === 'data_unavailable'
        ) {
          onSourceListInvalidated('stale');
        }
      } finally {
        if (mySeq === seqRef.current) {
          setLoading(false);
        }
      }
    },
    [
      abortInFlight,
      activeFilters,
      authzReady,
      canUseElapsed,
      effectiveWithheld,
      frame.dataSnapshot,
      frame.direction.endApiName,
      frame.release,
      frame.sourceKey,
      frame.sourceMeta.apiName,
      knownTargetWithheld,
      onActiveEvidenceChange,
      onManifestRenewed,
      onSourceListInvalidated,
      ontology,
      requestClient,
      targetMeta,
    ],
  );

  const handleNextPage = useCallback(async () => {
    if (!aggResult?.next) {
      return;
    }
    const currentEntry = pageStack[pageIndex];
    if (!currentEntry) {
      return;
    }
    const nextCursor = aggResult.next;

    abortInFlight();
    const controller = new AbortController();
    abortRef.current = controller;
    const mySeq = ++seqRef.current;

    setLoading(true);
    setQueryError(null);

    try {
      const res = await aggregateObjects(
        requestClient,
        {
          ...currentEntry.baseRequest,
          cursor: nextCursor,
        },
        controller.signal,
      );
      if (controller.signal.aborted || mySeq !== seqRef.current) {
        return;
      }
      const nextIdx = pageIndex + 1;
      setPageStack((prev) => [
        ...prev.slice(0, nextIdx),
        { baseRequest: currentEntry.baseRequest, cursor: nextCursor },
      ]);
      setPageIndex(nextIdx);
      setAggResult(res);
      setQueryError(null);
      onActiveEvidenceChange({
        result: res,
        groupByLabels: executedGroupProps.map((col) => col.meta?.name ?? col.apiName),
        metricLabels: executedSpecs.map((spec) => spec.label),
        page: res.page || nextIdx + 1,
      });
    } catch (err: unknown) {
      if (
        controller.signal.aborted ||
        mySeq !== seqRef.current ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      const classified = classifyReadError(err);
      setAggResult(null);
      setQueryError(classified);
      onActiveEvidenceChange(null);
      if (classified.kind === 'forbidden' || classified.kind === 'not_found') {
        onSourceListInvalidated('authz');
      } else if (
        classified.kind === 'snapshot_expired' ||
        classified.kind === 'data_unavailable'
      ) {
        onSourceListInvalidated('stale');
      }
    } finally {
      if (mySeq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [
    abortInFlight,
    aggResult?.next,
    executedGroupProps,
    executedSpecs,
    onActiveEvidenceChange,
    onSourceListInvalidated,
    pageIndex,
    pageStack,
    requestClient,
  ]);

  const handlePrevPage = useCallback(async () => {
    if (pageIndex <= 0) {
      return;
    }
    const targetIdx = pageIndex - 1;
    const targetEntry = pageStack[targetIdx];
    if (!targetEntry) {
      return;
    }

    abortInFlight();
    const controller = new AbortController();
    abortRef.current = controller;
    const mySeq = ++seqRef.current;

    setLoading(true);
    setQueryError(null);

    try {
      const res = await aggregateObjects(
        requestClient,
        targetEntry.cursor
          ? { ...targetEntry.baseRequest, cursor: targetEntry.cursor }
          : targetEntry.baseRequest,
        controller.signal,
      );
      if (controller.signal.aborted || mySeq !== seqRef.current) {
        return;
      }
      setPageIndex(targetIdx);
      setAggResult(res);
      setQueryError(null);
      onActiveEvidenceChange({
        result: res,
        groupByLabels: executedGroupProps.map((col) => col.meta?.name ?? col.apiName),
        metricLabels: executedSpecs.map((spec) => spec.label),
        page: res.page || targetIdx + 1,
      });
    } catch (err: unknown) {
      if (
        controller.signal.aborted ||
        mySeq !== seqRef.current ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      const classified = classifyReadError(err);
      setAggResult(null);
      setQueryError(classified);
      onActiveEvidenceChange(null);
      if (classified.kind === 'forbidden' || classified.kind === 'not_found') {
        onSourceListInvalidated('authz');
      } else if (
        classified.kind === 'snapshot_expired' ||
        classified.kind === 'data_unavailable'
      ) {
        onSourceListInvalidated('stale');
      }
    } finally {
      if (mySeq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [
    abortInFlight,
    executedGroupProps,
    executedSpecs,
    onActiveEvidenceChange,
    onSourceListInvalidated,
    pageIndex,
    pageStack,
    requestClient,
  ]);

  // 修改分组或指标配置时立即清空旧统计输出，避免旧结果与新口径同时出现
  function updateConfig(
    nextGroupBy: string[],
    nextMetrics: AggregateMetricDraft[],
  ): void {
    clearAggregateOutput();
    setGroupBy(nextGroupBy);
    setMetrics(nextMetrics);
    setFormError(null);
    onSaveConfig(nextGroupBy, nextMetrics);
  }

  function handleAddGroupBy(propApi: string | null): void {
    if (!propApi || groupBy.length >= MAX_AGGREGATE_GROUP_BY || groupBy.includes(propApi)) {
      return;
    }
    updateConfig([...groupBy, propApi], metrics);
  }

  function handleRemoveGroupBy(propApi: string): void {
    updateConfig(
      groupBy.filter((item) => item !== propApi),
      metrics,
    );
  }

  function handleAddMetric(): void {
    if (!authzReady || !hasNonCountMetrics || metrics.length >= MAX_AGGREGATE_METRICS) {
      return;
    }
    metricCounterRef.current += 1;
    const nextId = `m-${metricCounterRef.current}`;
    const numericAgg = getNumericProperties(targetMeta, effectiveWithheld);
    const allAgg = getAggregatableProperties(targetMeta, effectiveWithheld);

    let draft: AggregateMetricDraft | null = null;
    if (numericAgg.length > 0) {
      draft = {
        id: nextId,
        op: 'sum',
        valueMode: 'property',
        propertyApiName: numericAgg[0].apiName,
        elapsedStartApiName: timestampProps[0]?.apiName ?? '',
        elapsedEndApiName: timestampProps[1]?.apiName ?? '',
        elapsedUnit: 'hour',
      };
    } else if (allAgg.length > 0) {
      draft = {
        id: nextId,
        op: 'countDistinct',
        valueMode: 'property',
        propertyApiName: allAgg[0].apiName,
        elapsedStartApiName: timestampProps[0]?.apiName ?? '',
        elapsedEndApiName: timestampProps[1]?.apiName ?? '',
        elapsedUnit: 'hour',
      };
    } else if (canUseElapsed) {
      draft = {
        id: nextId,
        op: 'avg',
        valueMode: 'elapsed',
        propertyApiName: '',
        elapsedStartApiName: timestampProps[0]?.apiName ?? '',
        elapsedEndApiName: timestampProps[1]?.apiName ?? '',
        elapsedUnit: 'hour',
      };
    }

    if (draft) {
      updateConfig(groupBy, [...metrics, draft]);
    }
  }

  function handleRemoveMetric(id: string): void {
    if (metrics.length <= 1) {
      return;
    }
    updateConfig(
      groupBy,
      metrics.filter((item) => item.id !== id),
    );
  }

  function handlePatchMetric(
    id: string,
    patch: Partial<AggregateMetricDraft>,
  ): void {
    const next: AggregateMetricDraft[] = metrics.map((item): AggregateMetricDraft => {
      if (item.id !== id) {
        return item;
      }
      const updated: AggregateMetricDraft = { ...item, ...patch };
      if (patch.op && patch.op !== 'count') {
        const candidates = getMetricCandidateProperties(
          targetMeta,
          effectiveWithheld,
          patch.op,
        );
        if (candidates.length === 0 && canUseElapsed) {
          return {
            ...updated,
            valueMode: 'elapsed',
            propertyApiName: '',
            elapsedStartApiName: updated.elapsedStartApiName || timestampProps[0]?.apiName || '',
            elapsedEndApiName: updated.elapsedEndApiName || timestampProps[1]?.apiName || '',
          };
        }
        const propStillValid = candidates.some((prop) => prop.apiName === updated.propertyApiName);
        return {
          ...updated,
          valueMode: canUseElapsed ? updated.valueMode : 'property',
          propertyApiName: propStillValid ? updated.propertyApiName : (candidates[0]?.apiName ?? ''),
        };
      }
      if (patch.valueMode === 'elapsed' && canUseElapsed) {
        return {
          ...updated,
          elapsedStartApiName: updated.elapsedStartApiName || timestampProps[0]?.apiName || '',
          elapsedEndApiName: updated.elapsedEndApiName || timestampProps[1]?.apiName || '',
        };
      }
      return updated;
    });
    updateConfig(groupBy, next);
  }

  const activeStatusSource = aggResult ?? (canReuseListCount || isSourceUnresolvedEmpty ? sourceListResult : null);

  const rowScopeInfo = useMemo(
    () => formatRowScopeSummary(activeStatusSource?.rowScope, targetMeta.apiName),
    [activeStatusSource?.rowScope, targetMeta.apiName],
  );
  const freshnessInfo = useMemo(
    () => formatFreshnessSummary(activeStatusSource?.freshness, targetMeta.apiName),
    [activeStatusSource?.freshness, targetMeta.apiName],
  );
  const withheldNames = useMemo(
    () =>
      Array.from(
        getWithheldPropertySet(activeStatusSource?.withheld, targetMeta.apiName),
      ).map((propApi) => targetMeta.propertyByApiName.get(propApi)?.name ?? propApi),
    [activeStatusSource?.withheld, targetMeta.apiName, targetMeta.propertyByApiName],
  );

  const filterSummaryTexts = useMemo(
    () =>
      activeFilters.map((clause) => ({
        id: clause.id,
        text: formatFilterChipText(clause, targetMeta.propertyByApiName.get(clause.property)),
      })),
    [activeFilters, targetMeta.propertyByApiName],
  );

  const hasCountMetric = executedSpecs.some((spec) => spec.metric.op === 'count');
  const cardinalityWarn = hasCardinalityIssue(
    activeStatusSource?.issues,
    frame.direction.endApiName,
  );
  const needsLatestRequery =
    queryError?.kind === 'snapshot_expired' || queryError?.kind === 'data_unavailable';
  const showStatusRow = Boolean(
    activeStatusSource &&
      ((!rowScopeInfo.isAll && Boolean(rowScopeInfo.summary)) ||
        freshnessInfo.isStale ||
        freshnessInfo.isBehind ||
        cardinalityWarn ||
        withheldNames.length > 0),
  );

  return (
    <div className={styles.drawerContent}>
      <div className={styles.relToolbar}>
        <div className={styles.relToolbarMeta}>{leadingControls}</div>
        {filterSummaryTexts.length > 0 && (
          <div className={styles.aggFilterSummary} aria-label="生效筛选范围">
            {filterSummaryTexts.map((item) => (
              <span key={item.id} className={styles.aggFilterChip}>
                {item.text}
              </span>
            ))}
          </div>
        )}
      </div>

      <section className={styles.aggConfigBox} aria-label="统计配置">
        <div className={styles.aggConfigRow}>
          <span className={styles.aggConfigLabel}>分组属性</span>
          <div className={styles.aggGroupControl}>
            {groupBy.map((propApi) => {
              const prop = targetMeta.propertyByApiName.get(propApi);
              const label = prop?.name ?? propApi;
              return (
                <span key={propApi} className={styles.chip}>
                  <span>{label}</span>
                  <button
                    type="button"
                    className={styles.chipRemoveBtn}
                    aria-label={`移除分组 ${label}`}
                    onClick={() => handleRemoveGroupBy(propApi)}
                  >
                    <IconClose size={12} />
                  </button>
                </span>
              );
            })}
            {authzReady &&
              groupBy.length < MAX_AGGREGATE_GROUP_BY &&
              availableGroupOptions.length > 0 && (
                <div className={styles.aggGroupSelectWrap}>
                  <Select
                    size="sm"
                    aria-label="添加分组属性"
                    placeholder={groupBy.length === 0 ? '不分组（全部汇总）' : '添加分组属性'}
                    options={availableGroupOptions}
                    value={null}
                    onValueChange={handleAddGroupBy}
                  />
                </div>
              )}
          </div>
        </div>

        <div className={styles.aggConfigRow}>
          <span className={styles.aggConfigLabel}>统计指标</span>
          <div className={styles.aggMetricList}>
            {metrics.map((draft, idx) => {
              const propCandidates = authzReady
                ? getMetricCandidateProperties(targetMeta, effectiveWithheld, draft.op)
                : [];
              const propOptions: SelectOption<string>[] = propCandidates.map((prop) => ({
                value: prop.apiName,
                label: prop.unitFixed ? `${prop.name}（${prop.unitFixed}）` : prop.name,
              }));
              const canElapsedForOp = authzReady && canUseElapsed && draft.op !== 'count';
              const showModeSwitch = canElapsedForOp && propCandidates.length > 0;
              const effectiveMode = !canElapsedForOp
                ? 'property'
                : propCandidates.length === 0
                  ? 'elapsed'
                  : draft.valueMode;

              return (
                <div key={draft.id} className={styles.aggMetricCard}>
                  <div className={styles.aggMetricTopRow}>
                    <div className={styles.aggOpSelect}>
                      <Select
                        size="sm"
                        aria-label={`第 ${idx + 1} 项运算`}
                        disabled={!authzReady || opOptions.length <= 1}
                        options={opOptions}
                        value={availableOps.includes(draft.op) ? draft.op : 'count'}
                        onValueChange={(val) => {
                          if (val) {
                            handlePatchMetric(draft.id, { op: val });
                          }
                        }}
                      />
                    </div>

                    {showModeSwitch && (
                      <div className={styles.aggModeSelect}>
                        <Select
                          size="sm"
                          aria-label={`第 ${idx + 1} 项取值方式`}
                          options={VALUE_MODE_OPTIONS}
                          value={effectiveMode}
                          onValueChange={(val) => {
                            if (val) {
                              handlePatchMetric(draft.id, { valueMode: val });
                            }
                          }}
                        />
                      </div>
                    )}

                    {draft.op !== 'count' && effectiveMode === 'property' && propOptions.length > 0 && (
                      <div className={styles.aggPropSelect}>
                        <Select
                          size="sm"
                          aria-label={`第 ${idx + 1} 项属性`}
                          placeholder="选择属性"
                          options={propOptions}
                          value={
                            propCandidates.some((p) => p.apiName === draft.propertyApiName)
                              ? draft.propertyApiName
                              : null
                          }
                          onValueChange={(val) => {
                            if (val) {
                              handlePatchMetric(draft.id, { propertyApiName: val });
                            }
                          }}
                        />
                      </div>
                    )}

                    {metrics.length > 1 && (
                      <Button
                        kind="ghost"
                        size="sm"
                        icon={IconClose}
                        aria-label={`移除第 ${idx + 1} 项指标`}
                        onClick={() => handleRemoveMetric(draft.id)}
                      />
                    )}
                  </div>

                  {draft.op !== 'count' && effectiveMode === 'elapsed' && canElapsedForOp && (
                    <div className={styles.aggElapsedRow}>
                      <Select
                        size="sm"
                        aria-label={`第 ${idx + 1} 项开始时间`}
                        placeholder="开始时间"
                        options={timestampOptions}
                        value={
                          timestampProps.some((p) => p.apiName === draft.elapsedStartApiName)
                            ? draft.elapsedStartApiName
                            : null
                        }
                        onValueChange={(val) => {
                          if (val) {
                            handlePatchMetric(draft.id, { elapsedStartApiName: val });
                          }
                        }}
                      />
                      <Select
                        size="sm"
                        aria-label={`第 ${idx + 1} 项结束时间`}
                        placeholder="结束时间"
                        options={timestampOptions}
                        value={
                          timestampProps.some((p) => p.apiName === draft.elapsedEndApiName)
                            ? draft.elapsedEndApiName
                            : null
                        }
                        onValueChange={(val) => {
                          if (val) {
                            handlePatchMetric(draft.id, { elapsedEndApiName: val });
                          }
                        }}
                      />
                      <Select
                        size="sm"
                        aria-label={`第 ${idx + 1} 项时长单位`}
                        options={ELAPSED_UNIT_OPTIONS}
                        value={draft.elapsedUnit}
                        onValueChange={(val) => {
                          if (val) {
                            handlePatchMetric(draft.id, { elapsedUnit: val });
                          }
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {formError && (
          <div role="alert" className={styles.inlineError}>
            {formError}
          </div>
        )}

        <div className={styles.aggActionRow}>
          {authzReady && hasNonCountMetrics && metrics.length < MAX_AGGREGATE_METRICS ? (
            <Button kind="ghost" size="sm" icon={IconPlus} onClick={handleAddMetric}>
              添加指标
            </Button>
          ) : (
            <span />
          )}
          <Button
            kind="primary"
            size="sm"
            disabled={!authzReady || (canReuseListCount && !aggResult)}
            loading={loading}
            onClick={() => void executeAggregate(groupBy, metrics)}
          >
            执行统计
          </Button>
        </div>
      </section>

      {queryError ? (
        <ErrorNotice
          message={queryError.message}
          requestId={queryError.requestId}
          action={
            needsLatestRequery ? (
              <Button
                kind="primary"
                size="sm"
                onClick={() => void executeAggregate(groupBy, metrics, { useLatestManifest: true })}
              >
                按最新清单重查
              </Button>
            ) : queryError.retryable ? (
              <Button
                kind="secondary"
                size="sm"
                onClick={() => void executeAggregate(groupBy, metrics)}
              >
                重试
              </Button>
            ) : undefined
          }
        />
      ) : loading && !aggResult ? (
        <div role="status" className={styles.stateMeta}>
          正在计算统计结果…
        </div>
      ) : aggResult ? (
        <>
          {showStatusRow && (
            <div className={styles.drawerCompactStatusRow}>
              {!rowScopeInfo.isAll && rowScopeInfo.summary && (
                <span className={styles.provenanceItem}>{rowScopeInfo.summary}</span>
              )}
              {cardinalityWarn && (
                <span className={cx(styles.statusTag, styles.statusTagWarn)}>超出基数约定</span>
              )}
              {freshnessInfo.isStale && (
                <span className={cx(styles.statusTag, styles.statusTagWarn)}>已陈旧</span>
              )}
              {freshnessInfo.isBehind && (
                <span className={cx(styles.statusTag, styles.statusTagInfo)}>待核验新快照</span>
              )}
              {withheldNames.length > 0 && (
                <details className={styles.inlineCompactDetails}>
                  <summary>已隐藏 {withheldNames.length} 项</summary>
                  <span>{withheldNames.join('、')}</span>
                </details>
              )}
            </div>
          )}

          {aggResult.groups.length === 0 ? (
            <div className={styles.relEmptyMeta}>
              {rowScopeInfo.isNone ? NO_DATA_ACCESS_MESSAGE : '当前范围内无可分组记录。'}
            </div>
          ) : (
            <div className={styles.aggTableWrap}>
              <table className={styles.aggTable} aria-label="关联统计结果">
                <thead>
                  <tr>
                    {executedGroupProps.map((col) => (
                      <th key={col.apiName} scope="col">
                        {col.meta?.name ?? col.apiName}
                      </th>
                    ))}
                    {executedSpecs.map((spec) => (
                      <th key={spec.draftId} scope="col">
                        {spec.label}
                      </th>
                    ))}
                    {!hasCountMetric && <th scope="col">行数</th>}
                  </tr>
                </thead>
                <tbody>
                  {aggResult.groups.map((group, rowIdx) => {
                    const rowCount = group.metrics[0]?.rows ?? 0;
                    return (
                      <tr key={rowIdx}>
                        {executedGroupProps.map((col, keyIdx) => (
                          <td key={col.apiName}>
                            {formatAggregateGroupKeyValue(group.key[keyIdx], col.meta)}
                          </td>
                        ))}
                        {group.metrics.map((metric, mIdx) => (
                          <td key={executedSpecs[mIdx]?.draftId ?? mIdx}>
                            <AggregateMetricCell metric={metric} spec={executedSpecs[mIdx]} />
                          </td>
                        ))}
                        {!hasCountMetric && <td>{rowCount}</td>}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {(pageIndex > 0 || Boolean(aggResult.next)) && (
            <div className={styles.paginationFooter}>
              <span>第 {aggResult.page || pageIndex + 1} 页</span>
              <div className={styles.paginationButtons}>
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={loading || pageIndex <= 0}
                  onClick={() => void handlePrevPage()}
                >
                  上一页
                </Button>
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={loading || !aggResult.next}
                  onClick={() => void handleNextPage()}
                >
                  下一页
                </Button>
              </div>
            </div>
          )}
        </>
      ) : canReuseListCount ? (
        <>
          {showStatusRow && (
            <div className={styles.drawerCompactStatusRow}>
              {!rowScopeInfo.isAll && rowScopeInfo.summary && (
                <span className={styles.provenanceItem}>{rowScopeInfo.summary}</span>
              )}
              {cardinalityWarn && (
                <span className={cx(styles.statusTag, styles.statusTagWarn)}>超出基数约定</span>
              )}
              {freshnessInfo.isStale && (
                <span className={cx(styles.statusTag, styles.statusTagWarn)}>已陈旧</span>
              )}
              {freshnessInfo.isBehind && (
                <span className={cx(styles.statusTag, styles.statusTagInfo)}>待核验新快照</span>
              )}
              {withheldNames.length > 0 && (
                <details className={styles.inlineCompactDetails}>
                  <summary>已隐藏 {withheldNames.length} 项</summary>
                  <span>{withheldNames.join('、')}</span>
                </details>
              )}
            </div>
          )}
          <div className={styles.aggTableWrap}>
            <table className={styles.aggTable} aria-label="关联统计结果">
              <thead>
                <tr>
                  <th scope="col">计数</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>
                    <span className={styles.aggPrimaryVal}>{sourceListTotal}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </>
      ) : isDefaultCount && isSourceUnresolvedEmpty ? (
        <div className={styles.drawerCompactStatusRow}>
          <span className={cx(styles.statusTag, styles.statusTagWarn)}>无法确认</span>
          {!rowScopeInfo.isAll && rowScopeInfo.summary && (
            <span className={styles.provenanceItem}>{rowScopeInfo.summary}</span>
          )}
          {freshnessInfo.isStale && (
            <span className={cx(styles.statusTag, styles.statusTagWarn)}>已陈旧</span>
          )}
        </div>
      ) : null}
    </div>
  );
}
