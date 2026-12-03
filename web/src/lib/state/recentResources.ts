import { preference, setPreference } from './storage';

/**
 * 最近查看的资源只记 rid 与时间，存在本机浏览器（DESIGN 第 11 节：偏好类自动存本机，存储不可用时静默降级）。
 * 名称、状态等展示信息每次从当前定义里重新取，避免显示已改名或已删除资源的旧名字。
 */
export interface RecentEntry {
  rid: string;
  at: string;
}
const limit = 12;
const key = (profile: string) => `recent.${profile}`;

export function recentResources(profile: string): RecentEntry[] {
  const value = preference<unknown>(key(profile), []);
  return Array.isArray(value)
    ? value.filter((item): item is RecentEntry => typeof item?.rid === 'string' && typeof item?.at === 'string')
    : [];
}

export function rememberResource(profile: string, rid: string) {
  const next = [
    { rid, at: new Date().toISOString() },
    ...recentResources(profile).filter(item => item.rid !== rid),
  ].slice(0, limit);
  setPreference(key(profile), next);
}
