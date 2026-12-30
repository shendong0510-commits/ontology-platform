// 对象浏览与详情主页面：按业务域切换已发布对象类型，支持按原话查找、服务端筛选排序与键集续页及同清单对象详情。
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import {
  ActionExecuteDialog,
  type ActionLaunchContext,
  ActionTriggerBar,
  type AppliedObjectTarget,
} from '../../shared/actions';
import {
  type ActionDescription,
  discoverSubmittableActionsForObjectType,
} from '../../shared/api/actionExecution';
import {
  type DefinitionSummary,
  getDefinition,
  listDefinitions,
} from '../../shared/api/definitions';
import {
  type CatalogDefinition,
  type CatalogRef,
  getCatalogDefinitions,
  type LookupResult,
  type ObjectCandidate,
  type ObjectItem,
  type ObjectOrder,
  type ObjectQuery,
  type ObjectResult,
  queryObjects,
} from '../../shared/api/objects';
import { isAbortOrStaleError, type RequestClient } from '../../shared/api/requests';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GExplore,
  GObject,
  InspectorDrawer,
  type InspectorLayoutMetrics,
} from '../../shared/ui';
import { LinkedObjectsSection } from './components/LinkedObjectsSection';
import {
  type ActiveRelationDrawerReceipt,
  LinkedRelationView,
} from './components/LinkedRelationView';
import { ObjectDetailDrawer } from './components/ObjectDetailDrawer';
import { ObjectFilterChips, ObjectFilterControls } from './components/ObjectFilterBar';
import { ObjectLookupBar } from './components/ObjectLookupBar';
import { ObjectResultsTable } from './components/ObjectResultsTable';
import { ReceiptEvidenceDialog } from './components/ReceiptEvidenceDialog';
import { TypeListPane } from './components/TypeListPane';
import { useDrawerNavigation } from './hooks/useDrawerNavigation';
import type { RelationPreviewGroup } from './hooks/useObjectRelations';
import {
  buildFilterableProperties,
  buildResolvedObjectTypeMeta,
  buildSortableProperties,
  buildVisibleTableColumns,
  buildWhereFilter,
  type ClassifiedReadError,
  classifyReadError,
  DEFAULT_EXPLORE_PAGE_SIZE,
  type ExploreFilterClause,
  getWithheldPropertySet,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
  toggleColumnOrderBy,
} from './model/exploreQuery';
import { buildCatalogOnlyObjectTypeMeta } from './model/exploreRelations';
import {
  buildAggregateReceiptTarget,
  buildDetailReceiptTarget,
  buildLookupReceiptTarget,
  buildRelationReceiptTarget,
  buildResultStatusSignature,
  buildTableReceiptTarget,
  type ReceiptEvidenceTarget,
} from './model/receiptReview';
import styles from './ExplorePage.module.css';

interface PageCursorEntry {
  baseRequest: ObjectQuery;
  cursor: string | undefined;
}

interface ReceiptModalState {
  readonly target: ReceiptEvidenceTarget;
  readonly meta: ResolvedObjectTypeMeta | null;
}

interface ActiveExploreActionState {
  readonly scopeKey: string;
  readonly frameId: string;
  readonly description: ActionDescription;
  readonly launchContext: ActionLaunchContext;
}

const CATALOG_GET_BATCH_SIZE = 50;
const TYPE_LIST_PAGE_SIZE = 50;

/** 按外部 API 名经已发布目录装配目标对象类型元数据，供行动生效后在抽屉直接读取新建/目标对象。 */
async function resolveCatalogObjectTypeMeta(
  requestClient: RequestClient,
  ontology: string,
  objectTypeApiName: string,
  signal: AbortSignal,
): Promise<ResolvedObjectTypeMeta | null> {
  const catRes = await getCatalogDefinitions(
    requestClient,
    {
      ontology,
      refs: [{ kind: 'objectType', id: objectTypeApiName }],
    },
    signal,
  );
  const entry = catRes.items.find(
    (item) => item.definition.kind === 'objectType' && item.definition.id === objectTypeApiName,
  );
  if (!entry) {
    return null;
  }
  const propRefs: CatalogRef[] = (entry.related ?? [])
    .filter((rel) => rel.kind === 'property' && rel.id.trim().length > 0)
    .map((rel) => ({ kind: 'property', id: rel.id.trim() }));
  const catalogProps = await fetchCatalogDefinitionsInBatches(
    requestClient,
    ontology,
    propRefs,
    signal,
  );
  return buildCatalogOnlyObjectTypeMeta(entry.definition, catalogProps);
}

/** 按每批最多 50 项分批补取目录定义，避免超出目录接口单次上限。 */
async function fetchCatalogDefinitionsInBatches(
  requestClient: RequestClient,
  ontology: string,
  refs: readonly CatalogRef[],
  signal: AbortSignal,
): Promise<CatalogDefinition[]> {
  if (refs.length === 0) {
    return [];
  }
  const collected: CatalogDefinition[] = [];
  for (let offset = 0; offset < refs.length; offset += CATALOG_GET_BATCH_SIZE) {
    const batch = refs.slice(offset, offset + CATALOG_GET_BATCH_SIZE);
    const res = await getCatalogDefinitions(requestClient, { ontology, refs: batch }, signal);
    for (const entry of res.items) {
      collected.push(entry.definition);
    }
  }
  return collected;
}

