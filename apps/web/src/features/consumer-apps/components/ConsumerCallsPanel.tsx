// 消费应用近 30 天（UTC）调用情况面板：仅管理员可见，按工具与结果汇总调用次数及参数错误/未找到占比。
import { useQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { useRequestClient } from '../../../app/session/SessionContext';
import { shouldIgnoreReadError, toUiError } from '../../../shared/api/accessApi';
import { buildConsumerCallsQueryKey, getConsumerCalls } from '../../../shared/api/consumers';
import { Button, EmptyState, ErrorNotice, IconRefresh } from '../../../shared/ui';
import { formatConsumerTime } from '../model/consumerValidation';
import styles from '../ConsumerAppsPage.module.css';

export interface ConsumerCallsPanelProps {
  appId: string;
  canManage: boolean;
}

const CALL_RESULT_LABELS: Readonly<Record<string, string>> = {
  ok: '成功',
  invalid_input: '参数错误',
  not_found: '未找到',
  property_not_released: '敏感字段未开放',
  forbidden: '无权限',
  unauthorized: '未认证',
  conflict: '状态冲突',
  rate_limited: '频率受限',
  error: '服务异常',
};

function formatInvalidErrorRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) {
    return '—';
  }
  const percent = rate * 100;
  if (percent === 0) {
    return '0%';
  }
  if (percent < 0.1) {
    return `${Number(percent.toFixed(2))}%`;
  }
  return `${Number(percent.toFixed(1))}%`;
}

function isInvalidOrNotFoundResult(result: string): boolean {
  return result === 'invalid_input' || result === 'not_found';
}

/** 渲染管理员专属的近 30 天（UTC）调用情况统计；零调用展示空态，不把空占比显示为 0%。 */
export function ConsumerCallsPanel({ appId, canManage }: ConsumerCallsPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const { queryScope } = useWorkspace();

  const query = useQuery({
    queryKey: buildConsumerCallsQueryKey(queryScope, appId),
    enabled: canManage && Boolean(appId),
    staleTime: 0,
    gcTime: 0,
    queryFn: ({ signal }) => getConsumerCalls(requestClient, appId, signal),
  });

  if (!canManage) {
    return <EmptyState message="无权查看调用情况。" />;
  }

  if (query.isError && !shouldIgnoreReadError(query.error)) {
    const parsed = toUiError(query.error, '调用情况加载失败。');
    return (
      <ErrorNotice
        message={parsed.message}
        requestId={parsed.requestId ?? undefined}
        action={
          <Button
            size="sm"
            onClick={() => {
              void query.refetch();
            }}
          >
            重试
          </Button>
        }
      />
    );
  }

  if (query.isPending || query.isError || !query.data) {
    return (
      <div role="status" className={styles.loadingState}>
        正在加载调用情况…
      </div>
    );
  }

  const report = query.data;
  const hasAnyCalls = report.calls > 0 || report.items.length > 0;

  return (
    <div className={styles.sectionBlock}>
      <div className={styles.sectionToolbar}>
        <div className={styles.toolbarMeta}>
          <span>近 30 天（UTC）</span>
          <span className={styles.metaSep} aria-hidden="true">
            ·
          </span>
          <span>截至 {formatConsumerTime(report.asOf, 'minute')}</span>
        </div>

        <Button
          size="sm"
          kind="secondary"
          icon={IconRefresh}
          loading={query.isFetching}
          onClick={() => {
            void query.refetch();
          }}
        >
          刷新
        </Button>
      </div>

      {!hasAnyCalls ? (
        <EmptyState message="暂无调用记录。" />
      ) : (
        <>
          <div className={styles.callsSummaryBar}>
            <div className={styles.summaryDatum}>
              <span className={styles.summaryLabel}>总调用</span>
              <span className={styles.summaryValue}>{report.calls.toLocaleString('zh-CN')}</span>
            </div>
            <div className={styles.summaryDatum}>
              <span className={styles.summaryLabel}>参数错误与未找到</span>
              <span className={styles.summaryValue}>{report.invalid.toLocaleString('zh-CN')}</span>
            </div>
            <div className={styles.summaryDatum}>
              <span className={styles.summaryLabel}>参数错误与未找到占比</span>
              <span className={styles.summaryValue}>
                {formatInvalidErrorRate(report.errorRate)}
              </span>
            </div>
          </div>

          {report.items.length === 0 ? (
            <div className={styles.inlineEmpty}>暂无按工具拆分的调用明细。</div>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">工具</th>
                    <th scope="col">结果</th>
                    <th scope="col" className={styles.numCol}>
                      调用次数
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {report.items.map((item) => {
                    const label = CALL_RESULT_LABELS[item.result];
                    const warnResult = isInvalidOrNotFoundResult(item.result);
                    return (
                      <tr key={`${item.tool}:${item.result}`}>
                        <td>
                          <code className={styles.monoStrong}>{item.tool}</code>
                        </td>
                        <td>
                          <div className={styles.tagRow}>
                            {label && (
                              <span
                                className={
                                  warnResult
                                    ? styles.tagWarn
                                    : item.result === 'ok'
                                      ? styles.tagInfo
                                      : styles.tagNeutral
                                }
                              >
                                {label}
                              </span>
                            )}
                            {item.result !== 'ok' && (
                              <code className={styles.monoMuted}>{item.result}</code>
                            )}
                          </div>
                        </td>
                        <td className={styles.numCell}>{item.calls.toLocaleString('zh-CN')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
