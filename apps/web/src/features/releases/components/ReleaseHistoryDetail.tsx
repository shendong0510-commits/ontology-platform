// 单次发布只读详情页：展示授权裁剪后的生效差异、提交人、发布人、审批依据、检查与重查证据及影响范围。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { shouldIgnoreReadError, toUiError } from '../../../shared/api/accessApi';
import {
  formatChangeTimestamp,
  formatReleaseLabel,
  resolveDomainName,
} from '../../../shared/api/changes';
import { getCheckRun } from '../../../shared/api/checkRuns';
import {
  buildReleaseDetailQueryKey,
  getRelease,
  type MergeReceipt,
  type ReleaseDetail,
  type ReleaseDifference,
} from '../../../shared/api/releases';
import { ApiProblemError } from '../../../shared/api/requests';
import {
  type ApprovalTask,
  buildCheckRunQueryKey,
  buildHealthRunHref,
  type HealthReport,
} from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconExternalLink,
} from '../../../shared/ui/icons';
import { StatusDot } from '../../../shared/ui/StatusDot';
import { useToast } from '../../../shared/ui/Toast';
import { formatVerificationCheckLabel } from '../model/releaseFormatters';
import {
  buildDomainNameMap,
  formatDefinitionKindLabel,
  getApprovalTaskStatusMeta,
  getCheckRunStateMeta,
  getSubmissionDifferenceMeta,
} from '../model/reviewFormatters';
import { ReviewChanges } from '../../../shared/reviews/ReviewChanges';
import { ChangeImpactPanel } from './ChangeImpactPanel';
import { RollbackReleaseDialog } from './RollbackReleaseDialog';
import styles from './ReleaseHistoryDetail.module.css';

export interface ReleaseHistoryDetailProps {
  release: number;
  onBackToList: () => void;
  /** 回退创建反向草稿后跳转到该反向单（含冲突批次时直接进入冲突处理），绝不串改工作区其他草稿。 */
  onOpenRollbackDraft?: (receipt: MergeReceipt) => void;
}

interface ReleaseDiffGroup {
  stableId: string;
  item?: ReleaseDifference;
  fallbackResource?: {
    stableId: string;
    name: string;
    kind: string;
    domainId: string;
  };
  tasks: ApprovalTask[];
}

