// 新建对象类型的目标业务域解析纯逻辑：复用当前可写域，全部域仅有唯一可写候选时直接原地创建，绝不静默切换域。
import type { SessionDomain } from '../../../shared/api/requests';

export type CreateObjectDomainResolution =
  | { readonly kind: 'direct'; readonly domainId: string }
  | {
      readonly kind: 'prompt';
      readonly reason: 'all-domains' | 'readonly-domain';
      readonly preferredDomainId: string | null;
    }
  | { readonly kind: 'none' };

export interface ResolveCreateObjectTargetDomainInput {
  readonly activeDomainId: string | null;
  readonly canEditActiveDomain: boolean;
  readonly isAllDomainsSelected: boolean;
  readonly writableDomains: readonly SessionDomain[];
  readonly activeChangeMainDomainId: string | null;
}

/** 选出推荐的目标可写域：优先当前改动单主域，其次首个非公共可写域，最后兜底首个可写域。 */
export function pickRecommendedWritableDomain(
  writableDomains: readonly SessionDomain[],
  activeChangeMainDomainId: string | null,
): SessionDomain | null {
  if (writableDomains.length === 0) {
    return null;
  }
  if (activeChangeMainDomainId) {
    const matched = writableDomains.find((domain) => domain.id === activeChangeMainDomainId);
    if (matched) {
      return matched;
    }
  }
  return writableDomains.find((domain) => !domain.isPublic) ?? writableDomains[0] ?? null;
}

/**
 * 解析新建对象类型的目标业务域：
 * 1. 当前具体域可写时直接复用该域；
 * 2. 当前处于“全部业务域”且仅有一个可写候选域时，保持全部域视图并直接指定该域，避免多余弹窗；
 * 3. 当前处于“全部业务域”且有多个可写域时，询问用户归属域（支持保持全部域或切换）；
 * 4. 当前处于只读具体域时，绝不静默切域，须由用户显式确认切换到目标可写域。
 */
export function resolveCreateObjectTargetDomain(
  input: ResolveCreateObjectTargetDomainInput,
): CreateObjectDomainResolution {
  const {
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    writableDomains,
    activeChangeMainDomainId,
  } = input;

  if (writableDomains.length === 0) {
    return { kind: 'none' };
  }

  if (activeDomainId && canEditActiveDomain) {
    return { kind: 'direct', domainId: activeDomainId };
  }

  const inAllDomainsView = isAllDomainsSelected || !activeDomainId;
  if (inAllDomainsView && writableDomains.length === 1) {
    const soleDomain = writableDomains[0];
    if (soleDomain) {
      return { kind: 'direct', domainId: soleDomain.id };
    }
  }

  const recommended = pickRecommendedWritableDomain(writableDomains, activeChangeMainDomainId);
  return {
    kind: 'prompt',
    reason: inAllDomainsView ? 'all-domains' : 'readonly-domain',
    preferredDomainId: recommended?.id ?? null,
  };
}
