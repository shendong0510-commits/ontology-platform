// 改动单影响清单单项撤回确认弹窗：待移除项直接复用工作区首页修订，普通草稿项按需单次读取 ETag，412 冲突绝不静默覆盖。
import { useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect, useRef, useState } from 'react';
import { useActiveChange } from '../../../app/changeContext';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  useIdempotentKey,
} from '../../../shared/api/accessApi';
import type { ChangeSet } from '../../../shared/api/changes';
import {
  formatDefinitionRevisionEtag,
  getDefinitionRevision,
  invalidateDefinitionAfterDraftChange,
  notifyDefinitionDraftCleared,
  type RemovalReceipt,
  withdrawDefinitionDraft,
} from '../../../shared/api/definitions';
import { ApiProblemError } from '../../../shared/api/requests';
import { type ImpactDefinition, invalidateReviewQueries } from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { Dialog } from '../../../shared/ui/Dialog';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { useToast } from '../../../shared/ui/Toast';
import { formatDefinitionKindLabel } from '../model/reviewFormatters';
import styles from './WithdrawDraftItemDialog.module.css';

export interface WithdrawDraftItemTarget {
  readonly item: ImpactDefinition;
  /** 若来自工作区首页待移除项，则直接携带单项修订而无需额外 GET。 */
  readonly removal: RemovalReceipt | null;
}

export interface WithdrawDraftItemDialogProps {
  readonly change: ChangeSet;
  readonly target: WithdrawDraftItemTarget | null;
  readonly onClose: () => void;
  readonly onWithdrawn: () => void;
  /** 遇到 412 或该项状态已变化时关闭旧弹窗并强制刷新清单与工作区移除状态。 */
  readonly onRefreshNeeded?: () => void;
}

