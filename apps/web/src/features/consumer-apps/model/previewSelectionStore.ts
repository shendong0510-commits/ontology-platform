// 成员预览最小选择记忆：仅在进程内存中保留当前登录者在同一应用下的成员与客户端编号，不存结果、隐私文本或持久化数据。

interface StoredPreviewSelection {
  actorMemberId: string;
  appId: string;
  previewMemberId: string;
  previewClientId: string;
}

export interface PreviewSelectionIds {
  previewMemberId: string;
  previewClientId: string;
}

let currentSelection: StoredPreviewSelection | null = null;

/** 读取与当前登录者及应用匹配的预览选择编号；身份或应用变化时立即清空旧记录。 */
export function readPreviewSelection(
  actorMemberId: string,
  appId: string,
): PreviewSelectionIds | null {
  if (!currentSelection) {
    return null;
  }
  if (currentSelection.actorMemberId !== actorMemberId || currentSelection.appId !== appId) {
    currentSelection = null;
    return null;
  }
  return {
    previewMemberId: currentSelection.previewMemberId,
    previewClientId: currentSelection.previewClientId,
  };
}

/** 写入最小预览选择标识；均为空时清除记录。 */
export function writePreviewSelection(
  actorMemberId: string,
  appId: string,
  selection: PreviewSelectionIds,
): void {
  const previewMemberId = selection.previewMemberId.trim();
  const previewClientId = selection.previewClientId.trim();
  if (!actorMemberId || !appId || (!previewMemberId && !previewClientId)) {
    currentSelection = null;
    return;
  }
  currentSelection = {
    actorMemberId,
    appId,
    previewMemberId,
    previewClientId,
  };
}

/** 清空内存中的预览选择记录。 */
export function clearPreviewSelection(): void {
  currentSelection = null;
}
