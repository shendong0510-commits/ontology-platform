// 类型图建链目标分组解析纯逻辑：单组默认当前可写组；全部分组下公共与业务连接优先可写业务组，拖线方向不改变推荐归属，跨组不明确时交由用户选择。
import type { SessionDomain } from '../../../shared/api/requests';

export type GraphLinkTargetDomainResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'direct'; readonly domainId: string }
  | {
      readonly kind: 'prompt';
      readonly reason: 'all-domains' | 'readonly-domain';
      /** 对称推导出的推荐归属分组；跨组归属不明确时为 null。 */
      readonly preferredDomainId: string | null;
      /** 端点所属的可写分组 ID（按工作台分组顺序稳定排列，与拖线方向无关）。 */
      readonly candidateDomainIds: readonly string[];
      /** 跨组不明确时为 true，弹窗不预选默认值而由用户明确选择。 */
      readonly requireExplicitChoice: boolean;
    };

export interface ResolveGraphLinkTargetDomainInput {
  readonly activeDomain: SessionDomain | null;
  readonly canEditActiveDomain: boolean;
  readonly isAllDomainsSelected: boolean;
  readonly fromNodeDomainId: string;
  readonly toNodeDomainId: string | null;
  readonly writableDomains: readonly SessionDomain[];
  /** 当前已打开改动单的真实主分组 ID，无改动单时为 null。 */
  readonly activeChangeMainDomainId: string | null;
}

/**
 * 对称解析类型图新建关系的归属分组：
 * 1. 当前处于具体可写分组：直接默认当前可写组；
 * 2. 全部分组且仅有一个可写分组：直接归属该唯一可写分组；
 * 3. 全部分组或只读分组且存在多个可写分组：
 *    - 按两端无序集合统计可写端点分组（严格与拖线方向无关）；
 *    - 公共对象与单一可写业务分组相连时，优先推荐该可写业务分组；
 *    - 两个不同可写业务分组相连时，仅当其中之一恰好是当前改动单主分组才推荐之，否则视为跨组不明确，不设默认推荐、交由用户明确选择；
 *    - 仅公共端点可写时优先推荐公共分组（或当前改动单主分组）；均不可写时仅在有唯一可写业务组或命中当前改动单主分组时推荐。
 */
export function resolveGraphLinkTargetDomain(
  input: ResolveGraphLinkTargetDomainInput,
): GraphLinkTargetDomainResolution {
  const {
    activeDomain,
    canEditActiveDomain,
    isAllDomainsSelected,
    fromNodeDomainId,
    toNodeDomainId,
    writableDomains,
    activeChangeMainDomainId,
  } = input;

  if (writableDomains.length === 0) {
    return { kind: 'none' };
  }

  if (activeDomain && canEditActiveDomain) {
    return { kind: 'direct', domainId: activeDomain.id };
  }

  const inAllDomainsView = isAllDomainsSelected || !activeDomain;
  if (inAllDomainsView && writableDomains.length === 1 && writableDomains[0]) {
    return { kind: 'direct', domainId: writableDomains[0].id };
  }

  const reason: 'all-domains' | 'readonly-domain' = inAllDomainsView
    ? 'all-domains'
    : 'readonly-domain';

  // 将两端所属分组放入无序集合，再按 writableDomains 稳定顺序过滤，确保拖线方向绝不改变推荐归属
  const endpointDomainIds = new Set<string>([fromNodeDomainId]);
  if (toNodeDomainId) {
    endpointDomainIds.add(toNodeDomainId);
  }

  const writableEndpointDomains = writableDomains.filter((d) => endpointDomainIds.has(d.id));
  const writableBusinessEndpoints = writableEndpointDomains.filter((d) => !d.isPublic);
  const writablePublicEndpoints = writableEndpointDomains.filter((d) => d.isPublic);
  const candidateDomainIds = writableEndpointDomains.map((d) => d.id);

  // 1. 恰好命中唯一一个可写业务分组（含“公共 ↔ 业务”双向拖线、“同业务组自连”或“可写业务 ↔ 只读业务”）
  if (writableBusinessEndpoints.length === 1 && writableBusinessEndpoints[0]) {
    return {
      kind: 'prompt',
      reason,
      preferredDomainId: writableBusinessEndpoints[0].id,
      candidateDomainIds,
      requireExplicitChoice: false,
    };
  }

  // 2. 两端分属两个不同的可写业务分组：仅当其中之一为当前改动单主分组时推荐，否则不明确、由用户显式选择
  if (writableBusinessEndpoints.length >= 2) {
    const matchedMain =
      activeChangeMainDomainId &&
      writableBusinessEndpoints.some((d) => d.id === activeChangeMainDomainId)
        ? activeChangeMainDomainId
        : null;
    return {
      kind: 'prompt',
      reason,
      preferredDomainId: matchedMain,
      candidateDomainIds,
      requireExplicitChoice: matchedMain === null,
    };
  }

  // 3. 仅有可写公共端点（如公共 ↔ 公共）
  if (writablePublicEndpoints.length === 1 && writablePublicEndpoints[0]) {
    const matchedMain =
      activeChangeMainDomainId &&
      writableDomains.some((d) => d.id === activeChangeMainDomainId)
        ? activeChangeMainDomainId
        : null;
    return {
      kind: 'prompt',
      reason,
      preferredDomainId: matchedMain ?? writablePublicEndpoints[0].id,
      candidateDomainIds,
      requireExplicitChoice: false,
    };
  }

  // 4. 两端均不可写（如只读公共对象互连，且成员拥有多个可写业务分组）
  if (
    activeChangeMainDomainId &&
    writableDomains.some((d) => d.id === activeChangeMainDomainId)
  ) {
    return {
      kind: 'prompt',
      reason,
      preferredDomainId: activeChangeMainDomainId,
      candidateDomainIds,
      requireExplicitChoice: false,
    };
  }

  const writableBusinessDomains = writableDomains.filter((d) => !d.isPublic);
  if (writableBusinessDomains.length === 1 && writableBusinessDomains[0]) {
    return {
      kind: 'prompt',
      reason,
      preferredDomainId: writableBusinessDomains[0].id,
      candidateDomainIds,
      requireExplicitChoice: false,
    };
  }

  return {
    kind: 'prompt',
    reason,
    preferredDomainId: null,
    candidateDomainIds,
    requireExplicitChoice: true,
  };
}
