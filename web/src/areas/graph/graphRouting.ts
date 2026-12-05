import {
  automaticPorts,
  CARD_HEIGHT,
  CARD_WIDTH,
  type GraphPort as Port,
  type GraphSnapshot,
  type LayoutPorts,
  type Point,
  type Positions,
} from './graphModel';
import type { GraphBox } from './graphClusters';

interface RouteGeometry {
  points: Point[];
  label: Point;
  sourceMark?: Point;
  targetMark?: Point;
  sourceHandle: Port;
  targetHandle: Port;
}
export interface RelationRoute extends RouteGeometry {
  path: string;
}

// Compare routes outside the drag loop. Their waypoints include card detours
// and the fan-out from shared handles, which centre-to-centre edges omit.
export function routeClutter(routes: Record<string, RelationRoute>) {
  const previous: Line[][] = [];
  let crossings = 0,
    shared = 0,
    length = 0,
    bends = 0;
  for (const route of Object.values(routes)) {
    const segments = lines(route.points);
    bends += Math.max(0, segments.length - 1);
    for (const segment of segments) length += Math.hypot(segment.dx, segment.dy);
    for (const other of previous) {
      let crosses = false;
      for (const a of segments)
        for (const b of other) {
          if (a.right < b.left || b.right < a.left || a.bottom < b.top || b.bottom < a.top) continue;
          crosses ||= crossing(a, b);
          shared += sharedLength(a, b);
        }
      if (crosses) crossings++;
    }
    previous.push(segments);
  }
  return { crossings, cost: Math.round(length + bends * 26 + shared * 8) };
}
interface Box extends Point {
  width: number;
  height: number;
}
interface Line {
  a: Point;
  b: Point;
  dx: number;
  dy: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}
const clearance = 16;
const bendReach = 80;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const ports: Port[] = ['l', 'r', 't', 'b'];
const facingPorts = (source: Port, target: Port) =>
  (source === 'r' && target === 'l') ||
  (source === 'l' && target === 'r') ||
  (source === 'b' && target === 't') ||
  (source === 't' && target === 'b');
