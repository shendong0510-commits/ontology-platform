import type { DefinitionHit, LinkSummary } from '../../../shared/api/typeGraph';

/** 使用服务端返回的权限和本次会话的分组授权交集，同一稳定标识在画布上只出现一次。 */
export function findReferenceNodes(
  items: readonly DefinitionHit[],
  visibleNodes: readonly DefinitionHit[],
  referenceDomains: ReadonlySet<string>,
): DefinitionHit[] {
  const seen = new Set(visibleNodes.map((node) => node.id));
  return items.filter((hit) => {
    if (hit.kind !== 'objectType' || !hit.model || !referenceDomains.has(hit.domainId)) {
      return false;
    }
    if (seen.has(hit.id)) return false;
    seen.add(hit.id);
    return true;
  });
}

/** 建链后仅补显本次选用的端点，保持其余跨组关系、公共分组原有的显隐状态。 */
export function revealLinkEndpoints(
  link: Pick<LinkSummary, 'from' | 'to'>,
  visibleNodes: readonly DefinitionHit[],
  publicNodeIds: ReadonlySet<string>,
  crossGroupNodeIds: ReadonlySet<string>,
  referenceIds: readonly string[],
): string[] | null {
  const next = new Set(referenceIds);
  for (const id of [link.from, link.to]) {
    if (
      (publicNodeIds.has(id) || crossGroupNodeIds.has(id)) &&
      !visibleNodes.some((node) => node.id === id)
    ) {
      next.add(id);
    }
  }
  return next.size > referenceIds.length ? [...next] : null;
}
