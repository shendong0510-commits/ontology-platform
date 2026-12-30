// 切换工作台分组时的默认落地组、改动单隔离与本会话原组工作草稿记忆（纯内存，严格按成员与授权代次隔离）。
import type { SessionDomain } from '../shared/api/requests';
import { ALL_DOMAINS_VALUE } from './router/navigation';

export type SwitchSnapshotChangeStatus =
  | 'none'
  | 'loading'
  | 'ready'
  | 'readonly'
  | 'forbidden'
  | 'not_found'
  | 'error';

export interface ActiveChangeSwitchSnapshot {
  readonly id: string | null;
  readonly requestedChangeId?: string | null;
  readonly mainDomainId: string | null;
  readonly itemDomainIds?: readonly string[];
  readonly status: SwitchSnapshotChangeStatus;
}

export interface DomainSwitchChangeDecisionInput {
  readonly currentDomainValue: string | null;
  readonly nextDomainValue: string | null;
  readonly currentChangeId: string | null;
  readonly activeChange: ActiveChangeSwitchSnapshot | null;
  /** 显式跨组意图时传 true，保留当前 ?change= 不清理。 */
  readonly preserveChange?: boolean;
}

export interface RememberedDraftAuthScope {
  readonly memberId: string;
  readonly authzGeneration: number;
}

interface RememberedDraftEntry {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainId: string;
  readonly changeId: string;
}

const rememberedDraftByScope = new Map<string, RememberedDraftEntry>();

function buildRememberedDraftKey(scope: RememberedDraftAuthScope, domainId: string): string {
  return `${scope.memberId}|${scope.authzGeneration}|${domainId}`;
}

/** 判定成员在某分组内是否具有建模写入或开单权限（严格依据服务端下发 operations）。 */
export function isDomainWritableForWorkbench(domain: SessionDomain | null | undefined): boolean {
  if (!domain) {
    return false;
  }
  return (
    domain.operations.includes('definition.edit') || domain.operations.includes('change.open')
  );
}

/**
 * 解析当前应落地的默认分组：
 * - URL 显式指定了有效深链 ?domain= 时优先尊重；
 * - 初次建模优先可写的普通分组。公共定义由用户明确选择公共分组后创建。
 */
export function resolveDefaultDomainValue(params: {
  readonly urlDomainParam: string | null;
  readonly domains: readonly SessionDomain[];
  readonly isAdmin: boolean;
}): string | null {
  const { urlDomainParam, domains, isAdmin } = params;
  if (urlDomainParam === ALL_DOMAINS_VALUE && isAdmin) {
    return ALL_DOMAINS_VALUE;
  }
  if (urlDomainParam && domains.some((domain) => domain.id === urlDomainParam)) {
    return urlDomainParam;
  }
  if (domains.length === 0) {
    return isAdmin ? ALL_DOMAINS_VALUE : null;
  }

  return (
    domains.find((domain) => !domain.isPublic && isDomainWritableForWorkbench(domain)) ??
    domains.find(isDomainWritableForWorkbench) ??
    domains.find((domain) => !domain.isPublic) ??
    domains[0]
  )?.id ?? null;
}

/** 在当前会话内存中记录某分组最近确认可写的工作草稿，供切回原组时恢复并重新核权。 */
export function rememberDomainWorkingDraft(
  scope: RememberedDraftAuthScope,
  domainId: string,
  changeId: string,
): void {
  const normalizedDomain = domainId.trim();
  const normalizedChange = changeId.trim();
  if (!normalizedDomain || !normalizedChange || normalizedDomain === ALL_DOMAINS_VALUE) {
    return;
  }
  rememberedDraftByScope.set(buildRememberedDraftKey(scope, normalizedDomain), {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    domainId: normalizedDomain,
    changeId: normalizedChange,
  });
}

/** 读取当前成员及授权代次下某分组记忆的工作草稿 ID。 */
export function getRememberedDomainWorkingDraft(
  scope: RememberedDraftAuthScope,
  domainId: string | null | undefined,
): string | null {
  const normalizedDomain = domainId?.trim();
  if (!normalizedDomain || normalizedDomain === ALL_DOMAINS_VALUE) {
    return null;
  }
  return rememberedDraftByScope.get(buildRememberedDraftKey(scope, normalizedDomain))?.changeId ?? null;
}

