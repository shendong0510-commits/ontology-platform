// 改动单列表呈现组件：标题作为可见链接入口，按状态提供送审/审批直达入口，低频管理操作收进每行“更多”单层菜单。
import type { ReactElement } from 'react';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import {
  type ChangeSet,
  type ChangeStatus,
  formatChangeStatusLabel,
  formatChangeTimestamp,
  formatReleaseLabel,
  getChangeStatusTone,
  isChangeWritableByMember,
  resolveDomainName,
} from '../../../shared/api/changes';
import { GroupMark } from '../../../shared/visuals';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { Menu, type MenuEntry } from '../../../shared/ui/Menu';
import { StatusDot } from '../../../shared/ui/StatusDot';
import styles from './ChangeSetList.module.css';

export interface ChangeSetListProps {
  /** 发布页先看改动内容，切换工作草稿需单独选择。 */
  reviewOnTitle?: boolean;
  items: readonly ChangeSet[];
  statusFilter: ChangeStatus;
  /** 为 true 时表示当前处于“等我审批”按单视图，行内展示审批入口与作者。 */
  awaitingMe?: boolean;
  /** 为 true 时表示当前处于“可见的已批准”视图（不限定本人作者）。 */
  visibleApproved?: boolean;
  /** 仅在“全部可见”或“等我审批”视图展示作者列；“我的”视图省去固定为本人的作者列。 */
  showAuthor: boolean;
  /** 服务端已确认的当前激活改动单 ID（未核验通过时为 null）。 */
  activeChangeId: string | null;
  inspectedChangeId: string | null;
  appliedSearch: string;
  isLoading: boolean;
  isFetching: boolean;
  /** 搜索条件待生效或正在刷新，屏蔽旧结果上的误操作。 */
  isResultsStale: boolean;
  pageIndex: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  /** 空态是否展示新建按钮（避免与区块/页头新建按钮重复出现两个新建入口）。 */
  showEmptyCreateAction: boolean;
  onSelectChange: (change: ChangeSet) => void;
  onLeaveChange: () => void;
  onInspectChange: (change: ChangeSet) => void;
  onOpenReview?: (change: ChangeSet) => void;
  onOpenMergeBatch?: (change: ChangeSet, batchId: string) => void;
  onOpenReleaseDetail?: (release: number) => void;
  onReopenChange?: (change: ChangeSet) => void;
  onTransferChange: (change: ChangeSet) => void;
  onAbandonChange: (change: ChangeSet) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onClearSearch: () => void;
  onCreateChange: () => void;
}

function getEmptyMessage(
  appliedSearch: string,
  statusFilter: ChangeStatus,
  awaitingMe: boolean,
  visibleApproved: boolean,
): string {
  if (appliedSearch) {
    return '没有匹配的改动单。';
  }
  if (awaitingMe) {
    return '当前没有待你审批的改动单。';
  }
  if (visibleApproved) {
    return '当前没有可见的已批准改动单。';
  }
  if (statusFilter === 'in_review') {
    return '当前没有审批中的改动单。';
  }
  if (statusFilter === 'rejected') {
    return '当前没有已驳回的改动单。';
  }
  if (statusFilter === 'approved') {
    return '当前没有已批准的改动单。';
  }
  if (statusFilter === 'abandoned') {
    return '还没有已放弃的改动单。';
  }
  if (statusFilter === 'published') {
    return '还没有已发布的改动单。';
  }
  return '还没有已保存的草稿改动单。';
}

