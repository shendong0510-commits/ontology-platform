// 单条健康检查问题行组件：以紧凑两行呈现目标、字段、核心问题与轻量操作，核验依据与规则说明按需展开。
import { type ReactElement, useState } from 'react';
import { formatChangeTimestamp } from '../../shared/api/changes';
import type { CheckRun, HealthFinding } from '../../shared/api/healthChecks';
import {
  Button,
  cx,
  ErrorNotice,
  IconChevronDown,
  IconChevronRight,
  StatusDot,
} from '../../shared/ui';
import {
  buildFindingPresentation,
  formatEvidenceMetrics,
  formatTargetSnapshots,
  getDefinitionKindLabel,
  resolveHealthFixRoute,
} from './healthModel';
import type { PendingSnoozePlan } from './healthStore';
import type { HealthOperationError } from './useHealthChecks';
import styles from './HealthPage.module.css';

export interface HealthFindingRowProps {
  finding: HealthFinding;
  domainName: string;
  domainSwatchColor?: string;
  showDomainName: boolean;
  run: CheckRun | null;
  businessTimezone: string | null | undefined;
  isSelected: boolean;
  canEditTarget: boolean;
  canSnooze: boolean;
  pendingSnooze: PendingSnoozePlan | null;
  rowError: HealthOperationError | null;
  onSelect: () => void;
  onFix: (finding: HealthFinding) => void;
  onOpenSnooze: (finding: HealthFinding) => void;
  onUnsnooze: (finding: HealthFinding, options?: { reuseUncertain?: boolean }) => void;
  onDiscardPendingSnooze: (findingKey: string) => void;
}

