// 对象草稿分步退出与预编辑门控纯逻辑：区分新建与已有对象、保护未保存输入与在途保存，避免打开即退产生空草稿。
import type { ActiveChangeStatus } from '../../../app/WorkspaceContext';
import type { ObjectSaveStatus } from './saveEngine';

export type EditorExitDestination = 'detail' | 'list';

export type EditorExitDecision = 'exit-direct' | 'guard-saving' | 'guard-unsaved';

export interface EditorExitStateInput {
  readonly saveStatus: ObjectSaveStatus;
  readonly hasUnsavedChanges: boolean;
  readonly hasRetryPlan: boolean;
  readonly hasConflict: boolean;
  readonly hasError: boolean;
  readonly isNewObject: boolean;
  readonly hasStableId: boolean;
  readonly hasMeaningfulContent: boolean;
}

/** 判定点击“退出编辑 / 取消 / 返回列表”时应直接退出还是触发离开保护。 */
export function classifyEditorExitAction(input: EditorExitStateInput): EditorExitDecision {
  if (input.saveStatus === 'saving') {
    return 'guard-saving';
  }
  if (
    input.hasUnsavedChanges ||
    input.hasRetryPlan ||
    input.hasConflict ||
    input.hasError
  ) {
    return 'guard-unsaved';
  }
  if (input.isNewObject && !input.hasStableId && input.hasMeaningfulContent) {
    return 'guard-unsaved';
  }
  return 'exit-direct';
}

/** 区分新建未落库对象与已有/已保存对象的退出去向：未落库新对象回到列表，其余可回到对应详情。 */
export function resolveExitDestination(params: {
  readonly requestedDestination: EditorExitDestination;
  readonly stableId: string | null;
}): EditorExitDestination {
  if (params.requestedDestination === 'detail' && !params.stableId) {
    return 'list';
  }
  return params.requestedDestination;
}

export interface PreserveDraftCheckInput {
  readonly stableId: string | null;
  readonly hasMeaningfulContent: boolean;
  readonly localVersion: number;
  readonly confirmedVersion: number;
  readonly hasPendingPlan: boolean;
  readonly hasRetryPlan: boolean;
  readonly conflictActive: boolean;
  readonly status: ObjectSaveStatus;
}

/**
 * 判定是否需要在同作用域内存桶中暂存未落库草稿：
 * 空的新建草稿绝不写入暂存，防止打开再退出残留“未命名对象类型”幽灵项。
 */
export function shouldPreserveDraftInScopeStore(input: PreserveDraftCheckInput): boolean {
  return (
    (input.stableId === null && input.hasMeaningfulContent) ||
    input.localVersion > input.confirmedVersion ||
    input.hasPendingPlan ||
    input.hasRetryPlan ||
    input.conflictActive ||
    input.status === 'error'
  );
}

/**
 * 判断是否允许在尚未创建工作草稿改动单时先进入编辑界面：
 * 仅在已发布视图（activeChangeStatus === 'none'）、用户有权开单且有权编辑目标分组定义时放行，
 * 将 POST /changes/working-draft 延后到首次实际修改或保存动作，避免“只打开再退出”产生空草稿。
 */
export function shouldAllowPreDraftEditing(params: {
  readonly activeChangeStatus: ActiveChangeStatus;
  readonly canOpenChange: boolean;
  readonly canEditTargetDomain: boolean;
}): boolean {
  return (
    params.activeChangeStatus === 'none' &&
    params.canOpenChange &&
    params.canEditTargetDomain
  );
}
