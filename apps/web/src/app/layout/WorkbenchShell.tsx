// 工作台主外壳：实现可收起侧边栏、分组切换、Ctrl K 搜索、独立浮层身份菜单、页头与右侧信息栏承接位。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  lazy,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import {
  buildNotificationsQueryKey,
  listNotifications,
  removeNotificationQueries,
  removeStaleNotificationQueries,
} from '../../shared/api/actionHistory';
import { buildQueryKey, type SessionDomain } from '../../shared/api/requests';
import { getDefinitionCounts } from '../../shared/api/definitions';
import { useActiveChange } from '../changeContext';
import { GroupMark } from '../../shared/visuals';
import { Button } from '../../shared/ui/Button';
import { cx } from '../../shared/ui/cx';
import { Dialog } from '../../shared/ui/Dialog';
import {
  BrandMark,
  GAgent,
  GSearch,
  GSidebar,
  IconCheck,
  IconChevronDown,
  IconExternalLink,
  IconSettings,
} from '../../shared/ui/icons';
import { InspectorDrawer } from '../../shared/ui/InspectorDrawer';
import { Menu, type MenuEntry } from '../../shared/ui/Menu';
import { Popover } from '../../shared/ui/Popover';
import { Tooltip } from '../../shared/ui/Tooltip';
import {
  ALL_DOMAINS_VALUE,
  findNavItemByPath,
  getVisibleNavGroups,
  type NavItemId,
} from '../router/navigation';
import { useAuthenticatedSession, useRequestClient } from '../session/SessionContext';
import { useWorkspace } from '../WorkspaceContext';
import { ActiveChangeBanner } from './ActiveChangeBanner';
import { GlobalSearchDialog } from './GlobalSearchDialog';
import { HeaderChangeSetControl } from './HeaderChangeSetControl';
import styles from './WorkbenchShell.module.css';

const LazyNotificationInbox = lazy(() =>
  import('../../features/action-log/components/NotificationInbox').then((mod) => ({
    default: mod.NotificationInbox,
  })),
);

/** 跨分组的发布清单和管理页面不在标题旁标当前分组，以免误解列表范围。 */
const HIDE_HEADER_DOMAIN_NAV_IDS: ReadonlySet<NavItemId> = new Set([
  'overview',
  'releases',
  'members',
  'domains',
  'settings',
]);

/** 生成用于头像展示的简短姓名缩写。 */
function getMemberInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    return '成';
  }
  return Array.from(trimmed).slice(0, 1).join('').toUpperCase();
}

