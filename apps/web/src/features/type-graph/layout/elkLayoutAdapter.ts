// 类型图 ELK 分层布局局部适配器：在 Web Worker 中异步执行，支持普通分层、部分已存坐标无冲突叠加与聚焦邻居布局，并严格终止废弃 Worker。
import ELK, { type ElkExtendedEdge, type ElkNode } from 'elkjs/lib/elk-api.js';
import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url';
import type { GraphEdge, GraphPosition } from '../../../shared/api/typeGraph';
import { type Cluster, placeClusters } from './clusterPlacement';
import { chooseLayout, type PlacementEdge } from './layoutQuality';

export type GraphLayoutMode = 'hierarchy' | 'focus';
export type GraphLayoutDirection = 'RIGHT' | 'DOWN';

export interface LayoutNodeInput {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  /** 可选所属分组标识，用于“全部分组”视图按稳定分组适度聚集排布。 */
  readonly domainId?: string;
  /** 公共分组独立成块，按实际关联靠近引用者。 */
  readonly isPublic?: boolean;
}

export interface ComputeGraphLayoutInput {
  readonly nodes: readonly LayoutNodeInput[];
  readonly edges: readonly (GraphEdge & PlacementEdge)[];
  readonly mode: GraphLayoutMode;
  /** 聚焦模式下的中心对象 ID：引用它的放左侧，它引用的放右侧。 */
  readonly focusNodeId?: string | null;
  /** 可选已保存坐标；若全部节点已有坐标且非强制重排则直接沿用，仅有部分坐标时在 ELK 基线之上叠加并仅错开冲突节点。 */
  readonly savedPositions?: readonly GraphPosition[];
  /** true 表示用户显式触发“整理布局”，忽略旧坐标并按画布宽高比全量重算。 */
  readonly forceRelayout?: boolean;
  /** 画布可视区域宽高比（width / height），用于自动排布与整理布局确定比例。 */
  readonly viewportAspectRatio?: number;
  /** true 时按稳定分组（公共分组与各业务分组）适度聚集排布并避免簇间重叠，用于全部分组总览视图。 */
  readonly clusterByDomain?: boolean;
}

export interface LayoutPositionMap {
  readonly positions: ReadonlyMap<string, { readonly x: number; readonly y: number }>;
  readonly direction: GraphLayoutDirection;
  readonly usedSavedPositions: boolean;
}

export interface TypeGraphLayoutAdapter {
  computeLayout: (input: ComputeGraphLayoutInput) => Promise<LayoutPositionMap>;
  terminate: () => void;
}

type ElkInstance = InstanceType<typeof ELK>;

interface PlacedBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 在普通域/组视图中按外键“一到多”确定 ELK 分层方向，主数据自然落左、明细落右。 */
function resolveHierarchyEdgeDirection(edge: GraphEdge): readonly [string, string] {
  if (edge.links.length === 0) {
    return [edge.from, edge.to];
  }
  let forwardVotes = 0;
  let reverseVotes = 0;

  for (const link of edge.links) {
    const isOneToMany =
      link.cardinality === 'oneToMany' || (link.toLimit === 'one' && link.fromLimit === 'many');
    const weight = link.sourceKind === 'fk' ? 2 : 1;
    if (isOneToMany) {
      if (link.from === edge.from) {
        forwardVotes += weight;
      } else {
        reverseVotes += weight;
      }
    }
  }

  if (reverseVotes > forwardVotes) {
    return [edge.to, edge.from];
  }
  return [edge.from, edge.to];
}

