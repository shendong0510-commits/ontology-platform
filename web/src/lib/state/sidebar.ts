import { useSyncExternalStore } from 'react';
import { preference, setPreference } from '@/lib/state/storage';

/**
 * 左栏展开或收起成图标栏。顶栏的开关和左栏共用这一份状态，偏好按浏览器保存。
 */
const key = 'sidebar.collapsed';
const listeners = new Set<() => void>();
let collapsed = preference<unknown>(key, false) === true;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSidebarCollapsed() {
  return useSyncExternalStore(subscribe, () => collapsed);
}

export function toggleSidebar() {
  collapsed = !collapsed;
  setPreference(key, collapsed);
  listeners.forEach(listener => listener());
}
