// 从表建对象向导的内存临时恢复存储：严格按成员、授权代次、业务域、发布号与改动单隔离，取消即清，不写持久存储。
import type { DefinitionDraftClearedEvent } from '../../../shared/api/definitions';
import type { EditableObjectDraft } from '../model/draftModel';
import {
  buildObjectTypesScopeKey,
  type ObjectTypesScopeDescriptor,
} from '../model/scopeStore';
import type { MappingWizardMode, MappingWizardState } from './mappingModel';

interface ScopedMappingEntry {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly state: MappingWizardState;
}

const mappingStore = new Map<string, ScopedMappingEntry>();

/**
 * 生成映射向导作用域内的目标键：
 * create 模式携带目标 domainId，避免“全部业务域”视图下先后在不同目标域新建时共用键而互相覆盖。
 */
export function buildMappingWizardTargetKey(
  mode: MappingWizardMode,
  domainId: string,
  existingDraft: Pick<EditableObjectDraft, 'stableId' | 'editorKey'> | null,
): string {
  if (mode === 'create' || !existingDraft) {
    return `create:${domainId}`;
  }
  return existingDraft.stableId ?? existingDraft.editorKey;
}

/** 判断暂存向导状态是否包含实际配置、已选表或待确认提交，避免空选表壳误触发覆盖提示。 */
export function hasMeaningfulWizardDraft(state: MappingWizardState | null): boolean {
  if (!state) {
    return false;
  }
  return Boolean(
    state.pendingCommitPlan ||
      state.mainTableBinding ||
      state.localVersion > 0 ||
      state.properties.length > 0 ||
      state.name.trim() ||
      state.grain.trim(),
  );
}

function buildMappingEntryKey(
  scope: ObjectTypesScopeDescriptor,
  targetKey: string,
): string {
  return `${buildObjectTypesScopeKey(scope)}::${targetKey}`;
}

/** 读取同一授权与改动单作用域下暂存的映射向导状态（未确认前本地可恢复）。 */
export function getScopedMappingWizardState(
  scope: ObjectTypesScopeDescriptor,
  targetKey: string,
): MappingWizardState | null {
  return mappingStore.get(buildMappingEntryKey(scope, targetKey))?.state ?? null;
}

export function hasLocalObjectMapping(target: DefinitionDraftClearedEvent): boolean {
  const suffix = `:${target.changeId}::${target.stableId}`;
  for (const [key, entry] of mappingStore) {
    if (
      entry.memberId === target.memberId &&
      entry.authzGeneration === target.authzGeneration &&
      key.endsWith(suffix) &&
      hasMeaningfulWizardDraft(entry.state)
    ) {
      return true;
    }
  }
  return false;
}

/** 写入或清理同一作用域下暂存的映射向导状态；取消或成功加入改动单时传 null 清除。 */
export function setScopedMappingWizardState(
  scope: ObjectTypesScopeDescriptor,
  targetKey: string,
  state: MappingWizardState | null,
): void {
  const key = buildMappingEntryKey(scope, targetKey);
  if (!state) {
    mappingStore.delete(key);
    return;
  }
  mappingStore.set(key, {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    state,
  });
}

/** 成员或授权代次变更时立即清空其他身份/代次的向导暂存，杜绝跨权限串用。 */
export function pruneOtherMappingAuthScopes(
  memberId: string,
  authzGeneration: number,
): void {
  for (const [key, entry] of mappingStore.entries()) {
    if (entry.memberId !== memberId || entry.authzGeneration !== authzGeneration) {
      mappingStore.delete(key);
    }
  }
}
