import type { BorderAnchor } from '../geometry/edgeRouting';

// 起笔位置仅影响当前成员在本机看到的线条。只记已保存链接的标识和相对位置，
// 不把画布坐标写入对象定义，也不把一个分组的布局带到另一张图上。
function storageKey(memberId: string, domain: string | null) {
  return `ontology.graph.anchors:${memberId}:${domain ?? 'all'}`;
}

export function readAnchors(memberId: string, domain: string | null): Map<string, BorderAnchor> {
  const result = new Map<string, BorderAnchor>();
  try {
    const raw = localStorage.getItem(storageKey(memberId, domain));
    if (!raw) return result;
    for (const [id, a] of Object.entries<BorderAnchor>(JSON.parse(raw))) {
      if (typeof a?.nodeId === 'string' && ['top', 'right', 'bottom', 'left'].includes(a.side) &&
          Number.isFinite(a.ratio) && a.ratio >= 0 && a.ratio <= 1) result.set(id, a);
    }
  } catch {
    // 禁用本地存储或旧数据不可读时，使用自动落点。
  }
  return result;
}

export function rememberAnchor(
  memberId: string, domain: string | null, linkId: string, anchor: BorderAnchor,
) {
  const entries = readAnchors(memberId, domain);
  entries.set(linkId, anchor);
  try {
    localStorage.setItem(storageKey(memberId, domain), JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // 不能保存显示偏好时不影响已经提交的建链操作。
  }
}