const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
const boxAt = (p: Point, width: number): Box => ({ x: p.x - width / 2, y: p.y - 12, width, height: 24 });
function port(point: Point, side: Port, offset = 0, slot = 0): Point {
  return {
    x: point.x + (side === 'l' ? -offset : side === 'r' ? CARD_WIDTH + offset : CARD_WIDTH / 2 + slot),
    y: point.y + (side === 't' ? -offset : side === 'b' ? CARD_HEIGHT + offset : CARD_HEIGHT / 2 + slot),
  };
}
function hits(a: Point, b: Point, box: Box) {
  let low = 0,
    high = 1;
  // This is the inner loop of the visibility search. Clip the two axes
  // directly, without allocating an axis array for every card/segment pair.
  const dx = b.x - a.x,
    left = box.x + 0.1,
    right = box.x + box.width - 0.1;
  if (Math.abs(dx) < 0.001) {
    if (a.x <= left || a.x >= right) return false;
  } else {
    const first = (left - a.x) / dx,
      last = (right - a.x) / dx;
    low = Math.max(low, Math.min(first, last));
    high = Math.min(high, Math.max(first, last));
  }
  if (low >= high) return false;
  const dy = b.y - a.y,
    top = box.y + 0.1,
    bottom = box.y + box.height - 0.1;
  if (Math.abs(dy) < 0.001) {
    if (a.y <= top || a.y >= bottom) return false;
  } else {
    const first = (top - a.y) / dy,
      last = (bottom - a.y) / dy;
    low = Math.max(low, Math.min(first, last));
    high = Math.min(high, Math.max(first, last));
  }
  return low < high;
}
function line(a: Point, b: Point): Line {
  return {
    a,
    b,
    dx: b.x - a.x,
    dy: b.y - a.y,
    left: Math.min(a.x, b.x),
    right: Math.max(a.x, b.x),
    top: Math.min(a.y, b.y),
    bottom: Math.max(a.y, b.y),
  };
}
function crossing(first: Line, second: Line) {
  if (first.right < second.left || second.right < first.left || first.bottom < second.top || second.bottom < first.top)
    return false;
  const { a, b, dx, dy } = first,
    { a: c, b: d, dx: otherDx, dy: otherDy } = second;
  if ([a, b].some(point => [c, d].some(other => distance(point, other) < 1))) return false;
  return (
    dx * (c.y - a.y) - dy * (c.x - a.x) > 0 !== dx * (d.y - a.y) - dy * (d.x - a.x) > 0 &&
    otherDx * (a.y - c.y) - otherDy * (a.x - c.x) > 0 !== otherDx * (b.y - c.y) - otherDy * (b.x - c.x) > 0
  );
}
function strictCrossing(first: Line, second: Line) {
  if (
    first.right <= second.left ||
    second.right <= first.left ||
    first.bottom <= second.top ||
    second.bottom <= first.top
  )
    return false;
  const { a, b, dx, dy } = first,
    { a: c, b: d, dx: otherDx, dy: otherDy } = second;
  return (
    (dx * (c.y - a.y) - dy * (c.x - a.x)) * (dx * (d.y - a.y) - dy * (d.x - a.x)) < -0.01 &&
    (otherDx * (a.y - c.y) - otherDy * (a.x - c.x)) * (otherDx * (b.y - c.y) - otherDy * (b.x - c.x)) < -0.01
  );
}
const segments = (points: Point[]) => points.slice(1).map((point, i) => [points[i], point] as const);
const lines = (points: Point[]) => points.slice(1).map((point, index) => line(points[index], point));
function sharedLength(a: Line, b: Line) {
  const length = Math.hypot(a.dx, a.dy),
    other = Math.hypot(b.dx, b.dy);
  if (
    length < 1 ||
    other < 1 ||
    Math.abs(a.dx * b.dy - a.dy * b.dx) / (length * other) > 0.02 ||
    Math.abs((b.a.x - a.a.x) * a.dy - (b.a.y - a.a.y) * a.dx) / length > 3
  )
    return 0;
  const start = ((b.a.x - a.a.x) * a.dx + (b.a.y - a.a.y) * a.dy) / length,
    end = ((b.b.x - a.a.x) * a.dx + (b.b.y - a.a.y) * a.dy) / length;
  const overlap = Math.min(length, Math.max(start, end)) - Math.max(0, Math.min(start, end));
  return overlap >= 10 ? overlap : 0;
}
function along(points: Point[], offset: number) {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i],
      length = distance(a, b);
    if (length >= offset) return { x: a.x + ((b.x - a.x) * offset) / length, y: a.y + ((b.y - a.y) * offset) / length };
    offset -= length;
  }
  return points[points.length - 1];
}
const markBox = (point: Point): Box => ({ x: point.x - 8, y: point.y - 8, width: 16, height: 16 });
function endpointMark(points: Point[], occupied: Box[]) {
  for (const step of [14, 18, 24, 30, 36, 42, 48, 54, 60]) {
    const point = along(points, step);
    if (!occupied.some(box => overlaps(markBox(point), box))) return point;
  }
  return undefined;
}
class Queue {
  private heap: { id: number; cost: number }[] = [];
  push(id: number, cost: number) {
    const value = { id, cost };
    let at = this.heap.length;
    this.heap.push(value);
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (this.heap[parent].cost <= cost) break;
      this.heap[at] = this.heap[parent];
      at = parent;
    }
    this.heap[at] = value;
  }
  pop() {
    const first = this.heap[0],
      last = this.heap.pop();
    if (this.heap.length && last) {
      let at = 0;
      while (at * 2 + 1 < this.heap.length) {
        let child = at * 2 + 1;
        if (child + 1 < this.heap.length && this.heap[child + 1].cost < this.heap[child].cost) child++;
        if (this.heap[child].cost >= last.cost) break;
        this.heap[at] = this.heap[child];
        at = child;
      }
      this.heap[at] = last;
    }
    return first;
  }
}
function caption(points: Point[], width: number, occupied: Box[]) {
  const lines = segments(points),
    total = lines.reduce((sum, [a, b]) => sum + distance(a, b), 0);
  let walked = 0,
    best: Point | undefined,
    cost = Infinity;
  for (const [a, b] of lines) {
    const length = distance(a, b),
      steps = Math.max(2, Math.ceil(length / 12));
    for (let i = 1; i < steps; i++) {
      const t = i / steps,
        point = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      const score = Math.abs(walked + length * t - total / 2);
      // Most samples cannot improve a clear label already near the middle.
      // Reject them before checking every card, title and endpoint marker.
      if (score >= cost) continue;
      const annotation = boxAt(point, width);
      if (occupied.some(box => overlaps(annotation, box))) continue;
      if (score < cost) {
        best = point;
        cost = score;
      }
    }
    walked += length;
  }
  if (best) return best;

  // On a short link the endpoint badges can fill the entire gap. Keep the line
  // direct and put its caption alongside a clear segment.
  for (const [a, b] of lines.sort(([p, q], [r, s]) => distance(r, s) - distance(p, q))) {
    if (distance(a, b) < 24) continue;
    const horizontal = Math.abs(a.y - b.y) < 1;
    if (!horizontal && Math.abs(a.x - b.x) > 1) continue;
    const x = (a.x + b.x) / 2,
      y = (a.y + b.y) / 2;
    for (const side of [-1, 1]) {
      const point = horizontal ? { x, y: y + side * 22 } : { x: x + side * (width / 2 + 10), y };
      const box = boxAt(point, width);
      if (!occupied.some(other => overlaps(box, other))) return point;
    }
  }
  return undefined;
}
function simplify(points: Point[]) {
  return points.filter(
    (point, i) =>
      i === 0 ||
      i === points.length - 1 ||
      Math.abs(
        (point.x - points[i - 1].x) * (points[i + 1].y - point.y) -
          (point.y - points[i - 1].y) * (points[i + 1].x - point.x),
      ) > 0.1,
  );
}

