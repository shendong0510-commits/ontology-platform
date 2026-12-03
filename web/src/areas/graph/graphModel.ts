import type { Resource } from '@/lib/model/types';

export interface Point {
  x: number;
  y: number;
}
export type Positions = Record<string, Point>;
export type GraphPort = 'l' | 'r' | 't' | 'b';
export interface EdgePorts {
  source?: GraphPort;
  target?: GraphPort;
}
export type LayoutPorts = Record<string, EdgePorts>;
export const automaticPorts: LayoutPorts = {};
export function graphPort(value: string | null | undefined): GraphPort | undefined {
  return value === 'l' || value === 'r' || value === 't' || value === 'b' ? value : undefined;
}
export interface GraphSnapshot {
  nodes: Resource[];
  edges: (Resource & { sourceRid: string; targetRid: string })[];
  groups: Resource[];
}
export interface SavedLayout {
  identity: string;
  viewKind: 'typeGraph';
  positions: Positions;
  edgePorts?: LayoutPorts;
  layoutVersion: number;
}
export const CARD_WIDTH = 184;
export const CARD_HEIGHT = 88;
export const CLUSTER_PAD = 20;
export const CLUSTER_TITLE = 36;
export const GAP_X = 48,
  GAP_Y = 44;

export function memberships(resource: Resource, groups: Resource[]) {
  return groups
    .filter(group => group.members?.includes(resource.apiName))
    .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.rid.localeCompare(b.rid));
}
export function definitionGraph(resources: Resource[]): GraphSnapshot {
  const nodes = resources.filter(resource => resource.kind === 'objectType');
  const byApi = new Map(nodes.map(resource => [resource.apiName, resource.rid]));
  return {
    nodes,
    groups: resources.filter(resource => resource.kind === 'typeGroup'),
    edges: resources
      .filter(resource => resource.kind === 'linkType' && byApi.has(resource.source!) && byApi.has(resource.target!))
      .map(resource => ({
        ...resource,
        sourceRid: byApi.get(resource.source!)!,
        targetRid: byApi.get(resource.target!)!,
      })),
  };
}
function crossing(a: Point, b: Point, c: Point, d: Point) {
  const side = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
}
export function layoutScore(graph: GraphSnapshot, positions: Positions) {
  const lines = graph.edges
    .filter(edge => edge.sourceRid !== edge.targetRid)
    .map(edge => [positions[edge.sourceRid], positions[edge.targetRid]])
    .filter(line => line.every(Boolean));
  let intersections = 0,
    length = 0;
  lines.forEach(([a, b], index) => {
    length += Math.hypot(a.x - b.x, a.y - b.y);
    for (const [c, d] of lines.slice(index + 1)) if (crossing(a, b, c, d)) intersections++;
  });
  const points = Object.values(positions);
  const xs = points.map(point => point.x),
    ys = points.map(point => point.y);
  const width = points.length ? Math.max(...xs) - Math.min(...xs) + CARD_WIDTH : 0;
  const height = points.length ? Math.max(...ys) - Math.min(...ys) + CARD_HEIGHT : 0;
  return {
    intersections,
    length,
    width,
    height,
    cost: intersections * 300 + length * 0.2 + Math.max(width / 1400, height / 700) * 2000,
  };
}

