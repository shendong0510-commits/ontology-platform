// 单项资源差异与审批任务区块：纯新增资源用字段/值两列、合并等价变化标记、去重复状态文案、仅在非首块时温和定位。
import { useQueryClient } from '@tanstack/react-query';
import {
  type ReactElement,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  shouldIgnoreWriteError,
  toUiError,
  useIdempotentKey,
} from '../../../shared/api/accessApi';
import {
  type ChangeStatus,
  formatChangeTimestamp,
  resolveDomainName,
} from '../../../shared/api/changes';
import { ApiProblemError } from '../../../shared/api/requests';
import {
  type ApprovalTask,
  approveReviewTask,
  invalidateReviewQueries,
  rejectReviewTask,
  type SubmissionItem,
} from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { Textarea } from '../../../shared/ui/Input';
import { StatusDot } from '../../../shared/ui/StatusDot';
import { useToast } from '../../../shared/ui/Toast';
import {
  getTaskCommentDraft,
  setTaskCommentDraft,
  syncReviewDraftAuthScope,
} from '../model/reviewDraftStore';
import {
  buildDomainNameMap,
  formatDefinitionKindLabel,
  formatSincePreviousTags,
  getApprovalTaskStatusMeta,
  getSubmissionDifferenceMeta,
} from '../model/reviewFormatters';
import { ReviewChanges } from '../../../shared/reviews/ReviewChanges';
import styles from './ResourceReviewBlock.module.css';

export interface ResourceReviewBlockProps {
  changeId: string;
  changeStatus: ChangeStatus;
  version: number;
  /** 历史送审版或非审批中状态强制只读，绝不允许发起批准或驳回。 */
  isHistoricalVersion: boolean;
  /** 资源差异项；间接受影响资源可为空并由 fallbackResource 提供名称与种类。 */
  item?: SubmissionItem;
  fallbackResource?: {
    stableId: string;
    name: string;
    kind: string;
    domainId: string;
  };
  tasks: readonly ApprovalTask[];
  highlightedTaskId?: string | null;
  /** 仅非首项资源的高亮任务才自动滚动定位，避免把页面抬头、单名和返回入口顶出视口。 */
  allowScrollToHighlighted?: boolean;
  /** 可见资源名称索引，供停用替代项等引用字段显示名称而非内部编号。 */
  resourceNameById?: ReadonlyMap<string, string>;
  onDecisionCompleted: () => void;
}

interface TaskDecisionRowProps {
  changeId: string;
  changeStatus: ChangeStatus;
  version: number;
  isHistoricalVersion: boolean;
  task: ApprovalTask;
  isHighlighted: boolean;
  shouldAutoScroll: boolean;
  onDecisionCompleted: () => void;
}

