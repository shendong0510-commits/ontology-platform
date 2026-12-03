import { useEffect, useLayoutEffect } from 'react';
import { Button, Icon, Menu, MenuDivider, MenuItem, PopoverNext, Tooltip } from '@blueprintjs/core';
import { SaveBar } from './SaveBar';
import { currentNavId, footNavigation, navigation, type NavItem } from '@/lib/state/content';
import { useWorkspace } from '@/lib/state/context';
import { project } from '@/lib/model/model';
import { ResourceSearch } from './ResourceSearch';
import { navigate, route } from '@/lib/state/router';
import { readSessions, writeSession, type Session } from '@/lib/state/storage';
import { toggleSidebar, useSidebarCollapsed } from '@/lib/state/sidebar';
import { copy, roles, scopeText, shellText as text, ui } from '@/lib/text/uiText';
import '@/app/shell.css';

export function PlatformHeader({
  session,
  onSession,
  onExit,
}: {
  session: Session;
  onSession: () => void;
  onExit: () => void;
}) {
  const { profile } = useWorkspace();
  return (
    <header className="platform-header">
      <div className="header-brand">
        <SidebarToggle />
        <a className="wordmark" href={route(profile, 'home')}>
          {ui.product}
        </a>
      </div>
      <ResourceSearch />
      <div className="header-right">
        <SaveBar />
        <IdentityMenu session={session} onSession={onSession} onExit={onExit} />
      </div>
    </header>
  );
}

/** 左栏开关的图标：圆角框加一条竖线，和常见桌面应用的侧栏开关一致。Blueprint 图标里没有这个形状。 */
const sidebarIcon = (
  <span className="bp6-icon sidebar-icon" aria-hidden="true">
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
      <path d="M6.25 3v10" />
    </svg>
  </span>
);

/** 顶栏最左的开关：收起后左栏只留图标，悬停或聚焦时显示名称。Ctrl/⌘+B 同样切换。 */
function SidebarToggle() {
  const collapsed = useSidebarCollapsed();
  const label = collapsed ? text.expand : text.collapse;
  return (
    <Tooltip
      compact
      placement="bottom-start"
      content={
        <span className="shell-tip">
          {label}
          <kbd>{text.shortcut}</kbd>
        </span>
      }
      // 自己渲染按钮：直接把按钮交给 Tooltip 时，aria-expanded 会被它覆盖掉。
      renderTarget={({ ref, className, onBlur, onContextMenu, onFocus, onMouseEnter, onMouseLeave }) => (
        <Button
          ref={ref}
          variant="minimal"
          className={`${className ?? ''} sidebar-toggle`}
          icon={sidebarIcon}
          aria-label={label}
          aria-expanded={!collapsed}
          aria-controls="platform-nav"
          aria-keyshortcuts="Control+B"
          onBlur={onBlur}
          onContextMenu={onContextMenu}
          onFocus={onFocus}
          onMouseEnter={onMouseEnter}
          onMouseLeave={onMouseLeave}
          onClick={toggleSidebar}
        />
      )}
    />
  );
}

function IdentityMenu({ session, onSession, onExit }: { session: Session; onSession: () => void; onExit: () => void }) {
  const { profile } = useWorkspace();
  const label = (key: string) =>
    key === 'consumer' ? scopeText.consumer(session.grants[key].scopeName ?? scopeText.scope) : (roles[key] ?? key);
  const sessions = readSessions();
  const profiles = [...new Set([profile, ...(session.profiles ?? []), ...Object.keys(sessions)])];
  function choose(active: string) {
    if (!navigate(location.pathname + location.search, { replace: true })) return;
    writeSession({ ...session, active });
    onSession();
  }
  return (
    <PopoverNext
      placement="bottom-end"
      content={
        <Menu className="identity-menu" aria-label={copy.c014}>
          <MenuDivider title={copy.c013} />
          {Object.keys(session.grants).map(key => (
            <MenuItem
              key={key}
              text={label(key)}
              roleStructure="listoption"
              selected={key === session.active}
              onClick={() => choose(key)}
            />
          ))}
          {profiles.length > 1 && (
            <>
              <MenuDivider title={copy.c010} />
              {profiles.map(name => (
                <MenuItem
                  key={name}
                  text={name}
                  roleStructure="listoption"
                  selected={name === profile}
                  onClick={() => navigate(route(name, 'home'))}
                />
              ))}
            </>
          )}
          <MenuDivider />
          <MenuItem
            icon="log-out"
            text={copy.c015}
            onClick={() => {
              if (navigate(route(profile, 'home'))) onExit();
            }}
          />
        </Menu>
      }
    >
      <Button
        variant="minimal"
        className="identity-button"
        icon="user"
        endIcon="caret-down"
        aria-label={text.identity(label(session.active))}
      >
        {label(session.active)}
      </Button>
    </PopoverNext>
  );
}

export function Sidebar({ workspace }: { workspace: string }) {
  const { profile, params, resources, selectedDraft, diagnostics } = useWorkspace();
  const active = currentNavId(workspace, params);
  const projected = project(resources ?? [], selectedDraft);
  const problems = diagnostics?.types.filter(type => !['healthy', 'empty', 'unbound'].includes(type.state)).length ?? 0;
  const count = (item: NavItem) => (item.kind ? projected.filter(doc => doc.kind === item.kind).length : 0);
  const collapsed = useSidebarCollapsed();
  // 固定定位的提示条也要跟着左栏宽度走，所以状态写在根元素上。
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.sidebar = collapsed ? 'collapsed' : 'expanded';
    return () => {
      delete root.dataset.sidebar;
    };
  }, [collapsed]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) return;
      if (event.key.toLowerCase() !== 'b') return;
      event.preventDefault();
      toggleSidebar();
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);
  const link = (item: NavItem) => {
    const total = item.kind && resources ? <small>{count(item)}</small> : null;
    const problem =
      item.id === 'bindings' && problems > 0 ? <small className="nav-problem">{text.problems(problems)}</small> : null;
    // 收起时名称和计数只对读屏保留，悬停或键盘聚焦时用提示显示出来。
    return (
      <Tooltip
        key={item.id}
        compact
        disabled={!collapsed}
        placement="right"
        targetTagName="div"
        className="nav-target"
        content={
          <span className="shell-tip nav-tip">
            {item.label}
            {total}
            {problem}
          </span>
        }
      >
        <a
          className={`nav-item${active === item.id ? ' is-current' : ''}${problem ? ' has-problem' : ''}`}
          href={route(profile, item.workspace, item.params)}
          aria-current={active === item.id ? 'page' : undefined}
        >
          <Icon icon={item.icon} size={14} />
          <span className="nav-label">{item.label}</span>
          {total}
          {problem}
        </a>
      </Tooltip>
    );
  };
  return (
    <nav id="platform-nav" className={`sidebar${collapsed ? ' is-collapsed' : ''}`} aria-label={copy.c016}>
      {navigation.map((section, index) => (
        <section key={section.group ?? index}>
          {section.group && <h2>{section.group}</h2>}
          {section.items.map(link)}
        </section>
      ))}
      <section className="sidebar-foot">{footNavigation.map(link)}</section>
    </nav>
  );
}
