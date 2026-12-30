// 数据状态页内存作用域状态缓存：按成员、授权代次、分组、发布号与改动单严格隔离并恢复搜索、分页、选中表与滚动位置。
import type { QueryKeyScope } from '../../shared/api/requests';

export type StatusViewCompactPane = 'list' | 'detail';

export interface ScopedDataStatusViewState {
  searchQuery: string;
  pageIndex: number;
  cursorStack: string[];
  selectedTableId: string | null;
  listScrollTop: number;
  compactPane: StatusViewCompactPane;
}

const DEFAULT_STATUS_VIEW_STATE: ScopedDataStatusViewState = {
  searchQuery: '',
  pageIndex: 0,
  cursorStack: [],
  selectedTableId: null,
  listScrollTop: 0,
  compactPane: 'list',
};

const stateByScope = new Map<string, ScopedDataStatusViewState>();

/** 构造数据状态页作用域键，严格隔离成员、授权代次、分组、发布号与改动单。 */
export function buildDataStatusViewScopeKey(scope: QueryKeyScope): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainId ?? '__all__',
    scope.release === null ? 'none' : String(scope.release),
    scope.changeSetId ?? 'published',
  ].join('::');
}

function purgeOtherIdentityScopes(scope: QueryKeyScope): void {
  const prefix = `${scope.memberId}::${scope.authzGeneration}::`;
  for (const key of stateByScope.keys()) {
    if (!key.startsWith(prefix)) {
      stateByScope.delete(key);
    }
  }
}

/** 读取当前作用域下保存的数据状态页检索、分页与选中状态。 */
export function readScopedDataStatusViewState(
  scope: QueryKeyScope,
): ScopedDataStatusViewState {
  purgeOtherIdentityScopes(scope);
  const saved = stateByScope.get(buildDataStatusViewScopeKey(scope));
  if (!saved) {
    return DEFAULT_STATUS_VIEW_STATE;
  }
  const safeCursorStack = [...saved.cursorStack];
  const safePageIndex = Math.max(0, Math.min(saved.pageIndex, safeCursorStack.length));
  return {
    ...saved,
    pageIndex: safePageIndex,
    cursorStack: safeCursorStack,
  };
}

/** 局部更新当前作用域下的数据状态页位置与筛选状态。 */
export function writeScopedDataStatusViewState(
  scope: QueryKeyScope,
  patch: Partial<ScopedDataStatusViewState>,
): ScopedDataStatusViewState {
  purgeOtherIdentityScopes(scope);
  const key = buildDataStatusViewScopeKey(scope);
  const prev = stateByScope.get(key) ?? DEFAULT_STATUS_VIEW_STATE;
  const nextCursorStack = patch.cursorStack ? [...patch.cursorStack] : prev.cursorStack;
  const rawPageIndex = patch.pageIndex !== undefined ? patch.pageIndex : prev.pageIndex;
  const next: ScopedDataStatusViewState = {
    ...prev,
    ...patch,
    cursorStack: nextCursorStack,
    pageIndex: Math.max(0, Math.min(rawPageIndex, nextCursorStack.length)),
  };
  stateByScope.set(key, next);
  return next;
}
