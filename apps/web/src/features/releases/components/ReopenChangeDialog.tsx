// 重开改动单确认弹窗：按导航快照防后退误操作，携整单 If-Match 与幂等键将审批中/已批准/已驳回单重开回草稿。
import { useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreWriteError,
  toUiError,
  useIdempotentKey,
} from '../../../shared/api/accessApi';
import {
  type ChangeReceipt,
  type ChangeSet,
  formatChangeStatusLabel,
  formatReleaseLabel,
  getChange,
  resolveDomainName,
} from '../../../shared/api/changes';
import { ApiProblemError } from '../../../shared/api/requests';
import { invalidateReviewQueries, reopenChange } from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { Dialog } from '../../../shared/ui/Dialog';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { useToast } from '../../../shared/ui/Toast';
import styles from './ReopenChangeDialog.module.css';

export interface ReopenChangeDialogProps {
  change: ChangeSet | null;
  onClose: () => void;
  onReopened?: (receipt: ChangeReceipt) => void;
}

interface ReopenDialogInnerProps {
  initialChange: ChangeSet;
  onClose: () => void;
  onReopened?: (receipt: ChangeReceipt) => void;
}

/** 内部重开确认内容：按 change.id 挂载隔离提交态与打开时的路由快照。 */
function ReopenDialogInner({
  initialChange,
  onClose,
  onReopened,
}: ReopenDialogInnerProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const location = useLocation();
  const { show } = useToast();
  const idempotentKey = useIdempotentKey();

  const routeSnapshot = `${location.key}|${location.pathname}|${location.search}`;

  const [target, setTarget] = useState<ChangeSet>(initialChange);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isReloading, setIsReloading] = useState(false);
  const [conflictState, setConflictState] = useState<{
    message: string;
    requestId: string | null;
  } | null>(null);
  const [errorState, setErrorState] = useState<{
    message: string;
    requestId: string | null;
    canRetry: boolean;
  } | null>(null);

  const isMountedRef = useRef(true);
  const openRouteRef = useRef(routeSnapshot);
  const latestRouteRef = useRef(routeSnapshot);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    latestRouteRef.current = routeSnapshot;
  }, [routeSnapshot]);

  useEffect(() => {
    if (routeSnapshot !== openRouteRef.current) {
      onClose();
    }
  }, [onClose, routeSnapshot]);

  useEffect(() => {
    idempotentKey.resetKey();
  }, [target.id, target.revision, idempotentKey]);

  const canStillReopen = target.operations.includes('reopen');
  const domainName = resolveDomainName(session.domains, target.mainDomainId);

  async function handleReloadLatest(): Promise<void> {
    if (isReloading) {
      return;
    }
    const capturedScopeKey = activeChange.scopeKey;
    const capturedRouteSnapshot = routeSnapshot;
    const capturedQueryScope = workspace.queryScope;
    const capturedId = target.id;

    setIsReloading(true);
    setConflictState(null);
    setErrorState(null);
    try {
      const latest = await getChange(requestClient, capturedId);
      if (
        !isMountedRef.current ||
        latestRouteRef.current !== capturedRouteSnapshot ||
        !activeChange.isScopeCurrent(capturedScopeKey)
      ) {
        return;
      }
      setTarget(latest.data);
      idempotentKey.resetKey();
      void invalidateReviewQueries(queryClient, capturedQueryScope, {
        changeId: capturedId,
      });
      if (!latest.data.operations.includes('reopen')) {
        setErrorState({
          message:
            latest.data.status === 'draft'
              ? '这条改动单已处于草稿状态，可直接继续编辑。'
              : '这条改动单当前状态或你的权限已变化，无法执行重开。',
          requestId: null,
          canRetry: false,
        });
      }
    } catch (caught: unknown) {
      if (
        shouldIgnoreWriteError(caught) ||
        !isMountedRef.current ||
        latestRouteRef.current !== capturedRouteSnapshot ||
        !activeChange.isScopeCurrent(capturedScopeKey)
      ) {
        return;
      }
      const uiError = toUiError(caught, '重新读取改动单失败，请稍后重试。');
      setErrorState({
        message: uiError.message,
        requestId: uiError.requestId,
        canRetry: true,
      });
    } finally {
      if (isMountedRef.current) {
        setIsReloading(false);
      }
    }
  }

  async function handleConfirmReopen(): Promise<void> {
    if (isSubmitting || !canStillReopen) {
      return;
    }

    const capturedId = target.id;
    const capturedRevision = target.revision;
    const capturedTitle = target.title;
    const capturedScopeKey = activeChange.scopeKey;
    const capturedRouteSnapshot = routeSnapshot;
    const capturedQueryScope = workspace.queryScope;
    const key = idempotentKey.resolveKey(`reopen|${capturedId}|${capturedRevision}`);

    setIsSubmitting(true);
    setConflictState(null);
    setErrorState(null);

    try {
      const receipt = await reopenChange(requestClient, capturedId, {
        etag: formatRevisionEtag(capturedRevision),
        idempotencyKey: key,
      });

      idempotentKey.resetKey();
      void invalidateReviewQueries(queryClient, capturedQueryScope, {
        changeId: capturedId,
      });
      if (activeChange.requestedChangeId === capturedId) {
        void activeChange.refresh();
      }

      if (
        isMountedRef.current &&
        latestRouteRef.current === capturedRouteSnapshot &&
        activeChange.isScopeCurrent(capturedScopeKey)
      ) {
        onReopened?.(receipt);
        onClose();
        show({
          title: `已将「${capturedTitle}」重开为草稿`,
          tone: 'ok',
        });
      }
    } catch (caught: unknown) {
      if (shouldIgnoreWriteError(caught)) {
        return;
      }
      if (
        !isMountedRef.current ||
        latestRouteRef.current !== capturedRouteSnapshot ||
        !activeChange.isScopeCurrent(capturedScopeKey)
      ) {
        return;
      }

      const conflict = getVersionConflictInfo(caught);
      if (conflict) {
        setConflictState({
          message: '这条改动单刚被更新，本次重开未生效。请重新载入最新信息后再确认。',
          requestId: conflict.requestId,
        });
        return;
      }

      if (caught instanceof ApiProblemError) {
        if (caught.problem.status === 404) {
          setErrorState({
            message: caught.problem.detail || '未找到这条改动单，或你已无权查看。',
            requestId: caught.problem.requestId,
            canRetry: false,
          });
          return;
        }
        if (caught.problem.status === 403 || caught.problem.status === 409) {
          void invalidateReviewQueries(queryClient, capturedQueryScope, {
            changeId: capturedId,
          });
          setErrorState({
            message:
              caught.problem.detail || '改动单当前状态或你的权限已变更，不能执行重开。',
            requestId: caught.problem.requestId,
            canRetry: false,
          });
          return;
        }
      }

      const uiError = toUiError(caught, '重开改动单失败，请稍后重试。');
      setErrorState({
        message: uiError.message,
        requestId: uiError.requestId,
        canRetry: true,
      });
    } finally {
      if (isMountedRef.current) {
        setIsSubmitting(false);
      }
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isSubmitting) {
          onClose();
        }
      }}
      title="确认重开并修改"
      size="sm"
      closeLabel="关闭重开确认"
      footer={
        <div className={styles.footer}>
          <Button kind="secondary" disabled={isSubmitting} onClick={onClose}>
            取消
          </Button>
          {conflictState ? (
            <Button
              kind="primary"
              loading={isReloading}
              onClick={() => {
                void handleReloadLatest();
              }}
            >
              重新载入
            </Button>
          ) : (
            <Button
              kind="primary"
              loading={isSubmitting}
              disabled={!canStillReopen}
              data-testid="confirm-reopen-change"
              onClick={() => {
                void handleConfirmReopen();
              }}
            >
              {isSubmitting ? '正在重开…' : '确认重开'}
            </Button>
          )}
        </div>
      }
    >
      <div className={styles.body}>
        <dl className={styles.summary}>
          <dt className={styles.term}>改动单</dt>
          <dd className={styles.detail}>{target.title}</dd>
          <dt className={styles.term}>当前状态</dt>
          <dd className={styles.detail}>{formatChangeStatusLabel(target.status)}</dd>
          <dt className={styles.term}>主分组</dt>
          <dd className={styles.detail}>{domainName}</dd>
          <dt className={styles.term}>基于版本</dt>
          <dd className={styles.detail}>{formatReleaseLabel(target.baseRelease)}</dd>
        </dl>

        <p className={styles.consequence}>重开后回到草稿，待审任务将撤销。</p>

        {conflictState && (
          <ErrorNotice
            message={conflictState.message}
            requestId={conflictState.requestId ?? undefined}
          />
        )}

        {errorState && (
          <ErrorNotice
            message={errorState.message}
            requestId={errorState.requestId ?? undefined}
            action={
              errorState.canRetry ? (
                <Button
                  size="sm"
                  kind="secondary"
                  loading={isReloading}
                  onClick={() => {
                    void handleReloadLatest();
                  }}
                >
                  重新载入
                </Button>
              ) : undefined
            }
          />
        )}
      </div>
    </Dialog>
  );
}

/** 渲染重开改动单确认弹窗；无目标改动单时返回 null。 */
export function ReopenChangeDialog({
  change,
  onClose,
  onReopened,
}: ReopenChangeDialogProps): ReactElement | null {
  if (!change) {
    return null;
  }
  return (
    <ReopenDialogInner
      key={change.id}
      initialChange={change}
      onClose={onClose}
      onReopened={onReopened}
    />
  );
}