function orthogonal(points: Point[], boxes: Box[], start?: Port, end?: Port) {
  const startHorizontal = start === 'l' || start === 'r',
    endHorizontal = end === 'l' || end === 'r';
  const direct = points.length === 2 && start !== undefined && end !== undefined;
  if (direct && start !== end && startHorizontal === endHorizontal) {
    const dx = Math.abs(points[1].x - points[0].x),
      dy = Math.abs(points[1].y - points[0].y);
    const [run, rise] = startHorizontal ? [dx, dy] : [dy, dx];
    // Closely aligned ports need only a shallow slope between their exit points.
    if (rise <= 16 && run >= rise * 4 && !boxes.some(box => hits(points[0], points[1], box))) return points;
  }
  const result = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = result[result.length - 1],
      b = points[i];
    if (Math.abs(a.x - b.x) > 1 && Math.abs(a.y - b.y) > 1) {
      const x = (a.x + b.x) / 2,
        y = (a.y + b.y) / 2;
      const before = points[i - 2],
        sideways = before ? Math.abs(before.y - a.y) <= 1 : !start || startHorizontal;
      const turns = sideways
        ? [
            [
              { x, y: a.y },
              { x, y: b.y },
            ],
            [{ x: b.x, y: a.y }],
            [{ x: a.x, y: b.y }],
            [
              { x: a.x, y },
              { x: b.x, y },
            ],
          ]
        : [
            [
              { x: a.x, y },
              { x: b.x, y },
            ],
            [{ x: a.x, y: b.y }],
            [{ x: b.x, y: a.y }],
            [
              { x, y: a.y },
              { x, y: b.y },
            ],
          ];
      if (direct && startHorizontal !== endHorizontal) {
        turns.unshift([startHorizontal ? { x: b.x, y: a.y } : { x: a.x, y: b.y }]);
      }
      const clear = turns.find(turn =>
        segments([a, ...turn, b]).every(([p, q]) => !boxes.some(box => hits(p, q, box))),
      );
      if (clear) result.push(...clear);
    }
    result.push(b);
  }
  return result;
}

function routeCost(points: Point[], networkLength: number) {
  let length = 0,
    shortBends = 0;
  for (let i = 1; i < points.length; i++) {
    const run = distance(points[i - 1], points[i]);
    length += run;
    if (i > 1 && i < points.length - 1) shortBends += Math.max(0, 24 - run);
  }
  // The visibility search prices diagonals. Score the actual turns the user sees.
  return Math.max(length, networkLength) + (points.length - 2) * 26 + shortBends * 2;
}

