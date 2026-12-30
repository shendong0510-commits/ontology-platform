/**
 * 封装平台健康检查接口，统一校验响应、提取请求编号，并区分主动取消与失败。
 */
import { getHealth } from './generated';

export const HEALTH_ENDPOINT = '/api/v1/health';

export type HealthResult =
  | { state: 'connected'; requestId: string | null }
  | {
      state: 'unavailable';
      kind: 'network' | 'http' | 'unexpected_response';
      httpStatus: number | null;
      requestId: string | null;
    };

function isErrorNamed(value: unknown, name: string): boolean {
  return (value instanceof DOMException || value instanceof Error) && value.name === name;
}

function isCancelled(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return !isErrorNamed(signal.reason, 'TimeoutError');
  }
  return isErrorNamed(error, 'AbortError');
}

function unavailable(
  kind: Extract<HealthResult, { state: 'unavailable' }>['kind'],
  httpStatus: number | null = null,
  requestId: string | null = null,
): HealthResult {
  return { state: 'unavailable', kind, httpStatus, requestId };
}

/**
 * 调用同源 /api/v1/health 检查服务连通状态。
 * 传入 signal 可取消在途请求；主动取消时返回 null，超时与各类失败均返回 unavailable 且不抛错。
 */
export async function checkPlatformHealth(
  signal?: AbortSignal,
): Promise<HealthResult | null> {
  if (signal?.aborted) {
    return isErrorNamed(signal.reason, 'TimeoutError') ? unavailable('network') : null;
  }

  try {
    const { data, error, response } = await getHealth(signal ? { signal } : undefined);
    if (isCancelled(error, signal)) {
      return null;
    }

    const requestId = response?.headers?.get('X-Request-Id')?.trim() || null;
    const httpStatus = typeof response?.status === 'number' ? response.status : null;

    if (error !== undefined || !response?.ok) {
      return unavailable(httpStatus === null ? 'network' : 'http', httpStatus, requestId);
    }
    if (data?.status !== 'ok') {
      return unavailable('unexpected_response', httpStatus, requestId);
    }

    return { state: 'connected', requestId };
  } catch (error: unknown) {
    return isCancelled(error, signal) ? null : unavailable('network');
  }
}
