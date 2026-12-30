// 数据连接页作用域内任务位置与可恢复输入缓存：仅保存在内存，按身份、授权代次、分组与发布版本严格隔离。
import type { ConnectionReport } from '../../shared/api/dataConnections';
import type { QueryKeyScope } from '../../shared/api/requests';
import type { ConnectionDraftValues } from './connectionModel';

export type ConnectionStatusFilter = 'all' | 'enabled' | 'disabled';

export interface RecoverableWizardDraft {
  values: ConnectionDraftValues;
  /** 记录用户是否明确输入或清空过连接名称，恢复或切换目录时不覆盖该意图。 */
  nameEdited?: boolean;
  advancedOpen: boolean;
  step: 'configure' | 'preview';
  probedFingerprint: string | null;
  probeReport: ConnectionReport | null;
}

export interface ScopedConnectionViewState {
  selectedConnectionId: string | null;
  statusFilter: ConnectionStatusFilter;
  wizardDraft: RecoverableWizardDraft | null;
}

const DEFAULT_VIEW_STATE: ScopedConnectionViewState = {
  selectedConnectionId: null,
  statusFilter: 'all',
  wizardDraft: null,
};

const viewStateByScope = new Map<string, ScopedConnectionViewState>();

/** 构造包含成员、授权代次、分组、发布号与草稿的严格隔离作用域键。 */
export function buildConnectionViewScopeKey(scope: QueryKeyScope): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainId ?? '__all__',
    scope.release === null ? 'none' : String(scope.release),
    scope.changeSetId ?? 'published',
  ].join('::');
}

/** 清理不属于当前成员与授权代次的所有缓存，确保换人或权限变更后零残留。 */
function purgeOtherIdentityScopes(scope: QueryKeyScope): void {
  const identityPrefix = `${scope.memberId}::${scope.authzGeneration}::`;
  for (const key of viewStateByScope.keys()) {
    if (!key.startsWith(identityPrefix)) {
      viewStateByScope.delete(key);
    }
  }
}

/** 读取当前授权与分组作用域下保留的任务位置和可恢复输入；未命中时返回干净默认态。 */
export function readScopedConnectionViewState(
  scope: QueryKeyScope,
): ScopedConnectionViewState {
  purgeOtherIdentityScopes(scope);
  const key = buildConnectionViewScopeKey(scope);
  return viewStateByScope.get(key) ?? DEFAULT_VIEW_STATE;
}

/** 在当前作用域下局部更新任务位置或可恢复草稿，不影响其他分组或身份。 */
export function writeScopedConnectionViewState(
  scope: QueryKeyScope,
  patch: Partial<ScopedConnectionViewState>,
): ScopedConnectionViewState {
  purgeOtherIdentityScopes(scope);
  const key = buildConnectionViewScopeKey(scope);
  const prev = viewStateByScope.get(key) ?? DEFAULT_VIEW_STATE;
  const next: ScopedConnectionViewState = {
    ...prev,
    ...patch,
  };
  viewStateByScope.set(key, next);
  return next;
}
