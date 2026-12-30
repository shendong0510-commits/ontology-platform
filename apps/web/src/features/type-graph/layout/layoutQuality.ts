import { type BorderAnchor, type Point, type Rect, straightLine } from '../geometry/edgeRouting';

type Item = Pick<Rect, 'id' | 'width' | 'height'>;
type Positions = Map<string, Point>;
export type PlacementEdge = { readonly from: string; readonly to: string; readonly anchor?: BorderAnchor };

const turn = (a: Point, b: Point, c: Point) =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

/** 用实际边框落点比较直线。只在两条线内部相交时计数，共用端点不算。 */
function measureLines(items: readonly Item[], positions: Positions, edges: readonly PlacementEdge[]) {
  const rects = items.map((item) => ({ ...item, ...positions.get(item.id)! }));
  const byId = new Map(rects.map((r) => [r.id, r]));
  const lines: ReturnType<typeof straightLine>[] = [];
  let blocked = 0;
  let crossings = 0;
  for (const edge of edges) {
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    if (!a || !b || a === b) continue;
    const line = straightLine(a, b, rects.filter((r) => r !== a && r !== b), edge.anchor);
    if (line.blocked) blocked++;
    const { from: p, to: q } = line;
    for (const { from: r, to: s } of lines) {
      if (turn(p, q, r) * turn(p, q, s) < 0 && turn(r, s, p) * turn(r, s, q) < 0) crossings++;
    }
    lines.push(line);
  }
  return { blocked, crossings };
}

/** 先比较遮挡，再比较交叉，最后选在当前窗口中更紧凑、连线更短的排法。 */
export function chooseLayout(
  candidates: Positions[], items: readonly Item[], edges: readonly PlacementEdge[], aspect: number,
): Positions {
  if (candidates.length === 1) return candidates[0]!;
  const ranked = candidates.map((positions) => {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const item of items) {
      const { x, y } = positions.get(item.id)!;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + item.width);
      bottom = Math.max(bottom, y + item.height);
    }
    let length = 0;
    for (const edge of edges) {
      const a = positions.get(edge.from);
      const b = positions.get(edge.to);
      if (a && b) length += Math.hypot(a.x - b.x, a.y - b.y);
    }
    const extent = Math.max(right - left, (bottom - top) * aspect);
    return { positions, cost: extent + length / Math.max(1, edges.length) };
  }).sort((a, b) => a.cost - b.cost);

  // 大图先按外形和距离筛选，限制主线程上逐边检查的次数。
  const comparisons = edges.length * (items.length + edges.length);
  const limit = Math.max(1, Math.floor(250_000 / Math.max(1, comparisons)));
  if (limit === 1 || !edges.length) return ranked[0]!.positions;
  return ranked.slice(0, limit)
    .map(({ positions }) => ({ positions, ...measureLines(items, positions, edges) }))
    .sort((a, b) => a.blocked - b.blocked || a.crossings - b.crossings)[0]!.positions;
}
