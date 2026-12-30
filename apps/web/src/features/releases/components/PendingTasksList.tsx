// 待我审批任务分页列表：直接展示 GET /api/v1/tasks 返回的资源级任务，点击直达对应送审版与任务位置。
import type { ReactElement } from 'react';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import { formatChangeTimestamp } from '../../../shared/api/changes';
import type { PendingReview } from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { formatDefinitionKindLabel } from '../model/reviewFormatters';
import styles from './PendingTasksList.module.css';

export interface PendingTasksListProps {
  items: readonly PendingReview[];
  isLoading: boolean;
  isFetching: boolean;
  isResultsStale: boolean;
  pageIndex: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  onOpenTask: (task: PendingReview) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
}

/** 渲染当前成员有权处理的资源级审批任务列表及游标翻页。 */
export function PendingTasksList({
  items,
  isLoading,
  isFetching,
  isResultsStale,
  pageIndex,
  hasPrevPage,
  hasNextPage,
  onOpenTask,
  onPrevPage,
  onNextPage,
}: PendingTasksListProps): ReactElement {
  const session = useAuthenticatedSession();

  if (isLoading) {
    return (
      <div className={styles.frame} data-testid="pending-tasks-list">
        <div role="status" className={styles.loadingBlock}>
          正在加载待审批任务…
        </div>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className={styles.frame} data-testid="pending-tasks-list">
        <EmptyState message="当前没有等待你处理的审批任务。" />
        {hasPrevPage && (
          <div className={styles.pager}>
            <span>第 {pageIndex + 1} 页</span>
            <div className={styles.pagerActions}>
              <Button size="sm" kind="secondary" disabled={isFetching} onClick={onPrevPage}>
                上一页
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={cx(styles.frame, isResultsStale && styles.frameStale)}
      aria-busy={isResultsStale || undefined}
      data-testid="pending-tasks-list"
    >
      <div className={styles.tableHeader} aria-hidden="true">
        <span>待审资源与所属改动单</span>
        <span>责任分组</span>
        <span>送审版本</span>
        <span className={styles.colRight}>提交时间</span>
        <span className={styles.colRight}>操作</span>
      </div>

      <div className={styles.rows} role="list" aria-label="待我审批任务列表">
        {items.map((task) => {
          const kindLabel = formatDefinitionKindLabel(task.kind);
          const submittedLabel = formatChangeTimestamp(
            task.submittedAt,
            session.settings.businessTimezone,
          );
          const resourceLabel = task.name.trim() || kindLabel;

          return (
            <div
              key={task.id}
              role="listitem"
              data-testid="pending-task-row"
              data-task-id={task.id}
              data-change-id={task.changeId}
              className={styles.row}
            >
              <div className={styles.primaryCell}>
                <div className={styles.resourceLine}>
                  <span className={styles.kindTag}>{kindLabel}</span>
                  <button
                    type="button"
                    disabled={isResultsStale}
                    className={styles.titleLink}
                    onClick={() => onOpenTask(task)}
                  >
                    {resourceLabel}
                  </button>
                </div>
                <span className={styles.changeSubtitle} title={task.title}>
                  {task.title}
                </span>
              </div>

              <div className={cx(styles.cellText, styles.domainCol)} title={task.domainName}>
                {task.domainName}
              </div>

              <div className={cx(styles.cellMono, styles.versionCol)}>第 {task.version} 版</div>

              <div className={cx(styles.cellTime, styles.timeCol)}>{submittedLabel}</div>

              <div className={styles.metaCompact}>
                <span className={styles.metaItem}>
                  <span className={styles.metaLabel}>责任分组</span>
                  <span>{task.domainName}</span>
                </span>
                <span className={styles.metaItem}>
                  <span className={styles.metaLabel}>版本</span>
                  <span className={styles.cellMono}>第 {task.version} 版</span>
                </span>
                <span className={styles.cellTime}>{submittedLabel}</span>
              </div>

              <div className={styles.actionsCell}>
                <button
                  type="button"
                  disabled={isResultsStale}
                  className={styles.inlineActionLink}
                  onClick={() => onOpenTask(task)}
                >
                  去审批
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {(hasPrevPage || hasNextPage || isResultsStale) && (
        <div className={styles.pager} data-testid="pending-tasks-pager">
          <span>
            第 {pageIndex + 1} 页{isResultsStale ? ' · 正在更新…' : ''}
          </span>
          <div className={styles.pagerActions}>
            <Button
              size="sm"
              kind="secondary"
              disabled={!hasPrevPage || isResultsStale}
              onClick={onPrevPage}
            >
              上一页
            </Button>
            <Button
              size="sm"
              kind="secondary"
              disabled={!hasNextPage || isResultsStale}
              onClick={onNextPage}
            >
              下一页
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
