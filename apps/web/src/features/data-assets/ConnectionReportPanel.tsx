// 连接检测报告展示组件：呈现状态摘要、检测时间与逐项结论，非通过项直接可见，已通过项默认折叠收起。
import type { ReactElement } from 'react';
import { formatDateTime } from '../../shared/api/accessApi';
import type {
  ConnectionCheck,
  ConnectionReport,
  DataConnection,
} from '../../shared/api/dataConnections';
import { cx } from '../../shared/ui/cx';
import { StatusDot } from '../../shared/ui/StatusDot';
import {
  describeReportBanner,
  findConnectionCheck,
  getCheckMeta,
  getCheckStatusDisplay,
  getReportChecks,
  hasConnectionReport,
  resolveUnverifiedSnapshotState,
  sortConnectionChecks,
} from './connectionModel';
import styles from './DataConnectionsPage.module.css';

export interface ConnectionReportPanelProps {
  report: ConnectionReport | null | undefined;
  status?: DataConnection['status'];
  mode: 'preview' | 'detail';
  isAdmin?: boolean;
  hasKnownFailure?: boolean;
}

/** 仅当检测项失败且后端未返回具体原因时，按角色提供最简处理方向。 */
function getFallbackFailureHint(key: ConnectionCheck['key'], isAdmin: boolean): string | null {
  if (!isAdmin) {
    return '请联系管理员排查。';
  }
  if (key === 'connectivity') {
    return '请核对平台部署配置中的 Doris 查询地址与只读账号连通性后重新检测。';
  }
  if (key === 'readOnly') {
    return '请确认平台使用的 Doris 账号仅具备只读查询权限。';
  }
  if (key === 'listing') {
    return '请确认 Doris 只读账号对该 Iceberg Catalog 及命名空间具备查询元数据权限。';
  }
  if (key === 'systemTables') {
    return '请确认该 Iceberg Catalog 允许读取系统表（$refs、$snapshots）。';
  }
  if (key === 'snapshotRead') {
    return '请确认对象存储凭证有效且允许按快照读取数据文件。';
  }
  if (key === 'metadata') {
    return '请核对部署配置中该元数据服务的凭证文件及指向的 Iceberg Catalog 是否一致。';
  }
  return null;
}

/** 渲染连接检测结论与逐项结果：无表/无快照原因仅在顶部摘要说明一次，非通过项直接展示，通过项默认折叠。 */
export function ConnectionReportPanel({
  report,
  status,
  mode,
  isAdmin = false,
  hasKnownFailure = false,
}: ConnectionReportPanelProps): ReactElement {
  const hasReport = hasConnectionReport(report);
  const checkedAt = report?.checkedAt?.trim() || null;
  const banner = describeReportBanner(report, {
    mode,
    status,
    isAdmin,
    hasKnownFailure,
  });
  const orderedChecks = sortConnectionChecks(getReportChecks(report));
  const unverifiedSnapshotState = resolveUnverifiedSnapshotState(report);

  const snapshotUnverifiedReasons = new Set<string>();
  if (unverifiedSnapshotState) {
    const snapshotReason = findConnectionCheck(report, 'snapshotRead')?.reason?.trim();
    const systemTablesReason = findConnectionCheck(report, 'systemTables')?.reason?.trim();
    if (snapshotReason) {
      snapshotUnverifiedReasons.add(snapshotReason);
    }
    if (systemTablesReason) {
      snapshotUnverifiedReasons.add(systemTablesReason);
    }
  }

  const nonPassedChecks = orderedChecks.filter((item) => item.status !== 'passed');
  const passedChecks = orderedChecks.filter((item) => item.status === 'passed');

  function resolveCheckFeedback(check: ConnectionCheck): string | null {
    const reasonText = check.reason?.trim() || '';

    if (check.status === 'passed') {
      return null;
    }

    if (check.status === 'failed') {
      return reasonText || getFallbackFailureHint(check.key, isAdmin);
    }

    if (check.status === 'unverified') {
      if (unverifiedSnapshotState) {
        if (check.key === 'snapshotRead' || check.key === 'systemTables') {
          return null;
        }
        if (
          check.key === 'metadata' &&
          (!reasonText || snapshotUnverifiedReasons.has(reasonText))
        ) {
          return null;
        }
      }
      return reasonText || null;
    }

    if (check.status === 'unconfigured' && reasonText && reasonText !== '未配置') {
      return reasonText;
    }

    return null;
  }

  function renderCheckItem(check: ConnectionCheck): ReactElement {
    const meta = getCheckMeta(check.key);
    const display = getCheckStatusDisplay(check);
    const feedbackText = resolveCheckFeedback(check);

    return (
      <li
        key={check.key}
        data-check-key={check.key}
        data-check-status={check.status}
        className={cx(
          styles.checkItem,
          check.status === 'failed' && styles.checkItemFailed,
        )}
      >
        <div className={styles.checkHeader}>
          <span className={styles.checkName}>{meta.label}</span>
          <StatusDot tone={display.tone} label={display.label} />
        </div>

        {feedbackText && (
          <p
            className={cx(
              styles.checkReason,
              check.status === 'failed' && styles.checkReasonFailed,
            )}
          >
            {feedbackText}
          </p>
        )}
      </li>
    );
  }

  return (
    <div className={styles.reportPanel} data-testid="connection-report-panel">
      <div
        className={cx(
          styles.readinessBanner,
          banner.tone === 'bad' && styles.readinessBannerBad,
        )}
      >
        <div className={styles.readinessTop}>
          <StatusDot tone={banner.tone} label={banner.label} />
          <span className={styles.checkedAtInline}>
            {mode === 'preview' ? '检测时间' : '上次检测'}{' '}
            {checkedAt ? (
              <time className={styles.checkedAtValue} dateTime={checkedAt}>
                {formatDateTime(checkedAt)}
              </time>
            ) : (
              <span className={styles.mutedValue}>
                {hasReport ? '时间未知' : '尚未检测'}
              </span>
            )}
          </span>
        </div>
        {banner.note && <p className={styles.readinessDetail}>{banner.note}</p>}
      </div>

      {hasReport && (
        <section aria-label="逐项检测结果" className={styles.checkSection}>
          <h4 className={styles.sectionTitle}>检测项目</h4>
          {orderedChecks.length === 0 ? (
            <p className={styles.mutedNote}>暂未返回检测明细。</p>
          ) : (
            <>
              {nonPassedChecks.length > 0 && (
                <ul className={styles.checkList}>{nonPassedChecks.map(renderCheckItem)}</ul>
              )}

              {passedChecks.length > 0 && (
                <details className={styles.passedChecksDetails}>
                  <summary className={styles.passedChecksSummary}>查看已通过的检测项</summary>
                  <ul className={styles.checkList}>{passedChecks.map(renderCheckItem)}</ul>
                </details>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
