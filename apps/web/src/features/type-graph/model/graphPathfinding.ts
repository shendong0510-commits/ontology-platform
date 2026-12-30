// 类型图可见路径查询纯逻辑：仅沿已展开且有权查看的对象节点与真实关系边执行最短路径搜索，严禁穿透折叠分组或未授权节点。
import type { DefinitionHit, GraphEdge, GraphGroup } from '../../../shared/api/typeGraph';
import { buildGraphEdgeId } from './graphModel';

export interface GraphPathStep {
  readonly fromId: string;
  readonly toId: string;
  readonly edgeId: string;
  readonly edge: GraphEdge;
}

export interface GraphPathChain {
  readonly nodeIds: readonly string[];
  readonly steps: readonly GraphPathStep[];
}

export interface PathQueryResult {
  readonly startNodeId: string;
  readonly endNodeId: string;
  readonly found: boolean;
  readonly paths: readonly GraphPathChain[];
  readonly highlightNodeIds: ReadonlySet<string>;
  readonly highlightEdgeIds: ReadonlySet<string>;
  /** 当前存在未展开的折叠分组时标注，供界面提供“展开全部后重查”而非伪造跨组路径。 */
  readonly hasCollapsedGroups: boolean;
}

const MAX_SHORTEST_PATHS = 3;

/**
 * 在当前可见的已展开对象节点间查找最短真实关系链：
 * - 只遍历 visibleNodes 中的对象 ID，不把折叠分组节点作为中转桥梁；
 * - 只沿具备真实可见链接（links.length > 0）的边前进；
 * - 起点与终点相同时仅在存在自环边时返回单跳自环链。
 */
