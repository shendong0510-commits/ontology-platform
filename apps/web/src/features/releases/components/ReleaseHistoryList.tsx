// 发布记录分页列表：按发布号倒序展示有权查看的正式发布，以清晰可见的标题链接直达只读详情，无重复操作列且适配窄屏。
import type { ReactElement } from 'react';
import {
  useAuthenticatedSession,
  useSessionState,
} from '../../../app/session/SessionContext';
import { toUiError } from '../../../shared/api/accessApi';
import { formatChangeTimestamp } from '../../../shared/api/changes';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { useReleaseList } from '../hooks/useReleaseList';
import styles from './ReleaseHistoryList.module.css';

export interface ReleaseHistoryListProps {
  onOpenRelease: (release: number) => void;
}

/** 渲染发布记录游标分页表格，严格区分空态、失效游标与只读历史记录。 */
export function ReleaseHistoryList({
  onOpenRelease,
}: ReleaseHistoryListProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const list = useReleaseList({ pageSize: 20, enabled: true });

  const uiError = list.error
    ? toUiError(list.error, '读取发布记录失败，请重试。')
    : null;

  if (uiError) {
    return (
      <div className={styles.frame} data-testid="release-history-list">
        <ErrorNotice
          message={
            list.isInvalidCursor
              ? '当前翻页位置已过期，请回到第一页重新查看。'
              : uiError.message
          }
          requestId={uiError.requestId ?? undefined}
          action={
            <div className={styles.errorActions}>
              {list.isInvalidCursor && (
                <Button size="sm" kind="primary" onClick={list.resetToFirstPage}>
                  回到第一页
                </Button>
              )}
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  void list.refetch();
                }}
              >
                重试
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  if (list.isLoading) {
    return (
      <div className={styles.frame} data-testid="release-history-list">
        <div role="status" className={styles.loadingBlock}>
          正在加载发布记录…
        </div>
      </div>
    );
  }

  if (list.items.length === 0) {
    return (
      <div className={styles.frame} data-testid="release-history-list">
        <EmptyState message="还没有可查看的发布记录。" />
        {list.hasPrevPage && (
          <div className={styles.pager}>
            <span>第 {list.pageIndex + 1} 页</span>
            <div className={styles.pagerActions}>
              <Button
                size="sm"
                kind="secondary"
                disabled={list.isFetching}
                onClick={list.goPrevPage}
              >
                上一页
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // 会话与列表头均只能前进不能倒退，防止旧缓存或重放响应把旧发布误标为当前
  const effectiveCurrentRelease =
    sessionState.currentRelease !== null && list.currentRelease !== null
      ? Math.max(sessionState.currentRelease, list.currentRelease)
      : (sessionState.currentRelease ?? list.currentRelease);

  return (
    <div
      className={cx(styles.frame, list.isResultsStale && styles.frameStale)}
      aria-busy={list.isResultsStale || undefined}
      data-testid="release-history-list"
    >
      <div className={styles.tableHeader} aria-hidden="true">
        <span>发布</span>
        <span>改动单</span>
        <span>提交人</span>
        <span>发布人</span>
        <span className={styles.colRight}>发布时间</span>
      </div>

      <div className={styles.rows} role="list" aria-label="发布记录列表">
        {list.items.map((item) => {
          const isCurrentRelease =
            effectiveCurrentRelease !== null && effectiveCurrentRelease === item.release;
          const publishedTime = formatChangeTimestamp(
            item.publishedAt,
            session.settings.businessTimezone,
          );

          return (
            <div
              key={item.release}
              role="listitem"
              data-testid="release-history-row"
              data-release-number={item.release}
              className={cx(styles.row, isCurrentRelease && styles.rowCurrent)}
            >
              <div className={styles.releaseCell}>
                <span className={styles.releaseNumber}>发布 {item.release}</span>
                {isCurrentRelease && <span className={styles.currentTag}>当前</span>}
              </div>

              <div className={styles.titleCell}>
                <button
                  type="button"
                  disabled={list.isResultsStale}
                  className={styles.titleLink}
                  data-testid="release-row-detail-link"
                  onClick={() => onOpenRelease(item.release)}
                >
                  {item.title}
                </button>
                {item.version > 1 && (
                  <span className={styles.versionTag}>第 {item.version} 版</span>
                )}
              </div>

              <div className={cx(styles.cellText, styles.submitterCol)} title={item.submittedByName}>
                {item.submittedByName}
              </div>

              <div className={cx(styles.cellText, styles.publisherCol)} title={item.publishedByName}>
                {item.publishedByName}
              </div>

              <div className={cx(styles.cellTime, styles.timeCol)}>{publishedTime}</div>

              <div className={styles.metaCompact}>
                <span className={styles.metaItem}>
                  <span className={styles.metaLabel}>提交人</span>
                  <span>{item.submittedByName}</span>
                </span>
                <span className={styles.metaItem}>
                  <span className={styles.metaLabel}>发布人</span>
                  <span>{item.publishedByName}</span>
                </span>
                <span className={styles.cellTime}>{publishedTime}</span>
              </div>
            </div>
          );
        })}
      </div>

      {(list.hasPrevPage || list.hasNextPage || list.isResultsStale) && (
        <div className={styles.pager} data-testid="release-history-pager">
          <span>
            第 {list.pageIndex + 1} 页{list.isResultsStale ? ' · 正在更新…' : ''}
          </span>
          <div className={styles.pagerActions}>
            <Button
              size="sm"
              kind="secondary"
              disabled={!list.hasPrevPage || list.isResultsStale}
              onClick={list.goPrevPage}
            >
              上一页
            </Button>
            <Button
              size="sm"
              kind="secondary"
              disabled={!list.hasNextPage || list.isResultsStale}
              onClick={list.goNextPage}
            >
              下一页
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