/** 聚焦模式：按引用方向分层——引用聚焦对象的放左侧，聚焦对象居中，被聚焦对象引用的放右侧；留足列距以容纳连线标注。 */
function computeFocusStarLayout(
  nodes: readonly LayoutNodeInput[],
  edges: readonly GraphEdge[],
  focusNodeId: string,
): Map<string, { readonly x: number; readonly y: number }> {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const focusNode = nodeById.get(focusNodeId);
  if (!focusNode) {
    return computeDeterministicGridFallback(nodes);
  }

  const leftIds: string[] = [];
  const rightIds: string[] = [];
  const placed = new Set<string>([focusNodeId]);

  for (const edge of edges) {
    if (edge.from === edge.to) {
      continue;
    }
    const otherId = edge.from === focusNodeId ? edge.to : edge.to === focusNodeId ? edge.from : null;
    if (!otherId || placed.has(otherId) || !nodeById.has(otherId)) {
      continue;
    }

    let otherReferencesFocus = 0;
    let focusReferencesOther = 0;
    for (const link of edge.links) {
      if (link.sourceKind === 'fk') {
        if (link.from === focusNodeId && link.to === otherId) {
          otherReferencesFocus += 2;
        } else if (link.to === focusNodeId && link.from === otherId) {
          focusReferencesOther += 2;
        }
      } else if (link.to === focusNodeId && link.from === otherId) {
        otherReferencesFocus += 1;
      } else if (link.from === focusNodeId && link.to === otherId) {
        focusReferencesOther += 1;
      }
    }

    placed.add(otherId);
    if (otherReferencesFocus > focusReferencesOther) {
      leftIds.push(otherId);
    } else if (focusReferencesOther > otherReferencesFocus) {
      rightIds.push(otherId);
    } else if (leftIds.length <= rightIds.length) {
      leftIds.push(otherId);
    } else {
      rightIds.push(otherId);
    }
  }

  for (const node of nodes) {
    if (!placed.has(node.id)) {
      placed.add(node.id);
      if (leftIds.length <= rightIds.length) {
        leftIds.push(node.id);
      } else {
        rightIds.push(node.id);
      }
    }
  }

  const colGap = 188;
  const rowGap = 60;
  const centerX = 420;
  const maxColCount = Math.max(1, leftIds.length, rightIds.length);
  const totalHeight = maxColCount * (focusNode.height + rowGap) - rowGap;
  const centerY = Math.max(100, Math.round((totalHeight - focusNode.height) / 2) + 100);

  const positions = new Map<string, { readonly x: number; readonly y: number }>();
  positions.set(focusNodeId, { x: centerX, y: centerY });

  const placeColumn = (ids: readonly string[], x: number): void => {
    const colHeight = ids.reduce((acc, id, idx) => {
      const h = nodeById.get(id)?.height ?? focusNode.height;
      return acc + h + (idx > 0 ? rowGap : 0);
    }, 0);
    let y = Math.round(centerY + focusNode.height / 2 - colHeight / 2);
    for (const id of ids) {
      const node = nodeById.get(id);
      if (!node) {
        continue;
      }
      positions.set(id, { x, y });
      y += node.height + rowGap;
    }
  };

  const leftWidth = leftIds.reduce((m, id) => Math.max(m, nodeById.get(id)?.width ?? 212), 212);
  placeColumn(leftIds, Math.round(centerX - colGap - leftWidth));
  placeColumn(rightIds, Math.round(centerX + focusNode.width + colGap));

  return positions;
}

/** Worker 不可用环境下的确定性降级排布（如无 Worker 的测试运行时）。 */
function computeDeterministicGridFallback(
  nodes: readonly LayoutNodeInput[],
): Map<string, { readonly x: number; readonly y: number }> {
  const positions = new Map<string, { readonly x: number; readonly y: number }>();
  const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length * 1.4)));
  const colStep = Math.max(340, ...nodes.map((n) => n.width + 128));
  const rowStep = Math.max(124, ...nodes.map((n) => n.height + 56));
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    positions.set(node.id, { x: 60 + col * colStep, y: 60 + row * rowStep });
  }
  return positions;
}

