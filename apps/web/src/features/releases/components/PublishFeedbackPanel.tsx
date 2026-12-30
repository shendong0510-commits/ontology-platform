// 发布进度、重查、冲突定位与恢复反馈区：仅在发布中、重查中/通过/阻断或异常时按需显示，已发布状态由页头单一呈现。
import { type ReactElement, useMemo } from 'react';
import { Link } from 'react-router';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import type { ChangeSet } from '../../../shared/api/changes';
import {
  buildDefinitionNavigationPath,
  canEditDefinitionsForDomainId,
} from '../../../shared/api/definitions';
import { buildHealthRunHref, type ReviewSubmission } from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { IconExternalLink } from '../../../shared/ui/icons';
import { StatusDot } from '../../../shared/ui/StatusDot';
import type { UsePublishChangeFlowResult } from '../hooks/usePublishChangeFlow';
import {
  formatBlockingStepGuidance,
  formatPublishFieldErrors,
  type VisibleResourceInfo,
} from '../model/releaseFormatters';
import {
  formatDefinitionKindLabel,
  formatFieldPointerLabel,
  getCheckRunStateMeta,
} from '../model/reviewFormatters';
import styles from './PublishFeedbackPanel.module.css';

export interface PublishFeedbackPanelProps {
  change: ChangeSet;
  submission: ReviewSubmission | null;
  flow: UsePublishChangeFlowResult;
  onRequestReopen?: () => void;
  onReloadChange: () => void;
  onBackToList: () => void;
}

const MAX_INLINE_BLOCKERS = 6;