// The visibility graph follows card boundaries. Coordinates and port choices belong to the view.
export function routeRelations(
  graph: GraphSnapshot,
  positions: Positions,
  fixed: Record<string, RelationRoute> = {},
  widths: Record<string, number> = {},
  titles: GraphBox[] = [],
  edgePorts: LayoutPorts = automaticPorts,
): Record<string, RelationRoute> {
  const dense = graph.edges.length > 60;
  const intersects = dense ? strictCrossing : crossing;
  const boxes: Box[] = graph.nodes.map(node => ({ ...positions[node.rid], width: CARD_WIDTH, height: CARD_HEIGHT }));
  const curveObstacles = [...boxes, ...titles];
  const obstacles = boxes.map(box => ({
    x: box.x - clearance,
    y: box.y - clearance,
    width: box.width + clearance * 2,
    height: box.height + clearance * 2,
  }));
  const occupied = [
    ...boxes.map(box => ({ x: box.x - 2, y: box.y - 2, width: box.width + 4, height: box.height + 4 })),
    ...titles,
  ];
  const points: Point[] = [];
  const portIds: Record<string, number[]> = {};
  const changing = graph.edges.filter(edge => !fixed[edge.rid]);
  const localAreas = Object.keys(fixed).length
    ? changing.map(edge => {
        const a = positions[edge.sourceRid],
          b = positions[edge.targetRid];
        return {
          x: Math.min(a.x, b.x) - CARD_WIDTH,
          y: Math.min(a.y, b.y) - CARD_HEIGHT * 2,
          width: Math.abs(a.x - b.x) + CARD_WIDTH * 3,
          height: Math.abs(a.y - b.y) + CARD_HEIGHT * 5,
        };
      })
    : [];
  graph.nodes.forEach((node, index) => {
    const box = obstacles[index];
    if (localAreas.length && !localAreas.some(area => overlaps(area, box))) return;
    points.push(
      { x: box.x, y: box.y },
      { x: box.x + box.width, y: box.y },
      { x: box.x + box.width, y: box.y + box.height },
      { x: box.x, y: box.y + box.height },
    );
    portIds[node.rid] = ports.map(side => {
      points.push(port(positions[node.rid], side, clearance));
      return points.length - 1;
    });
  });
  const links: { target: number; length: number; key: number }[][] = points.map(() => []);
  let networkReady = false;
  const buildNetwork = () => {
    if (networkReady) return;
    networkReady = true;
    for (let a = 0; a < points.length; a++)
      for (let b = a + 1; b < points.length; b++) {
        let blocked = false;
        for (const box of obstacles)
          if (hits(points[a], points[b], box)) {
            blocked = true;
            break;
          }
        if (blocked) continue;
        const length = distance(points[a], points[b]),
          key = a * points.length + b;
        links[a].push({ target: b, length, key });
        links[b].push({ target: a, length, key });
      }
  };
  const result: Record<string, RelationRoute> = { ...fixed },
    previous: { source: string; target: string; lines: Line[] }[] = [];
  const used = new Map<string, number>();
  const count = (rid: string, side: Port) => used.get(rid + side) ?? 0;
  const reserve = (rid: string, side: Port) => used.set(rid + side, count(rid, side) + 1);
  // Lines that share a card side fan out into separate lanes along that side.
  const lane = (rid: string, side: Port, toward: Point) => {
    const n = count(rid, side);
    const point = positions[rid];
    const delta = side === 'l' || side === 'r' ? toward.y - point.y : toward.x - point.x;
    return (Math.sign(delta) || (n % 2 ? -1 : 1)) * Math.min(n * 12, 36);
  };
  const networkCrossings = new Map<number, { candidate: Line; checked: number; crossed: Uint8Array }>();
  const networkPenalty = (from: number, to: number, source: string, target: string) => {
    // Replanning several relationships asks about the same visibility segment
    // repeatedly. A directed key preserves the first-search arithmetic order;
    // only newly routed relationships need another intersection check.
    const key = from * points.length + to;
    let cached = networkCrossings.get(key);
    if (!cached) {
      const candidate = line(points[from], points[to]);
      // Keep this per-call cache bounded even for manually dense layouts.
      // Further segments use the same cost calculation without retaining it.
      if (networkCrossings.size >= 8192) {
        let count = 0;
        for (const route of previous) {
          if (route.source === source || route.source === target || route.target === source || route.target === target)
            continue;
          for (const segment of route.lines)
            if (intersects(candidate, segment)) {
              count++;
              break;
            }
        }
        return count * 5000;
      }
      cached = { candidate, checked: 0, crossed: new Uint8Array(graph.edges.length) };
      networkCrossings.set(key, cached);
    }
    for (; cached.checked < previous.length; cached.checked++) {
      for (const segment of previous[cached.checked].lines)
        if (intersects(cached.candidate, segment)) {
          cached.crossed[cached.checked] = 1;
          break;
        }
    }
    let count = 0;
    for (let index = 0; index < cached.checked; index++) {
      if (!cached.crossed[index]) continue;
      const route = previous[index];
      if (route.source !== source && route.source !== target && route.target !== source && route.target !== target)
        count++;
    }
    return count * 5000;
  };
  for (const edge of graph.edges)
    if (fixed[edge.rid]) {
      const route = fixed[edge.rid];
      occupied.push(boxAt(route.label, widths[edge.rid] ?? relationLabelWidth(edge.displayName)));
      if (route.sourceMark) occupied.push(markBox(route.sourceMark));
      if (route.targetMark) occupied.push(markBox(route.targetMark));
      reserve(edge.sourceRid, route.sourceHandle);
      reserve(edge.targetRid, route.targetHandle);
      previous.push({ source: edge.sourceRid, target: edge.targetRid, lines: lines(route.points) });
    }
  // Short relations reserve their limited caption space first. The tie break
  // uses semantic identity, so adding a random rid cannot reorder routing.
  const ordered = changing.sort(
    (a, b) =>
      Number(!!edgePorts[b.rid]) - Number(!!edgePorts[a.rid]) ||
      distance(positions[a.sourceRid], positions[a.targetRid]) -
        distance(positions[b.sourceRid], positions[b.targetRid]) ||
      a.apiName.localeCompare(b.apiName),
  );
  for (const edge of ordered) {
    const pinned = edgePorts[edge.rid];
    const width = widths[edge.rid] ?? relationLabelWidth(edge.displayName);
    const source = positions[edge.sourceRid],
      target = positions[edge.targetRid];
    // The same route participates in many visibility-edge costs. Cache its
    // segments and bounds rather than allocating and recrossing nested arrays.
    const crossingLines = previous
      .filter(
        route => !dense || ![route.source, route.target].some(id => id === edge.sourceRid || id === edge.targetRid),
      )
      .map(route => route.lines);
    const crossed = (path: Point[]) => {
      const candidate = lines(path);
      let count = 0;
      other: for (const existing of crossingLines)
        for (const segment of candidate)
          for (const previous of existing)
            if (intersects(segment, previous)) {
              count++;
              continue other;
            }
      return count;
    };
    let best: RouteGeometry | undefined,
      minimum = Infinity;
    const consider = (path: Point[], sourceHandle: Port, targetHandle: Port, length: number) => {
      if (edge.sourceRid !== edge.targetRid) {
        const out = lane(edge.sourceRid, sourceHandle, target),
          into = lane(edge.targetRid, targetHandle, source);
        const corridor = path.slice(1, -1);
        corridor[0] = port(source, sourceHandle, clearance + Math.abs(out), out);
        corridor[corridor.length - 1] = port(target, targetHandle, clearance + Math.abs(into), into);
        // Each line meets its card square to the side, in its own lane, so a
        // shared side never starts with a slanted stub.
        let first = port(source, sourceHandle, 0, out),
          last = port(target, targetHandle, 0, into);
        const across = sourceHandle === 'l' || sourceHandle === 'r' ? 'y' : 'x';
        const facing = facingPorts(sourceHandle, targetHandle);
        if (facing && corridor.length === 2 && Math.abs(first[across] - last[across]) <= 36) {
          // Nearly level neighbours share one lane, so their line stays straight.
          const low = across === 'y' ? target.y : target.x,
            high = low + (across === 'y' ? CARD_HEIGHT : CARD_WIDTH);
          const level = first[across] >= low + 12 && first[across] <= high - 12 ? first[across] : last[across];
          first = { ...first, [across]: level };
          last = { ...last, [across]: level };
          corridor[0] = { ...corridor[0], [across]: level };
          corridor[1] = { ...corridor[1], [across]: level };
        }
        const shifted = [first, ...orthogonal(corridor, boxes, sourceHandle, targetHandle), last];
        // A card can sit directly beside a chosen port. Use its centre lane if
        // there is too little clearance for the usual fan.
        path =
          (out || into) && segments(shifted).some(([a, b]) => boxes.some(box => hits(a, b, box)))
            ? orthogonal(path, boxes)
            : shifted;
      }
      const shared = dense
        ? 0
        : lines(path).reduce(
            (sum, segment) =>
              sum +
              previous.reduce(
                (total, route) => total + route.lines.reduce((n, other) => n + sharedLength(segment, other), 0),
                0,
              ),
            0,
          );
      const crowded = dense
        ? 0
        : [count(edge.sourceRid, sourceHandle), count(edge.targetRid, targetHandle)].reduce(
            (sum, value) => sum + value * 25 + Math.max(0, value - 1) * 30000,
            0,
          );
      const shape = simplify(path);
      const baseScore = (dense ? length : routeCost(shape, length)) + crossed(path) * 5000 + shared * 80 + crowded;
      if (baseScore >= minimum) return;
      const sourceMark = endpointMark(path, occupied),
        targetMark = endpointMark([...path].reverse(), [...occupied, ...(sourceMark ? [markBox(sourceMark)] : [])]);
      const marks = [sourceMark, targetMark].filter((point): point is Point => !!point).map(markBox);
      const label = caption(shape, width, [...occupied, ...marks]);
      const score = baseScore + (label ? 0 : 100000) + (marks.length === 2 || dense ? 0 : 10000);
      if (score < minimum) {
        best = {
          points: shape,
          sourceHandle,
          targetHandle,
          sourceMark: sourceMark ?? along(path, 18),
          targetMark: targetMark ?? along([...path].reverse(), 18),
          label: label ?? path[Math.floor(path.length / 2)],
        };
        minimum = score;
      }
    };
    const loop = edge.sourceRid === edge.targetRid;
    if (loop && pinned?.source && pinned.source === pinned.target) {
      const side = pinned.source;
      const path = [
        port(source, side),
        port(source, side, 20, -14),
        port(source, side, 56, -14),
        port(source, side, 56, 14),
        port(source, side, 20, 14),
        port(source, side),
      ];
      consider(path, side, side, 150);
    } else if (loop && !pinned) {
      for (const [out, rise] of [
        [76, 48],
        [48, 32],
        [24, 20],
        [16, 16],
        [12, 14],
      ])
        for (const sign of [1, -1])
          for (const vertical of [-1, 1]) {
            const side: Port = sign === 1 ? 'r' : 'l',
              end: Port = vertical === -1 ? 't' : 'b';
            const a = port(source, side),
              b = port(source, end),
              x = a.x + sign * out,
              y = b.y + vertical * rise;
            const path = [a, { x, y: a.y }, { x, y }, { x: b.x, y }, b];
            // A loop on a neighbour's border is visible but that card steals its
            // clicks. Reserve the 20px hit strip plus a small border allowance.
            if (
              !boxes.some(
                (box, i) =>
                  graph.nodes[i].rid !== edge.sourceRid &&
                  segments(path).some(([p, q]) =>
                    hits(p, q, { x: box.x - 12, y: box.y - 12, width: box.width + 24, height: box.height + 24 }),
                  ),
              )
            )
              consider(
                path,
                side,
                end,
                segments(path).reduce((sum, [p, q]) => sum + distance(p, q), 0),
              );
          }
      // Even completely overlapping user coordinates must never turn a loop
      // into a hidden right-to-left line behind its own node.
      if (!best) {
        const a = port(source, 'r'),
          b = port(source, 't'),
          x = a.x + 12,
          y = source.y - 16;
        consider([a, { x, y: a.y }, { x, y }, { x: b.x, y }, b], 'r', 't', 200);
      }
    } else {
      // Most small relations need only one visible segment. Do not build or
      // search an all-card network for a path that is already unobstructed.
      for (const start of ports)
        for (const end of ports) {
          if (
            (pinned?.source && start !== pinned.source) ||
            (pinned?.target && end !== pinned.target) ||
            (loop && start === end)
          )
            continue;
          const a = port(source, start, clearance),
            b = port(target, end, clearance);
          if (!obstacles.some(box => hits(a, b, box)))
            consider([port(source, start), a, b, port(target, end)], start, end, distance(a, b) + clearance * 2);
        }
      // Dense views cannot remove every crossing. Keep a valid direct route
      // instead of solving a new all-card network merely to remove one; card
      // and caption clearance still require the obstacle search when blocked.
      if (minimum >= (graph.edges.length > 60 ? 100000 : 5000)) {
        buildNetwork();
        const penalty = new Map<number, number>();
        for (let start = 0; start < ports.length; start++) {
          if (pinned?.source && ports[start] !== pinned.source) continue;
          const from = portIds[edge.sourceRid][start],
            distances = new Float64Array(points.length).fill(Infinity),
            parents = new Int32Array(points.length).fill(-1),
            visited = new Uint8Array(points.length),
            queue = new Queue();
          distances[from] = 0;
          queue.push(from, 0);
          let targets = 0;
          for (let item = queue.pop(); item; item = queue.pop()) {
            const current = item.id,
              min = item.cost;
            if (visited[current]) continue;
            visited[current] = 1;
            if (portIds[edge.targetRid].includes(current) && ++targets === 4) break;
            for (const link of links[current]) {
              if (visited[link.target]) continue;
              let cost = penalty.get(link.key);
              if (cost === undefined) {
                cost =
                  networkPenalty(current, link.target, edge.sourceRid, edge.targetRid) +
                  (dense
                    ? 0
                    : previous.reduce(
                        (sum, route) =>
                          sum +
                          route.lines.reduce(
                            (total, segment) =>
                              total + sharedLength(line(points[current], points[link.target]), segment) * 80,
                            0,
                          ),
                        0,
                      ));
                penalty.set(link.key, cost);
              }
              const value = min + link.length + cost;
              if (value < distances[link.target]) {
                distances[link.target] = value;
                parents[link.target] = current;
                queue.push(link.target, value);
              }
            }
          }
          for (let end = 0; end < ports.length; end++) {
            if ((pinned?.target && ports[end] !== pinned.target) || (loop && start === end)) continue;
            const to = portIds[edge.targetRid][end];
            if (!Number.isFinite(distances[to])) continue;
            const path: Point[] = [];
            let at = to;
            while (at !== -1) {
              path.unshift(points[at]);
              at = parents[at];
            }
            consider(
              [port(source, ports[start]), ...path, port(target, ports[end])],
              ports[start],
              ports[end],
              distances[to],
            );
          }
        }
      }
    }
    if (!best) {
      const sourceHandle = pinned?.source ?? 'r',
        targetHandle = pinned?.target ?? 'l';
      const a = port(source, sourceHandle),
        b = port(target, targetHandle);
      best = {
        points: [a, port(source, sourceHandle, clearance), port(target, targetHandle, clearance), b],
        sourceHandle,
        targetHandle,
        label: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      };
    }
    result[edge.rid] = renderRoute(best, curveObstacles);
    occupied.push(boxAt(best.label, width));
    if (best.sourceMark) occupied.push(markBox(best.sourceMark));
    if (best.targetMark) occupied.push(markBox(best.targetMark));
    reserve(edge.sourceRid, best.sourceHandle);
    reserve(edge.targetRid, best.targetHandle);
    previous.push({ source: edge.sourceRid, target: edge.targetRid, lines: lines(best.points) });
  }
  return result;
}