/** 渲染单页改动单列表及游标翻页控件，主色按钮留给新建，每行保持轻量直达文字与“更多”菜单。 */
export function ChangeSetList({
  reviewOnTitle = false,
  items,
  statusFilter,
  awaitingMe = false,
  visibleApproved = false,
  showAuthor,
  activeChangeId,
  inspectedChangeId,
  appliedSearch,
  isLoading,
  isFetching,
  isResultsStale,
  pageIndex,
  hasPrevPage,
  hasNextPage,
  showEmptyCreateAction,
  onSelectChange,
  onLeaveChange,
  onInspectChange,
  onOpenReview,
  onOpenMergeBatch,
  onOpenReleaseDetail,
  onReopenChange,
  onTransferChange,
  onAbandonChange,
  onPrevPage,
  onNextPage,
  onClearSearch,
  onCreateChange,
}: ChangeSetListProps): ReactElement {
  const session = useAuthenticatedSession();

  if (isLoading) {
    return (
      <div className={styles.frame} data-testid="change-list">
        <div role="status" className={styles.loadingBlock}>
          正在加载改动单…
        </div>
      </div>
    );
  }

  if (items.length === 0) {
    const emptyMessage = getEmptyMessage(
      appliedSearch,
      statusFilter,
      awaitingMe,
      visibleApproved,
    );

    return (
      <div className={styles.frame} data-testid="change-list">
        <EmptyState
          message={emptyMessage}
          action={
            appliedSearch ? (
              <Button kind="secondary" size="sm" onClick={onClearSearch}>
                清除筛选
              </Button>
            ) : !awaitingMe && statusFilter === 'draft' && showEmptyCreateAction ? (
              <Button
                kind="primary"
                size="sm"
                data-testid="overview-create-change"
                onClick={onCreateChange}
              >
                新建改动单
              </Button>
            ) : undefined
          }
        />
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
      data-testid="change-list"
    >
      <div
        className={cx(styles.tableHeader, showAuthor && styles.tableHeaderWithAuthor)}
        aria-hidden="true"
      >
        <span>改动单</span>
        <span>主分组</span>
        {showAuthor && <span>作者</span>}
        <span>基于版本</span>
        <span className={styles.colRight}>最近更新</span>
        <span className={styles.colRight}>操作</span>
      </div>

      <div className={styles.rows} role="list" aria-label="改动单列表">
        {items.map((change) => {
          const isCurrent = activeChangeId !== null && activeChangeId === change.id;
          const isInspected = inspectedChangeId === change.id;
          const isWritable = isChangeWritableByMember(change, session.member.id);
          const canEdit = change.operations.includes('edit');
          const canSubmit =
            change.status === 'draft' &&
            change.itemCount !== 0 &&
            change.operations.includes('check') &&
            change.operations.includes('submit');
          const canRebase =
            change.status === 'draft' && change.operations.includes('rebase');
          const activeMergeBatchId =
            change.status === 'draft' ? change.mergeBatchId?.trim() || null : null;
          const rollbackOfRelease =
            typeof change.rollbackOf === 'number' &&
            Number.isSafeInteger(change.rollbackOf) &&
            change.rollbackOf >= 1
              ? change.rollbackOf
              : null;
          const canReopen = change.operations.includes('reopen');
          const canTransfer = change.operations.includes('transfer');
          const canAbandon = change.operations.includes('abandon');
          const canPublish =
            change.status === 'approved' && change.operations.includes('publish');
          const publishedReleaseNumber =
            change.status === 'published' &&
            typeof change.publishedRelease === 'number' &&
            Number.isSafeInteger(change.publishedRelease) &&
            change.publishedRelease >= 1
              ? change.publishedRelease
              : null;
          const hasReviewHistory =
            Boolean(onOpenReview) && typeof change.latestSubmission === 'number';

          const domain = session.domains.find((candidate) => candidate.id === change.mainDomainId);
          const domainName = resolveDomainName(session.domains, change.mainDomainId);
          const baseLabel = formatReleaseLabel(change.baseRelease);
          const updatedLabel = formatChangeTimestamp(
            change.updatedAt,
            session.settings.businessTimezone,
          );

          let inlineAction: {
            label: string;
            testId: string;
            onClick: () => void;
          } | null = null;
          if (publishedReleaseNumber !== null && onOpenReleaseDetail) {
            inlineAction = {
              label: '查看发布',
              testId: 'change-row-release-link',
              onClick: () => onOpenReleaseDetail(publishedReleaseNumber),
            };
          } else if (activeMergeBatchId && canRebase && (onOpenMergeBatch || onOpenReview)) {
            inlineAction = {
              label: '处理冲突',
              testId: 'change-row-merge-link',
              onClick: () => {
                if (onOpenMergeBatch) {
                  onOpenMergeBatch(change, activeMergeBatchId);
                } else {
                  onOpenReview?.(change);
                }
              },
            };
          } else if (onOpenReview) {
            if (awaitingMe) {
              inlineAction = {
                label: '去审批',
                testId: 'change-row-review-link',
                onClick: () => onOpenReview(change),
              };
            } else if (canRebase) {
              inlineAction = {
                label: '同步最新发布',
                testId: 'change-row-review-link',
                onClick: () => onOpenReview(change),
              };
            } else if (canSubmit) {
              inlineAction = {
                label: session.member.isAdmin && change.authorId === session.member.id ? '审阅改动' : '提交审批',
                testId: 'change-row-review-link',
                onClick: () => onOpenReview(change),
              };
            } else if (canPublish) {
              inlineAction = {
                label: '去发布',
                testId: 'change-row-review-link',
                onClick: () => onOpenReview(change),
              };
            } else if (
              change.status === 'in_review' ||
              change.status === 'rejected' ||
              change.status === 'approved'
            ) {
              inlineAction = {
                label: '查看审批',
                testId: 'change-row-review-link',
                onClick: () => onOpenReview(change),
              };
            }
          }

          const menuItems: MenuEntry[] = [];
          if (reviewOnTitle && isWritable && !isCurrent) {
            menuItems.push({
              id: 'select',
              label: '打开此草稿',
              onSelect: () => onSelectChange(change),
            });
          }
          if (isCurrent) {
            menuItems.push({
              id: 'leave',
              label: '回到发布版',
              onSelect: onLeaveChange,
            });
          }
          if (canEdit) {
            menuItems.push({
              id: 'edit',
              label: '编辑信息',
              onSelect: () => onInspectChange(change),
            });
          } else {
            menuItems.push({
              id: 'detail',
              label: '查看详情',
              onSelect: () => onInspectChange(change),
            });
          }
          // 行内已有送审/审批/去发布直达入口时不再于“更多”菜单重复；已发布单或无行内审批入口且存在送审史时保留查看审批记录
          const hasInlineReviewLink =
            inlineAction !== null && inlineAction.testId === 'change-row-review-link';
          if (!hasInlineReviewLink && hasReviewHistory && onOpenReview) {
            menuItems.push({
              id: 'review',
              label: '查看审批记录',
              onSelect: () => onOpenReview(change),
            });
          }
          if (canReopen && onReopenChange) {
            menuItems.push({
              id: 'reopen',
              label: '重开并修改',
              onSelect: () => onReopenChange(change),
            });
          }
          if (canTransfer) {
            menuItems.push({
              id: 'transfer',
              label: '转交',
              onSelect: () => onTransferChange(change),
            });
          }
          if (canAbandon) {
            menuItems.push({ kind: 'separator', id: 'sep-abandon' });
            menuItems.push({
              id: 'abandon',
              label: '放弃',
              danger: true,
              onSelect: () => onAbandonChange(change),
            });
          }

          function handleTitleActivate(): void {
            if (isResultsStale) {
              return;
            }
            // 待审、已送审或已发布单直接进详情，绝不自动覆盖正在编辑的另一张工作草稿
            if (
              onOpenReview &&
              ((reviewOnTitle && change.status === 'draft' && (isWritable || canSubmit || canRebase)) ||
                awaitingMe ||
                change.status === 'in_review' ||
                change.status === 'rejected' ||
                change.status === 'approved' ||
                change.status === 'published')
            ) {
              onOpenReview(change);
              return;
            }
            // 可写草稿直接打开或切入该单；已是当前单、只读草稿或已放弃单仅打开详情，不误选为可写
            if (isWritable && !isCurrent) {
              onSelectChange(change);
            } else {
              onInspectChange(change);
            }
          }

          return (
            <div
              key={change.id}
              role="listitem"
              data-testid="change-list-row"
              data-change-id={change.id}
              data-change-active={isCurrent ? 'true' : 'false'}
              className={cx(
                styles.row,
                showAuthor && styles.rowWithAuthor,
                isCurrent && styles.rowActive,
                isInspected && styles.rowInspected,
              )}
            >
              <div className={styles.titleCell}>
                <div className={styles.titleLine}>
                  <button
                    type="button"
                    disabled={isResultsStale}
                    className={cx(
                      styles.titleLink,
                      !isWritable && !awaitingMe && change.status === 'abandoned' && styles.titleLinkReadonly,
                    )}
                    onClick={handleTitleActivate}
                  >
                    {change.title}
                  </button>
                  {reviewOnTitle && typeof change.itemCount === 'number' && (
                    <span className={styles.itemCount}>{change.itemCount} 项</span>
                  )}
                  {isCurrent && <span className={styles.activeTag}>当前</span>}
                  {awaitingMe && change.status !== 'in_review' && (
                    <StatusDot
                      tone={getChangeStatusTone(change.status)}
                      label={formatChangeStatusLabel(change.status)}
                    />
                  )}
                  {rollbackOfRelease !== null && (
                    <span className={styles.versionTag}>回退发布 {rollbackOfRelease}</span>
                  )}
                  {publishedReleaseNumber !== null ? (
                    <span className={styles.versionTag}>发布 {publishedReleaseNumber}</span>
                  ) : (
                    typeof change.latestSubmission === 'number' &&
                    change.latestSubmission >= 1 &&
                    change.status !== 'draft' && (
                      <span className={styles.versionTag}>第 {change.latestSubmission} 版</span>
                    )
                  )}
                </div>
                {!reviewOnTitle && change.description && (
                  <span className={styles.descriptionPreview} title={change.description}>
                    {change.description}
                  </span>
                )}
              </div>

              <div className={cx(styles.cellText, styles.domainCol)} title={domainName}>
                {reviewOnTitle && <GroupMark domain={domain ?? null} size={16} />}
                <span>{domainName}</span>
              </div>

              {showAuthor && (
                <div className={cx(styles.cellSecondary, styles.authorCol)} title={change.authorName}>
                  {change.authorName}
                </div>
              )}

              <div className={cx(styles.cellMono, styles.baseCol)}>{baseLabel}</div>

              <div className={cx(styles.cellTime, styles.timeCol)}>{updatedLabel}</div>

              <div className={styles.metaCompact}>
                <span className={styles.metaItem}>
                  <span className={styles.metaLabel}>主分组</span>
                  <span>{domainName}</span>
                </span>
                {showAuthor && (
                  <span className={styles.metaItem}>
                    <span className={styles.metaLabel}>作者</span>
                    <span>{change.authorName}</span>
                  </span>
                )}
                <span className={styles.metaItem}>
                  <span className={styles.metaLabel}>基于版本</span>
                  <span className={styles.cellMono}>{baseLabel}</span>
                </span>
                <span className={styles.cellTime}>{updatedLabel}</span>
              </div>

              <div className={styles.actionsCell}>
                {inlineAction && (
                  <button
                    type="button"
                    disabled={isResultsStale}
                    className={styles.inlineActionLink}
                    data-testid={inlineAction.testId}
                    onClick={inlineAction.onClick}
                  >
                    {inlineAction.label}
                  </button>
                )}
                <Menu
                  trigger={
                    <Button size="sm" kind="ghost" disabled={isResultsStale}>
                      更多
                    </Button>
                  }
                  items={menuItems}
                  side="bottom"
                  align="end"
                  sideOffset={4}
                />
              </div>
            </div>
          );
        })}
      </div>

      {(hasPrevPage || hasNextPage || isResultsStale) && (
        <div className={styles.pager} data-testid="change-list-pager">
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
