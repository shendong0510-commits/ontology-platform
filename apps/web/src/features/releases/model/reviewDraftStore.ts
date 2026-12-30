// 送审理由与审批意见的会话内临时草稿存储：按成员、授权代次、业务域、发布号与目标严格隔离，换人或换代次立即清理旧输入。

const taskCommentDrafts = new Map<string, string>();
const directReasonDrafts = new Map<string, string>();

let lastActiveAuthPrefix: string | null = null;

/** 在成员或授权代次变更时清理不属于当前身份与代次的全部本地意见和理由，防止跨账号串写。 */
export function syncReviewDraftAuthScope(memberId: string, authzGeneration: number): void {
  const prefix = `${memberId}:${authzGeneration}:`;
  if (lastActiveAuthPrefix === prefix) {
    return;
  }
  lastActiveAuthPrefix = prefix;
  for (const key of Array.from(taskCommentDrafts.keys())) {
    if (!key.startsWith(prefix)) {
      taskCommentDrafts.delete(key);
    }
  }
  for (const key of Array.from(directReasonDrafts.keys())) {
    if (!key.startsWith(prefix)) {
      directReasonDrafts.delete(key);
    }
  }
}

function buildTaskCommentKey(
  scopeKey: string,
  changeId: string,
  version: number,
  taskId: string,
): string {
  return `${scopeKey}:${changeId}:v${version}:${taskId}`;
}

function buildDirectReasonKey(scopeKey: string, changeId: string): string {
  return `${scopeKey}:${changeId}`;
}

/** 读取同一授权范围下指定任务的未提交审批意见。 */
export function getTaskCommentDraft(
  scopeKey: string,
  changeId: string,
  version: number,
  taskId: string,
): string {
  return taskCommentDrafts.get(buildTaskCommentKey(scopeKey, changeId, version, taskId)) ?? '';
}

/** 写入或清理同一授权范围下指定任务的未提交审批意见。 */
export function setTaskCommentDraft(
  scopeKey: string,
  changeId: string,
  version: number,
  taskId: string,
  value: string,
): void {
  const key = buildTaskCommentKey(scopeKey, changeId, version, taskId);
  if (!value) {
    taskCommentDrafts.delete(key);
  } else {
    taskCommentDrafts.set(key, value);
  }
}

/** 读取同一授权范围下管理员直接发布理由的未提交输入。 */
export function getDirectReasonDraft(scopeKey: string, changeId: string): string {
  return directReasonDrafts.get(buildDirectReasonKey(scopeKey, changeId)) ?? '';
}

/** 写入或清理同一授权范围下管理员直接发布理由的未提交输入。 */
export function setDirectReasonDraft(
  scopeKey: string,
  changeId: string,
  value: string,
): void {
  const key = buildDirectReasonKey(scopeKey, changeId);
  if (!value) {
    directReasonDrafts.delete(key);
  } else {
    directReasonDrafts.set(key, value);
  }
}
