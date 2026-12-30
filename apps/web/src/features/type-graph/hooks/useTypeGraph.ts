// 类型图状态编排 Hook：协调权限与改动单门控、读图取消旧请求、自动折叠、?select= 定位、ELK Worker 布局、增量拖卡走线、布局写入与可见路径查询。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from '../../../app/session/SessionContext';
import { useActiveChange, useWorkspace } from '../../../app/WorkspaceContext';
import type { GraphView } from '../../../shared/api/graphViews';
import { canReadModelingForDomainId } from '../../../shared/api/definitions';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
} from '../../../shared/api/requests';
import {
  buildTypeGraphQueryKey,
  type DefinitionHit,
  getTypeGraph,
  type GraphEdge,
  type GraphGroup,
  invalidateTypeGraphQueries,
  type TypeGraph,
  type TypeGraphRecord,
} from '../../../shared/api/typeGraph';
import {
  type BatchEdgeDescriptor,
  type Rect,
  type RoutedEdgePath,
  routeGraphEdges,
} from '../geometry/edgeRouting';
import {
  createElkLayoutAdapter,
  type LayoutNodeInput,
  type TypeGraphLayoutAdapter,
} from '../layout/elkLayoutAdapter';
import { readAnchors } from '../model/borderAnchors';
import {
  buildGraphEdgeId,
  type CanvasBoundsRect,
  findEdgeContainingLink,
  formatGroupDisplayName,
  type GraphSelection,
  GROUP_NODE_HEIGHT,
  GROUP_NODE_WIDTH,
  LARGE_GRAPH_AUTO_FOLD_THRESHOLD,
  OBJECT_NODE_HEIGHT,
  OBJECT_NODE_WIDTH,
  pickDefaultAutoFoldLabel,
  projectTypeGraphVisibility,
  type TypeGraphNodeReferenceKind,
  type TypeGraphViewMode,
} from '../model/graphModel';
import { collapseDomains, selectViewObjects } from '../model/graphDisplay';
import { findShortestVisiblePaths, type PathQueryResult } from '../model/graphPathfinding';
import { revealLinkEndpoints } from '../model/graphReferences';
import type { LayoutPoint } from '../model/layoutSaveModel';
import {
  computeNewNodePlacement,
  resolveExplicitPlacementToRecord,
  resolveIncrementalPositions,
  type TargetNodePlacementHint,
} from '../model/nodePlacement';
import {
  buildTypeGraphScopeKey,
  clearScopedLayoutDrafts,
  getScopedTypeGraphState,
  type GraphViewportState,
  pruneOtherTypeGraphAuthScopes,
  setScopedTypeGraphState,
  type TypeGraphScopeDescriptor,
} from '../model/typeGraphStore';
import { useToast } from '../../../shared/ui';
import { useLayoutSave, type UseLayoutSaveResult } from './useLayoutSave';

export type TypeGraphReadMode = 'published' | 'change' | 'disabled';

export interface TypeGraphBlockedState {
  readonly kind: 'loading' | 'blocked';
  readonly message: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}

export interface PositionedGraphItem {
  readonly x: number;
  readonly y: number;
}

export interface CreatedObjectGraphHint {
  readonly objectId: string;
  readonly domainId: string;
  readonly changeId: string;
  readonly primaryLabel: string | null;
  readonly preferredWorldPos: LayoutPoint | null;
  readonly viewportBounds: CanvasBoundsRect | null;
}

export interface UseTypeGraphResult {
  readonly scope: TypeGraphScopeDescriptor;
  readonly scopeKey: string;
  readonly effectiveDomainId: string | null;
  readonly verifiedChangeId: string | null;
  readonly readMode: TypeGraphReadMode;
  readonly blockedState: TypeGraphBlockedState | null;
  readonly graph: TypeGraph | null;
  readonly isLoading: boolean;
  readonly isFetching: boolean;
  readonly isLayouting: boolean;
  readonly readError: ParsedProblem | null;
  readonly viewMode: TypeGraphViewMode;
  readonly showPublicGroup: boolean;
  readonly showCrossGroup: boolean;
  readonly referenceIds: readonly string[];
  readonly referenceNode: (node: DefinitionHit) => void;
  readonly removeReference: (id: string) => void;
  readonly collapsedDomains: readonly string[];
  readonly toggleDomain: (domainId: string) => void;
  readonly foldDomains: (collapse: boolean) => void;
  readonly personalView: GraphView | null;
  readonly openView: (view: GraphView | null) => void;
  readonly searchText: string;
  readonly viewport: GraphViewportState | null;
  readonly visibleNodes: readonly DefinitionHit[];
  readonly visibleGroups: readonly GraphGroup[];
  readonly visibleEdges: readonly GraphEdge[];
  readonly allGroups: readonly GraphGroup[];
  readonly publicNodeCount: number;
  readonly crossGroupNodeCount: number;
  readonly nodeReferenceKinds: ReadonlyMap<string, TypeGraphNodeReferenceKind>;
  readonly draftNodeCount: number;
  readonly collapsedGroupCount: number;
  readonly positions: ReadonlyMap<string, PositionedGraphItem>;
  readonly routedEdges: ReadonlyMap<string, RoutedEdgePath>;
  readonly layoutVersion: number;
  /** 仅在用户显式触发整理布局或进入聚焦时递增，通知画布重新 fitView；普通切组优先恢复各组视口。 */
  readonly forceFitVersion: number;
  readonly selection: GraphSelection | null;
  readonly setSelection: (next: GraphSelection | null) => void;
  readonly selectLabelView: (label: string | null) => void;
  readonly enterFocusMode: (nodeId: string) => void;
  readonly exitFocusMode: () => void;
  readonly toggleShowPublicGroup: () => void;
  readonly toggleShowCrossGroup: () => void;
  readonly setSearchText: (text: string) => void;
  readonly setViewport: (viewport: GraphViewportState) => void;
  readonly handleNodeDrag: (nodeId: string, pos: PositionedGraphItem) => void;
  readonly handleNodeDragStop: (nodeId: string, pos: PositionedGraphItem) => void;
  readonly relayout: (viewportAspectRatio: number) => void;
  readonly adoptRelayout: () => void;
  readonly revertRelayout: () => void;
  readonly layoutSave: UseLayoutSaveResult;
  readonly pathQueryOpen: boolean;
  readonly pathStartId: string | null;
  readonly pathEndId: string | null;
  readonly pathResult: PathQueryResult | null;
  readonly openPathQuery: (defaultStartId?: string | null) => void;
  readonly closePathQuery: () => void;
  readonly setPathEndpoints: (startId: string | null, endId: string | null) => void;
  readonly expandAllForPathQuery: () => void;
  readonly refreshAfterLinkCreated: (linkId: string, committedChangeId: string) => void;
  readonly refreshAfterObjectCreated: (hint: CreatedObjectGraphHint) => void;
  readonly refreshAfterDefinitionChanged: (committedChangeId: string) => void;
  readonly refetch: () => Promise<unknown>;
}

interface PendingLinkSelection {
  readonly linkId: string;
  readonly minDataUpdatedAt: number;
  readonly source: 'url' | 'created';
}

