// 草稿基线更新与待处理冲突就地入口条：严格依据单据 operations.includes('rebase') 与 mergeBatchId 渲染，不依赖旧发布号猜测。
import type { ReactElement } from 'react';
import type { ChangeSet } from '../../../shared/api/changes';
import { Button } from '../../../shared/ui/Button';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { StatusDot } from '../../../shared/ui/StatusDot';
import type { UseRebaseChangeActionResult } from '../hooks/useRebaseChangeAction';
import styles from './DraftRebaseBanner.module.css';

export interface DraftRebaseBannerProps {
  change: ChangeSet;
  rebaseAction: UseRebaseChangeActionResult;
  /** 刚完成冲突合并落地的基线发布号（用于单次内联确认，不叠 Toast）。 */
  completedMergeRelease?: number | null;
  onOpenMergeBatch: (batchId: string) => void;
  onReloadChange: () => void;
  onBackToList: () => void;
}

/** 仅在存在待处理合并批次、单据具备 rebase 操作或刚完成更新/失败时渲染，避免重复说明与旧发布号误报。 */
export function DraftRebaseBanner({
  change,
  rebaseAction,
  completedMergeRelease = null,
  onOpenMergeBatch,
  onReloadChange,
  onBackToList,
}: DraftRebaseBannerProps): ReactElement | null {
  const activeBatchId = change.mergeBatchId?.trim() || null;
  const resolvedCompletedRelease =
    rebaseAction.completedBaseRelease ?? completedMergeRelease;

  const showConflictEntry = Boolean(activeBatchId) && rebaseAction.canRebase;
  const showReadonlyConflictFact = Boolean(activeBatchId) && !rebaseAction.canRebase;
  const showOutdatedEntry = !activeBatchId && rebaseAction.canRebase;
  const showCompleted =
    !activeBatchId && !showOutdatedEntry && resolvedCompletedRelease !== null;
  const showError = Boolean(rebaseAction.error);

  if (
    !showConflictEntry &&
    !showReadonlyConflictFact &&
    !showOutdatedEntry &&
    !showCompleted &&
    !showError
  ) {
    return null;
  }

  return (
    <div className={styles.stack} data-testid="draft-rebase-banner">
      {showConflictEntry && activeBatchId && (
        <div role="status" className={styles.row} data-testid="draft-merge-pending-bar">
          <div className={styles.main}>
            <StatusDot tone="warn" label="存在待处理冲突" />
          </div>
          <Button
            size="sm"
            kind="primary"
            data-testid="open-merge-batch-button"
            onClick={() => onOpenMergeBatch(activeBatchId)}
          >
            处理冲突
          </Button>
        </div>
      )}

      {showReadonlyConflictFact && (
        <div role="status" className={styles.row} data-testid="draft-merge-pending-readonly">
          <div className={styles.main}>
            <StatusDot tone="warn" label="存在待处理冲突" />
          </div>
        </div>
      )}

      {showOutdatedEntry && (
        <div role="status" className={styles.row} data-testid="draft-base-outdated-bar">
          <div className={styles.main}>
            <StatusDot tone="warn" label="有新的线上发布" />
          </div>
          <Button
            size="sm"
            kind="primary"
            loading={rebaseAction.isRebasing}
            data-testid="rebase-change-button"
            onClick={() => {
              void rebaseAction.startRebase();
            }}
          >
            {rebaseAction.isRebasing ? '正在同步…' : '同步最新发布'}
          </Button>
        </div>
      )}

      {showCompleted && resolvedCompletedRelease !== null && (
        <div role="status" className={styles.okRow} data-testid="draft-rebase-succeeded">
          <StatusDot tone="ok" label={`已将发布 ${resolvedCompletedRelease} 同步到草稿`} />
        </div>
      )}

      {showError && rebaseAction.error && (
        <div data-testid="draft-rebase-error">
          <ErrorNotice
            message={rebaseAction.error.message}
            requestId={rebaseAction.error.requestId ?? undefined}
            action={
              <div className={styles.actions}>
                {rebaseAction.error.kind === 'not_found' ? (
                  <Button size="sm" kind="secondary" onClick={onBackToList}>
                    返回列表
                  </Button>
                ) : rebaseAction.error.kind === 'retryable' ? (
                  <Button
                    size="sm"
                    kind="primary"
                    loading={rebaseAction.isRebasing}
                    data-testid="retry-rebase-button"
                    onClick={() => {
                      void rebaseAction.startRebase();
                    }}
                  >
                    重试同步
                  </Button>
                ) : null}
                {rebaseAction.error.kind !== 'not_found' && (
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      rebaseAction.clearFeedback();
                      onReloadChange();
                    }}
                  >
                    重新载入
                  </Button>
                )}
              </div>
            }
          />
        </div>
      )}
    </div>
  );
}