// A bend never reaches past the midpoint of either adjacent segment. Its
// quadratic Bézier stays inside the box of its two tangencies and the corner.
function renderRoute(route: RouteGeometry, obstacles: Box[]): RelationRoute {
  const { points } = route;
  const anchors = [route.label, route.sourceMark, route.targetMark].filter((point): point is Point => !!point);
  const commands = [`M ${points[0].x},${points[0].y}`];
  for (let i = 1; i < points.length - 1; i++) {
    const corner = points[i],
      before = points[i - 1],
      after = points[i + 1];
    let reach = Math.min(
      bendReach,
      distance(before, corner) / 2,
      distance(after, corner) / 2,
      ...anchors.map(point => distance(corner, point) + 4),
    );
    while (reach >= 1) {
      const start = along([corner, before], reach),
        end = along([corner, after], reach);
      const x = Math.min(start.x, corner.x, end.x),
        y = Math.min(start.y, corner.y, end.y);
      const bounds = {
        x,
        y,
        width: Math.max(start.x, corner.x, end.x) - x,
        height: Math.max(start.y, corner.y, end.y) - y,
      };
      if (!obstacles.some(box => overlaps(bounds, box))) {
        commands.push(`L ${start.x},${start.y} Q ${corner.x},${corner.y} ${end.x},${end.y}`);
        break;
      }
      reach /= 2;
    }
    if (reach < 1) commands.push(`L ${corner.x},${corner.y}`);
  }
  const last = points[points.length - 1];
  commands.push(`L ${last.x},${last.y}`);
  return { ...route, path: commands.join(' ') };
}