function collidesWithPlaced(
  x: number,
  y: number,
  width: number,
  height: number,
  occupied: readonly PlacedBox[],
  gapX = 36,
  gapY = 28,
): boolean {
  for (const box of occupied) {
    if (
      x < box.x + box.width + gapX &&
      x + width + gapX > box.x &&
      y < box.y + box.height + gapY &&
      y + height + gapY > box.y
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 将部分已保存坐标叠加到正常 ELK 分层基线上：
 * 已保存卡片保持原坐标不动，未保存卡片优先留在各自的 ELK 分层位置，仅当与已保存卡片发生碰撞时就近错开。
 */
function mergeSavedPositionsWithBaseline(
  baseline: ReadonlyMap<string, { readonly x: number; readonly y: number }>,
  savedMap: ReadonlyMap<string, { readonly x: number; readonly y: number }>,
  allNodes: readonly LayoutNodeInput[],
): Map<string, { readonly x: number; readonly y: number }> {
  const merged = new Map<string, { readonly x: number; readonly y: number }>();
  const occupied: PlacedBox[] = [];
  const unpositioned: LayoutNodeInput[] = [];

  for (const node of allNodes) {
    const saved = savedMap.get(node.id);
    if (saved) {
      merged.set(node.id, saved);
      occupied.push({ x: saved.x, y: saved.y, width: node.width, height: node.height });
    } else {
      unpositioned.push(node);
    }
  }

  unpositioned.sort((a, b) => {
    const pa = baseline.get(a.id);
    const pb = baseline.get(b.id);
    const dx = (pa?.x ?? 0) - (pb?.x ?? 0);
    if (dx !== 0) return dx;
    const dy = (pa?.y ?? 0) - (pb?.y ?? 0);
    if (dy !== 0) return dy;
    return a.id.localeCompare(b.id);
  });

  for (const node of unpositioned) {
    const base = baseline.get(node.id) ?? { x: 60, y: 60 };
    if (!collidesWithPlaced(base.x, base.y, node.width, node.height, occupied)) {
      merged.set(node.id, base);
      occupied.push({ x: base.x, y: base.y, width: node.width, height: node.height });
      continue;
    }

    // 发生碰撞时优先在同层上下错开，再向外扩圈寻找最近空位
    const stepY = node.height + 44;
    const stepX = node.width + 76;
    let chosen: { readonly x: number; readonly y: number } | null = null;

    for (let ring = 1; ring <= 10 && !chosen; ring += 1) {
      const candidates: Array<{ x: number; y: number }> = [
        { x: base.x, y: base.y + ring * stepY },
        { x: base.x, y: base.y - ring * stepY },
        { x: base.x + ring * stepX, y: base.y },
        { x: base.x - ring * stepX, y: base.y },
      ];
      for (let d = 1; d <= ring; d += 1) {
        candidates.push(
          { x: base.x + d * stepX, y: base.y + ring * stepY },
          { x: base.x + d * stepX, y: base.y - ring * stepY },
          { x: base.x - d * stepX, y: base.y + ring * stepY },
          { x: base.x - d * stepX, y: base.y - ring * stepY },
        );
      }

      let bestDist = Number.POSITIVE_INFINITY;
      for (const cand of candidates) {
        if (collidesWithPlaced(cand.x, cand.y, node.width, node.height, occupied)) {
          continue;
        }
        const d2 = (cand.x - base.x) ** 2 + (cand.y - base.y) ** 2;
        if (d2 < bestDist) {
          bestDist = d2;
          chosen = { x: Math.round(cand.x), y: Math.round(cand.y) };
        }
      }
    }

    // 密集手工布局中十圈都没有空位时放在整图外侧，不能退回已经碰撞的位置。
    const finalPos = chosen ?? {
      x: Math.ceil(Math.max(...occupied.map((box) => box.x + box.width)) + 76),
      y: Math.round(base.y),
    };
    merged.set(node.id, finalPos);
    occupied.push({ x: finalPos.x, y: finalPos.y, width: node.width, height: node.height });
  }

  return merged;
}

function buildElkGraphPayload(
  nodes: readonly LayoutNodeInput[],
  edges: readonly GraphEdge[],
  direction: GraphLayoutDirection,
  viewportAspectRatio: number,
  rootId = 'type-graph-root',
): ElkNode {
  const nodeIds = new Set(nodes.map((n) => n.id));
  const elkEdges: ElkExtendedEdge[] = [];
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i]!;
    if (edge.from === edge.to || !nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      continue;
    }
    const [source, target] = resolveHierarchyEdgeDirection(edge);
    elkEdges.push({
      id: `e_${i}_${source}_${target}`,
      sources: [source],
      targets: [target],
    });
  }

  const layoutOptions: Record<string, string> = {
    'elk.algorithm': 'layered',
    'elk.direction': direction,
    // 层内为跨层直线留出可见通道；缩短层间距，避免适应窗口后卡片和关系数过小。
    'elk.spacing.nodeNode': '64',
    'elk.spacing.edgeNode': direction === 'RIGHT' ? '84' : '56',
    'elk.layered.spacing.nodeNodeBetweenLayers': direction === 'RIGHT' ? '104' : '96',
    'elk.layered.spacing.edgeNodeBetweenLayers': '40',
    'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    'elk.separateConnectedComponents': 'true',
    'elk.spacing.componentComponent': '76',
    'elk.aspectRatio': String(Math.max(0.9, Math.min(2.2, viewportAspectRatio || 1.6))),
  };

  if (direction === 'RIGHT' && nodes.length >= 12) {
    layoutOptions['elk.layered.wrapping.strategy'] = 'SINGLE_EDGE';
    layoutOptions['elk.layered.wrapping.cutting.strategy'] = 'MSD';
  }

  return {
    id: rootId,
    layoutOptions,
    children: nodes.map((node) => ({
      id: node.id,
      width: node.width,
      height: node.height,
    })),
    edges: elkEdges,
  };
}

interface DomainClusterBucket {
  readonly key: string;
  readonly isPublic: boolean;
  readonly nodes: LayoutNodeInput[];
}

/** 按稳定分组分簇排布并做无重叠簇级装箱：公共分组独立成簇，各业务分组各自适度聚集。 */
async function computeDomainClusteredBaseline(params: {
  readonly nodes: readonly LayoutNodeInput[];
  readonly edges: readonly GraphEdge[];
  readonly direction: GraphLayoutDirection;
  readonly viewportAspectRatio: number;
  readonly runElk: (elkGraph: ElkNode) => Promise<Map<string, { readonly x: number; readonly y: number }> | null>;
}): Promise<Map<string, { readonly x: number; readonly y: number }>> {
  const { nodes, edges, direction, viewportAspectRatio, runElk } = params;
  const bucketMap = new Map<string, DomainClusterBucket>();
  for (const node of nodes) {
    const key = node.domainId?.trim() || '__default__';
    let bucket = bucketMap.get(key);
    if (!bucket) {
      bucket = { key, isPublic: Boolean(node.isPublic), nodes: [] };
      bucketMap.set(key, bucket);
    }
    bucket.nodes.push(node);
  }

  const clusters = [...bucketMap.values()].sort((a, b) => {
    if (a.isPublic !== b.isPublic) {
      return a.isPublic ? -1 : 1;
    }
    return a.key.localeCompare(b.key);
  });

  const laidOutClusters: Cluster[] = [];

  for (const cluster of clusters) {
    const clusterNodes = [...cluster.nodes].sort((a, b) => a.id.localeCompare(b.id));
    const clusterIdSet = new Set(clusterNodes.map((n) => n.id));
    const intraEdges = edges.filter(
      (edge) => clusterIdSet.has(edge.from) && clusterIdSet.has(edge.to),
    );

    const elkGraph = buildElkGraphPayload(
      clusterNodes,
      intraEdges,
      direction,
      1.35,
      `cluster_${cluster.key}`,
    );
    const rawMap = clusterNodes.length === 1
      ? computeDeterministicGridFallback(clusterNodes)
      : (await runElk(elkGraph)) ?? computeDeterministicGridFallback(clusterNodes);

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    for (const node of clusterNodes) {
      const pos = rawMap.get(node.id) ?? { x: 0, y: 0 };
      if (pos.x < minX) minX = pos.x;
      if (pos.y < minY) minY = pos.y;
      if (pos.x + node.width > maxX) maxX = pos.x + node.width;
      if (pos.y + node.height > maxY) maxY = pos.y + node.height;
    }

    const originX = Number.isFinite(minX) ? minX : 0;
    const originY = Number.isFinite(minY) ? minY : 0;
    const items = clusterNodes.map((node) => {
      const pos = rawMap.get(node.id) ?? { x: originX, y: originY };
      return {
        id: node.id,
        width: node.width,
        height: node.height,
        x: Math.round(pos.x - originX),
        y: Math.round(pos.y - originY),
      };
    });

    laidOutClusters.push({
      key: cluster.key,
      isPublic: cluster.isPublic,
      hasInternalLinks: intraEdges.some((edge) => edge.from !== edge.to),
      width: Math.max(1, Math.round(maxX - originX)),
      height: Math.max(1, Math.round(maxY - originY)),
      items,
    });
  }

  return placeClusters(laidOutClusters, edges, viewportAspectRatio, direction === 'RIGHT' ? 'x' : 'y');
}

/** 创建独立隔离的 ELK Web Worker 布局适配器，按生命周期复用并在卸载时终止 Worker。 */
export function createElkLayoutAdapter(): TypeGraphLayoutAdapter {
  let elkInstance: ElkInstance | null = null;
  let inFlightCount = 0;

  const ensureElk = (): ElkInstance | null => {
    if (typeof Worker === 'undefined') {
      return null;
    }
    if (!elkInstance) {
      elkInstance = new ELK({ workerUrl: elkWorkerUrl });
    }
    return elkInstance;
  };

  const terminate = (): void => {
    if (elkInstance) {
      elkInstance.terminateWorker();
      elkInstance = null;
    }
    inFlightCount = 0;
  };

  const computeLayout = async (input: ComputeGraphLayoutInput): Promise<LayoutPositionMap> => {
    const {
      nodes,
      edges,
      mode,
      focusNodeId = null,
      savedPositions = [],
      forceRelayout = false,
      viewportAspectRatio = 1.6,
      clusterByDomain = false,
    } = input;

    if (nodes.length === 0) {
      return { positions: new Map(), direction: 'RIGHT', usedSavedPositions: false };
    }

    const direction: GraphLayoutDirection =
      forceRelayout && mode !== 'focus' && viewportAspectRatio < 0.92 ? 'DOWN' : 'RIGHT';

    // 收集当前可见节点中有效的已保存坐标
    const nodeIds = new Set(nodes.map((n) => n.id));
    const savedMap = new Map<string, { readonly x: number; readonly y: number }>();
    if (!forceRelayout && mode === 'hierarchy' && savedPositions.length > 0) {
      for (const pos of savedPositions) {
        if (nodeIds.has(pos.id) && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
          savedMap.set(pos.id, { x: pos.x, y: pos.y });
        }
      }
      // 全部节点都已有已存坐标时直接沿用，无需启动 Worker
      if (savedMap.size === nodes.length) {
        return {
          positions: savedMap,
          direction: 'RIGHT',
          usedSavedPositions: true,
        };
      }
    }

    // 聚焦邻居视图：中心卡片居中，引用方在左、被引用方在右
    if (mode === 'focus' && focusNodeId) {
      return {
        positions: computeFocusStarLayout(nodes, edges, focusNodeId),
        direction: 'RIGHT',
        usedSavedPositions: false,
      };
    }

    if (inFlightCount > 0 && elkInstance) {
      elkInstance.terminateWorker();
      elkInstance = null;
      inFlightCount = 0;
    }

    const finalizeWithSaved = (
      baseline: Map<string, { readonly x: number; readonly y: number }>,
    ): LayoutPositionMap => {
      if (savedMap.size > 0) {
        return {
          positions: mergeSavedPositionsWithBaseline(baseline, savedMap, nodes),
          direction,
          usedSavedPositions: true,
        };
      }
      return {
        positions: baseline,
        direction,
        usedSavedPositions: false,
      };
    };

    const runElk = async (
      elkGraph: ElkNode,
    ): Promise<Map<string, { readonly x: number; readonly y: number }> | null> => {
      const elk = ensureElk();
      if (!elk) {
        return null;
      }
      inFlightCount += 1;
      try {
        const laidOut = await elk.layout(elkGraph);
        const baseline = new Map<string, { readonly x: number; readonly y: number }>();
        for (const child of laidOut.children ?? []) {
          baseline.set(child.id, {
            x: Math.round(child.x ?? 0),
            y: Math.round(child.y ?? 0),
          });
        }
        return baseline;
      } catch {
        return null;
      } finally {
        inFlightCount = Math.max(0, inFlightCount - 1);
      }
    };

    if (clusterByDomain) {
      const businesses = new Set(nodes.filter((n) => !n.isPublic).map((n) => n.domainId));
      const oneCardPerGroup = new Set(nodes.map((n) => n.domainId)).size === nodes.length;
      if (businesses.size > 1 && !oneCardPerGroup) {
        const clustered = await computeDomainClusteredBaseline({
          nodes, edges, direction, viewportAspectRatio, runElk,
        });
        return finalizeWithSaved(clustered);
      }

      // 单业务组与公共对象一同分层。折叠后每组只剩一张卡时也按组间连接排。
      const ordered = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
      const layout = (items: LayoutNodeInput[]) =>
        runElk(buildElkGraphPayload(items, edges, direction, viewportAspectRatio));
      const baseline = await layout(ordered);
      if (!baseline) return finalizeWithSaved(computeDeterministicGridFallback(ordered));
      // 同层顺序会影响长直线。只再试一次反向输入，保持业务层次方向不变。
      if (ordered.length > 2 && edges.length > 1) {
        const alternate = await layout([...ordered].reverse());
        if (alternate) {
          return finalizeWithSaved(chooseLayout([baseline, alternate], nodes, edges, viewportAspectRatio));
        }
      }
      return finalizeWithSaved(baseline);
    }

    const elkGraph = buildElkGraphPayload(nodes, edges, direction, viewportAspectRatio);
    const baseline = (await runElk(elkGraph)) ?? computeDeterministicGridFallback(nodes);
    return finalizeWithSaved(baseline);
  };

  return { computeLayout, terminate };
}