/** 撤回本改动单中单个直接修改或待移除定义，保留改动单其余内容且同步清理跨页草稿缓存。 */
export function WithdrawDraftItemDialog({
  change,
  target,
  onClose,
  onWithdrawn,
  onRefreshNeeded,
}: WithdrawDraftItemDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const { show } = useToast();
  const withdrawIdem = useIdempotentKey();

  const [loadingEtag, setLoadingEtag] = useState(false);
  const [resolvedEtag, setResolvedEtag] = useState<string | null>(null);
  const [noDraftFound, setNoDraftFound] = useState(false);
  const [loadError, setLoadError] = useState<{ message: string; requestId: string | null } | null>(
    null,
  );
  const [submitting, setSubmitting] = useState(false);
  const [versionConflict, setVersionConflict] = useState(false);
  const [submitError, setSubmitError] = useState<{
    message: string;
    requestId: string | null;
  } | null>(null);

  const isMountedRef = useRef(true);
  const loadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, []);

  const loadTargetEtag = useCallback(
    async (nextTarget: WithdrawDraftItemTarget): Promise<void> => {
      loadAbortRef.current?.abort();
      const controller = new AbortController();
      loadAbortRef.current = controller;

      setLoadError(null);
      setSubmitError(null);
      setVersionConflict(false);
      setNoDraftFound(false);

      // 待移除项直接复用工作区首页已返回的单项修订，普通草稿项仅读取对应定义的单项修订，绝不跨类型切换目标
      if (nextTarget.removal) {
        setLoadingEtag(false);
        setResolvedEtag(formatDefinitionRevisionEtag(nextTarget.removal.revision));
        return;
      }

      setLoadingEtag(true);
      setResolvedEtag(null);

      try {
        const snapshot = await getDefinitionRevision(
          requestClient,
          nextTarget.item.stableId,
          change.id,
          controller.signal,
        );
        if (!isMountedRef.current || controller.signal.aborted) {
          return;
        }
        if (!snapshot.etag) {
          setNoDraftFound(true);
        } else {
          setResolvedEtag(snapshot.etag);
        }
        setLoadingEtag(false);
      } catch (caught: unknown) {
        if (shouldIgnoreReadError(caught) || controller.signal.aborted || !isMountedRef.current) {
          return;
        }
        setLoadingEtag(false);
        if (caught instanceof ApiProblemError && caught.problem.status === 404) {
          setNoDraftFound(true);
          return;
        }
        const uiError = toUiError(caught, '读取该项最新修订失败，请重试。');
        setLoadError({ message: uiError.message, requestId: uiError.requestId });
      }
    },
    [change.id, requestClient],
  );

  useEffect(() => {
    withdrawIdem.resetKey();
    setSubmitting(false);
    setSubmitError(null);
    setVersionConflict(false);
    if (!target) {
      loadAbortRef.current?.abort();
      setLoadingEtag(false);
      setResolvedEtag(null);
      setNoDraftFound(false);
      setLoadError(null);
      return;
    }
    void loadTargetEtag(target);
  }, [loadTargetEtag, target, withdrawIdem]);

  const handleConfirmWithdraw = async (): Promise<void> => {
    if (!target || !resolvedEtag || submitting || versionConflict) {
      return;
    }
    const capturedScopeKey = activeChange.scopeKey;
    const capturedChangeId = change.id;
    const capturedStableId = target.item.stableId;
    const capturedEtag = resolvedEtag;
    const capturedQueryScope = workspace.queryScope;
    const capturedExpectedScope = {
      changeId: capturedChangeId,
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainScope: activeChange.domainScope,
      currentRelease: sessionState.currentRelease,
    };
    const kindLabel = formatDefinitionKindLabel(target.item.kind);
    const displayName = target.item.name.trim() || kindLabel;

    const idempotencyKey = withdrawIdem.resolveKey(
      `withdraw|${capturedChangeId}|${capturedStableId}|${capturedEtag}`,
    );

    setSubmitting(true);
    setSubmitError(null);

    try {
      const result = await withdrawDefinitionDraft(
        requestClient,
        capturedChangeId,
        capturedStableId,
        {
          etag: capturedEtag,
          idempotencyKey,
        },
      );

      withdrawIdem.resetKey();

      if (
        activeChange.id === capturedChangeId &&
        activeChange.isScopeCurrent(capturedScopeKey)
      ) {
        activeChange.applyChangeReceipt(
          { id: result.withdrawal.changeId, revision: result.withdrawal.changeRevision },
          capturedExpectedScope,
        );
      }

      notifyDefinitionDraftCleared({
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        changeId: result.withdrawal.changeId,
        stableId: capturedStableId,
      });

      await Promise.all([
        invalidateDefinitionAfterDraftChange(
          queryClient,
          capturedQueryScope,
          result.withdrawal.changeId,
          capturedStableId,
        ),
        invalidateReviewQueries(queryClient, capturedQueryScope, {
          changeId: result.withdrawal.changeId,
        }),
      ]);

      if (!isMountedRef.current) {
        return;
      }
      setSubmitting(false);
      show({
        title: target.removal ? `已撤回对「${displayName}」的移除申请` : `已撤回「${displayName}」的本单修改`,
        tone: 'ok',
      });
      onClose();
      onWithdrawn();
    } catch (caught: unknown) {
      if (shouldIgnoreWriteError(caught) || !isMountedRef.current) {
        return;
      }
      setSubmitting(false);

      if (
        caught instanceof ApiProblemError &&
        (caught.problem.status === 412 || caught.problem.status === 404)
      ) {
        withdrawIdem.resetKey();
        setVersionConflict(true);
        setSubmitError({
          message: '该项状态或内容已变化，本次未撤回。请刷新清单重新核对。',
          requestId: caught.problem.requestId,
        });
        return;
      }

      if (
        caught instanceof ApiProblemError &&
        caught.problem.status < 500 &&
        caught.problem.status !== 408 &&
        caught.problem.status !== 429
      ) {
        withdrawIdem.resetKey();
      }

      const uiError = toUiError(caught, '撤回该项失败，请重试。');
      setSubmitError({ message: uiError.message, requestId: uiError.requestId });
    }
  };

  const kindLabel = target ? formatDefinitionKindLabel(target.item.kind) : '定义';
  const displayName = target?.item.name.trim() || kindLabel;
  const isRemoval = Boolean(target?.removal);

  const handleRefreshAndClose = (): void => {
    onClose();
    (onRefreshNeeded ?? onWithdrawn)();
  };

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          onClose();
        }
      }}
      title={isRemoval ? `撤回移除「${displayName}」` : `撤回「${displayName}」的本单修改`}
      size="sm"
      footer={
        <div className={styles.footer}>
          <Button size="sm" kind="secondary" disabled={submitting} onClick={onClose}>
            取消
          </Button>
          {noDraftFound || versionConflict ? (
            <Button
              size="sm"
              kind="primary"
              data-testid="withdraw-item-reload-latest"
              onClick={handleRefreshAndClose}
            >
              刷新并核对
            </Button>
          ) : (
            <Button
              size="sm"
              kind="danger"
              loading={submitting}
              disabled={loadingEtag || !resolvedEtag || Boolean(loadError)}
              data-testid="withdraw-item-confirm"
              onClick={() => {
                void handleConfirmWithdraw();
              }}
            >
              {isRemoval ? '撤回移除' : '撤回修改'}
            </Button>
          )}
        </div>
      }
    >
      <div className={styles.body}>
        <p className={styles.lead}>
          {isRemoval
            ? '撤回移除申请，恢复当前发布的版本。'
            : '撤回后将丢弃这项的全部草稿修改。'}
        </p>

        {loadingEtag && (
          <div className={styles.loadingText} role="status">
            正在核对该项当前修订…
          </div>
        )}

        {noDraftFound && (
          <ErrorNotice message="该项当前状态已变化或无待撤回草稿，请刷新清单重新核对。" />
        )}

        {loadError && target && (
          <ErrorNotice
            message={loadError.message}
            requestId={loadError.requestId ?? undefined}
            action={
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  void loadTargetEtag(target);
                }}
              >
                重试
              </Button>
            }
          />
        )}

        {submitError && (
          <ErrorNotice
            message={submitError.message}
            requestId={submitError.requestId ?? undefined}
          />
        )}
      </div>
    </Dialog>
  );
}
