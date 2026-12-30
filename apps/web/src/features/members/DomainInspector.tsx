import { useInfiniteQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { useWorkspace } from '../../app/WorkspaceContext';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { getRememberedDomainWorkingDraft } from '../../app/workspaceDomainSwitch';
import type { Domain } from '../../shared/api/generated';
import { listDefinitions } from '../../shared/api/definitions';
import { buildQueryKey } from '../../shared/api/requests';
import { toUiError } from '../../shared/api/accessApi';
import { Button } from '../../shared/ui/Button';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { Tabs } from '../../shared/ui/Tabs';
import { IconClose, IconChevronRight } from '../../shared/ui/icons';
import { GroupMark, VisualMark } from '../../shared/visuals';
import { DomainMembersPanel } from './DomainMembersPanel';
import styles from './DomainsPanel.module.css';

interface InspectorProps {
  domain: Domain;
  onClose: () => void;
  onDelete: () => void;
  onEdit: () => void;
}

function DomainContents({domain}: {domain: Domain}): ReactElement {
  const client = useRequestClient();
  const workspace = useWorkspace();
  const session = useAuthenticatedSession();
  const remembered = getRememberedDomainWorkingDraft({
    memberId: session.member.id, authzGeneration: session.authzGeneration,
  }, domain.id);
  const change = workspace.activeDomain?.id === domain.id ? workspace.changeSetId : remembered;
  const objects = useInfiniteQuery({
    queryKey: buildQueryKey('access:domain-objects', workspace.queryScope, { domainId: domain.id, change }),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => listDefinitions(client, {
      domainId: domain.id, change, cursor: pageParam, pageSize: 25,
    }, signal),
    getNextPageParam: page => page.next,
  });
  const params = new URLSearchParams({domain: domain.id});
  if (change) params.set('change', change);
  const path = '/object-types?' + params;
  return (
    <>
      <div className={styles.row}>
        <strong>{change ? '对象类型（含草稿）' : '已发布对象类型'}</strong>
        <Link to={path}>打开对象类型</Link>
      </div>
      {objects.isPending && <p role="status">正在读取…</p>}
      {objects.error && <ErrorNotice message={toUiError(objects.error).message}
        action={<Button size="sm" onClick={() => void objects.refetch()}>重试</Button>} />}
      {objects.data?.pages[0]?.items.length === 0 && <p className={styles.muted}>{change ? '当前视图中没有对象类型' : '暂无已发布的对象类型'}</p>}
      {objects.data?.pages.map(page => page.items.map(item => (
        <Link key={item.id} className={styles.object} to={path + '&select=' + encodeURIComponent(item.id)}>
          <VisualMark icon={item.icon} colorHue={item.colorHue} domain={domain} size={22} />
          <span>{item.name}</span>
          {item.revision != null && <small>草稿</small>}
          <IconChevronRight size={14} />
        </Link>
      )))}
      {objects.hasNextPage && <Button size="sm" loading={objects.isFetchingNextPage}
        onClick={() => void objects.fetchNextPage()}>加载更多</Button>}
    </>
  );
}

export function DomainInspector({domain, onClose, onEdit, onDelete}: InspectorProps): ReactElement {
  return (
    <aside className={styles.inspector} aria-label="分组详情">
      <div className={styles.heading}>
        <GroupMark domain={domain} size={24}/>
        <strong>{domain.name}</strong>
        {!domain.isPublic && <Button kind="ghost" size="sm" className={styles.danger} onClick={onDelete}>删除分组</Button>}
        <Button size="sm" kind="ghost" aria-label="关闭分组详情" onClick={onClose}><IconClose size={16}/></Button>
      </div>
      <Tabs aria-label="分组设置" items={[
        {id:'content', label:'内容', content:<DomainContents domain={domain} />},
        {id:'display', label:'显示', content:(
          <>
            <div className={styles.row}><strong>分组信息</strong><Button size="sm" onClick={onEdit}>编辑</Button></div>
            <div className={styles.object}><GroupMark domain={domain} size={28}/><span>{domain.name}</span></div>
            {domain.description && <p className={styles.description}>{domain.description}</p>}
          </>
        )},
        {id:'permissions', label:'权限', content:(
          <>
            <div className={styles.row}><strong>负责人</strong><span>{domain.ownerName || '—'}</span></div>
            <DomainMembersPanel domainId={domain.id} domainName={domain.name} canManage hideHeaderTitle />
          </>
        )},
      ]}/>
    </aside>
  );
}
