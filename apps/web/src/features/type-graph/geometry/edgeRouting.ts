// 类型图几何只依赖卡片矩形。拖线预览、正式连线和点击热区共用同一套边界计算。
export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect extends Point {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export type AnchorSide = 'left' | 'right' | 'top' | 'bottom';

export interface BorderAnchor {
  readonly nodeId: string;
  readonly side: AnchorSide;
  /** 沿水平边从左向右、沿垂直边从上向下的相对位置。 */
  readonly ratio: number;
}

interface RouteEdgeInput {
  readonly id: string;
  readonly sourceRect: Rect;
  readonly targetRect: Rect;
  readonly obstacles: readonly Rect[];
  readonly anchor?: BorderAnchor;
}

export interface BatchEdgeDescriptor {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly anchor?: BorderAnchor;
}

export interface RoutedEdgePath {
  readonly id: string;
  readonly svgPath: string;
  readonly sourcePoint: Point;
  readonly targetPoint: Point;
  readonly labelPoint: Point;
  readonly labelMaxWidth: number;
  readonly sourceMarkerPoint: Point;
  readonly targetMarkerPoint: Point;
  readonly isSelfLoop: boolean;
  readonly isStraight: boolean;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));
const center = (r: Rect): Point => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const lerp = (a: Point, b: Point, t: number): Point => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
});
const horizontal = (side: AnchorSide) => side === 'top' || side === 'bottom';
const normal: Record<AnchorSide, Point> = {
  left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 },
};

/** 指针落在透明边缘区时吸附到最近的边，拐角避开卡片圆角。 */
export function borderAnchor(r: Rect, p: Point): BorderAnchor {
  const dx = p.x - r.x;
  const dy = p.y - r.y;
  const side: AnchorSide = Math.min(dx, r.width - dx) < Math.min(dy, r.height - dy)
    ? dx < r.width / 2 ? 'left' : 'right'
    : dy < r.height / 2 ? 'top' : 'bottom';
  const ratio = horizontal(side) ? dx / r.width : dy / r.height;
  return { nodeId: r.id, side, ratio: clamp(ratio, 0, 1) };
}

export function borderPoint(r: Rect, anchor: BorderAnchor): Point {
  const { side, ratio } = anchor;
  const len = horizontal(side) ? r.width : r.height;
  const inset = Math.min(6, len / 2);
  const along = clamp(ratio * len, inset, len - inset);
  return horizontal(side)
    ? { x: r.x + along, y: r.y + (side === 'top' ? 0 : r.height) }
    : { x: r.x + (side === 'left' ? 0 : r.width), y: r.y + along };
}

/** 沿卡片中心指向对方，求射线与矩形边界的交点。 */
function facing(r: Rect, p: Point): BorderAnchor {
  const c = center(r);
  const dx = p.x - c.x;
  const dy = p.y - c.y;
  const scale = Math.max(Math.abs(dx) / r.width, Math.abs(dy) / r.height);
  if (!scale) return { nodeId: r.id, side: 'right', ratio: 0.5 };
  return borderAnchor(r, { x: c.x + dx / (2 * scale), y: c.y + dy / (2 * scale) });
}

function pointsOutwards(side: AnchorSide, from: Point, to: Point) {
  const n = normal[side];
  return (to.x - from.x) * n.x + (to.y - from.y) * n.y > 0;
}

export function endpoints(a: Rect, b: Rect, anchor?: BorderAnchor) {
  let start = facing(a, center(b));
  let end = facing(b, center(a));
  // 拖动卡片后若选定边已背向对端，本次临时使用朝向对方的交点，不抹掉原选择。
  if (anchor?.nodeId === a.id && pointsOutwards(anchor.side, borderPoint(a, anchor), center(b))) {
    start = anchor;
    end = facing(b, borderPoint(a, anchor));
  } else if (anchor?.nodeId === b.id && pointsOutwards(anchor.side, borderPoint(b, anchor), center(a))) {
    end = anchor;
    start = facing(a, borderPoint(b, anchor));
  }
  return { start, end };
}

type Interval = [number, number];

/** 沿直线的参数区间求交，不按像素采样。 */
function intersection(a: Point, b: Point, box: Rect, pad: number): Interval | null {
  let lo = 0;
  let hi = 1;
  for (const axis of ['x', 'y'] as const) {
    const min = box[axis] - pad;
    const max = box[axis] + (axis === 'x' ? box.width : box.height) + pad;
    const delta = b[axis] - a[axis];
    if (!delta) {
      if (a[axis] <= min || a[axis] >= max) return null;
      continue;
    }
    const t0 = (min - a[axis]) / delta;
    const t1 = (max - a[axis]) / delta;
    lo = Math.max(lo, Math.min(t0, t1));
    hi = Math.min(hi, Math.max(t0, t1));
    if (hi <= lo) return null;
  }
  return [lo, hi];
}