/** 仅放行 http/https 协议的外部 Agent 地址，防止不安全链接协议。 */
function resolveSafeAgentUrl(rawUrl: string | null): string | null {
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

interface SidebarGroupOption {
  value: string;
  label: string;
  domain: SessionDomain | null;
}

/** 渲染工作台外壳：分组导航、全局搜索和页头操作以及内嵌右侧信息栏槽位。 */
export function WorkbenchShell(): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const location = useLocation();
  const navigate = useNavigate();

  const activeChange = useActiveChange();
  const domainId = workspace.activeDomain?.id;
  const change = activeChange.changeStatus === 'draft' ? activeChange.id : null;
  const { data: counts } = useQuery({
    queryKey: buildQueryKey('definitions:counts', workspace.queryScope, {
      domainId, change, revision: activeChange.revision,
    }),
    queryFn: async ({signal}) =>
      (await getDefinitionCounts(requestClient, {domainId, change}, signal)) ?? null,
    enabled: !!session.domains.length && (!workspace.changeSetId || !!activeChange.id),
    staleTime: 30_000,
    retry: false,
  });
  const navCounts: Partial<Record<NavItemId, number>> = {
    ...workspace.navCounts,
    ...(counts ? {
      'object-types': counts.objectType ?? 0,
      'link-types': counts.linkType ?? 0,
      'action-types': counts.actionType ?? 0,
      rules: (counts.function ?? 0) + (counts.query ?? 0),
      reusable: (counts.interface ?? 0) + (counts.sharedProperty ?? 0) + (counts.valueType ?? 0),
    } : {}),
    domains: session.domains.length,
  };

  const [collapsed, setCollapsed] = useState(false);
  const [groupPickerOpen, setGroupPickerOpen] = useState(false);
  const groupListboxId = useId();
  const domainWrapRef = useRef<HTMLDivElement | null>(null);
  const groupPopoverContentRef = useRef<HTMLDivElement | null>(null);
  const sidebarNavRef = useRef<HTMLElement | null>(null);
  const brandRowRef = useRef<HTMLDivElement | null>(null);
  const closeChangePopoverRef = useRef<((options?: { sync?: boolean }) => void) | null>(null);
  const groupPickerOpenRef = useRef(groupPickerOpen);
  groupPickerOpenRef.current = groupPickerOpen;
  const restoreToggleFocusRef = useRef(false);
  const pendingOpenDomainRef = useRef(false);
  const openDomainFrameRef = useRef(0);

  const { searchOpen, notificationsOpen, openSearch, closeSearch, registerDomainPickerOpener } =
    workspace;

  const dismissShellPopovers = useCallback((options?: { sync?: boolean }) => {
    closeChangePopoverRef.current?.(options);
    if (!groupPickerOpenRef.current) {
      return;
    }
    groupPickerOpenRef.current = false;
    if (options?.sync) {
      flushSync(() => {
        setGroupPickerOpen(false);
      });
      return;
    }
    setGroupPickerOpen(false);
  }, []);

  // 侧栏单击跳转前先同步收起非模态浮层，避免弹层外部状态同步与路由过渡在同一点击中互相干扰。
  const handleSidebarLinkClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.altKey ||
        event.ctrlKey ||
        event.shiftKey
      ) {
        return;
      }
      dismissShellPopovers({ sync: true });
    },
    [dismissShellPopovers],
  );

  // 键盘 Tab 遍历导航项时确保聚焦项在独立滚动区内完整可见，不被底栏裁切。
  const handleNavItemFocus = useCallback((event: ReactFocusEvent<HTMLAnchorElement>) => {
    if (typeof event.currentTarget.scrollIntoView === 'function') {
      event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, []);

  const cancelOpenDomainFrames = useCallback(() => {
    if (openDomainFrameRef.current) {
      window.cancelAnimationFrame(openDomainFrameRef.current);
      openDomainFrameRef.current = 0;
    }
  }, []);

  /** 在下一渲染帧聚焦并展开侧栏分组选择器，避免与外部触发点击冒泡冲突。 */
  const scheduleOpenDomainCombobox = useCallback(() => {
    cancelOpenDomainFrames();
    openDomainFrameRef.current = window.requestAnimationFrame(() => {
      openDomainFrameRef.current = 0;
      const trigger = domainWrapRef.current?.querySelector<HTMLButtonElement>('[role="combobox"]');
      if (!trigger || !trigger.isConnected) {
        return;
      }
      trigger.focus();
      setGroupPickerOpen(true);
    });
  }, [cancelOpenDomainFrames]);

  useEffect(() => cancelOpenDomainFrames, [cancelOpenDomainFrames]);

  // 供总览主动作唤起侧栏已有分组选择器；侧栏收起时先展开再打开下拉列表
  const openSidebarDomainPicker = useCallback(() => {
    if (collapsed) {
      pendingOpenDomainRef.current = true;
      setCollapsed(false);
      return;
    }
    scheduleOpenDomainCombobox();
  }, [collapsed, scheduleOpenDomainCombobox]);

  useEffect(() => {
    registerDomainPickerOpener(openSidebarDomainPicker);
    return () => {
      registerDomainPickerOpener(null);
    };
  }, [registerDomainPickerOpener, openSidebarDomainPicker]);

  useEffect(() => {
    if (!restoreToggleFocusRef.current) {
      return;
    }
    restoreToggleFocusRef.current = false;
    brandRowRef.current?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus();
  }, [collapsed]);

  useEffect(() => {
    if (collapsed || !pendingOpenDomainRef.current) {
      return;
    }
    pendingOpenDomainRef.current = false;
    scheduleOpenDomainCombobox();
  }, [collapsed, scheduleOpenDomainCombobox]);

  useEffect(() => {
    if (searchOpen || notificationsOpen) {
      dismissShellPopovers();
    }
  }, [searchOpen, notificationsOpen, dismissShellPopovers]);

  useEffect(() => {
    if (groupPickerOpen) {
      closeChangePopoverRef.current?.();
    }
  }, [groupPickerOpen]);

  useEffect(() => {
    setGroupPickerOpen(false);
  }, [
    location.pathname,
    location.search,
    location.hash,
    location.key,
    session.member.id,
    session.authzGeneration,
  ]);

  // 打开分组下拉时将焦点移至当前选中项，便于直接用方向键切换或跳转管理分组
  useEffect(() => {
    if (!groupPickerOpen) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      const container = groupPopoverContentRef.current;
      if (!container) {
        return;
      }
      const target =
        container.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]') ??
        container.querySelector<HTMLButtonElement>('button:not(:disabled)');
      target?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [groupPickerOpen]);

  // 全局注册 Ctrl K / Cmd K 打开或关闭定义搜索弹窗
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (searchOpen) {
          closeSearch();
        } else {
          openSearch();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [searchOpen, openSearch, closeSearch]);

  const domainOptions = useMemo<SidebarGroupOption[]>(() => {
    const options: SidebarGroupOption[] = [];
    if (session.member.isAdmin) {
      options.push({
        value: ALL_DOMAINS_VALUE,
        label: '全部分组',
        domain: null,
      });
    }
    for (const domain of session.domains) {
      options.push({
        value: domain.id,
        label: domain.name,
        domain,
      });
    }
    return options;
  }, [session.member.isAdmin, session.domains]);

  const selectedDomainOption = useMemo(
    () => domainOptions.find((option) => option.value === workspace.selectedDomainValue) ?? null,
    [domainOptions, workspace.selectedDomainValue],
  );

  const handleGroupTriggerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (!groupPickerOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        setGroupPickerOpen(true);
      }
    },
    [groupPickerOpen],
  );

  const handleGroupPopoverKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const container = groupPopoverContentRef.current;
    if (!container) {
      return;
    }
    const items = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
    );
    if (items.length === 0) {
      return;
    }
    const currentIndex = items.findIndex((item) => item === document.activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  }, []);

  const navGroups = useMemo(
    () => getVisibleNavGroups(session, workspace.activeDomain),
    [session, workspace.activeDomain],
  );

  const currentNavItem = findNavItemByPath(location.pathname);
  const activeNavId = currentNavItem?.id ?? null;
  // 管理操作使用自己的修订和权限，保留原地址中的建模上下文，返回时继续编辑。
  const showChangeContext = !activeNavId ||
    !['members', 'domains', 'settings', 'apps', 'action-logs'].includes(activeNavId);
  const pageTitle = workspace.headerSlots.title ?? currentNavItem?.label ?? '工作台';
  const showHeaderDomainContext = !activeNavId || !HIDE_HEADER_DOMAIN_NAV_IDS.has(activeNavId);
  const activeNavIdRef = useRef<NavItemId | null>(activeNavId);

  const scrollActiveNavItemIntoView = useCallback((navId: NavItemId | null) => {
    if (!navId) {
      return;
    }
    const nav = sidebarNavRef.current;
    if (!nav) {
      return;
    }
    const activeLink =
      nav.querySelector<HTMLElement>(`[data-nav-item="${navId}"]`) ??
      nav.querySelector<HTMLElement>('[aria-current="page"]');
    if (activeLink && activeLink.isConnected && typeof activeLink.scrollIntoView === 'function') {
      activeLink.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, []);

  // 首次挂载与 pathname 对应激活项变化时，仅在侧栏内部将激活项滚入可视区，不抢正文焦点
  useEffect(() => {
    activeNavIdRef.current = activeNavId;
    scrollActiveNavItemIntoView(activeNavId);
  }, [activeNavId, scrollActiveNavItemIntoView]);

  // 侧栏导航容器高度缩小时（如窗口从 1360×800 缩至 1024×630），仅按 nearest 保持当前激活项可见
  useEffect(() => {
    const nav = sidebarNavRef.current;
    if (!nav || typeof ResizeObserver === 'undefined') {
      return;
    }
    let prevHeight: number | null = nav.clientHeight > 0 ? nav.clientHeight : null;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const nextHeight = entry?.contentRect?.height ?? nav.clientHeight;
      if (prevHeight !== null && nextHeight < prevHeight) {
        scrollActiveNavItemIntoView(activeNavIdRef.current);
      }
      prevHeight = nextHeight;
    });
    observer.observe(nav);
    return () => {
      observer.disconnect();
    };
  }, [scrollActiveNavItemIntoView]);
  const scopeLabel = workspace.isAllDomainsSelected
    ? '全部分组'
    : (workspace.activeDomain?.name ?? '未选择分组');
  const safeAgentUrl = resolveSafeAgentUrl(session.settings.agentUrl);

  const notificationsUnreadQuery = useQuery({
    queryKey: buildNotificationsQueryKey(workspace.queryScope, { pageSize: 1 }),
    queryFn: ({ signal }) => listNotifications(requestClient, { pageSize: 1 }, signal),
    retry: false,
  });
  const unreadNotificationsCount = notificationsUnreadQuery.data?.unread ?? 0;

  useEffect(() => {
    removeStaleNotificationQueries(queryClient, {
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
    });
  }, [queryClient, session.member.id, session.authzGeneration]);

  useEffect(() => {
    return () => {
      removeNotificationQueries(queryClient);
    };
  }, [queryClient]);

  const identityMenuItems = useMemo<MenuEntry[]>(
    () => [
      {
        id: 'notifications',
        label: '站内通知',
        shortcut:
          unreadNotificationsCount > 0
            ? unreadNotificationsCount > 99
              ? '99+'
              : String(unreadNotificationsCount)
            : undefined,
        onSelect: () => {
          workspace.openNotifications();
        },
      },
    ],
    [unreadNotificationsCount, workspace],
  );

  const identityTrigger = (
    <button
      type="button"
      data-testid="identity-menu-trigger"
      title={session.member.name}
      aria-label={`身份菜单：${session.member.name}`}
      className={cx(styles.footerAction, styles.identityTrigger, collapsed && styles.footerActionCollapsed)}
    >
      <span className={styles.footerActionMain}>
        <span className={styles.avatar} aria-hidden="true">
          {getMemberInitials(session.member.name)}
        </span>
        {!collapsed && <span className={styles.identityName}>{session.member.name}</span>}
      </span>
    </button>
  );

  const agentLabel = safeAgentUrl ? '打开 Agent' : '设置工作台链接';
  const agentEntry = safeAgentUrl ? (
    <a
      href={safeAgentUrl}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="打开 Agent"
      className={cx(styles.footerAction, collapsed && styles.footerActionCollapsed)}
    >
      <span className={styles.footerActionMain}>
        <GAgent size={16} />
        {!collapsed && <span>打开 Agent</span>}
      </span>
      {!collapsed && <IconExternalLink size={14} />}
    </a>
  ) : session.member.isAdmin ? (
    <Link
      to={workspace.buildPathWithDomain('/settings')}
      aria-label="设置工作台链接"
      onClick={handleSidebarLinkClick}
      className={cx(styles.footerAction, collapsed && styles.footerActionCollapsed)}
    >
      <span className={styles.footerActionMain}>
        <GAgent size={16} />
        {!collapsed && <span>设置工作台链接</span>}
      </span>
    </Link>
  ) : null;

  return (
    <div className={styles.shell} data-testid="workbench-shell">
      <aside
        aria-label="主导航侧栏"
        data-collapsed={collapsed ? 'true' : 'false'}
        className={cx(styles.sidebar, collapsed && styles.sidebarCollapsed)}
      >
        <div className={styles.sidebarTop}>
          <div ref={brandRowRef} className={styles.brandRow}>
            {collapsed ? (
              <Tooltip content="展开侧边栏" side="right">
                <button
                  type="button"
                  aria-label="展开侧边栏"
                  aria-expanded={false}
                  className={styles.brandToggle}
                  onClick={(event) => {
                    restoreToggleFocusRef.current = event.detail === 0;
                    setCollapsed(false);
                  }}
                >
                  <BrandMark size={21} className={styles.brandToggleMark} />
                  <GSidebar size={18} className={styles.brandToggleIcon} />
                </button>
              </Tooltip>
            ) : (
              <>
                <Link
                  to={workspace.buildPathWithDomain('/')}
                  title={session.settings.productName}
                  onClick={handleSidebarLinkClick}
                  className={styles.brandLink}
                >
                  <BrandMark size={21} />
                  <span className={styles.brandName}>{session.settings.productName}</span>
                </Link>
                <Tooltip content="收起侧边栏" side="right">
                  <Button
                    kind="ghost"
                    size="sm"
                    icon={GSidebar}
                    aria-label="收起侧边栏"
                    aria-expanded
                    className={styles.collapseToggle}
                    onClick={(event) => {
                      restoreToggleFocusRef.current = event.detail === 0;
                      setCollapsed(true);
                    }}
                  />
                </Tooltip>
              </>
            )}
          </div>

          {(!collapsed || domainOptions.length > 0) && (
            <div ref={domainWrapRef} className={styles.domainWrap}>
              {domainOptions.length > 0 ? (
                <Popover
                  open={groupPickerOpen}
                  onOpenChange={setGroupPickerOpen}
                  side="bottom"
                  align="start"
                  sideOffset={4}
                  className={styles.domainPopover}
                  trigger={
                    <button
                      type="button"
                      role="combobox"
                      aria-label="切换分组"
                      aria-expanded={groupPickerOpen}
                      aria-haspopup="listbox"
                      aria-controls={groupPickerOpen ? groupListboxId : undefined}
                      title={collapsed ? `分组：${scopeLabel}` : scopeLabel}
                      className={cx(
                        styles.domainTrigger,
                        collapsed && styles.domainTriggerCollapsed,
                      )}
                      onKeyDown={handleGroupTriggerKeyDown}
                    >
                      <span className={styles.domainTriggerMain}>
                        <GroupMark domain={selectedDomainOption?.domain ?? null} />
                        {!collapsed && (
                          <span className={styles.domainTriggerLabel}>
                            {selectedDomainOption ? selectedDomainOption.label : '选择分组'}
                          </span>
                        )}
                      </span>
                      {!collapsed && (
                        <span className={styles.domainTriggerChevron} aria-hidden="true">
                          <IconChevronDown size={15} />
                        </span>
                      )}
                    </button>
                  }
                >
                  <div
                    ref={groupPopoverContentRef}
                    className={styles.domainPopoverContent}
                    onKeyDown={handleGroupPopoverKeyDown}
                  >
                    <div
                      id={groupListboxId}
                      role="listbox"
                      aria-label="分组列表"
                      className={styles.domainList}
                    >
                      {domainOptions.map((option) => {
                        const isSelected = option.value === workspace.selectedDomainValue;
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            className={cx(
                              styles.domainOption,
                              isSelected && styles.domainOptionSelected,
                            )}
                            onClick={() => {
                              workspace.selectDomain(option.value);
                              setGroupPickerOpen(false);
                              window.requestAnimationFrame(() => {
                                domainWrapRef.current
                                  ?.querySelector<HTMLButtonElement>('[role="combobox"]')
                                  ?.focus();
                              });
                            }}
                          >
                            <span className={styles.domainOptionCheck} aria-hidden="true">
                              {isSelected && <IconCheck size={14} />}
                            </span>
                            <GroupMark domain={option.domain} />
                            <span className={styles.domainOptionLabel}>{option.label}</span>
                          </button>
                        );
                      })}
                    </div>
                    {session.member.isAdmin && (
                      <>
                        <div className={styles.domainPopoverSep} role="separator" />
                        <button
                          type="button"
                          className={styles.domainManageAction}
                          onClick={() => {
                            setGroupPickerOpen(false);
                            void navigate(workspace.buildPathWithDomain('/domains'));
                          }}
                        >
                          <span className={styles.domainManageIcon} aria-hidden="true">
                            <IconSettings size={15} />
                          </span>
                          <span>管理分组</span>
                        </button>
                      </>
                    )}
                  </div>
                </Popover>
              ) : (
                <div className={styles.emptyDomain} data-testid="empty-domain-notice">
                  暂无分组
                </div>
              )}
            </div>
          )}

        </div>

        <nav ref={sidebarNavRef} aria-label="功能分组导航" className={styles.sidebarNav}>
          {navGroups.map((group) => (
            <div key={group.id} className={styles.navGroup}>
              {group.label &&
                (collapsed ? (
                  <div className={styles.navGroupDivider} aria-hidden="true" />
                ) : (
                  <div className={styles.navGroupLabel}>{group.label}</div>
                ))}

              {group.items.map((item) => {
                const Icon = item.icon;
                const count = navCounts[item.id];
                const link = (
                  <NavLink
                    key={item.id}
                    to={workspace.buildPathWithDomain(item.path)}
                    end={item.path === '/'}
                    data-nav-item={item.id}
                    title={!collapsed ? item.label : undefined}
                    aria-label={item.label}
                    onClick={handleSidebarLinkClick}
                    onFocus={handleNavItemFocus}
                    className={({ isActive }) =>
                      cx(
                        styles.navItem,
                        isActive && styles.navItemActive,
                        collapsed && styles.navItemCollapsed,
                      )
                    }
                  >
                    <span className={styles.navItemMain}>
                      <Icon size={16} />
                      {!collapsed && <span className={styles.navItemLabel}>{item.label}</span>}
                    </span>
                    {!collapsed && count !== undefined && (
                      <span className={styles.navCount} data-nav-count={item.id}>
                        {count}
                      </span>
                    )}
                  </NavLink>
                );

                return collapsed ? (
                  <Tooltip key={item.id} content={item.label} side="right">
                    {link}
                  </Tooltip>
                ) : (
                  link
                );
              })}
            </div>
          ))}
        </nav>

        <div className={styles.sidebarBottom}>
          {agentEntry &&
            (collapsed ? (
              <Tooltip content={agentLabel} side="right">
                {agentEntry}
              </Tooltip>
            ) : (
              agentEntry
            ))}

          <Menu
            trigger={identityTrigger}
            items={identityMenuItems}
            side={collapsed ? 'right' : 'top'}
            align={collapsed ? 'end' : 'start'}
            sideOffset={8}
            header={
              <div className={styles.identityMenuHeader}>
                <span className={styles.identityMenuName}>{session.member.name}</span>
                <span className={styles.identityMenuRole}>
                  {session.member.isAdmin ? '企业管理员' : '平台成员'}
                </span>
              </div>
            }
          />
        </div>
      </aside>

      <div className={styles.workspace}>
        <header className={styles.pageHeader}>
          <div className={styles.headerLeft}>
            <h1 className={cx(styles.pageTitle, Boolean(workspace.headerSlots.titleSlot) && styles.breadcrumb)} title={pageTitle}>
              {workspace.headerSlots.titleSlot ?? pageTitle}
            </h1>
            {showHeaderDomainContext && !workspace.headerSlots.titleSlot && (
              <span
                className={styles.headerContext}
                data-testid="header-domain-context"
                title={scopeLabel}
              >
                {scopeLabel}
              </span>
            )}
          </div>
          <button type="button" aria-label="搜索定义 (Ctrl K)" className={styles.searchTrigger}
            onClick={workspace.openSearch}>
            <span className={styles.searchLabel}>
              <GSearch size={16} />
              <span>搜索名称、别名或 API 名</span>
            </span>
            <kbd className={styles.shortcut}>Ctrl K</kbd>
          </button>
          <div className={styles.headerRight}>
            <div data-slot="changeset" className={styles.changeSetSlot}>
              {workspace.headerSlots.changeSetSlot ??
                (showChangeContext && (
                  <HeaderChangeSetControl closePopoverRef={closeChangePopoverRef} />
                ))}
            </div>
            <div data-slot="primary-action" className={styles.primaryActionSlot}>
              {workspace.headerSlots.primaryActionSlot}
            </div>
          </div>
        </header>

        <div className={styles.bodyFrame}>
          <InspectorDrawer
            title={workspace.inspector?.title ?? '详情'}
            description={workspace.inspector?.description}
            open={Boolean(workspace.inspector?.open)}
            onOpenChange={(nextOpen) => {
              if (!workspace.inspector) {
                return;
              }
              if (workspace.inspector.onOpenChange) {
                workspace.inspector.onOpenChange(nextOpen);
              } else if (!nextOpen) {
                workspace.setInspector(null);
              }
            }}
            autoHideTarget={workspace.inspector?.autoHideTarget}
            edgeRevealEnabled={Boolean(workspace.inspector)}
            mode={workspace.inspector?.mode}
            modal={workspace.inspector?.modal}
            focusField={workspace.inspector?.focusField}
            onLayoutChange={workspace.inspector?.onLayoutChange}
            panelContent={workspace.inspector?.content ?? null}
            panelFooter={workspace.inspector?.footer}
          >
            <main className={styles.mainContent}>
              {showChangeContext && <ActiveChangeBanner />}
              {/* 按路由标识区分边界：跨页切换立即提交新页面边界，同页查询参数变更不重置页内状态。 */}
              <Suspense
                key={activeNavId ?? location.pathname}
                fallback={<div className={styles.routeLoading}>正在加载页面…</div>}
              >
                <Outlet />
              </Suspense>
            </main>
          </InspectorDrawer>
        </div>
      </div>

      <GlobalSearchDialog
        open={workspace.searchOpen}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            workspace.openSearch();
          } else {
            workspace.closeSearch();
          }
        }}
        scopeLabel={scopeLabel}
      />

      <Dialog
        open={workspace.notificationsOpen}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            workspace.openNotifications();
          } else {
            workspace.closeNotifications();
          }
        }}
        title="站内通知"
        size="sm"
        closeLabel="关闭站内通知"
      >
        {workspace.notificationsOpen && (
          <Suspense fallback={<div role="status">正在加载站内通知…</div>}>
            <LazyNotificationInbox
              open={workspace.notificationsOpen}
              onClose={workspace.closeNotifications}
            />
          </Suspense>
        )}
      </Dialog>
    </div>
  );
}
