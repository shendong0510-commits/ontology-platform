// 类型图画布适配器：封装 @xyflow/react 实例、拖线建链、布局保存条、路径查询浮层、围绕当前选择缩放与检查栏避让。
import {
  Background,
  BackgroundVariant,
  type Connection,
  type ConnectionLineComponentProps,
  ConnectionMode,
  type OnConnectStart,
  type EdgeTypes,
  type FitViewOptions,
  type NodeTypes,
  type OnNodesChange,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { normalizeObjectCountValue } from '../../../shared/api/objectCounts';
import type { SessionDomain } from '../../../shared/api/requests';
import type { DefinitionHit, GraphEdge, GraphGroup } from '../../../shared/api/typeGraph';
import { domainColor } from '../../../shared/domainColor';
import {
  Button,
  cx,
  type InspectorLayoutMetrics,
  Select,
  type SelectOption,
} from '../../../shared/ui';
import {
  borderAnchor,
  borderPoint,
  endpoints,
  type BorderAnchor,
  type RoutedEdgePath,
} from '../geometry/edgeRouting';
import type { UseLayoutSaveResult } from '../hooks/useLayoutSave';
import type { PositionedGraphItem } from '../hooks/useTypeGraph';
import {
  type ActiveEdgeMarkerInput,
  ALL_LABELS_VIEW_VALUE,
  buildGraphEdgeId,
  type CanvasBoundsRect,
  computeHighlightSets,
  computeViewportPanForInspector,
  computeViewportRecoveryForManualView,
  computeZoomAroundAnchor,
  decodeLabelOptionValue,
  encodeLabelOptionValue,
  formatGroupDisplayName,
  type GraphConnectExtension,
  type GraphSelection,
  GROUP_NODE_HEIGHT,
  GROUP_NODE_WIDTH,
  isViewportReasonableForBounds,
  OBJECT_NODE_HEIGHT,
  OBJECT_NODE_WIDTH,
  resolveEdgeEndpointMarkers,
  resolveVisibleEndpointMarkerEdges,
  type SimpleCardBox,
  type TypeGraphNodeReferenceKind,
  type TypeGraphViewMode,
} from '../model/graphModel';
import type { PathQueryResult } from '../model/graphPathfinding';
import type { GraphViewportState } from '../model/typeGraphStore';
import { CanvasCreateMenu, useCanvasCreateMenu } from './CanvasCreateMenu';
import { GraphObjectSearch } from './GraphObjectSearch';
import styles from '../TypeGraphPage.module.css';
import {
  type GroupFlowNode,
  GroupNodeCard,
  type ObjectFlowNode,
  ObjectNodeCard,
  type TypeGraphFlowNode,
} from './GraphNodes';
import { PathQueryPopover } from './PathQueryPopover';
import { type TypeGraphFlowEdge, GraphLinkEdge } from './GraphLinkEdge';

const NODE_TYPES: NodeTypes = {
  objectNode: ObjectNodeCard,
  groupNode: GroupNodeCard,
};

const EDGE_TYPES: EdgeTypes = {
  graphLink: GraphLinkEdge,
};

const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2;
const COMPACT_ZOOM_THRESHOLD = 0.62;
const FIT_VIEW_PADDING: FitViewOptions['padding'] = {
  top: '84px',
  bottom: '76px',
  left: '72px',
  right: '72px',
};

export interface GraphCanvasProps {
  readonly scopeKey: string;
  readonly activeDomainId: string | null;
  readonly verifiedChangeId: string | null;
  readonly privateView?: boolean;
  readonly viewControls?: ReactNode;
  readonly activeDomainName: string;
  readonly activeDomainColor: string;
  readonly domains: readonly SessionDomain[];
  readonly domainNames: ReadonlyMap<string, string>;
  readonly visibleNodes: readonly DefinitionHit[];
  readonly allNodes?: readonly DefinitionHit[];
  readonly visibleGroups: readonly GraphGroup[];
  readonly visibleEdges: readonly GraphEdge[];
  readonly allGroups: readonly GraphGroup[];
  readonly publicNodeCount: number;
  readonly crossGroupNodeCount: number;
  readonly nodeReferenceKinds: ReadonlyMap<string, TypeGraphNodeReferenceKind>;
  readonly draftNodeCount: number;
  readonly collapsedGroupCount: number;
  readonly viewMode: TypeGraphViewMode;
  readonly showPublicGroup: boolean;
  readonly showCrossGroup: boolean;
  readonly searchText: string;
  readonly savedViewport: GraphViewportState | null;
  readonly isLayouting: boolean;
  readonly isFetching: boolean;
  readonly positions: ReadonlyMap<string, PositionedGraphItem>;
  readonly routedEdges: ReadonlyMap<string, RoutedEdgePath>;
  readonly layoutVersion: number;
  readonly forceFitVersion: number;
  readonly selection: GraphSelection | null;
  readonly inspectorMetrics: InspectorLayoutMetrics | null;
  /** 可选节点连线交互开关，仅对具备建模写权限成员启用。 */
  readonly connectExtension?: GraphConnectExtension;
  /** 是否允许从空白画布右键原地新建对象类型（严格按可写域与建单/可写单权限控制）。 */
  readonly canCreateObjects?: boolean;
  /** 空白画布右键发起原地新建对象类型，传入右键世界坐标与当前可用可视区。 */
  readonly onRequestCreateObjectAt?: (
    mode: 'from-table' | 'manual',
    worldPos: PositionedGraphItem,
    viewportBounds: CanvasBoundsRect | null,
  ) => void;
  /** 向外暴露读取当前可用可视区世界坐标的方法，供顶栏新建时选择当前可视空位。 */
  readonly usableViewportBoundsGetterRef?: MutableRefObject<
    (() => CanvasBoundsRect | null) | null
  >;
  readonly layoutSave: UseLayoutSaveResult;
  readonly pathQueryOpen: boolean;
  readonly pathStartId: string | null;
  readonly pathEndId: string | null;
  readonly pathResult: PathQueryResult | null;
  readonly onOpenPathQuery: (defaultStartId?: string | null) => void;
  readonly onClosePathQuery: () => void;
  readonly onChangePathEndpoints: (startId: string | null, endId: string | null) => void;
  readonly onExpandAllForPath: () => void;
  readonly onSelectionChange: (next: GraphSelection | null) => void;
  readonly onReferenceNode: (node: DefinitionHit) => void;
  readonly onExpandDomain: (domainId: string) => void;
  readonly onSelectLabelView: (label: string | null) => void;
  readonly onExitFocus: () => void;
  readonly onToggleShowPublicGroup: () => void;
  readonly onToggleShowCrossGroup: () => void;
  readonly onSearchTextChange: (text: string) => void;
  readonly onViewportChange: (viewport: GraphViewportState) => void;
  readonly onNodeDrag: (nodeId: string, pos: PositionedGraphItem) => void;
  readonly onNodeDragStop: (nodeId: string, pos: PositionedGraphItem) => void;
  readonly onRelayout: (viewportAspectRatio: number) => void;
  readonly onAdoptRelayout: () => void;
  readonly onRevertRelayout: () => void;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function computeBoundsFromMap(
  ids: Iterable<string>,
  posMap: ReadonlyMap<string, PositionedGraphItem>,
): CanvasBoundsRect | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const id of ids) {
    const pos = posMap.get(id);
    if (!pos) {
      continue;
    }
    if (pos.x < minX) minX = pos.x;
    if (pos.y < minY) minY = pos.y;
    if (pos.x + OBJECT_NODE_WIDTH > maxX) maxX = pos.x + OBJECT_NODE_WIDTH;
    if (pos.y + OBJECT_NODE_HEIGHT > maxY) maxY = pos.y + OBJECT_NODE_HEIGHT;
  }
  if (!Number.isFinite(minX)) {
    return null;
  }
  return { minX, minY, maxX, maxY };
}