/** 判断按键事件目标是否处于可输入控件中，防止快捷键干扰正常键入。 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return target.isContentEditable;
}

/** 渲染对象浏览与详情工作台页面。 */
export function ExplorePage(): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const { setHeaderSlots, activeDomain, isAllDomainsSelected, selectedDomainValue } =
    useWorkspace();

  const ontology = session.settings.ontology?.trim() || '';
  const businessTimezone = session.settings.businessTimezone ?? null;
  const domainFilterId = isAllDomainsSelected ? undefined : activeDomain?.id;

  // 严格按成员、授权代次、所选域和本体隔离；忽略工作台改动单，始终读取已发布数据
  const scopeKey = `${session.member.id}|${session.authzGeneration}|${selectedDomainValue ?? ''}|${ontology}`;

  // 左侧对象类型列表状态（绑定 scopeKey 避免切域首帧沿用旧搜索词）
  const [typeSearchState, setTypeSearchState] = useState<{
    scopeKey: string;
    raw: string;
    debounced: string;
  }>({
    scopeKey,
    raw: '',
    debounced: '',
  });
  const typeSearch = typeSearchState.scopeKey === scopeKey ? typeSearchState.raw : '';
  const debouncedTypeSearch =
    typeSearchState.scopeKey === scopeKey ? typeSearchState.debounced : '';

  const [types, setTypes] = useState<DefinitionSummary[]>([]);
  const [typesNextCursor, setTypesNextCursor] = useState<string | undefined>(undefined);
  const [typesLoading, setTypesLoading] = useState(false);
  const [typesLoadingMore, setTypesLoadingMore] = useState(false);
  const [typesError, setTypesError] = useState<ClassifiedReadError | null>(null);
  const [typesLoadedOnce, setTypesLoadedOnce] = useState(false);
  const [selectedTypeState, setSelectedTypeState] = useState<{
    scopeKey: string;
    summary: DefinitionSummary | null;
  }>({ scopeKey, summary: null });
  const selectedSummary =
    selectedTypeState.scopeKey === scopeKey ? selectedTypeState.summary : null;
  const [activeScopeKey, setActiveScopeKey] = useState(scopeKey);
  const [narrowShowTypeList, setNarrowShowTypeList] = useState(false);

  // 当前已发布对象类型的定义与目录元数据
  const [resolvedMeta, setResolvedMeta] = useState<ResolvedObjectTypeMeta | null>(null);
  const [metaLoading, setMetaLoading] = useState(false);
  const [metaError, setMetaError] = useState<ClassifiedReadError | null>(null);

  // 服务端对象集查询状态
  const [filters, setFilters] = useState<ExploreFilterClause[]>([]);
  const [orderBy, setOrderBy] = useState<ObjectOrder[]>([]);
  const [queryResult, setQueryResult] = useState<ObjectResult | null>(null);
  const [displayTotal, setDisplayTotal] = useState<number | undefined>(undefined);
  const [queryLoading, setQueryLoading] = useState(false);
  const [queryError, setQueryError] = useState<ClassifiedReadError | null>(null);
  const [pageStack, setPageStack] = useState<PageCursorEntry[]>([]);
  const [pageIndex, setPageIndex] = useState(0);

  // 右侧抽屉多步导航栈、布局可视余量、查找收起信号、关联活跃回执与轻量读取依据对话框目标
  const drawerNav = useDrawerNavigation({
    ontology,
    scopeKey,
    requestClient,
  });
  const {
    topFrame: drawerTopFrame,
    openRootFromTableRow,
    openRootByKey,
    pushLinkedObjectByKey,
    pushRelationFrame,
    updateRelationFrame,
    retryObjectFrameFresh,
    popFrame,
    closeDrawer,
  } = drawerNav;
  const [tableUncoveredByDrawer, setTableUncoveredByDrawer] = useState(false);
  const [lookupDismissSignal, setLookupDismissSignal] = useState(0);
  const [activeRelationReceiptState, setActiveRelationReceiptState] = useState<{
    readonly frameId: string;
    readonly receipt: ActiveRelationDrawerReceipt;
  } | null>(null);
  const [receiptModal, setReceiptModal] = useState<ReceiptModalState | null>(null);
  const [objectActionsState, setObjectActionsState] = useState<{
    readonly scopeKey: string;
    readonly targetKey: string;
    readonly actions: ActionDescription[];
  }>({ scopeKey, targetKey: '', actions: [] });
  const [activeAction, setActiveAction] = useState<ActiveExploreActionState | null>(null);

  // 在途请求控制与代次保护
  const typeListAbortRef = useRef<AbortController | null>(null);
  const typeListSeqRef = useRef(0);
  const metaAbortRef = useRef<AbortController | null>(null);
  const metaSeqRef = useRef(0);
  const queryAbortRef = useRef<AbortController | null>(null);
  const querySeqRef = useRef(0);
  const objectActionsAbortRef = useRef<AbortController | null>(null);
  const objectActionsSeqRef = useRef(0);
  const objectActionsCacheRef = useRef<Map<string, ActionDescription[]>>(new Map());
  const openAppliedAbortRef = useRef<AbortController | null>(null);

  const typeSearchInputRef = useRef<HTMLInputElement | null>(null);
  const lookupInputRef = useRef<HTMLInputElement | null>(null);

  const abortTypeWork = useCallback(() => {
    metaAbortRef.current?.abort();
    metaAbortRef.current = null;
    queryAbortRef.current?.abort();
    queryAbortRef.current = null;
  }, []);

  const abortAll = useCallback(() => {
    typeListAbortRef.current?.abort();
    typeListAbortRef.current = null;
    objectActionsAbortRef.current?.abort();
    objectActionsAbortRef.current = null;
    openAppliedAbortRef.current?.abort();
    openAppliedAbortRef.current = null;
    abortTypeWork();
  }, [abortTypeWork]);

  // 注册顶栏标题，卸载时清理
  useEffect(() => {
    setHeaderSlots({ title: '对象浏览' });
    return () => {
      setHeaderSlots({});
    };
  }, [setHeaderSlots]);

  // 卸载时终止所有在途请求
  useEffect(() => () => abortAll(), [abortAll]);

  // 类型搜索防抖
  useEffect(() => {
    const trimmed = typeSearch.trim();
    if (!trimmed) {
      setTypeSearchState((prev) =>
        prev.scopeKey === scopeKey && prev.debounced === ''
          ? prev
          : { scopeKey, raw: typeSearch, debounced: '' },
      );
      return;
    }
    const timer = window.setTimeout(() => {
      setTypeSearchState((prev) =>
        prev.scopeKey === scopeKey ? { ...prev, debounced: trimmed } : prev,
      );
    }, 200);
    return () => window.clearTimeout(timer);
  }, [typeSearch, scopeKey]);

  // 非输入态按 "/" 聚焦查找框或类型搜索框
  useEffect(() => {
    function handleGlobalKeyDown(event: KeyboardEvent): void {
      if (
        event.key !== '/' ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing ||
        isEditableTarget(event.target)
      ) {
        return;
      }
      const targetInput = lookupInputRef.current ?? typeSearchInputRef.current;
      if (targetInput) {
        event.preventDefault();
        targetInput.focus();
      }
    }
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, []);

  // 切域、切换成员、授权代次变化或本体配置变化时彻底重置页面状态并阻断旧响应
  useEffect(() => {
    abortAll();
    typeListSeqRef.current += 1;
    metaSeqRef.current += 1;
    querySeqRef.current += 1;

    setTypeSearchState({ scopeKey, raw: '', debounced: '' });
    setTypes([]);
    setTypesNextCursor(undefined);
    setTypesError(null);
    setTypesLoadedOnce(false);
    setSelectedTypeState({ scopeKey, summary: null });
    setActiveScopeKey(scopeKey);
    setNarrowShowTypeList(false);

    setResolvedMeta(null);
    setMetaError(null);
    setMetaLoading(false);

    setFilters([]);
    setOrderBy([]);
    setQueryResult(null);
    setDisplayTotal(undefined);
    setQueryError(null);
    setQueryLoading(false);
    setPageStack([]);
    setPageIndex(0);
    setActiveRelationReceiptState(null);
    setReceiptModal(null);
    objectActionsSeqRef.current += 1;
    objectActionsCacheRef.current.clear();
    setObjectActionsState({ scopeKey, targetKey: '', actions: [] });
    setActiveAction(null);
  }, [scopeKey, abortAll]);

  // 按关联帧 ID 隔离活跃回执，防止跨帧串用且不覆写已缓存原页返回时上报的回执
  const handleActiveRelationReceiptChange = useCallback(
    (frameId: string, receipt: ActiveRelationDrawerReceipt | null) => {
      setActiveRelationReceiptState((prev) => {
        if (receipt === null) {
          return prev?.frameId === frameId ? null : prev;
        }
        return { frameId, receipt };
      });
    },
    [],
  );

  // 加载当前业务域已发布对象类型（绝不传 change）
  const loadTypeList = useCallback(
    async (cursor?: string) => {
      if (!ontology) {
        return;
      }
      typeListAbortRef.current?.abort();
      const controller = new AbortController();
      typeListAbortRef.current = controller;
      const reqSeq = ++typeListSeqRef.current;

      if (cursor) {
        setTypesLoadingMore(true);
      } else {
        setTypesLoading(true);
        setTypesError(null);
      }

      try {
        const page = await listDefinitions(
          requestClient,
          {
            domainId: domainFilterId,
            q: debouncedTypeSearch || undefined,
            pageSize: TYPE_LIST_PAGE_SIZE,
            cursor,
          },
          controller.signal,
        );
        if (controller.signal.aborted || reqSeq !== typeListSeqRef.current) {
          return;
        }
        setTypes((prev) => (cursor ? [...prev, ...page.items] : page.items));
        setTypesNextCursor(page.next);
        setTypesError(null);
        setTypesLoadedOnce(true);

        if (!cursor) {
          setSelectedTypeState((prev) => {
            const currentSummary = prev.scopeKey === scopeKey ? prev.summary : null;
            if (currentSummary) {
              const exists = page.items.some((item) => item.id === currentSummary.id);
              if (exists || debouncedTypeSearch) {
                return { scopeKey, summary: currentSummary };
              }
            }
            return { scopeKey, summary: page.items[0] ?? null };
          });
        }
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          reqSeq !== typeListSeqRef.current ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        if (!cursor) {
          setTypes([]);
          setTypesNextCursor(undefined);
        }
        setTypesError(classifyReadError(err));
        setTypesLoadedOnce(true);
      } finally {
        if (reqSeq === typeListSeqRef.current) {
          setTypesLoading(false);
          setTypesLoadingMore(false);
        }
      }
    },
    [debouncedTypeSearch, domainFilterId, ontology, requestClient, scopeKey],
  );

  useEffect(() => {
    if (!ontology) {
      return;
    }
    void loadTypeList();
  }, [ontology, scopeKey, debouncedTypeSearch, loadTypeList]);

  // 发起新的首页对象集查询（新开读取清单，严格按当前筛选与排序）
  const executeFreshQuery = useCallback(
    async (
      meta: ResolvedObjectTypeMeta,
      nextFilters: readonly ExploreFilterClause[],
      nextOrderBy: readonly ObjectOrder[],
      knownWithheld: ReadonlySet<string>,
    ) => {
      if (!ontology) {
        return;
      }
      queryAbortRef.current?.abort();
      const controller = new AbortController();
      queryAbortRef.current = controller;
      const reqSeq = ++querySeqRef.current;

      const where = buildWhereFilter(nextFilters, knownWithheld);
      const validOrderBy = nextOrderBy.filter((rule) => !knownWithheld.has(rule.property));

      const baseRequest: ObjectQuery = {
        ontology,
        objectSet: {
          objectType: meta.apiName,
          ...(where ? { where } : {}),
        },
        count: true,
        ...(validOrderBy.length > 0 ? { orderBy: validOrderBy } : {}),
        pageSize: DEFAULT_EXPLORE_PAGE_SIZE,
      };

      setQueryLoading(true);
      setQueryError(null);

      try {
        const res = await queryObjects(requestClient, baseRequest, controller.signal);
        if (controller.signal.aborted || reqSeq !== querySeqRef.current) {
          return;
        }
        setQueryResult(res);
        setDisplayTotal(res.total);
        setQueryError(null);
        setPageIndex(0);
        setPageStack([{ baseRequest, cursor: undefined }]);

        // 服务端返回 withheld 时，同步清理界面残留的受限筛选或排序
        const returnedWithheld = getWithheldPropertySet(res.withheld, meta.apiName);
        if (returnedWithheld.size > 0) {
          setFilters((prev) => prev.filter((clause) => !returnedWithheld.has(clause.property)));
          setOrderBy((prev) => prev.filter((rule) => !returnedWithheld.has(rule.property)));
        }
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          reqSeq !== querySeqRef.current ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        setQueryResult(null);
        setDisplayTotal(undefined);
        setQueryError(classifyReadError(err));
      } finally {
        if (reqSeq === querySeqRef.current) {
          setQueryLoading(false);
        }
      }
    },
    [ontology, requestClient],
  );

  // 选中已发布对象类型后：读取定义、补取目录 lookupRequires 并执行首次对象集查询
  const loadSelectedTypeContext = useCallback(
    async (summary: DefinitionSummary) => {
      if (!ontology) {
        return;
      }
      abortTypeWork();
      closeDrawer();
      const controller = new AbortController();
      metaAbortRef.current = controller;
      const reqSeq = ++metaSeqRef.current;
      querySeqRef.current += 1;

      setResolvedMeta(null);
      setMetaError(null);
      setMetaLoading(true);
      setFilters([]);
      setOrderBy([]);
      setQueryResult(null);
      setDisplayTotal(undefined);
      setQueryError(null);
      setQueryLoading(false);
      setPageStack([]);
      setPageIndex(0);
      setActiveRelationReceiptState(null);
      setReceiptModal(null);
      setActiveAction(null);

      try {
        // 严格读取已发布定义（不传 change），并统一以类型稳定 ID 调用 POST /api/v1/catalog/get 获取外部 API 名与 lookupRequires
        const [detailRecord, catalogRes] = await Promise.all([
          getDefinition(requestClient, summary.id, {
            signal: controller.signal,
          }),
          getCatalogDefinitions(
            requestClient,
            {
              ontology,
              refs: [{ kind: 'objectType', id: summary.id }],
            },
            controller.signal,
          ),
        ]);
        if (controller.signal.aborted || reqSeq !== metaSeqRef.current) {
          return;
        }

        const catalogItem =
          catalogRes.items.find((entry) => entry.definition.kind === 'objectType') ?? null;
        const catalogObject = catalogItem?.definition ?? null;
        const apiName = catalogObject?.id?.trim() || '';

        if (!catalogObject || !apiName) {
          setMetaError({
            kind: 'not_found',
            message: '未能从已发布目录读取该对象类型，可能尚未发布或当前身份无权浏览。',
            retryable: false,
          });
          setMetaLoading(false);
          return;
        }

        // 补取目录关联属性（获取权威的 filterable/searchable/oneOf 及纯只读视角所需属性外部名）
        let catalogProperties: CatalogDefinition[] = [];
        if (catalogItem?.related && catalogItem.related.length > 0) {
          const propRefs: CatalogRef[] = catalogItem.related
            .filter((rel) => rel.kind === 'property')
            .map((rel) => ({ kind: 'property', id: rel.id }));
          catalogProperties = await fetchCatalogDefinitionsInBatches(
            requestClient,
            ontology,
            propRefs,
            controller.signal,
          );
          if (controller.signal.aborted || reqSeq !== metaSeqRef.current) {
            return;
          }
        }

        // 补取查找前提目标类型的目录定义，获取中文名与嵌套前提
        const prereqCatalogMap = new Map<string, CatalogDefinition>();
        const rawRequires = catalogObject?.lookupRequires ?? [];
        if (rawRequires.length > 0) {
          const uniqueTargetTypes = Array.from(
            new Set(rawRequires.map((req) => req.objectType).filter(Boolean)),
          );
          const prereqDefs = await fetchCatalogDefinitionsInBatches(
            requestClient,
            ontology,
            uniqueTargetTypes.map((id) => ({ kind: 'objectType' as const, id })),
            controller.signal,
          );
          if (controller.signal.aborted || reqSeq !== metaSeqRef.current) {
            return;
          }
          for (const def of prereqDefs) {
            prereqCatalogMap.set(def.id, def);
          }
        }

        const meta = buildResolvedObjectTypeMeta({
          summary,
          detail: detailRecord.data,
          apiName,
          catalogObject,
          catalogProperties,
          prereqCatalogMap,
        });

        setResolvedMeta(meta);
        setMetaError(null);
        setMetaLoading(false);

        void executeFreshQuery(meta, [], [], new Set<string>());
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          reqSeq !== metaSeqRef.current ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        setResolvedMeta(null);
        setMetaError(classifyReadError(err));
        setMetaLoading(false);
      }
    },
    [abortTypeWork, closeDrawer, executeFreshQuery, ontology, requestClient],
  );

  useEffect(() => {
    if (!ontology || !selectedSummary) {
      return;
    }
    void loadSelectedTypeContext(selectedSummary);
  }, [loadSelectedTypeContext, ontology, scopeKey, selectedSummary]);

  const withheldSet = useMemo(
    () =>
      resolvedMeta
        ? getWithheldPropertySet(queryResult?.withheld, resolvedMeta.apiName)
        : new Set<string>(),
    [queryResult?.withheld, resolvedMeta],
  );

  const visibleColumns = useMemo(
    () =>
      resolvedMeta
        ? buildVisibleTableColumns(resolvedMeta, withheldSet, queryResult?.items ?? [])
        : [],
    [queryResult?.items, resolvedMeta, withheldSet],
  );

  const filterableProperties = useMemo(
    () => (resolvedMeta ? buildFilterableProperties(resolvedMeta, withheldSet) : []),
    [resolvedMeta, withheldSet],
  );

  const sortableProperties = useMemo(
    () => (resolvedMeta ? buildSortableProperties(resolvedMeta, withheldSet) : []),
    [resolvedMeta, withheldSet],
  );

  // 键集翻页：下一页严格沿用首页原参数 + cursor
  const handleNextPage = useCallback(async () => {
    if (!resolvedMeta || !queryResult?.next) {
      return;
    }
    const currentEntry = pageStack[pageIndex];
    if (!currentEntry) {
      return;
    }
    const nextCursor = queryResult.next;
    const nextRequest: ObjectQuery = {
      ...currentEntry.baseRequest,
      cursor: nextCursor,
    };

    queryAbortRef.current?.abort();
    const controller = new AbortController();
    queryAbortRef.current = controller;
    const reqSeq = ++querySeqRef.current;

    setQueryLoading(true);
    setQueryError(null);

    try {
      const res = await queryObjects(requestClient, nextRequest, controller.signal);
      if (controller.signal.aborted || reqSeq !== querySeqRef.current) {
        return;
      }
      const nextIdx = pageIndex + 1;
      setPageStack((prev) => [
        ...prev.slice(0, nextIdx),
        { baseRequest: currentEntry.baseRequest, cursor: nextCursor },
      ]);
      setPageIndex(nextIdx);
      setQueryResult(res);
      if (res.total !== undefined) {
        setDisplayTotal(res.total);
      }
      setQueryError(null);
    } catch (err: unknown) {
      if (
        controller.signal.aborted ||
        reqSeq !== querySeqRef.current ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      setQueryResult(null);
      setQueryError(classifyReadError(err));
    } finally {
      if (reqSeq === querySeqRef.current) {
        setQueryLoading(false);
      }
    }
  }, [pageIndex, pageStack, queryResult, requestClient, resolvedMeta]);

  // 键集翻页：上一页继续沿用同一读取清单
  const handlePrevPage = useCallback(async () => {
    if (!resolvedMeta || pageIndex <= 0) {
      return;
    }
    const targetIdx = pageIndex - 1;
    const targetEntry = pageStack[targetIdx];
    if (!targetEntry) {
      return;
    }

    queryAbortRef.current?.abort();
    const controller = new AbortController();
    queryAbortRef.current = controller;
    const reqSeq = ++querySeqRef.current;

    let requestBody: ObjectQuery;
    let nextBaseForStack = targetEntry.baseRequest;

    if (targetIdx === 0 && targetEntry.cursor === undefined) {
      if (queryResult?.dataSnapshot && queryResult?.release !== undefined) {
        nextBaseForStack = {
          ...targetEntry.baseRequest,
          release: queryResult.release,
          dataSnapshot: queryResult.dataSnapshot,
        };
      }
      requestBody = nextBaseForStack;
    } else {
      requestBody = {
        ...targetEntry.baseRequest,
        cursor: targetEntry.cursor,
      };
    }

    setQueryLoading(true);
    setQueryError(null);

    try {
      const res = await queryObjects(requestClient, requestBody, controller.signal);
      if (controller.signal.aborted || reqSeq !== querySeqRef.current) {
        return;
      }
      if (targetIdx === 0) {
        setPageStack([{ baseRequest: nextBaseForStack, cursor: undefined }]);
      }
      setPageIndex(targetIdx);
      setQueryResult(res);
      if (res.total !== undefined) {
        setDisplayTotal(res.total);
      }
      setQueryError(null);
    } catch (err: unknown) {
      if (
        controller.signal.aborted ||
        reqSeq !== querySeqRef.current ||
        isAbortOrStaleError(err)
      ) {
        return;
      }
      setQueryResult(null);
      setQueryError(classifyReadError(err));
    } finally {
      if (reqSeq === querySeqRef.current) {
        setQueryLoading(false);
      }
    }
  }, [pageIndex, pageStack, queryResult, requestClient, resolvedMeta]);

  // 筛选与排序操作：始终回到第 1 页重新发起服务端查询
  function handleAddFilter(clause: ExploreFilterClause): void {
    if (!resolvedMeta) {
      return;
    }
    const nextFilters = [...filters, clause];
    setFilters(nextFilters);
    void executeFreshQuery(resolvedMeta, nextFilters, orderBy, withheldSet);
  }

  function handleRemoveFilter(id: string): void {
    if (!resolvedMeta) {
      return;
    }
    const nextFilters = filters.filter((item) => item.id !== id);
    setFilters(nextFilters);
    void executeFreshQuery(resolvedMeta, nextFilters, orderBy, withheldSet);
  }

  function handleClearFilters(): void {
    if (!resolvedMeta) {
      return;
    }
    setFilters([]);
    void executeFreshQuery(resolvedMeta, [], orderBy, withheldSet);
  }

  function handleChangeOrderBy(nextOrderBy: ObjectOrder[]): void {
    if (!resolvedMeta) {
      return;
    }
    setOrderBy(nextOrderBy);
    void executeFreshQuery(resolvedMeta, filters, nextOrderBy, withheldSet);
  }

  function handleToggleColumnSort(propertyApiName: string, additive: boolean): void {
    if (!resolvedMeta || withheldSet.has(propertyApiName)) {
      return;
    }
    const nextOrderBy = toggleColumnOrderBy(orderBy, propertyApiName, additive);
    setOrderBy(nextOrderBy);
    void executeFreshQuery(resolvedMeta, filters, nextOrderBy, withheldSet);
  }

  function handleFreshRequery(): void {
    if (!resolvedMeta) {
      return;
    }
    void executeFreshQuery(resolvedMeta, filters, orderBy, withheldSet);
  }

  function handleClearFiltersAndRequery(): void {
    if (!resolvedMeta) {
      return;
    }
    setFilters([]);
    setOrderBy([]);
    void executeFreshQuery(resolvedMeta, [], [], withheldSet);
  }

  // 点击表格行：直接使用当前结果清单中的完整可见行打开详情，不重发冗余请求
  function handleSelectTableRow(item: ObjectItem, result: ObjectResult): void {
    if (!resolvedMeta) {
      return;
    }
    setLookupDismissSignal((count) => count + 1);
    openRootFromTableRow(resolvedMeta, item, result);
  }

  // 点击查找候选：严格沿用查找返回的 release 与 dataSnapshot 按主键查详情
  const handleSelectLookupCandidate = useCallback(
    (candidate: ObjectCandidate, lookupResult: LookupResult) => {
      if (!resolvedMeta) {
        return;
      }
      openRootByKey(resolvedMeta, {
        objectKey: candidate.key,
        fallbackTitle: candidate.title || objectKeyToString(candidate.key),
        release: lookupResult.release,
        dataSnapshot: lookupResult.dataSnapshot,
      });
    },
    [openRootByKey, resolvedMeta],
  );

  // 点击关联卡片或关联明细行：严格沿用关联结果的 release 与 dataSnapshot 钻取目标对象详情
  const handleSelectLinkedObject = useCallback(
    (item: ObjectItem, targetMeta: ResolvedObjectTypeMeta, sourceResult: ObjectResult) => {
      pushLinkedObjectByKey(targetMeta, {
        objectKey: item.key,
        fallbackTitle: item.title || objectKeyToString(item.key),
        release: sourceResult.release,
        dataSnapshot: sourceResult.dataSnapshot,
      });
    },
    [pushLinkedObjectByKey],
  );

  // 点击关系组头或“查看全部”：在抽屉内入栈关联明细视图，立即透传预览 withheld 并保留底层主表上下文与清单
  const handleOpenRelationView = useCallback(
    (group: RelationPreviewGroup) => {
      if (
        !drawerTopFrame ||
        drawerTopFrame.kind !== 'object' ||
        drawerTopFrame.state.status !== 'ready' ||
        !group.result
      ) {
        return;
      }
      pushRelationFrame({
        sourceMeta: drawerTopFrame.meta,
        sourceKey: drawerTopFrame.state.item.key,
        sourceTitle: drawerTopFrame.state.item.title || drawerTopFrame.state.key,
        direction: group.direction,
        targetMeta: group.targetMeta,
        release: group.result.release,
        dataSnapshot: group.result.dataSnapshot,
        initialWithheld: group.result.withheld,
      });
    },
    [drawerTopFrame, pushRelationFrame],
  );

  function handleSelectType(item: DefinitionSummary): void {
    if (selectedSummary?.id !== item.id) {
      setSelectedTypeState({ scopeKey, summary: item });
    }
    setNarrowShowTypeList(false);
  }

  const handleInspectorLayoutChange = useCallback((metrics: InspectorLayoutMetrics) => {
    // 右侧覆盖抽屉打开时，若左侧仍留有足够可视列表区，则同屏复用列表状态而不重复提示
    const uncovered =
      metrics.effectiveMode === 'docked' || metrics.remainingSize.width >= 240;
    setTableUncoveredByDrawer((prev) => (prev === uncovered ? prev : uncovered));
  }, []);

  const handleOpenTableReceipt = useCallback(
    (result: ObjectResult) => {
      if (resolvedMeta) {
        setReceiptModal({
          target: buildTableReceiptTarget(result, resolvedMeta, pageIndex + 1),
          meta: resolvedMeta,
        });
      }
    },
    [pageIndex, resolvedMeta],
  );

  const handleOpenLookupReceipt = useCallback(
    (result: LookupResult) => {
      if (resolvedMeta) {
        setReceiptModal({
          target: buildLookupReceiptTarget(result, resolvedMeta),
          meta: resolvedMeta,
        });
      }
    },
    [resolvedMeta],
  );

  const handleOpenGroupReceipt = useCallback(
    (result: ObjectResult, targetMeta: ResolvedObjectTypeMeta, relationLabel: string) => {
      setReceiptModal({
        target: buildRelationReceiptTarget(result, targetMeta, relationLabel, result.page || 1),
        meta: targetMeta,
      });
    },
    [],
  );

  // 切域或切换身份首帧不闪现旧上下文内容
  const scopeSynced = activeScopeKey === scopeKey;
  const scopedResolvedMeta = scopeSynced ? resolvedMeta : null;
  const scopedQueryResult = scopeSynced ? queryResult : null;
  const scopedTopFrame = scopeSynced ? drawerNav.topFrame : null;
  const activeRelationReceipt =
    scopedTopFrame?.kind === 'relation' &&
    activeRelationReceiptState?.frameId === scopedTopFrame.id
      ? activeRelationReceiptState.receipt
      : null;
  const scopedReceiptModal = scopeSynced ? receiptModal : null;
  const scopedActiveAction =
    scopeSynced &&
    activeAction &&
    activeAction.scopeKey === scopeKey &&
    scopedTopFrame?.kind === 'object' &&
    scopedTopFrame.id === activeAction.frameId
      ? activeAction
      : null;

  const readyObjectFrameTypeApi =
    scopedTopFrame?.kind === 'object' && scopedTopFrame.state.status === 'ready'
      ? scopedTopFrame.meta.apiName
      : null;
  const readyObjectFrameRelease =
    scopedTopFrame?.kind === 'object' && scopedTopFrame.state.status === 'ready'
      ? scopedTopFrame.state.result.release
      : undefined;
  const activeObjectActionsTargetKey = readyObjectFrameTypeApi
    ? `${readyObjectFrameTypeApi}:${readyObjectFrameRelease ?? ''}`
    : '';

  // 对象详情就绪时按当前发布与身份发现可提交行动，同域同类型命中内存缓存避免重复请求
  useEffect(() => {
    objectActionsAbortRef.current?.abort();
    objectActionsAbortRef.current = null;
    const reqSeq = ++objectActionsSeqRef.current;

    if (!scopeSynced || !ontology || !readyObjectFrameTypeApi) {
      return;
    }

    const cacheKey = `${scopeKey}|${activeObjectActionsTargetKey}`;
    const cached = objectActionsCacheRef.current.get(cacheKey);
    if (cached) {
      setObjectActionsState({
        scopeKey,
        targetKey: activeObjectActionsTargetKey,
        actions: cached,
      });
      return;
    }

    const ctrl = new AbortController();
    objectActionsAbortRef.current = ctrl;

    void (async () => {
      try {
        const actions = await discoverSubmittableActionsForObjectType(
          requestClient,
          {
            ontology,
            objectTypeApiName: readyObjectFrameTypeApi,
            release: readyObjectFrameRelease,
          },
          ctrl.signal,
        );
        if (ctrl.signal.aborted || reqSeq !== objectActionsSeqRef.current) {
          return;
        }
        objectActionsCacheRef.current.set(cacheKey, actions);
        setObjectActionsState({
          scopeKey,
          targetKey: activeObjectActionsTargetKey,
          actions,
        });
      } catch (err) {
        if (
          ctrl.signal.aborted ||
          reqSeq !== objectActionsSeqRef.current ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        setObjectActionsState({
          scopeKey,
          targetKey: activeObjectActionsTargetKey,
          actions: [],
        });
      }
    })();
  }, [
    activeObjectActionsTargetKey,
    ontology,
    readyObjectFrameRelease,
    readyObjectFrameTypeApi,
    requestClient,
    scopeKey,
    scopeSynced,
  ]);

  const drawerActions =
    scopeSynced &&
    activeObjectActionsTargetKey &&
    objectActionsState.scopeKey === scopeKey &&
    objectActionsState.targetKey === activeObjectActionsTargetKey
      ? objectActionsState.actions
      : [];

  const handleTriggerObjectAction = useCallback(
    (description: ActionDescription) => {
      if (
        !scopedTopFrame ||
        scopedTopFrame.kind !== 'object' ||
        scopedTopFrame.state.status !== 'ready'
      ) {
        return;
      }
      const { meta, state } = scopedTopFrame;
      setActiveAction({
        scopeKey,
        frameId: scopedTopFrame.id,
        description,
        launchContext: {
          objectTypeApiName: meta.apiName,
          objectKey: state.item.key,
          objectTitle: state.item.title || state.key,
          objectProperties: state.item.properties,
          release: state.result.release,
          dataSnapshot: state.result.dataSnapshot,
        },
      });
    },
    [scopeKey, scopedTopFrame],
  );

  // 行动生效后立即刷新当前详情帧（连带刷新关联对象）与主表，避免界面保留旧值
  const handleActionApplied = useCallback(() => {
    if (scopedTopFrame?.kind === 'object' && scopedTopFrame.state.status === 'ready') {
      retryObjectFrameFresh(
        scopedTopFrame.id,
        scopedTopFrame.meta,
        scopedTopFrame.state.originalKey,
        scopedTopFrame.state.item.title || scopedTopFrame.state.key,
      );
    }
    if (scopedResolvedMeta) {
      void executeFreshQuery(scopedResolvedMeta, filters, orderBy, withheldSet);
    }
  }, [
    executeFreshQuery,
    filters,
    orderBy,
    retryObjectFrameFresh,
    scopedResolvedMeta,
    scopedTopFrame,
    withheldSet,
  ]);

  // 行动生效后点击“查看对象”：同类型直接读最新对象，新建/其他类型按目录解析并在抽屉打开最新记录
  const handleOpenAppliedObject = useCallback(
    (target: AppliedObjectTarget) => {
      setActiveAction(null);
      if (!ontology) {
        return;
      }
      if (scopedResolvedMeta && target.objectType === scopedResolvedMeta.apiName) {
        const isCurrentSameObject =
          scopedTopFrame?.kind === 'object' &&
          scopedTopFrame.meta.apiName === target.objectType &&
          objectKeyToString(scopedTopFrame.state.originalKey) === objectKeyToString(target.key);
        if (!isCurrentSameObject) {
          openRootByKey(scopedResolvedMeta, {
            objectKey: target.key,
            fallbackTitle: target.title,
          });
        }
        return;
      }

      openAppliedAbortRef.current?.abort();
      const ctrl = new AbortController();
      openAppliedAbortRef.current = ctrl;

      void (async () => {
        try {
          const targetMeta = await resolveCatalogObjectTypeMeta(
            requestClient,
            ontology,
            target.objectType,
            ctrl.signal,
          );
          if (ctrl.signal.aborted || !targetMeta) {
            return;
          }
          pushLinkedObjectByKey(targetMeta, {
            objectKey: target.key,
            fallbackTitle: target.title,
          });
        } catch (err) {
          if (ctrl.signal.aborted || isAbortOrStaleError(err)) {
            return;
          }
        }
      })();
    },
    [
      ontology,
      openRootByKey,
      pushLinkedObjectByKey,
      requestClient,
      scopedResolvedMeta,
      scopedTopFrame,
    ],
  );

  const showTypeListOnNarrow = narrowShowTypeList || !selectedSummary;

  const visibleTableStatus = useMemo(
    () =>
      scopedQueryResult &&
      scopedResolvedMeta &&
      !queryError &&
      !metaLoading &&
      !showTypeListOnNarrow
        ? buildResultStatusSignature(scopedQueryResult, scopedResolvedMeta.apiName)
        : null,
    [metaLoading, queryError, scopedQueryResult, scopedResolvedMeta, showTypeListOnNarrow],
  );
  const detailVisibleTableStatus = tableUncoveredByDrawer ? visibleTableStatus : null;

  // 未配置运行时本体标识时给出单处配置引导，不发对象读取请求
  if (!ontology) {
    return (
      <div className={styles.pageShell}>
        <div className={styles.emptyPageWrap}>
          <EmptyState
            icon={GExplore}
            message="尚未配置当前工作台的本体标识，请在平台设置完成配置后再浏览对象。"
          />
        </div>
      </div>
    );
  }

  // 当前域无已发布对象类型且无搜索词时呈现单一空状态，不渲染空双栏
  const domainHasNoTypes =
    scopeSynced &&
    typesLoadedOnce &&
    !typesLoading &&
    !typesError &&
    debouncedTypeSearch.length === 0 &&
    types.length === 0;

  if (domainHasNoTypes) {
    return (
      <div className={styles.pageShell}>
        <div className={styles.emptyPageWrap}>
          <EmptyState
            icon={GExplore}
            message={
              isAllDomainsSelected
                ? '当前暂无可浏览的已发布对象类型。'
                : '当前分组暂无可浏览的已发布对象类型。'
            }
          />
        </div>
      </div>
    );
  }

  const isDetailOpen = Boolean(scopedTopFrame);
  const selectedDetailKey = scopeSynced ? drawerNav.rootSelectedKey : null;

  const drawerTitle = (() => {
    if (!scopedTopFrame) {
      return '对象详情';
    }
    if (scopedTopFrame.kind === 'relation') {
      return scopedTopFrame.direction.endName;
    }
    return scopedTopFrame.state.status === 'ready'
      ? scopedTopFrame.state.item.title || scopedTopFrame.state.key
      : scopedTopFrame.state.title;
  })();

  const drawerDescription = (() => {
    if (!scopedTopFrame) {
      return undefined;
    }
    if (scopedTopFrame.kind === 'relation') {
      // 关联明细与统计共享单一返回栏，标题为真实端名，仅在端名与目标类型名不同时补充目标类型名
      return scopedTopFrame.direction.endName === scopedTopFrame.targetMeta.name
        ? undefined
        : scopedTopFrame.targetMeta.name;
    }
    const frameMeta = scopedTopFrame.meta;
    const typeLabel = frameMeta.name;
    if (scopedTopFrame.state.status !== 'ready') {
      return `${typeLabel} · 主键 ${scopedTopFrame.state.key}`;
    }
    // 主键与标题为同一字段时在副标题标明主键字段名，避免正文重复展示同一值；不同字段时正文单独列出主键，不在副标题重复
    const pkApiName = frameMeta.primaryKeyApiName;
    if (pkApiName && pkApiName === frameMeta.titleApiName) {
      const pkProp = frameMeta.propertyByApiName.get(pkApiName);
      return `${typeLabel} · ${pkProp?.name ?? '主键'}（主键）`;
    }
    return typeLabel;
  })();

  const handleOpenTopDrawerReceipt = (): void => {
    if (!scopedTopFrame) {
      return;
    }
    if (scopedTopFrame.kind === 'object') {
      if (scopedTopFrame.state.status === 'ready' || scopedTopFrame.state.status === 'missing') {
        setReceiptModal({
          target: buildDetailReceiptTarget(scopedTopFrame.state, scopedTopFrame.meta),
          meta: scopedTopFrame.meta,
        });
      }
      return;
    }
    if (!activeRelationReceipt) {
      return;
    }
    if (activeRelationReceipt.kind === 'list') {
      setReceiptModal({
        target: buildRelationReceiptTarget(
          activeRelationReceipt.result,
          scopedTopFrame.targetMeta,
          scopedTopFrame.direction.endName,
          activeRelationReceipt.page,
        ),
        meta: scopedTopFrame.targetMeta,
      });
      return;
    }
    const { evidence } = activeRelationReceipt;
    setReceiptModal({
      target: buildAggregateReceiptTarget(
        evidence.result,
        scopedTopFrame.targetMeta,
        scopedTopFrame.direction.endName,
        {
          groupByLabels: evidence.groupByLabels,
          metricLabels: evidence.metricLabels,
        },
        evidence.page,
      ),
      meta: scopedTopFrame.targetMeta,
    });
  };

  const canOpenTopDrawerReceipt = Boolean(
    scopedTopFrame &&
      (scopedTopFrame.kind === 'object'
        ? scopedTopFrame.state.status === 'ready' || scopedTopFrame.state.status === 'missing'
        : activeRelationReceipt !== null),
  );

  const receiptMountedInDrawer = Boolean(
    scopedReceiptModal &&
      isDetailOpen &&
      (scopedReceiptModal.target.origin === 'detail' ||
        scopedReceiptModal.target.origin === 'relation' ||
        scopedReceiptModal.target.origin === 'aggregate'),
  );

  const receiptDialogNode = (
    <ReceiptEvidenceDialog
      open={Boolean(scopedReceiptModal)}
      target={scopedReceiptModal?.target ?? null}
      meta={scopedReceiptModal?.meta ?? scopedResolvedMeta}
      ontology={ontology}
      businessTimezone={businessTimezone}
      scopeKey={scopeKey}
      requestClient={requestClient}
      onClose={() => setReceiptModal(null)}
    />
  );

  return (
    <div className={styles.pageShell}>
      <div className={styles.workspaceSplit}>
        <TypeListPane
          items={types}
          selectedId={selectedSummary?.id ?? null}
          search={typeSearch}
          loading={typesLoading}
          loadingMore={typesLoadingMore}
          hasMore={Boolean(typesNextCursor)}
          error={typesError}
          hiddenOnMobile={!showTypeListOnNarrow}
          searchInputRef={typeSearchInputRef}
          onSearchChange={(value) =>
            setTypeSearchState((prev) => ({
              scopeKey,
              raw: value,
              debounced: prev.scopeKey === scopeKey ? prev.debounced : '',
            }))
          }
          onClearSearch={() => {
            setTypeSearchState({ scopeKey, raw: '', debounced: '' });
          }}
          onSelect={handleSelectType}
          onLoadMore={() => {
            if (typesNextCursor) {
              void loadTypeList(typesNextCursor);
            }
          }}
          onRetry={() => void loadTypeList()}
        />

        <div
          className={cx(
            styles.mainHost,
            showTypeListOnNarrow && styles.mainHostHiddenMobile,
          )}
        >
          <InspectorDrawer
            open={isDetailOpen}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                if (scopedReceiptModal || scopedActiveAction) {
                  return;
                }
                closeDrawer();
              }
            }}
            title={drawerTitle}
            description={drawerDescription}
            modal
            defaultWidth={520}
            minWidth={360}
            maxWidth={560}
            maxWidthRatio={0.62}
            storageKey="op.explore.detailDrawer.width"
            edgeRevealEnabled={false}
            closeLabel="关闭对象详情"
            onLayoutChange={handleInspectorLayoutChange}
            className={styles.inspectorShell}
            panelContent={
              scopedTopFrame ? (
                <>
                  {scopedTopFrame.kind === 'object' &&
                    drawerNav.stack.length > 1 &&
                    drawerNav.previousFrameLabel && (
                      <div className={styles.drawerNavBar}>
                        <Button kind="ghost" size="sm" onClick={popFrame}>
                          ← 返回 {drawerNav.previousFrameLabel}
                        </Button>
                      </div>
                    )}

                  {scopedTopFrame.kind === 'object' ? (
                    <ObjectDetailDrawer
                      meta={scopedTopFrame.meta}
                      state={scopedTopFrame.state}
                      visibleTableStatus={
                        scopedTopFrame.isRoot ? detailVisibleTableStatus : null
                      }
                      actionsNode={
                        scopedTopFrame.state.status === 'ready' && drawerActions.length > 0 ? (
                          <ActionTriggerBar
                            actions={drawerActions}
                            onTrigger={handleTriggerObjectAction}
                          />
                        ) : undefined
                      }
                      relationsNode={
                        scopedTopFrame.state.status === 'ready' ? (
                          <LinkedObjectsSection
                            ontology={ontology}
                            release={scopedTopFrame.state.result.release}
                            dataSnapshot={scopedTopFrame.state.result.dataSnapshot}
                            sourceMeta={scopedTopFrame.meta}
                            sourceItem={scopedTopFrame.state.item}
                            scopeKey={scopeKey}
                            requestClient={requestClient}
                            onSelectLinkedObject={handleSelectLinkedObject}
                            onOpenRelationView={handleOpenRelationView}
                            onOpenGroupReceipt={handleOpenGroupReceipt}
                          />
                        ) : undefined
                      }
                      onRetryFreshByKey={(objectKey, title) =>
                        retryObjectFrameFresh(
                          scopedTopFrame.id,
                          scopedTopFrame.meta,
                          objectKey,
                          title,
                        )
                      }
                    />
                  ) : (
                    <LinkedRelationView
                      key={scopedTopFrame.id}
                      frame={scopedTopFrame}
                      ontology={ontology}
                      businessTimezone={businessTimezone}
                      scopeKey={scopeKey}
                      requestClient={requestClient}
                      onBack={popFrame}
                      onUpdateFrame={updateRelationFrame}
                      onSelectTargetObject={handleSelectLinkedObject}
                      onActiveReceiptChange={handleActiveRelationReceiptChange}
                    />
                  )}
                </>
              ) : null
            }
            panelFooter={
              canOpenTopDrawerReceipt || receiptMountedInDrawer || Boolean(scopedActiveAction) ? (
                <div className={styles.drawerFooterBar}>
                  {canOpenTopDrawerReceipt && (
                    <Button
                      kind="secondary"
                      size="sm"
                      onClick={handleOpenTopDrawerReceipt}
                    >
                      读取依据
                    </Button>
                  )}
                  {receiptMountedInDrawer && receiptDialogNode}
                  <ActionExecuteDialog
                    open={Boolean(scopedActiveAction)}
                    onOpenChange={(nextOpen) => {
                      if (!nextOpen) {
                        setActiveAction(null);
                      }
                    }}
                    description={scopedActiveAction?.description ?? null}
                    ontology={ontology}
                    businessTimezone={businessTimezone}
                    scopeKey={scopeKey}
                    requestClient={requestClient}
                    launchContext={scopedActiveAction?.launchContext}
                    onApplied={handleActionApplied}
                    onOpenAppliedObject={handleOpenAppliedObject}
                  />
                </div>
              ) : undefined
            }
          >
            <div className={styles.mainColumn}>
              {selectedSummary && (
                <div className={styles.mobileBackBar}>
                  <Button
                    kind="ghost"
                    size="sm"
                    onClick={() => setNarrowShowTypeList(true)}
                  >
                    ← 对象类型
                  </Button>
                  <span className={styles.typeItemName}>{selectedSummary.name}</span>
                </div>
              )}

              {metaLoading || !scopeSynced ? (
                <div role="status" className={styles.stateBox}>
                  <span className={styles.stateMeta}>正在加载类型定义…</span>
                </div>
              ) : metaError ? (
                <div className={styles.errorContainer}>
                  <ErrorNotice
                    message={metaError.message}
                    requestId={metaError.requestId}
                    action={
                      selectedSummary ? (
                        <Button
                          kind="secondary"
                          size="sm"
                          onClick={() => void loadSelectedTypeContext(selectedSummary)}
                        >
                          重试
                        </Button>
                      ) : undefined
                    }
                  />
                </div>
              ) : scopedResolvedMeta ? (
                <>
                  <header className={styles.explorerHead}>
                    <div className={styles.explorerHeadTitle}>
                      <span className={styles.typeMark} aria-hidden="true">
                        <GObject size={16} />
                      </span>
                      <h2 className={styles.typeHeading}>{scopedResolvedMeta.name}</h2>
                      {displayTotal !== undefined && (
                        <span className={styles.headCount}>共 {displayTotal} 条</span>
                      )}
                      {scopedResolvedMeta.status === 'deprecated' && (
                        <span className={cx(styles.statusTag, styles.statusTagWarn)}>已停用</span>
                      )}
                    </div>

                    <div className={styles.explorerHeadActions}>
                      <ObjectLookupBar
                        requestClient={requestClient}
                        ontology={ontology}
                        meta={scopedResolvedMeta}
                        selectedDetailKey={selectedDetailKey}
                        visibleTableStatus={visibleTableStatus}
                        receiptDialogOpen={Boolean(scopedReceiptModal)}
                        dismissSignal={lookupDismissSignal}
                        lookupInputRef={lookupInputRef}
                        onSelectCandidate={handleSelectLookupCandidate}
                        onOpenReceipt={handleOpenLookupReceipt}
                      />

                      <ObjectFilterControls
                        filterableProperties={filterableProperties}
                        sortableProperties={sortableProperties}
                        filters={filters}
                        orderBy={orderBy}
                        businessTimezone={businessTimezone}
                        loading={queryLoading}
                        onAddFilter={handleAddFilter}
                        onChangeOrderBy={handleChangeOrderBy}
                        onRefresh={handleFreshRequery}
                      />

                      {scopedQueryResult && (
                        <Button
                          kind="ghost"
                          size="sm"
                          onClick={() => handleOpenTableReceipt(scopedQueryResult)}
                        >
                          读取依据
                        </Button>
                      )}
                    </div>
                  </header>

                  <ObjectFilterChips
                    propertyByApiName={scopedResolvedMeta.propertyByApiName}
                    filters={filters}
                    orderBy={orderBy}
                    onRemoveFilter={handleRemoveFilter}
                    onClearFilters={handleClearFilters}
                    onChangeOrderBy={handleChangeOrderBy}
                  />

                  <ObjectResultsTable
                    meta={scopedResolvedMeta}
                    columns={visibleColumns}
                    queryResult={scopedQueryResult}
                    displayTotal={displayTotal}
                    pageIndex={pageIndex}
                    orderBy={orderBy}
                    loading={queryLoading}
                    queryError={queryError}
                    hasActiveFilters={filters.length > 0}
                    hasActiveFiltersOrSort={filters.length > 0 || orderBy.length > 0}
                    selectedKey={selectedDetailKey}
                    onToggleColumnSort={handleToggleColumnSort}
                    onSelectRow={handleSelectTableRow}
                    onPrevPage={() => void handlePrevPage()}
                    onNextPage={() => void handleNextPage()}
                    onFreshRequery={handleFreshRequery}
                    onClearFilters={handleClearFilters}
                    onClearFiltersAndRequery={handleClearFiltersAndRequery}
                  />
                </>
              ) : typesLoading ? (
                <div role="status" className={styles.stateBox}>
                  <span className={styles.stateMeta}>正在加载对象类型…</span>
                </div>
              ) : null}
            </div>
          </InspectorDrawer>
        </div>
      </div>

      {!receiptMountedInDrawer && receiptDialogNode}
    </div>
  );
}
