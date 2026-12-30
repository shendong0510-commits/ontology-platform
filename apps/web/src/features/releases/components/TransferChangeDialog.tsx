// 转交改动单弹窗：仅查按单 transfer-candidates，按导航快照防后退误清，转交成功后不重查无资格候选与详情。
import { useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import {
  type Candidate,
  type ChangeSet,
  getChange,
  invalidateChangeQueries,
  removeChangeCacheEntries,
  transferChange,
} from '../../../shared/api/changes';
import { ApiProblemError } from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { Dialog } from '../../../shared/ui/Dialog';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { GSearch, IconCheck } from '../../../shared/ui/icons';
import { Input } from '../../../shared/ui/Input';
import { useToast } from '../../../shared/ui/Toast';
import { useTransferCandidates } from '../hooks/useTransferCandidates';
import styles from './TransferChangeDialog.module.css';

export interface TransferChangeDialogProps {
  change: ChangeSet | null;
  onClose: () => void;
  onTransferred?: (changeId: string, newAuthor: Candidate) => void;
}

interface TransferDialogInnerProps {
  initialChange: ChangeSet;
  onClose: () => void;
  onTransferred?: (changeId: string, newAuthor: Candidate) => void;
}

/** 内部弹窗内容：按 change.id 重建实例，确保搜索、游标、导航快照与选中态彻底隔离。 */
function TransferDialogInner({
  initialChange,
  onClose,
  onTransferred,
}: TransferDialogInnerProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const location = useLocation();
  const { show } = useToast();
  const idempotentKey = useIdempotentKey();

  const routeSnapshot = `${location.key}|${location.pathname}|${location.search}`;

  const [target, setTarget] = useState<ChangeSet>(initialChange);
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isCompleted, setIsCompleted] = useState(false);
  const [isReloading, setIsReloading] = useState(false);
  const [conflictState, setConflictState] = useState<{
    message: string;
    requestId: string | null;
  } | null>(null);
  const [submitError, setSubmitError] = useState<{
    message: string;
    requestId: string | null;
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

  const canStillTransfer =
    !isCompleted && target.status === 'draft' && target.operations.includes('transfer');

  const candidates = useTransferCandidates({
    changeId: target.id,
    revision: target.revision,
    enabled: canStillTransfer,
    pageSize: 10,
  });

  useEffect(() => {
    idempotentKey.resetKey();
  }, [target.id, target.revision, idempotentKey]);

  function handleSearchChange(nextValue: string): void {
    // 连续改变搜索条件时立即清除旧选中人，避免旧结果被误确认
    setSelected(null);
    setSubmitError(null);
    candidates.setSearchInput(nextValue);
  }

  function handleClearSearch(): void {
    setSelected(null);
    setSubmitError(null);
    candidates.clearSearch();
  }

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
    setSubmitError(null);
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
      setSelected(null);
      candidates.resetPagination();
      idempotentKey.resetKey();
      void invalidateChangeQueries(queryClient, capturedQueryScope, {
        changeId: capturedId,
        includeList: true,
        includeDetail: false,
        includeTransferCandidates: false,
      });
      if (!latest.data.operations.includes('transfer')) {
        setSubmitError({
          message: '当前改动单状态或权限已变更，不能再执行转交。',
          requestId: null,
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
      setSubmitError({
        message: uiError.message,
        requestId: uiError.requestId,
      });
    } finally {
      if (isMountedRef.current) {
        setIsReloading(false);
      }
    }
  }

  async function handleConfirmTransfer(): Promise<void> {
    if (isSubmitting || !selected || !canStillTransfer || candidates.isResultsStale) {
      return;
    }

    const capturedId = target.id;
    const capturedRevision = target.revision;
    const capturedTitle = target.title;
    const chosenCandidate = selected;
    const capturedScopeKey = activeChange.scopeKey;
    const capturedRouteSnapshot = routeSnapshot;
    const capturedQueryScope = workspace.queryScope;
    const key = idempotentKey.resolveKey(
      `transfer|${capturedId}|${capturedRevision}|${chosenCandidate.id}`,
    );

    setIsSubmitting(true);
    setConflictState(null);
    setSubmitError(null);

    try {
      await transferChange(
        requestClient,
        capturedId,
        { newAuthorId: chosenCandidate.id },
        {
          etag: formatRevisionEtag(capturedRevision),
          idempotencyKey: key,
        },
      );

      idempotentKey.resetKey();
      activeChange.setLocalDraft(capturedScopeKey, capturedId, null);

      if (isMountedRef.current) {
        setIsCompleted(true);
      }

      const canApplyCurrentRoute =
        isMountedRef.current &&
        latestRouteRef.current === capturedRouteSnapshot &&
        activeChange.isScopeCurrent(capturedScopeKey);

      if (canApplyCurrentRoute) {
        activeChange.leaveChangeIfCurrent(capturedId, capturedScopeKey);
        onTransferred?.(capturedId, chosenCandidate);
        onClose();
        show({
          title: `已将「${capturedTitle}」转交给 ${chosenCandidate.name}`,
          tone: 'ok',
        });
      }

      // 转交成功后立即移除该单候选与详情缓存，仅非阻塞刷新列表，避免触发无权 403 请求和关闭等待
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
          message: '这条改动单刚被更新，本次转交未生效。请重新载入后再选择接手人。',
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
          setSubmitError({
            message: caught.problem.detail || '未找到这条改动单，或当前已无权查看。',
            requestId: caught.problem.requestId,
          });
          return;
        }
        if (caught.problem.status === 403 || caught.problem.status === 409) {
          void invalidateChangeQueries(queryClient, capturedQueryScope, {
            includeList: true,
            includeDetail: false,
            includeTransferCandidates: false,
          });
          if (activeChange.requestedChangeId === capturedId) {
            void activeChange.refresh();
          }
          setSelected(null);
          if (caught.problem.status === 409) {
            void candidates.refetch();
          }
          setSubmitError({
            message:
              caught.problem.detail ||
              '接手人资格或你的转交权限已发生变化，请重新核对候选人后再试。',
            requestId: caught.problem.requestId,
          });
          return;
        }
      }

      const uiError = toUiError(caught, '转交改动单失败，请稍后重试。');
      setSubmitError({
        message: uiError.message,
        requestId: uiError.requestId,
      });
    } finally {
      if (isMountedRef.current) {
        setIsSubmitting(false);
      }
    }
  }

  const candidateLoadError = candidates.error
    ? toUiError(candidates.error, '读取可接手成员失败，请重试。')
    : null;

  // 仅在没有邮箱或同名且邮箱也重复时才展示成员标识；邮箱已能分辨时不显示内部编号
  const showMemberIdForSelected = selected ? candidates.needsMemberIdCheck(selected) : false;

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isSubmitting) {
          onClose();
        }
      }}
      title="转交改动单"
      size="md"
      closeLabel="关闭转交弹窗"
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
              disabled={!selected || !canStillTransfer || candidates.isResultsStale}
              data-testid="confirm-transfer-change"
              onClick={() => {
                void handleConfirmTransfer();
              }}
            >
              {isSubmitting ? '正在转交…' : '确认转交'}
            </Button>
          )}
        </div>
      }
    >
      <div className={styles.body}>
        <div className={styles.targetBar}>
          <span className={styles.targetLabel}>改动单</span>
          <span className={styles.targetTitle}>{target.title}</span>
          <span className={styles.targetMeta}>当前作者：{target.authorName}</span>
        </div>

        {conflictState && (
          <ErrorNotice
            message={conflictState.message}
            requestId={conflictState.requestId ?? undefined}
          />
        )}

        {submitError && (
          <ErrorNotice
            message={submitError.message}
            requestId={submitError.requestId ?? undefined}
          />
        )}

        {canStillTransfer && (
          <div className={styles.candidateSection}>
            <div className={styles.searchRow}>
              <div className={styles.searchInputWrap}>
                <Input
                  size="sm"
                  leadingIcon={GSearch}
                  aria-label="按姓名或邮箱搜索接手人"
                  placeholder="按姓名或邮箱搜索"
                  value={candidates.searchInput}
                  onChange={(event) => handleSearchChange(event.target.value)}
                  onCompositionStart={candidates.onCompositionStart}
                  onCompositionEnd={(event) => {
                    setSelected(null);
                    candidates.onCompositionEnd(event.currentTarget.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      setSelected(null);
                      candidates.commitSearchNow();
                    }
                  }}
                />
              </div>
              {candidates.searchInput && (
                <Button size="sm" kind="ghost" onClick={handleClearSearch}>
                  清除
                </Button>
              )}
            </div>

            {candidateLoadError ? (
              <ErrorNotice
                message={candidateLoadError.message}
                requestId={candidateLoadError.requestId ?? undefined}
                action={
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      void candidates.refetch();
                    }}
                  >
                    重试
                  </Button>
                }
              />
            ) : (
              <div
                role="radiogroup"
                aria-label="可接手成员列表"
                aria-busy={candidates.isResultsStale || undefined}
                data-testid="transfer-candidate-list"
                className={styles.candidateList}
              >
                {candidates.isLoading || candidates.isResultsStale ? (
                  <div role="status" className={styles.listStatus}>
                    正在查找有资格接手的成员…
                  </div>
                ) : candidates.items.length === 0 ? (
                  <EmptyState
                    message={
                      candidates.appliedSearch
                        ? '没有匹配的接手人。'
                        : '当前没有符合该改动单分组编辑权要求的可接手成员。'
                    }
                    action={
                      candidates.appliedSearch ? (
                        <Button size="sm" kind="secondary" onClick={handleClearSearch}>
                          清除搜索
                        </Button>
                      ) : undefined
                    }
                  />
                ) : (
                  candidates.items.map((candidate) => {
                    const isSelected = selected?.id === candidate.id;
                    const showMemberId = candidates.needsMemberIdCheck(candidate);

                    return (
                      <button
                        key={candidate.id}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        disabled={candidates.isResultsStale}
                        data-candidate-id={candidate.id}
                        className={cx(
                          styles.candidateItem,
                          isSelected && styles.candidateItemSelected,
                        )}
                        onClick={() => {
                          if (candidates.isResultsStale) {
                            return;
                          }
                          setSelected(candidate);
                          setSubmitError(null);
                        }}
                      >
                        <span className={styles.candidateMain}>
                          <span className={styles.candidateName}>{candidate.name}</span>
                          <span className={styles.candidateEmail}>
                            {candidate.email || '无可见邮箱'}
                          </span>
                          {showMemberId && (
                            <span className={styles.candidateId}>
                              成员标识：{candidate.id}
                            </span>
                          )}
                        </span>
                        {isSelected && (
                          <span className={styles.selectedMark} aria-hidden="true">
                            <IconCheck size={16} />
                          </span>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            )}

            {(candidates.hasPrevPage || candidates.hasNextPage || candidates.isFetching) && (
              <div className={styles.pager}>
                <span>
                  第 {candidates.pageIndex + 1} 页
                  {candidates.isFetching && !candidates.isLoading ? ' · 正在更新…' : ''}
                </span>
                <div className={styles.pagerActions}>
                  <Button
                    size="sm"
                    kind="secondary"
                    disabled={!candidates.hasPrevPage || candidates.isResultsStale}
                    onClick={candidates.goPrevPage}
                  >
                    上一页
                  </Button>
                  <Button
                    size="sm"
                    kind="secondary"
                    disabled={!candidates.hasNextPage || candidates.isResultsStale}
                    onClick={candidates.goNextPage}
                  >
                    下一页
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {selected && canStillTransfer && !candidates.isResultsStale && (
          <div className={styles.confirmBox} data-testid="transfer-confirm-summary">
            <div className={styles.confirmTitle}>确认接手人</div>
            <dl className={styles.confirmMeta}>
              <dt className={styles.confirmTerm}>接手人</dt>
              <dd className={styles.confirmValue}>{selected.name}</dd>
              <dt className={styles.confirmTerm}>邮箱</dt>
              <dd className={styles.confirmValue}>{selected.email || '无可见邮箱'}</dd>
              {showMemberIdForSelected && (
                <>
                  <dt className={styles.confirmTerm}>成员标识</dt>
                  <dd className={styles.confirmMono}>{selected.id}</dd>
                </>
              )}
            </dl>
            <p className={styles.consequence}>
              转交后此改动单保留所基于的版本并归属新作者，原作者不能再编辑该单。
            </p>
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** 渲染转交改动单弹窗；无目标改动单时返回 null。 */
export function TransferChangeDialog({
  change,
  onClose,
  onTransferred,
}: TransferChangeDialogProps): ReactElement | null {
  if (!change) {
    return null;
  }
  return (
    <TransferDialogInner
      key={change.id}
      initialChange={change}
      onClose={onClose}
      onTransferred={onTransferred}
    />
  );
}
