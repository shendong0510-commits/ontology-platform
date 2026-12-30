import { useInfiniteQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  buildActionTypesListQueryKey,
  listActionTypes,
} from '../../../shared/api/actionTypes';
import type { DefinitionHit } from '../../../shared/api/generated';
import {
  buildRulesListQueryKey,
  INITIAL_RULE_LIST_CURSOR,
  listRulesAndQueriesPage,
} from '../../../shared/api/rules';
import { Button } from '../../../shared/ui/Button';
import styles from './ObjectDetailReadonly.module.css';

interface ObjectRelatedDefinitionsProps {
  objectId: string;
  changeId: string | null;
}

/** 仅在打开页签后查询当前对象的关联定义，按服务端可见范围分批读取。 */
export function ObjectRelatedDefinitions({
  objectId,
  changeId,
}: ObjectRelatedDefinitionsProps): ReactElement {
  const client = useRequestClient();
  const { queryScope, selectedDomainValue, buildPathWithDomain } = useWorkspace();
  const filter = { change: changeId, objectType: objectId, pageSize: 20 };
  const key = { changeId, objectType: objectId, domainId: null, q: '', cursor: null, pageSize: 20 };
  const scope = { domainScope: selectedDomainValue };
  const actions = useInfiniteQuery({
    queryKey: [...buildActionTypesListQueryKey(queryScope, key, scope), 'object-overview'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      listActionTypes(client, { ...filter, cursor: pageParam }, signal),
    getNextPageParam: (page) => page.next,
  });
  const rules = useInfiniteQuery({
    queryKey: [...buildRulesListQueryKey(queryScope, key, scope), 'object-overview'],
    initialPageParam: INITIAL_RULE_LIST_CURSOR,
    queryFn: ({ pageParam, signal }) => listRulesAndQueriesPage(client, filter, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor,
  });

  const itemLink = (item: DefinitionHit): ReactElement => {
    const path = item.kind === 'actionType' ? '/action-types' : '/rules';
    const query = new URLSearchParams({ select: item.id, domain: item.domainId });
    const category = item.kind === 'query' ? '查询'
      : item.kind === 'function' ? (item.category === 'metric' ? '指标口径' : '业务规则') : null;
    return (
      <li key={item.id}>
        <Link to={buildPathWithDomain(path + '?' + query.toString())}>
          {item.name}
          {category && <span className={styles.typeName}>{category}</span>}
        </Link>
      </li>
    );
  };

  return (
    <div className={styles.summaryGrid}>
      {([['行动类型', actions], ['函数与查询', rules]] as const).map(([title, query]) => {
        const items = query.data?.pages.flatMap((page) => [...page.items]) ?? [];
        return (
          <section key={title} className={styles.summaryPanel} aria-label={title}>
            <div className={styles.summaryHead}>{title}</div>
            {query.isPending ? (
              <p className={styles.emptyLine} role="status">正在读取…</p>
            ) : query.isError && !items.length ? (
              <div className={styles.emptyLine} role="alert">
                暂时无法读取
                <Button kind="ghost" size="sm" onClick={() => void query.refetch()}>重试</Button>
              </div>
            ) : !items.length ? (
              <p className={styles.emptyLine}>暂无关联{title}</p>
            ) : (
              <ul className={styles.featured}>{items.map(itemLink)}</ul>
            )}
            {query.hasNextPage && (
              <Button
                kind="ghost"
                size="sm"
                loading={query.isFetchingNextPage}
                onClick={() => void query.fetchNextPage()}
              >
                {query.isFetchNextPageError ? '重新加载更多' : '加载更多'}
              </Button>
            )}
          </section>
        );
      })}
    </div>
  );
}
