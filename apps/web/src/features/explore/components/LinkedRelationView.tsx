// 关联对象明细与统计切换容器：在抽屉内原地展示关联对象的筛选、排序、键集翻页与点击钻取，保留返回时的原页、滚动、焦点与回执。
import {
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type ObjectItem,
  type ObjectOrder,
  type ObjectQuery,
  type ObjectResult,
  queryObjects,
} from '../../../shared/api/objects';
import { isAbortOrStaleError, type RequestClient } from '../../../shared/api/requests';
import { Button, cx, ErrorNotice } from '../../../shared/ui';
import type {
  RelationDrawerFrame,
  RelationFramePatch,
  RelationPageEntry,
  SavedRelationListSnapshot,
} from '../hooks/useDrawerNavigation';
import {
  buildFilterableProperties,
  buildSortableProperties,
  buildVisibleTableColumns,
  buildWhereFilter,
  type ClassifiedReadError,
  classifyReadError,
  type ExploreFilterClause,
  formatFreshnessSummary,
  formatPropertyValue,
  formatRowScopeSummary,
  getWithheldPropertySet,
  indexValueIssues,
  NO_DATA_ACCESS_MESSAGE,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
} from '../model/exploreQuery';
import {
  type AggregateMetricDraft,
  findUnlinkedForKey,
  hasCardinalityIssue,
  isDefaultSingleCountConfig,
  LINKED_LIST_PAGE_SIZE,
  UNLINKED_REASON_LABELS,
} from '../model/exploreRelations';
import { DrawerFilterControls } from './DrawerFilterControls';
import {
  type ActiveAggregateEvidence,
  LinkedAggregateView,
} from './LinkedAggregateView';
import { ObjectFilterChips } from './ObjectFilterBar';
import styles from '../ExplorePage.module.css';

export type ActiveRelationDrawerReceipt =
  | {
      readonly kind: 'list';
      readonly result: ObjectResult;
      readonly page: number;
    }
  | {
      readonly kind: 'aggregate';
      readonly evidence: ActiveAggregateEvidence;
    };

export interface LinkedRelationViewProps {
  readonly frame: RelationDrawerFrame;
  readonly ontology: string;
  readonly businessTimezone: string | null;
  readonly scopeKey: string;
  readonly requestClient: RequestClient;
  readonly onBack: () => void;
  readonly onUpdateFrame: (frameId: string, patch: RelationFramePatch) => void;
  readonly onSelectTargetObject: (
    item: ObjectItem,
    targetMeta: ResolvedObjectTypeMeta,
    listResult: ObjectResult,
  ) => void;
  readonly onActiveReceiptChange: (
    frameId: string,
    receipt: ActiveRelationDrawerReceipt | null,
  ) => void;
}

