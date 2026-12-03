import type { Node } from '@xyflow/react';
import type { RelationEdge } from './GraphParts';

const nodeValues = new Set(['position', 'data', 'style']);
const edgeValues = new Set(['data', 'domAttributes']);
const selectHandler = new Set(['onSelect']);
const none = new Set<string>();
function same(a: object, b: object, omit = none): boolean {
  const values = a as Record<string, unknown>,
    previous = b as Record<string, unknown>;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(key => {
      if (omit.has(key) || values[key] === previous[key]) return true;
      const left = values[key],
        right = previous[key];
      return (
        Array.isArray(left) &&
        Array.isArray(right) &&
        left.length === right.length &&
        left.every((value: unknown, index) => value === right[index])
      );
    })
  );
}

// Controlled elements are immutable. Preserve their references when only an
// unrelated card moved, so React Flow can retain its node/edge internals.
export function createGraphElementCache() {
  let nodes = new Map<string, Node>(),
    edges = new Map<string, RelationEdge>();
  let nodeList: Node[] = [],
    edgeList: RelationEdge[] = [];
  return {
    nodes<T extends Node>(next: T[]): T[] {
      const result = next.map(node => {
        const previous = nodes.get(node.id);
        return previous &&
          same(node, previous, nodeValues) &&
          same(node.data, previous.data) &&
          same(node.style ?? {}, previous.style ?? {}) &&
          node.position.x === previous.position.x &&
          node.position.y === previous.position.y
          ? (previous as T)
          : node;
      });
      if (result.length === nodeList.length && result.every((node, i) => node === nodeList[i])) return nodeList as T[];
      nodes = new Map(result.map(node => [node.id, node]));
      nodeList = result;
      return result;
    },
    edges(next: RelationEdge[]): RelationEdge[] {
      const result = next.map(edge => {
        const previous = edges.get(edge.id);
        // onSelect forwards through GraphWorkspace's live selection ref;
        // retaining it cannot retain an old graph, URL or profile handler.
        return previous &&
          same(edge, previous, edgeValues) &&
          same(edge.data ?? {}, previous.data ?? {}, selectHandler) &&
          same(edge.domAttributes ?? {}, previous.domAttributes ?? {})
          ? previous
          : edge;
      });
      if (result.length === edgeList.length && result.every((edge, i) => edge === edgeList[i])) return edgeList;
      edges = new Map(result.map(edge => [edge.id, edge]));
      edgeList = result;
      return result;
    },
  };
}
