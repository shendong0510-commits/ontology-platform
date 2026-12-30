// 已发布对象类型的近 30 天使用情况局部区块：仅在建模只读“定义”页按需加载，不阻断详情并严格区分未汇总、零使用、无权与失败。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { formatChangeTimestamp } from '../../../shared/api/changes';
import { ApiProblemError, isAbortOrStaleError, parseProblem } from '../../../shared/api/requests';
import {
  buildDefinitionUsageQueryKey,
  type DefinitionUsage,
  getDefinitionUsage,
} from '../../../shared/api/usage';
import { Button } from '../../../shared/ui/Button';
import { IconChevronDown, IconChevronRight } from '../../../shared/ui/icons';
import styles from './ObjectDetailReadonly.module.css';

export interface ObjectUsageSectionProps {
  /** 已发布对象类型的稳定 ID。 */
  readonly resourceId: string;
}

type UsageMetrics = NonNullable<DefinitionUsage['usage']>;

interface AuxiliaryCallItem {
  readonly key: string;
  readonly label: string;
  readonly count: number;
}

const COUNT_FORMATTER = new Intl.NumberFormat('zh-CN');

function formatCount(value: number): string {
  return COUNT_FORMATTER.format(value);
}

function collectAuxiliaryCalls(usage: UsageMetrics): AuxiliaryCallItem[] {
  const entries: AuxiliaryCallItem[] = [];
  if (usage.prechecks > 0) {
    entries.push({ key: 'prechecks', label: '预检', count: usage.prechecks });
  }
  if (usage.trials > 0) {
    entries.push({ key: 'trials', label: '试算', count: usage.trials });
  }
  if (usage.samples > 0) {
    entries.push({ key: 'samples', label: '样例', count: usage.samples });
  }
  if (usage.reviews > 0) {
    entries.push({ key: 'reviews', label: '复核', count: usage.reviews });
  }
  if (usage.retries > 0) {
    entries.push({ key: 'retries', label: '重试', count: usage.retries });
  }
  return entries;
}