export function moveRelation(
  route: RelationRoute,
  from: Point,
  to: Point,
  positions: Positions,
  titles: GraphBox[] = [],
): RelationRoute {
  if (!from.x && !from.y && !to.x && !to.y) return route;
  const shift = (point: Point | undefined, delta: Point) =>
    point ? { x: point.x + delta.x, y: point.y + delta.y } : undefined;
  const together = from.x === to.x && from.y === to.y;
  const points = route.points.map((point, index, all) => {
    const change =
      together || index === 0
        ? from
        : index === all.length - 1
          ? to
          : index === 1
            ? from
            : index === all.length - 2
              ? to
              : { x: 0, y: 0 };
    return { x: point.x + change.x, y: point.y + change.y };
  });
  const obstacles = [
    ...Object.values(positions).map(point => ({ ...point, width: CARD_WIDTH, height: CARD_HEIGHT })),
    ...titles,
  ];
  return renderRoute(
    {
      ...route,
      points,
      sourceMark: shift(route.sourceMark, from),
      targetMark: shift(route.targetMark, to),
      label: together
        ? shift(route.label, from)!
        : (caption(points, 200, obstacles) ?? points[Math.floor(points.length / 2)]),
    },
    obstacles,
  );
}

export function relationLabelWidth(name: string, draft = false) {
  return Math.min(200, [...name].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 255 ? 12 : 7), 0) + (draft ? 44 : 12));
}

