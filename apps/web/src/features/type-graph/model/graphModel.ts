// 类型图纯业务模型：尺寸常量、边唯一键、大图自动折叠策略、基数格式化、搜索定位与检查栏自适应取景。
import type { BorderAnchor } from '../geometry/edgeRouting';
import type { SessionDomain } from '../../../shared/api/requests';
import type {
  DefinitionHit,
  GraphEdge,
  GraphGroup,
  LinkCardinality,
  LinkSummary,
  TypeGraph,
} from '../../../shared/api/typeGraph';
import type { InspectorLayoutMetrics } from '../../../shared/ui';

export const OBJECT_NODE_WIDTH = 212;
export const OBJECT_NODE_HEIGHT = 68;
export const GROUP_NODE_WIDTH = 212;
export const GROUP_NODE_HEIGHT = 68;

/** 超过该节点数且包含多个分组时，首次默认展开一个主标签，其余保持折叠组卡片。 */
export const LARGE_GRAPH_AUTO_FOLD_THRESHOLD = 40;

export const ALL_LABELS_VIEW_VALUE = '__all_labels__';
export const UNGROUPED_DISPLAY_LABEL = '未标记';

export type TypeGraphViewMode =
  | { readonly kind: 'all' }
  | { readonly kind: 'label'; readonly label: string }
  | { readonly kind: 'focus'; readonly nodeId: string };

export type GraphSelection =
  | { readonly kind: 'node'; readonly id: string }
  | { readonly kind: 'group'; readonly id: string }
  | { readonly kind: 'edge'; readonly id: string; readonly highlightLinkId?: string | null };

/** 可选节点连线交互开关；关闭时不呈现连接锚点。 */
export interface GraphConnectExtension {
  readonly enabled: boolean;
  readonly canConnectNode?: (node: DefinitionHit) => boolean;
  readonly onConnectNodes?: (sourceObjectId: string, targetObjectId: string, anchor?: BorderAnchor) => void;
}

export const CARDINALITY_SHORT_LABELS: Record<LinkCardinality, string> = {
  oneToOne: '1:1',
  oneToMany: '1:N',
  manyToMany: 'N:N',
};

/** 构造图上每条合并边的稳定唯一标识（同一对卡片至多一条边）。 */
export function buildGraphEdgeId(edge: Pick<GraphEdge, 'from' | 'to'>): string {
  return `edge:${edge.from}-->${edge.to}`;
}

/** 构造主标签选择器选项的值，严格区分“全部”与“空串未分组”。 */
export function encodeLabelOptionValue(label: string): string {
  return `lbl:${label}`;
}

export function decodeLabelOptionValue(value: string): string | null {
  if (value === ALL_LABELS_VIEW_VALUE) {
    return null;
  }
  return value.startsWith('lbl:') ? value.slice(4) : value;
}

export function formatGroupDisplayName(label: string): string {
  const trimmed = label.trim();
  return trimmed ? trimmed : UNGROUPED_DISPLAY_LABEL;
}

/** 判定大图是否应在首次进入时默认展开单个主标签：优先选择对象最多的命名主标签。 */
export function pickDefaultAutoFoldLabel(graph: TypeGraph): string | null {
  if (graph.nodes.length <= LARGE_GRAPH_AUTO_FOLD_THRESHOLD || graph.groups.length <= 1) {
    return null;
  }
  const sorted = [...graph.groups].sort((a, b) => {
    const aNamed = a.label.trim().length > 0 ? 1 : 0;
    const bNamed = b.label.trim().length > 0 ? 1 : 0;
    if (aNamed !== bNamed) {
      return bNamed - aNamed;
    }
    if (a.memberCount !== b.memberCount) {
      return b.memberCount - a.memberCount;
    }
    return a.label.localeCompare(b.label, 'zh-CN');
  });
  return sorted[0]?.label ?? null;
}

/** 构造两端基数短标记（用于选中卡片/选中边时在连线两端清晰呈现 1 / N）。 */
export function resolveEdgeEndpointMarkers(edge: GraphEdge): {
  readonly sourceMarker: string | null;
  readonly targetMarker: string | null;
  readonly summaryBadge: string;
} {
  if (edge.links.length === 0) {
    return {
      sourceMarker: null,
      targetMarker: null,
      summaryBadge: `${edge.count} 条关系`,
    };
  }

  const isSelfLoop = edge.from === edge.to;
  if (edge.links.length === 1) {
    const link = edge.links[0]!;
    const cardShort = CARDINALITY_SHORT_LABELS[link.cardinality] ?? '';
    const isForwardAligned = link.from === edge.from;
    const sourceLimit = isForwardAligned ? link.toLimit : link.fromLimit;
    const targetLimit = isForwardAligned ? link.fromLimit : link.toLimit;
    return {
      sourceMarker: isSelfLoop ? null : sourceLimit === 'one' ? '1' : 'N',
      targetMarker: isSelfLoop ? null : targetLimit === 'one' ? '1' : 'N',
      summaryBadge: isSelfLoop
        ? `${link.name} · 自环 (${cardShort})`
        : `${link.name} (${cardShort})`,
    };
  }

  return {
    sourceMarker: null,
    targetMarker: null,
    summaryBadge: isSelfLoop ? `自环 · ${edge.count} 条关系` : `${edge.count} 条关系`,
  };
}