/** 渲染单条健康检查问题：突出对象与字段定位、简洁原因与轻量动作，规则与核验统计收进“依据”。 */
export function HealthFindingRow({
  finding,
  domainName,
  domainSwatchColor,
  showDomainName,
  run,
  businessTimezone,
  isSelected,
  canEditTarget,
  canSnooze,
  pendingSnooze,
  rowError,
  onSelect,
  onFix,
  onOpenSnooze,
  onUnsnooze,
  onDiscardPendingSnooze,
}: HealthFindingRowProps): ReactElement {
  const [evidenceOpen, setEvidenceOpen] = useState(false);

  const routeTarget = resolveHealthFixRoute(finding);
  const presentation = buildFindingPresentation(finding);
  const kindLabel = getDefinitionKindLabel(finding.kind);
  const isSnoozed = Boolean(finding.snooze);
  const metrics = formatEvidenceMetrics(finding.evidence);
  const targetSnapshots = formatTargetSnapshots(finding.evidence.targetSnapshots);

  const isUnsnoozeSubmitting =
    pendingSnooze?.kind === 'unsnooze' && pendingSnooze.status === 'submitting';
  const isUnsnoozeUncertain =
    pendingSnooze?.kind === 'unsnooze' && pendingSnooze.status === 'uncertain';
  const isSnoozeUncertain =
    pendingSnooze?.kind === 'snooze' && pendingSnooze.status === 'uncertain';

  const tableDisplay = finding.evidence.tableName
    ? finding.evidence.namespace
      ? `${finding.evidence.namespace}.${finding.evidence.tableName}`
      : finding.evidence.tableName
    : null;
  const checkedAt = run?.finishedAt ?? run?.createdAt ?? null;

  return (
    <article
      className={cx(
        styles.findingCard,
        isSelected && styles.findingCardSelected,
        isSnoozed && styles.findingCardSnoozed,
      )}
      data-finding-key={finding.key}
      data-finding-rule={finding.rule}
      data-testid={`health-finding-${finding.key}`}
      onClick={onSelect}
    >
      <div className={styles.findingMain}>
        <div className={styles.findingTopRow}>
          <div className={styles.findingIdentity}>
            <StatusDot
              tone={finding.severity === 'blocking' ? 'bad' : 'warn'}
              label={finding.severity === 'blocking' ? '阻断' : '提醒'}
            />
            {isSnoozed && <StatusDot tone="idle" label="已暂缓" />}
            <span className={styles.defTitle}>
              <span className={styles.defName}>{finding.name || '未命名定义'}</span>
              {presentation.fieldLocation && (
                <>
                  <span className={styles.defSep} aria-hidden="true">
                    ·
                  </span>
                  <span className={styles.defLocation}>{presentation.fieldLocation}</span>
                </>
              )}
            </span>
            <span className={styles.defMeta}>
              <span>{kindLabel}</span>
              {showDomainName && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className={styles.domainInline}>
                    {domainSwatchColor && (
                      <span
                        className={styles.domainSwatch}
                        style={{ backgroundColor: domainSwatchColor }}
                        aria-hidden="true"
                      />
                    )}
                    <span>{domainName}</span>
                  </span>
                </>
              )}
            </span>
          </div>

          <div className={styles.findingActions} onClick={(event) => event.stopPropagation()}>
            {routeTarget.supported && (
              <Button
                size="sm"
                kind="secondary"
                data-testid={`health-fix-btn-${finding.key}`}
                onClick={() => onFix(finding)}
              >
                {canEditTarget ? '去处理' : '查看定义'}
              </Button>
            )}

            {canSnooze && !isSnoozed && (
              <Button
                size="sm"
                kind="ghost"
                data-testid={`health-snooze-btn-${finding.key}`}
                onClick={() => onOpenSnooze(finding)}
              >
                {isSnoozeUncertain ? '重试暂缓' : '暂缓'}
              </Button>
            )}

            {canSnooze && isSnoozed && (
              <Button
                size="sm"
                kind="ghost"
                disabled={isUnsnoozeSubmitting}
                data-testid={`health-unsnooze-btn-${finding.key}`}
                onClick={() => onUnsnooze(finding, { reuseUncertain: isUnsnoozeUncertain })}
              >
                {isUnsnoozeSubmitting
                  ? '取消中…'
                  : isUnsnoozeUncertain
                    ? '重试取消'
                    : '取消暂缓'}
              </Button>
            )}

            <button
              type="button"
              className={styles.evidenceToggle}
              aria-expanded={evidenceOpen}
              data-testid={`health-evidence-toggle-${finding.key}`}
              onClick={() => setEvidenceOpen((prev) => !prev)}
            >
              {evidenceOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              <span>依据</span>
            </button>
          </div>
        </div>

        <div className={styles.findingBody}>
          <p className={styles.findingText}>
            <span className={styles.findingPrimary}>{presentation.primaryText}</span>
            {presentation.secondaryText && (
              <span className={styles.findingSecondary}>{presentation.secondaryText}</span>
            )}
          </p>
          {finding.snooze && (
            <p className={styles.snoozeSummary}>
              暂缓至 {formatChangeTimestamp(finding.snooze.until, businessTimezone)} ·{' '}
              {finding.snooze.reason}
            </p>
          )}
        </div>

        {isUnsnoozeUncertain && (
          <div className={styles.inlineRowAlert} role="status">
            <span>取消暂缓结果待确认，重试不会重复提交。</span>
            <Button
              size="sm"
              kind="ghost"
              onClick={(event) => {
                event.stopPropagation();
                onDiscardPendingSnooze(finding.key);
              }}
            >
              放弃重试
            </Button>
          </div>
        )}

        {rowError && (
          <div className={styles.inlineRowError} onClick={(event) => event.stopPropagation()}>
            <ErrorNotice message={rowError.message} requestId={rowError.requestId ?? undefined} />
          </div>
        )}

        {evidenceOpen && (
          <dl
            className={styles.evidenceGrid}
            data-testid={`health-evidence-panel-${finding.key}`}
            onClick={(event) => event.stopPropagation()}
          >
            <div className={styles.evidenceItem}>
              <dt>规则</dt>
              <dd>
                <code className={styles.monoCode}>{finding.rule}</code>
                {finding.version && <span className={styles.mutedInline}>版本 {finding.version}</span>}
              </dd>
            </div>

            {presentation.ruleTitleInEvidence && (
              <div className={styles.evidenceItem}>
                <dt>检查项</dt>
                <dd>{presentation.ruleTitleInEvidence}</dd>
              </div>
            )}

            <div className={styles.evidenceItem}>
              <dt>核验方式</dt>
              <dd>{finding.evidence.scope === 'full' ? '全表数据核验' : '静态定义核验'}</dd>
            </div>

            {checkedAt && (
              <div className={styles.evidenceItem}>
                <dt>核验时间</dt>
                <dd>{formatChangeTimestamp(checkedAt, businessTimezone)}</dd>
              </div>
            )}

            {presentation.resolutionInEvidence && (
              <div className={styles.evidenceItemFull}>
                <dt>建议</dt>
                <dd>{presentation.resolutionInEvidence}</dd>
              </div>
            )}

            {tableDisplay && (
              <div className={styles.evidenceItem}>
                <dt>数据表</dt>
                <dd>
                  <code className={styles.monoCode}>{tableDisplay}</code>
                </dd>
              </div>
            )}

            {finding.evidence.columns && finding.evidence.columns.length > 0 && (
              <div className={styles.evidenceItem}>
                <dt>涉及列</dt>
                <dd>
                  <code className={styles.monoCode}>{finding.evidence.columns.join('、')}</code>
                </dd>
              </div>
            )}

            {finding.evidence.snapshotId && (
              <div className={styles.evidenceItem}>
                <dt>表快照</dt>
                <dd>
                  <code className={styles.monoCode}>{finding.evidence.snapshotId}</code>
                </dd>
              </div>
            )}

            {targetSnapshots.length > 0 && (
              <div className={styles.evidenceItemFull}>
                <dt>对端快照</dt>
                <dd>{targetSnapshots.join('；')}</dd>
              </div>
            )}

            {metrics.length > 0 && (
              <div className={styles.evidenceItemFull}>
                <dt>核验统计</dt>
                <dd>{metrics.join(' · ')}</dd>
              </div>
            )}

            {finding.pointer && (
              <div className={styles.evidenceItem}>
                <dt>字段定位</dt>
                <dd>
                  <code className={styles.monoCode}>{finding.pointer}</code>
                </dd>
              </div>
            )}
          </dl>
        )}
      </div>
    </article>
  );
}