/** 按需渲染发布中状态、发布重查进度与继续入口、重查阻断清单及可恢复的发布失败定位。 */
export function PublishFeedbackPanel({
  change,
  submission,
  flow,
  onRequestReopen,
  onReloadChange,
  onBackToList,
}: PublishFeedbackPanelProps): ReactElement | null {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();

  const removedStableIds = useMemo(() => {
    const set = new Set<string>();
    if (submission) {
      for (const item of submission.items) {
        if (item.difference === 'removed') {
          set.add(item.stableId);
        }
      }
    }
    return set;
  }, [submission]);

  const resourceByStableId = useMemo(() => {
    const map = new Map<string, VisibleResourceInfo>();
    if (submission) {
      for (const item of submission.items) {
        map.set(item.stableId, { name: item.name, kind: item.kind });
      }
      for (const def of submission.impact.definitions) {
        if (!map.has(def.stableId)) {
          map.set(def.stableId, { name: def.name, kind: def.kind });
        }
      }
    }
    return map;
  }, [submission]);

  const blockingFindings = useMemo(() => {
    if (!flow.recheckReport) {
      return [];
    }
    return flow.recheckReport.items.filter(
      (item) => item.severity === 'blocking' && !item.snooze,
    );
  }, [flow.recheckReport]);

  const sharedResolution = useMemo(() => {
    const visible = blockingFindings.slice(0, MAX_INLINE_BLOCKERS);
    const counts = new Map<string, number>();
    for (const item of visible) {
      const text = item.resolution?.trim();
      if (text) {
        counts.set(text, (counts.get(text) ?? 0) + 1);
      }
    }
    let mostCommon: string | null = null;
    let maxCount = 1;
    for (const [text, count] of counts.entries()) {
      if (count > maxCount) {
        maxCount = count;
        mostCommon = text;
      }
    }
    return mostCommon;
  }, [blockingFindings]);

  const formattedFieldErrors = useMemo(() => {
    if (!flow.error || flow.error.fieldErrors.length === 0) {
      return [];
    }
    return formatPublishFieldErrors(flow.error.fieldErrors, resourceByStableId);
  }, [flow.error, resourceByStableId]);

  const stepGuidance = useMemo(
    () => formatBlockingStepGuidance(flow.error?.step),
    [flow.error?.step],
  );

  if (flow.phase === 'idle' || flow.phase === 'succeeded') {
    return null;
  }

  const recheckRunHref = flow.recheckRunId
    ? buildHealthRunHref(flow.recheckRunId, change.id, workspace.selectedDomainValue)
    : null;

  const errorReportHref = flow.error?.reportRunId
    ? buildHealthRunHref(flow.error.reportRunId, change.id, workspace.selectedDomainValue)
    : null;

  const recheckStateMeta = flow.recheckReport?.run
    ? getCheckRunStateMeta(flow.recheckReport.run.state)
    : null;
  const recheckCounts = flow.recheckReport?.counts ?? null;
  const blockingCount = recheckCounts?.blocking ?? blockingFindings.length;
  const warningCount = recheckCounts?.warning ?? null;
  const visibleBlockers = blockingFindings.slice(0, MAX_INLINE_BLOCKERS);
  const remainingBlockers = Math.max(0, blockingCount - visibleBlockers.length);
  const canReopen = change.operations.includes('reopen') && Boolean(onRequestReopen);

  return (
    <div className={styles.stack} data-testid="publish-feedback-panel">
      {flow.phase === 'publishing' && (
        <div role="status" className={styles.statusRow} data-testid="publish-in-progress">
          <StatusDot tone="info" label="正在发布改动单…" />
        </div>
      )}

      {flow.phase === 'rechecking' && (
        <div role="status" className={styles.statusRow} data-testid="publish-rechecking-row">
          <div className={styles.statusMain}>
            <StatusDot
              tone="info"
              label={recheckStateMeta ? `发布重查：${recheckStateMeta.label}` : '检查输入已变化，正在重查…'}
            />
          </div>
          {recheckRunHref && (
            <Link
              to={recheckRunHref}
              className={styles.reportLink}
              data-testid="publish-recheck-report-link"
            >
              <span>查看重查报告</span>
              <IconExternalLink size={14} />
            </Link>
          )}
        </div>
      )}

      {flow.phase === 'recheck_ready' && (
        <div role="status" className={styles.readyRow} data-testid="publish-recheck-ready">
          <div className={styles.statusMain}>
            <StatusDot tone="ok" label="发布重查已通过" />
            {recheckCounts && (
              <span className={styles.mono}>
                阻断 {recheckCounts.blocking} · 提醒 {recheckCounts.warning}
              </span>
            )}
          </div>
          <div className={styles.actions}>
            {recheckRunHref && (
              <Link
                to={recheckRunHref}
                className={styles.reportLink}
                data-testid="publish-recheck-report-link"
              >
                <span>查看重查报告</span>
                <IconExternalLink size={14} />
              </Link>
            )}
            <Button
              size="sm"
              kind="primary"
              data-testid="publish-continue-after-recheck"
              onClick={() => {
                void flow.continuePublishWithRecheck();
              }}
            >
              继续发布
            </Button>
          </div>
        </div>
      )}

      {flow.phase === 'recheck_blocked' && (
        <div role="alert" className={styles.blockedBox} data-testid="publish-recheck-blocked">
          <div className={styles.blockedHeader}>
            <div className={styles.statusMain}>
              <StatusDot tone="bad" label={`发布重查发现 ${blockingCount} 项阻断`} />
              {warningCount !== null && warningCount > 0 && (
                <span className={styles.secondaryText}>另有 {warningCount} 项提醒</span>
              )}
            </div>
            <div className={styles.actions}>
              {canReopen && onRequestReopen && (
                <Button size="sm" kind="secondary" onClick={onRequestReopen}>
                  重开并修改
                </Button>
              )}
              {recheckRunHref && (
                <Link
                  to={recheckRunHref}
                  className={styles.reportLink}
                  data-testid="publish-recheck-report-link"
                >
                  <span>查看完整检查报告</span>
                  <IconExternalLink size={14} />
                </Link>
              )}
            </div>
          </div>

          {visibleBlockers.length > 0 ? (
            <ul className={styles.issueList}>
              {visibleBlockers.map((finding) => {
                const kindLabel = formatDefinitionKindLabel(finding.kind);
                const locationLabel = formatFieldPointerLabel(finding.pointer);
                const reasonText = finding.detail?.trim() || finding.title;
                const resolutionText = finding.resolution?.trim() || '';
                const showResolution =
                  Boolean(resolutionText) &&
                  resolutionText !== sharedResolution &&
                  resolutionText !== reasonText;
                const isRemovedInSubmission = Boolean(
                  finding.definitionId && removedStableIds.has(finding.definitionId),
                );
                const canEditTarget = canEditDefinitionsForDomainId(session, finding.domainId);
                const targetHref =
                  finding.definitionId && !isRemovedInSubmission && canEditTarget
                    ? buildDefinitionNavigationPath({
                        kind: finding.kind,
                        id: finding.definitionId,
                        domainId: finding.domainId,
                        fallbackDomainValue: workspace.selectedDomainValue,
                        changeId: change.id,
                        propertyId:
                          finding.kind === 'objectType' &&
                          finding.stableId &&
                          finding.stableId !== finding.definitionId
                            ? finding.stableId
                            : null,
                        visibleDomains: session.domains,
                      })
                    : null;

                return (
                  <li key={finding.key} className={styles.issueItem}>
                    <div className={styles.issueMain}>
                      <span className={styles.issueTarget}>
                        {targetHref ? (
                          <Link to={targetHref} className={styles.targetLink}>
                            {kindLabel}「{finding.name || kindLabel}」
                          </Link>
                        ) : (
                          `${kindLabel}「${finding.name || kindLabel}」`
                        )}
                        {' · '}
                        {locationLabel}
                      </span>
                      <span className={styles.issueReason}>{reasonText}</span>
                    </div>
                    {showResolution && (
                      <div className={styles.issueResolution}>{resolutionText}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className={styles.footnote}>请查看完整检查报告定位阻断原因。</div>
          )}

          {(sharedResolution || remainingBlockers > 0) && (
            <div className={styles.footnote}>
              {sharedResolution && <span>{sharedResolution}</span>}
              {remainingBlockers > 0 && (
                <span>其余 {remainingBlockers} 项请查看完整检查报告。</span>
              )}
            </div>
          )}
        </div>
      )}

      {flow.phase === 'failed' && flow.error && (
        <div className={styles.errorWrap} data-testid="publish-error-box">
          <ErrorNotice
            message={flow.error.message}
            requestId={flow.error.requestId ?? undefined}
            action={
              <div className={styles.actions}>
                {flow.error.kind === 'not_found' ? (
                  <Button size="sm" kind="secondary" onClick={onBackToList}>
                    返回列表
                  </Button>
                ) : flow.error.canRetrySameRun ? (
                  <Button
                    size="sm"
                    kind="primary"
                    data-testid="publish-retry-same-run"
                    onClick={() => {
                      void flow.retryPublishSameRun();
                    }}
                  >
                    重试发布
                  </Button>
                ) : flow.error.canResumeRecheck ? (
                  <Button
                    size="sm"
                    kind="primary"
                    onClick={() => {
                      void flow.resumeRecheckPolling();
                    }}
                  >
                    重试读取进度
                  </Button>
                ) : null}

                {(flow.error.kind === 'approvals_outdated' ||
                  flow.error.kind === 'publication_blocked' ||
                  flow.error.kind === 'base_outdated') &&
                  canReopen &&
                  onRequestReopen && (
                    <Button
                      size="sm"
                      kind={
                        flow.error.kind === 'approvals_outdated' ||
                        flow.error.kind === 'base_outdated'
                          ? 'primary'
                          : 'secondary'
                      }
                      onClick={onRequestReopen}
                    >
                      重开并修改
                    </Button>
                  )}

                {flow.error.kind !== 'not_found' && (
                  <Button size="sm" kind="secondary" onClick={onReloadChange}>
                    重新载入
                  </Button>
                )}

                {errorReportHref && (
                  <Link
                    to={errorReportHref}
                    className={styles.reportLink}
                    data-testid="publish-error-report-link"
                  >
                    <span>查看检查报告</span>
                    <IconExternalLink size={14} />
                  </Link>
                )}
              </div>
            }
          />

          {stepGuidance && stepGuidance !== flow.error.message && (
            <p className={styles.stepGuidance} data-testid="publish-step-guidance">
              {stepGuidance}
            </p>
          )}

          {formattedFieldErrors.length > 0 && (
            <ul className={styles.fieldErrorList} data-testid="publish-field-errors">
              {formattedFieldErrors.map((issue) => (
                <li key={issue.key} className={styles.issueItem}>
                  <div className={styles.issueMain}>
                    <span className={styles.issueTarget}>
                      {issue.targetLabel}
                      {issue.fieldLabel ? ` · ${issue.fieldLabel}` : ''}
                    </span>
                    <span className={styles.issueReason}>{issue.reason}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