/** 查找包含指定链接 ID 的合并边（用于 ?select=<linkId> 定位对应连线）。 */
export function findEdgeContainingLink(
  edges: readonly GraphEdge[],
  linkId: string,
): { readonly edge: GraphEdge; readonly edgeId: string; readonly link: LinkSummary } | null {
  for (const edge of edges) {
    const matched = edge.links.find((item) => item.id === linkId);
    if (matched) {
      return {
        edge,
        edgeId: buildGraphEdgeId(edge),
        link: matched,
      };
    }
  }
  return null;
}

/** 计算节点或边选中时需要高亮的卡片与边 ID 集合。 */
export function computeHighlightSets(
  selection: GraphSelection | null,
  edges: readonly GraphEdge[],
): {
  readonly activeNodeIds: ReadonlySet<string>;
  readonly activeEdgeIds: ReadonlySet<string>;
  readonly hasSelection: boolean;
} {
  if (!selection) {
    return {
      activeNodeIds: new Set<string>(),
      activeEdgeIds: new Set<string>(),
      hasSelection: false,
    };
  }

  const activeNodeIds = new Set<string>();
  const activeEdgeIds = new Set<string>();

  if (selection.kind === 'node' || selection.kind === 'group') {
    activeNodeIds.add(selection.id);
    for (const edge of edges) {
      if (edge.from === selection.id || edge.to === selection.id) {
        activeEdgeIds.add(buildGraphEdgeId(edge));
        activeNodeIds.add(edge.from);
        activeNodeIds.add(edge.to);
      }
    }
  } else {
    activeEdgeIds.add(selection.id);
    const matchedEdge = edges.find((e) => buildGraphEdgeId(e) === selection.id);
    if (matchedEdge) {
      activeNodeIds.add(matchedEdge.from);
      activeNodeIds.add(matchedEdge.to);
    }
  }

  return {
    activeNodeIds,
    activeEdgeIds,
    hasSelection: true,
  };
}

export interface GraphSearchCandidate {
  readonly kind: 'node' | 'group';
  readonly id: string;
  readonly name: string;
  readonly subtitle: string | null;
  readonly groupLabel?: string;
}

/** 按当前可见卡片与折叠组执行本地即时搜索（业务人员视图不匹配也不暴露 apiName）。 */
export function filterGraphSearchCandidates(
  query: string,
  nodes: readonly DefinitionHit[],
  groups: readonly GraphGroup[],
  domainNames: ReadonlyMap<string, string>,
): GraphSearchCandidate[] {
  const q = query.trim().toLowerCase();
  const hits: GraphSearchCandidate[] = [];

  for (const node of nodes) {
    const nameMatch = node.name.toLowerCase().includes(q);
    const apiMatch = node.model && node.apiName ? node.apiName.toLowerCase().includes(q) : false;
    const labelMatch = node.labels?.primary?.toLowerCase().includes(q) ?? false;
    if (!q || nameMatch || apiMatch || labelMatch) {
      const domainLabel = domainNames.get(node.domainId) ?? null;
      const subtitle =
        node.model && node.apiName
          ? domainLabel
            ? `${node.apiName} · ${domainLabel}`
            : node.apiName
          : domainLabel;
      hits.push({
        kind: 'node',
        id: node.id,
        name: node.name,
        subtitle,
      });
    }
  }

  for (const group of groups) {
    if (!group.collapsed) {
      continue;
    }
    const labelName = formatGroupDisplayName(group.label);
    if (!q || labelName.toLowerCase().includes(q)) {
      hits.push({
        kind: 'group',
        id: group.id,
        name: labelName,
        subtitle: `${group.id.startsWith('domain:') ? '折叠分组' : '折叠标签'} · ${group.memberCount} 个对象类型`,
        groupLabel: group.label,
      });
    }
  }

  return hits.slice(0, 24);
}