/** 渲染单个已发布对象类型近 30 天的实际使用摘要与可展开“使用明细”。 */
export function ObjectUsageSection({ resourceId }: ObjectUsageSectionProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const { queryScope } = useWorkspace();
  const trimmedResourceId = resourceId.trim();
  const [detailsOpen, setDetailsOpen] = useState(false);

  const queryKey = useMemo(
    () => buildDefinitionUsageQueryKey(queryScope, trimmedResourceId),
    [queryScope, trimmedResourceId],
  );

  const usageQuery = useQuery<DefinitionUsage>({
    queryKey,
    enabled: Boolean(trimmedResourceId),
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) => getDefinitionUsage(requestClient, trimmedResourceId, signal),
  });

  const isCancelledOrStale = Boolean(usageQuery.error && isAbortOrStaleError(usageQuery.error));
  const errorProblem = useMemo(() => {
    if (!usageQuery.error || isCancelledOrStale) {
      return null;
    }
    return usageQuery.error instanceof ApiProblemError
      ? usageQuery.error.problem
      : parseProblem(null);
  }, [usageQuery.error, isCancelledOrStale]);

  const isResourceMismatch =
    usageQuery.data !== undefined &&
    (typeof usageQuery.data.resource !== 'string' ||
      usageQuery.data.resource.trim() !== trimmedResourceId);
  const hasError = Boolean(errorProblem) || isResourceMismatch || (usageQuery.isError && !isCancelledOrStale);

  useEffect(() => {
    setDetailsOpen(false);
  }, [
    trimmedResourceId,
    queryScope.memberId,
    queryScope.authzGeneration,
    queryScope.domainId,
    queryScope.release,
    queryScope.changeSetId,
    hasError,
  ]);

  const validData =
    !usageQuery.isPending && !hasError && !isCancelledOrStale ? usageQuery.data : undefined;
  const usage = validData?.usage ?? null;
  const auxiliaryCalls = useMemo(
    () => (usage ? collectAuxiliaryCalls(usage) : []),
    [usage],
  );
  const asOfText = usage
    ? formatChangeTimestamp(usage.asOf, session.settings.businessTimezone)
    : null;

  const isAllZero =
    usage !== null &&
    usage.reads === 0 &&
    usage.writes === 0 &&
    usage.members === 0 &&
    usage.applicationCount === 0 &&
    auxiliaryCalls.length === 0;

  const errorMessage = errorProblem
    ? errorProblem.status === 403
      ? '无权查看使用情况'
      : errorProblem.status === 404
        ? '暂无法读取使用情况'
        : errorProblem.detail || errorProblem.title
    : '暂无法读取使用情况';
  const canRetry = !errorProblem || (errorProblem.status !== 403 && errorProblem.status !== 404);

  return (
    <section
      className={styles.usageSection}
      aria-label="近 30 天使用情况"
      data-testid="object-usage-section"
    >
      <div className={styles.usageSummaryRow}>
        <h3 className={styles.usageHeading}>近 30 天使用</h3>

        {usageQuery.isPending || (isCancelledOrStale && usageQuery.isFetching) ? (
          <span className={styles.usageMutedText} role="status" data-testid="object-usage-loading">
            正在读取…
          </span>
        ) : hasError ? (
          <div className={styles.usageErrorRow} role="alert" data-testid="object-usage-error">
            <span className={styles.usageErrorText}>{errorMessage}</span>
            {canRetry && (
              <Button
                size="sm"
                kind="secondary"
                loading={usageQuery.isFetching}
                data-testid="object-usage-retry"
                onClick={() => void usageQuery.refetch()}
              >
                重试
              </Button>
            )}
          </div>
        ) : validData !== undefined && usage === null ? (
          <span className={styles.usageMutedText} data-testid="object-usage-unaggregated">
            尚未汇总
          </span>
        ) : usage !== null && isAllZero ? (
          <div className={styles.usageMetricsGroup} data-testid="object-usage-zero">
            <span className={styles.usageEmptyLabel}>无使用记录</span>
            {asOfText && <span className={styles.usageAsOf}>截至 {asOfText}</span>}
          </div>
        ) : usage !== null ? (
          <>
            <div className={styles.usageMetricsGroup} data-testid="object-usage-metrics">
              <span className={styles.usageMetricItem}>
                <span className={styles.usageMetricLabel}>读取</span>
                <strong className={styles.usageMetricValue}>{formatCount(usage.reads)} 次</strong>
              </span>
              <span className={styles.usageMetricItem}>
                <span className={styles.usageMetricLabel}>行动写入</span>
                <strong className={styles.usageMetricValue}>{formatCount(usage.writes)} 次</strong>
              </span>
              {asOfText && <span className={styles.usageAsOf}>截至 {asOfText}</span>}
            </div>

            <button
              type="button"
              className={styles.usageDetailsToggle}
              aria-expanded={detailsOpen}
              data-testid="object-usage-details-toggle"
              onClick={() => setDetailsOpen((open) => !open)}
            >
              <span>使用明细</span>
              {detailsOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
            </button>
          </>
        ) : null}
      </div>

      {usage !== null && !isAllZero && detailsOpen && (
        <div className={styles.usageDetailsPanel} data-testid="object-usage-details">
          <div className={styles.usageDetailStats}>
            <span className={styles.usageMetricItem}>
              <span className={styles.usageMetricLabel}>成员</span>
              <span className={styles.usageDetailValue}>{formatCount(usage.members)} 人</span>
            </span>
            <span className={styles.usageMetricItem}>
              <span className={styles.usageMetricLabel}>应用</span>
              <span className={styles.usageDetailValue}>
                {formatCount(usage.applicationCount)} 个
              </span>
            </span>
          </div>

          {auxiliaryCalls.length > 0 && (
            <div className={styles.usageAuxBlock} data-testid="object-usage-aux">
              <span className={styles.usageSubLabel}>其他调用</span>
              <div className={styles.usageAuxList}>
                {auxiliaryCalls.map((item) => (
                  <span key={item.key} className={styles.usageAuxItem}>
                    {item.label} {formatCount(item.count)} 次
                  </span>
                ))}
              </div>
            </div>
          )}

          {Array.isArray(usage.applications) && usage.applications.length > 0 && (
            <div className={styles.usageAppsBlock} data-testid="object-usage-apps">
              <table className={styles.usageAppTable} aria-label="按应用读写">
                <thead>
                  <tr>
                    <th scope="col">应用</th>
                    <th scope="col" className={styles.usageNumCol}>
                      读取
                    </th>
                    <th scope="col" className={styles.usageNumCol}>
                      写入
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {usage.applications.map((app) => (
                    <tr key={app.id}>
                      <td>{app.name}</td>
                      <td className={styles.usageNumCol}>{formatCount(app.reads)} 次</td>
                      <td className={styles.usageNumCol}>{formatCount(app.writes)} 次</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
