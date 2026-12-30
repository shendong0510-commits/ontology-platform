// 确认放弃改动单弹窗：按导航快照校验后退与上下文，放弃后清理单据缓存并异步刷新列表，不触发无用详情/候选重查。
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
  abandonChange,
  type ChangeSet,
  formatReleaseLabel,
  getChange,
  invalidateChangeQueries,
  removeChangeCacheEntries,
  resolveDomainName,
} from '../../../shared/api/changes';
import { ApiProblemError } from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { Dialog } from '../../../shared/ui/Dialog';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { useToast } from '../../../shared/ui/Toast';
import styles from './AbandonChangeDialog.module.css';

export interface AbandonChangeDialogProps {
  change: ChangeSet | null;
  onClose: () => void;
  onAbandoned?: (changeId: string) => void;
}

interface AbandonDialogInnerProps {
  initialChange: ChangeSet;
  onClose: () => void;
  onAbandoned?: (changeId: string) => void;
}

/** 内部放弃确认内容：按 change.id 挂载以独立记录打开时的路由快照与提交状态。 */
function AbandonDialogInner({
  initialChange,
  onClose,
  onAbandoned,
}: AbandonDialogInnerProps): ReactElement {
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

  // 弹窗打开期间发生浏览器后退/前进或地址切换时主动关闭，防止旧弹窗覆盖新页面
  useEffect(() => {
    if (routeSnapshot !== openRouteRef.current) {
      onClose();
    }
  }, [onClose, routeSnapshot]);

  useEffect(() => {
    idempotentKey.resetKey();
  }, [target.id, target.revision, idempotentKey]);

  const domainName = resolveDomainName(session.domains, target.mainDomainId);
  const canStillAbandon =
    target.status === 'draft' && target.operations.includes('abandon');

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
      void invalidateChangeQueries(queryClient, capturedQueryScope, {
        changeId: capturedId,
        includeList: true,
        includeDetail: false,
        includeTransferCandidates: false,
      });
      if (latest.data.status === 'abandoned') {
        activeChange.setLocalDraft(capturedScopeKey, capturedId, null);
        removeChangeCacheEntries(queryClient, capturedQueryScope, capturedId, {
          removeDetail: true,
          removeTransferCandidates: true,
        });
        activeChange.leaveChangeIfCurrent(capturedId, capturedScopeKey);
        setErrorState({
          message: '这条改动单已被放弃，无需重复操作。',
          requestId: null,
          canRetry: false,
        });
      } else if (!latest.data.operations.includes('abandon')) {
        setErrorState({
          message: '你当前已无权放弃这条改动单。',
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

  async function handleConfirmAbandon(): Promise<void> {
    if (isSubmitting || !canStillAbandon) {
      return;
    }

    const capturedId = target.id;
    const capturedRevision = target.revision;
    const capturedTitle = target.title;
    const capturedScopeKey = activeChange.scopeKey;
    const capturedRouteSnapshot = routeSnapshot;
    const capturedQueryScope = workspace.queryScope;
    const key = idempotentKey.resolveKey(`abandon|${capturedId}|${capturedRevision}`);

    setIsSubmitting(true);
    setConflictState(null);
    setErrorState(null);

    try {
      await abandonChange(requestClient, capturedId, {
        etag: formatRevisionEtag(capturedRevision),
        idempotencyKey: key,
      });

      idempotentKey.resetKey();
      activeChange.setLocalDraft(capturedScopeKey, capturedId, null);

      const canApplyCurrentRoute =
        isMountedRef.current &&
        latestRouteRef.current === capturedRouteSnapshot &&
        activeChange.isScopeCurrent(capturedScopeKey);

      if (canApplyCurrentRoute) {
        activeChange.leaveChangeIfCurrent(capturedId, capturedScopeKey);
        onAbandoned?.(capturedId);
        onClose();
        show({
          title: `已放弃改动单「${capturedTitle}」`,
          tone: 'info',
        });
      }

      // 放弃成功后移除该单详情与候选缓存，仅非阻塞刷新列表，不重查无资格接口
      removeChangeCacheEntries(queryClient, capturedQueryScope, capturedId, {
        removeDetail: true,
        removeTransferCandidates: true,
      });
      void invalidateChangeQueries(queryClient, capturedQueryScope, {
        includeList: true,
        includeDetail: false,
        includeTransferCandidates: false,
      });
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
          message: '这条改动单刚被更新，本次放弃未生效。请重新载入最新信息后再确认。',
          requestId: conflict.requestId,
        });
        return;
      }

      if (caught instanceof ApiProblemError) {
        if (caught.problem.status === 404) {
          activeChange.leaveChangeIfCurrent(capturedId, capturedScopeKey);
          removeChangeCacheEntries(queryClient, capturedQueryScope, capturedId, {
            removeDetail: true,
            removeTransferCandidates: true,
          });
          void invalidateChangeQueries(queryClient, capturedQueryScope, {
            includeList: true,
            includeDetail: false,
            includeTransferCandidates: false,
          });
          setErrorState({
            message: caught.problem.detail || '未找到这条改动单，或你已无权查看。',
            requestId: caught.problem.requestId,
            canRetry: false,
          });
          return;
        }
        if (caught.problem.status === 403) {
          void invalidateChangeQueries(queryClient, capturedQueryScope, {
            includeList: true,
            includeDetail: false,
            includeTransferCandidates: false,
          });
          if (activeChange.requestedChangeId === capturedId) {
            void activeChange.refresh();
          }
          setErrorState({
            message: caught.problem.detail || '你已无权放弃此改动单，可能已被转交或权限变更。',
            requestId: caught.problem.requestId,
            canRetry: false,
          });
          return;
        }
      }

      const uiError = toUiError(caught, '放弃改动单失败，请稍后重试。');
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
      title="确认放弃改动单"
      size="sm"
      closeLabel="关闭放弃确认"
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
              kind="danger"
              loading={isSubmitting}
              disabled={!canStillAbandon}
              data-testid="confirm-abandon-change"
              onClick={() => {
                void handleConfirmAbandon();
              }}
            >
              {isSubmitting ? '正在放弃…' : '确认放弃'}
            </Button>
          )}
        </div>
      }
    >
      <div className={styles.body}>
        <dl className={styles.summary}>
          <dt className={styles.term}>改动单</dt>
          <dd className={styles.detail}>{target.title}</dd>
          <dt className={styles.term}>主分组</dt>
          <dd className={styles.detail}>{domainName}</dd>
          <dt className={styles.term}>基于版本</dt>
          <dd className={styles.detail}>{formatReleaseLabel(target.baseRelease)}</dd>
        </dl>

        <p className={styles.consequence}>
          放弃后这条改动单不能再编辑、恢复或转交，后续仍可在「已放弃」列表中查看。
        </p>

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

/** 渲染放弃改动单确认弹窗；无目标改动单时返回 null。 */
export function AbandonChangeDialog({
  change,
  onClose,
  onAbandoned,
}: AbandonChangeDialogProps): ReactElement | null {
  if (!change) {
    return null;
  }
  return (
    <AbandonDialogInner
      key={change.id}
      initialChange={change}
      onClose={onClose}
      onAbandoned={onAbandoned}
    />
  );
}
