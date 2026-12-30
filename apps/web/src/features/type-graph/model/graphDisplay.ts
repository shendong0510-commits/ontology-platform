import type { SessionDomain } from '../../../shared/api/requests';
import type { GraphEdge, GraphGroup } from '../../../shared/api/typeGraph';
import type { TypeGraphVisibilityProjection } from './graphModel';

/** 个人视图只选择对象，关系始终从可见图重新计算。 */
export function selectViewObjects(
  source: TypeGraphVisibilityProjection,
  ids: ReadonlySet<string>,
): TypeGraphVisibilityProjection {
  return {
    ...source,
    visibleNodes: source.visibleNodes.filter((node) => ids.has(node.id)),
    visibleGroups: [],
    visibleEdges: source.visibleEdges.filter((edge) => ids.has(edge.from) && ids.has(edge.to)),
  };
}

/** 总图折叠按实际归属聚合，双向链接仍保留各自的原始端点，不能用汇总卡片建链。 */
export function collapseDomains(
  source: TypeGraphVisibilityProjection,
  domains: readonly SessionDomain[],
  collapsed: readonly string[],
): TypeGraphVisibilityProjection {
  if (!collapsed.length) return source;
  const names = new Map(domains.map((d) => [d.id, d.name]));
  const hidden = new Set(collapsed);
  const groups = new Map<string, GraphGroup>();
  const representatives = new Map<string, string>();
  const visibleNodes = source.visibleNodes.filter(({ id, domainId }) => {
    const label = names.get(domainId);
    if (!hidden.has(domainId) || !label) return true;
    const card = 'domain:' + domainId;
    representatives.set(id, card);
    const count = groups.get(card)?.memberCount ?? 0;
    groups.set(card, { id: card, domainId, label, memberCount: count + 1, collapsed: true });
    return false;
  });
  const bundles = new Map<string, GraphEdge>();
  for (const edge of source.visibleEdges) {
    const from = representatives.get(edge.from) ?? edge.from;
    const to = representatives.get(edge.to) ?? edge.to;
    if (from === to && groups.has(from)) continue;
    const key = from < to ? from + '|' + to : to + '|' + from;
    let bundle = bundles.get(key);
    if (!bundle) {
      bundle = { from, to, count: 0, links: [] };
      bundles.set(key, bundle);
    }
    bundle.links.push(...edge.links);
    bundle.count += edge.count;
  }
  return {
    ...source,
    visibleNodes,
    visibleGroups: Array.from(groups.values()),
    visibleEdges: Array.from(bundles.values()),
  };
}