export function findShortestVisiblePaths(params: {
  readonly startNodeId: string;
  readonly endNodeId: string;
  readonly visibleNodes: readonly DefinitionHit[];
  readonly visibleGroups: readonly GraphGroup[];
  readonly visibleEdges: readonly GraphEdge[];
  readonly maxPaths?: number;
}): PathQueryResult {
  const {
    startNodeId,
    endNodeId,
    visibleNodes,
    visibleGroups,
    visibleEdges,
    maxPaths = MAX_SHORTEST_PATHS,
  } = params;

  const hasCollapsedGroups = visibleGroups.some((g) => g.collapsed);
  const expandedNodeIds = new Set(visibleNodes.map((n) => n.id));

  if (!expandedNodeIds.has(startNodeId) || !expandedNodeIds.has(endNodeId)) {
    return {
      startNodeId,
      endNodeId,
      found: false,
      paths: [],
      highlightNodeIds: new Set<string>(),
      highlightEdgeIds: new Set<string>(),
      hasCollapsedGroups,
    };
  }

  // 同节点路径：仅当存在真实自环边时成立
  if (startNodeId === endNodeId) {
    const selfEdge = visibleEdges.find(
      (edge) => edge.from === startNodeId && edge.to === startNodeId && edge.links.length > 0,
    );
    if (!selfEdge) {
      return {
        startNodeId,
        endNodeId,
        found: false,
        paths: [],
        highlightNodeIds: new Set<string>([startNodeId]),
        highlightEdgeIds: new Set<string>(),
        hasCollapsedGroups,
      };
    }
    const edgeId = buildGraphEdgeId(selfEdge);
    return {
      startNodeId,
      endNodeId,
      found: true,
      paths: [
        {
          nodeIds: [startNodeId, startNodeId],
          steps: [{ fromId: startNodeId, toId: startNodeId, edgeId, edge: selfEdge }],
        },
      ],
      highlightNodeIds: new Set<string>([startNodeId]),
      highlightEdgeIds: new Set<string>([edgeId]),
      hasCollapsedGroups,
    };
  }

  // 仅基于已展开授权节点构建邻接表，彻底排除任何折叠组中转假路径
  const adjacency = new Map<string, Array<{ readonly nextId: string; readonly edgeId: string; readonly edge: GraphEdge }>>();
  for (const edge of visibleEdges) {
    if (
      edge.from === edge.to ||
      edge.links.length === 0 ||
      !expandedNodeIds.has(edge.from) ||
      !expandedNodeIds.has(edge.to)
    ) {
      continue;
    }
    const edgeId = buildGraphEdgeId(edge);
    const fromList = adjacency.get(edge.from) ?? [];
    fromList.push({ nextId: edge.to, edgeId, edge });
    adjacency.set(edge.from, fromList);

    const toList = adjacency.get(edge.to) ?? [];
    toList.push({ nextId: edge.from, edgeId, edge });
    adjacency.set(edge.to, toList);
  }

  // BFS 计算起点到各节点的最短跳数，并记录所有位于最短路径 DAG 上的前驱边
  const dist = new Map<string, number>([[startNodeId, 0]]);
  const parents = new Map<string, Array<{ readonly prevId: string; readonly edgeId: string; readonly edge: GraphEdge }>>();
  const queue: string[] = [startNodeId];
  let head = 0;
  let targetDist = Number.POSITIVE_INFINITY;

  while (head < queue.length) {
    const curr = queue[head]!;
    head += 1;
    const currDist = dist.get(curr) ?? 0;
    if (currDist >= targetDist) {
      continue;
    }
    const neighbors = adjacency.get(curr) ?? [];
    for (const neighbor of neighbors) {
      const nextDist = currDist + 1;
      const existingDist = dist.get(neighbor.nextId);
      if (existingDist === undefined) {
        dist.set(neighbor.nextId, nextDist);
        parents.set(neighbor.nextId, [{ prevId: curr, edgeId: neighbor.edgeId, edge: neighbor.edge }]);
        if (neighbor.nextId === endNodeId) {
          targetDist = nextDist;
        } else {
          queue.push(neighbor.nextId);
        }
      } else if (existingDist === nextDist) {
        const list = parents.get(neighbor.nextId) ?? [];
        list.push({ prevId: curr, edgeId: neighbor.edgeId, edge: neighbor.edge });
        parents.set(neighbor.nextId, list);
      }
    }
  }

  if (!Number.isFinite(targetDist)) {
    return {
      startNodeId,
      endNodeId,
      found: false,
      paths: [],
      highlightNodeIds: new Set<string>([startNodeId, endNodeId]),
      highlightEdgeIds: new Set<string>(),
      hasCollapsedGroups,
    };
  }

  const collected: GraphPathChain[] = [];
  const walkBack = (nodeId: string, revNodes: string[], revSteps: GraphPathStep[]): void => {
    if (collected.length >= maxPaths) {
      return;
    }
    if (nodeId === startNodeId) {
      collected.push({
        nodeIds: [...revNodes].reverse(),
        steps: [...revSteps].reverse(),
      });
      return;
    }
    const entries = parents.get(nodeId) ?? [];
    for (const entry of entries) {
      if (collected.length >= maxPaths) {
        break;
      }
      revNodes.push(entry.prevId);
      revSteps.push({
        fromId: entry.prevId,
        toId: nodeId,
        edgeId: entry.edgeId,
        edge: entry.edge,
      });
      walkBack(entry.prevId, revNodes, revSteps);
      revSteps.pop();
      revNodes.pop();
    }
  };

  walkBack(endNodeId, [endNodeId], []);

  const highlightNodeIds = new Set<string>();
  const highlightEdgeIds = new Set<string>();
  for (const chain of collected) {
    for (const id of chain.nodeIds) highlightNodeIds.add(id);
    for (const step of chain.steps) highlightEdgeIds.add(step.edgeId);
  }

  return {
    startNodeId,
    endNodeId,
    found: collected.length > 0,
    paths: collected,
    highlightNodeIds,
    highlightEdgeIds,
    hasCollapsedGroups,
  };
}