/** 渲染单条资源级审批任务：去重复状态与人名，正常态仅保留“审批意见”标签与就地批准/驳回。 */
function TaskDecisionRow({
  changeId,
  changeStatus,
  version,
  isHistoricalVersion,
  task,
  isHighlighted,
  shouldAutoScroll,
  onDecisionCompleted,
}: TaskDecisionRowProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const { show } = useToast();
  const approveIdem = useIdempotentKey();
  const rejectIdem = useIdempotentKey();

  const { scopeKey, isScopeCurrent } = activeChange;
  syncReviewDraftAuthScope(session.member.id, session.authzGeneration);

  const [comment, setCommentState] = useState<string>(() =>
    getTaskCommentDraft(scopeKey, changeId, version, task.id),
  );
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [confirmingReject, setConfirmingReject] = useState(false);
  const [submittingAction, setSubmittingAction] = useState<'approve' | 'reject' | null>(null);
  const [staleBlocked, setStaleBlocked] = useState(false);
  const [decisionError, setDecisionError] = useState<{
    message: string;
    requestId: string | null;
    needsRefresh: boolean;
  } | null>(null);

  const rowRef = useRef<HTMLDivElement | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement | null>(null);
  const isMountedRef = useRef(true);
  const latestTargetRef = useRef(`${scopeKey}|${changeId}|v${version}|${task.id}`);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    latestTargetRef.current = `${scopeKey}|${changeId}|v${version}|${task.id}`;
  }, [changeId, scopeKey, task.id, version]);

  useEffect(() => {
    if (isHighlighted && shouldAutoScroll && rowRef.current) {
      rowRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [isHighlighted, shouldAutoScroll]);

  const canAct =
    !isHistoricalVersion &&
    changeStatus === 'in_review' &&
    task.status === 'pending' &&
    task.canDecide &&
    !staleBlocked;

  const statusMeta = getApprovalTaskStatusMeta(task.status);

  function handleCommentChange(nextValue: string): void {
    setCommentState(nextValue);
    setTaskCommentDraft(scopeKey, changeId, version, task.id, nextValue);
    if (commentError) {
      setCommentError(null);
    }
    if (decisionError) {
      setDecisionError(null);
    }
  }

  async function executeDecision(action: 'approve' | 'reject'): Promise<void> {
    if (!canAct || submittingAction !== null) {
      return;
    }

    const trimmedComment = comment.trim();
    if (action === 'reject' && !trimmedComment) {
      setCommentError('请填写驳回原因，便于作者修改。');
      setConfirmingReject(false);
      commentInputRef.current?.focus();
      return;
    }

    const capturedScopeKey = scopeKey;
    const capturedTarget = `${scopeKey}|${changeId}|v${version}|${task.id}`;
    const capturedQueryScope = workspace.queryScope;
    const capturedTaskId = task.id;
    const capturedChangeId = changeId;
    const capturedVersion = version;

    const idemKey =
      action === 'approve'
        ? approveIdem.resolveKey(`approve|${capturedTaskId}|${trimmedComment}`)
        : rejectIdem.resolveKey(`reject|${capturedTaskId}|${trimmedComment}`);

    setSubmittingAction(action);
    setCommentError(null);
    setDecisionError(null);

    try {
      if (action === 'approve') {
        await approveReviewTask(
          requestClient,
          capturedTaskId,
          trimmedComment ? { comment: trimmedComment } : {},
          { idempotencyKey: idemKey },
        );
        approveIdem.resetKey();
      } else {
        await rejectReviewTask(
          requestClient,
          capturedTaskId,
          { comment: trimmedComment },
          { idempotencyKey: idemKey },
        );
        rejectIdem.resetKey();
      }

      setTaskCommentDraft(capturedScopeKey, capturedChangeId, capturedVersion, capturedTaskId, '');

      void invalidateReviewQueries(queryClient, capturedQueryScope, {
        changeId: capturedChangeId,
      });
      if (activeChange.requestedChangeId === capturedChangeId) {
        void activeChange.refresh();
      }

      if (
        !isMountedRef.current ||
        latestTargetRef.current !== capturedTarget ||
        !isScopeCurrent(capturedScopeKey)
      ) {
        return;
      }

      setCommentState('');
      setConfirmingReject(false);
      show({
        title: action === 'approve' ? `已批准「${task.domainName}」` : `已驳回「${task.domainName}」`,
        tone: action === 'approve' ? 'ok' : 'info',
      });
      onDecisionCompleted();
    } catch (caught: unknown) {
      if (shouldIgnoreWriteError(caught)) {
        return;
      }
      if (
        !isMountedRef.current ||
        latestTargetRef.current !== capturedTarget ||
        !isScopeCurrent(capturedScopeKey)
      ) {
        return;
      }

      if (caught instanceof ApiProblemError) {
        const status = caught.problem.status;
        if (status === 403 || status === 409 || status === 404) {
          setStaleBlocked(true);
          setConfirmingReject(false);
          void invalidateReviewQueries(queryClient, capturedQueryScope, {
            changeId: capturedChangeId,
          });
          setDecisionError({
            message:
              caught.problem.detail ||
              '该审批任务状态或你的审批资格已变更，本次操作未生效。',
            requestId: caught.problem.requestId,
            needsRefresh: true,
          });
          onDecisionCompleted();
          return;
        }
      }

      const uiError = toUiError(
        caught,
        action === 'approve' ? '批准任务失败，请重试。' : '驳回任务失败，请重试。',
      );
      if (uiError.fieldErrors.comment) {
        setCommentError(uiError.fieldErrors.comment);
      }
      setDecisionError({
        message: uiError.message,
        requestId: uiError.requestId,
        needsRefresh: false,
      });
    } finally {
      if (isMountedRef.current && latestTargetRef.current === capturedTarget) {
        setSubmittingAction(null);
      }
    }
  }

  let actorSummary: string | null = null;
  if (task.status === 'pending') {
    if (!canAct) {
      if (task.reviewerName) {
        actorSummary = task.adminReview ? `${task.reviewerName}（管理员代审）` : task.reviewerName;
      } else {
        actorSummary = task.adminReview ? '企业管理员' : '分组负责人';
      }
    }
  } else if (task.status === 'reused') {
    const parts: string[] = [];
    if (task.decidedByName) {
      parts.push(`原批准人 ${task.decidedByName}`);
    }
    if (task.decidedAt) {
      parts.push(formatChangeTimestamp(task.decidedAt, session.settings.businessTimezone));
    }
    actorSummary = parts.length > 0 ? parts.join(' · ') : null;
  } else if (task.status === 'approved' || task.status === 'rejected') {
    const parts: string[] = [];
    if (task.decidedByName) {
      parts.push(task.decidedByName);
    }
    if (task.decidedAt) {
      parts.push(formatChangeTimestamp(task.decidedAt, session.settings.businessTimezone));
    }
    actorSummary = parts.length > 0 ? parts.join(' · ') : null;
  }

  return (
    <div
      ref={rowRef}
      data-testid="review-task-row"
      data-task-id={task.id}
      data-task-status={task.status}
      data-can-decide={task.canDecide ? 'true' : 'false'}
      className={cx(
        styles.taskRow,
        isHighlighted && styles.taskRowHighlighted,
        task.status === 'rejected' && styles.taskRowRejected,
      )}
    >
      <div className={styles.taskHeader}>
        <div className={styles.taskMeta}>
          <span className={styles.taskDomain}>责任分组：{task.domainName}</span>
          {!canAct && <StatusDot tone={statusMeta.tone} label={statusMeta.label} />}
          {task.adminReview && (canAct || task.status !== 'pending') && (
            <span className={styles.adminBadge}>管理员代审</span>
          )}
        </div>
        {actorSummary && <span className={styles.taskActor}>{actorSummary}</span>}
      </div>

      {task.comment && (
        <div
          className={cx(
            styles.commentQuote,
            task.status === 'rejected' && styles.commentQuoteRejected,
          )}
          data-testid="review-task-comment"
        >
          <span className={styles.commentLabel}>
            {task.status === 'rejected' ? '驳回理由：' : '审批意见：'}
          </span>
          <span className={styles.commentBody}>{task.comment}</span>
        </div>
      )}

      {decisionError && (
        <ErrorNotice
          message={decisionError.message}
          requestId={decisionError.requestId ?? undefined}
          action={
            decisionError.needsRefresh ? (
              <Button size="sm" kind="secondary" onClick={onDecisionCompleted}>
                刷新审批
              </Button>
            ) : undefined
          }
        />
      )}

      {canAct && (
        <div className={styles.decisionArea} data-testid="review-task-decision-controls">
          {(commentOpen || comment || commentError) && (
            <Textarea
              ref={commentInputRef}
              name={`task-comment-${task.id}`}
              label={commentError ? '驳回原因' : '审批意见（选填）'}
              rows={2}
              disabled={submittingAction !== null}
              value={comment}
              error={commentError ?? undefined}
              onChange={(event) => handleCommentChange(event.target.value)}
            />
          )}

          {confirmingReject ? (
            <div className={styles.rejectConfirmBar} role="alert">
              <span className={styles.rejectConfirmText}>
                驳回「{task.domainName}」后，本版其余待审任务将一并撤销并退回作者。
              </span>
              <div className={styles.decisionButtons}>
                <Button
                  size="sm"
                  kind="secondary"
                  disabled={submittingAction !== null}
                  onClick={() => setConfirmingReject(false)}
                >
                  取消
                </Button>
                <Button
                  size="sm"
                  kind="danger"
                  loading={submittingAction === 'reject'}
                  data-testid="confirm-reject-task-button"
                  onClick={() => {
                    void executeDecision('reject');
                  }}
                >
                  {submittingAction === 'reject' ? '正在驳回…' : '确认驳回'}
                </Button>
              </div>
            </div>
          ) : (
            <div className={styles.decisionButtons}>
              {!comment && !commentError && (
                <Button
                  size="sm"
                  kind="ghost"
                  disabled={submittingAction !== null}
                  onClick={() => {
                    setCommentOpen(!commentOpen);
                    if (!commentOpen) requestAnimationFrame(() => commentInputRef.current?.focus());
                  }}
                >
                  {commentOpen ? '收起意见' : '添加意见'}
                </Button>
              )}
              <Button
                size="sm"
                kind="primary"
                loading={submittingAction === 'approve'}
                disabled={submittingAction !== null}
                data-testid="approve-task-button"
                onClick={() => {
                  void executeDecision('approve');
                }}
              >
                {submittingAction === 'approve' ? '正在批准…' : '批准'}
              </Button>
              <Button
                size="sm"
                kind="secondary"
                disabled={submittingAction !== null}
                data-testid="reject-task-button"
                onClick={() => {
                  if (!comment.trim()) {
                    setCommentOpen(true);
                    setCommentError('请填写驳回原因，便于作者修改。');
                    requestAnimationFrame(() => commentInputRef.current?.focus());
                    return;
                  }
                  setCommentError(null);
                  setConfirmingReject(true);
                }}
              >
                驳回
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 渲染单个资源的评审单元：纯新增资源仅展字段与值两列，混合修改区分原值/新值与增删。 */
export function ResourceReviewBlock({
  changeId,
  changeStatus,
  version,
  isHistoricalVersion,
  item,
  fallbackResource,
  tasks,
  highlightedTaskId = null,
  allowScrollToHighlighted = false,
  resourceNameById,
  onDecisionCompleted,
}: ResourceReviewBlockProps): ReactElement {
  const session = useAuthenticatedSession();
  const activeChange = useActiveChange();

  const domainNameMap = useMemo(() => buildDomainNameMap(session.domains), [session.domains]);

  const [expanded, setExpanded] = useState(() =>
    item?.difference === 'changed' || item?.kind === 'actionType' ||
    tasks.some((task) => task.id === highlightedTaskId || (task.canDecide && task.status === 'pending'))
  );
  const stableId = item?.stableId ?? fallbackResource?.stableId ?? '';
  const kind = item?.kind ?? fallbackResource?.kind ?? '';
  const kindLabel = formatDefinitionKindLabel(kind);
  const resourceName = (item?.name ?? fallbackResource?.name ?? '').trim() || kindLabel;
  const domainId = item?.domainId ?? fallbackResource?.domainId ?? '';
  const domainName = domainId ? resolveDomainName(session.domains, domainId) : null;
  const diffMeta = item ? getSubmissionDifferenceMeta(item.difference) : null;
  const mergedPreviousTags = useMemo(
    () => (item ? formatSincePreviousTags(item.changesSincePrevious) : []),
    [item],
  );

  // 仅当任务归属分组与资源所属分组不一致或有多个责任分组时，才在抬头重复标所属分组
  const showHeaderDomain =
    Boolean(domainName) &&
    (tasks.length !== 1 || tasks[0]?.domainId !== domainId);

  return (
    <article
      className={styles.block}
      data-testid="review-resource-block"
      data-stable-id={stableId}
    >
      <header className={styles.header}>
        {item && item.fields.length > 0 && (
          <button
            type="button"
            className={styles.disclosure}
            aria-expanded={expanded}
            aria-label={`${expanded ? '收起' : '展开'}${resourceName}的 ${item.fields.length} 处改动`}
            onClick={() => setExpanded(!expanded)}
          >
            {item.fields.length} 处改动
            <span aria-hidden="true">{expanded ? '⌄' : '›'}</span>
          </button>
        )}
        <div className={styles.titleRow}>
          <span className={styles.kindBadge}>{kindLabel}</span>
          <h4 className={styles.name}>{resourceName}</h4>
          {diffMeta && (
            <span
              className={cx(
                styles.diffBadge,
                diffMeta.kind === 'added' && styles.diffAdded,
                diffMeta.kind === 'removed' && styles.diffRemoved,
                diffMeta.kind === 'changed' && styles.diffChanged,
              )}
            >
              <span aria-hidden="true">{diffMeta.symbol}</span>
              <span>{diffMeta.label}</span>
            </span>
          )}
          {item?.automatic === true && (
            <span className={styles.indirectBadge} data-testid="review-automatic-link-badge">
              随对象自动停用
            </span>
          )}
          {!item && <span className={styles.indirectBadge}>关联受影响</span>}
        </div>

        {(showHeaderDomain || mergedPreviousTags.length > 0) && (
          <div className={styles.metaRow}>
            {showHeaderDomain && <span className={styles.domainText}>所属分组：{domainName}</span>}
            {mergedPreviousTags.map((label) => (
              <span key={label} className={styles.previousTag}>
                {label}
              </span>
            ))}
          </div>
        )}
      </header>

      {item ? (
        item.fields.length > 0 ? (
          <div hidden={!expanded}>
            <ReviewChanges
              item={item}
              domains={domainNameMap}
              resources={resourceNameById}
              isPublic={session.domains.find((domain) => domain.id === domainId)?.isPublic}
            />
          </div>
        ) : (
          <div className={styles.noFieldsNote}>
            {item.difference === 'removed'
              ? '整项定义已标记移除。'
              : item.difference === 'unchanged'
                ? '正文与原版本相同，因关联依赖或自动停用进入复核。'
                : '无逐字段差异明细。'}
          </div>
        )
      ) : (
        <div className={styles.noFieldsNote}>
          受引用的共享定义或关联类型变更影响，有效内容发生变化。
        </div>
      )}

      {tasks.length > 0 && (
        <div className={styles.taskList} aria-label={`${resourceName} 审批任务`}>
          {tasks.map((task, taskIdx) => (
            <TaskDecisionRow
              key={`${activeChange.scopeKey}:${changeId}:v${version}:${task.id}`}
              changeId={changeId}
              changeStatus={changeStatus}
              version={version}
              isHistoricalVersion={isHistoricalVersion}
              task={task}
              isHighlighted={highlightedTaskId === task.id}
              shouldAutoScroll={allowScrollToHighlighted || taskIdx > 0}
              onDecisionCompleted={onDecisionCompleted}
            />
          ))}
        </div>
      )}
    </article>
  );
}
