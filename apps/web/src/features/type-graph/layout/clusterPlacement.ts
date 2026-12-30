// 全部分组排版。保留组内层次，让邻近的分组和公共对象尽可能贴近其实际引用者。
import type { Point } from '../geometry/edgeRouting';
import { chooseLayout, type PlacementEdge } from './layoutQuality';

interface Size { readonly width: number; readonly height: number }
interface Item extends Point, Size { readonly id: string }
export interface Cluster extends Size {
  readonly key: string;
  readonly isPublic: boolean;
  readonly hasInternalLinks: boolean;
  readonly items: readonly Item[];
}

/** 从连接最多的一组开始，优先接上与最近一组有较多关系的分组。相同权重沿用稳定的分组顺序。 */
function orderClusters(clusters: readonly Cluster[], links: readonly PlacementEdge[], owner: Map<string, Cluster>) {
  const weight = new Map(clusters.map((cluster) => [cluster, new Map<Cluster, number>()]));
  for (const link of links) {
    const a = owner.get(link.from)!;
    const b = owner.get(link.to)!;
    const aLinks = weight.get(a);
    const bLinks = weight.get(b);
    if (!aLinks || !bLinks) continue;
    aLinks.set(b, (aLinks.get(b) ?? 0) + 1);
    bLinks.set(a, (bLinks.get(a) ?? 0) + 1);
  }
  const pending = new Set(clusters);
  const result: Cluster[] = [];
  while (pending.size) {
    const previous = result.at(-1);
    const neighbors = previous && weight.get(previous);
    let next: Cluster | undefined;
    for (const cluster of pending) {
      const count = neighbors?.get(cluster) ?? 0;
      const best = next ? neighbors?.get(next) ?? 0 : 0;
      if (!next || count > best || (count === best && weight.get(cluster)!.size > weight.get(next)!.size)) {
        next = cluster;
      }
    }
    pending.delete(next!);
    result.push(next!);
  }
  return result;
}

/** 与业务对象关联的公共卡片按相邻节点的平均位置排序。已有组内关系时保留 ELK 的相对位置。 */
function publicBlock(cluster: Cluster, neighbors: Map<string, Point[]>, horizontal: boolean, span: number) {
  if (cluster.hasInternalLinks) return cluster;
  const axis = horizontal ? 'x' : 'y';
  const center = (item: Item) => {
    const points = neighbors.get(item.id);
    return points ? points.reduce((sum, point) => sum + point[axis], 0) / points.length : Infinity;
  };
  const sorted = [...cluster.items].sort((a, b) => center(a) - center(b));
  const width = Math.max(...sorted.map((item) => item.width));
  const height = Math.max(...sorted.map((item) => item.height));
  const stepX = width + 136;
  const stepY = height + 48;
  const slots = Math.max(
    Math.ceil(Math.sqrt(sorted.length)),
    Math.floor((span + (horizontal ? 136 : 48)) / (horizontal ? stepX : stepY)),
  );
  const items = sorted.map((item, i) => {
    const along = i % slots;
    const row = Math.floor(i / slots);
    return { ...item, x: (horizontal ? along : row) * stepX, y: (horizontal ? row : along) * stepY };
  });
  return {
    items,
    width: Math.max(...items.map((item) => item.x + width)),
    height: Math.max(...items.map((item) => item.y + height)),
  };
}

