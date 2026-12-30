// 检查运行读取适配：供送审轮询、审批证据查看与健康检查复用同一 /api/v1/checks/runs/{id} 契约。
import { buildUrlWithQuery } from './accessApi';
import type { HealthReport } from './generated';
import type { RequestClient } from './requests';

/** 按检查运行编号读取进度、可见统计与单页问题清单；续页时按需传入 cursor。 */
export async function getCheckRun(
  requestClient: RequestClient,
  runId: string,
  signal?: AbortSignal,
  cursor?: string,
): Promise<HealthReport> {
  const url = buildUrlWithQuery(`/api/v1/checks/runs/${encodeURIComponent(runId)}`, {
    cursor: cursor?.trim() || undefined,
  });
  const response = await requestClient.get<HealthReport>(url, { signal });
  return {
    run: response.data?.run,
    latest: response.data?.latest,
    counts: response.data?.counts,
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}
