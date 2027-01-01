// 工作台侧边栏分组、路由表与基于真实会话字段的入口可见性判定（不捏造角色或权限）。
import { canAccessChanges } from '../../shared/api/changes';
import type { SessionDomain, WorkbenchSession } from '../../shared/api/requests';
import {
  GAction,
  GApp,
  GData,
  GExplore,
  GGraph,
  GHealth,
  GLink,
  GLog,
  GMembers,
  GObject,
  GOverview,
  GRelease,
  GReusable,
  GRule,
  type IconComponent,
  IconSettings,
} from '../../shared/ui/icons';
import { EXPLORE_PATH } from './explorePath';

export const ALL_DOMAINS_VALUE = '__all__';

export type NavGroupId = 'root' | 'ontology' | 'data' | 'verify' | 'governance';

export type NavItemId =
  | 'overview'
  | 'object-types'
  | 'link-types'
  | 'type-graph'
  | 'action-types'
  | 'rules'
  | 'reusable'
  | 'data-assets'
  | 'explore'
  | 'health'
  | 'releases'
  | 'action-logs'
  | 'apps'
  | 'members'
  | 'domains'
  | 'settings';

export type NavAccessPolicy = 'all' | 'modeler' | 'owner' | 'admin' | 'action-records';

export interface NavItemDefinition {
  id: NavItemId;
  group: NavGroupId;
  label: string;
  path: string;
  icon: IconComponent;
  access: NavAccessPolicy;
}

export interface NavGroupDefinition {
  id: NavGroupId;
  label: string | null;
  items: NavItemDefinition[];
}

export const NAV_ITEMS: readonly NavItemDefinition[] = [
  { id: 'overview', group: 'root', label: '总览', path: '/', icon: GOverview, access: 'all' },
  { id: 'object-types', group: 'ontology', label: '对象类型', path: '/object-types', icon: GObject, access: 'all' },
  { id: 'link-types', group: 'ontology', label: '链接类型', path: '/link-types', icon: GLink, access: 'all' },
  { id: 'type-graph', group: 'ontology', label: '类型图', path: '/type-graph', icon: GGraph, access: 'all' },
  { id: 'action-types', group: 'ontology', label: '行动类型', path: '/action-types', icon: GAction, access: 'all' },
  { id: 'domains', group: 'ontology', label: '分组', path: '/domains', icon: GOverview, access: 'admin' },
  { id: 'rules', group: 'ontology', label: '函数与查询', path: '/rules', icon: GRule, access: 'all' },
  { id: 'reusable', group: 'ontology', label: '可复用定义', path: '/reusable', icon: GReusable, access: 'all' },
  { id: 'data-assets', group: 'data', label: '数据资产', path: '/data-assets', icon: GData, access: 'modeler' },
  { id: 'explore', group: 'verify', label: '对象浏览', path: EXPLORE_PATH, icon: GExplore, access: 'all' },
  { id: 'health', group: 'verify', label: '健康检查', path: '/health', icon: GHealth, access: 'modeler' },
  { id: 'releases', group: 'governance', label: '发布与历史', path: '/releases', icon: GRelease, access: 'modeler' },
  { id: 'action-logs', group: 'governance', label: '行动记录', path: '/action-logs', icon: GLog, access: 'action-records' },
  { id: 'apps', group: 'governance', label: '消费应用', path: '/apps', icon: GApp, access: 'owner' },
  { id: 'members', group: 'governance', label: '成员与权限', path: '/members', icon: GMembers, access: 'owner' },
  { id: 'settings', group: 'governance', label: '平台设置', path: '/settings', icon: IconSettings, access: 'admin' },
];

const GROUP_ORDER: ReadonlyArray<{ id: NavGroupId; label: string | null }> = [
  { id: 'root', label: null },
  { id: 'ontology', label: '本体' },
  { id: 'data', label: '数据' },
  { id: 'verify', label: '验证' },
  { id: 'governance', label: '治理' },
];

/** 依据服务端下发的 isAdmin、domains 与 operations 判定入口可见性，无权限时不展示。 */
export function canAccessNavItem(
  item: NavItemDefinition,
  session: WorkbenchSession,
  activeDomain: SessionDomain | null,
): boolean {
  if (item.id === 'releases') {
    // 改动单与发布历史跨业务域展示，本期仅凭 session.domains[].operations 中的 change.open 决定可见性
    return canAccessChanges(session);
  }
  if (session.member.isAdmin) {
    return true;
  }
  if (item.access === 'admin') {
    return false;
  }
  if (item.access === 'all') {
    return true;
  }

  const candidateDomains = activeDomain ? [activeDomain] : session.domains;
  if (candidateDomains.length === 0) {
    return false;
  }

  if (item.access === 'action-records') {
    return candidateDomains.some((domain) => domain.operations.includes('action.read_records'));
  }

  if (item.access === 'modeler') {
    return candidateDomains.some(
      (domain) =>
        domain.isOwner ||
        domain.role === 'modeler' ||
          domain.operations.includes(item.id === 'health' ? 'health.read' : 'asset.read') ||
        domain.operations.includes('definition.edit'),
    );
  }

  if (item.id === 'members') {
    return candidateDomains.some(
      (domain) =>
        domain.isOwner ||
        domain.operations.includes('domain.manage_members') ||
        domain.operations.includes('platform.manage_members'),
    );
  }

  return candidateDomains.some(
    (domain) =>
      domain.isOwner ||
      domain.operations.includes('domain.manage_members') ||
      domain.operations.includes('platform.manage_members') ||
      domain.operations.includes('app.manage'),
  );
}

/** 按当前会话与业务域计算侧边栏可见分组，空分组自动省略。 */
export function getVisibleNavGroups(
  session: WorkbenchSession,
  activeDomain: SessionDomain | null,
): NavGroupDefinition[] {
  const groups: NavGroupDefinition[] = [];
  for (const groupMeta of GROUP_ORDER) {
    const visibleItems = NAV_ITEMS.filter(
      (item) => item.group === groupMeta.id && canAccessNavItem(item, session, activeDomain),
    );
    if (visibleItems.length > 0) {
      groups.push({
        id: groupMeta.id,
        label: groupMeta.label,
        items: visibleItems,
      });
    }
  }
  return groups;
}

/** 按路由路径查找对应的侧边栏页面定义，未命中返回 null。 */
export function findNavItemByPath(pathname: string): NavItemDefinition | null {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return NAV_ITEMS.find((item) => item.path === normalized) ?? null;
}