interface PendingCreatedObjectState {
  readonly objectId: string;
  readonly domainId: string;
  readonly primaryLabel: string | null;
  readonly scopeKey: string;
  readonly minDataUpdatedAt: number;
  readonly recoveryStage: number;
}

function buildLayoutItems(
  nodes: readonly DefinitionHit[],
  groups: readonly GraphGroup[],
  publicDomainIds: ReadonlySet<string>,
): LayoutNodeInput[] {
  const items: LayoutNodeInput[] = [];
  for (const node of nodes) {
    items.push({
      id: node.id,
      width: OBJECT_NODE_WIDTH,
      height: OBJECT_NODE_HEIGHT,
      domainId: node.domainId,
      isPublic: publicDomainIds.has(node.domainId),
    });
  }
  for (const group of groups) {
    if (group.collapsed) {
      items.push({
        id: group.id,
        width: GROUP_NODE_WIDTH,
        height: GROUP_NODE_HEIGHT,
        domainId: group.domainId,
        isPublic: publicDomainIds.has(group.domainId),
      });
    }
  }
  return items;
}

function buildRectsFromPositions(
  items: readonly LayoutNodeInput[],
  positions: ReadonlyMap<string, PositionedGraphItem>,
): Rect[] {
  const rects: Rect[] = [];
  for (const item of items) {
    const pos = positions.get(item.id);
    if (!pos) {
      continue;
    }
    rects.push({
      id: item.id,
      x: pos.x,
      y: pos.y,
      width: item.width,
      height: item.height,
    });
  }
  return rects;
}

function toBatchEdgeDescriptors(
  edges: readonly GraphEdge[], memberId: string, domain: string | null,
): BatchEdgeDescriptor[] {
  const anchors = readAnchors(memberId, domain);
  return edges.map((edge) => {
    // 向导可能调换主外键端，按原节点标识找回起笔位置。折叠后的分组卡片不继承。
    const anchor = edge.links.map((link) => anchors.get(link.id)).find(
      (a) => a && (a.nodeId === edge.from || a.nodeId === edge.to),
    );
    return { id: buildGraphEdgeId(edge), sourceId: edge.from, targetId: edge.to, anchor };
  });
}

let previousGraph: { scope: string; location: string; selection: GraphSelection | null } | undefined;