// A bounded deterministic shelf layout keeps groups intact; local swaps reduce crossing.
// It needs no runtime fetch, worker, or dependency and leaves saved coordinates untouched.
export function arrange(graph: GraphSnapshot): Positions {
  const buckets = new Map<string, Resource[]>();
  for (const resource of graph.nodes) {
    const group = memberships(resource, graph.groups)[0]?.rid ?? 'ungrouped';
    buckets.set(group, [...(buckets.get(group) ?? []), resource]);
  }
  const degree = (rid: string) =>
    graph.edges.filter(edge => edge.sourceRid !== edge.targetRid && (edge.sourceRid === rid || edge.targetRid === rid))
      .length;
  const clusters = [...buckets].map(([id, resources]) => {
    // Six columns fit inside the 1450px group packing area.
    const columns = Math.min(6, Math.ceil(Math.sqrt(resources.length)));
    const ordered = resources.sort((a, b) => degree(b.rid) - degree(a.rid) || a.apiName.localeCompare(b.apiName));
    return {
      id,
      resources: ordered,
      columns,
      width: columns * CARD_WIDTH + (columns - 1) * GAP_X + CLUSTER_PAD * 2,
      height:
        Math.ceil(resources.length / columns) * CARD_HEIGHT +
        (Math.ceil(resources.length / columns) - 1) * GAP_Y +
        CLUSTER_TITLE +
        CLUSTER_PAD,
    };
  });
  function place(order: typeof clusters) {
    const positions: Positions = {};
    const rectangles: { x: number; y: number; width: number; height: number }[] = [];
    for (const cluster of order) {
      const candidates = [
        { x: 0, y: 0 },
        ...rectangles.flatMap(rectangle => [
          { x: rectangle.x + rectangle.width + 40, y: rectangle.y },
          { x: rectangle.x, y: rectangle.y + rectangle.height + 40 },
          { x: 0, y: rectangle.y + rectangle.height + 40 },
        ]),
      ];
      const point = candidates
        .filter(
          point =>
            point.x + cluster.width <= 1450 &&
            rectangles.every(
              rectangle =>
                point.x + cluster.width + 20 <= rectangle.x ||
                rectangle.x + rectangle.width + 20 <= point.x ||
                point.y + cluster.height + 20 <= rectangle.y ||
                rectangle.y + rectangle.height + 20 <= point.y,
            ),
        )
        .sort((a, b) => a.y - b.y || a.x - b.x)[0] ?? {
        x: 0,
        y: Math.max(0, ...rectangles.map(rectangle => rectangle.y + rectangle.height + 40)),
      };
      const { x, y } = point;
      cluster.resources.forEach((resource, index) => {
        positions[resource.rid] = {
          x: x + CLUSTER_PAD + (index % cluster.columns) * (CARD_WIDTH + GAP_X),
          y: y + CLUSTER_TITLE + Math.floor(index / cluster.columns) * (CARD_HEIGHT + GAP_Y),
        };
      });
      rectangles.push({ x, y, width: cluster.width, height: cluster.height });
    }
    return positions;
  }
  let best = place(clusters),
    score = layoutScore(graph, best).cost;
  function permute(prefix: typeof clusters, rest: typeof clusters) {
    if (!rest.length) {
      const candidate = place(prefix),
        next = layoutScore(graph, candidate).cost;
      if (next < score) {
        best = candidate;
        score = next;
      }
      return;
    }
    rest.forEach((cluster, index) =>
      permute(
        [...prefix, cluster],
        rest.filter((_, at) => index !== at),
      ),
    );
  }
  if (clusters.length <= 6) permute([], clusters);
  for (let pass = 0; pass < 3; pass++)
    for (const cluster of clusters)
      for (let a = 0; a < cluster.resources.length; a++)
        for (let b = a + 1; b < cluster.resources.length; b++) {
          const first = cluster.resources[a].rid,
            second = cluster.resources[b].rid;
          const candidate = { ...best, [first]: best[second], [second]: best[first] };
          const next = layoutScore(graph, candidate).cost;
          if (next < score) {
            best = candidate;
            score = next;
          }
        }
  return best;
}
export function overlapCount(positions: Positions) {
  const entries = Object.values(positions);
  return entries.reduce(
    (count, point, index) =>
      count +
      entries
        .slice(index + 1)
        .filter(other => Math.abs(point.x - other.x) < CARD_WIDTH && Math.abs(point.y - other.y) < CARD_HEIGHT).length,
    0,
  );
}

// Additions fill free slots. Changing relationships must never shuffle the
// viewer's existing spatial context; only explicit Arrange replaces it.
export function incrementalPositions(graph: GraphSnapshot, defaults: Positions, previous: Positions): Positions {
  const next: Positions = Object.fromEntries(
    graph.nodes.filter(node => previous[node.rid]).map(node => [node.rid, previous[node.rid]]),
  );
  for (const node of graph.nodes) {
    if (next[node.rid]) continue;
    const mainGroup = memberships(node, graph.groups)[0];
    const peers = mainGroup
      ? graph.nodes
          .filter(other => previous[other.rid] && memberships(other, graph.groups)[0]?.rid === mainGroup.rid)
          .map(other => previous[other.rid])
      : [];
    const preferred = peers.length
      ? { x: Math.min(...peers.map(point => point.x)), y: Math.min(...peers.map(point => point.y)) }
      : defaults[node.rid];
    const free = (point: Point) =>
      Object.values(next).every(
        other =>
          Math.abs(other.x - point.x) >= CARD_WIDTH + GAP_X || Math.abs(other.y - point.y) >= CARD_HEIGHT + GAP_Y,
      );
    const holes: Point[] = [];
    if (peers.length)
      for (let column = 0; column < 8; column++)
        for (let row = 0; row < 8; row++) {
          const point = {
            x: preferred.x + column * (CARD_WIDTH + GAP_X),
            y: preferred.y + row * (CARD_HEIGHT + GAP_Y),
          };
          if (
            point.x <= Math.max(...peers.map(point => point.x)) &&
            point.y <= Math.max(...peers.map(point => point.y)) &&
            free(point)
          )
            holes.push(point);
        }
    if (holes.length) {
      next[node.rid] = holes[0];
      continue;
    }
    if (free(preferred)) {
      next[node.rid] = preferred;
      continue;
    }
    const candidates: Point[] = [];
    for (let ring = 1; ring <= graph.nodes.length + 1 && !candidates.length; ring++) {
      for (let x = -ring; x <= ring; x++)
        for (let y = -ring; y <= ring; y++)
          if (Math.max(Math.abs(x), Math.abs(y)) === ring) {
            const point = { x: preferred.x + x * (CARD_WIDTH + GAP_X), y: preferred.y + y * (CARD_HEIGHT + GAP_Y) };
            if (free(point)) candidates.push(point);
          }
    }
    next[node.rid] = candidates.sort(
      (a, b) =>
        Math.hypot(a.x - preferred.x, a.y - preferred.y) - Math.hypot(b.x - preferred.x, b.y - preferred.y) ||
        a.y - b.y ||
        a.x - b.x,
    )[0];
  }
  return next;
}
