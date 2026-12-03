import { resourceLabel } from '@/lib/text/displayLabels';
import { clusterFrames, clusterTitles } from './graphClusters';
import { layoutScore, overlapCount, type GraphSnapshot, type LayoutPorts, type Positions } from './graphModel';
import { relationLabelWidth, routeClutter, routeRelations } from './graphRouting';

/** Keep the current coordinates when reorganizing would make the drawing harder to follow. */
export function suggestGraphLayout(
  graph: GraphSnapshot,
  current: Positions,
  candidate: Positions,
  ports?: LayoutPorts,
): Positions {
  const nodes = graph.nodes;
  if (nodes.every(({ rid }) => current[rid]?.x === candidate[rid]?.x && current[rid]?.y === candidate[rid]?.y)) {
    return current;
  }
  if (nodes.some(({ rid }) => !current[rid])) return candidate;
  const visible = Object.fromEntries(nodes.map(({ rid }) => [rid, current[rid]]));
  if (overlapCount(visible) || !graph.edges.length) return candidate;

  // Routing two full dense graphs synchronously would delay a toolbar click.
  // The shelf score also measures occupied space, independent of the origin.
  if (nodes.length > 60 || graph.edges.length > 60) {
    return layoutScore(graph, candidate).cost < layoutScore(graph, visible).cost ? candidate : current;
  }
  const widths = Object.fromEntries(graph.edges.map(edge => [edge.rid, relationLabelWidth(resourceLabel(edge))]));
  const measure = (positions: Positions) =>
    routeClutter(routeRelations(graph, positions, {}, widths, clusterTitles(clusterFrames(graph, positions)), ports));
  const before = measure(visible),
    after = measure(candidate);
  return after.crossings < before.crossings || (after.crossings === before.crossings && after.cost < before.cost)
    ? candidate
    : current;
}
