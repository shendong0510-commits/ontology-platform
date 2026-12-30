// 数据资产模块外层入口：在“数据表”（默认 /data-assets）、“数据状态”（?tab=status）与“连接”（?tab=connections）之间切换并保留分组参数。
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'react-router';
import { useAuthenticatedSession } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import {
  createConnectionTriggerToken,
  type TablePickerConnectionTrigger,
} from '../../shared/data-assets';
import { cx } from '../../shared/ui/cx';
import { EmptyState } from '../../shared/ui/EmptyState';
import { GData } from '../../shared/ui/icons';
import { Tabs, type TabItem } from '../../shared/ui/Tabs';
import { ConnectionsView } from './ConnectionsView';
import styles from './DataConnectionsPage.module.css';
import { DataStatusView } from './DataStatusView';
import { DataTablesView } from './DataTablesView';

type DataAssetsViewTab = 'tables' | 'status' | 'connections';

const DATA_ASSETS_TABS: readonly TabItem[] = [
  { id: 'tables', label: '数据表' },
  { id: 'status', label: '数据状态' },
  { id: 'connections', label: '连接' },
];

const FALLBACK_HEADER_HEIGHT = 56;
const MIN_TABLES_VIEW_HEIGHT = 360;

/**
 * 数据资产统一页面入口（保持 DataConnectionsPage 导出名以兼容工作台路由懒加载）：
 * 默认 /data-assets 展示“数据表”，?tab=connections 展示“连接”。
 */
