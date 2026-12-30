// 草稿更新基线编排 Hook：独立于送审资格，仅凭 operations.includes('rebase') 携整单 ETag 发起更新并隔离迟到回执。
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import { useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreWriteError,
  toUiError,
  useIdempotentKey,
} from '../../../shared/api/accessApi';
import type { ChangeSet } from '../../../shared/api/changes';
import {
  invalidateMergeQueries,
  type MergeReceipt,
  rebaseChange,
} from '../../../shared/api/merges';
import { ApiProblemError } from '../../../shared/api/requests';

export interface RebaseErrorInfo {
  kind: 'conflict' | 'forbidden' | 'not_found' | 'state_conflict' | 'retryable';
  message: string;
  requestId: string | null;
}

export interface UseRebaseChangeActionOptions {
  change: ChangeSet;
  isDraftViewActive: boolean;
  onRebasedWithoutConflicts?: (receipt: MergeReceipt) => void;
  onConflictsFound?: (batchId: string, receipt: MergeReceipt) => void;
}

export interface UseRebaseChangeActionResult {
  canRebase: boolean;
  isRebasing: boolean;
  /** 最近一次无冲突更新落地的目标发布号（单次内联提示，换单/换修订后重置）。 */
  completedBaseRelease: number | null;
  error: RebaseErrorInfo | null;
  startRebase: (overrideTarget?: { revision: number }) => Promise<void>;
  clearFeedback: () => void;
}

