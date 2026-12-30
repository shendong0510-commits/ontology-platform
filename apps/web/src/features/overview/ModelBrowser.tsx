import {useQuery} from '@tanstack/react-query';
import type {ReactElement} from 'react';
import {Link} from 'react-router';
import {useActiveChange, useWorkspace} from '../../app/WorkspaceContext';
import {useAuthenticatedSession, useRequestClient} from '../../app/session/SessionContext';
import {listDefinitions} from '../../shared/api/definitions';
import {buildQueryKey} from '../../shared/api/requests';
import {GroupMark, VisualMark} from '../../shared/visuals';
import {GData, GGraph, GObject, IconChevronRight} from '../../shared/ui/icons';
import styles from './OverviewPage.module.css';

/** 只用当前授权范围内的资源构建工作入口，草稿与列表共用同一视图。 */
export function ModelBrowser(): ReactElement | null {
  const client = useRequestClient();
  const {domains,member} = useAuthenticatedSession();
  const {queryScope, activeDomain, buildPathWithDomain:path, changeSetId} = useWorkspace();
  const active = useActiveChange();
  const change = active.changeStatus === 'draft' ? active.id : null;
  const domainId = activeDomain?.id;
  const objects = useQuery({
    queryKey:buildQueryKey('definitions:overview', queryScope, {change,domainId, revision:active.revision}),
    queryFn:({signal})=>listDefinitions(client, {domainId, change, pageSize:6}, signal),
    enabled: !!domains.length && (!changeSetId || !!active.id),
    retry:false,
  });
  if (!domains.length) return null;
  const canModel = (activeDomain ? [activeDomain] : domains).some(domain => domain.operations.includes('change.open'));
  const items = objects.data?.items ?? [];
  return (
    <div className={styles.directory}>
      <section aria-label="对象类型">
        <div className={styles.heading}>
          <h2>对象类型</h2>
          <Link to={path('/type-graph')}><GGraph/>查看类型图</Link>
          <Link to={path('/object-types')}>查看全部<IconChevronRight size={14}/></Link>
        </div>
        {objects.isLoading ? <div role="status" className={styles.message}>正在读取对象类型…</div> :
         objects.error ? <button className={styles.retry} type="button" onClick={()=>void objects.refetch()}>重新加载对象类型</button> :
         items.length ? (
          <div className={styles.objects}>
            {items.map(item=>{
              const domain=domains.find(d=>d.id===item.domainId);
              return (
                <Link className={styles.tile} key={item.id}
                  to={path('/object-types?select='+encodeURIComponent(item.id))}>
                  <div className={styles.objectTitle}>
                    <VisualMark icon={item.icon} colorHue={item.colorHue} domain={domain} size={30}/>
                    <strong>{item.name}</strong>
                    {item.revision!=null && <small>草稿</small>}
                  </div>
                  {(item.description || item.grain) && <p>{item.description || item.grain}</p>}
                  <div className={styles.meta}>
                    {domain && <><GroupMark domain={domain} size={16}/><span>{domain.name}</span></>}
                    {(item.sourceName || item.apiName) && <code>{item.sourceName || item.apiName}</code>}
                  </div>
                </Link>
              );
            })}
          </div>
        ) : (
          <div className={styles.empty}>
            <span>暂无对象类型</span>
            {canModel && <>
              <Link to={path('/data-assets')}><GData/>选择数据表</Link>
              <Link to={path('/object-types')}><GObject/>定义对象类型</Link>
            </>}
          </div>
        )}
      </section>
      {domains.length>1 && (
        <section aria-label="分组类型图">
          <div className={styles.heading}>
            <h2>分组类型图</h2>
            {member.isAdmin && <Link to={path('/domains')}>管理分组<IconChevronRight size={14}/></Link>}
          </div>
          <div className={styles.groups}>
            {domains.map(domain=>(
              <Link key={domain.id} title={domain.name} aria-label={domain.name + '类型图'}
                to={domain.id===domainId ? path('/type-graph') : '/type-graph?domain='+encodeURIComponent(domain.id)}>
                <GroupMark domain={domain} size={22}/>
                <span>{domain.name}</span>
                <GGraph />
              </Link>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