function unobstructed(a: Point, b: Point, rects: readonly Rect[]) {
  return !rects.some((r) => intersection(a, b, r, 3));
}

/** 优先保留中心直连。遇障碍只沿边框试移端点，绝不添加绕行拐点。 */
export function straightLine(a: Rect, b: Rect, others: readonly Rect[], anchor?: BorderAnchor) {
  const { start, end } = endpoints(a, b, anchor);
  const from = borderPoint(a, start);
  const to = borderPoint(b, end);
  if (unobstructed(from, to, others)) return { from, to, blocked: false };
  for (const ratio of [0.15, 0.85]) {
    const x = anchor === start ? from : borderPoint(a, { ...start, ratio });
    const y = anchor === end ? to : borderPoint(b, { ...end, ratio });
    for (const [p, q] of [[x, to], [from, y], [x, y]]) {
      if (pointsOutwards(start.side, p, q) && pointsOutwards(end.side, q, p) &&
          unobstructed(p, q, others)) return { from: p, to: q, blocked: false };
    }
  }
  return { from, to, blocked: others.some((r) => intersection(from, to, r, 2)) };
}

const coords = (p: Point) => `${p.x} ${p.y}`;
const linePath = (a: Point, b: Point) => `M ${coords(a)} L ${coords(b)}`;

/** 遮挡不可避免时仅裁去卡片下方的部分。淡化卡片也不会透出穿字的线或命中区。 */
function visiblePath(a: Point, b: Point, others: readonly Rect[]) {
  const cuts: Interval[] = [];
  for (const r of others) {
    const part = intersection(a, b, r, 2);
    if (part) cuts.push(part);
  }
  if (!cuts.length) return linePath(a, b);
  let cursor = 0;
  const parts: string[] = [];
  for (const [lo, hi] of cuts.sort((x, y) => x[0] - y[0])) {
    if (cursor < lo) parts.push(linePath(lerp(a, b, cursor), lerp(a, b, lo)));
    cursor = Math.max(cursor, hi);
  }
  if (cursor < 1) parts.push(linePath(lerp(a, b, cursor), b));
  return parts.join(' ');
}

function labelSpace(p: Point, boxes: readonly Rect[]) {
  let width = 220;
  for (const box of boxes) {
    if (p.y < box.y - 15 || p.y > box.y + box.height + 15) continue;
    const gap = Math.max(box.x - p.x, p.x - box.x - box.width);
    width = Math.min(width, 2 * (gap - 4));
    if (width <= 0) return 0;
  }
  return width;
}

type EdgeLine = Omit<RoutedEdgePath, 'labelPoint' | 'labelMaxWidth'>;

const LABEL_WIDTH = 40;
const LABEL_HEIGHT = 26;

/** 数量标记先占线中点，再向两侧寻找不遮挡卡片或其他标记的落点。 */
function labelOnLine(
  line: EdgeLine, boxes: readonly Rect[], taken: readonly Point[], neighbors: readonly EdgeLine[],
) {
  const a = line.isSelfLoop ? line.sourceMarkerPoint : line.sourcePoint;
  const b = line.isSelfLoop ? line.targetMarkerPoint : line.targetPoint;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy) || 1;
  const middle = lerp(a, b, 0.5);
  let point = middle;
  let space = -1;
  for (const offset of [0, -24, 24, -48, 48, -80, 80, -120, 120, -176, 176, -256, 256]) {
    if (offset && Math.abs(offset) > length / 2 - 14) continue;
    const p = lerp(a, b, 0.5 + offset / length);
    if (taken.some((q) => Math.abs(q.x - p.x) < LABEL_WIDTH && Math.abs(q.y - p.y) < LABEL_HEIGHT)) continue;
    const width = labelSpace(p, boxes);
    if (width > space) {
      point = p;
      space = width;
    }
    if (width >= LABEL_WIDTH) {
      // 数量属于当前线，避免把它放在两条线的交叉处。
      const badge = {
        id: '', x: p.x - LABEL_WIDTH / 2, y: p.y - LABEL_HEIGHT / 2,
        width: LABEL_WIDTH, height: LABEL_HEIGHT,
      };
      if (!neighbors.some((other) => other.id !== line.id && !other.isSelfLoop &&
          intersection(other.sourcePoint, other.targetPoint, badge, 0))) {
        return { labelPoint: p, labelMaxWidth: width };
      }
    }
  }
  // 两张卡片被拖到贴在一起时，将标记放到间隙外侧。
  if (space < LABEL_WIDTH) {
    for (const offset of [24, -24, 52, -52, 84, -84, 136, -136]) {
      const p = { x: middle.x - (dy / length) * offset, y: middle.y + (dx / length) * offset };
      if (taken.some((q) => Math.abs(q.x - p.x) < LABEL_WIDTH && Math.abs(q.y - p.y) < LABEL_HEIGHT)) continue;
      const width = labelSpace(p, boxes);
      if (width >= LABEL_WIDTH) return { labelPoint: p, labelMaxWidth: width };
    }
  }
  return { labelPoint: point, labelMaxWidth: Math.max(LABEL_WIDTH, space) };
}