export function DataConnectionsPage(): ReactElement {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();
  const [searchParams, setSearchParams] = useSearchParams();

  const isAdmin = session.member.isAdmin;
  const activeDomain = workspace.activeDomain;

  const canReadCurrentScope = useMemo(() => {
    if (isAdmin) {
      return true;
    }
    if (!activeDomain) {
      return false;
    }
    return (
      activeDomain.operations.includes('asset.read') ||
      activeDomain.isOwner ||
      activeDomain.role === 'modeler' ||
      activeDomain.operations.includes('definition.edit')
    );
  }, [activeDomain, isAdmin]);

  const tabParam = searchParams.get('tab');
  const activeTab: DataAssetsViewTab =
    tabParam === 'connections'
      ? 'connections'
      : tabParam === 'status'
        ? 'status'
        : 'tables';
  const tableIdFromQuery = searchParams.get('table')?.trim() || null;
  const usesViewportSplitLayout = activeTab === 'tables' || activeTab === 'status';

  const [connectionFilterTrigger, setConnectionFilterTrigger] =
    useState<TablePickerConnectionTrigger | null>(null);
  const pageFrameRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const frameEl = pageFrameRef.current;
    if (!frameEl || !usesViewportSplitLayout) {
      frameEl?.style.removeProperty('--tables-page-top');
      return;
    }

    const syncTopOffset = (): void => {
      const rect = frameEl.getBoundingClientRect();
      if (rect.top <= 0) {
        return;
      }
      const maxTop = Math.max(
        FALLBACK_HEADER_HEIGHT,
        window.innerHeight - MIN_TABLES_VIEW_HEIGHT,
      );
      const clampedTop = Math.min(Math.max(Math.round(rect.top), FALLBACK_HEADER_HEIGHT), maxTop);
      frameEl.style.setProperty('--tables-page-top', `${clampedTop}px`);
    };

    syncTopOffset();
    const rafId = window.requestAnimationFrame(syncTopOffset);
    window.addEventListener('resize', syncTopOffset);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncTopOffset);
      if (frameEl.parentElement) {
        observer.observe(frameEl.parentElement);
      }
      if (frameEl.previousElementSibling) {
        observer.observe(frameEl.previousElementSibling);
      }
      observer.observe(frameEl);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', syncTopOffset);
      observer?.disconnect();
    };
  }, [usesViewportSplitLayout]);

  const scopeSignature = [
    workspace.queryScope.memberId,
    workspace.queryScope.authzGeneration,
    workspace.queryScope.domainId ?? '__all__',
    workspace.queryScope.release ?? 'none',
    workspace.queryScope.changeSetId ?? 'published',
  ].join('::');
  const prevScopeSignatureRef = useRef(scopeSignature);

  useEffect(() => {
    if (prevScopeSignatureRef.current === scopeSignature) {
      return;
    }
    prevScopeSignatureRef.current = scopeSignature;
    setConnectionFilterTrigger(null);
    if (searchParams.has('table')) {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete('table');
          return next;
        },
        { replace: true },
      );
    }
  }, [scopeSignature, searchParams, setSearchParams]);

  const navigateTab = useCallback(
    (
      nextTab: DataAssetsViewTab,
      options?: { clearTableParam?: boolean; tableId?: string },
    ) => {
      if (nextTab === 'connections' || nextTab === 'status') {
        setConnectionFilterTrigger(null);
      }
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        if (nextTab === 'connections') {
          next.set('tab', 'connections');
          next.delete('table');
        } else if (nextTab === 'status') {
          next.set('tab', 'status');
          next.delete('table');
        } else {
          next.delete('tab');
          if (options?.tableId) {
            next.set('table', options.tableId);
          } else if (options?.clearTableParam) {
            next.delete('table');
          }
        }
        if (workspace.selectedDomainValue) {
          next.set('domain', workspace.selectedDomainValue);
        }
        return next;
      });
    },
    [setSearchParams, workspace.selectedDomainValue],
  );

  const handleTabChange = useCallback(
    (nextValue: string) => {
      if (
        nextValue === 'tables' ||
        nextValue === 'status' ||
        nextValue === 'connections'
      ) {
        navigateTab(nextValue);
      }
    },
    [navigateTab],
  );

  const handleOpenTableFromStatus = useCallback(
    (tableId: string) => {
      setConnectionFilterTrigger(null);
      navigateTab('tables', { tableId });
    },
    [navigateTab],
  );

  const handleBrowseConnectionTables = useCallback(
    (connectionId: string) => {
      setConnectionFilterTrigger({
        connectionId,
        token: createConnectionTriggerToken(),
      });
      navigateTab('tables', { clearTableParam: true });
    },
    [navigateTab],
  );

  const handleConsumeConnectionFilter = useCallback((token: number) => {
    setConnectionFilterTrigger((prev) => (prev && prev.token === token ? null : prev));
  }, []);

  if (!canReadCurrentScope) {
    return (
      <div className={styles.pageFrame}>
        <div className={styles.page}>
          <EmptyState
            icon={GData}
            message="当前分组下没有查看数据资产的权限。"
          />
        </div>
      </div>
    );
  }

  return (
    <div
      ref={pageFrameRef}
      className={styles.pageFrame}
      data-testid={activeTab === 'connections' ? 'data-connections-page' : 'data-assets-page'}
      data-active-tab={activeTab}
    >
      <div className={cx(styles.page, usesViewportSplitLayout && styles.pageTables)}>
        <div className={styles.viewTabsBar}>
          <Tabs
            aria-label="数据资产视图"
            items={DATA_ASSETS_TABS}
            value={activeTab}
            onValueChange={handleTabChange}
          />
        </div>

        {activeTab === 'connections' ? (
          <ConnectionsView onBrowseConnectionTables={handleBrowseConnectionTables} />
        ) : activeTab === 'status' ? (
          <DataStatusView
            onOpenTable={handleOpenTableFromStatus}
            onNavigateTables={() => navigateTab('tables', { clearTableParam: true })}
          />
        ) : (
          <DataTablesView
            canRead={canReadCurrentScope}
            connectionFilterTrigger={connectionFilterTrigger}
            onConnectionFilterConsumed={handleConsumeConnectionFilter}
            initialTableId={tableIdFromQuery}
            onNavigateConnections={() => navigateTab('connections')}
          />
        )}
      </div>
    </div>
  );
}

export default DataConnectionsPage;
