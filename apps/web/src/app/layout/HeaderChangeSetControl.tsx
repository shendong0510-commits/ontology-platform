// 页头主入口直达当前单的可见改动；次入口负责切换、新建和编辑单据。
import {
  lazy,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { Link, useLocation } from 'react-router';
import { type ChangeSet, formatChangeStatusLabel } from '../../shared/api/changes';
import { cx } from '../../shared/ui/cx';
import { Dialog } from '../../shared/ui/Dialog';
import { GChanges, IconChevronDown } from '../../shared/ui/icons';
import { Popover } from '../../shared/ui/Popover';
import { StatusDot } from '../../shared/ui/StatusDot';
import { useActiveChange } from '../changeContext';
import { useAuthenticatedSession } from '../session/SessionContext';
import { useWorkspace } from '../WorkspaceContext';
import styles from './HeaderChangeSetControl.module.css';

const LazyHeaderChangeSwitcher = lazy(() =>
  import('../../features/releases/components/HeaderChangeSwitcher').then((mod) => ({
    default: mod.HeaderChangeSwitcher,
  })),
);
const LazyCreateChangeDialog = lazy(() =>
  import('../../features/releases/components/CreateChangeDialog').then((mod) => ({
    default: mod.CreateChangeDialog,
  })),
);
const LazyChangeDetailEditor = lazy(() =>
  import('../../features/releases/components/ChangeDetailEditor').then((mod) => ({
    default: mod.ChangeDetailEditor,
  })),
);

interface EditingSnapshot {
  change: ChangeSet;
  scopeKey: string;
}

export interface HeaderChangeSetControlProps {
  /** 供外壳在侧栏或顶栏导航前即时关闭改动单非模态浮层，避免与路由过渡竞争。 */
  closePopoverRef?: RefObject<((options?: { sync?: boolean }) => void) | null>;
}

/** 渲染页头右侧的改动单状态与切单入口；无资格且未带 ?change= 时不展示也不发起请求。 */
export function HeaderChangeSetControl({
  closePopoverRef,
}: HeaderChangeSetControlProps = {}): ReactElement | null {
  const session = useAuthenticatedSession();
  const activeChange = useActiveChange();
  const { buildPathWithDomain } = useWorkspace();
  const location = useLocation();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [editingSnapshot, setEditingSnapshot] = useState<EditingSnapshot | null>(null);
  const popoverOpenRef = useRef(popoverOpen);
  popoverOpenRef.current = popoverOpen;

  const dismissPopover = useCallback((options?: { sync?: boolean }) => {
    if (!popoverOpenRef.current) {
      return;
    }
    popoverOpenRef.current = false;
    if (options?.sync) {
      flushSync(() => {
        setPopoverOpen(false);
      });
      return;
    }
    setPopoverOpen(false);
  }, []);

  useEffect(() => {
    if (!closePopoverRef) {
      return;
    }
    closePopoverRef.current = dismissPopover;
    return () => {
      if (closePopoverRef.current === dismissPopover) {
        closePopoverRef.current = null;
      }
    };
  }, [closePopoverRef, dismissPopover]);

  // 任意路由切换（含浏览器后退/前进与页内跳转）均关闭非模态改动单浮层，避免旧浮层滞留。
  useEffect(() => {
    setPopoverOpen(false);
  }, [location.pathname, location.search, location.hash, location.key]);

  useEffect(() => {
    setCreateOpen(false);
  }, [location.pathname]);

  // 换人、授权代次变化、切换分组或失去改动单权限时立即关闭旧浮层与新建弹窗。
  useEffect(() => {
    setPopoverOpen(false);
  }, [session.member.id, session.authzGeneration, activeChange.domainScope, activeChange.canAccessChanges]);

  useEffect(() => {
    setCreateOpen(false);
  }, [session.member.id, session.authzGeneration, activeChange.canAccessChanges]);

  const handleReviewLinkClick = useCallback(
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
      dismissPopover({ sync: true });
    },
    [dismissPopover],
  );

  // 若用户在弹窗打开期间经浏览器后退/前进切到另一张单或切换域，则关闭旧编辑弹窗；失权刷新时地址栏 ID 不变，弹窗保持打开以便复制
  useEffect(() => {
    if (!editingSnapshot) {
      return;
    }
    if (
      activeChange.scopeKey !== editingSnapshot.scopeKey ||
      activeChange.requestedChangeId !== editingSnapshot.change.id
    ) {
      setEditingSnapshot(null);
    }
  }, [activeChange.requestedChangeId, activeChange.scopeKey, editingSnapshot]);

  // 无开单权限时不加载改动单功能。误带旧地址时由 ActiveChangeBanner 提供返回入口。
  if (!activeChange.canAccessChanges) return null;

  const current = activeChange.status === 'ready' || activeChange.status === 'readonly'
    ? activeChange.change : null;
  const error = activeChange.status === 'forbidden' ? '无权访问'
    : activeChange.status === 'not_found' ? '未找到改动单'
    : activeChange.status === 'error' ? '读取失败'
    : null;

  // 未返回数量时保留审阅入口，不将未知数量误报为零，也不用修订号代替直接改动数。
  const count = current?.itemCount;
  const reviewLabel = !current ? '' : current.status !== 'draft' ? formatChangeStatusLabel(current.status)
    : count === 0 ? '暂无改动'
    : activeChange.status === 'readonly' ? '查看改动' : '审阅改动';
  const reviewDescription = current && [
    reviewLabel,
    count !== undefined && count > 0 ? `${count} 项` : null,
    current.title,
  ].filter(Boolean).join('，');
  const triggerTitle = current ? '切换或新建改动单'
    : error ?? (activeChange.status === 'loading' ? '正在打开改动单' : '改动单');

  const trigger = (
    <button
      type="button"
      data-testid="header-changeset-trigger"
      data-change-status={activeChange.status}
      title={triggerTitle}
      aria-label={triggerTitle}
      className={cx(styles.trigger, current && styles.switch)}
    >
      {!current && (error ? (
        <StatusDot tone="bad" label={error} />
      ) : (
        <>
          <GChanges size={16} />
          <span>{activeChange.status === 'loading' ? '正在加载…' : '改动单'}</span>
        </>
      ))}
      <IconChevronDown size={14} className={styles.chevron} />
    </button>
  );

  // 编辑弹窗优先读取打开时捕获的快照；仅当服务端确认的当前单仍为同一张单时同步较新字段，失权刷新变 null 绝不自动关闭弹窗
  const dialogChange =
    editingSnapshot &&
    activeChange.change &&
    activeChange.change.id === editingSnapshot.change.id &&
    activeChange.scopeKey === editingSnapshot.scopeKey
      ? activeChange.change
      : editingSnapshot?.change ?? null;

  return (
    <>
      <div className={styles.controls}>
        {current && (
          <Link
            className={cx(styles.review, count === 0 && styles.empty)}
            data-testid="header-review-change"
            to={buildPathWithDomain(`/releases?review=${encodeURIComponent(current.id)}`)}
            aria-label={reviewDescription ?? undefined}
            title={reviewDescription ?? undefined}
            onClick={handleReviewLinkClick}
          >
            <GChanges size={16} />
            <span className={styles.title} data-testid="header-changeset-title">
              {current.title}
            </span>
            <span>{reviewLabel}</span>
            {count !== undefined && count > 0 && (
              <span className={styles.count} data-testid="header-change-count">{count}</span>
            )}
          </Link>
        )}
        <Popover
          open={popoverOpen}
          onOpenChange={setPopoverOpen}
          trigger={trigger}
          align="end"
          side="bottom"
          sideOffset={6}
          className={styles.popoverPopup}
        >
          {popoverOpen && (
            <Suspense fallback={<div className={styles.popoverLoading}>正在加载改动单…</div>}>
              <LazyHeaderChangeSwitcher
                onClose={() => setPopoverOpen(false)}
                onRequestCreate={() => {
                  setPopoverOpen(false);
                  setCreateOpen(true);
                }}
                onRequestEdit={(targetChange) => {
                  setPopoverOpen(false);
                  setEditingSnapshot({
                    change: targetChange,
                    scopeKey: activeChange.scopeKey,
                  });
                }}
              />
            </Suspense>
          )}
        </Popover>
      </div>

      {createOpen && (
        <Suspense fallback={null}>
          <LazyCreateChangeDialog
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                setCreateOpen(false);
              }
            }}
          />
        </Suspense>
      )}

      {editingSnapshot && dialogChange && (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setEditingSnapshot(null);
            }
          }}
          title="编辑改动单信息"
          size="md"
          closeLabel="关闭改动单编辑"
        >
          <Suspense fallback={<div className={styles.popoverLoading}>正在加载编辑器…</div>}>
            <LazyChangeDetailEditor
              key={`${editingSnapshot.scopeKey}:${editingSnapshot.change.id}`}
              change={dialogChange}
              capturedScopeKey={editingSnapshot.scopeKey}
              onClose={() => setEditingSnapshot(null)}
            />
          </Suspense>
        </Dialog>
      )}
    </>
  );
}
