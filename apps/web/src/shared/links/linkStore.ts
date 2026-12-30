// 链接向导内存临时存储：按成员、授权代次、业务域视图、发布号、改动单与目标严格隔离，不落浏览器持久存储。
import type { LinkWizardState } from './linkModel';

export interface LinkScopeDescriptor {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly release: number | null;
  readonly changeSetId: string | null;
}

interface ScopedLinkWizardEntry {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly state: LinkWizardState;
}

const linkWizardStore = new Map<string, ScopedLinkWizardEntry>();

export function buildLinkScopeKey(scope: LinkScopeDescriptor): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainScope ?? '__none__',
    scope.release === null ? 'rel:none' : `rel:${scope.release}`,
    scope.changeSetId ?? 'published',
  ].join('|');
}

function buildEntryKey(scope: LinkScopeDescriptor, targetKey: string): string {
  return `${buildLinkScopeKey(scope)}::${targetKey}`;
}

/** 读取同作用域下暂存的链接向导状态（含未决提交计划）。 */
export function getScopedLinkWizardState(
  scope: LinkScopeDescriptor,
  targetKey: string,
): LinkWizardState | null {
  return linkWizardStore.get(buildEntryKey(scope, targetKey))?.state ?? null;
}

/** 写入或清理同作用域下暂存的链接向导状态；传 null 清除。 */
export function setScopedLinkWizardState(
  scope: LinkScopeDescriptor,
  targetKey: string,
  state: LinkWizardState | null,
): void {
  const key = buildEntryKey(scope, targetKey);
  if (!state) {
    linkWizardStore.delete(key);
    return;
  }
  linkWizardStore.set(key, {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    state,
  });
}

/** 成员或授权代次变化时立即清除其他身份/代次的向导暂存，杜绝跨权限串用。 */
export function pruneOtherLinkAuthScopes(
  memberId: string,
  authzGeneration: number,
): void {
  for (const [key, entry] of linkWizardStore.entries()) {
    if (entry.memberId !== memberId || entry.authzGeneration !== authzGeneration) {
      linkWizardStore.delete(key);
    }
  }
}