/** 尝试不同换行位置和公共组方位，业务组各占独立区域。 */
export function placeClusters(
  clusters: readonly Cluster[],
  edges: readonly PlacementEdge[],
  viewportAspectRatio: number,
  layerAxis: 'x' | 'y' = 'x',
): Map<string, Point> {
  const owner = new Map<string, Cluster>();
  for (const cluster of clusters) {
    for (const item of cluster.items) owner.set(item.id, cluster);
  }
  const links = edges.filter(({ from, to }) =>
    owner.has(from) && owner.has(to) && owner.get(from) !== owner.get(to),
  );
  const shared = clusters.find((group) =>
    group.isPublic && links.some(({ from, to }) => owner.get(from) === group || owner.get(to) === group),
  );
  const groups = orderClusters(clusters.filter((c) => c !== shared), links, owner);
  const area = groups.reduce((sum, c) => sum + (c.width + 140) * (c.height + 104), 0);
  const aspect = Math.max(1, Math.min(2.2, viewportAspectRatio || 1.6));
  const limit = Math.max(960, Math.sqrt(area * aspect), ...groups.map((c) => c.width));
  // 只整组移动。除原来的换行位置，再试较宽的排版和相反的邻接顺序。
  const candidates: Map<string, Point>[] = [];
  const orders = [groups, [...groups].reverse()];
  if (groups.length > 2) orders.push([...groups].sort((a, b) => a.width - b.width));
  for (const order of orders) {
    for (const maxWidth of [limit, limit * 1.5]) {
      candidates.push(...packGroups(order, shared, links, owner, maxWidth));
    }
  }
  const items = clusters.flatMap((c) => c.items);
  let best = chooseLayout(candidates, items, edges, aspect);

  // 组内分层时还看不到跨组线。只在同层试换一轮相邻卡片，保留组边界和主从方向。
  if (items.length <= 40 && edges.length <= 80) {
    for (const group of clusters) {
      const layers = new Map<number, Item[]>();
      for (const item of group.items) {
        const key = group.isPublic && !group.hasInternalLinks ? 0 : item[layerAxis];
        const row = layers.get(key) ?? [];
        row.push(item);
        layers.set(key, row);
      }
      for (const layer of layers.values()) {
        layer.sort((a, b) => {
          const p = best.get(a.id)!;
          const q = best.get(b.id)!;
          return p.y - q.y || p.x - q.x;
        });
        for (let i = 1; i < layer.length; i++) {
          const a = layer[i - 1]!;
          const b = layer[i]!;
          if (a.width !== b.width || a.height !== b.height) continue;
          const trial = new Map(best);
          trial.set(a.id, best.get(b.id)!);
          trial.set(b.id, best.get(a.id)!);
          best = chooseLayout([best, trial], items, edges, aspect);
          if (best === trial) [layer[i - 1], layer[i]] = [b, a];
        }
      }
    }
  }
  const originX = Math.min(...Array.from(best.values(), (point) => point.x));
  const originY = Math.min(...Array.from(best.values(), (point) => point.y));
  return new Map(Array.from(best, ([id, p]) => [id, { x: 60 + p.x - originX, y: 60 + p.y - originY }]));
}

function packGroups(
  groups: readonly Cluster[], shared: Cluster | undefined, links: readonly PlacementEdge[],
  owner: ReadonlyMap<string, Cluster>, limit: number,
) {
  const boxes: (Point & Cluster)[] = [];
  const base = new Map<string, Point>();
  let x = 0;
  let y = 0;
  let width = 0;
  let height = 0;
  for (const group of groups) {
    if (x > 0 && x + group.width > limit) {
      x = 0;
      y = height + 104;
    }
    boxes.push({ ...group, x, y });
    for (const item of group.items) base.set(item.id, { x: x + item.x, y: y + item.y });
    width = Math.max(width, x + group.width);
    height = Math.max(height, y + group.height);
    x += group.width + 140;
  }

  if (!shared) return [base];
  const candidates: Map<string, Point>[] = [];
  const neighbors = new Map<string, Point[]>();
  for (const { from, to } of links) {
    const [id, peer] = owner.get(from) === shared ? [from, to] : [to, from];
    if (owner.get(id) !== shared) continue;
    const list = neighbors.get(id) ?? [];
    list.push(base.get(peer)!);
    neighbors.set(id, list);
  }
  for (const horizontal of [true, false]) {
    const span = horizontal ? width : height;
    const block = publicBlock(shared, neighbors, horizontal, span);
    const along = horizontal ? 'x' : 'y';
    const across = horizontal ? 'y' : 'x';
    const size = horizontal ? 'height' : 'width';
    const length = horizontal ? block.width : block.height;
    const shifts = block.items.flatMap((item) =>
      (neighbors.get(item.id) ?? []).map((neighbor) => neighbor[along] - item[along]),
    );
    const mean = Math.round(shifts.reduce((sum, s) => sum + s, 0) / shifts.length);
    const offset = Math.max(Math.min(0, span - length), Math.min(Math.max(0, span - length), mean));
    const cuts = new Set(boxes.map((box) => box[across]));
    cuts.add((horizontal ? height : width) + 76);
    for (const cut of cuts) {
      // 只允许在整组的边界上留出空隙，保持业务组内的相对布局。
      if (boxes.some((box) => box[across] < cut && box[across] + box[size] > cut)) continue;
      const placed = new Map(base);
      for (const [id, item] of base) {
        if (item[across] >= cut) placed.set(id, { ...item, [across]: item[across] + block[size] + 76 });
      }
      for (const item of block.items) {
        placed.set(item.id, horizontal
          ? { x: item.x + offset, y: item.y + cut }
          : { x: item.x + cut, y: item.y + offset });
      }
      candidates.push(placed);
    }
  }
  return candidates;
}