function GraphCanvasInner({
  scopeKey,
  activeDomainId,
  verifiedChangeId,
  privateView = false,
  viewControls,
  activeDomainName,
  activeDomainColor,
  domains,
  domainNames,
  visibleNodes,
  allNodes,
  visibleGroups,
  visibleEdges,
  allGroups,
  publicNodeCount,
  crossGroupNodeCount,
  nodeReferenceKinds,
  draftNodeCount,
  collapsedGroupCount,
  viewMode,
  showPublicGroup,
  showCrossGroup,
  searchText,
  savedViewport,
  isLayouting,
  isFetching,
  positions,
  routedEdges,
  layoutVersion,
  forceFitVersion,
  selection,
  inspectorMetrics,
  connectExtension,
  canCreateObjects = false,
  onRequestCreateObjectAt,
  usableViewportBoundsGetterRef,
  layoutSave,
  pathQueryOpen,
  pathStartId,
  pathEndId,
  pathResult,
  onOpenPathQuery,
  onClosePathQuery,
  onChangePathEndpoints,
  onExpandAllForPath,
  onSelectionChange,
  onReferenceNode,
  onExpandDomain,
  onSelectLabelView,
  onExitFocus,
  onToggleShowPublicGroup,
  onToggleShowCrossGroup,
  onSearchTextChange,
  onViewportChange,
  onNodeDrag,
  onNodeDragStop,
  onRelayout,
  onAdoptRelayout,
  onRevertRelayout,
}: GraphCanvasProps): ReactElement {
  const reactFlow = useReactFlow<TypeGraphFlowNode, TypeGraphFlowEdge>();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [zoomPercent, setZoomPercent] = useState(100);
  const [compactZoom, setCompactZoom] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const handleSearchOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen && pathQueryOpen) onClosePathQuery();
    setSearchOpen(nextOpen);
  }, [onClosePathQuery, pathQueryOpen]);

  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const pendingLocate = useRef<string | null>(null);
  const savedViewportRef = useRef(savedViewport);
  savedViewportRef.current = savedViewport;
  const canvasSizeRef = useRef(canvasSize);
  canvasSizeRef.current = canvasSize;
  const inspectorMetricsRef = useRef(inspectorMetrics);
  inspectorMetricsRef.current = inspectorMetrics;
  const onViewportChangeRef = useRef(onViewportChange);
  onViewportChangeRef.current = onViewportChange;
  const userAdjustedRef = useRef<boolean>(Boolean(savedViewport?.userAdjusted));
  const programmaticMoveRef = useRef(false);
  const lastViewportAdaptSigRef = useRef('');

  const buildFitViewPadding = useCallback(
    (metrics: InspectorLayoutMetrics | null): FitViewOptions['padding'] => {
      const inspectorOccluded =
        metrics?.open && metrics.effectiveMode === 'overlay'
          ? Math.round(metrics.occludedRect.width)
          : 0;
      if (inspectorOccluded <= 0) {
        return FIT_VIEW_PADDING;
      }
      const rightPadding: `${number}px` = `${72 + inspectorOccluded}px`;
      return {
        top: '84px',
        bottom: '76px',
        left: '72px',
        right: rightPadding,
      };
    },
    [],
  );

  const syncViewportReadout = useCallback(
    (persist = true, nextUserAdjusted?: boolean) => {
      if (nextUserAdjusted !== undefined) {
        userAdjustedRef.current = nextUserAdjusted;
      }
      const vp = reactFlow.getViewport();
      setZoomPercent(Math.round(vp.zoom * 100));
      const nextCompact = vp.zoom < COMPACT_ZOOM_THRESHOLD;
      setCompactZoom((prev) => (prev === nextCompact ? prev : nextCompact));
      if (persist) {
        onViewportChangeRef.current({
          x: vp.x,
          y: vp.y,
          zoom: vp.zoom,
          userAdjusted: userAdjustedRef.current,
        });
      }
    },
    [reactFlow],
  );

  // 切换作用域时仅关闭展开的搜索下拉与平移去重记录，不清空各组独立保存的搜索输入
  useEffect(() => {
    setSearchOpen(false);
    pendingLocate.current = null;
    userAdjustedRef.current = Boolean(savedViewportRef.current?.userAdjusted);
    lastPanSigRef.current = '';
    lastPathFrameSigRef.current = '';
    lastViewportAdaptSigRef.current = '';
  }, [scopeKey]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      return;
    }
    const update = (): void => {
      const box = el.getBoundingClientRect();
      const width = Math.round(box.width);
      const height = Math.round(box.height);
      setCanvasSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const selectionHighlight = useMemo(
    () => computeHighlightSets(selection, visibleEdges),
    [selection, visibleEdges],
  );

  // 路径查询命中时优先高亮最短关系链，未命中或关闭时沿用当前选中高亮
  const effectiveHighlight = useMemo(() => {
    if (pathResult?.found) {
      return {
        activeNodeIds: pathResult.highlightNodeIds,
        activeEdgeIds: pathResult.highlightEdgeIds,
        hasSelection: true,
      };
    }
    return selectionHighlight;
  }, [pathResult, selectionHighlight]);

  const handleSelectEdgeById = useCallback(
    (edgeId: string, highlightLinkId?: string | null) => {
      onSelectionChange({ kind: 'edge', id: edgeId, highlightLinkId });
    },
    [onSelectionChange],
  );

  const handleExpandGroup = useCallback(
    (key: string) => {
      if (!activeDomainId && key.startsWith('domain:')) {
        onExpandDomain(key.slice('domain:'.length));
      } else {
        onSelectLabelView(key);
      }
    },
    [activeDomainId, onExpandDomain, onSelectLabelView],
  );

  const connectEnabled = Boolean(connectExtension?.enabled);
  const focusCenterId = viewMode.kind === 'focus' ? viewMode.nodeId : null;

  const objectNodeIdSet = useMemo(
    () => new Set(visibleNodes.map((node) => node.id)),
    [visibleNodes],
  );

  const [startAnchor, setStartAnchor] = useState<BorderAnchor>();
  const handleConnectStart = useCallback<OnConnectStart>((event, { nodeId }) => {
    const node = nodeId ? reactFlow.getInternalNode(nodeId) : undefined;
    const pointer = 'touches' in event ? event.touches[0] : event;
    if (!node || !pointer) return;
    const point = reactFlow.screenToFlowPosition({ x: pointer.clientX, y: pointer.clientY });
    setStartAnchor(borderAnchor({
      id: node.id, ...node.internals.positionAbsolute, width: OBJECT_NODE_WIDTH, height: OBJECT_NODE_HEIGHT,
    }, point));
  }, [reactFlow]);

  const connectionPreview = useCallback(({
    fromNode, toNode, toX, toY, connectionStatus,
  }: ConnectionLineComponentProps<TypeGraphFlowNode>) => {
    if (!startAnchor || startAnchor.nodeId !== fromNode.id) return null;
    const size = { width: OBJECT_NODE_WIDTH, height: OBJECT_NODE_HEIGHT };
    const a = { id: fromNode.id, ...fromNode.internals.positionAbsolute, ...size };
    let start = borderPoint(a, startAnchor);
    let end = { x: toX, y: toY };
    if (toNode && connectionStatus === 'valid' && toNode.id !== fromNode.id) {
      const b = { id: toNode.id, ...toNode.internals.positionAbsolute, ...size };
      const ends = endpoints(a, b, startAnchor);
      start = borderPoint(a, ends.start);
      end = borderPoint(b, ends.end);
    }
    return (
      <path
        className="react-flow__connection-path"
        data-testid="graph-connect-preview"
        d={`M ${start.x} ${start.y} L ${end.x} ${end.y}`}
        fill="none"
      />
    );
  }, [startAnchor]);

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (!connectEnabled || !connectExtension?.onConnectNodes) {
        return;
      }
      const { source, target } = connection;
      if (!source || !target) {
        return;
      }
      // 仅允许在已展开对象节点间建立关系（支持自环），禁止拖向折叠分组
      if (!objectNodeIdSet.has(source) || !objectNodeIdSet.has(target)) {
        return;
      }
      connectExtension.onConnectNodes(source, target, startAnchor);
    },
    [connectEnabled, connectExtension, objectNodeIdSet, startAnchor],
  );

  const domainsById = useMemo(() => {
    const map = new Map<string, SessionDomain>();
    for (const domain of domains) {
      map.set(domain.id, domain);
    }
    return map;
  }, [domains]);

  // 稳定节点引用缓存：拖动单个节点时未变动卡片保持完全相同的对象引用，避免整图重绘
  const nodeCacheRef = useRef<Map<string, TypeGraphFlowNode>>(new Map());
  const flowNodes = useMemo<TypeGraphFlowNode[]>(() => {
    const prevCache = nodeCacheRef.current;
    const nextCache = new Map<string, TypeGraphFlowNode>();
    const list: TypeGraphFlowNode[] = [];

    for (const node of visibleNodes) {
      const pos = positions.get(node.id);
      if (!pos) {
        continue;
      }
      const isSelected = selection?.kind === 'node' && selection.id === node.id;
      const isHighlighted =
        effectiveHighlight.hasSelection && effectiveHighlight.activeNodeIds.has(node.id);
      const isDimmed =
        effectiveHighlight.hasSelection && !effectiveHighlight.activeNodeIds.has(node.id);
      const isExternal = Boolean(activeDomainId && node.domainId !== activeDomainId);
      const isDraft = typeof node.revision === 'number';
      const isFocusCenter = focusCenterId === node.id;
      const isModelingView = Boolean(node.model);
      const apiName = isModelingView && node.apiName ? node.apiName : null;
      const domainTarget = domainsById.get(node.domainId);
      const rawDomainName = domainTarget?.name ?? domainNames.get(node.domainId) ?? null;
      const isPublicDomain = Boolean(domainTarget?.isPublic);
      const domainName =
        rawDomainName && isPublicDomain && !rawDomainName.includes('公共')
          ? `${rawDomainName}（公共）`
          : rawDomainName;
      const resolvedDomainColor = domainColor(domainTarget);
      const referenceKind =
        nodeReferenceKinds.get(node.id) ??
        (isPublicDomain ? 'public' : isExternal ? 'cross-group' : 'own');
      const showDomainName = !activeDomainId || isExternal;
      const primaryLabel = node.labels?.primary?.trim() || null;
      const nodeCanConnect =
        connectEnabled &&
        (connectExtension?.canConnectNode ? connectExtension.canConnectNode(node) : isModelingView);
      const count = isDraft ? undefined : normalizeObjectCountValue(node.count);

      const prev = prevCache.get(node.id);
      if (
        prev &&
        prev.type === 'objectNode' &&
        prev.position.x === pos.x &&
        prev.position.y === pos.y &&
        Boolean(prev.selected) === isSelected &&
        prev.data.domainId === node.domainId &&
        prev.data.name === node.name &&
        prev.data.apiName === apiName &&
        prev.data.isModelingView === isModelingView &&
        prev.data.domainName === domainName &&
        prev.data.domainColor === resolvedDomainColor &&
        prev.data.icon === node.icon &&
        prev.data.colorHue === node.colorHue &&
        prev.data.domainIcon === domainTarget?.icon &&
        prev.data.isPublicDomain === isPublicDomain &&
        prev.data.referenceKind === referenceKind &&
        prev.data.showDomainName === showDomainName &&
        prev.data.primaryLabel === primaryLabel &&
        prev.data.count === count &&
        prev.data.isExternal === isExternal &&
        prev.data.isDraft === isDraft &&
        prev.data.isFocusCenter === isFocusCenter &&
        prev.data.isHighlighted === isHighlighted &&
        prev.data.isDimmed === isDimmed &&
        prev.data.compactZoom === compactZoom &&
        prev.data.connectEnabled === nodeCanConnect
      ) {
        nextCache.set(node.id, prev);
        list.push(prev);
        continue;
      }

      const nextNode: ObjectFlowNode = {
        id: node.id,
        type: 'objectNode',
        position: { x: pos.x, y: pos.y },
        selected: isSelected,
        width: OBJECT_NODE_WIDTH,
        height: OBJECT_NODE_HEIGHT,
        initialWidth: OBJECT_NODE_WIDTH,
        initialHeight: OBJECT_NODE_HEIGHT,
        measured: { width: OBJECT_NODE_WIDTH, height: OBJECT_NODE_HEIGHT },
        draggable: true,
        selectable: true,
        connectable: nodeCanConnect,
        ariaLabel: domainName ? `${node.name}，所属分组 ${domainName}` : node.name,
        data: {
          nodeId: node.id,
          domainId: node.domainId,
          name: node.name,
          apiName,
          isModelingView,
          domainName,
          domainColor: resolvedDomainColor,
          domainIcon: domainTarget?.icon,
          icon: node.icon,
          colorHue: node.colorHue,
          isPublicDomain,
          referenceKind,
          showDomainName,
          primaryLabel,
          count,
          isExternal,
          isDraft,
          isFocusCenter,
          isHighlighted,
          isDimmed,
          compactZoom,
          connectEnabled: nodeCanConnect,
        },
      };
      nextCache.set(node.id, nextNode);
      list.push(nextNode);
    }

    for (const group of visibleGroups) {
      const pos = positions.get(group.id);
      if (!pos) {
        continue;
      }
      const isSelected = selection?.kind === 'group' && selection.id === group.id;
      const isHighlighted =
        effectiveHighlight.hasSelection && effectiveHighlight.activeNodeIds.has(group.id);
      const isDimmed =
        effectiveHighlight.hasSelection && !effectiveHighlight.activeNodeIds.has(group.id);
      const displayName = formatGroupDisplayName(group.label);
      const isDomain = group.id.startsWith('domain:');
      const groupColor = isDomain ? domainColor(domainsById.get(group.domainId)) : undefined;

      const prev = prevCache.get(group.id);
      if (
        prev &&
        prev.type === 'groupNode' &&
        prev.position.x === pos.x &&
        prev.position.y === pos.y &&
        Boolean(prev.selected) === isSelected &&
        prev.data.displayName === displayName &&
        prev.data.domainColor === groupColor &&
        prev.data.memberCount === group.memberCount &&
        prev.data.isHighlighted === isHighlighted &&
        prev.data.isDimmed === isDimmed &&
        prev.data.compactZoom === compactZoom &&
        prev.data.onExpandGroup === handleExpandGroup
      ) {
        nextCache.set(group.id, prev);
        list.push(prev);
        continue;
      }

      const nextGroup: GroupFlowNode = {
        id: group.id,
        type: 'groupNode',
        position: { x: pos.x, y: pos.y },
        selected: isSelected,
        width: GROUP_NODE_WIDTH,
        height: GROUP_NODE_HEIGHT,
        initialWidth: GROUP_NODE_WIDTH,
        initialHeight: GROUP_NODE_HEIGHT,
        measured: { width: GROUP_NODE_WIDTH, height: GROUP_NODE_HEIGHT },
        draggable: true,
        selectable: true,
        connectable: false,
        ariaLabel: `${displayName}，${group.memberCount} 个对象类型`,
        data: {
          groupId: group.id,
          groupLabel: isDomain ? group.id : group.label,
          domainColor: groupColor,
          displayName,
          memberCount: group.memberCount,
          isHighlighted,
          isDimmed,
          compactZoom,
          onExpandGroup: handleExpandGroup,
        },
      };
      nextCache.set(group.id, nextGroup);
      list.push(nextGroup);
    }

    nodeCacheRef.current = nextCache;
    return list;
  }, [
    visibleNodes,
    visibleGroups,
    positions,
    selection,
    effectiveHighlight,
    activeDomainId,
    domainsById,
    domainNames,
    nodeReferenceKinds,
    compactZoom,
    connectEnabled,
    connectExtension,
    focusCenterId,
    handleExpandGroup,
  ]);

  // 稳定边引用缓存：拖动期间未受影响的边沿用原 routed 与 Edge 对象引用
  const edgeCacheRef = useRef<Map<string, TypeGraphFlowEdge>>(new Map());
  const externalOrGroupIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const g of visibleGroups) set.add(g.id);
    if (activeDomainId) {
      for (const n of visibleNodes) {
        if (n.domainId !== activeDomainId) set.add(n.id);
      }
    }
    return set;
  }, [visibleGroups, visibleNodes, activeDomainId]);

  const nodeNameById = useMemo(
    () => new Map(visibleNodes.map((n) => [n.id, n.name])),
    [visibleNodes],
  );
  const groupNameById = useMemo(
    () => new Map(visibleGroups.map((g) => [g.id, formatGroupDisplayName(g.label)])),
    [visibleGroups],
  );

  const flowEdges = useMemo<TypeGraphFlowEdge[]>(() => {
    const prevCache = edgeCacheRef.current;
    const nextCache = new Map<string, TypeGraphFlowEdge>();
    const list: TypeGraphFlowEdge[] = [];

    // 先收集当前全部高亮边与可见卡片矩形，统一做本线/邻线文字与基数徽章的防重叠空间判断
    const prepared: Array<{
      readonly edge: GraphEdge;
      readonly edgeId: string;
      readonly routed: RoutedEdgePath;
      readonly isSelected: boolean;
      readonly isHighlighted: boolean;
      readonly isDimmed: boolean;
      readonly isDashed: boolean;
      readonly markers: ReturnType<typeof resolveEdgeEndpointMarkers>;
      readonly ariaLabel: string;
    }> = [];
    const activeMarkerInputs: ActiveEdgeMarkerInput[] = [];

    for (const edge of visibleEdges) {
      const edgeId = buildGraphEdgeId(edge);
      const routed = routedEdges.get(edgeId);
      if (!routed) {
        continue;
      }
      const isSelected = selection?.kind === 'edge' && selection.id === edgeId;
      const isHighlighted =
        effectiveHighlight.hasSelection && effectiveHighlight.activeEdgeIds.has(edgeId);
      const isDimmed =
        effectiveHighlight.hasSelection && !effectiveHighlight.activeEdgeIds.has(edgeId);
      const isDashed = externalOrGroupIdSet.has(edge.from) || externalOrGroupIdSet.has(edge.to);
      const markers = resolveEdgeEndpointMarkers(edge);
      const fromName =
        nodeNameById.get(edge.from) ??
        groupNameById.get(edge.from) ??
        edge.links[0]?.fromName ??
        '对象';
      const toName =
        nodeNameById.get(edge.to) ??
        groupNameById.get(edge.to) ??
        edge.links[0]?.toName ??
        '对象';
      const ariaLabel =
        edge.from === edge.to
          ? edge.links.length === 1
            ? `${fromName} 的自环关系：${edge.links[0]!.name}`
            : `${fromName} 的 ${edge.count} 条自环关系`
          : edge.links.length === 1
            ? `${fromName} 与 ${toName} 之间的关系：${edge.links[0]!.name}`
            : `${fromName} 与 ${toName} 之间的 ${edge.count} 条关系`;

      prepared.push({
        edge,
        edgeId,
        routed,
        isSelected,
        isHighlighted,
        isDimmed,
        isDashed,
        markers,
        ariaLabel,
      });

      if (isSelected || isHighlighted) {
        activeMarkerInputs.push({
          edgeId,
          sourcePoint: routed.sourcePoint,
          targetPoint: routed.targetPoint,
          labelPoint: routed.labelPoint,
          sourceMarkerPoint: routed.sourceMarkerPoint,
          targetMarkerPoint: routed.targetMarkerPoint,
          summaryBadge: markers.summaryBadge,
          hasMarkers: Boolean(markers.sourceMarker && markers.targetMarker),
          isSelfLoop: routed.isSelfLoop,
          isSingleSelected: isSelected && selection?.kind === 'edge',
        });
      }
    }

    const cardBoxes: SimpleCardBox[] = [];
    if (activeMarkerInputs.length > 0) {
      for (const node of visibleNodes) {
        const pos = positions.get(node.id);
        if (pos) {
          cardBoxes.push({ x: pos.x, y: pos.y, width: OBJECT_NODE_WIDTH, height: OBJECT_NODE_HEIGHT });
        }
      }
      for (const group of visibleGroups) {
        const pos = positions.get(group.id);
        if (pos) {
          cardBoxes.push({ x: pos.x, y: pos.y, width: GROUP_NODE_WIDTH, height: GROUP_NODE_HEIGHT });
        }
      }
    }
    const visibleMarkerEdgeIds = resolveVisibleEndpointMarkerEdges(activeMarkerInputs, cardBoxes);

    for (const item of prepared) {
      const {
        edge,
        edgeId,
        routed,
        isSelected,
        isHighlighted,
        isDimmed,
        isDashed,
        markers,
        ariaLabel,
      } = item;
      const showEndpointMarkers = visibleMarkerEdgeIds.has(edgeId);

      const prev = prevCache.get(edgeId);
      if (
        prev &&
        Boolean(prev.selected) === isSelected &&
        prev.ariaLabel === ariaLabel &&
        prev.data &&
        prev.data.routed === routed &&
        prev.data.count === edge.count &&
        prev.data.isDashed === isDashed &&
        prev.data.isHighlighted === isHighlighted &&
        prev.data.isDimmed === isDimmed &&
        prev.data.summaryBadge === markers.summaryBadge &&
        prev.data.sourceMarker === markers.sourceMarker &&
        prev.data.targetMarker === markers.targetMarker &&
        prev.data.showEndpointMarkers === showEndpointMarkers &&
        prev.data.onSelectEdge === handleSelectEdgeById
      ) {
        nextCache.set(edgeId, prev);
        list.push(prev);
        continue;
      }

      const nextEdge: TypeGraphFlowEdge = {
        id: edgeId,
        type: 'graphLink',
        source: edge.from,
        target: edge.to,
        selected: isSelected,
        ariaLabel,
        data: {
          edgeId,
          description: ariaLabel,
          count: edge.count,
          isSelfLoop: routed.isSelfLoop,
          isDashed,
          isHighlighted,
          isDimmed,
          summaryBadge: markers.summaryBadge,
          sourceMarker: markers.sourceMarker,
          targetMarker: markers.targetMarker,
          showEndpointMarkers,
          routed,
          onSelectEdge: handleSelectEdgeById,
        },
      };
      nextCache.set(edgeId, nextEdge);
      list.push(nextEdge);
    }

    edgeCacheRef.current = nextCache;
    if (effectiveHighlight.hasSelection) {
      const resting: TypeGraphFlowEdge[] = [];
      const active: TypeGraphFlowEdge[] = [];
      for (const item of list) {
        if (item.selected || item.data?.isHighlighted) {
          active.push(item);
        } else {
          resting.push(item);
        }
      }
      return [...resting, ...active];
    }
    return list;
  }, [
    visibleEdges,
    visibleNodes,
    visibleGroups,
    positions,
    routedEdges,
    selection,
    effectiveHighlight,
    externalOrGroupIdSet,
    nodeNameById,
    groupNameById,
    handleSelectEdgeById,
  ]);

  // 布局完成后优先恢复当前分组保存的合理视口；首次进入、显式整理布局或旧视口已越界时回退到自适应缩放
  const lastFittedLayoutRef = useRef<number>(0);
  const lastAppliedForceFitRef = useRef<number>(0);
  useEffect(() => {
    if (layoutVersion <= 0 || layoutVersion === lastFittedLayoutRef.current) {
      return;
    }
    if (flowNodes.length === 0) {
      return;
    }
    const shouldForceFit = forceFitVersion !== lastAppliedForceFitRef.current;
    lastFittedLayoutRef.current = layoutVersion;
    lastAppliedForceFitRef.current = forceFitVersion;
    // 从折叠组搜索对象时，定位卡片优先于切换折叠层级后的整图适应。
    const locating = selectionRef.current?.kind === 'node' &&
      selectionRef.current.id === pendingLocate.current;
    pendingLocate.current = null;
    if (selectionRef.current && (!shouldForceFit || locating)) {
      return;
    }

    const candidateViewport = shouldForceFit ? null : savedViewportRef.current;
    const allBounds = computeBoundsFromMap(positionsRef.current.keys(), positionsRef.current);
    const currentMetrics = inspectorMetricsRef.current;
    const canRestoreSaved =
      candidateViewport !== null &&
      isViewportReasonableForBounds({
        viewport: candidateViewport,
        graphBounds: allBounds,
        canvasSize: canvasSizeRef.current,
        inspectorMetrics: currentMetrics,
        minZoom: MIN_ZOOM,
        maxZoom: MAX_ZOOM,
        userAdjusted: Boolean(candidateViewport.userAdjusted),
      });

    let innerFrameId = 0;
    const outerFrameId = window.requestAnimationFrame(() => {
      innerFrameId = window.requestAnimationFrame(() => {
        if (canRestoreSaved && candidateViewport) {
          programmaticMoveRef.current = true;
          void reactFlow
            .setViewport(candidateViewport, { duration: 0 })
            .then(() => {
              syncViewportReadout(false, Boolean(candidateViewport.userAdjusted));
            })
            .finally(() => {
              programmaticMoveRef.current = false;
            });
          return;
        }
        programmaticMoveRef.current = true;
        void reactFlow
          .fitView({
            padding: buildFitViewPadding(inspectorMetricsRef.current),
            maxZoom: 1.05,
            minZoom: MIN_ZOOM,
            duration: prefersReducedMotion() ? 0 : 180,
          })
          .then(() => {
            syncViewportReadout(true, false);
          })
          .finally(() => {
            programmaticMoveRef.current = false;
          });
      });
    });
    return () => {
      window.cancelAnimationFrame(outerFrameId);
      if (innerFrameId) {
        window.cancelAnimationFrame(innerFrameId);
      }
    };
  }, [
    layoutVersion,
    forceFitVersion,
    flowNodes.length,
    reactFlow,
    buildFitViewPadding,
    syncViewportReadout,
  ]);

  // 窗口显著缩小或浮层检查栏遮挡画布时，按需调整一次视口防止卡片裁出屏幕；保留用户手动缩放意图，绝不循环 fit
  const overlayOcclusionWidth =
    inspectorMetrics?.open && inspectorMetrics.effectiveMode === 'overlay'
      ? Math.round(inspectorMetrics.occludedRect.width)
      : 0;
  const viewportAdaptSig =
    layoutVersion > 0 && flowNodes.length > 0 && canvasSize.width > 0 && canvasSize.height > 0
      ? `${scopeKey}|lv:${layoutVersion}|cw:${canvasSize.width}|ch:${canvasSize.height}|ow:${overlayOcclusionWidth}`
      : '';

  useEffect(() => {
    if (!viewportAdaptSig || viewportAdaptSig === lastViewportAdaptSigRef.current) {
      return;
    }
    if (selection || lastFittedLayoutRef.current !== layoutVersion) {
      return;
    }
    const allBounds = computeBoundsFromMap(positionsRef.current.keys(), positionsRef.current);
    if (!allBounds) {
      return;
    }
    lastViewportAdaptSigRef.current = viewportAdaptSig;

    const frameId = window.requestAnimationFrame(() => {
      const currentViewport = reactFlow.getViewport();
      const manual = userAdjustedRef.current;
      const reasonable = isViewportReasonableForBounds({
        viewport: currentViewport,
        graphBounds: allBounds,
        canvasSize,
        inspectorMetrics,
        minZoom: MIN_ZOOM,
        maxZoom: MAX_ZOOM,
        userAdjusted: manual,
      });
      if (reasonable) {
        return;
      }
      programmaticMoveRef.current = true;
      if (manual) {
        const recovered = computeViewportRecoveryForManualView({
          viewport: currentViewport,
          graphBounds: allBounds,
          canvasSize,
          inspectorMetrics,
          minZoom: MIN_ZOOM,
          maxZoom: MAX_ZOOM,
        });
        void reactFlow
          .setViewport(recovered, { duration: prefersReducedMotion() ? 0 : 140 })
          .then(() => {
            syncViewportReadout(true, true);
          })
          .finally(() => {
            programmaticMoveRef.current = false;
          });
        return;
      }
      void reactFlow
        .fitView({
          padding: buildFitViewPadding(inspectorMetrics),
          maxZoom: 1.05,
          minZoom: MIN_ZOOM,
          duration: prefersReducedMotion() ? 0 : 140,
        })
        .then(() => {
          syncViewportReadout(true, false);
        })
        .finally(() => {
          programmaticMoveRef.current = false;
        });
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [
    viewportAdaptSig,
    selection,
    layoutVersion,
    canvasSize,
    inspectorMetrics,
    reactFlow,
    buildFitViewPadding,
    syncViewportReadout,
  ]);

  const resolveCurrentSelectionBounds = useCallback((): {
    readonly primaryBounds: CanvasBoundsRect;
    readonly fullBounds: CanvasBoundsRect;
    readonly nearBounds: CanvasBoundsRect | null;
  } | null => {
    if (!selection) {
      return null;
    }
    const primaryIds: string[] = [];
    if (selection.kind === 'node' || selection.kind === 'group') {
      primaryIds.push(selection.id);
    } else {
      const matched = visibleEdges.find((e) => buildGraphEdgeId(e) === selection.id);
      if (matched) {
        primaryIds.push(matched.from, matched.to);
      }
    }

    const primaryBounds = computeBoundsFromMap(primaryIds, positionsRef.current);
    const fullBounds = computeBoundsFromMap(selectionHighlight.activeNodeIds, positionsRef.current);
    if (!primaryBounds || !fullBounds) {
      return null;
    }

    let nearBounds: CanvasBoundsRect | null = null;
    if (selection.kind === 'node' && selectionHighlight.activeNodeIds.size > 1) {
      const pCx = (primaryBounds.minX + primaryBounds.maxX) / 2;
      const pCy = (primaryBounds.minY + primaryBounds.maxY) / 2;
      const neighbors = [...selectionHighlight.activeNodeIds]
        .filter((id) => id !== selection.id)
        .map((id) => {
          const pos = positionsRef.current.get(id);
          const dist = pos
            ? Math.hypot(pos.x + OBJECT_NODE_WIDTH / 2 - pCx, pos.y + OBJECT_NODE_HEIGHT / 2 - pCy)
            : Number.POSITIVE_INFINITY;
          return { id, dist };
        })
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 2)
        .map((item) => item.id);
      nearBounds = computeBoundsFromMap([selection.id, ...neighbors], positionsRef.current);
    }

    return { primaryBounds, fullBounds, nearBounds };
  }, [selection, selectionHighlight.activeNodeIds, visibleEdges]);

  // 选中卡片/边、进入聚焦态或右侧检查栏尺寸变化时，按需平移/温和缩放避让；不依赖 zoom，避免与手动缩放互抢
  const isFocusMode = viewMode.kind === 'focus';
  const panSig = selection
    ? `${selection.kind}:${selection.id}|focus:${isFocusMode ? 1 : 0}|lv:${layoutVersion}|open:${inspectorMetrics?.open ? 1 : 0}|mode:${inspectorMetrics?.effectiveMode ?? ''}|w:${inspectorMetrics?.occludedRect.width ?? 0}|cw:${canvasSize.width}|ch:${canvasSize.height}`
    : '';
  const lastPanSigRef = useRef<string>('');

  useEffect(() => {
    if (!selection || !panSig || panSig === lastPanSigRef.current) {
      return;
    }
    if (canvasSize.width <= 0 || canvasSize.height <= 0) {
      return;
    }
    const bounds = resolveCurrentSelectionBounds();
    if (!bounds) {
      return;
    }

    lastPanSigRef.current = panSig;
    const frameId = window.requestAnimationFrame(() => {
      const currentViewport = reactFlow.getViewport();
      const nextViewport = computeViewportPanForInspector({
        targetBounds: bounds.fullBounds,
        primaryBounds: bounds.primaryBounds,
        nearBounds: bounds.nearBounds,
        selectionKind: selection.kind,
        isFocusMode,
        viewport: currentViewport,
        canvasSize,
        inspectorMetrics,
      });
      if (nextViewport) {
        void reactFlow
          .setViewport(nextViewport, {
            duration: prefersReducedMotion() ? 0 : 180,
          })
          .then(() => {
            syncViewportReadout();
          });
      }
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [
    selection,
    panSig,
    canvasSize,
    inspectorMetrics,
    isFocusMode,
    reactFlow,
    resolveCurrentSelectionBounds,
    syncViewportReadout,
  ]);

  // 路径查询命中新结果时，将整条关系链居中收纳在有效画布内
  const pathFrameSig =
    pathResult && pathResult.found
      ? `${pathResult.startNodeId}->${pathResult.endNodeId}|n:${pathResult.highlightNodeIds.size}|lv:${layoutVersion}`
      : '';
  const lastPathFrameSigRef = useRef('');
  useEffect(() => {
    if (!pathFrameSig || pathFrameSig === lastPathFrameSigRef.current || !pathResult?.found) {
      return;
    }
    if (canvasSize.width <= 0 || canvasSize.height <= 0) {
      return;
    }
    const pathBounds = computeBoundsFromMap(pathResult.highlightNodeIds, positionsRef.current);
    if (!pathBounds) {
      return;
    }
    lastPathFrameSigRef.current = pathFrameSig;
    const frameId = window.requestAnimationFrame(() => {
      const currentViewport = reactFlow.getViewport();
      const nextViewport = computeViewportPanForInspector({
        targetBounds: pathBounds,
        primaryBounds: pathBounds,
        isFocusMode: true,
        viewport: currentViewport,
        canvasSize,
        inspectorMetrics,
      });
      if (nextViewport) {
        void reactFlow
          .setViewport(nextViewport, {
            duration: prefersReducedMotion() ? 0 : 180,
          })
          .then(() => {
            syncViewportReadout();
          });
      }
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [canvasSize, inspectorMetrics, pathFrameSig, pathResult, reactFlow, syncViewportReadout]);

  const handleNodesChange: OnNodesChange<TypeGraphFlowNode> = useCallback(
    (changes) => {
      for (const change of changes) {
        if (change.type === 'position') {
          if (change.dragging && change.position) {
            onNodeDrag(change.id, change.position);
          } else if (change.dragging === false) {
            const finalPos = change.position ?? positionsRef.current.get(change.id);
            if (finalPos) {
              onNodeDragStop(change.id, finalPos);
            }
          } else if (change.position) {
            onNodeDragStop(change.id, change.position);
          }
        }
      }
    },
    [onNodeDrag, onNodeDragStop],
  );

  const labelOptions = useMemo<SelectOption<string>[]>(() => {
    const options: SelectOption<string>[] = [{ value: ALL_LABELS_VIEW_VALUE, label: '全部' }];
    for (const group of allGroups) {
      options.push({
        value: encodeLabelOptionValue(group.label),
        label: `${formatGroupDisplayName(group.label)} (${group.memberCount})`,
      });
    }
    return options;
  }, [allGroups]);

  const selectedLabelValue =
    viewMode.kind === 'label' ? encodeLabelOptionValue(viewMode.label) : ALL_LABELS_VIEW_VALUE;

  const focusAndCenterNode = useCallback(
    (nodeId: string) => {
      const alreadySelected =
        selectionRef.current?.kind === 'node' && selectionRef.current.id === nodeId;
      lastPanSigRef.current = '';
      if (!alreadySelected) {
        pendingLocate.current = positionsRef.current.has(nodeId) ? null : nodeId;
        onSelectionChange({ kind: 'node', id: nodeId });
        return;
      }
      const pos = positionsRef.current.get(nodeId);
      if (!pos || canvasSize.width <= 0 || canvasSize.height <= 0) {
        return;
      }
      const nodeBounds: CanvasBoundsRect = {
        minX: pos.x,
        minY: pos.y,
        maxX: pos.x + OBJECT_NODE_WIDTH,
        maxY: pos.y + OBJECT_NODE_HEIGHT,
      };
      const nextViewport = computeViewportPanForInspector({
        targetBounds: nodeBounds,
        primaryBounds: nodeBounds,
        selectionKind: 'node',
        viewport: reactFlow.getViewport(),
        canvasSize,
        inspectorMetrics,
      });
      if (nextViewport) {
        void reactFlow
          .setViewport(nextViewport, {
            duration: prefersReducedMotion() ? 0 : 180,
          })
          .then(() => syncViewportReadout());
      }
    },
    [canvasSize, inspectorMetrics, onSelectionChange, reactFlow, syncViewportReadout],
  );

  const focusedNodeName = useMemo(() => {
    if (viewMode.kind !== 'focus') {
      return null;
    }
    return visibleNodes.find((n) => n.id === viewMode.nodeId)?.name ?? '已选对象';
  }, [viewMode, visibleNodes]);

  const showLabelPicker = Boolean(
    !privateView && activeDomainId && allGroups.length > 1 && viewMode.kind !== 'focus',
  );

  const visiblePublicCount = useMemo(
    () => showPublicGroup ? 0 : visibleNodes.filter((n) => nodeReferenceKinds.get(n.id) === 'public').length,
    [showPublicGroup, visibleNodes, nodeReferenceKinds],
  );
  const visibleDirectCount = useMemo(() => {
    if (!crossGroupNodeCount || showCrossGroup) return 0;
    const visible = new Set<string>();
    for (const edge of visibleEdges) {
      if (nodeReferenceKinds.get(edge.from) === 'cross-group') visible.add(edge.from);
      if (nodeReferenceKinds.get(edge.to) === 'cross-group') visible.add(edge.to);
    }
    return visible.size;
  }, [crossGroupNodeCount, showCrossGroup, visibleEdges, nodeReferenceKinds]);

  const zoomAroundSelection = useCallback(
    (factor: number) => {
      const currentViewport = reactFlow.getViewport();
      const bounds = resolveCurrentSelectionBounds();
      const nextViewport = computeZoomAroundAnchor({
        viewport: currentViewport,
        factor,
        minZoom: MIN_ZOOM,
        maxZoom: MAX_ZOOM,
        canvasSize,
        inspectorMetrics,
        anchorBounds: bounds?.primaryBounds ?? null,
      });
      if (nextViewport) {
        programmaticMoveRef.current = true;
        void reactFlow
          .setViewport(nextViewport, {
            duration: prefersReducedMotion() ? 0 : 120,
          })
          .then(() => syncViewportReadout(true, true))
          .finally(() => {
            programmaticMoveRef.current = false;
          });
      }
    },
    [canvasSize, inspectorMetrics, reactFlow, resolveCurrentSelectionBounds, syncViewportReadout],
  );

  const handleZoomOut = (): void => {
    zoomAroundSelection(1 / 1.2);
  };

  const handleZoomIn = (): void => {
    zoomAroundSelection(1.2);
  };

  const handleFitView = (): void => {
    programmaticMoveRef.current = true;
    void reactFlow
      .fitView({
        padding: buildFitViewPadding(inspectorMetrics),
        maxZoom: 1.05,
        minZoom: MIN_ZOOM,
        duration: prefersReducedMotion() ? 0 : 180,
      })
      .then(() => syncViewportReadout(true, false))
      .finally(() => {
        programmaticMoveRef.current = false;
      });
  };

  const handleRelayoutClick = (): void => {
    const aspect =
      canvasSize.width > 0 && canvasSize.height > 0
        ? canvasSize.width / canvasSize.height
        : 1.6;
    onRelayout(aspect);
  };

  const getUsableViewportBounds = useCallback((): CanvasBoundsRect | null => {
    if (canvasSize.width <= 0 || canvasSize.height <= 0) {
      return null;
    }
    const viewport = reactFlow.getViewport();
    if (!Number.isFinite(viewport.zoom) || viewport.zoom <= 0) {
      return null;
    }
    const leftPad = 24;
    const topPad = 68;
    const bottomPad = 64;
    const overlayInspectorWidth =
      inspectorMetrics?.open && inspectorMetrics.effectiveMode === 'overlay'
        ? Math.round(inspectorMetrics.occludedRect.width)
        : 0;
    const rightPad = 24 + overlayInspectorWidth;
    if (
      canvasSize.width <= leftPad + rightPad + 40 ||
      canvasSize.height <= topPad + bottomPad + 40
    ) {
      return null;
    }
    return {
      minX: (leftPad - viewport.x) / viewport.zoom,
      minY: (topPad - viewport.y) / viewport.zoom,
      maxX: (canvasSize.width - rightPad - viewport.x) / viewport.zoom,
      maxY: (canvasSize.height - bottomPad - viewport.y) / viewport.zoom,
    };
  }, [canvasSize.height, canvasSize.width, inspectorMetrics, reactFlow]);

  useEffect(() => {
    if (!usableViewportBoundsGetterRef) {
      return;
    }
    usableViewportBoundsGetterRef.current = getUsableViewportBounds;
    return () => {
      if (usableViewportBoundsGetterRef.current === getUsableViewportBounds) {
        usableViewportBoundsGetterRef.current = null;
      }
    };
  }, [getUsableViewportBounds, usableViewportBoundsGetterRef]);

  const createMenu = useCanvasCreateMenu({
    enabled: Boolean(canCreateObjects && onRequestCreateObjectAt),
    scopeKey,
    dismissKey: pathQueryOpen,
    containerRef,
    rightOccludedWidth:
      inspectorMetrics?.open && inspectorMetrics.effectiveMode === 'overlay'
        ? Math.round(inspectorMetrics.occludedRect.width)
        : 0,
    resolveWorldPoint: (x, y) => reactFlow.screenToFlowPosition({ x, y }),
    resolveViewportBounds: getUsableViewportBounds,
    onBeforeOpen: () => setSearchOpen(false),
    onSelect: (mode, point, bounds) => onRequestCreateObjectAt?.(mode, point, bounds),
  });

  const showSaveLayoutAction =
    layoutSave.canSaveLayout && (layoutSave.dirtyCount > 0 || layoutSave.pendingRetry);

  return (
    <div
      ref={containerRef}
      className={styles.canvasShell}
      data-compact={compactZoom}
      data-testid="type-graph-canvas"
    >
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        connectionMode={ConnectionMode.Strict}
        connectionLineComponent={connectionPreview}
        connectOnClick={false}
        connectionRadius={1}
        connectionDragThreshold={4}
        onConnectStart={handleConnectStart}
        onConnectEnd={() => setStartAnchor(undefined)}
        onNodesChange={handleNodesChange}
        onConnect={handleConnect}
        onNodeClick={(_event, node) => {
          createMenu.closeMenu();
          if (node.type === 'groupNode') {
            onSelectionChange({ kind: 'group', id: node.id });
          } else {
            onSelectionChange({ kind: 'node', id: node.id });
          }
        }}
        onEdgeClick={(_event, edge) => {
          createMenu.closeMenu();
          onSelectionChange({ kind: 'edge', id: edge.id });
        }}
        onPaneClick={() => {
          createMenu.closeMenu();
          onSelectionChange(null);
          setSearchOpen(false);
        }}
        onPaneContextMenu={createMenu.openFromContextMenuEvent}
        onMoveStart={() => {
          createMenu.closeMenu();
        }}
        onMoveEnd={(event, viewport) => {
          if (event !== null && !programmaticMoveRef.current) {
            userAdjustedRef.current = true;
          }
          setZoomPercent(Math.round(viewport.zoom * 100));
          const nextCompact = viewport.zoom < COMPACT_ZOOM_THRESHOLD;
          setCompactZoom((prev) => (prev === nextCompact ? prev : nextCompact));
          onViewportChangeRef.current({
            x: viewport.x,
            y: viewport.y,
            zoom: viewport.zoom,
            userAdjusted: userAdjustedRef.current,
          });
        }}
        nodesConnectable={connectEnabled}
        elevateEdgesOnSelect={false}
        elementsSelectable
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        proOptions={{ hideAttribution: true }}
        deleteKeyCode={null}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#e2e2e5" />
      </ReactFlow>

      <CanvasCreateMenu
        menuState={createMenu.menuState}
        visible={canCreateObjects}
        onSelect={createMenu.selectMode}
        onClose={createMenu.closeMenu}
      />

      {/* 左上浮层控制条：分组展开、对象定位、路径查询、聚焦状态与布局写入反馈 */}
      <div className={styles.topControls} data-testid="type-graph-controls">
        {showLabelPicker && (
          <div className={styles.labelSelectWrap} data-testid="type-graph-label-select">
            <Select
              size="sm"
              aria-label="按主标签展开类型图"
              options={labelOptions}
              value={selectedLabelValue}
              onValueChange={(nextValue) => {
                onSelectLabelView(nextValue ? decodeLabelOptionValue(nextValue) : null);
              }}
            />
          </div>
        )}

        <GraphObjectSearch
          key={`search:${scopeKey}`}
          open={searchOpen}
          onOpenChange={handleSearchOpenChange}
          value={searchText}
          onValueChange={onSearchTextChange}
          visibleNodes={visibleNodes}
          allNodes={!privateView && !activeDomainId && viewMode.kind === 'all' ? allNodes : undefined}
          visibleGroups={visibleGroups}
          domainNames={domainNames}
          changeId={verifiedChangeId}
          allowReferences={connectEnabled && !privateView && viewMode.kind !== 'focus'}
          onReferenceNode={onReferenceNode}
          onLocateNode={focusAndCenterNode}
          onExpandGroup={handleExpandGroup}
        />

        {visibleNodes.length >= 2 && viewMode.kind !== 'focus' && (
          <button
            type="button"
            className={cx(styles.topActionBtn, pathQueryOpen && styles.topActionBtnActive)}
            aria-expanded={pathQueryOpen}
            data-testid="type-graph-path-trigger"
            onClick={() => {
              if (pathQueryOpen) {
                onClosePathQuery();
              } else {
                onOpenPathQuery(selection?.kind === 'node' ? selection.id : null);
              }
            }}
          >
            查路径
          </button>
        )}

        {viewControls}

        {viewMode.kind === 'focus' && focusedNodeName && (
          <div className={styles.focusPill} data-testid="type-graph-focus-pill">
            <span className={styles.focusPillText}>相邻：{focusedNodeName}</span>
            <button
              type="button"
              className={styles.focusPillExit}
              data-testid="type-graph-exit-focus"
              onClick={onExitFocus}
            >
              退出聚焦
            </button>
          </div>
        )}

        {layoutSave.relayoutPreview && layoutSave.canSaveLayout && (
          <div className={styles.relayoutBar} role="status" data-testid="type-graph-relayout-bar">
            <span>
              已按{layoutSave.relayoutPreview.direction === 'DOWN' ? '竖排' : '横排'}重排
            </span>
            <Button
              size="sm"
              kind="primary"
              data-testid="type-graph-adopt-relayout"
              onClick={onAdoptRelayout}
            >
              采用布局
            </Button>
            <Button
              size="sm"
              kind="ghost"
              data-testid="type-graph-revert-relayout"
              onClick={onRevertRelayout}
            >
              还原
            </Button>
          </div>
        )}

        {showSaveLayoutAction && !layoutSave.relayoutPreview && (
          <div className={styles.layoutSaveWrap}>
            <Button
              size="sm"
              kind="primary"
              disabled={layoutSave.saving}
              data-testid="type-graph-save-layout"
              onClick={() => void layoutSave.saveOrRetry()}
            >
              {layoutSave.saving
                ? layoutSave.pendingRetry
                  ? '正在重试确认…'
                  : '正在保存…'
                : layoutSave.pendingRetry
                  ? '重试确认'
                  : `保存布局 (${layoutSave.dirtyCount})`}
            </Button>
          </div>
        )}

        {layoutSave.saveNotice && !layoutSave.saveError && !layoutSave.pendingRetry && (
          <span className={styles.statusChip} role="status" data-testid="type-graph-layout-notice">
            {layoutSave.saveNotice}
          </span>
        )}

        {(layoutSave.pendingRetry || layoutSave.saveError) && (
          <div
            className={styles.layoutErrorChip}
            role="alert"
            data-testid="type-graph-layout-error"
          >
            <span>
              {layoutSave.pendingRetry
                ? '上次保存结果待确认，请重试确认。'
                : layoutSave.saveError?.detail || layoutSave.saveError?.title}
            </span>
          </div>
        )}

        {(isLayouting || isFetching) && (
          <span className={styles.statusChip} role="status">
            {isLayouting ? '正在排布…' : '更新中…'}
          </span>
        )}
      </div>

      {/* 两点路径查询浮层 */}
      {pathQueryOpen && (
        <PathQueryPopover
          nodes={visibleNodes}
          startId={pathStartId}
          endId={pathEndId}
          result={pathResult}
          onChangeEndpoints={onChangePathEndpoints}
          onSelectNode={focusAndCenterNode}
          onSelectEdge={handleSelectEdgeById}
          onExpandAll={onExpandAllForPath}
          onClose={onClosePathQuery}
        />
      )}

      {/* 左下缩放、适应与整理布局浮动胶囊 */}
      <div className={styles.bottomLeftBar} data-testid="type-graph-zoom-bar">
        <button
          type="button"
          className={styles.zoomBtn}
          aria-label="缩小"
          data-testid="type-graph-zoom-out"
          onClick={handleZoomOut}
        >
          −
        </button>
        <span className={styles.zoomReadout} data-testid="type-graph-zoom-value">
          {zoomPercent}%
        </span>
        <button
          type="button"
          className={styles.zoomBtn}
          aria-label="放大"
          data-testid="type-graph-zoom-in"
          onClick={handleZoomIn}
        >
          +
        </button>
        <span className={styles.barDivider} aria-hidden="true" />
        <button
          type="button"
          className={styles.barActionBtn}
          data-testid="type-graph-fit-view"
          onClick={handleFitView}
        >
          适应
        </button>
        <button
          type="button"
          className={styles.barActionBtn}
          disabled={isLayouting}
          data-testid="type-graph-relayout"
          onClick={handleRelayoutClick}
        >
          整理布局
        </button>
      </div>

      {/* 右下紧凑图例与独立的“公共分组 / 跨组直连”显隐开关 */}
      <div className={styles.bottomRightBar} data-testid="type-graph-legend">
        <span className={styles.legendItem}>
          <span
            className={styles.legendDomainSwatch}
            style={{ backgroundColor: activeDomainColor }}
            aria-hidden="true"
          />
          <span>{activeDomainName}{activeDomainId && publicNodeCount > 0 && viewMode.kind === 'all' && !privateView
            ? ' ' + visibleNodes.filter((node) => node.domainId === activeDomainId).length : ''}</span>
        </span>

        {!privateView && publicNodeCount > 0 && (
          <button
            type="button"
            className={cx(
              styles.legendToggleBtn,
              showPublicGroup ? styles.legendToggleBtnActive : styles.legendToggleBtnMuted,
            )}
            aria-pressed={showPublicGroup || (visiblePublicCount ? 'mixed' : false)}
            data-testid="type-graph-toggle-public"
            onClick={onToggleShowPublicGroup}
          >
            <span className={styles.legendPublicSwatch} aria-hidden="true" />
            <span>
              {showPublicGroup
                ? `公共分组 ${publicNodeCount}`
                : visiblePublicCount
                  ? `公共分组 ${visiblePublicCount}/${publicNodeCount}`
                  : `已隐藏公共分组 ${publicNodeCount}`}
            </span>
          </button>
        )}

        {!privateView && crossGroupNodeCount > 0 && (
          <button
            type="button"
            className={cx(
              styles.legendToggleBtn,
              showCrossGroup ? styles.legendToggleBtnActive : styles.legendToggleBtnMuted,
            )}
            aria-pressed={showCrossGroup || (visibleDirectCount ? 'mixed' : false)}
            data-testid="type-graph-toggle-cross-group"
            onClick={onToggleShowCrossGroup}
          >
            <span className={styles.legendDashedSwatch} aria-hidden="true" />
            <span>
              {showCrossGroup
                ? `跨组直连 ${crossGroupNodeCount}`
                : visibleDirectCount
                  ? `跨组直连 ${visibleDirectCount}/${crossGroupNodeCount}`
                  : `跨组直连 ${crossGroupNodeCount}（关）`}
            </span>
          </button>
        )}

        {collapsedGroupCount > 0 && (
          <span className={styles.legendItem}>
            <span className={styles.legendGroupSwatch} aria-hidden="true" />
            <span>{activeDomainId ? '折叠标签' : '折叠分组'} {collapsedGroupCount}</span>
          </span>
        )}

        {draftNodeCount > 0 && (
          <span className={styles.legendItem}>
            <span className={styles.legendDraftSwatch} aria-hidden="true" />
            <span>有改动 {draftNodeCount}</span>
          </span>
        )}
      </div>
    </div>
  );
}

/** 独立 ReactFlowProvider 包装，隔离画布内部上下文与页面外壳。 */
export function GraphCanvas(props: GraphCanvasProps): ReactElement {
  return (
    <ReactFlowProvider>
      <GraphCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