/** 管理草稿 POST /changes/{id}/rebase：无冲突直接留在草稿继续送审，有冲突进入合并批次；绝不覆盖其他工作单。 */
export function useRebaseChangeAction({
  change,
  isDraftViewActive,
  onRebasedWithoutConflicts,
  onConflictsFound,
}: UseRebaseChangeActionOptions): UseRebaseChangeActionResult {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const location = useLocation();
  const rebaseIdem = useIdempotentKey();

  const { scopeKey, isScopeCurrent, requestedChangeId } = activeChange;
  const canRebase =
    isDraftViewActive &&
    change.status === 'draft' &&
    change.operations.includes('rebase');

  const flowBoundary = [scopeKey, change.id, location.key].join('|');

  const [isRebasing, setIsRebasing] = useState(false);
  const [completedBaseRelease, setCompletedBaseRelease] = useState<number | null>(null);
  const [error, setError] = useState<RebaseErrorInfo | null>(null);

  const isMountedRef = useRef(true);
  const attemptSeqRef = useRef(0);
  const liveBoundaryRef = useRef(flowBoundary);
  const prevBoundaryRef = useRef(flowBoundary);
  const liveRequestedChangeIdRef = useRef(requestedChangeId);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      attemptSeqRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    liveBoundaryRef.current = flowBoundary;
    liveRequestedChangeIdRef.current = requestedChangeId;
    if (prevBoundaryRef.current === flowBoundary) {
      return;
    }
    prevBoundaryRef.current = flowBoundary;
    attemptSeqRef.current += 1;
    rebaseIdem.resetKey();
    setIsRebasing(false);
    setCompletedBaseRelease(null);
    setError(null);
  }, [flowBoundary, rebaseIdem, requestedChangeId]);

  const clearFeedback = useCallback(() => {
    setCompletedBaseRelease(null);
    setError(null);
  }, []);

  const startRebase = useCallback(
    async (overrideTarget?: { revision: number }): Promise<void> => {
      if (!canRebase || isRebasing) {
        return;
      }
      const targetRevision = overrideTarget?.revision ?? change.revision;
      attemptSeqRef.current += 1;
      const attemptId = attemptSeqRef.current;

      const captured = {
        boundary: flowBoundary,
        scopeKey,
        queryScope: workspace.queryScope,
        changeId: change.id,
        revision: targetRevision,
        etag: formatRevisionEtag(targetRevision),
      };

      const isCurrent = (): boolean =>
        isMountedRef.current &&
        attemptSeqRef.current === attemptId &&
        liveBoundaryRef.current === captured.boundary &&
        isScopeCurrent(captured.scopeKey);

      const idemKey = rebaseIdem.resolveKey(
        `rebase|${captured.changeId}|${captured.revision}`,
      );

      setIsRebasing(true);
      setError(null);
      setCompletedBaseRelease(null);

      try {
        const receipt = await rebaseChange(requestClient, captured.changeId, {
          etag: captured.etag,
          idempotencyKey: idemKey,
        });

        void invalidateMergeQueries(queryClient, captured.queryScope, {
          changeId: captured.changeId,
          batchId: receipt.mergeBatchId,
        });

        // 仅当工作区当前选中的恰好是本单且仍在同一作用域时刷新工作区，保护其他标签或草稿
        if (
          liveRequestedChangeIdRef.current === captured.changeId &&
          isScopeCurrent(captured.scopeKey)
        ) {
          void activeChange.refresh();
        }

        if (!isCurrent()) {
          return;
        }

        rebaseIdem.resetKey();
        if (receipt.mergeBatchId) {
          onConflictsFound?.(receipt.mergeBatchId, receipt);
        } else {
          setCompletedBaseRelease(receipt.baseRelease);
          onRebasedWithoutConflicts?.(receipt);
        }
      } catch (caught: unknown) {
        if (shouldIgnoreWriteError(caught) || !isCurrent()) {
          return;
        }

        const conflict = getVersionConflictInfo(caught);
        if (conflict) {
          rebaseIdem.resetKey();
          void invalidateMergeQueries(queryClient, captured.queryScope, {
            changeId: captured.changeId,
          });
          setError({
            kind: 'conflict',
            message: '改动单刚被更新，请重新载入后再同步最新发布。',
            requestId: conflict.requestId,
          });
          return;
        }

        if (caught instanceof ApiProblemError) {
          const { status, detail, title, requestId } = caught.problem;
          const message = detail || title;
          if (status === 403) {
            rebaseIdem.resetKey();
            void invalidateMergeQueries(queryClient, captured.queryScope, {
              changeId: captured.changeId,
            });
            setError({
              kind: 'forbidden',
              message: message || '你当前无权为这张改动单同步最新发布。',
              requestId,
            });
            return;
          }
          if (status === 404) {
            rebaseIdem.resetKey();
            setError({
              kind: 'not_found',
              message: message || '未找到这条改动单，或你已无权查看。',
              requestId,
            });
            return;
          }
          if (status === 409 || status === 400 || status === 422) {
            rebaseIdem.resetKey();
            void invalidateMergeQueries(queryClient, captured.queryScope, {
              changeId: captured.changeId,
            });
            setError({
              kind: 'state_conflict',
              message: message || '当前状态无法同步最新发布，请重新载入核对。',
              requestId,
            });
            return;
          }
          // 网络断连、5xx 或 429 保留原幂等键支持重试
          setError({
            kind: 'retryable',
            message: message || '未收到同步结果，请点击重试沿用原请求确认。',
            requestId,
          });
          return;
        }

        const uiError = toUiError(caught, '未收到同步结果，请重试。');
        setError({
          kind: 'retryable',
          message: uiError.message,
          requestId: uiError.requestId,
        });
      } finally {
        if (isCurrent()) {
          setIsRebasing(false);
        }
      }
    },
    [
      activeChange,
      canRebase,
      change.id,
      change.revision,
      flowBoundary,
      isRebasing,
      isScopeCurrent,
      onConflictsFound,
      onRebasedWithoutConflicts,
      queryClient,
      rebaseIdem,
      requestClient,
      scopeKey,
      workspace.queryScope,
    ],
  );

  return {
    canRebase,
    isRebasing,
    completedBaseRelease,
    error,
    startRebase,
    clearFeedback,
  };
}
