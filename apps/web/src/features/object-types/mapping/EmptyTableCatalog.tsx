import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { buildDataConnectionsListQueryKey, listDataConnections } from '../../../shared/api/dataConnections';
import { Button, EmptyState, GData, IconRefresh } from '../../../shared/ui';
import styles from './EmptyTableCatalog.module.css';

interface EmptyTableCatalogProps {
  domainId: string;
  isAdmin: boolean;
  onRefresh: () => void;
  onDefine?: () => void;
  onReturn: () => void;
}

/** 新标签页保留选表现场，回来后重新核对表清单和连接状态。 */
export function EmptyTableCatalog({
  domainId, isAdmin, onRefresh, onDefine, onReturn,
}: EmptyTableCatalogProps): ReactElement {
  const { queryScope, buildPathWithDomain } = useWorkspace();
  const client = useRequestClient();
  const filter = { domain: domainId, pageSize: 25 };
  const connections = useQuery({
    enabled: isAdmin,
    queryKey: buildDataConnectionsListQueryKey(queryScope, filter),
    queryFn: ({ signal }) => listDataConnections(client, filter, signal),
    retry: false,
    refetchOnWindowFocus: 'always',
  });
  const { refetch } = connections;
  const refresh = useCallback(() => {
    onRefresh();
    if (isAdmin) void refetch();
  }, [isAdmin, onRefresh, refetch]);
  useEffect(() => {
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);

  if (!isAdmin) {
    return (
      <EmptyState
        icon={GData}
        message="暂无可用表，请联系管理员登记连接或同步元数据。"
        action={onDefine
          ? <Button size="sm" onClick={onDefine}>先定义对象</Button>
          : <Button size="sm" onClick={onReturn}>返回编辑</Button>}
      />
    );
  }
  if (connections.isPending) return <span role="status">正在检查连接…</span>;

  const items = connections.data?.items ?? [];
  const syncable = items.filter((entry) => entry.status === 'enabled' && entry.report.canEnable);
  const canRegister = connections.isSuccess && !items.length;
  const query = new URLSearchParams({ tab: 'connections', domain: domainId });
  if (canRegister) query.set('register', '1');
  else if (syncable.length === 1 && !connections.data?.next) query.set('connection', syncable[0].id);
  const label = canRegister ? '登记连接' : syncable.length ? '同步元数据' : '查看连接';
  return (
    <EmptyState
      icon={GData}
      message={canRegister ? '当前分组尚未登记数据连接。' : '当前分组暂无可用数据表。'}
      action={
        <div className={styles.actions}>
          <a href={buildPathWithDomain('/data-assets?' + query)} target="_blank" rel="noopener noreferrer">
            {label}（新标签页）
          </a>
          <Button size="sm" kind="ghost" icon={IconRefresh} onClick={refresh}>刷新表清单</Button>
        </div>
      }
    />
  );
}
