// 合并冲突处理工作区：按资源分组列出当前批次全部待选冲突，支持过期重新计算、完成合并与权限收回清空原文。
import { type ReactElement, useMemo } from 'react';
import type { ChangeSet } from '../../../shared/api/changes';
import type { MergeConflict, MergeReceipt } from '../../../shared/api/merges';
import { Button } from '../../../shared/ui/Button';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { StatusDot } from '../../../shared/ui/StatusDot';
import { useMergeBatchFlow } from '../hooks/useMergeBatchFlow';
import { formatConflictResourceTitle } from '../model/mergeFormatters';
import { MergeConflictCard } from './MergeConflictCard';
import styles from './MergeConflictWorkspace.module.css';

export interface MergeConflictWorkspaceProps {
  change: ChangeSet;
  batchId: string;
  isRecalculating: boolean;
  recalculateError?: { message: string; requestId: string | null } | null;
  onRecalculateMerge: () => Promise<void>;
  onCompleted: (receipt: MergeReceipt) => void;
  onExitMergeView: () => void;
  onSyncChange: () => void;
}

interface ConflictResourceGroup {
  stableId: string;
  kindLabel: string;
  displayName: string;
  conflicts: MergeConflict[];
}

/** 渲染单个合并批次的三方冲突处理界面：绝不虚构自动合并项清单或取消批次入口。 */
export function MergeConflictWorkspace({
  change,
  batchId,
  isRecalculating,
  recalculateError = null,
  onRecalculateMerge,
  onCompleted,
  onExitMergeView,
  onSyncChange,
}: MergeConflictWorkspaceProps): ReactElement {
  const flow = useMergeBatchFlow({
    changeId: change.id,
    batchId,
    onCompleted,
    onBatchStaleDetected: onSyncChange,
  });

  const resourceGroups = useMemo<ConflictResourceGroup[]>(() => {
    const conflicts = flow.batch?.conflicts ?? [];
    const byStableId = new Map<string, ConflictResourceGroup>();
    for (const conflict of conflicts) {
      const existing = byStableId.get(conflict.stableId);
      if (existing) {
        existing.conflicts.push(conflict);
      } else {
        const { kindLabel, displayName } = formatConflictResourceTitle(conflict);
        byStableId.set(conflict.stableId, {
          stableId: conflict.stableId,
          kindLabel,
          displayName,
          conflicts: [conflict],
        });
      }
    }
    return Array.from(byStableId.values());
  }, [flow.batch]);

  if (flow.accessRevoked) {
    return (
      <section className={styles.root} data-testid="merge-conflict-workspace">
        <div className={styles.topBar}>
          <Button size="sm" kind="ghost" data-testid="merge-back-to-draft" onClick={onExitMergeView}>
            ← 返回草稿
          </Button>
        </div>
        <ErrorNotice
          message={flow.accessRevoked.message}
          requestId={flow.accessRevoked.requestId ?? undefined}
          action={
            <Button
              size="sm"
              kind="secondary"
              onClick={() => {
                onSyncChange();
                onExitMergeView();
              }}
            >
              返回改动单
            </Button>
          }
        />
      </section>
    );
  }

  if (flow.isLoading) {
    return (
      <section className={styles.root} data-testid="merge-conflict-workspace">
        <div className={styles.topBar}>
          <Button size="sm" kind="ghost" data-testid="merge-back-to-draft" onClick={onExitMergeView}>
            ← 返回草稿
          </Button>
        </div>
        <div role="status" className={styles.loadingBlock}>
          正在加载冲突清单…
        </div>
      </section>
    );
  }

  if (flow.loadError || !flow.batch) {
    return (
      <section className={styles.root} data-testid="merge-conflict-workspace">
        <div className={styles.topBar}>
          <Button size="sm" kind="ghost" data-testid="merge-back-to-draft" onClick={onExitMergeView}>
            ← 返回草稿
          </Button>
        </div>
        <ErrorNotice
          message={flow.loadError?.message ?? '无法读取该合并批次。'}
          requestId={flow.loadError?.requestId ?? undefined}
          action={
            <div className={styles.inlineActions}>
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  void flow.refetchBatch();
                }}
              >
                重试
              </Button>
              <Button size="sm" kind="ghost" onClick={onExitMergeView}>
                返回草稿
              </Button>
            </div>
          }
        />
      </section>
    );
  }

  const batch = flow.batch;
  const headingText = batch.kind === 'rollback' ? '处理回退冲突' : '处理合并冲突';
  const canRecalculate = change.status === 'draft' && change.operations.includes('rebase');
  const isStale = batch.status === 'stale' || flow.batchNotice?.kind === 'stale';
  const isEnded = batch.status === 'completed' || batch.status === 'superseded';

  function handleBackToDraft(): void {
    if (isStale || isEnded) {
      onSyncChange();
    }
    onExitMergeView();
  }

  return (
    <section
      className={styles.root}
      aria-label={headingText}
      data-testid="merge-conflict-workspace"
      data-batch-id={batch.id}
      data-batch-status={batch.status}
    >
      <div className={styles.topBar}>
        <div className={styles.topLeft}>
          <Button
            size="sm"
            kind="ghost"
            data-testid="merge-back-to-draft"
            onClick={handleBackToDraft}
          >
            ← 返回草稿
          </Button>
          <h3 className={styles.heading}>{headingText}</h3>
          <span className={styles.meta}>目标：发布 {batch.targetRelease}</span>
          {batch.status === 'pending' && !isStale && (
            <span className={styles.progress} data-testid="merge-progress-count">
              已选 {flow.resolvedCount}/{flow.totalCount}
              {flow.uncertainCount > 0 ? ` · ${flow.uncertainCount} 项待确认` : ''}
              {flow.unsavedOnlyCount > 0 ? ` · ${flow.unsavedOnlyCount} 项未保存` : ''}
              {flow.errorCount > 0 ? ` · ${flow.errorCount} 项保存失败` : ''}
            </span>
          )}
        </div>

        <div className={styles.topActions}>
          {batch.status === 'pending' && !isStale && (
            <Button
              size="sm"
              kind="primary"
              loading={flow.isCompleting}
              disabled={!flow.canComplete}
              data-testid="complete-merge-button"
              onClick={() => {
                void flow.completeMerge();
              }}
            >
              {flow.isCompleting ? '正在完成合并…' : '完成合并'}
            </Button>
          )}
        </div>
      </div>

      {!isStale && !isEnded && flow.batchNotice && (
        <div data-testid="merge-batch-notice">
          <ErrorNotice
            message={flow.batchNotice.message}
            requestId={flow.batchNotice.requestId ?? undefined}
            action={
              flow.batchNotice.kind === 'complete_retryable' ? (
                <Button
                  size="sm"
                  kind="primary"
                  loading={flow.isCompleting}
                  data-testid="retry-complete-merge-button"
                  onClick={() => {
                    void flow.completeMerge();
                  }}
                >
                  重试完成合并
                </Button>
              ) : flow.batchNotice.kind === 'error' ? (
                <Button
                  size="sm"
                  kind="secondary"
                  onClick={() => {
                    flow.clearNotice();
                    void flow.refetchBatch();
                    onSyncChange();
                  }}
                >
                  重新载入
                </Button>
              ) : undefined
            }
          />
        </div>
      )}

      {isStale ? (
        <>
          <div role="status" className={styles.terminalBox} data-testid="merge-batch-stale">
            <StatusDot tone="warn" label="发布或草稿已变化，请重新计算。" />
            {canRecalculate && (
              <Button
                size="sm"
                kind="primary"
                loading={isRecalculating}
                data-testid="recalculate-merge-button"
                onClick={() => {
                  void onRecalculateMerge();
                }}
              >
                {isRecalculating ? '正在重新计算…' : '重新计算合并'}
              </Button>
            )}
          </div>
          {recalculateError && (
            <ErrorNotice
              message={recalculateError.message}
              requestId={recalculateError.requestId ?? undefined}
            />
          )}
        </>
      ) : isEnded ? (
        <div role="status" className={styles.terminalBox} data-testid="merge-batch-ended">
          <StatusDot
            tone={batch.status === 'completed' ? 'ok' : 'idle'}
            label={batch.status === 'completed' ? '合并已完成' : '合并批次已替代'}
          />
        </div>
      ) : resourceGroups.length === 0 ? (
        <EmptyState message="当前没有待处理的冲突。" />
      ) : (
        <div className={styles.groupList}>
          {resourceGroups.map((group) => (
            <article
              key={group.stableId}
              className={styles.resourceBlock}
              data-testid="merge-resource-group"
              data-stable-id={group.stableId}
            >
              <header className={styles.resourceHeader}>
                <span className={styles.kindBadge}>{group.kindLabel}</span>
                <h4 className={styles.resourceName}>{group.displayName}</h4>
              </header>
              <div className={styles.conflictList}>
                {group.conflicts.map((conflict) => (
                  <MergeConflictCard
                    key={`${batch.id}:${conflict.id}`}
                    conflict={conflict}
                    batchKind={batch.kind}
                    targetRelease={batch.targetRelease}
                    baseRelease={change.baseRelease}
                    rollbackOf={change.rollbackOf}
                    disabled={isStale || flow.isCompleting}
                    savedDecision={flow.decisionsByConflictId[conflict.id]}
                    writeState={flow.writeStateByConflictId[conflict.id]}
                    onSaveChoice={flow.saveConflictChoice}
                    onRetryChoice={flow.retryConflictChoice}
                    onClearConflictError={flow.clearConflictError}
                    onManualDirtyChange={flow.setManualDirty}
                  />
                ))}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
