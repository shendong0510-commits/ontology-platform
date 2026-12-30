// 草稿送审反馈区：仅在需要填管理员直发理由、检查中、阻断或失败时就地呈现（基线更新独立由 DraftRebaseBanner 承接）。
import { type ReactElement, useMemo } from 'react';
import { Link } from 'react-router';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import type { ChangeSet } from '../../../shared/api/changes';
import {
  buildDefinitionNavigationPath,
  canEditDefinitionsForDomainId,
  type RemovalReceipt,
} from '../../../shared/api/definitions';
import { buildHealthRunHref, type ChangeImpact } from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { IconExternalLink } from '../../../shared/ui/icons';
import { StatusDot } from '../../../shared/ui/StatusDot';
import type { UseSubmitReviewFlowResult } from '../hooks/useSubmitReviewFlow';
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
import styles from './SubmitReviewPanel.module.css';

export interface SubmitReviewPanelProps {
  change: ChangeSet;
  flow: UseSubmitReviewFlowResult;
  showBlocking?: boolean;
  impact?: ChangeImpact | null;
  removalsByStableId?: ReadonlyMap<string, RemovalReceipt>;
  onReloadChange: () => void;
  onBackToList: () => void;
}

const MAX_INLINE_BLOCKERS = 6;

/** 按需渲染草稿送审的检查进度、精简阻断清单及错误恢复入口，无多余空框。 */
export function SubmitReviewPanel({
  change,
  flow,
  showBlocking = true,
  impact = null,
  removalsByStableId,
  onReloadChange,
  onBackToList,
}: SubmitReviewPanelProps): ReactElement | null {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();

  const resourceByStableId = useMemo(() => {
    const map = new Map<string, VisibleResourceInfo>();
    if (impact) {
      for (const def of impact.definitions) {
        map.set(def.stableId, { name: def.name, kind: def.kind });
      }
    }
    return map;
  }, [impact]);

  const formattedFieldErrors = useMemo(() => {
    if (!flow.error?.fieldErrors || flow.error.fieldErrors.length === 0) {
      return [];
    }
    return formatPublishFieldErrors(flow.error.fieldErrors, resourceByStableId);
  }, [flow.error, resourceByStableId]);

  const stepGuidance = useMemo(
    () => formatBlockingStepGuidance(flow.error?.step),
    [flow.error?.step],
  );

  const blockingFindings = useMemo(() => {
    if (!flow.report) {
      return [];
    }
    return flow.report.items.filter((item) => item.severity === 'blocking' && !item.snooze);
  }, [flow.report]);

  // 统计多条阻断项是否共用同一句处理建议，避免每条重复渲染同一段长句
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

  if (!flow.canStart) {
    return null;
  }

  const hasVisibleContent = Boolean(flow.directReasonError) ||
    (flow.phase !== 'idle' && (flow.phase !== 'blocked' || showBlocking));

  if (!hasVisibleContent) {
    return null;
  }

  const runHref = flow.activeRunId
    ? buildHealthRunHref(flow.activeRunId, change.id, workspace.selectedDomainValue)
    : null;

  const runStateMeta = flow.report?.run ? getCheckRunStateMeta(flow.report.run.state) : null;
  const blockingCount = flow.report?.counts?.blocking ?? blockingFindings.length;
  const warningCount = flow.report?.counts?.warning ?? null;
  const visibleBlockers = blockingFindings.slice(0, MAX_INLINE_BLOCKERS);
  const remainingBlockers = Math.max(0, blockingCount - visibleBlockers.length);

  return (
    <div className={styles.stack} data-testid="submit-review-panel">
      {flow.requiresDirectReason && flow.directReasonError && (
        <ErrorNotice message={flow.directReasonError} />
      )}

      {(flow.phase === 'starting_check' ||
        flow.phase === 'polling_check' ||
        flow.phase === 'submitting') && (
        <div role="status" className={styles.statusRow} data-testid="submit-flow-status">
          <StatusDot
            tone="info"
            label={
              flow.phase === 'submitting'
                ? flow.requiresDirectReason
                  ? '检查通过，正在直接批准…'
                  : '检查通过，正在提交审批…'
                : runStateMeta
                  ? runStateMeta.label
                  : '正在启动检查…'
            }
          />
          {runHref && (
            <Link to={runHref} className={styles.reportLink} data-testid="submit-check-report-link">
              <span>查看检查报告</span>
              <IconExternalLink size={14} />
            </Link>
          )}
        </div>
      )}

      {flow.phase === 'succeeded' && (
        <div role="status" className={styles.statusRow} data-testid="submit-flow-succeeded">
          <StatusDot
            tone="ok"
            label={
              flow.requiresDirectReason
                ? '已直接批准，正在载入结果…'
                : '已提交审批，正在载入送审结果…'
            }
          />
        </div>
      )}

      {flow.phase === 'blocked' && showBlocking && (
        <div role="alert" className={styles.blockedBox} data-testid="submit-blocked-box">
          <div className={styles.blockedHeader}>
            <div className={styles.blockedTitleGroup}>
              <StatusDot tone="bad" label={`${blockingCount} 项阻断`} />
              {warningCount !== null && warningCount > 0 && (
                <span className={styles.warningCount}>另有 {warningCount} 项提醒</span>
              )}
            </div>
            {runHref && (
              <Link to={runHref} className={styles.reportLink} data-testid="submit-check-report-link">
                <span>查看完整检查报告</span>
                <IconExternalLink size={14} />
              </Link>
            )}
          </div>

          {visibleBlockers.length > 0 ? (
            <ul className={styles.findingList}>
              {visibleBlockers.map((finding) => {
                const kindLabel = formatDefinitionKindLabel(finding.kind);
                const locationLabel = formatFieldPointerLabel(finding.pointer);
                const reasonText = finding.detail?.trim() || finding.title;
                const resolutionText = finding.resolution?.trim() || '';
                const showResolution =
                  Boolean(resolutionText) &&
                  resolutionText !== sharedResolution &&
                  resolutionText !== reasonText;
                const isPendingRemoval = Boolean(
                  finding.definitionId && removalsByStableId?.has(finding.definitionId),
                );
                const canEditTarget = canEditDefinitionsForDomainId(session, finding.domainId);
                const targetHref =
                  finding.definitionId && !isPendingRemoval && canEditTarget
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
                  <li key={finding.key} className={styles.findingItem}>
                    <div className={styles.findingMain}>
                      <span className={styles.findingTarget}>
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
                      <span className={styles.findingReason}>{reasonText}</span>
                    </div>
                    {showResolution && (
                      <div className={styles.findingResolution}>{resolutionText}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className={styles.blockedFootnote}>请查看完整检查报告定位阻断原因。</div>
          )}

          {(sharedResolution || remainingBlockers > 0) && (
            <div className={styles.blockedFootnote}>
              {sharedResolution && <span>{sharedResolution}</span>}
              {remainingBlockers > 0 && (
                <span>其余 {remainingBlockers} 项请查看完整检查报告。</span>
              )}
            </div>
          )}
        </div>
      )}

      {flow.phase === 'failed' && flow.error && (
        <div className={styles.errorWrap} data-testid="submit-flow-error">
          <ErrorNotice
            message={flow.error.message}
            requestId={flow.error.requestId ?? undefined}
            action={
              <div className={styles.errorActions}>
                {flow.error.kind === 'not_found' ? (
                  <Button size="sm" kind="secondary" onClick={onBackToList}>
                    返回列表
                  </Button>
                ) : flow.error.kind === 'conflict' ||
                  flow.error.kind === 'forbidden' ||
                  flow.error.kind === 'rejected' ? (
                  <Button size="sm" kind="secondary" onClick={onReloadChange}>
                    重新载入
                  </Button>
                ) : flow.error.canRetrySubmitOnly ? (
                  <>
                    <Button
                      size="sm"
                      kind="primary"
                      onClick={() => {
                        void flow.retrySubmitWithVerifiedRun();
                      }}
                    >
                      重试提交
                    </Button>
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => {
                        void flow.startSubmitFlow();
                      }}
                    >
                      重新检查
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      void flow.startSubmitFlow();
                    }}
                  >
                    重试
                  </Button>
                )}
                {runHref && (
                  <Link to={runHref} className={styles.reportLink} data-testid="submit-check-report-link">
                    <span>查看检查报告</span>
                    <IconExternalLink size={14} />
                  </Link>
                )}
              </div>
            }
          />
          {stepGuidance && stepGuidance !== flow.error.message && (
            <p className={styles.stepGuidance} data-testid="submit-step-guidance">
              {stepGuidance}
            </p>
          )}
          {formattedFieldErrors.length > 0 && (
            <ul className={styles.fieldErrorList} data-testid="submit-field-errors">
              {formattedFieldErrors.map((issue) => (
                <li key={issue.key} className={styles.findingItem}>
                  <div className={styles.findingMain}>
                    <span className={styles.findingTarget}>
                      {issue.targetLabel}
                      {issue.fieldLabel ? ` · ${issue.fieldLabel}` : ''}
                    </span>
                    <span className={styles.findingReason}>{issue.reason}</span>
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