/** 渲染单次正式发布的历史回读页：纯只读，检查报告链接严格绑定该发布所属改动单而非用户当前草稿。 */
export function ReleaseHistoryDetail({
  release,
  onBackToList,
  onOpenRollbackDraft,
}: ReleaseHistoryDetailProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const navigate = useNavigate();
  const { show } = useToast();

  const [checksExpanded, setChecksExpanded] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setChecksExpanded(false);
    setCopiedLink(false);
    setRollbackOpen(false);
  }, [release, activeChange.scopeKey]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const validRelease = Number.isSafeInteger(release) && release >= 1;

  const detailQuery = useQuery<ReleaseDetail>({
    queryKey: buildReleaseDetailQueryKey(
      workspace.queryScope,
      release,
      activeChange.domainScope,
    ),
    enabled: validRelease,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) => getRelease(requestClient, release, signal),
  });

  const detail = detailQuery.data ?? null;
  const effectiveRunId = detail?.verification.runId ?? null;
  const releaseChangeId = detail?.record.changeId ?? null;

  const checkRunQuery = useQuery<HealthReport>({
    queryKey: buildCheckRunQueryKey(
      workspace.queryScope,
      effectiveRunId ?? '',
      releaseChangeId ?? '',
      activeChange.domainScope,
    ),
    enabled: Boolean(effectiveRunId && releaseChangeId),
    staleTime: 0,
    queryFn: ({ signal }) => getCheckRun(requestClient, effectiveRunId as string, signal),
  });

  const domainNameMap = useMemo(() => buildDomainNameMap(session.domains), [session.domains]);

  const resourceNameById = useMemo(() => {
    const map = new Map<string, string>();
    if (!detail) {
      return map;
    }
    for (const item of detail.items) {
      if (item.name?.trim()) {
        map.set(item.stableId, item.name.trim());
      }
    }
    for (const def of detail.impact.definitions) {
      if (def.name?.trim() && !map.has(def.stableId)) {
        map.set(def.stableId, def.name.trim());
      }
    }
    return map;
  }, [detail]);

  const diffGroups = useMemo<ReleaseDiffGroup[]>(() => {
    if (!detail) {
      return [];
    }
    const tasksByStableId = new Map<string, ApprovalTask[]>();
    for (const task of detail.tasks) {
      const existing = tasksByStableId.get(task.stableId);
      if (existing) {
        existing.push(task);
      } else {
        tasksByStableId.set(task.stableId, [task]);
      }
    }

    const impactDefById = new Map(
      detail.impact.definitions.map((def) => [def.stableId, def] as const),
    );
    const seenIds = new Set<string>();
    const groups: ReleaseDiffGroup[] = [];

    for (const item of detail.items) {
      seenIds.add(item.stableId);
      groups.push({
        stableId: item.stableId,
        item,
        tasks: tasksByStableId.get(item.stableId) ?? [],
      });
    }

    for (const [stableId, tasks] of tasksByStableId.entries()) {
      if (seenIds.has(stableId)) {
        continue;
      }
      const impactDef = impactDefById.get(stableId);
      groups.push({
        stableId,
        fallbackResource: {
          stableId,
          name: impactDef?.name ?? '',
          kind: impactDef?.kind ?? '',
          domainId: impactDef?.domainId ?? tasks[0]?.domainId ?? '',
        },
        tasks,
      });
    }

    return groups;
  }, [detail]);

  if (!validRelease) {
    return (
      <div className={styles.root} data-testid="release-history-detail">
        <div className={styles.titleMain}>
          <Button size="sm" kind="ghost" data-testid="release-back-to-list" onClick={onBackToList}>
            ← 返回
          </Button>
        </div>
        <ErrorNotice
          message="发布号无效，正式发布从发布 1 开始。"
          action={
            <Button size="sm" kind="secondary" onClick={onBackToList}>
              返回发布记录
            </Button>
          }
        />
      </div>
    );
  }

  if (detailQuery.isPending) {
    return (
      <div className={styles.root} data-testid="release-history-detail">
        <div className={styles.titleMain}>
          <Button size="sm" kind="ghost" data-testid="release-back-to-list" onClick={onBackToList}>
            ← 返回
          </Button>
        </div>
        <div role="status" className={styles.loadingBlock}>
          正在加载发布 {release} 详情…
        </div>
      </div>
    );
  }

  const visibleError =
    detailQuery.error && !shouldIgnoreReadError(detailQuery.error)
      ? toUiError(detailQuery.error, '读取发布详情失败，请重试。')
      : null;
  const isNotFound =
    detailQuery.error instanceof ApiProblemError && detailQuery.error.problem.status === 404;

  if (visibleError || !detail) {
    return (
      <div className={styles.root} data-testid="release-history-detail">
        <div className={styles.titleMain}>
          <Button size="sm" kind="ghost" data-testid="release-back-to-list" onClick={onBackToList}>
            ← 返回
          </Button>
        </div>
        <ErrorNotice
          message={
            isNotFound
              ? '未找到这次发布记录，或你当前无权查看。'
              : (visibleError?.message ?? '无法读取这次发布记录。')
          }
          requestId={visibleError?.requestId ?? undefined}
          action={
            <div className={styles.inlineActions}>
              {!isNotFound && (
                <Button
                  size="sm"
                  kind="secondary"
                  onClick={() => {
                    void detailQuery.refetch();
                  }}
                >
                  重试
                </Button>
              )}
              <Button size="sm" kind="ghost" onClick={onBackToList}>
                返回发布记录
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const { record, verification } = detail;
  // 按基础规格，按号详情响应头 X-Release 是所请求的历史版而非平台最新，当前发布严格依据会话层的最新 currentRelease
  const isCurrentRelease =
    sessionState.currentRelease !== null && sessionState.currentRelease === record.release;

  const approvedTaskCount = detail.tasks.filter(
    (task) => task.status === 'approved' || task.status === 'reused',
  ).length;
  const approvalSummary =
    verification.approvalMode === 'direct'
      ? '管理员直接批准'
      : detail.tasks.length > 0
        ? `已通过 ${approvedTaskCount}/${detail.tasks.length} 项审批`
        : '按审批通过';

  const mainReportHref = verification.runId
    ? buildHealthRunHref(verification.runId, record.changeId, workspace.selectedDomainValue)
    : null;
  const originalSubmissionReportHref =
    verification.rechecked &&
    verification.submissionRunId &&
    verification.submissionRunId !== verification.runId
      ? buildHealthRunHref(
          verification.submissionRunId,
          record.changeId,
          workspace.selectedDomainValue,
        )
      : null;

  const checkRun = checkRunQuery.data?.run ?? null;
  const checkRunMeta = checkRun ? getCheckRunStateMeta(checkRun.state) : null;
  const checkCounts = checkRunQuery.data?.counts ?? null;

  async function handleCopyLink(): Promise<void> {
    const shareUrl = `${window.location.origin}/releases?tab=history&release=${record.release}`;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(shareUrl);
        setCopiedLink(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedLink(false);
        }, 2000);
        show({ title: `已复制发布 ${record.release} 链接`, tone: 'ok' });
        return;
      }
      show({ title: '浏览器未开放剪贴板权限，请从地址栏复制链接', tone: 'info' });
    } catch {
      show({ title: '复制链接失败，请从地址栏复制', tone: 'info' });
    }
  }

  return (
    <div className={styles.root} data-testid="release-history-detail">
      <header className={styles.headerBlock}>
        <div className={styles.titleRow}>
          <div className={styles.titleMain}>
            <Button
              size="sm"
              kind="ghost"
              data-testid="release-back-to-list"
              onClick={onBackToList}
            >
              ← 返回
            </Button>
            <h2 className={styles.title} data-testid="release-detail-title">
              <span className={styles.mono}>发布 {record.release}</span>
              <span className={styles.titleSep} aria-hidden="true">
                ·
              </span>
              <span>{record.title}</span>
            </h2>
            {isCurrentRelease && <StatusDot tone="ok" label="当前发布" />}
          </div>

          <div className={styles.headerActions}>
            {isCurrentRelease && (
              <Button
                size="sm"
                kind="primary"
                data-testid="release-open-explore-link"
                onClick={() => {
                  const query = new URLSearchParams();
                  if (workspace.selectedDomainValue) {
                    query.set('domain', workspace.selectedDomainValue);
                  }
                  const suffix = query.toString();
                  void navigate(suffix ? `/explore?${suffix}` : '/explore');
                }}
              >
                去对象浏览
              </Button>
            )}
            {detail.canRollback === true && (
              <Button
                size="sm"
                kind="secondary"
                data-testid="release-rollback-button"
                onClick={() => setRollbackOpen(true)}
              >
                回退
              </Button>
            )}
            <Button
              size="sm"
              kind="secondary"
              icon={copiedLink ? IconCheck : IconCopy}
              data-testid="release-copy-link-button"
              onClick={() => {
                void handleCopyLink();
              }}
            >
              {copiedLink ? '已复制链接' : '复制链接'}
            </Button>
          </div>
        </div>

        <div className={styles.metaLine}>
          <span>提交人：{record.submittedByName}</span>
          <span>发布人：{record.publishedByName}</span>
          <span className={styles.mono}>
            发布于 {formatChangeTimestamp(record.publishedAt, session.settings.businessTimezone)}
          </span>
          <span className={styles.mono}>
            来源：第 {record.version} 版（
            {verification.baseRelease > 0
              ? `基于${formatReleaseLabel(verification.baseRelease)}`
              : formatReleaseLabel(verification.baseRelease)}
            ）
          </span>
          {verification.previousRelease >= 1 &&
            verification.previousRelease !== verification.baseRelease && (
              <span className={styles.mono}>
                相对发布 {verification.previousRelease}
              </span>
            )}
          <span data-testid="release-approval-basis">审批依据：{approvalSummary}</span>
        </div>

        {detail.directReason && (
          <div className={styles.directReasonLine} data-testid="release-direct-reason">
            <span className={styles.directReasonLabel}>直接发布理由：</span>
            <span>{detail.directReason}</span>
          </div>
        )}

        <div className={styles.verificationStrip} data-testid="release-verification-evidence">
          <div className={styles.verificationMain}>
            <span className={styles.verificationMode}>
              {verification.rechecked ? '采用发布重查' : '采用送审检查'}
            </span>
            {checkRunMeta && (
              <StatusDot tone={checkRunMeta.tone} label={checkRunMeta.label} />
            )}
            {checkCounts && (
              <span className={styles.mono}>
                阻断 {checkCounts.blocking} · 提醒 {checkCounts.warning}
                {checkCounts.snoozed > 0 ? ` · 暂缓 ${checkCounts.snoozed}` : ''}
              </span>
            )}
            {mainReportHref && (
              <Link
                to={mainReportHref}
                className={styles.reportLink}
                data-testid={
                  verification.rechecked
                    ? 'release-recheck-report-link'
                    : 'release-check-report-link'
                }
              >
                <span>{verification.rechecked ? '发布重查报告' : '检查报告'}</span>
                <IconExternalLink size={14} />
              </Link>
            )}
            {originalSubmissionReportHref && (
              <Link
                to={originalSubmissionReportHref}
                className={styles.reportLink}
                data-testid="release-submission-report-link"
              >
                <span>原送审检查报告</span>
                <IconExternalLink size={14} />
              </Link>
            )}
          </div>

          {verification.checks.length > 0 && (
            <button
              type="button"
              className={styles.checksToggle}
              aria-expanded={checksExpanded}
              data-testid="release-checks-toggle"
              onClick={() => setChecksExpanded((prev) => !prev)}
            >
              {checksExpanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              <span>发布核对（{verification.checks.length} 项）</span>
            </button>
          )}
        </div>

        {checksExpanded && verification.checks.length > 0 && (
          <ul className={styles.checksList} data-testid="release-checks-list">
            {verification.checks.map((checkKey) => (
              <li key={checkKey} className={styles.checkChip}>
                {formatVerificationCheckLabel(checkKey)}
              </li>
            ))}
          </ul>
        )}
      </header>

      <div className={styles.contentStack}>
        <section
          className={styles.diffSection}
          aria-label="生效变更"
          data-testid="release-diff-section"
        >
          <h3 className={styles.sectionHeading}>生效变更</h3>

          {diffGroups.length === 0 ? (
            <EmptyState message="当前权限下没有可查看的生效变更明细。" />
          ) : (
            <div className={styles.blockList}>
              {diffGroups.map((group) => {
                const { item, fallbackResource, tasks } = group;
                const kind = item?.kind ?? fallbackResource?.kind ?? '';
                const kindLabel = formatDefinitionKindLabel(kind);
                const resourceName = (item?.name ?? fallbackResource?.name ?? '').trim() || kindLabel;
                const domainId = item?.domainId ?? fallbackResource?.domainId ?? '';
                const domainName = domainId ? resolveDomainName(session.domains, domainId) : null;
                const diffMeta = item ? getSubmissionDifferenceMeta(item.difference) : null;
                const showHeaderDomain =
                  Boolean(domainName) &&
                  (tasks.length !== 1 || tasks[0]?.domainId !== domainId);

                return (
                  <article
                    key={group.stableId}
                    className={styles.block}
                    data-testid="release-diff-block"
                    data-stable-id={group.stableId}
                  >
                    <header className={styles.blockHeader}>
                      <div className={styles.blockTitleRow}>
                        <span className={styles.kindBadge}>{kindLabel}</span>
                        <h4 className={styles.blockName}>{resourceName}</h4>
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
                        {item && !item.direct && (
                          <span className={styles.indirectBadge}>间接影响</span>
                        )}
                      </div>
                      {showHeaderDomain && (
                        <span className={styles.domainText}>所属分组：{domainName}</span>
                      )}
                    </header>

                    {item ? (
                      item.fields.length > 0 ? (
                        <ReviewChanges
                          item={item}
                          domains={domainNameMap}
                          resources={resourceNameById}
                          isPublic={session.domains.find((domain) => domain.id === domainId)?.isPublic}
                        />
                      ) : (
                        <div className={styles.noFieldsNote}>
                          {item.difference === 'removed'
                            ? '整项定义已移除。'
                            : '无逐字段差异明细。'}
                        </div>
                      )
                    ) : (
                      <div className={styles.noFieldsNote}>
                        因关联共享定义或引用变化进入本次审批。
                      </div>
                    )}

                    {tasks.length > 0 && (
                      <div className={styles.taskList} aria-label={`${resourceName} 审批记录`}>
                        {tasks.map((task) => {
                          const statusMeta = getApprovalTaskStatusMeta(task.status);
                          const actorParts: string[] = [];
                          if (task.status === 'reused' && task.decidedByName) {
                            actorParts.push(`原批准人 ${task.decidedByName}`);
                          } else if (task.decidedByName) {
                            actorParts.push(task.decidedByName);
                          }
                          if (task.decidedAt) {
                            actorParts.push(
                              formatChangeTimestamp(
                                task.decidedAt,
                                session.settings.businessTimezone,
                              ),
                            );
                          }

                          return (
                            <div
                              key={task.id}
                              className={styles.taskRow}
                              data-testid="release-approval-task-row"
                            >
                              <div className={styles.taskHeader}>
                                <div className={styles.taskMeta}>
                                  <span className={styles.taskDomain}>
                                    责任分组：{task.domainName}
                                  </span>
                                  <StatusDot tone={statusMeta.tone} label={statusMeta.label} />
                                  {task.adminReview && (
                                    <span className={styles.adminBadge}>管理员代审</span>
                                  )}
                                </div>
                                {actorParts.length > 0 && (
                                  <span className={styles.taskActor}>{actorParts.join(' · ')}</span>
                                )}
                              </div>

                              {task.comment && (
                                <div className={styles.commentQuote}>
                                  <span className={styles.commentLabel}>审批意见：</span>
                                  <span>{task.comment}</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>

        <ChangeImpactPanel impact={detail.impact} heading="影响范围" />
      </div>

      {detail.canRollback === true && (
        <RollbackReleaseDialog
          open={rollbackOpen}
          detail={detail}
          onOpenChange={setRollbackOpen}
          onCreated={(receipt) => {
            if (onOpenRollbackDraft) {
              onOpenRollbackDraft(receipt);
              return;
            }
            const query = new URLSearchParams();
            query.set('review', receipt.id);
            if (receipt.mergeBatchId) {
              query.set('merge', receipt.mergeBatchId);
            }
            void navigate(workspace.buildPathWithDomain(`/releases?${query.toString()}`));
          }}
        />
      )}
    </div>
  );
}
