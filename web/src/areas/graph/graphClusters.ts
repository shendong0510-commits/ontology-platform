import {
  CARD_HEIGHT,
  CARD_WIDTH,
  CLUSTER_TITLE,
  GAP_X,
  GAP_Y,
  memberships,
  type GraphSnapshot,
  type Point,
  type Positions,
} from './graphModel';

export interface GraphBox extends Point {
  width: number;
  height: number;
}
import { resourceLabel } from '@/lib/text/displayLabels';

export interface ClusterFrame extends GraphBox {
  rid: string;
  label: string;
  count: number;
}
const overlaps = (a: GraphBox, b: GraphBox) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
const framePadding = 12;

// Frames follow the actual arrangement, never a second layout computed from
// changed edges. A frame encloses every member unless that would cover another
// group's cards; only then does it shrink to a compact core, and members left
// outside keep their tag.
export function clusterFrames(graph: GraphSnapshot, positions: Positions): ClusterFrame[] {
  const assigned = new Map(graph.nodes.map(node => [node.rid, memberships(node, graph.groups)[0]?.rid]));
  const result: ClusterFrame[] = [];
  for (const group of [...graph.groups].sort(
    (a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.apiName.localeCompare(b.apiName),
  )) {
    const members = graph.nodes.filter(node => assigned.get(node.rid) === group.rid && positions[node.rid]);
    if (!members.length) continue;
    const foreign = graph.nodes
      .filter(node => assigned.get(node.rid) !== group.rid)
      .map(node => ({ ...positions[node.rid], width: CARD_WIDTH, height: CARD_HEIGHT }));
    const candidates: { box: GraphBox; count: number }[] = [];
    const bounds = (ids: string[]): GraphBox => {
      const points = ids.map(id => positions[id]);
      const x = Math.min(...points.map(point => point.x)) - framePadding,
        y = Math.min(...points.map(point => point.y)) - CLUSTER_TITLE;
      return {
        x,
        y,
        width: Math.max(...points.map(point => point.x)) + CARD_WIDTH + framePadding - x,
        height: Math.max(...points.map(point => point.y)) + CARD_HEIGHT + framePadding - y,
      };
    };
    const whole = bounds(members.map(member => member.rid));
    if (!foreign.some(box => overlaps(whole, box)) && !result.some(frame => overlaps(whole, frame))) {
      result.push({ ...whole, rid: group.rid, label: resourceLabel(group), count: members.length });
      continue;
    }
    const remaining = new Set(members.map(member => member.rid));
    while (remaining.size) {
      const component = [remaining.values().next().value!];
      remaining.delete(component[0]);
      for (let i = 0; i < component.length; i++)
        for (const id of remaining) {
          const a = positions[component[i]],
            b = positions[id];
          if (Math.abs(a.x - b.x) <= CARD_WIDTH + 64 && Math.abs(a.y - b.y) <= CARD_HEIGHT + 60) {
            component.push(id);
            remaining.delete(id);
          }
        }
      // If a compact core is obstructed, consider smaller cores before hiding
      // its frame. This also keeps one freely moved card from stretching it.
      for (const anchor of component) {
        const ordered = [...component].sort(
          (a, b) =>
            Math.hypot(positions[a].x - positions[anchor].x, positions[a].y - positions[anchor].y) -
              Math.hypot(positions[b].x - positions[anchor].x, positions[b].y - positions[anchor].y) ||
            a.localeCompare(b),
        );
        for (let count = ordered.length; count > 0; count--)
          candidates.push({ box: bounds(ordered.slice(0, count)), count });
      }
    }
    const best = candidates
      .filter(candidate => {
        const columns = 1 + (candidate.box.width - CARD_WIDTH - framePadding * 2) / (CARD_WIDTH + GAP_X),
          rows = 1 + (candidate.box.height - CARD_HEIGHT - CLUSTER_TITLE - framePadding) / (CARD_HEIGHT + GAP_Y);
        // After several members leave, an L-shaped remnant must not reserve a
        // large hollow rectangle. Default three-of-four shelves still qualify.
        return (
          candidate.count / (columns * rows) >= 0.7 &&
          !foreign.some(box => overlaps(candidate.box, box)) &&
          !result.some(frame => overlaps(candidate.box, frame))
        );
      })
      .sort(
        (a, b) =>
          b.count - a.count ||
          a.box.width * a.box.height - b.box.width * b.box.height ||
          a.box.y - b.box.y ||
          a.box.x - b.box.x,
      )[0];
    if (best) result.push({ ...best.box, rid: group.rid, label: resourceLabel(group), count: members.length });
  }
  return result;
}

// Lines between members of one frame stay inside it. A line above the frame
// lifts the whole title band over it, so the title never sits on a line.
export function encloseRelations(
  frames: ClusterFrame[],
  graph: GraphSnapshot,
  routes: Record<string, { points: Point[] } | undefined>,
): ClusterFrame[] {
  const primary = new Map(graph.nodes.map(node => [node.rid, memberships(node, graph.groups)[0]?.rid]));
  return frames.map(frame => {
    const points = graph.edges
      .filter(edge => primary.get(edge.sourceRid) === frame.rid && primary.get(edge.targetRid) === frame.rid)
      .flatMap(edge => routes[edge.rid]?.points ?? []);
    if (!points.length) return frame;
    const left = Math.min(frame.x, ...points.map(point => point.x - framePadding)),
      right = Math.max(frame.x + frame.width, ...points.map(point => point.x + framePadding)),
      bottom = Math.max(frame.y + frame.height, ...points.map(point => point.y + framePadding)),
      highest = Math.min(...points.map(point => point.y)),
      top = highest < frame.y + framePadding ? highest - CLUSTER_TITLE : frame.y;
    return { ...frame, x: left, y: top, width: right - left, height: bottom - top };
  });
}

export function clusterTitles(frames: ClusterFrame[]): GraphBox[] {
  return frames.map(frame => ({
    x: frame.x + 8,
    y: frame.y + 4,
    width: Math.min(
      frame.width - 16,
      [...frame.label].reduce((sum, character) => sum + (character.charCodeAt(0) > 255 ? 12 : 7), 0) +
        String(frame.count).length * 7 +
        76,
    ),
    height: 24,
  }));
}