/** 显式离开、撤权或核权发现已不可写时，清除对应分组记忆的工作草稿。 */
export function forgetDomainWorkingDraft(
  scope: RememberedDraftAuthScope,
  domainId: string | null | undefined,
  onlyIfChangeId?: string | null,
): void {
  const normalizedDomain = domainId?.trim();
  if (!normalizedDomain || normalizedDomain === ALL_DOMAINS_VALUE) {
    return;
  }
  const key = buildRememberedDraftKey(scope, normalizedDomain);
  const existing = rememberedDraftByScope.get(key);
  if (!existing) {
    return;
  }
  if (onlyIfChangeId && existing.changeId !== onlyIfChangeId) {
    return;
  }
  rememberedDraftByScope.delete(key);
}

/** 清除当前成员及授权代次下指向指定改动单的所有记忆条目（例如草稿提交、放弃或被撤权）。 */
export function forgetRememberedChangeById(
  scope: RememberedDraftAuthScope,
  changeId: string | null | undefined,
): void {
  const normalized = changeId?.trim();
  if (!normalized) {
    return;
  }
  for (const [key, entry] of rememberedDraftByScope.entries()) {
    if (
      entry.memberId === scope.memberId &&
      entry.authzGeneration === scope.authzGeneration &&
      entry.changeId === normalized
    ) {
      rememberedDraftByScope.delete(key);
    }
  }
}

/** 切换成员或授权代次变化时，立即清空其他身份/旧代次的全部草稿记忆。 */
export function pruneRememberedDomainWorkingDrafts(scope: RememberedDraftAuthScope): void {
  for (const [key, entry] of rememberedDraftByScope.entries()) {
    if (entry.memberId !== scope.memberId || entry.authzGeneration !== scope.authzGeneration) {
      rememberedDraftByScope.delete(key);
    }
  }
}

/** 供测试隔离清理全部内存工作草稿记忆。 */
export function clearAllRememberedDomainWorkingDrafts(): void {
  rememberedDraftByScope.clear();
}

/** 只有主分组和服务端已核实有直接改动的分组能沿用联合改动单。 */
export function changeIncludesDomain(change: ActiveChangeSwitchSnapshot, domainId: string): boolean {
  return (change.status === 'ready' || change.status === 'readonly') &&
    (change.mainDomainId === domainId || change.itemDomainIds?.includes(domainId) === true);
}

/** 全部分组或显式跨组操作保留当前单，切到无关分组时清除。 */
export function shouldClearChangeOnDomainSwitch(
  input: DomainSwitchChangeDecisionInput,
): boolean {
  const {
    currentDomainValue,
    nextDomainValue,
    currentChangeId,
    activeChange,
    preserveChange = false,
  } = input;

  if (!currentChangeId || preserveChange) {
    return false;
  }
  if (!nextDomainValue || nextDomainValue === ALL_DOMAINS_VALUE) {
    return false;
  }
  if (currentDomainValue === nextDomainValue) {
    return false;
  }
  if (activeChange?.id === currentChangeId) {
    return !changeIncludesDomain(activeChange, nextDomainValue);
  }
  return true;
}

export type DomainSwitchChangeAction =
  | { readonly kind: 'keep' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'restore'; readonly changeId: string };

/**
 * 计算切换工作台分组时对 ?change= 的最终动作：
 * - 需要保留当前改动单时返回 keep；
 * - 切到无关分组或从发布态切回曾工作过的可写分组时，若目标分组存在本会话记忆的工作草稿则返回 restore（由服务端重新核权）；
 * - 否则若当前存在无关改动单则返回 clear。
 */
export function resolveDomainSwitchChangeAction(
  input: DomainSwitchChangeDecisionInput & {
    readonly nextDomainCanWrite: boolean;
    readonly rememberedNextChangeId: string | null;
  },
): DomainSwitchChangeAction {
  const {
    currentDomainValue,
    nextDomainValue,
    currentChangeId,
    activeChange,
    preserveChange = false,
    nextDomainCanWrite,
    rememberedNextChangeId,
  } = input;

  if (preserveChange || !nextDomainValue || nextDomainValue === ALL_DOMAINS_VALUE) {
    return { kind: 'keep' };
  }
  if (currentDomainValue === nextDomainValue) {
    return { kind: 'keep' };
  }

  const clearCurrent = shouldClearChangeOnDomainSwitch({
    currentDomainValue,
    nextDomainValue,
    currentChangeId,
    activeChange,
    preserveChange,
  });

  if (currentChangeId && !clearCurrent) {
    return { kind: 'keep' };
  }

  const candidateRestore = nextDomainCanWrite ? rememberedNextChangeId?.trim() || null : null;
  if (candidateRestore) {
    return { kind: 'restore', changeId: candidateRestore };
  }

  return clearCurrent ? { kind: 'clear' } : { kind: 'keep' };
}
