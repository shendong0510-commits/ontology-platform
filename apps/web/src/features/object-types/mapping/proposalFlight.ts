// 建模建议共享在途请求管理：快速切表时真正中止过时 HTTP 请求，选同表进入下一步时无缝复用同一在途请求，避免重复扫描。
import type { QueryClient } from '@tanstack/react-query';
import {
  buildModelingProposalQueryKey,
  type ObjectProposal,
  type ProposalRequest,
  proposeObjectType,
} from '../../../shared/api/definitions';
import type { QueryKeyScope, RequestClient } from '../../../shared/api/requests';

const PROPOSAL_FRESH_MS = 30_000;

interface SharedProposalFlight {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly controller: AbortController;
  readonly promise: Promise<ObjectProposal>;
  readonly waiters: Set<symbol>;
}

const inFlightProposals = new Map<string, SharedProposalFlight>();

/** 构造包含完整授权、发布号、目标域、表 ID 与修订号的在途建议请求键。 */
export function buildProposalFlightKey(
  scope: QueryKeyScope,
  params: ProposalRequest,
): string {
  return JSON.stringify(buildModelingProposalQueryKey(scope, params));
}

/** 成员或授权代次变化时立即中止其他身份/代次的在途建议请求。 */
export function abortOtherAuthProposalFlights(
  memberId: string,
  authzGeneration: number,
): void {
  for (const [key, flight] of inFlightProposals.entries()) {
    if (flight.memberId !== memberId || flight.authzGeneration !== authzGeneration) {
      flight.controller.abort();
      inFlightProposals.delete(key);
    }
  }
}

/** 主动释放不再保留的在途建议请求（例如离开选表器或关闭向导）。 */
export function releaseProposalFlightIfIdle(flightKey: string): void {
  const flight = inFlightProposals.get(flightKey);
  if (!flight || flight.waiters.size > 0) {
    return;
  }
  flight.controller.abort();
  inFlightProposals.delete(flightKey);
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Request aborted', 'AbortError');
  }
  const error = new Error('Request aborted');
  error.name = 'AbortError';
  return error;
}

export interface FetchSharedProposalOptions {
  readonly queryClient: QueryClient;
  readonly requestClient: RequestClient;
  readonly queryScope: QueryKeyScope;
  readonly params: ProposalRequest;
  readonly signal?: AbortSignal;
  /** 返回 true 表示同表正交接给向导下一步，此时原等待方卸载不中止共享 HTTP 请求。 */
  readonly isRetained?: (flightKey: string) => boolean;
}

/**
 * 读取或复用同作用域、同表与同修订的 POST /modeling/proposals：
 * - 命中有效缓存直接返回；
 * - 已有同键在途请求则复用同一 Promise；
 * - 调用方 signal 取消且无其他等待方、也非正交接给下一步时，立即中止底层 HTTP 请求。
 */
export function fetchSharedProposal({
  queryClient,
  requestClient,
  queryScope,
  params,
  signal,
  isRetained,
}: FetchSharedProposalOptions): Promise<ObjectProposal> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const queryKey = buildModelingProposalQueryKey(queryScope, params);
  const queryState = queryClient.getQueryState<ObjectProposal>(queryKey);
  if (
    queryState?.data &&
    !queryState.isInvalidated &&
    Date.now() - queryState.dataUpdatedAt < PROPOSAL_FRESH_MS
  ) {
    return Promise.resolve(queryState.data);
  }

  const flightKey = JSON.stringify(queryKey);
  const waiterToken = Symbol('proposal-waiter');

  let flight = inFlightProposals.get(flightKey);
  if (!flight || flight.controller.signal.aborted) {
    const controller = new AbortController();
    const promise = proposeObjectType(requestClient, params, controller.signal)
      .then((result) => {
        queryClient.setQueryData(queryKey, result);
        return result;
      })
      .finally(() => {
        if (inFlightProposals.get(flightKey)?.controller === controller) {
          inFlightProposals.delete(flightKey);
        }
      });

    flight = {
      memberId: queryScope.memberId,
      authzGeneration: queryScope.authzGeneration,
      controller,
      promise,
      waiters: new Set<symbol>(),
    };
    inFlightProposals.set(flightKey, flight);
  }

  flight.waiters.add(waiterToken);
  const activeFlight = flight;

  return new Promise<ObjectProposal>((resolve, reject) => {
    let settled = false;

    const cleanupWaiter = (): void => {
      activeFlight.waiters.delete(waiterToken);
      if (signal) {
        signal.removeEventListener('abort', handleAbort);
      }
    };

    const handleAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupWaiter();
      reject(createAbortError());

      // 等待一个微任务，以便“使用此表并继续”完成同表向导交接；非交接切表时立即真正中止底层请求
      queueMicrotask(() => {
        if (
          inFlightProposals.get(flightKey) === activeFlight &&
          activeFlight.waiters.size === 0 &&
          !isRetained?.(flightKey)
        ) {
          activeFlight.controller.abort();
          inFlightProposals.delete(flightKey);
        }
      });
    };

    if (signal) {
      signal.addEventListener('abort', handleAbort, { once: true });
    }

    activeFlight.promise.then(
      (result) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupWaiter();
        resolve(result);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupWaiter();
        reject(error);
      },
    );
  });
}