export function createRelationRouter() {
  let previous:
    | {
        graph: GraphSnapshot;
        positions: Positions;
        routes: Record<string, RelationRoute>;
        widths: Record<string, number>;
        titles: GraphBox[];
        edgePorts: LayoutPorts;
      }
    | undefined;
  return (
    graph: GraphSnapshot,
    positions: Positions,
    widths: Record<string, number>,
    titles: GraphBox[] = [],
    edgePorts: LayoutPorts = automaticPorts,
  ) => {
    const fixed: Record<string, RelationRoute> = {};
    if (previous?.graph === graph && previous.widths === widths && previous.edgePorts === edgePorts) {
      const moved = graph.nodes.filter(
        node =>
          positions[node.rid].x !== previous!.positions[node.rid].x ||
          positions[node.rid].y !== previous!.positions[node.rid].y,
      );
      if (!moved.length && JSON.stringify(titles) === JSON.stringify(previous.titles)) return previous.routes;
      // Halfway around a quadratic bend the nearest straight leg is at most reach / 4 away.
      const margin = 4 + bendReach / 4;
      const obstacles = moved.map(node => ({
        x: positions[node.rid].x - margin,
        y: positions[node.rid].y - margin,
        width: CARD_WIDTH + margin * 2,
        height: CARD_HEIGHT + margin * 2,
      }));
      for (const edge of graph.edges) {
        const route = previous.routes[edge.rid];
        if (moved.some(node => node.rid === edge.sourceRid || node.rid === edge.targetRid)) continue;
        const annotations = [
          boxAt(route.label, widths[edge.rid]),
          ...[route.sourceMark, route.targetMark].filter((point): point is Point => !!point).map(markBox),
        ];
        if (titles.some(box => annotations.some(annotation => overlaps(annotation, box)))) continue;
        if (
          obstacles.some(
            box =>
              annotations.some(annotation => overlaps(annotation, box)) ||
              segments(route.points).some(([a, b]) => hits(a, b, box)),
          )
        )
          continue;
        fixed[edge.rid] = route;
      }
    }
    const routes = routeRelations(graph, positions, fixed, widths, titles, edgePorts);
    previous = { graph, positions, routes, widths, titles, edgePorts };
    return routes;
  };
}