/** 渲染抽屉内关联对象明细列表与按需统计视图，返回原页或切换统计后均保留同一清单、页码、滚动与焦点。 */
export function LinkedRelationView({
  frame,
  ontology,
  businessTimezone,
  scopeKey,
  requestClient,
  onBack,
  onUpdateFrame,
  onSelectTargetObject,
  onActiveReceiptChange,
}: LinkedRelationViewProps): ReactElement {
  const { targetMeta, direction, sourceMeta, sourceKey, viewMode } = frame;
  const initKey = `${scopeKey}|${frame.id}`;

  const [filters, setFilters] = useState<ExploreFilterClause[]>(() => [...frame.savedFilters]);
  const [orderBy, setOrderBy] = useState<ObjectOrder[]>(() => [...frame.savedOrderBy]);
  const [listResult, setListResult] = useState<ObjectResult | null>(
    () => frame.savedListSnapshot?.listResult ?? null,
  );
  const [displayTotal, setDisplayTotal] = useState<number | undefined>(
    () => frame.savedListSnapshot?.displayTotal,
  );
  const [loading, setLoading] = useState(false);
  const [queryError, setQueryError] = useState<ClassifiedReadError | null>(null);
  const [pageStack, setPageStack] = useState<RelationPageEntry[]>(() =>
    frame.savedListSnapshot ? [...frame.savedListSnapshot.pageStack] : [],
  );
  const [pageIndex, setPageIndex] = useState(() => frame.savedListSnapshot?.pageIndex ?? 0);
  const [aggEvidence, setAggEvidence] = useState<ActiveAggregateEvidence | null>(null);
  const [sourceListStale, setSourceListStale] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const initialLoadedKeyRef = useRef<string>(frame.savedListSnapshot ? initKey : '');
  const restoredPositionRef = useRef(false);
  const restoreFocusKeyRef = useRef<string | null>(
    frame.savedListSnapshot?.lastClickedKey ?? null,
  );
  const listNeedsRefreshOnReturnRef = useRef(false);

  const abortInFlight = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => abortInFlight, [abortInFlight]);

  // 进组立即可用预览 withheld，明细返回后切换为真实明细 withheld；失败时不回退旧授权
  const authzReady = !queryError && listResult !== null;
  const withheldSet = useMemo(() => {
    if (queryError) {
      return new Set<string>();
    }
    if (listResult) {
      return getWithheldPropertySet(listResult.withheld, targetMeta.apiName);
    }
    return getWithheldPropertySet(frame.initialWithheld, targetMeta.apiName);
  }, [frame.initialWithheld, listResult, queryError, targetMeta.apiName]);

  const visibleColumns = useMemo(
    () => buildVisibleTableColumns(targetMeta, withheldSet, listResult?.items ?? []).slice(0, 4),
    [listResult?.items, targetMeta, withheldSet],
  );

  const filterableProperties = useMemo(
    () => (authzReady ? buildFilterableProperties(targetMeta, withheldSet) : []),
    [authzReady, targetMeta, withheldSet],
  );

  const sortableProperties = useMemo(
    () => (authzReady ? buildSortableProperties(targetMeta, withheldSet) : []),
    [authzReady, targetMeta, withheldSet],
  );

  const unlinked = useMemo(
    () => findUnlinkedForKey(listResult, sourceKey),
    [listResult, sourceKey],
  );
  const isUnresolvedEmpty =
    unlinked?.reason === 'unresolved' && (listResult?.items.length ?? 0) === 0;

  // 卸载时按帧清理活跃回执，避免返回刷新前短暂闪现旧帧回执
  useEffect(
    () => () => {
      onActiveReceiptChange(frame.id, null);
    },
    [frame.id, onActiveReceiptChange],
  );

  // 向父级汇报当前活跃视图对应的独立回执：默认计数复用列表原回执，真实统计使用统计回执
  useEffect(() => {
    if (viewMode === 'aggregate') {
      if (aggEvidence) {
        onActiveReceiptChange(frame.id, { kind: 'aggregate', evidence: aggEvidence });
        return;
      }
      const isDefaultCount = isDefaultSingleCountConfig(
        frame.savedAggGroupBy,
        frame.savedAggMetrics,
      );
      if (
        isDefaultCount &&
        !sourceListStale &&
        listResult &&
        !queryError &&
        typeof displayTotal === 'number' &&
        !isUnresolvedEmpty
      ) {
        onActiveReceiptChange(frame.id, {
          kind: 'list',
          result: listResult,
          page: listResult.page || pageIndex + 1,
        });
        return;
      }
      onActiveReceiptChange(frame.id, null);
      return;
    }
    onActiveReceiptChange(
      frame.id,
      listResult && !queryError
        ? { kind: 'list', result: listResult, page: listResult.page || pageIndex + 1 }
        : null,
    );
  }, [
    aggEvidence,
    displayTotal,
    frame.id,
    frame.savedAggGroupBy,
    frame.savedAggMetrics,
    isUnresolvedEmpty,
    listResult,
    onActiveReceiptChange,
    pageIndex,
    queryError,
    sourceListStale,
    viewMode,
  ]);

  const executeListQuery = useCallback(
    async (
      nextFilters: readonly ExploreFilterClause[],
      nextOrderBy: readonly ObjectOrder[],
      knownWithheld: ReadonlySet<string>,
      options?: { readonly useLatestManifest?: boolean },
    ) => {
      if (!ontology) {
        return;
      }
      abortInFlight();
      const controller = new AbortController();
      abortRef.current = controller;
      const mySeq = ++seqRef.current;

      const where = buildWhereFilter(nextFilters, knownWithheld);
      const validOrderBy = nextOrderBy.filter((rule) => !knownWithheld.has(rule.property));
      const useLatest = Boolean(options?.useLatestManifest);

      const baseRequest: ObjectQuery = {
        ontology,
        ...(!useLatest ? { release: frame.release, dataSnapshot: frame.dataSnapshot } : {}),
        objectSet: {
          objectType: sourceMeta.apiName,
          keys: [sourceKey],
          searchAround: {
            link: direction.endApiName,
            ...(where ? { where } : {}),
          },
        },
        count: true,
        ...(validOrderBy.length > 0 ? { orderBy: validOrderBy } : {}),
        pageSize: LINKED_LIST_PAGE_SIZE,
      };

      setLoading(true);
      setQueryError(null);

      try {
        const res = await queryObjects(requestClient, baseRequest, controller.signal);
        if (controller.signal.aborted || mySeq !== seqRef.current) {
          return;
        }
        const nextPageStack: RelationPageEntry[] = [
          {
            baseRequest: {
              ...baseRequest,
              release: res.release,
              dataSnapshot: res.dataSnapshot,
            },
            cursor: undefined,
          },
        ];
        const snapshot: SavedRelationListSnapshot = {
          listResult: res,
          displayTotal: res.total,
          pageStack: nextPageStack,
          pageIndex: 0,
          lastClickedKey: null,
        };
        setListResult(res);
        setDisplayTotal(res.total);
        setSourceListStale(false);
        setQueryError(null);
        setPageIndex(0);
        setPageStack(nextPageStack);

        const returnedWithheld = getWithheldPropertySet(res.withheld, targetMeta.apiName);
        const prunedFilters =
          returnedWithheld.size > 0
            ? nextFilters.filter((clause) => !returnedWithheld.has(clause.property))
            : nextFilters;
        const prunedOrder =
          returnedWithheld.size > 0
            ? nextOrderBy.filter((rule) => !returnedWithheld.has(rule.property))
            : nextOrderBy;

        if (returnedWithheld.size > 0) {
          setFilters([...prunedFilters]);
          setOrderBy([...prunedOrder]);
        }

        onUpdateFrame(frame.id, {
          ...(useLatest && (res.release !== frame.release || res.dataSnapshot !== frame.dataSnapshot)
            ? { release: res.release, dataSnapshot: res.dataSnapshot }
            : {}),
          savedFilters: prunedFilters,
          savedOrderBy: prunedOrder,
          savedListSnapshot: snapshot,
        });
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          mySeq !== seqRef.current ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        setListResult(null);
        setDisplayTotal(undefined);
        setPageStack([]);
        setPageIndex(0);
        setQueryError(classifyReadError(err));
        onUpdateFrame(frame.id, { savedListSnapshot: null });
      } finally {
        if (mySeq === seqRef.current) {
          setLoading(false);
        }
      }
    },
    [
      abortInFlight,
      direction.endApiName,
      frame.dataSnapshot,
      frame.id,
      frame.release,
      onUpdateFrame,
      ontology,
      requestClient,
      sourceKey,
      sourceMeta.apiName,
      targetMeta.apiName,
    ],
  );

  // 仅在无已缓存同会话原页快照时拉取首页；返回已读页时不重查覆盖
  useEffect(() => {
    if (viewMode !== 'list') {
      return;
    }
    if (initialLoadedKeyRef.current === initKey) {
      return;
    }
    initialLoadedKeyRef.current = initKey;
    void executeListQuery(filters, orderBy, withheldSet);
  }, [executeListQuery, filters, initKey, orderBy, viewMode, withheldSet]);

  // 恢复保存的滚动位置与行焦点（从目标详情退回或从统计返回明细时）
  useLayoutEffect(() => {
    if (viewMode !== 'list' || !listResult || restoredPositionRef.current) {
      return;
    }
    const scroller = listScrollRef.current;
    if (!scroller) {
      return;
    }
    restoredPositionRef.current = true;
    if (frame.savedScrollTop > 0) {
      scroller.scrollTop = frame.savedScrollTop;
    }
    const targetKey = restoreFocusKeyRef.current;
    if (targetKey) {
      restoreFocusKeyRef.current = null;
      const rows = scroller.querySelectorAll<HTMLTableRowElement>('tr[data-row-key]');
      for (const rowEl of rows) {
        if (rowEl.dataset.rowKey === targetKey) {
          rowEl.focus({ preventScroll: true });
          break;
        }
      }
    }
  }, [frame.savedScrollTop, listResult, viewMode]);

  const handleNextPage = useCallback(async () => {
    if (!listResult?.next) {
      return;
    }
    const currentEntry = pageStack[pageIndex];
    if (!currentEntry) {
      return;
    }
    const nextCursor = listResult.next;

    abortInFlight();
    const controller = new AbortController();
    abortRef.current = controller;
    const mySeq = ++seqRef.current;

    setLoading(true);
    setQueryError(null);

    try {
      const res = await queryObjects(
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
      const nextStack: RelationPageEntry[] = [
        ...pageStack.slice(0, nextIdx),
        { baseRequest: currentEntry.baseRequest, cursor: nextCursor },
      ];
      const nextTotal = res.total !== undefined ? res.total : displayTotal;
      setPageStack(nextStack);
      setPageIndex(nextIdx);
      setListResult(res);
      setDisplayTotal(nextTotal);
      setQueryError(null);
      if (listScrollRef.current) {
        listScrollRef.current.scrollTop = 0;
      }
      onUpdateFrame(frame.id, {
        savedScrollTop: 0,
        savedListSnapshot: {
          listResult: res,
          displayTotal: nextTotal,
          pageStack: nextStack,
          pageIndex: nextIdx,
          lastClickedKey: null,
        },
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
      setListResult(null);
      setDisplayTotal(undefined);
      setQueryError(classified);
      onUpdateFrame(frame.id, { savedListSnapshot: null });
    } finally {
      if (mySeq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [
    abortInFlight,
    displayTotal,
    frame.id,
    listResult?.next,
    onUpdateFrame,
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
      const res = await queryObjects(
        requestClient,
        targetEntry.cursor
          ? { ...targetEntry.baseRequest, cursor: targetEntry.cursor }
          : targetEntry.baseRequest,
        controller.signal,
      );
      if (controller.signal.aborted || mySeq !== seqRef.current) {
        return;
      }
      const nextTotal = res.total !== undefined ? res.total : displayTotal;
      setPageIndex(targetIdx);
      setListResult(res);
      setDisplayTotal(nextTotal);
      setQueryError(null);
      if (listScrollRef.current) {
        listScrollRef.current.scrollTop = 0;
      }
      onUpdateFrame(frame.id, {
        savedScrollTop: 0,
        savedListSnapshot: {
          listResult: res,
          displayTotal: nextTotal,
          pageStack,
          pageIndex: targetIdx,
          lastClickedKey: null,
        },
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
      setListResult(null);
      setDisplayTotal(undefined);
      setQueryError(classified);
      onUpdateFrame(frame.id, { savedListSnapshot: null });
    } finally {
      if (mySeq === seqRef.current) {
        setLoading(false);
      }
    }
  }, [
    abortInFlight,
    displayTotal,
    frame.id,
    onUpdateFrame,
    pageIndex,
    pageStack,
    requestClient,
  ]);

  function handleAddFilter(clause: ExploreFilterClause): void {
    const nextFilters = [...filters, clause];
    setFilters(nextFilters);
    setAggEvidence(null);
    onUpdateFrame(frame.id, {
      savedFilters: nextFilters,
      savedScrollTop: 0,
      savedListSnapshot: null,
    });
    void executeListQuery(nextFilters, orderBy, withheldSet);
  }

  function handleRemoveFilter(id: string): void {
    const nextFilters = filters.filter((item) => item.id !== id);
    setFilters(nextFilters);
    setAggEvidence(null);
    onUpdateFrame(frame.id, {
      savedFilters: nextFilters,
      savedScrollTop: 0,
      savedListSnapshot: null,
    });
    void executeListQuery(nextFilters, orderBy, withheldSet);
  }

  function handleClearFilters(): void {
    setFilters([]);
    setAggEvidence(null);
    onUpdateFrame(frame.id, {
      savedFilters: [],
      savedScrollTop: 0,
      savedListSnapshot: null,
    });
    void executeListQuery([], orderBy, withheldSet);
  }

  function handleChangeOrderBy(nextOrderBy: ObjectOrder[]): void {
    setOrderBy(nextOrderBy);
    onUpdateFrame(frame.id, {
      savedOrderBy: nextOrderBy,
      savedScrollTop: 0,
      savedListSnapshot: null,
    });
    void executeListQuery(filters, nextOrderBy, withheldSet);
  }

  function handleEnterAggregate(): void {
    if (!authzReady) {
      return;
    }
    const scrollTop = listScrollRef.current?.scrollTop ?? 0;
    onUpdateFrame(frame.id, {
      viewMode: 'aggregate',
      savedScrollTop: scrollTop,
    });
  }

  function handleBackToList(): void {
    setAggEvidence(null);
    restoredPositionRef.current = false;
    if (listNeedsRefreshOnReturnRef.current) {
      listNeedsRefreshOnReturnRef.current = false;
      initialLoadedKeyRef.current = '';
      setListResult(null);
      setDisplayTotal(undefined);
      setPageStack([]);
      setPageIndex(0);
    }
    onUpdateFrame(frame.id, { viewMode: 'list' });
  }

  function handleSelectRow(item: ObjectItem): void {
    if (!listResult) {
      return;
    }
    const scrollTop = listScrollRef.current?.scrollTop ?? 0;
    const keyStr = objectKeyToString(item.key);
    onUpdateFrame(frame.id, {
      savedScrollTop: scrollTop,
      savedListSnapshot: {
        listResult,
        displayTotal,
        pageStack,
        pageIndex,
        lastClickedKey: keyStr,
      },
    });
    onSelectTargetObject(item, targetMeta, listResult);
  }

  const handleSaveAggregateConfig = useCallback(
    (nextGroupBy: readonly string[], nextMetrics: readonly AggregateMetricDraft[]) => {
      onUpdateFrame(frame.id, {
        savedAggGroupBy: nextGroupBy,
        savedAggMetrics: nextMetrics,
      });
    },
    [frame.id, onUpdateFrame],
  );

  const handleManifestRenewed = useCallback(
    (release: number, dataSnapshot: string) => {
      listNeedsRefreshOnReturnRef.current = true;
      setSourceListStale(true);
      onUpdateFrame(frame.id, { release, dataSnapshot, savedListSnapshot: null });
    },
    [frame.id, onUpdateFrame],
  );

  const handleSourceListInvalidated = useCallback(
    (reason: 'authz' | 'stale') => {
      listNeedsRefreshOnReturnRef.current = true;
      setSourceListStale(true);
      if (reason === 'authz') {
        initialLoadedKeyRef.current = '';
        setListResult(null);
        setDisplayTotal(undefined);
        setPageStack([]);
        setPageIndex(0);
      }
      onUpdateFrame(frame.id, { savedListSnapshot: null });
    },
    [frame.id, onUpdateFrame],
  );

  const rowScopeInfo = useMemo(
    () => formatRowScopeSummary(listResult?.rowScope, targetMeta.apiName),
    [listResult?.rowScope, targetMeta.apiName],
  );
  const freshnessInfo = useMemo(
    () => formatFreshnessSummary(listResult?.freshness, targetMeta.apiName),
    [listResult?.freshness, targetMeta.apiName],
  );
  const withheldNames = useMemo(
    () =>
      Array.from(withheldSet).map(
        (propApi) => targetMeta.propertyByApiName.get(propApi)?.name ?? propApi,
      ),
    [targetMeta.propertyByApiName, withheldSet],
  );
  const issueIndex = useMemo(
    () => indexValueIssues(listResult?.issues, targetMeta.apiName),
    [listResult?.issues, targetMeta.apiName],
  );

  const cardinalityWarn = hasCardinalityIssue(listResult?.issues, direction.endApiName);
  const needsLatestRequery =
    queryError?.kind === 'snapshot_expired' || queryError?.kind === 'data_unavailable';

  const relationNavControls = (
    <>
      <Button
        kind="ghost"
        size="sm"
        className={styles.relBackBtn}
        aria-label={`返回 ${frame.sourceTitle}`}
        title={`返回 ${frame.sourceTitle}`}
        onClick={onBack}
      >
        <span className={styles.relBackLabel}>← {frame.sourceTitle}</span>
      </Button>
      <div className={styles.relViewSwitch} role="group" aria-label="关联视图切换">
        <button
          type="button"
          className={cx(styles.relViewTab, viewMode === 'list' && styles.relViewTabActive)}
          aria-pressed={viewMode === 'list'}
          onClick={() => {
            if (viewMode !== 'list') {
              handleBackToList();
            }
          }}
        >
          明细
        </button>
        <button
          type="button"
          className={cx(
            styles.relViewTab,
            viewMode === 'aggregate' && styles.relViewTabActive,
          )}
          aria-pressed={viewMode === 'aggregate'}
          disabled={viewMode === 'list' && (!authzReady || loading)}
          onClick={() => {
            if (viewMode !== 'aggregate') {
              handleEnterAggregate();
            }
          }}
        >
          统计
        </button>
      </div>
    </>
  );

  return (
    <>
      <div
        className={cx(styles.drawerContent, viewMode !== 'list' && styles.hiddenView)}
        hidden={viewMode !== 'list'}
      >
        <DrawerFilterControls
          leadingMeta={
            <>
              {relationNavControls}
              {isUnresolvedEmpty ? (
                <span className={cx(styles.statusTag, styles.statusTagWarn)}>无法确认</span>
              ) : displayTotal !== undefined ? (
                <span className={styles.headCount}>共 {displayTotal} 条</span>
              ) : null}
            </>
          }
          filterableProperties={filterableProperties}
          sortableProperties={sortableProperties}
          filters={filters}
          orderBy={orderBy}
          businessTimezone={businessTimezone}
          loading={loading}
          onAddFilter={handleAddFilter}
          onChangeOrderBy={handleChangeOrderBy}
          onRefresh={() => void executeListQuery(filters, orderBy, withheldSet)}
        />

        <ObjectFilterChips
          propertyByApiName={targetMeta.propertyByApiName}
          filters={filters}
          orderBy={orderBy}
          onRemoveFilter={handleRemoveFilter}
          onClearFilters={handleClearFilters}
          onChangeOrderBy={handleChangeOrderBy}
        />

        {listResult &&
          ((!rowScopeInfo.isAll && Boolean(rowScopeInfo.summary)) ||
            freshnessInfo.isStale ||
            freshnessInfo.isBehind ||
            cardinalityWarn ||
            withheldNames.length > 0) && (
            <div className={styles.drawerCompactStatusRow}>
              {!rowScopeInfo.isAll && rowScopeInfo.summary && (
                <span className={styles.provenanceItem}>{rowScopeInfo.summary}</span>
              )}
              {cardinalityWarn && (
                <span className={cx(styles.statusTag, styles.statusTagWarn)}>超出基数约定</span>
              )}
              {freshnessInfo.isStale && (
                <span
                  className={cx(styles.statusTag, styles.statusTagWarn)}
                  title={freshnessInfo.lagText ? `滞后 ${freshnessInfo.lagText}` : undefined}
                >
                  已陈旧
                </span>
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

        {queryError ? (
          <ErrorNotice
            message={queryError.message}
            requestId={queryError.requestId}
            action={
              needsLatestRequery ? (
                <Button
                  kind="primary"
                  size="sm"
                  onClick={() =>
                    void executeListQuery(filters, orderBy, withheldSet, {
                      useLatestManifest: true,
                    })
                  }
                >
                  按最新清单重查
                </Button>
              ) : queryError.retryable ? (
                <Button
                  kind="secondary"
                  size="sm"
                  onClick={() => void executeListQuery(filters, orderBy, withheldSet)}
                >
                  重试
                </Button>
              ) : undefined
            }
          />
        ) : loading && !listResult ? (
          <div role="status" className={styles.stateMeta}>
            正在加载关联对象…
          </div>
        ) : listResult && listResult.items.length === 0 ? (
          <div className={styles.relEmptyBlock}>
            <span className={styles.relEmptyMeta}>
              {unlinked && unlinked.reason !== 'empty' && unlinked.reason !== 'unresolved'
                ? UNLINKED_REASON_LABELS[unlinked.reason]
                : isUnresolvedEmpty
                  ? '无法确认是否存在关联对象。'
                  : filters.length > 0
                    ? '当前筛选条件下无匹配的关联对象。'
                    : rowScopeInfo.isNone
                      ? NO_DATA_ACCESS_MESSAGE
                      : '暂无关联对象。'}
            </span>
            {filters.length > 0 && (
              <Button kind="secondary" size="sm" onClick={handleClearFilters}>
                清空筛选
              </Button>
            )}
          </div>
        ) : listResult ? (
          <>
            <div ref={listScrollRef} className={styles.relTableWrap}>
              <table className={styles.relTable} aria-label={`${direction.endName} 关联明细`}>
                <thead>
                  <tr>
                    {visibleColumns.length > 0 ? (
                      visibleColumns.map((col) => (
                        <th key={col.apiName} scope="col">
                          {col.name}
                          {col.unitFixed ? `（${col.unitFixed}）` : ''}
                        </th>
                      ))
                    ) : (
                      <>
                        <th scope="col">标题</th>
                        <th scope="col">主键</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {listResult.items.map((item, idx) => {
                    const keyStr = objectKeyToString(item.key);
                    return (
                      <tr
                        key={`${keyStr}-${idx}`}
                        data-row-key={keyStr}
                        tabIndex={0}
                        className={styles.tr}
                        onClick={() => handleSelectRow(item)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            handleSelectRow(item);
                          }
                        }}
                      >
                        {visibleColumns.length > 0 ? (
                          visibleColumns.map((col, colIdx) => {
                            const rawVal =
                              col.apiName in item.properties
                                ? item.properties[col.apiName]
                                : col.isPrimaryKey
                                  ? item.key
                                  : col.isTitle
                                    ? item.title
                                    : undefined;
                            const issue = issueIndex.get(`${keyStr}::${col.apiName}`);
                            const formatted = formatPropertyValue(
                              rawVal,
                              col,
                              item.properties,
                              Boolean(issue),
                            );
                            return (
                              <td
                                key={col.apiName}
                                className={cx(
                                  styles.relTd,
                                  colIdx === 0 && styles.tdTitle,
                                  formatted.isEmpty && styles.tdMuted,
                                )}
                                title={formatted.exactText ?? formatted.rawText ?? undefined}
                              >
                                {formatted.text}
                                {issue ? '（值域外）' : ''}
                              </td>
                            );
                          })
                        ) : (
                          <>
                            <td className={cx(styles.relTd, styles.tdTitle)}>
                              {item.title || keyStr}
                            </td>
                            <td className={cx(styles.relTd, styles.monoCode)}>{keyStr}</td>
                          </>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {(pageIndex > 0 || Boolean(listResult.next)) && (
              <div className={styles.paginationFooter}>
                <span>第 {listResult.page || pageIndex + 1} 页</span>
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
                    disabled={loading || !listResult.next}
                    onClick={() => void handleNextPage()}
                  >
                    下一页
                  </Button>
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>

      {viewMode === 'aggregate' && (
        <LinkedAggregateView
          frame={frame}
          activeFilters={filters}
          sourceListResult={sourceListStale ? null : listResult}
          sourceListTotal={sourceListStale ? undefined : displayTotal}
          knownTargetWithheld={withheldSet}
          authzReady={authzReady}
          ontology={ontology}
          scopeKey={scopeKey}
          requestClient={requestClient}
          onSaveConfig={handleSaveAggregateConfig}
          leadingControls={relationNavControls}
          onManifestRenewed={handleManifestRenewed}
          onSourceListInvalidated={handleSourceListInvalidated}
          onActiveEvidenceChange={setAggEvidence}
        />
      )}
    </>
  );
}
