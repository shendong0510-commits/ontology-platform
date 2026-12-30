// 按需展开的单表快照核验历史组件：仅在用户展开后分页读取，严格区分未核验、未通过、已过期与已通过。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useState } from 'react';
import { formatDateTime, shouldIgnoreReadError, toUiError } from '../api/accessApi';
import {
  buildDataSnapshotsQueryKey,
  type DataSnapshotPage,
  listDataSnapshots,
} from '../api/dataStatus';
import type { QueryKeyScope, RequestClient } from '../api/requests';
import { Button } from '../ui/Button';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import { StatusDot } from '../ui/StatusDot';
import styles from './DataStatusShared.module.css';
import { formatCheckState, shortenSnapshotId } from './statusModel';
import { isCursorInvalidError } from './tableModel';

const SNAPSHOTS_PAGE_SIZE = 20;

export interface TableSnapshotHistoryProps {
  tableId: string;
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
}

/** 按需折叠加载单张表的主分支快照核验历史，支持游标翻页与过期游标回第一页。 */
export function TableSnapshotHistory({
  tableId,
  requestClient,
  queryScope,
  domainId,
}: TableSnapshotHistoryProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [pageIndex, setPageIndex] = useState(0);
  const [cursorStack, setCursorStack] = useState<string[]>([]);

  // 切表时收起并重置分页状态，避免跨表串页
  useEffect(() => {
    setOpen(false);
    setPageIndex(0);
    setCursorStack([]);
  }, [tableId, domainId]);

  const currentCursor = pageIndex > 0 ? cursorStack[pageIndex - 1] : undefined;

  const snapshotsQuery = useQuery<DataSnapshotPage>({
    queryKey: buildDataSnapshotsQueryKey(queryScope, tableId, {
      domain: domainId,
      cursor: currentCursor ?? null,
      pageSize: SNAPSHOTS_PAGE_SIZE,
    }),
    enabled: open && Boolean(tableId),
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      listDataSnapshots(
        requestClient,
        tableId,
        {
          domain: domainId,
          cursor: currentCursor,
          pageSize: SNAPSHOTS_PAGE_SIZE,
        },
        signal,
      ),
  });

  const items = snapshotsQuery.data?.items ?? [];
  const nextCursor = snapshotsQuery.data?.next;
  const isCursorExpired = isCursorInvalidError(snapshotsQuery.error, pageIndex);
  const parsedError =
    snapshotsQuery.error && !shouldIgnoreReadError(snapshotsQuery.error)
      ? toUiError(
          snapshotsQuery.error,
          isCursorExpired
            ? '快照历史分页游标已失效，请返回第一页重新加载。'
            : '无法读取快照核验历史，请稍后重试。',
        )
      : null;

  return (
    <details
      open={open}
      className={styles.disclosureBlock}
      data-testid="table-snapshot-history"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
    >
      <summary className={styles.disclosureSummary}>快照核验历史</summary>

      {open && (
        <div className={styles.historyPanel}>
          <div className={styles.historyToolbar}>
            <Button
              kind="ghost"
              size="sm"
              icon={IconRefresh}
              loading={snapshotsQuery.isFetching && !snapshotsQuery.isPending}
              onClick={() => {
                void snapshotsQuery.refetch();
              }}
            >
              刷新
            </Button>
          </div>

          {snapshotsQuery.isPending ? (
            <div role="status" className={styles.historyStatusBox}>
              正在加载快照核验历史…
            </div>
          ) : parsedError ? (
            <div className={styles.historyStatusBox}>
              <ErrorNotice
                message={parsedError.message}
                requestId={parsedError.requestId ?? undefined}
                action={
                  isCursorExpired ? (
                    <Button
                      kind="primary"
                      size="sm"
                      onClick={() => {
                        setPageIndex(0);
                        setCursorStack([]);
                      }}
                    >
                      返回第一页
                    </Button>
                  ) : (
                    <Button
                      kind="secondary"
                      size="sm"
                      icon={IconRefresh}
                      onClick={() => {
                        void snapshotsQuery.refetch();
                      }}
                    >
                      重试
                    </Button>
                  )
                }
              />
            </div>
          ) : items.length === 0 ? (
            <div className={styles.historyStatusBox}>
              {pageIndex > 0 ? '当前页没有更多快照记录。' : '暂无快照核验记录。'}
            </div>
          ) : (
            <ul className={styles.historyList} aria-label="快照核验历史列表">
              {items.map((snapshot) => {
                const checkDisplay = formatCheckState(snapshot.result);
                return (
                  <li
                    key={`${snapshot.sequence}:${snapshot.snapshotId}`}
                    className={styles.historyRow}
                    data-snapshot-id={snapshot.snapshotId}
                    data-snapshot-result={snapshot.result}
                  >
                    <div className={styles.historyRowTop}>
                      <span className={styles.historyTime}>
                        提交 {formatDateTime(snapshot.committedAt)}
                      </span>
                      <div className={styles.historyBadges}>
                        <StatusDot
                          tone={checkDisplay.tone}
                          label={checkDisplay.label}
                          className={styles.compactDot}
                        />
                        {snapshot.expired && (
                          <StatusDot
                            tone="warn"
                            label="已过期"
                            className={styles.compactDot}
                          />
                        )}
                      </div>
                    </div>

                    <div className={styles.historyMeta}>
                      <span title={snapshot.snapshotId}>
                        快照 <code className={styles.monoCode}>{shortenSnapshotId(snapshot.snapshotId)}</code>
                      </span>
                      <span>观察 {formatDateTime(snapshot.observedAt)}</span>
                      <span>
                        核验 {snapshot.checkedAt ? formatDateTime(snapshot.checkedAt) : '尚未核验'}
                      </span>
                    </div>

                    {snapshot.reason?.trim() && (
                      <p className={styles.historyReason}>{snapshot.reason.trim()}</p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {(pageIndex > 0 || Boolean(nextCursor)) && (
            <div className={styles.historyPagination}>
              <span className={styles.historyHint}>
                第 {pageIndex + 1} 页 · 本页 {items.length} 条
              </span>
              <div className={styles.statusActions}>
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={pageIndex === 0 || snapshotsQuery.isFetching}
                  onClick={() => {
                    setPageIndex((prev) => Math.max(0, prev - 1));
                  }}
                >
                  上一页
                </Button>
                <Button
                  kind="secondary"
                  size="sm"
                  disabled={!nextCursor || snapshotsQuery.isFetching}
                  onClick={() => {
                    if (!nextCursor) {
                      return;
                    }
                    setCursorStack((prev) => [...prev.slice(0, pageIndex), nextCursor]);
                    setPageIndex((prev) => prev + 1);
                  }}
                >
                  下一页
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </details>
  );
}
