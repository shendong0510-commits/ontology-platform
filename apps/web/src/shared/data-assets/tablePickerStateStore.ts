// 选表器内存作用域状态缓存：按身份、授权代次、分组、发布号、草稿与筛选条件隔离并恢复分页、选中项与视图位置。
import type { QueryKeyScope } from '../api/requests';
import type { ConfirmedCandidateKeyRecord } from './tableModel';

export type CompactPickerPane = 'list' | 'detail';

export interface ScopedTablePickerState {
  selectedTableId: string | null;
  connectionId: string | null;
  namespace: string | null;
  searchQuery: string;
  pageIndex: number;
  cursorStack: string[];
  listScrollTop: number;
  compactPane: CompactPickerPane;
  confirmedCandidateKeys: Record<string, ConfirmedCandidateKeyRecord>;
}

const DEFAULT_TABLE_PICKER_STATE: ScopedTablePickerState = {
  selectedTableId: null,
  connectionId: null,
  namespace: null,
  searchQuery: '',
  pageIndex: 0,
  cursorStack: [],
  listScrollTop: 0,
  compactPane: 'list',
  confirmedCandidateKeys: {},
};

const stateByScope = new Map<string, ScopedTablePickerState>();
// 按触发对象实例记录消费态，避免跨卸载重挂后新创建的同序号触发器被旧记录吞掉
const consumedTriggerObjects = new WeakSet<object>();
let globalTriggerTokenSeq = 0;

/** 生成在当前会话内单调递增的一次性连接定位触发器编号。 */
export function createConnectionTriggerToken(): number {
  globalTriggerTokenSeq += 1;
  return globalTriggerTokenSeq;
}

/** 构造覆盖成员、授权代次、分组、发布号、草稿、使用状态筛选与挂载槽位的严格作用域键。 */
export function buildTablePickerScopeKey(
  scope: QueryKeyScope,
  stateKey: string,
  inUseFilter: boolean | null = null,
): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainId ?? '__all__',
    scope.release === null ? 'none' : String(scope.release),
    scope.changeSetId ?? 'published',
    inUseFilter === null ? 'all' : String(inUseFilter),
    stateKey,
  ].join('::');
}

function purgeOtherIdentityScopes(scope: QueryKeyScope): void {
  const identityPrefix = `${scope.memberId}::${scope.authzGeneration}::`;
  for (const key of stateByScope.keys()) {
    if (!key.startsWith(identityPrefix)) {
      stateByScope.delete(key);
    }
  }
}

/** 读取当前作用域下保存的筛选、分页游标、选中表、滚动位置与手工候选键。 */
export function readScopedTablePickerState(
  scope: QueryKeyScope,
  stateKey: string,
  inUseFilter: boolean | null = null,
): ScopedTablePickerState {
  purgeOtherIdentityScopes(scope);
  const key = buildTablePickerScopeKey(scope, stateKey, inUseFilter);
  const saved = stateByScope.get(key);
  if (!saved) {
    return DEFAULT_TABLE_PICKER_STATE;
  }
  const safeCursorStack = [...saved.cursorStack];
  const safePageIndex = Math.max(0, Math.min(saved.pageIndex, safeCursorStack.length));
  return {
    ...saved,
    pageIndex: safePageIndex,
    cursorStack: safeCursorStack,
    confirmedCandidateKeys: { ...saved.confirmedCandidateKeys },
  };
}

/** 局部更新当前作用域下的选表器状态。 */
export function writeScopedTablePickerState(
  scope: QueryKeyScope,
  stateKey: string,
  patch: Partial<ScopedTablePickerState>,
  inUseFilter: boolean | null = null,
): ScopedTablePickerState {
  purgeOtherIdentityScopes(scope);
  const key = buildTablePickerScopeKey(scope, stateKey, inUseFilter);
  const prev = stateByScope.get(key) ?? DEFAULT_TABLE_PICKER_STATE;
  const nextCursorStack = patch.cursorStack ? [...patch.cursorStack] : prev.cursorStack;
  const rawPageIndex = patch.pageIndex !== undefined ? patch.pageIndex : prev.pageIndex;
  const next: ScopedTablePickerState = {
    ...prev,
    ...patch,
    cursorStack: nextCursorStack,
    pageIndex: Math.max(0, Math.min(rawPageIndex, nextCursorStack.length)),
  };
  stateByScope.set(key, next);
  return next;
}

/** 检查该触发对象是否已被消费（纯读，兼容严格模式双渲染）。 */
export function isConnectionTriggerConsumed(trigger: object | null | undefined): boolean {
  return Boolean(trigger && consumedTriggerObjects.has(trigger));
}

/** 在副作用阶段标记该触发对象已消费，普通返回时不再清空位置。 */
export function markConnectionTriggerConsumed(trigger: object): void {
  consumedTriggerObjects.add(trigger);
}
