// 从工作台地址或左栏定位已发布类型。分组归属取当前可见定义，所有实例字段仍由同版目录决定。
import { ALL_DOMAINS_VALUE } from '../../../app/router/navigation';
import { type DefinitionSummary, getDefinition } from '../../../shared/api/definitions';
import type { RequestClient, SessionDomain } from '../../../shared/api/requests';
import type { ResolvedObjectTypeMeta } from './exploreQuery';
import { resolveCatalogObjectTypeMeta } from './exploreRelations';

interface ExploreTarget {
  id: string;
  domain: string | null;
  domains: readonly SessionDomain[];
  listed?: DefinitionSummary;
}

/** 站内选择可直接使用已加载的可见摘要。深链、后续页和重查按稳定编号核实，不扫描全量列表。 */
export async function resolveExploreTarget(
  client: RequestClient,
  ontology: string,
  timeZone: string | null,
  { id, domain, domains, listed }: ExploreTarget,
  signal: AbortSignal,
): Promise<ResolvedObjectTypeMeta | null> {
  if (!id || !domain) return null;

  let owner: string;
  if (listed?.id === id) {
    if (listed.revision !== undefined) return null;
    owner = listed.domainId;
  } else {
    const { data } = await getDefinition(client, id, { signal });
    signal.throwIfAborted();
    if (data.revision !== undefined || data.document.kind !== 'objectType' ||
        data.document.stableId !== id) return null;
    owner = data.document.domainId;
  }
  const group = domains.find((item) => item.id === owner);
  if (!group || (domain !== ALL_DOMAINS_VALUE && owner !== domain && !group.isPublic)) return null;
  return resolveCatalogObjectTypeMeta(client, ontology, id, timeZone, signal);
}
