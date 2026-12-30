import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, type ReactElement, useState } from 'react';
import { Link } from 'react-router';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useActiveChange, useWorkspace } from '../../../app/WorkspaceContext';
import { canOpenChangeInDomain, formatChangeTimestamp } from '../../../shared/api/changes';
import { buildDefinitionDetailQueryKey, canEditDefinitionsInDomain } from '../../../shared/api/definitions';
import type { DefinitionDetail, ObjectHistoryItem } from '../../../shared/api/generated';
import { listObjectHistory } from '../../../shared/api/objectHistory';
import { buildQueryKey } from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { IconChevronDown, IconChevronRight } from '../../../shared/ui/icons';
import { StatusDot } from '../../../shared/ui/StatusDot';
import { ObjectHistoryDiff } from './ObjectHistoryDiff';
import { ObjectRestoreDialog } from './ObjectRestoreDialog';
import styles from './ObjectHistoryTab.module.css';

interface ObjectHistoryTabProps {
  objectId: string;
  detail: DefinitionDetail;
  changeId: string | null;
  draftEtag: string | null;
}

export function ObjectHistoryTab({
  objectId, detail, changeId, draftEtag,
}: ObjectHistoryTabProps): ReactElement {
  const session = useAuthenticatedSession();
  const client = useRequestClient();
  const active = useActiveChange();
  const { queryScope, selectedDomainValue, buildPathWithDomain } = useWorkspace();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState<number | null>(null);
  const [restoring, setRestoring] = useState<{
    item: ObjectHistoryItem;
    currentRelease: number;
    draftEtag: string | null;
  } | null>(null);
  const { document } = detail;
  const domain = session.domains.find((item) => item.id === document.domainId);
  const writable = domain && canEditDefinitionsInDomain(domain) && (
    changeId ? active.writable?.id === changeId : active.status === 'none' && canOpenChangeInDomain(domain)
  );
  const history = useInfiniteQuery({
    queryKey: buildQueryKey(
      'definitions:object-history',
      { ...queryScope, domainId: selectedDomainValue, changeSetId: changeId },
      { objectId, revision: detail.revision },
    ),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => listObjectHistory(client, objectId, changeId, pageParam, signal),
    getNextPageParam: (page) => page.next,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: !restoring,
    retry: false,
  });
  const first = history.data?.pages[0];
  const refresh = (): void => {
    setRestoring(null);
    void queryClient.invalidateQueries({
      queryKey: buildDefinitionDetailQueryKey(queryScope, objectId, changeId, { domainScope: selectedDomainValue }),
    });
    void history.refetch();
    if (changeId) void active.refresh();
  };
  if (history.isPending) return <div role="status" className={styles.muted}>正在读取历史…</div>;
  if (!first || (history.isError && !history.isFetchNextPageError)) {
    return <EmptyState message="无法读取对象历史" action={<Button onClick={refresh}>重试</Button>} />;
  }
  const { currentRelease, draftFields } = first;
  const published = history.data.pages.flatMap((page) => page.items);
  const hasDraft = draftFields !== undefined && active.change?.id === changeId;
  if (!published.length && !hasDraft) return <EmptyState message="尚无发布记录" />;

  const rows = hasDraft ? [null, ...published] : published;
  return (
    <section aria-label="对象历史">
      <table className={styles.history} aria-label="版本记录">
        <thead>
          <tr>
            <th scope="col">发布时间</th>
            <th scope="col">改动</th>
            <th scope="col">修改人</th>
            <th scope="col">状态</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => {
            const release = item?.record.release ?? 0;
            const fields = item?.fields ?? draftFields ?? [];
            const isOpen = expanded === release;
            const Toggle = isOpen ? IconChevronDown : IconChevronRight;
            const label = item ? `#${release} · ${item.record.title}` : active.change?.title;
            const latest = item && item === published[0];
            const toggle = () => setExpanded(isOpen ? null : release);
            const destination = item
              ? `/releases?tab=history&release=${release}`
              : `/releases?review=${encodeURIComponent(changeId ?? '')}`;
            return (
              <Fragment key={release}>
                <tr className={styles.row} data-open={isOpen}>
                  <td>
                    <button type="button" className={styles.toggle} aria-expanded={isOpen} onClick={toggle}
                      aria-label={`查看${item ? '发布版 #' + release : '当前草稿'}的改动`}>
                      <Toggle size={15} />
                      {item ? formatChangeTimestamp(item.record.publishedAt, session.settings.businessTimezone) : '未发布'}
                    </button>
                  </td>
                  <td className={styles.title}>{label}</td>
                  <td>{item ? item.modifiedByName : active.authorName}</td>
                  <td>
                    <StatusDot tone={!item ? 'info' : latest ? 'ok' : 'idle'}
                      label={!item ? '草稿' : latest ? '最近修改' : '已发布'} />
                  </td>
                </tr>
                {isOpen && (
                  <tr className={styles.detail}>
                    <td colSpan={4}>
                      <div className={styles.actions}>
                        <Link to={buildPathWithDomain(destination)}>
                          {item ? '查看发布记录' : '审阅草稿'}
                        </Link>
                        {item && writable && (item.canRestore ? (
                          <Button size="sm" onClick={() => setRestoring({
                            item, currentRelease, draftEtag: detail.revision !== undefined ? draftEtag : null,
                          })}>{item.withdrawsDraft ? '撤回此对象的草稿修改' : '恢复到草稿'}</Button>
                        ) : item.restoreBlockedReason && (
                          <span className={styles.muted}>{item.restoreBlockedReason}</span>
                        ))}
                      </div>
                      <ObjectHistoryDiff
                        document={document}
                        fields={fields}
                        created={item ? item.difference === 'created' : currentRelease === 0}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {history.hasNextPage && (
        <Button className={styles.more} kind="ghost" loading={history.isFetchingNextPage}
          onClick={() => void history.fetchNextPage()}>
          {history.isFetchNextPageError ? '重试读取更早记录' : '查看更早记录'}
        </Button>
      )}
      {restoring && writable && (
        <ObjectRestoreDialog
          objectId={objectId}
          document={document}
          changeId={changeId}
          {...restoring}
          onClose={(restored) => {
            setRestoring(null);
            if (restored) setExpanded(restored === 'withdrawn' ? restoring.item.record.release : 0);
          }}
          onRefresh={refresh}
        />
      )}
    </section>
  );
}
