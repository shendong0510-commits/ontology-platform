// 类型图异步授权计数纯函数：筛选已发布非草稿节点，并将回填计数稳定投影到展示节点。
import { normalizeObjectCountIds, type ObjectCountMap } from '../../../shared/api/objectCounts';
import type { DefinitionHit } from '../../../shared/api/typeGraph';

export function collectVisiblePublishedNodeIds(nodes: readonly DefinitionHit[]): string[] {
  const ids: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'objectType' && typeof node.revision !== 'number' && node.id) {
      ids.push(node.id);
    }
  }
  return normalizeObjectCountIds(ids);
}

export function projectNodesWithCounts(
  nodes: readonly DefinitionHit[],
  counts: ObjectCountMap | undefined,
): readonly DefinitionHit[] {
  if (!counts || counts.size === 0) return nodes;
  let changed = false;
  const projected = nodes.map((node) => {
    if (node.kind !== 'objectType' || typeof node.revision === 'number' || !counts.has(node.id)) {
      return node;
    }
    const nextCount = counts.get(node.id) ?? null;
    if (node.count === nextCount) return node;
    changed = true;
    return { ...node, count: nextCount };
  });
  return changed ? projected : nodes;
}
