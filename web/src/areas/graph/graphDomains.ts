import { CARD_HEIGHT, CARD_WIDTH, memberships, type GraphSnapshot, type Positions } from './graphModel';
import type { Resource } from '@/lib/model/types';
import { graphText } from '@/lib/text/uiText';
import { clusterFrames } from './graphClusters';

export const proxyId = (group: Resource) => 'group:' + group.rid;

// Domain navigation is a projection of the same definitions. Proxy positions
// are derived afresh, so collapsing cannot overwrite a member's saved layout.
export function domainGraph(graph: GraphSnapshot, positions: Positions, collapsed: Set<string>) {
  if (!collapsed.size)
    return {
      graph,
      positions,
      proxies: new Map<string, Resource>(),
      aggregates: new Map<string, GraphSnapshot['edges']>(),
      memberCounts: new Map<string, number>(),
      crossCounts: new Map<string, number>(),
    };
  const primary = new Map(graph.nodes.map(node => [node.rid, memberships(node, graph.groups)[0]]));
  const proxies = graph.groups.filter(
    group => collapsed.has(group.apiName) && graph.nodes.some(node => primary.get(node.rid)?.rid === group.rid),
  );
  const nodes = graph.nodes.filter(node => !collapsed.has(primary.get(node.rid)?.apiName ?? ''));
  const visiblePositions: Positions = Object.fromEntries(nodes.map(node => [node.rid, positions[node.rid]]));
  const expandedPoints = Object.values(visiblePositions);
  const expandedFrames = expandedPoints.length
    ? clusterFrames(graph, positions).filter(
        frame => !collapsed.has(graph.groups.find(group => group.rid === frame.rid)!.apiName),
      )
    : [];
  const proxyResources = new Map<string, Resource>();
  const memberCounts = new Map<string, number>(),
    crossCounts = new Map<string, number>();
  for (const group of proxies) {
    const members = graph.nodes.filter(node => primary.get(node.rid)?.rid === group.rid);
    const points = members.map(node => positions[node.rid]);
    const preferred = {
      x: (Math.min(...points.map(p => p.x)) + Math.max(...points.map(p => p.x))) / 2,
      y: (Math.min(...points.map(p => p.y)) + Math.max(...points.map(p => p.y))) / 2,
    };
    if (expandedPoints.length) {
      // Keep the expanded cards in their real coordinates, but bring proxies
      // to that working area instead of reserving invisible group shelves.
      preferred.x = Math.max(
        Math.min(...expandedPoints.map(p => p.x)) - CARD_WIDTH - 64,
        Math.min(preferred.x, Math.max(...expandedPoints.map(p => p.x)) + CARD_WIDTH + 64),
      );
      preferred.y = Math.max(
        Math.min(...expandedPoints.map(p => p.y)),
        Math.min(preferred.y, Math.max(...expandedPoints.map(p => p.y))),
      );
    }
    const free = (x: number, y: number) =>
      Object.values(visiblePositions).every(
        p => Math.abs(p.x - x) >= CARD_WIDTH + 16 || Math.abs(p.y - y) >= CARD_HEIGHT + 16,
      ) &&
      expandedFrames.every(
        frame =>
          x + CARD_WIDTH + 12 <= frame.x ||
          x >= frame.x + frame.width + 12 ||
          y + CARD_HEIGHT + 12 <= frame.y ||
          y >= frame.y + frame.height + 12,
      );
    let point = preferred;
    if (!free(point.x, point.y)) {
      // A proxy represents another group, so an empty slot inside an expanded
      // frame is not a valid landing even when it contains no type card.
      const candidates = [
        preferred,
        ...expandedFrames.flatMap(frame => [
          { x: frame.x - CARD_WIDTH - 24, y: preferred.y },
          { x: frame.x + frame.width + 24, y: preferred.y },
          { x: preferred.x, y: frame.y - CARD_HEIGHT - 24 },
          { x: preferred.x, y: frame.y + frame.height + 24 },
        ]),
        ...Object.values(visiblePositions).flatMap(p => [
          { x: p.x + CARD_WIDTH + 24, y: p.y },
          { x: p.x - CARD_WIDTH - 24, y: p.y },
          { x: p.x, y: p.y + CARD_HEIGHT + 24 },
          { x: p.x, y: p.y - CARD_HEIGHT - 24 },
        ]),
      ];
      point = candidates
        .filter(p => free(p.x, p.y))
        .sort(
          (a, b) => Math.hypot(a.x - preferred.x, a.y - preferred.y) - Math.hypot(b.x - preferred.x, b.y - preferred.y),
        )[0] ?? { x: Math.max(...Object.values(visiblePositions).map(p => p.x)) + CARD_WIDTH + 24, y: preferred.y };
    }
    const id = proxyId(group);
    visiblePositions[id] = point;
    proxyResources.set(id, group);
    nodes.push({ ...group, rid: id });
    memberCounts.set(id, members.length);
    crossCounts.set(
      id,
      graph.edges.filter(
        edge => (primary.get(edge.sourceRid)?.rid === group.rid) !== (primary.get(edge.targetRid)?.rid === group.rid),
      ).length,
    );
  }
  if (proxyResources.size === nodes.length && nodes.length > 1) {
    // A domain-only view has no member cards occupying the old shelves.
    // Compress those empty gaps while preserving the centroid ordering;
    // otherwise six proxies inherit a sixty-card canvas and become illegible.
    const compactAxis = (values: number[], pitch: number) => {
      const sorted = [...new Set(values)].sort((a, b) => a - b),
        mapped = new Map<number, number>();
      let at = sorted[0];
      mapped.set(sorted[0], at);
      for (let i = 1; i < sorted.length; i++) {
        at += Math.min(pitch, sorted[i] - sorted[i - 1]);
        mapped.set(sorted[i], at);
      }
      return mapped;
    };
    const points = Object.values(visiblePositions),
      xs = compactAxis(
        points.map(p => p.x),
        CARD_WIDTH + 96,
      ),
      ys = compactAxis(
        points.map(p => p.y),
        CARD_HEIGHT + 96,
      );
    for (const [id, point] of Object.entries(visiblePositions))
      visiblePositions[id] = { x: xs.get(point.x)!, y: ys.get(point.y)! };
  }
  const endpoint = (rid: string) => {
    const group = primary.get(rid);
    return group && collapsed.has(group.apiName) ? proxyId(group) : rid;
  };
  const edges: GraphSnapshot['edges'] = [],
    aggregates = new Map<string, GraphSnapshot['edges']>();
  for (const edge of graph.edges) {
    const source = endpoint(edge.sourceRid),
      target = endpoint(edge.targetRid);
    if (source === target && proxyResources.has(source)) continue;
    if (source === edge.sourceRid && target === edge.targetRid) {
      edges.push(edge);
      continue;
    }
    // Navigation is bidirectional; opposite definitions between the same
    // visible endpoints belong to one inspectable relationship list.
    const pair = [source, target].sort(),
      key = 'group-edge:' + pair.join('|');
    aggregates.set(key, [...(aggregates.get(key) ?? []), edge]);
  }
  for (const [rid, members] of aggregates) {
    const pair = [endpoint(members[0].sourceRid), endpoint(members[0].targetRid)].sort();
    const [source, target] = pair.map(id => nodes.find(node => node.rid === id)!);
    edges.push({
      ...members[0],
      rid,
      apiName: rid,
      displayName: graphText.aggregatedCount(members.length),
      source: source.apiName,
      target: target.apiName,
      sourceRid: source.rid,
      targetRid: target.rid,
    });
  }
  return {
    graph: { nodes, edges, groups: graph.groups },
    positions: visiblePositions,
    proxies: proxyResources,
    aggregates,
    memberCounts,
    crossCounts,
  };
}