/** 编排类型图读取、权限与域隔离、自动折叠、布局计算、增量拖卡、布局保存与路径查询。 */
export function useTypeGraph(): UseTypeGraphResult {
  const location = useLocation();
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const { show: showToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlSelectParam = searchParams.get('select')?.trim() || null;

  const { activeDomain, queryScope, selectedDomainValue } = workspace;
  const activeDomainId = activeDomain?.id ?? null;

  const activeChangeStatus = activeChange.status;
  const activeChangeId = activeChange.id;
  const activeChangeRequestedId = activeChange.requestedChangeId;
  const draftReadBlock = activeChange.draftReadBlock;
  const activeChangeErrorDetail = activeChange.error?.detail ?? null;
  const leaveChange = activeChange.leaveChange;

  const scope = useMemo<TypeGraphScopeDescriptor>(
    () => ({
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainScope: selectedDomainValue,
      release: sessionState.currentRelease,
      changeSetId: activeChangeRequestedId,
    }),
    [
      session.member.id,
      session.authzGeneration,
      selectedDomainValue,
      sessionState.currentRelease,
      activeChangeRequestedId,
    ],
  );
  const scopeKey = useMemo(() => buildTypeGraphScopeKey(scope), [scope]);

  // 身份或授权代次变化时立即清除旧身份内存偏好与暂存布局
  useEffect(() => {
    pruneOtherTypeGraphAuthScopes(session.member.id, session.authzGeneration);
  }, [session.member.id, session.authzGeneration]);

  const [scopedState, setScopedState] = useState(() => getScopedTypeGraphState(scope));
  const [chosenView, setChosenView] = useState<{ key: string; view: GraphView } | null>(null);
  const personalView = chosenView?.key === scopeKey ? chosenView.view : null;
  const [references, setReferences] = useState<{
    key: string;
    nodes: readonly DefinitionHit[];
  }>({ key: '', nodes: [] });
  // 仅浏览器回到原页面时接续选择，检查栏由工作台保留固定模式，节点和边由本次查询重新核验。
  const [selection, setSelection] = useState<GraphSelection | null>(() =>
    !urlSelectParam && previousGraph?.scope === scopeKey && previousGraph.location === location.key
      ? previousGraph.selection : null,
  );
  useEffect(() => {
    previousGraph = { scope: scopeKey, location: location.key, selection };
  }, [location.key, scopeKey, selection]);
  const [pendingSelect, setPendingSelect] = useState<PendingLinkSelection | null>(() =>
    urlSelectParam ? { linkId: urlSelectParam, minDataUpdatedAt: 0, source: 'url' } : null,
  );
  const [pendingCreatedObject, setPendingCreatedObject] =
    useState<PendingCreatedObjectState | null>(null);
  const [isLayouting, setIsLayouting] = useState(false);
  const [positions, setPositions] = useState<ReadonlyMap<string, PositionedGraphItem>>(
    () => new Map(),
  );
  const [routedEdges, setRoutedEdges] = useState<ReadonlyMap<string, RoutedEdgePath>>(
    () => new Map(),
  );
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [forceFitVersion, setForceFitVersion] = useState(0);

  // 两点路径查询状态（作用域切换时清空）
  const [pathQueryOpen, setPathQueryOpen] = useState(false);
  const [pathStartId, setPathStartId] = useState<string | null>(null);
  const [pathEndId, setPathEndId] = useState<string | null>(null);

  const positionsRef = useRef<Map<string, PositionedGraphItem>>(new Map());
  const routedEdgesRef = useRef<Map<string, RoutedEdgePath>>(new Map());
  const layoutAdapterRef = useRef<TypeGraphLayoutAdapter | null>(null);
  const layoutRunTokenRef = useRef(0);
  const lastLayoutContextKeyRef = useRef<string>('');
  const pendingPlacementHintRef = useRef<{
    readonly scopeKey: string;
    readonly hint: TargetNodePlacementHint;
  } | null>(null);
  const autoFoldCheckedKeyRef = useRef<string | null>(null);
  const prevScopeKeyRef = useRef(scopeKey);
  const consumedUrlSelectRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      layoutAdapterRef.current?.terminate();
      layoutAdapterRef.current = null;
    };
  }, []);

  // 消费 URL ?select=<linkId> 定位参数后从地址栏清理，避免后续切换被旧参数反复拉回
  useEffect(() => {
    if (!urlSelectParam || urlSelectParam === consumedUrlSelectRef.current) {
      return;
    }
    consumedUrlSelectRef.current = urlSelectParam;
    setPendingSelect({ linkId: urlSelectParam, minDataUpdatedAt: 0, source: 'url' });
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('select');
        return next;
      },
      { replace: true },
    );
  }, [urlSelectParam, setSearchParams]);

  // 切换身份、授权、域、发布或改动单时严格隔离视图状态、选中项、路径与已算坐标
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    autoFoldCheckedKeyRef.current = null;
    layoutRunTokenRef.current += 1;
    lastLayoutContextKeyRef.current = '';
    pendingPlacementHintRef.current = null;
    setPendingCreatedObject(null);
    setScopedState(getScopedTypeGraphState(scope));
    setChosenView(null);
    setReferences({ key: '', nodes: [] });
    setSelection(null);
    setPathQueryOpen(false);
    setPathStartId(null);
    setPathEndId(null);
    positionsRef.current = new Map();
    routedEdgesRef.current = new Map();
    setPositions(new Map());
    setRoutedEdges(new Map());
  }, [scope, scopeKey]);

  const { readMode, verifiedChangeId, blockedState } = useMemo<{
    readMode: TypeGraphReadMode;
    verifiedChangeId: string | null;
    blockedState: TypeGraphBlockedState | null;
  }>(() => {
    if (activeChangeStatus === 'none') {
      return { readMode: 'published', verifiedChangeId: null, blockedState: null };
    }
    if (activeChangeStatus === 'loading') {
      return {
        readMode: 'disabled',
        verifiedChangeId: null,
        blockedState: { kind: 'loading', message: '正在核验改动单与访问权限…' },
      };
    }
    if (activeChangeStatus === 'ready' && activeChangeId) {
      return { readMode: 'change', verifiedChangeId: activeChangeId, blockedState: null };
    }
    if (activeChangeStatus === 'readonly') {
      if (draftReadBlock) {
        return {
          readMode: 'disabled',
          verifiedChangeId: null,
          blockedState: draftReadBlock,
        };
      }
      if (activeChangeId) {
        return { readMode: 'change', verifiedChangeId: activeChangeId, blockedState: null };
      }
    }
    return {
      readMode: 'disabled',
      verifiedChangeId: null,
      blockedState: {
        kind: 'blocked',
        message:
          activeChangeErrorDetail ||
          (activeChangeStatus === 'forbidden'
            ? '当前身份无权查看该改动单中的类型图。'
            : activeChangeStatus === 'not_found'
              ? '未找到该改动单，可能已关闭或无权访问。'
              : '读取当前改动单失败，请重试或回到发布版。'),
        actionLabel: '回到发布版',
        onAction: leaveChange,
      },
    };
  }, [
    activeChangeStatus,
    activeChangeId,
    draftReadBlock,
    activeChangeErrorDetail,
    leaveChange,
  ]);

  // label 参数仅在指定具体域且非聚焦模式时有效；focus 与 label 严格互斥
  const queryLabelParam: string | null =
    scopedState.viewMode.kind === 'label' && activeDomainId
      ? scopedState.viewMode.label
      : null;
  const queryFocusParam: string | null =
    scopedState.viewMode.kind === 'focus' ? scopedState.viewMode.nodeId : null;

  const graphQueryKey = useMemo(
    () =>
      buildTypeGraphQueryKey(
        queryScope,
        {
          domainId: activeDomainId,
          changeId: readMode === 'change' ? verifiedChangeId : null,
          label: queryLabelParam,
          focus: queryFocusParam,
        },
        { domainScope: selectedDomainValue },
      ),
    [
      queryScope,
      activeDomainId,
      readMode,
      verifiedChangeId,
      queryLabelParam,
      queryFocusParam,
      selectedDomainValue,
    ],
  );

  const graphQuery = useQuery<TypeGraphRecord>({
    queryKey: graphQueryKey,
    enabled: readMode !== 'disabled',
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      getTypeGraph(
        requestClient,
        {
          domainId: activeDomainId,
          change: readMode === 'change' ? verifiedChangeId : null,
          label: queryLabelParam,
          focus: queryFocusParam,
        },
        signal,
      ),
  });

  const readError = useMemo<ParsedProblem | null>(() => {
    if (!graphQuery.error || isAbortOrStaleError(graphQuery.error)) {
      return null;
    }
    return graphQuery.error instanceof ApiProblemError
      ? graphQuery.error.problem
      : parseProblem(null);
  }, [graphQuery.error]);
  const isCancelledOrStale = Boolean(graphQuery.error && isAbortOrStaleError(graphQuery.error));
  // 读图受阻、出错或授权代次失效时立即清空旧图数据，防止残留过期节点对象数
  const graph =
    readMode === 'disabled' || readError !== null || isCancelledOrStale
      ? null
      : (graphQuery.data?.data ?? null);
  const graphEtag =
    readMode === 'disabled' || readError !== null || isCancelledOrStale
      ? null
      : (graphQuery.data?.etag ?? null);

  // 读图遇到撤权/不存在（401/403/404）或改动单受阻时，立即清理本作用域暂存布局与在途计划
  useEffect(() => {
    if (
      blockedState?.kind === 'blocked' ||
      (readError && (readError.status === 401 || readError.status === 403 || readError.status === 404))
    ) {
      clearScopedLayoutDrafts(scope);
    }
  }, [blockedState, readError, scope]);

  const updateScoped = useCallback(
    (patch: Parameters<typeof setScopedTypeGraphState>[1]) => {
      const next = setScopedTypeGraphState(scope, patch);
      setScopedState(next);
    },
    [scope],
  );

  const shouldAutoFoldNow = Boolean(
    graph &&
      !personalView &&
      activeDomainId &&
      scopedState.viewMode.kind === 'all' &&
      !scopedState.explicitAll &&
      !pendingSelect &&
      !pendingCreatedObject &&
      pickDefaultAutoFoldLabel(graph) !== null,
  );

  useEffect(() => {
    if (!shouldAutoFoldNow || !graph) {
      return;
    }
    const checkKey = `${scopeKey}:${graph.nodes.length}:${graph.groups.length}`;
    if (autoFoldCheckedKeyRef.current === checkKey) {
      return;
    }
    autoFoldCheckedKeyRef.current = checkKey;

    const defaultLabel = pickDefaultAutoFoldLabel(graph);
    if (defaultLabel !== null) {
      updateScoped({ viewMode: { kind: 'label', label: defaultLabel } });
    }
  }, [shouldAutoFoldNow, graph, scopeKey, updateScoped]);

  const effectiveDomainId = activeDomainId ?? graph?.domainId ?? null;
  const allGroups = useMemo(() => graph?.groups ?? [], [graph]);

  const effectiveActiveDomain = useMemo(() => {
    if (activeDomain) {
      return activeDomain;
    }
    if (effectiveDomainId) {
      return session.domains.find((d) => d.id === effectiveDomainId) ?? null;
    }
    return null;
  }, [activeDomain, effectiveDomainId, session.domains]);

  const focusNodeId = scopedState.viewMode.kind === 'focus' ? scopedState.viewMode.nodeId : null;

  const domainIds = useMemo(() => [...new Set(graph?.nodes.map((n) => n.domainId))], [graph]);
  const collapsedDomains = useMemo(() => {
    if (activeDomainId || !graph || focusNodeId || personalView || pendingCreatedObject) return [];
    if (scopedState.collapsedDomainIds !== null) {
      return scopedState.collapsedDomainIds.filter((id) => domainIds.includes(id));
    }
    return domainIds.length > 1 && graph.nodes.length > LARGE_GRAPH_AUTO_FOLD_THRESHOLD ? domainIds : [];
  }, [activeDomainId, graph, focusNodeId, personalView, pendingCreatedObject, scopedState.collapsedDomainIds, domainIds]);

  const changeFolds = useCallback((ids: readonly string[]) => {
    setSelection(null);
    setPathQueryOpen(false);
    setChosenView(null);
    updateScoped({ collapsedDomainIds: ids, viewMode: { kind: 'all' }, viewport: null });
    setForceFitVersion((v) => v + 1);
  }, [updateScoped]);
  const toggleDomain = useCallback((id: string) => {
    changeFolds(collapsedDomains.includes(id)
      ? collapsedDomains.filter((item) => item !== id)
      : [...collapsedDomains, id]);
  }, [changeFolds, collapsedDomains]);
  const foldDomains = useCallback((collapse: boolean) => {
    changeFolds(collapse ? domainIds : []);
  }, [changeFolds, domainIds]);
  const openView = useCallback((view: GraphView | null) => {
    setSelection(null);
    setPathQueryOpen(false);
    setChosenView(view ? { key: scopeKey, view } : null);
    updateScoped({ viewMode: { kind: 'all' }, explicitAll: true, searchText: '' });
    setForceFitVersion((v) => v + 1);
  }, [scopeKey, updateScoped]);
  const referenceNode = useCallback((node: DefinitionHit) => {
    if (!activeDomainId || !node.model || !canReadModelingForDomainId(session, node.domainId)) return;
    setReferences((old) => ({
      key: scopeKey,
      nodes: [...(old.key === scopeKey ? old.nodes.filter((n) => n.id !== node.id) : []), node],
    }));
    updateScoped({
      referenceIds: [...new Set([...scopedState.referenceIds, node.id])],
    });
  }, [activeDomainId, session, scopeKey, scopedState.referenceIds, updateScoped]);
  const removeReference = useCallback((id: string) => {
    setSelection(null);
    setReferences((old) => ({ ...old, nodes: old.nodes.filter((n) => n.id !== id) }));
    updateScoped({ referenceIds: scopedState.referenceIds.filter((item) => item !== id) });
  }, [scopedState.referenceIds, updateScoped]);

  const visibilityProjection = useMemo(() => {
    if (!graph) {
      return {
        visibleNodes: [] as readonly DefinitionHit[],
        visibleGroups: [] as readonly GraphGroup[],
        visibleEdges: [] as readonly GraphEdge[],
        publicNodeIds: new Set<string>() as ReadonlySet<string>,
        crossGroupNodeIds: new Set<string>() as ReadonlySet<string>,
        nodeReferenceKinds: new Map<string, TypeGraphNodeReferenceKind>() as ReadonlyMap<
          string,
          TypeGraphNodeReferenceKind
        >,
      };
    }
    const temporary = !personalView && !focusNodeId && references.key === scopeKey
      ? references.nodes.filter((n) => scopedState.referenceIds.includes(n.id))
      : [];
    const visible = projectTypeGraphVisibility({
      graph: temporary.length ? { ...graph, nodes: [...graph.nodes, ...temporary] } : graph,
      activeDomain: effectiveActiveDomain,
      domains: session.domains,
      showPublicGroup: Boolean(personalView) || scopedState.showPublicGroup,
      showCrossGroup: Boolean(personalView) || scopedState.showCrossGroup,
      referenceIds: new Set(scopedState.referenceIds),
      focusNodeId,
    });
    return personalView
      ? selectViewObjects(visible, new Set(personalView.positions.map((p) => p.id)))
      : collapseDomains(visible, session.domains, collapsedDomains);
  }, [
    graph,
    personalView,
    collapsedDomains,
    references,
    scopedState.referenceIds,
    scopeKey,
    effectiveActiveDomain,
    session.domains,
    scopedState.showPublicGroup,
    scopedState.showCrossGroup,
    focusNodeId,
  ]);

  const {
    visibleNodes,
    visibleGroups,
    visibleEdges,
    publicNodeIds,
    crossGroupNodeIds,
    nodeReferenceKinds,
  } = visibilityProjection;

  const visibleItemIdSet = useMemo(() => {
    // 未连线的临时引用只在本机预览，不能混进团队布局写入。
    const persisted = new Set(graph?.nodes.map((n) => n.id));
    const set = new Set<string>();
    for (const n of visibleNodes) if (persisted.has(n.id)) set.add(n.id);
    for (const g of visibleGroups) set.add(g.id);
    return set;
  }, [visibleNodes, visibleGroups, graph]);

  const publicDomainIds = useMemo(() => {
    const set = new Set<string>();
    for (const domain of session.domains) {
      if (domain.isPublic) {
        set.add(domain.id);
      }
    }
    return set;
  }, [session.domains]);

  const layoutItems = useMemo(
    () => buildLayoutItems(visibleNodes, visibleGroups, publicDomainIds),
    [visibleNodes, visibleGroups, publicDomainIds],
  );

  const batchEdges = useMemo(
    () => toBatchEdgeDescriptors(visibleEdges, session.member.id, selectedDomainValue),
    [visibleEdges, session.member.id, selectedDomainValue],
  );

  const incidentEdgesByNode = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const edge of batchEdges) {
      const fromSet = map.get(edge.sourceId) ?? new Set<string>();
      fromSet.add(edge.id);
      map.set(edge.sourceId, fromSet);

      const toSet = map.get(edge.targetId) ?? new Set<string>();
      toSet.add(edge.id);
      map.set(edge.targetId, toSet);
    }
    return map;
  }, [batchEdges]);

  const draftNodeCount = useMemo(
    () => visibleNodes.filter((n) => typeof n.revision === 'number').length,
    [visibleNodes],
  );

  const resolveItemName = useCallback(
    (id: string): string => {
      const node = visibleNodes.find((n) => n.id === id);
      if (node) return node.name;
      const group = visibleGroups.find((g) => g.id === id);
      if (group) return formatGroupDisplayName(group.label);
      return id;
    },
    [visibleGroups, visibleNodes],
  );

  const layoutItemsRef = useRef(layoutItems);
  layoutItemsRef.current = layoutItems;
  const visibleEdgesRef = useRef(visibleEdges);
  visibleEdgesRef.current = visibleEdges;
  const batchEdgesRef = useRef(batchEdges);
  batchEdgesRef.current = batchEdges;
  const graphRef = useRef(graph);
  graphRef.current = graph;

  const applyPositionOverrides = useCallback((overrides: ReadonlyMap<string, LayoutPoint>) => {
    const nextPositions = new Map(positionsRef.current);
    for (const [id, pos] of overrides.entries()) {
      if (nextPositions.has(id)) {
        nextPositions.set(id, { x: pos.x, y: pos.y });
      }
    }
    const rects = buildRectsFromPositions(layoutItemsRef.current, nextPositions);
    const nextRoutes = routeGraphEdges({
      edges: batchEdgesRef.current,
      rects,
    });
    positionsRef.current = nextPositions;
    routedEdgesRef.current = nextRoutes;
    setPositions(nextPositions);
    setRoutedEdges(nextRoutes);
  }, []);

  const restoreFullPositions = useCallback((targetPositions: ReadonlyMap<string, LayoutPoint>) => {
    const nextPositions = new Map<string, PositionedGraphItem>();
    for (const item of layoutItemsRef.current) {
      const pos = targetPositions.get(item.id) ?? positionsRef.current.get(item.id);
      if (pos) {
        nextPositions.set(item.id, { x: pos.x, y: pos.y });
      }
    }
    const rects = buildRectsFromPositions(layoutItemsRef.current, nextPositions);
    const nextRoutes = routeGraphEdges({
      edges: batchEdgesRef.current,
      rects,
    });
    positionsRef.current = nextPositions;
    routedEdgesRef.current = nextRoutes;
    setPositions(nextPositions);
    setRoutedEdges(nextRoutes);
  }, []);

  const isAllDomainsView = !activeDomainId;
  const independentLayout = Boolean(personalView || collapsedDomains.length);
  const independentRef = useRef(independentLayout);
  independentRef.current = independentLayout;
  const isAllDomainsViewRef = useRef(isAllDomainsView);
  isAllDomainsViewRef.current = isAllDomainsView;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const layoutSave = useLayoutSave({
    scope,
    scopeKey,
    queryScope,
    graph,
    graphEtag,
    viewMode: scopedState.viewMode,
    allowSaveLayout: !isAllDomainsView && !personalView,
    verifiedChangeId: readMode === 'change' ? verifiedChangeId : null,
    visibleItemIdSet,
    resolveItemName,
    applyPositionOverrides,
    restoreFullPositions,
  });

  const getRestoredDirtyMovesRef = useRef(layoutSave.getRestoredDirtyMoves);
  getRestoredDirtyMovesRef.current = layoutSave.getRestoredDirtyMoves;
  const recordCardMoveRef = useRef(layoutSave.recordCardMove);
  recordCardMoveRef.current = layoutSave.recordCardMove;
  const beginRelayoutPreviewRef = useRef(layoutSave.beginRelayoutPreview);
  beginRelayoutPreviewRef.current = layoutSave.beginRelayoutPreview;

  // 新建关系仅补显刚选的两个端点，保留其余组的折叠状态和全局跨组开关。
  useEffect(() => {
    if (!pendingSelect || !graph || graphQuery.isFetching) {
      return;
    }
    if (graphQuery.dataUpdatedAt <= pendingSelect.minDataUpdatedAt) {
      return;
    }
    const created = pendingSelect.source === 'created';
    const target = findEdgeContainingLink(graph.edges, pendingSelect.linkId);
    const found = findEdgeContainingLink(visibleEdges, pendingSelect.linkId);
    if (target && !found && personalView && created) {
      openView(null);
      return;
    }
    if (target && collapsedDomains.length) {
      const { from, to } = target.link;
      const endpoints = graph.nodes.filter((node) => node.id === from || node.id === to);
      const kept = collapsedDomains.filter((id) => !endpoints.some((node) => node.domainId === id));
      if (kept.length !== collapsedDomains.length) {
        updateScoped({ collapsedDomainIds: kept });
        return;
      }
    }
    const foldedEndpoint = target && graph.groups.some((group) =>
      group.collapsed && (group.id === target.edge.from || group.id === target.edge.to)
    );
    const leaveLabel = scopedState.viewMode.kind === 'label' && (!target || (created && foldedEndpoint));
    const leaveFocus = scopedState.viewMode.kind === 'focus' && created && !target;
    if (leaveLabel || leaveFocus) {
      updateScoped({ viewMode: { kind: 'all' }, explicitAll: true });
      return;
    }
    if (found) {
      setSelection({
        kind: 'edge',
        id: found.edgeId,
        highlightLinkId: found.link.id,
      });
      setPendingSelect(null);
      return;
    }
    if (target && created) {
      const referenceIds = revealLinkEndpoints(
        target.link,
        visibleNodes,
        publicNodeIds,
        crossGroupNodeIds,
        scopedState.referenceIds,
      );
      if (referenceIds) {
        updateScoped({ referenceIds });
        return;
      }
    }
    if (created) {
      showToast({ title: '关系已保存，当前图中不可见，请在「链接类型」查看。', tone: 'info' });
    }
    setPendingSelect(null);
  }, [
    pendingSelect,
    graph,
    graphQuery.isFetching,
    graphQuery.dataUpdatedAt,
    visibleEdges,
    visibleNodes,
    personalView,
    openView,
    collapsedDomains,
    crossGroupNodeIds,
    publicNodeIds,
    scopedState.referenceIds,
    scopedState.viewMode.kind,
    showToast,
    updateScoped,
  ]);

  // 隐藏外域或切视图导致原选中项消失时清理选中
  useEffect(() => {
    if (!selection || !graph) {
      return;
    }
    if (selection.kind === 'node' && !visibleNodes.some((n) => n.id === selection.id)) {
      setSelection(null);
    } else if (selection.kind === 'group' && !visibleGroups.some((g) => g.id === selection.id)) {
      setSelection(null);
    } else if (
      selection.kind === 'edge' &&
      !visibleEdges.some((e) => buildGraphEdgeId(e) === selection.id)
    ) {
      setSelection(null);
    }
  }, [selection, graph, visibleNodes, visibleGroups, visibleEdges]);

  // 结构指纹：仅在拓扑、视图模式或作用域变化时更新布局；同视图增量新增卡片或连线时沿用既有位置不触发整图重排
  const layoutContextKey = useMemo(() => {
    if (!graph || shouldAutoFoldNow) {
      return '';
    }
    const modeSig =
      scopedState.viewMode.kind === 'label'
        ? `label:${scopedState.viewMode.label}`
        : scopedState.viewMode.kind === 'focus'
          ? `focus:${scopedState.viewMode.nodeId}`
          : 'all';
    const layer = personalView ? personalView.id + ':' + personalView.revision : collapsedDomains.join(',');
    return `${scopeKey}|${modeSig}|lk:${graph.labelKey}|pub:${scopedState.showPublicGroup}|xg:${scopedState.showCrossGroup}|layer:${layer}`;
  }, [
    graph,
    collapsedDomains,
    personalView,
    shouldAutoFoldNow,
    scopeKey,
    scopedState.viewMode,
    scopedState.showPublicGroup,
    scopedState.showCrossGroup,
  ]);

  const structureSignature = useMemo(() => {
    if (!layoutContextKey) {
      return '';
    }
    const nodeSig = layoutItems.map((item) => item.id).join(',');
    const edgeSig = batchEdges.map(({ id, anchor }) => anchor
      ? `${id}:${anchor.nodeId}:${anchor.side}:${anchor.ratio}` : id).join(',');
    return `${layoutContextKey}|n:${nodeSig}|e:${edgeSig}`;
  }, [layoutContextKey, layoutItems, batchEdges]);

  const layoutContextKeyRef = useRef(layoutContextKey);
  layoutContextKeyRef.current = layoutContextKey;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  const runLayout = useCallback(
    async (options: { forceRelayout: boolean; viewportAspectRatio?: number }) => {
      const currentGraph = graphRef.current;
      const items = layoutItemsRef.current;
      const edges = visibleEdgesRef.current;
      const descriptors = batchEdgesRef.current;
      const currentContextKey = layoutContextKeyRef.current;

      if (!currentGraph || items.length === 0) {
        lastLayoutContextKeyRef.current = '';
        positionsRef.current = new Map();
        routedEdgesRef.current = new Map();
        setPositions(new Map());
        setRoutedEdges(new Map());
        setIsLayouting(false);
        return;
      }

      const activeHint =
        pendingPlacementHintRef.current?.scopeKey === scopeKeyRef.current
          ? pendingPlacementHintRef.current?.hint ?? null
          : null;

      // 同视图下增量新增对象或连线：完整保留所有既有坐标与未保存拖动，仅对新增卡片计算无重叠落点
      if (
        !options.forceRelayout &&
        scopedState.viewMode.kind !== 'focus' &&
        currentContextKey &&
        lastLayoutContextKeyRef.current === currentContextKey &&
        positionsRef.current.size > 0
      ) {
        const incremental = resolveIncrementalPositions({
          items,
          existingPositions: positionsRef.current,
          targetHint: activeHint,
        });
        if (incremental.canApplyIncrementally) {
          layoutRunTokenRef.current += 1;
          if (activeHint && incremental.nextPositions.has(activeHint.targetId)) {
            pendingPlacementHintRef.current = null;
          }
          const placement = resolveExplicitPlacementToRecord({
            targetHint: activeHint,
            placedNewIds: incremental.placedNewIds,
            nextPositions: incremental.nextPositions,
            canSaveLayout: !isAllDomainsViewRef.current && currentGraph.canSave,
          });
          if (placement) {
            recordCardMoveRef.current(placement.id, placement.pos);
          }
          const rects = buildRectsFromPositions(items, incremental.nextPositions);
          const nextRoutes = routeGraphEdges({
            edges: descriptors,
            rects,
          });
          positionsRef.current = incremental.nextPositions;
          routedEdgesRef.current = nextRoutes;
          if (isAllDomainsViewRef.current && !independentRef.current) {
            setScopedTypeGraphState(scopeRef.current, {
              sessionPositions: incremental.nextPositions,
            });
          }
          setPositions(incremental.nextPositions);
          setRoutedEdges(nextRoutes);
          setIsLayouting(false);
          return;
        }
      }

      // 空图按点击位置放首卡，已有保存位置时交给正常布局恢复。
      const firstItem = items.length === 1 ? items[0] : undefined;
      if (
        !options.forceRelayout &&
        scopedState.viewMode.kind !== 'focus' &&
        positionsRef.current.size === 0 &&
        activeHint?.preferredPoint &&
        firstItem?.id === activeHint.targetId &&
        !currentGraph.positions.some((pos) => pos.id === activeHint.targetId)
      ) {
        layoutRunTokenRef.current += 1;
        const pos = computeNewNodePlacement({
          existingRects: [],
          nodeWidth: firstItem.width,
          nodeHeight: firstItem.height,
          preferredPoint: activeHint.preferredPoint,
          usableViewportBounds: activeHint.usableViewportBounds,
        });
        const initial = new Map([[activeHint.targetId, pos]]);
        pendingPlacementHintRef.current = null;
        positionsRef.current = initial;
        lastLayoutContextKeyRef.current = currentContextKey;
        setPositions(initial);
        setIsLayouting(false);
        recordCardMoveRef.current(activeHint.targetId, pos);
        return;
      }

      const previousSnapshot = options.forceRelayout
        ? new Map(positionsRef.current)
        : null;

      if (!layoutAdapterRef.current) {
        layoutAdapterRef.current = createElkLayoutAdapter();
      }

      const token = layoutRunTokenRef.current + 1;
      layoutRunTokenRef.current = token;
      setIsLayouting(true);

      const isFocus = scopedState.viewMode.kind === 'focus';
      const allDomainsMode = isAllDomainsViewRef.current;
      // 全部分组视图绝不叠加各单组后端坐标，仅在同会话内复用内存中的总图位置（整理布局时忽略）
      const allDomainsSessionPositions =
        allDomainsMode && !independentLayout && !options.forceRelayout && !isFocus
          ? getScopedTypeGraphState(scopeRef.current).sessionPositions
          : null;
      const effectiveSavedPositions = personalView && !isFocus
        ? personalView.positions
        : allDomainsMode
        ? allDomainsSessionPositions
          ? [...allDomainsSessionPositions.entries()].map(([id, pos]) => ({
              id,
              x: pos.x,
              y: pos.y,
            }))
          : []
        : currentGraph.positions;

      const clusterByDomain = allDomainsMode && !isFocus && !personalView;
      const result = await layoutAdapterRef.current.computeLayout({
        nodes: items,
        edges: clusterByDomain
          ? edges.map((edge, i) => ({ ...edge, anchor: descriptors[i]?.anchor }))
          : edges,
        mode: isFocus ? 'focus' : 'hierarchy',
        focusNodeId: isFocus ? scopedState.viewMode.nodeId : null,
        savedPositions: effectiveSavedPositions,
        forceRelayout: options.forceRelayout,
        viewportAspectRatio: options.viewportAspectRatio ?? 1.6,
        clusterByDomain,
      });

      if (layoutRunTokenRef.current !== token) {
        return;
      }

      const nextPositions = new Map(result.positions);

      // 非显式整理布局且非聚焦时，叠加单组同作用域/域/标签键下尚未保存的本地拖动位置
      if (
        !allDomainsMode &&
        !personalView &&
        !options.forceRelayout &&
        !isFocus &&
        currentGraph.canSave &&
        currentGraph.domainId &&
        currentGraph.labelKey
      ) {
        const restoredMoves = getRestoredDirtyMovesRef.current(
          currentGraph.domainId,
          currentGraph.labelKey,
        );
        for (const [id, pos] of restoredMoves.entries()) {
          if (nextPositions.has(id)) {
            nextPositions.set(id, { x: pos.x, y: pos.y });
          }
        }
      }

      if (allDomainsMode && !isFocus && !independentLayout) {
        setScopedTypeGraphState(scopeRef.current, { sessionPositions: nextPositions });
      }

      if (
        pendingPlacementHintRef.current &&
        pendingPlacementHintRef.current.scopeKey === scopeKeyRef.current &&
        nextPositions.has(pendingPlacementHintRef.current.hint.targetId)
      ) {
        pendingPlacementHintRef.current = null;
      }

      const rects = buildRectsFromPositions(items, nextPositions);
      const nextRoutes = routeGraphEdges({
        edges: descriptors,
        rects,
      });

      lastLayoutContextKeyRef.current = currentContextKey;
      positionsRef.current = nextPositions;
      routedEdgesRef.current = nextRoutes;
      setPositions(nextPositions);
      setRoutedEdges(nextRoutes);
      setLayoutVersion((v) => v + 1);
      if (options.forceRelayout) {
        setForceFitVersion((v) => v + 1);
      }
      setIsLayouting(false);

      if (options.forceRelayout && previousSnapshot) {
        beginRelayoutPreviewRef.current(result.direction, previousSnapshot);
      }
    },
    [scopedState.viewMode, independentLayout, personalView],
  );

  useEffect(() => {
    if (!structureSignature) {
      layoutRunTokenRef.current += 1;
      lastLayoutContextKeyRef.current = '';
      positionsRef.current = new Map();
      routedEdgesRef.current = new Map();
      setPositions(new Map());
      setRoutedEdges(new Map());
      setIsLayouting(false);
      return;
    }
    void runLayout({ forceRelayout: false });
  }, [structureSignature, runLayout]);

  // 新建对象类型刷新落图：自动解除折叠/标签过滤/聚焦/隐藏外域遮蔽，待坐标就绪后选中新卡片
  useEffect(() => {
    if (!pendingCreatedObject || pendingCreatedObject.scopeKey !== scopeKey) {
      return;
    }
    if (!graph || graphQuery.isFetching) {
      return;
    }
    if (graphQuery.dataUpdatedAt <= pendingCreatedObject.minDataUpdatedAt) {
      return;
    }

    const inVisibleNodes = visibleNodes.some((n) => n.id === pendingCreatedObject.objectId);
    if (inVisibleNodes) {
      if (!positions.has(pendingCreatedObject.objectId)) {
        return;
      }
      setSelection({ kind: 'node', id: pendingCreatedObject.objectId });
      setPendingCreatedObject(null);
      return;
    }

    const inGraphNodes = graph.nodes.some((n) => n.id === pendingCreatedObject.objectId);
    if (inGraphNodes) {
      // 若新建的是公共对象且用户当前手动隐藏了公共分组，不自动扩出跨组外组，仅结束等待
      pendingPlacementHintRef.current = null;
      setPendingCreatedObject(null);
      return;
    }

    if (scopedState.viewMode.kind === 'focus') {
      pendingPlacementHintRef.current = null;
      setPendingCreatedObject((prev) =>
        prev
          ? {
              ...prev,
              minDataUpdatedAt: graphQuery.dataUpdatedAt,
              recoveryStage: prev.recoveryStage + 1,
            }
          : null,
      );
      updateScoped({ viewMode: { kind: 'all' }, explicitAll: true });
      return;
    }

    if (scopedState.viewMode.kind === 'label' && pendingCreatedObject.recoveryStage < 2) {
      pendingPlacementHintRef.current = null;
      const targetLabel = pendingCreatedObject.primaryLabel ?? '';
      const canSwitchToLabel =
        pendingCreatedObject.recoveryStage === 0 &&
        targetLabel !== scopedState.viewMode.label &&
        graph.groups.some((group) => group.label === targetLabel);

      setPendingCreatedObject((prev) =>
        prev
          ? {
              ...prev,
              minDataUpdatedAt: graphQuery.dataUpdatedAt,
              recoveryStage: prev.recoveryStage + 1,
            }
          : null,
      );
      if (canSwitchToLabel) {
        updateScoped({ viewMode: { kind: 'label', label: targetLabel }, explicitAll: false });
      } else {
        updateScoped({ viewMode: { kind: 'all' }, explicitAll: true });
      }
      return;
    }

    // 兜底：若目标对象在当前全量视图仍不可见（如并发撤权），停止等待避免循环
    pendingPlacementHintRef.current = null;
    setPendingCreatedObject(null);
  }, [
    pendingCreatedObject,
    scopeKey,
    graph,
    graphQuery.isFetching,
    graphQuery.dataUpdatedAt,
    visibleNodes,
    positions,
    scopedState.viewMode,
    updateScoped,
  ]);

  const handleNodeDrag = useCallback(
    (nodeId: string, pos: PositionedGraphItem) => {
      const nextPositions = new Map(positionsRef.current);
      nextPositions.set(nodeId, pos);
      positionsRef.current = nextPositions;

      const incidentIds = incidentEdgesByNode.get(nodeId) ?? new Set<string>();
      const rects = buildRectsFromPositions(layoutItemsRef.current, nextPositions);
      const nextRoutes = routeGraphEdges({
        edges: batchEdgesRef.current,
        rects,
        previousRoutes: routedEdgesRef.current,
        onlyEdgeIds: incidentIds,
      });

      routedEdgesRef.current = nextRoutes;
      setPositions(nextPositions);
      setRoutedEdges(nextRoutes);
    },
    [incidentEdgesByNode],
  );

  const handleNodeDragStop = useCallback((nodeId: string, pos: PositionedGraphItem) => {
    const rounded = { x: Math.round(pos.x), y: Math.round(pos.y) };
    const nextPositions = new Map(positionsRef.current);
    nextPositions.set(nodeId, rounded);
    positionsRef.current = nextPositions;

    const rects = buildRectsFromPositions(layoutItemsRef.current, nextPositions);
    const nextRoutes = routeGraphEdges({
      edges: batchEdgesRef.current,
      rects,
      previousRoutes: routedEdgesRef.current,
    });

    routedEdgesRef.current = nextRoutes;
    setPositions(nextPositions);
    setRoutedEdges(nextRoutes);
    if (independentRef.current) return;
    if (isAllDomainsViewRef.current) {
      setScopedTypeGraphState(scopeRef.current, { sessionPositions: nextPositions });
      return;
    }
    const graph = graphRef.current;
    if (graph?.nodes.some((n) => n.id === nodeId) || graph?.groups.some((g) => g.id === nodeId)) {
      recordCardMoveRef.current(nodeId, rounded);
    }
  }, []);

  const selectLabelView = useCallback(
    (label: string | null) => {
      setSelection(null);
      if (label === null) {
        updateScoped({ viewMode: { kind: 'all' }, explicitAll: true });
      } else {
        updateScoped({ viewMode: { kind: 'label', label }, explicitAll: false });
      }
    },
    [updateScoped],
  );

  const enterFocusMode = useCallback(
    (nodeId: string) => {
      setPathQueryOpen(false);
      setPathStartId(null);
      setPathEndId(null);
      updateScoped({ viewMode: { kind: 'focus', nodeId } });
      setForceFitVersion((v) => v + 1);
      setSelection({ kind: 'node', id: nodeId });
    },
    [updateScoped],
  );

  const exitFocusMode = useCallback(() => {
    setSelection(null);
    updateScoped({ viewMode: { kind: 'all' } });
  }, [updateScoped]);

  const toggleShowPublicGroup = useCallback(() => {
    updateScoped({
      showPublicGroup: !scopedState.showPublicGroup,
      referenceIds: scopedState.referenceIds.filter((id) => !publicNodeIds.has(id)),
    });
  }, [scopedState.showPublicGroup, scopedState.referenceIds, publicNodeIds, updateScoped]);

  const toggleShowCrossGroup = useCallback(() => {
    updateScoped({
      showCrossGroup: !scopedState.showCrossGroup,
      referenceIds: scopedState.referenceIds.filter((id) => !crossGroupNodeIds.has(id)),
    });
  }, [scopedState.showCrossGroup, scopedState.referenceIds, crossGroupNodeIds, updateScoped]);

  const setSearchText = useCallback(
    (text: string) => {
      updateScoped({ searchText: text });
    },
    [updateScoped],
  );

  const setViewport = useCallback(
    (nextViewport: GraphViewportState) => {
      if (
        !Number.isFinite(nextViewport.x) ||
        !Number.isFinite(nextViewport.y) ||
        !Number.isFinite(nextViewport.zoom)
      ) {
        return;
      }
      const rounded: GraphViewportState = {
        x: Math.round(nextViewport.x * 100) / 100,
        y: Math.round(nextViewport.y * 100) / 100,
        zoom: Math.round(nextViewport.zoom * 10000) / 10000,
        userAdjusted: Boolean(nextViewport.userAdjusted),
      };
      if (!independentRef.current) setScopedTypeGraphState(scope, { viewport: rounded });
    },
    [scope],
  );

  const relayout = useCallback(
    (viewportAspectRatio: number) => {
      void runLayout({ forceRelayout: true, viewportAspectRatio });
    },
    [runLayout],
  );

  const adoptRelayout = useCallback(() => {
    layoutSave.adoptRelayout(positionsRef.current);
  }, [layoutSave]);

  const revertRelayout = useCallback(() => {
    layoutSave.revertRelayout();
  }, [layoutSave]);

  // ── 可见两点路径查询 ──

  const openPathQuery = useCallback((defaultStartId?: string | null) => {
    setPathQueryOpen(true);
    if (defaultStartId) {
      setPathStartId((prev) => prev ?? defaultStartId);
    }
  }, []);

  const closePathQuery = useCallback(() => {
    setPathQueryOpen(false);
    setPathStartId(null);
    setPathEndId(null);
  }, []);

  const setPathEndpoints = useCallback((startId: string | null, endId: string | null) => {
    setPathStartId(startId);
    setPathEndId(endId);
  }, []);

  const expandAllForPathQuery = useCallback(() => {
    updateScoped({ viewMode: { kind: 'all' }, explicitAll: true, collapsedDomainIds: [] });
  }, [updateScoped]);

  const pathResult = useMemo<PathQueryResult | null>(() => {
    if (!pathQueryOpen || !pathStartId || !pathEndId) {
      return null;
    }
    return findShortestVisiblePaths({
      startNodeId: pathStartId,
      endNodeId: pathEndId,
      visibleNodes,
      visibleGroups,
      visibleEdges,
    });
  }, [pathEndId, pathQueryOpen, pathStartId, visibleEdges, visibleGroups, visibleNodes]);

  const refreshAfterLinkCreated = useCallback(
    (linkId: string, committedChangeId: string) => {
      setPendingSelect({
        linkId,
        minDataUpdatedAt: graphQuery.dataUpdatedAt,
        source: 'created',
      });
      void invalidateTypeGraphQueries(queryClient, queryScope, committedChangeId);
    },
    [graphQuery.dataUpdatedAt, queryClient, queryScope],
  );

  const refreshAfterDefinitionChanged = useCallback(
    (committedChangeId: string) => {
      setSelection(null);
      void invalidateTypeGraphQueries(queryClient, queryScope, committedChangeId);
    },
    [queryClient, queryScope],
  );

  const refreshAfterObjectCreated = useCallback(
    (hint: CreatedObjectGraphHint) => {
      setChosenView(null);
      if (isAllDomainsViewRef.current) updateScoped({ collapsedDomainIds: [] });
      const viewMode = scopedState.viewMode;
      const targetLabel = hint.primaryLabel ?? '';
      const changeGroup = viewMode.kind === 'label' && viewMode.label !== targetLabel;
      const switchView = viewMode.kind === 'focus' || changeGroup;

      // 右击落点只属于原视图。切换分组后使用目标分组自己的布局。
      pendingPlacementHintRef.current = switchView || independentRef.current
        ? null
        : {
            scopeKey,
            hint: {
              targetId: hint.objectId,
              preferredPoint: hint.preferredWorldPos,
              usableViewportBounds: hint.viewportBounds,
            },
          };
      setPendingCreatedObject({
        objectId: hint.objectId,
        domainId: hint.domainId,
        primaryLabel: hint.primaryLabel,
        scopeKey,
        minDataUpdatedAt: switchView ? 0 : graphQuery.dataUpdatedAt,
        recoveryStage: 0,
      });

      // 切换查询键会自动读取目标图，旧图只需失效。
      void invalidateTypeGraphQueries(
        queryClient,
        queryScope,
        hint.changeId,
        switchView ? 'none' : 'active',
      );
      if (switchView) {
        const knownGroup = changeGroup && graphRef.current?.groups.some((g) => g.label === targetLabel);
        selectLabelView(knownGroup ? targetLabel : null);
      }
    },
    [graphQuery.dataUpdatedAt, queryClient, queryScope, scopeKey, scopedState.viewMode, selectLabelView, updateScoped],
  );

  const refetchGraph = graphQuery.refetch;
  const refetch = useCallback(() => refetchGraph(), [refetchGraph]);

  return {
    scope,
    scopeKey,
    effectiveDomainId,
    verifiedChangeId,
    readMode,
    blockedState,
    graph,
    isLoading:
      readMode !== 'disabled' &&
      (graphQuery.isPending || shouldAutoFoldNow || (isCancelledOrStale && graphQuery.isFetching)),
    isFetching: readMode !== 'disabled' && graphQuery.isFetching,
    isLayouting,
    readError,
    viewMode: scopedState.viewMode,
    showPublicGroup: scopedState.showPublicGroup,
    showCrossGroup: scopedState.showCrossGroup,
    referenceIds: scopedState.referenceIds,
    referenceNode,
    removeReference,
    collapsedDomains,
    toggleDomain,
    foldDomains,
    personalView,
    openView,
    searchText: scopedState.searchText,
    viewport: independentLayout ? null : scopedState.viewport,
    visibleNodes,
    visibleGroups,
    visibleEdges,
    allGroups,
    publicNodeCount: publicNodeIds.size,
    crossGroupNodeCount: crossGroupNodeIds.size,
    nodeReferenceKinds,
    draftNodeCount,
    collapsedGroupCount: visibleGroups.length,
    positions,
    routedEdges,
    layoutVersion,
    forceFitVersion,
    selection,
    setSelection,
    selectLabelView,
    enterFocusMode,
    exitFocusMode,
    toggleShowPublicGroup,
    toggleShowCrossGroup,
    setSearchText,
    setViewport,
    handleNodeDrag,
    handleNodeDragStop,
    relayout,
    adoptRelayout,
    revertRelayout,
    layoutSave,
    pathQueryOpen,
    pathStartId,
    pathEndId,
    pathResult,
    openPathQuery,
    closePathQuery,
    setPathEndpoints,
    expandAllForPathQuery,
    refreshAfterLinkCreated,
    refreshAfterObjectCreated,
    refreshAfterDefinitionChanged,
    refetch,
  };
}
