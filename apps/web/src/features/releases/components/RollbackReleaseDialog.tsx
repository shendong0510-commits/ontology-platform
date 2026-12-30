// 发布历史回退预览与确认弹窗：按 ReleaseDifference.direct 展示反向改动、区分当时间接影响，确认后仅创建草稿且不更新平台发布号。
import { useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  shouldIgnoreWriteError,
  toUiError,
  useIdempotentKey,
} from '../../../shared/api/accessApi';
import {
  type MergeReceipt,
  type ReleaseDetail,
  rollbackRelease,
} from '../../../shared/api/releases';
import { ApiProblemError } from '../../../shared/api/requests';
import { invalidateReviewQueries } from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { Dialog } from '../../../shared/ui/Dialog';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { IconChevronDown, IconChevronRight } from '../../../shared/ui/icons';
import { getRollbackReverseMeta } from '../model/mergeFormatters';
import {
  buildDomainNameMap,
  formatDefinitionKindLabel,
  formatFieldPointerLabel,
  formatReviewFieldValue,
} from '../model/reviewFormatters';
import styles from './RollbackReleaseDialog.module.css';

export interface RollbackReleaseDialogProps {
  open: boolean;
  detail: ReleaseDetail;
  onOpenChange: (open: boolean) => void;
  onCreated: (receipt: MergeReceipt) => void;
}