export interface CanvasBoundsRect {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

function resolveUsableCanvasRect(
  canvasSize: { readonly width: number; readonly height: number },
  inspectorMetrics: InspectorLayoutMetrics | null,
): {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
} {
  // 浮层模式下信息栏遮住画布右侧 occludedRect.width；固定占列模式下画布本身已缩窄，无需重复扣除
  const rightOcclusion =
    inspectorMetrics && inspectorMetrics.open && inspectorMetrics.effectiveMode === 'overlay'
      ? Math.min(inspectorMetrics.occludedRect.width, canvasSize.width * 0.72)
      : 0;

  const left = 36;
  const right = Math.max(left + 160, canvasSize.width - 36 - rightOcclusion);
  const top = 76;
  const bottom = Math.max(top + 120, canvasSize.height - 68);
  return {
    left,
    right,
    top,
    bottom,
    width: right - left,
    height: bottom - top,
    centerX: (left + right) / 2,
    centerY: (top + bottom) / 2,
  };
}

/**
 * 围绕当前选择（或有效画布中心）执行放大/缩小，并将选中卡片及其边缘连接点保持在可见画布区域内，
 * 避免放大后卡片右缘越出画布边界或被右侧检查栏挡住。
 */
export function computeZoomAroundAnchor(params: {
  readonly viewport: { readonly x: number; readonly y: number; readonly zoom: number };
  readonly factor: number;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly canvasSize: { readonly width: number; readonly height: number };
  readonly inspectorMetrics: InspectorLayoutMetrics | null;
  readonly anchorBounds: CanvasBoundsRect | null;
}): { readonly x: number; readonly y: number; readonly zoom: number } | null {
  const { viewport, factor, minZoom, maxZoom, canvasSize, inspectorMetrics, anchorBounds } = params;
  if (canvasSize.width <= 0 || canvasSize.height <= 0) {
    return null;
  }

  const nextZoom = Number(
    Math.max(minZoom, Math.min(maxZoom, viewport.zoom * factor)).toFixed(4),
  );
  if (Math.abs(nextZoom - viewport.zoom) < 0.001) {
    return null;
  }

  const usable = resolveUsableCanvasRect(canvasSize, inspectorMetrics);

  if (!anchorBounds) {
    const gx = (usable.centerX - viewport.x) / viewport.zoom;
    const gy = (usable.centerY - viewport.y) / viewport.zoom;
    return {
      x: Math.round(usable.centerX - gx * nextZoom),
      y: Math.round(usable.centerY - gy * nextZoom),
      zoom: nextZoom,
    };
  }

  const gx = (anchorBounds.minX + anchorBounds.maxX) / 2;
  const gy = (anchorBounds.minY + anchorBounds.maxY) / 2;
  const curScreenX = gx * viewport.zoom + viewport.x;
  const curScreenY = gy * viewport.zoom + viewport.y;

  // 若原锚点已在可视区外，则直接以有效画布中心为缩放基准
  const pivotX =
    curScreenX >= usable.left && curScreenX <= usable.right ? curScreenX : usable.centerX;
  const pivotY =
    curScreenY >= usable.top && curScreenY <= usable.bottom ? curScreenY : usable.centerY;

  let nextX = pivotX - gx * nextZoom;
  let nextY = pivotY - gy * nextZoom;

  // 保证选中卡片（含左右边缘连接点留白 24px）绝不越出有效画布边界
  const handleMarginX = 24;
  const handleMarginY = 20;
  const minSafeLeft = usable.left + handleMarginX;
  const maxSafeRight = usable.right - handleMarginX;
  const minSafeTop = usable.top + handleMarginY;
  const maxSafeBottom = usable.bottom - handleMarginY;

  const scaledW = (anchorBounds.maxX - anchorBounds.minX) * nextZoom;
  const scaledH = (anchorBounds.maxY - anchorBounds.minY) * nextZoom;

  if (scaledW <= maxSafeRight - minSafeLeft) {
    const right = anchorBounds.maxX * nextZoom + nextX;
    if (right > maxSafeRight) {
      nextX -= right - maxSafeRight;
    }
    const afterRightLeft = anchorBounds.minX * nextZoom + nextX;
    if (afterRightLeft < minSafeLeft) {
      nextX += minSafeLeft - afterRightLeft;
    }
  } else {
    nextX = usable.centerX - gx * nextZoom;
  }

  if (scaledH <= maxSafeBottom - minSafeTop) {
    const bottom = anchorBounds.maxY * nextZoom + nextY;
    if (bottom > maxSafeBottom) {
      nextY -= bottom - maxSafeBottom;
    }
    const afterBottomTop = anchorBounds.minY * nextZoom + nextY;
    if (afterBottomTop < minSafeTop) {
      nextY += minSafeTop - afterBottomTop;
    }
  } else {
    nextY = usable.centerY - gy * nextZoom;
  }

  return {
    x: Math.round(nextX),
    y: Math.round(nextY),
    zoom: nextZoom,
  };
}

/**
 * 计算选中节点/连线或右侧检查栏展开改宽时的新视口（按需平移或温和缩放）：
 * - 聚焦模式（只看相邻）优先完整收纳中心卡与相邻卡片，避免无故放大裁掉邻居；
 * - 普通图选中节点时先容纳全部邻居，范围过宽时优先保证当前卡片及就近邻居居中可见，不卡在右缘；
 * - 选中连线（含 ?select= 进入）时在过小缩放下温和拉近，使两端卡片与连线居中可读；
 * - 返回 null 表示当前视口已完整清晰展示目标，不打扰用户当前视角。
 */
export function computeViewportPanForInspector(params: {
  readonly targetBounds: CanvasBoundsRect;
  readonly primaryBounds: CanvasBoundsRect;
  readonly nearBounds?: CanvasBoundsRect | null;
  readonly selectionKind?: GraphSelection['kind'];
  readonly isFocusMode?: boolean;
  readonly viewport: { readonly x: number; readonly y: number; readonly zoom: number };
  readonly canvasSize: { readonly width: number; readonly height: number };
  readonly inspectorMetrics: InspectorLayoutMetrics | null;
}): { readonly x: number; readonly y: number; readonly zoom: number } | null {
  const {
    targetBounds,
    primaryBounds,
    nearBounds = null,
    selectionKind = 'node',
    isFocusMode = false,
    viewport,
    canvasSize,
    inspectorMetrics,
  } = params;
  if (canvasSize.width <= 0 || canvasSize.height <= 0) {
    return null;
  }

  const usable = resolveUsableCanvasRect(canvasSize, inspectorMetrics);

  const centerBoundsAtZoom = (b: CanvasBoundsRect, zoom: number) => {
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    return {
      x: Math.round(usable.centerX - cx * zoom),
      y: Math.round(usable.centerY - cy * zoom),
      zoom,
    };
  };

  const toScreen = (b: CanvasBoundsRect, z: number) => ({
    left: b.minX * z + viewport.x,
    right: b.maxX * z + viewport.x,
    top: b.minY * z + viewport.y,
    bottom: b.maxY * z + viewport.y,
  });

  const fullW = Math.max(1, targetBounds.maxX - targetBounds.minX);
  const fullH = Math.max(1, targetBounds.maxY - targetBounds.minY);
  const fitFullZoom = Math.min((usable.width - 28) / fullW, (usable.height - 28) / fullH);

  // 聚焦邻居模式：直接完整收纳中心与相邻卡片，防止放大裁切邻居
  if (isFocusMode) {
    const focusZoom = Number(Math.max(0.34, Math.min(0.92, fitFullZoom)).toFixed(3));
    const next = centerBoundsAtZoom(targetBounds, focusZoom);
    if (
      Math.abs(next.x - viewport.x) < 4 &&
      Math.abs(next.y - viewport.y) < 4 &&
      Math.abs(next.zoom - viewport.zoom) < 0.02
    ) {
      return null;
    }
    return next;
  }

  // 选中连线（含 ?select= 定位）：若当前缩放偏小或两端未完全落入可用视口，则温和取景居中两端
  if (selectionKind === 'edge') {
    const edgeScreen = toScreen(targetBounds, viewport.zoom);
    const edgeVisible =
      edgeScreen.left >= usable.left &&
      edgeScreen.right <= usable.right &&
      edgeScreen.top >= usable.top &&
      edgeScreen.bottom <= usable.bottom;
    if (viewport.zoom < 0.68 || !edgeVisible) {
      const targetZoom = Math.max(0.45, Math.min(0.96, fitFullZoom));
      const next = centerBoundsAtZoom(targetBounds, Number(targetZoom.toFixed(3)));
      if (
        Math.abs(next.x - viewport.x) < 4 &&
        Math.abs(next.y - viewport.y) < 4 &&
        Math.abs(next.zoom - viewport.zoom) < 0.02
      ) {
        return null;
      }
      return next;
    }
    return null;
  }

  // 选中节点/分组：先看当前缩放下“选中卡片 + 全部直接邻居”是否已在可视区内或可通过纯平移容纳
  const fullScreen = toScreen(targetBounds, viewport.zoom);
  const fullWidthPx = fullScreen.right - fullScreen.left;
  const fullHeightPx = fullScreen.bottom - fullScreen.top;
  const fullFitsAtCurrentZoom = fullWidthPx <= usable.width && fullHeightPx <= usable.height;

  if (fullFitsAtCurrentZoom) {
    let dx = 0;
    let dy = 0;
    if (fullScreen.right > usable.right) dx = usable.right - fullScreen.right;
    if (fullScreen.left + dx < usable.left) dx = usable.left - fullScreen.left;
    if (fullScreen.bottom > usable.bottom) dy = usable.bottom - fullScreen.bottom;
    if (fullScreen.top + dy < usable.top) dy = usable.top - fullScreen.top;

    if (viewport.zoom < 0.56 && fitFullZoom >= 0.62) {
      const targetZoom = Math.min(0.92, fitFullZoom);
      return centerBoundsAtZoom(targetBounds, Number(targetZoom.toFixed(3)));
    }
    if (Math.abs(dx) < 4 && Math.abs(dy) < 4) {
      return null;
    }
    return {
      x: Math.round(viewport.x + dx),
      y: Math.round(viewport.y + dy),
      zoom: viewport.zoom,
    };
  }

  // 当前缩放下全部邻居会超出有效宽度：若在可读缩放底线（>= 0.46）内能一次看全，则温和缩放并居中
  const readableFloor = 0.46;
  if (fitFullZoom >= readableFloor) {
    const nextZoom = Number(
      Math.min(viewport.zoom, Math.max(readableFloor, fitFullZoom)).toFixed(3),
    );
    return centerBoundsAtZoom(targetBounds, nextZoom);
  }

  // 全部邻居跨度过宽时：优先取“当前卡片 + 就近几张邻居”在有效画布内居中，确保选中卡不贴在最右缘
  const focusRect = nearBounds ?? primaryBounds;
  const focusW = Math.max(1, focusRect.maxX - focusRect.minX);
  const focusH = Math.max(1, focusRect.maxY - focusRect.minY);
  const fitFocusZoom = Math.min((usable.width - 36) / focusW, (usable.height - 36) / focusH);
  const nextZoom = Number(
    Math.max(0.5, Math.min(Math.max(viewport.zoom, 0.56), Math.min(0.92, fitFocusZoom))).toFixed(3),
  );
  const centered = centerBoundsAtZoom(focusRect, nextZoom);

  // 再次确认选中主卡片左右留足 32px（保障连接点与视觉空间），绝不卡在右边缘
  const pRight = primaryBounds.maxX * centered.zoom + centered.x;
  let adjustedX = centered.x;
  if (pRight > usable.right - 32) {
    adjustedX -= pRight - (usable.right - 32);
  }
  if (primaryBounds.minX * centered.zoom + adjustedX < usable.left + 32) {
    adjustedX += usable.left + 32 - (primaryBounds.minX * centered.zoom + adjustedX);
  }

  if (
    Math.abs(adjustedX - viewport.x) < 4 &&
    Math.abs(centered.y - viewport.y) < 4 &&
    Math.abs(centered.zoom - viewport.zoom) < 0.02
  ) {
    return null;
  }

  return {
    x: Math.round(adjustedX),
    y: centered.y,
    zoom: centered.zoom,
  };
}

export interface ActiveEdgeMarkerInput {
  readonly edgeId: string;
  readonly sourcePoint: { readonly x: number; readonly y: number };
  readonly targetPoint: { readonly x: number; readonly y: number };
  readonly labelPoint: { readonly x: number; readonly y: number };
  readonly sourceMarkerPoint: { readonly x: number; readonly y: number };
  readonly targetMarkerPoint: { readonly x: number; readonly y: number };
  readonly summaryBadge: string;
  readonly hasMarkers: boolean;
  readonly isSelfLoop: boolean;
  readonly isSingleSelected: boolean;
}

export interface SimpleCardBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function rectsOverlap(a: CanvasBoundsRect, b: CanvasBoundsRect): boolean {
  return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
}

function estimateEdgeLabelPillBox(
  center: { readonly x: number; readonly y: number },
  text: string,
): CanvasBoundsRect {
  let textW = 0;
  for (let i = 0; i < text.length; i += 1) {
    textW += text.charCodeAt(i) > 0x2e7f ? 12.5 : 7.2;
  }
  const boxW = Math.min(220, Math.max(48, Math.ceil(textW) + 22));
  const boxH = 24;
  const pad = 10;
  return {
    minX: center.x - boxW / 2 - pad,
    maxX: center.x + boxW / 2 + pad,
    minY: center.y - boxH / 2 - pad,
    maxY: center.y + boxH / 2 + pad,
  };
}

function makeMarkerBox(point: { readonly x: number; readonly y: number }): CanvasBoundsRect {
  const halfW = 16;
  const halfH = 15;
  return {
    minX: point.x - halfW,
    maxX: point.x + halfW,
    minY: point.y - halfH,
    maxY: point.y + halfH,
  };
}

/**
 * 保守判定哪些高亮边具备充足空间展示两端 1/N 徽章：
 * 仅当两端徽章均不与本线或任意邻线的标签文字、可见卡片或其他已放徽章重叠时才显示，
 * 避免相邻多线展开时重复基数徽章压住标签。
 */
export function resolveVisibleEndpointMarkerEdges(
  activeEdges: readonly ActiveEdgeMarkerInput[],
  cardBoxes: readonly SimpleCardBox[],
): ReadonlySet<string> {
  const visible = new Set<string>();
  if (activeEdges.length === 0) {
    return visible;
  }

  const labelBoxes = activeEdges.map((edge) =>
    estimateEdgeLabelPillBox(edge.labelPoint, edge.summaryBadge),
  );
  const paddedCards: CanvasBoundsRect[] = cardBoxes.map((card) => ({
    minX: card.x - 6,
    maxX: card.x + card.width + 6,
    minY: card.y - 6,
    maxY: card.y + card.height + 6,
  }));
  const placedMarkers: CanvasBoundsRect[] = [];

  for (const edge of activeEdges) {
    if (!edge.hasMarkers || edge.isSelfLoop) {
      continue;
    }
    const chordLen = Math.hypot(
      edge.targetPoint.x - edge.sourcePoint.x,
      edge.targetPoint.y - edge.sourcePoint.y,
    );
    const minChord = edge.isSingleSelected ? 220 : 260;
    if (chordLen < minChord) {
      continue;
    }

    const srcBox = makeMarkerBox(edge.sourceMarkerPoint);
    const tgtBox = makeMarkerBox(edge.targetMarkerPoint);
    if (rectsOverlap(srcBox, tgtBox)) {
      continue;
    }

    const collides = (box: CanvasBoundsRect): boolean =>
      labelBoxes.some((lb) => rectsOverlap(box, lb)) ||
      paddedCards.some((card) => rectsOverlap(box, card)) ||
      placedMarkers.some((placed) => rectsOverlap(box, placed));

    if (collides(srcBox) || collides(tgtBox)) {
      continue;
    }

    visible.add(edge.edgeId);
    placedMarkers.push(srcBox, tgtBox);
  }

  return visible;
}

export type TypeGraphNodeReferenceKind = 'own' | 'public' | 'cross-group';

export interface TypeGraphVisibilityProjectionInput {
  readonly graph: TypeGraph;
  /** 当前具体分组；全部分组视图时传 null。 */
  readonly activeDomain: SessionDomain | null;
  readonly domains: readonly SessionDomain[];
  /** 单业务组视图下是否展示公共分组对象，默认 true。 */
  readonly showPublicGroup: boolean;
  /** 单业务组或公共分组视图下是否展示已授权的跨组直连邻居，默认 false。 */
  readonly showCrossGroup: boolean;
  readonly referenceIds?: ReadonlySet<string>;
  /** 聚焦模式下的中心节点 ID（非聚焦时传 null）；聚焦不会自动扩出未展开的外组。 */
  readonly focusNodeId: string | null;
}

export interface TypeGraphVisibilityProjection {
  readonly visibleNodes: readonly DefinitionHit[];
  readonly visibleGroups: readonly GraphGroup[];
  readonly visibleEdges: readonly GraphEdge[];
  /** 单业务组视图中属于公共分组的可见对象 ID 集合（含无关系的公共对象）。 */
  readonly publicNodeIds: ReadonlySet<string>;
  /** 单组或公共分组视图中已授权直连到本组的外组节点 ID 集合（不含经公共对象间接带入的其他业务组）。 */
  readonly crossGroupNodeIds: ReadonlySet<string>;
  /** 每个可见节点的归属类型，用于区分本组、公共分组与跨组引用展示。 */
  readonly nodeReferenceKinds: ReadonlyMap<string, TypeGraphNodeReferenceKind>;
}

/**
 * 按当前工作台范围（单业务组 / 公共分组 / 全部分组）与独立显隐开关投影可见节点和连线：
 * - 全部分组：展示授权全图，按节点稳定标识去重，确保每个公共定义只出现一份；
 * - 单业务组：默认显示本组 + 全部有权看到的公共对象（含无关系对象），显示内部边、本组对公共边和公共关系，
 *   公共端之间的链接按链接所属组过滤（仅保留本组或公共分组所属链接），不经公共对象引入其他业务组；
 * - 公共分组：默认仅显示公共对象和公共分组自身所属链接；
 * - 跨组直连默认关闭，仅主动展开已授权直连邻居及相关边，外组节点作引用。
 */
export function projectTypeGraphVisibility(
  input: TypeGraphVisibilityProjectionInput,
): TypeGraphVisibilityProjection {
  const { graph, activeDomain, domains, showPublicGroup, showCrossGroup, focusNodeId } = input;

  // 按稳定 ID 去重，确保每个公共对象在全图或单组图中只出现一份
  const uniqueNodes: DefinitionHit[] = [];
  const seenNodeIds = new Set<string>();
  for (const node of graph.nodes) {
    if (!seenNodeIds.has(node.id)) {
      seenNodeIds.add(node.id);
      uniqueNodes.push(node);
    }
  }

  const visibleGroups = graph.groups.filter((group) => group.collapsed);

  // 全部分组视图：展示授权全图
  if (!activeDomain) {
    const visibleItemIds = new Set<string>();
    const nodeReferenceKinds = new Map<string, TypeGraphNodeReferenceKind>();
    const publicDomainIds = new Set(domains.filter((d) => d.isPublic).map((d) => d.id));
    for (const node of uniqueNodes) {
      visibleItemIds.add(node.id);
      nodeReferenceKinds.set(node.id, publicDomainIds.has(node.domainId) ? 'public' : 'own');
    }
    for (const group of visibleGroups) {
      visibleItemIds.add(group.id);
    }
    const visibleEdges = graph.edges.filter(
      (edge) => visibleItemIds.has(edge.from) && visibleItemIds.has(edge.to),
    );
    return {
      visibleNodes: uniqueNodes,
      visibleGroups,
      visibleEdges,
      publicNodeIds: new Set<string>(),
      crossGroupNodeIds: new Set<string>(),
      nodeReferenceKinds,
    };
  }

  const activeId = activeDomain.id;
  const isPublicActive = activeDomain.isPublic;
  const publicDomainIds = new Set(domains.filter((d) => d.isPublic).map((d) => d.id));

  const ownItemIds = new Set<string>();
  for (const node of uniqueNodes) {
    if (node.domainId === activeId) {
      ownItemIds.add(node.id);
    }
  }
  for (const group of visibleGroups) {
    if (group.domainId === activeId) {
      ownItemIds.add(group.id);
    }
  }

  // 仅收集与本组直接相连的授权邻居，防止同一公共对象把其他无关业务组带入当前业务组
  const directOwnNeighborIds = new Set<string>();
  for (const edge of graph.edges) {
    const fromOwn = ownItemIds.has(edge.from);
    const toOwn = ownItemIds.has(edge.to);
    if (edge.links.some((link) => link.domainId === activeId)) {
      directOwnNeighborIds.add(edge.from);
      directOwnNeighborIds.add(edge.to);
    }
    if (fromOwn && !toOwn) {
      directOwnNeighborIds.add(edge.to);
    } else if (toOwn && !fromOwn) {
      directOwnNeighborIds.add(edge.from);
    }
  }

  const publicNodeIds = new Set<string>();
  const crossGroupNodeIds = new Set<string>();
  for (const node of uniqueNodes) {
    if (node.domainId === activeId) {
      continue;
    }
    if (!isPublicActive && publicDomainIds.has(node.domainId)) {
      publicNodeIds.add(node.id);
      continue;
    }
    if (directOwnNeighborIds.has(node.id) || node.id === focusNodeId) {
      crossGroupNodeIds.add(node.id);
    }
  }

  const visibleNodes: DefinitionHit[] = [];
  const nodeReferenceKinds = new Map<string, TypeGraphNodeReferenceKind>();
  for (const node of uniqueNodes) {
    if (node.domainId === activeId) {
      visibleNodes.push(node);
      nodeReferenceKinds.set(node.id, 'own');
    } else if (publicNodeIds.has(node.id)) {
      if (showPublicGroup || node.id === focusNodeId || input.referenceIds?.has(node.id)) {
        visibleNodes.push(node);
        nodeReferenceKinds.set(node.id, 'public');
      }
    } else if (crossGroupNodeIds.has(node.id) || input.referenceIds?.has(node.id)) {
      if (showCrossGroup || node.id === focusNodeId || input.referenceIds?.has(node.id)) {
        visibleNodes.push(node);
        nodeReferenceKinds.set(node.id, 'cross-group');
      }
    }
  }

  const visibleItemIds = new Set<string>();
  for (const node of visibleNodes) visibleItemIds.add(node.id);
  for (const group of visibleGroups) visibleItemIds.add(group.id);

  const classifyItem = (id: string): TypeGraphNodeReferenceKind | null => {
    if (ownItemIds.has(id)) return 'own';
    if (publicNodeIds.has(id)) return 'public';
    if (crossGroupNodeIds.has(id)) return 'cross-group';
    return null;
  };

  const isOwnedByActiveOrPublic = (domainId: string): boolean =>
    domainId === activeId || publicDomainIds.has(domainId);

  const visibleEdges: GraphEdge[] = [];
  for (const edge of graph.edges) {
    if (!visibleItemIds.has(edge.from) || !visibleItemIds.has(edge.to)) {
      continue;
    }
    const fromKind = classifyItem(edge.from);
    const toKind = classifyItem(edge.to);
    if (!fromKind || !toKind) {
      continue;
    }

    // 1. 公共端之间的链接（单业务组中 public↔public，或公共分组自身中 own↔own）：按链接所属组过滤
    const isPublicToPublic =
      (fromKind === 'public' && toKind === 'public') ||
      (isPublicActive && fromKind === 'own' && toKind === 'own');
    if (isPublicToPublic) {
      if (edge.links.length === 0) {
        visibleEdges.push(edge);
        continue;
      }
      const filteredLinks = edge.links.filter((link) => isOwnedByActiveOrPublic(link.domainId));
      if (filteredLinks.length > 0) {
        visibleEdges.push({ ...edge, links: filteredLinks, count: filteredLinks.length });
      }
      continue;
    }

    // 2. 不涉及本组的边（如外组↔公共、外组↔外组）：仅保留归属本组的链接，不带入无关外组关系
    if (fromKind !== 'own' && toKind !== 'own') {
      if (edge.links.length === 0) {
        continue;
      }
      const filteredLinks = edge.links.filter((link) => link.domainId === activeId);
      if (filteredLinks.length > 0) {
        visibleEdges.push({ ...edge, links: filteredLinks, count: filteredLinks.length });
      }
      continue;
    }

    // 3. 本组内部边与本组↔公共边：未展开跨组直连时仅保留本组或公共分组所属链接
    if (fromKind !== 'cross-group' && toKind !== 'cross-group') {
      if (edge.links.length === 0 || showCrossGroup) {
        visibleEdges.push(edge);
        continue;
      }
      const filteredLinks = edge.links.filter((link) => isOwnedByActiveOrPublic(link.domainId));
      if (filteredLinks.length > 0) {
        visibleEdges.push({ ...edge, links: filteredLinks, count: filteredLinks.length });
      }
      continue;
    }

    // 4. 本组↔跨组直连边：仅当跨组直连已展开（或中心节点本身为该跨组节点）时保留
    visibleEdges.push(edge);
  }

  return {
    visibleNodes,
    visibleGroups,
    visibleEdges,
    publicNodeIds,
    crossGroupNodeIds,
    nodeReferenceKinds,
  };
}

/**
 * 校验某组当前或保存的画布视口在当前画布尺寸与可见卡片包围盒下是否仍合理可见：
 * - 自动适应视口（userAdjusted !== true）：当窗口显著缩小或浮层检查栏遮挡导致卡片越出有效可视区且重新适应可改善时返回 false；
 * - 用户手动平移/缩放视口（userAdjusted === true）：尊重用户视角，仅当缩放越界或整图几乎落出有效画布外时返回 false。
 */
export function isViewportReasonableForBounds(params: {
  readonly viewport: { readonly x: number; readonly y: number; readonly zoom: number };
  readonly graphBounds: CanvasBoundsRect | null;
  readonly canvasSize: { readonly width: number; readonly height: number };
  readonly inspectorMetrics?: InspectorLayoutMetrics | null;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly userAdjusted?: boolean;
}): boolean {
  const {
    viewport,
    graphBounds,
    canvasSize,
    inspectorMetrics = null,
    minZoom,
    maxZoom,
    userAdjusted = false,
  } = params;
  if (
    !graphBounds ||
    canvasSize.width <= 0 ||
    canvasSize.height <= 0 ||
    !Number.isFinite(viewport.x) ||
    !Number.isFinite(viewport.y) ||
    !Number.isFinite(viewport.zoom)
  ) {
    return false;
  }
  if (viewport.zoom < minZoom - 0.001 || viewport.zoom > maxZoom + 0.001) {
    return false;
  }

  const usable = resolveUsableCanvasRect(canvasSize, inspectorMetrics);
  const screenLeft = graphBounds.minX * viewport.zoom + viewport.x;
  const screenRight = graphBounds.maxX * viewport.zoom + viewport.x;
  const screenTop = graphBounds.minY * viewport.zoom + viewport.y;
  const screenBottom = graphBounds.maxY * viewport.zoom + viewport.y;

  const overlapX = Math.min(screenRight, usable.right) - Math.max(screenLeft, usable.left);
  const overlapY = Math.min(screenBottom, usable.bottom) - Math.max(screenTop, usable.top);

  if (overlapX < 40 || overlapY < 40) {
    return false;
  }

  if (userAdjusted) {
    return true;
  }

  const tolerance = 16;
  const clipped =
    screenLeft < usable.left - tolerance ||
    screenRight > usable.right + tolerance ||
    screenTop < usable.top - tolerance ||
    screenBottom > usable.bottom + tolerance;

  if (!clipped) {
    return true;
  }

  const graphW = Math.max(1, graphBounds.maxX - graphBounds.minX);
  const graphH = Math.max(1, graphBounds.maxY - graphBounds.minY);
  const idealZoom = Math.min(
    1.05,
    Math.max(minZoom, Math.min((usable.width - 16) / graphW, (usable.height - 16) / graphH)),
  );
  const fitsAtCurrentZoom =
    graphW * viewport.zoom <= usable.width + 12 && graphH * viewport.zoom <= usable.height + 12;

  if (fitsAtCurrentZoom || viewport.zoom > idealZoom * 1.04) {
    return false;
  }

  return true;
}

/**
 * 用户手动平移/缩放后因视口大幅缩小导致整图跑出有效可视区时，保留其缩放比例将图温和拉回可见范围。
 */
export function computeViewportRecoveryForManualView(params: {
  readonly viewport: { readonly x: number; readonly y: number; readonly zoom: number };
  readonly graphBounds: CanvasBoundsRect;
  readonly canvasSize: { readonly width: number; readonly height: number };
  readonly inspectorMetrics?: InspectorLayoutMetrics | null;
  readonly minZoom: number;
  readonly maxZoom: number;
}): { readonly x: number; readonly y: number; readonly zoom: number } {
  const { viewport, graphBounds, canvasSize, inspectorMetrics = null, minZoom, maxZoom } = params;
  const usable = resolveUsableCanvasRect(canvasSize, inspectorMetrics);
  const zoom = Math.max(minZoom, Math.min(maxZoom, viewport.zoom));
  const screenLeft = graphBounds.minX * zoom + viewport.x;
  const screenRight = graphBounds.maxX * zoom + viewport.x;
  const screenTop = graphBounds.minY * zoom + viewport.y;
  const screenBottom = graphBounds.maxY * zoom + viewport.y;

  let nextX = viewport.x;
  let nextY = viewport.y;

  if (screenRight - screenLeft <= usable.width) {
    if (screenRight > usable.right) nextX -= screenRight - usable.right;
    if (screenLeft + (nextX - viewport.x) < usable.left) {
      nextX = usable.left - graphBounds.minX * zoom;
    }
  } else {
    const cx = (graphBounds.minX + graphBounds.maxX) / 2;
    nextX = usable.centerX - cx * zoom;
  }

  if (screenBottom - screenTop <= usable.height) {
    if (screenBottom > usable.bottom) nextY -= screenBottom - usable.bottom;
    if (screenTop + (nextY - viewport.y) < usable.top) {
      nextY = usable.top - graphBounds.minY * zoom;
    }
  } else {
    const cy = (graphBounds.minY + graphBounds.maxY) / 2;
    nextY = usable.centerY - cy * zoom;
  }

  return {
    x: Math.round(nextX),
    y: Math.round(nextY),
    zoom,
  };
}