/** 自关联无法用一段直线区分两端，用卡片外侧三段短直线保留可点击的回路。 */
function selfLoop(input: RouteEdgeInput, others: readonly Rect[]): EdgeLine {
  const { id, sourceRect: rect, anchor } = input;
  const choices: AnchorSide[] = anchor ? [anchor.side] : ['top', 'bottom', 'right', 'left'];
  const paths = choices.map((side) => {
    const start = anchor?.ratio ?? 0.32;
    const end = start < 0.5 ? Math.max(0.68, start + 0.35) : Math.min(0.32, start - 0.35);
    const sourcePoint = borderPoint(rect, { nodeId: rect.id, side, ratio: start });
    const targetPoint = borderPoint(rect, { nodeId: rect.id, side, ratio: end });
    const extend = (p: Point) => ({ x: p.x + normal[side].x * 32, y: p.y + normal[side].y * 32 });
    const p = extend(sourcePoint);
    const q = extend(targetPoint);
    return { sourcePoint, targetPoint, p, q };
  });
  const { sourcePoint, targetPoint, p, q } = paths.find((s) =>
    unobstructed(s.sourcePoint, s.p, others) && unobstructed(s.p, s.q, others) &&
    unobstructed(s.q, s.targetPoint, others)) ?? paths[0];
  return {
    id, isSelfLoop: true, isStraight: false, sourcePoint, targetPoint,
    svgPath: `${linePath(sourcePoint, p)} L ${coords(q)} L ${coords(targetPoint)}`,
    sourceMarkerPoint: p, targetMarkerPoint: q,
  };
}

function routeLine(input: RouteEdgeInput): EdgeLine {
  const { id, sourceRect: a, targetRect: b, obstacles, anchor } = input;
  const others = obstacles.filter((r) => r.id !== a.id && r.id !== b.id);
  if (a.id === b.id) return selfLoop(input, others);
  const { from, to, blocked } = straightLine(a, b, others, anchor);
  const fraction = Math.min(0.24, 20 / (Math.hypot(to.x - from.x, to.y - from.y) || 1));
  return {
    id, isSelfLoop: false, isStraight: true, sourcePoint: from, targetPoint: to,
    svgPath: blocked ? visiblePath(from, to, others) : linePath(from, to),
    sourceMarkerPoint: lerp(from, to, fraction), targetMarkerPoint: lerp(from, to, 1 - fraction),
  };
}

export function routeGraphEdges(params: {
  readonly edges: readonly BatchEdgeDescriptor[];
  readonly rects: readonly Rect[];
  readonly previousRoutes?: ReadonlyMap<string, RoutedEdgePath>;
  readonly onlyEdgeIds?: ReadonlySet<string>;
}): Map<string, RoutedEdgePath> {
  const { edges, rects, previousRoutes, onlyEdgeIds } = params;
  const byId = new Map(rects.map((r) => [r.id, r]));
  const routes = new Map<string, RoutedEdgePath>();
  const lines: EdgeLine[] = [];
  const labels: Point[] = [];
  // 先定直线，再把数字放在能看清属于哪条关系的位置。拖动时复用未受影响的线和数字。
  for (const { id, sourceId, targetId, anchor } of edges) {
    const sourceRect = byId.get(sourceId);
    const targetRect = byId.get(targetId);
    if (!sourceRect || !targetRect) continue;
    const old = previousRoutes?.get(id);
    if (old && onlyEdgeIds && !onlyEdgeIds.has(id)) {
      routes.set(id, old);
      lines.push(old);
      labels.push(old.labelPoint);
    } else {
      lines.push(routeLine({ id, sourceRect, targetRect, obstacles: rects, anchor }));
    }
  }
  for (const line of lines) {
    const { id } = line;
    if (routes.has(id)) continue;
    const old = previousRoutes?.get(id);
    const path = { ...line, ...labelOnLine(line, rects, labels, lines) };
    labels.push(path.labelPoint);
    const same = old && old.svgPath === path.svgPath && old.labelPoint.x === path.labelPoint.x &&
      old.labelPoint.y === path.labelPoint.y && old.labelMaxWidth === path.labelMaxWidth;
    routes.set(id, same ? old : path);
  }
  return routes;
}