/** 渲染历史发布回退预览确认：仅基于真实直接差异预览反向改动，明确说明只建草稿、不立即生效。 */
export function RollbackReleaseDialog({
  open,
  detail,
  onOpenChange,
  onCreated,
}: RollbackReleaseDialogProps): ReactElement | null {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const location = useLocation();
  const rollbackIdem = useIdempotentKey();

  const { scopeKey, isScopeCurrent } = activeChange;
  const domainNameMap = useMemo(() => buildDomainNameMap(session.domains), [session.domains]);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<{
    message: string;
    requestId: string | null;
    retryable: boolean;
  } | null>(null);
  const [expandedItemIds, setExpandedItemIds] = useState<Set<string>>(() => new Set());
  const [indirectExpanded, setIndirectExpanded] = useState(false);

  const isMountedRef = useRef(true);
  const routeSnapshot = `${location.key}|${location.pathname}|${location.search}|${scopeKey}|r${detail.record.release}`;
  const liveRouteSnapshotRef = useRef(routeSnapshot);
  const openRouteRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    liveRouteSnapshotRef.current = routeSnapshot;
  }, [routeSnapshot]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      openRouteRef.current = null;
      setIsSubmitting(false);
      setError(null);
      setExpandedItemIds(new Set());
      setIndirectExpanded(false);
      rollbackIdem.resetKey();
      return;
    }
    if (openRouteRef.current === null) {
      openRouteRef.current = routeSnapshot;
      return;
    }
    if (openRouteRef.current !== routeSnapshot) {
      openRouteRef.current = null;
      setIsSubmitting(false);
      onOpenChange(false);
    }
  }, [onOpenChange, open, rollbackIdem, routeSnapshot]);

  const directItems = useMemo(
    () => detail.items.filter((item) => item.direct),
    [detail.items],
  );
  const indirectItems = useMemo(
    () => detail.items.filter((item) => !item.direct),
    [detail.items],
  );

  if (!open) {
    return null;
  }

  function toggleItemFields(stableId: string): void {
    setExpandedItemIds((prev) => {
      const next = new Set(prev);
      if (next.has(stableId)) {
        next.delete(stableId);
      } else {
        next.add(stableId);
      }
      return next;
    });
  }

  async function handleConfirmRollback(): Promise<void> {
    if (isSubmitting) {
      return;
    }
    const capturedScopeKey = scopeKey;
    const capturedQueryScope = workspace.queryScope;
    const capturedRouteSnapshot = routeSnapshot;
    const targetRelease = detail.record.release;

    const idemKey = rollbackIdem.resolveKey(`rollback|${targetRelease}`);

    setIsSubmitting(true);
    setError(null);

    try {
      const receipt = await rollbackRelease(requestClient, targetRelease, {
        idempotencyKey: idemKey,
      });

      // 回退仅创建草稿，绝不推进平台当前发布号，仅刷新改动单列表与摘要
      void invalidateReviewQueries(queryClient, capturedQueryScope, {
        changeId: receipt.id,
        includeList: true,
        includeDetail: true,
        includeSummary: true,
        includePendingTasks: false,
        includeImpact: false,
        includeSubmission: false,
        includeChangeTasks: false,
      });

      if (
        !isMountedRef.current ||
        !isScopeCurrent(capturedScopeKey) ||
        liveRouteSnapshotRef.current !== capturedRouteSnapshot ||
        openRouteRef.current !== capturedRouteSnapshot
      ) {
        return;
      }

      rollbackIdem.resetKey();
      onOpenChange(false);
      onCreated(receipt);
    } catch (caught: unknown) {
      if (shouldIgnoreWriteError(caught)) {
        return;
      }
      if (
        !isMountedRef.current ||
        !isScopeCurrent(capturedScopeKey) ||
        liveRouteSnapshotRef.current !== capturedRouteSnapshot ||
        openRouteRef.current !== capturedRouteSnapshot
      ) {
        return;
      }

      if (caught instanceof ApiProblemError) {
        const { status, detail: problemDetail, title, requestId } = caught.problem;
        const message = problemDetail || title;
        if (status === 403 || status === 404 || status === 409 || status === 400 || status === 422) {
          rollbackIdem.resetKey();
          setError({
            message:
              message ||
              (status === 403
                ? '你缺少该次发布所涉定义的编辑权，无法创建回退草稿。'
                : '当前无法为这次发布创建回退草稿。'),
            requestId,
            retryable: false,
          });
          return;
        }
        setError({
          message: '未收到创建结果，请点击重试确认。',
          requestId,
          retryable: true,
        });
        return;
      }

      const uiError = toUiError(caught, '未收到创建结果，请点击重试确认。');
      setError({
        message: '未收到创建结果，请点击重试确认。',
        requestId: uiError.requestId,
        retryable: true,
      });
    } finally {
      if (isMountedRef.current) {
        setIsSubmitting(false);
      }
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isSubmitting) {
          onOpenChange(false);
        }
      }}
      title={`回退发布 ${detail.record.release}`}
      size="md"
      closeLabel="关闭回退确认"
      footer={
        <div className={styles.footer}>
          <Button
            kind="secondary"
            disabled={isSubmitting}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            kind="primary"
            loading={isSubmitting}
            data-testid="confirm-rollback-release"
            onClick={() => {
              void handleConfirmRollback();
            }}
          >
            {isSubmitting
              ? '正在创建回退草稿…'
              : error?.retryable
                ? '重试创建'
                : '创建回退草稿'}
          </Button>
        </div>
      }
    >
      <div className={styles.body} data-testid="rollback-preview-body">
        <div className={styles.targetTitle}>{detail.record.title}</div>

        <div className={styles.section}>
          <div className={styles.sectionHeading}>
            预计反转的直接改动（{directItems.length} 项）
          </div>

          {directItems.length === 0 ? (
            <div className={styles.emptyDirect}>当前权限下没有可展示的直接改动项。</div>
          ) : (
            <ul className={styles.itemList} data-testid="rollback-direct-items">
              {directItems.map((item) => {
                const kindLabel = formatDefinitionKindLabel(item.kind);
                const reverseMeta = getRollbackReverseMeta(item.difference);
                const hasFields = item.fields.length > 0;
                const isExpanded = expandedItemIds.has(item.stableId);

                return (
                  <li key={item.stableId} className={styles.itemRow} data-testid="rollback-direct-item">
                    <div className={styles.itemMain}>
                      <div className={styles.itemIdentity}>
                        <span className={styles.kindBadge}>{kindLabel}</span>
                        <span className={styles.itemName}>{item.name || kindLabel}</span>
                        <span
                          className={cx(
                            styles.reverseBadge,
                            reverseMeta.kind === 'added' && styles.reverseAdded,
                            reverseMeta.kind === 'removed' && styles.reverseRemoved,
                            reverseMeta.kind === 'changed' && styles.reverseChanged,
                          )}
                        >
                          <span aria-hidden="true">{reverseMeta.symbol}</span>
                          <span>{reverseMeta.label}</span>
                        </span>
                      </div>

                      {hasFields && (
                        <button
                          type="button"
                          className={styles.fieldsToggle}
                          aria-expanded={isExpanded}
                          onClick={() => toggleItemFields(item.stableId)}
                        >
                          {isExpanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                          <span>字段（{item.fields.length}）</span>
                        </button>
                      )}
                    </div>

                    {hasFields && isExpanded && (
                      <div className={styles.fieldsWrap}>
                        <table className={styles.fieldsTable}>
                          <thead>
                            <tr>
                              <th scope="col">字段</th>
                              <th scope="col">发布时</th>
                              <th scope="col">发布前</th>
                            </tr>
                          </thead>
                          <tbody>
                            {item.fields.map((field, idx) => (
                              <tr key={`${field.pointer}-${idx}`}>
                                <td className={styles.fieldCol}>
                                  {formatFieldPointerLabel(field.pointer)}
                                </td>
                                <td className={styles.beforeCol}>
                                  {item.difference === 'removed'
                                    ? '已移除'
                                    : formatReviewFieldValue(
                                        field.after,
                                        field.pointer,
                                        domainNameMap,
                                      )}
                                </td>
                                <td className={styles.afterCol}>
                                  {item.difference === 'created'
                                    ? '无'
                                    : formatReviewFieldValue(
                                        field.before,
                                        field.pointer,
                                        domainNameMap,
                                      )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {indirectItems.length > 0 && (
          <div className={styles.indirectSection} data-testid="rollback-indirect-note">
            <button
              type="button"
              className={styles.indirectToggle}
              aria-expanded={indirectExpanded}
              onClick={() => setIndirectExpanded((prev) => !prev)}
            >
              {indirectExpanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              <span>
                原发布另有 {indirectItems.length} 项间接影响（新草稿的实际影响将在创建后按当前发布重新计算）
              </span>
            </button>
            {indirectExpanded && (
              <ul className={styles.indirectList}>
                {indirectItems.map((item) => {
                  const kindLabel = formatDefinitionKindLabel(item.kind);
                  return (
                    <li key={item.stableId} className={styles.indirectItem}>
                      <span className={styles.kindBadge}>{kindLabel}</span>
                      <span>{item.name || kindLabel}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        <p className={styles.consequence}>回退草稿需重新检查、审批和发布。</p>

        {error && (
          <ErrorNotice
            message={error.message}
            requestId={error.requestId ?? undefined}
          />
        )}
      </div>
    </Dialog>
  );
}
