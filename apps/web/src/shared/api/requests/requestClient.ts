// 统一业务请求封装：负责在途取消、防跨站与条件写头、幂等重试、授权代次变更检测及防迟到响应串人。
import {
  buildRequestHeaders,
  type HttpMethod,
  isWriteMethod,
  type WritePrecondition,
} from './headers';
import {
  ApiProblemError,
  extractResponseMeta,
  type ParsedProblem,
  parseProblem,
  RequestCancelledError,
  type ResponseMeta,
  StaleSessionResponseError,
} from './problem';
import type { SessionSnapshot } from './sessionTypes';

export interface RequestSessionAdapter {
  getSnapshot: () => SessionSnapshot | null;
  onUnauthorized: (snapshot: SessionSnapshot, problem: ParsedProblem) => void;
  onAuthzGenerationChanged: (snapshot: SessionSnapshot, nextGeneration: number) => void;
}

export interface RequestClientConfig {
  sessionAdapter: RequestSessionAdapter;
  fetchImpl?: typeof fetch;
  defaultRetryDelayMs?: number;
}

export interface ApiRequestOptions {
  url: string;
  method?: HttpMethod;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** 是否需要有效工作台会话，默认 true。 */
  requireSession?: boolean;
  /** 写请求是否附带幂等键，默认 true。 */
  idempotent?: boolean;
  /** 同一用户操作复用的幂等键；省略时按需自动生成并在自动重试中保持不变。 */
  idempotencyKey?: string;
  precondition?: WritePrecondition;
  /** 遇到可重试错误（如 429/503 或 problem.retryable=true）时的最大自动重试次数，默认 0。 */
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface ApiResponse<TData> {
  data: TData;
  meta: ResponseMeta;
  status: number;
  idempotencyKey: string | null;
}

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
}

function sleepWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new RequestCancelledError());
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);

    const onAbort = (): void => {
      globalThis.clearTimeout(timer);
      reject(new RequestCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readResponsePayload(response: Response): Promise<unknown> {
  if (response.status === 204 || response.headers.get('Content-Length') === '0') {
    return undefined;
  }
  const text = await response.text();
  if (!text) {
    return undefined;
  }
  const contentType = response.headers.get('Content-Type') ?? '';
  if (contentType.includes('json') || text.startsWith('{') || text.startsWith('[')) {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }
  return text;
}

/** 统一同源 API 请求客户端：按发起时的成员/代次/会话标记校验响应，杜绝迟到结果污染新会话。 */
export class RequestClient {
  private readonly sessionAdapter: RequestSessionAdapter;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultRetryDelayMs: number;
  private readonly inFlight = new Set<AbortController>();

  constructor(config: RequestClientConfig) {
    this.sessionAdapter = config.sessionAdapter;
    this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.defaultRetryDelayMs = config.defaultRetryDelayMs ?? 120;
  }

  /** 立即取消所有在途请求；用于会话失效与授权代次变更时的清理。 */
  cancelAllInFlight(): void {
    for (const controller of this.inFlight) {
      controller.abort();
    }
    this.inFlight.clear();
  }

  /** 返回当前尚未结束的在途请求数量。 */
  getInFlightCount(): number {
    return this.inFlight.size;
  }

  private isSnapshotCurrent(dispatch: SessionSnapshot | null): boolean {
    if (!dispatch) {
      return true;
    }
    const current = this.sessionAdapter.getSnapshot();
    return (
      current !== null &&
      current.memberId === dispatch.memberId &&
      current.authzGeneration === dispatch.authzGeneration &&
      current.sessionEpoch === dispatch.sessionEpoch
    );
  }

  /** 发起单次或带自动重试的请求，自动附带 CSRF、幂等键与条件写头，并校验版本头与会话一致性。 */
  async request<TData = unknown>(options: ApiRequestOptions): Promise<ApiResponse<TData>> {
    const method: HttpMethod = options.method ?? 'GET';
    const requireSession = options.requireSession ?? true;
    const dispatchSnapshot = requireSession ? this.sessionAdapter.getSnapshot() : null;

    if (requireSession && !dispatchSnapshot) {
      throw new StaleSessionResponseError();
    }

    const hasJsonBody = options.body !== undefined;
    const serializedBody = hasJsonBody ? JSON.stringify(options.body) : undefined;

    // 同一用户操作在首次发起前锁定一次幂等键，后续自动重试沿用同一个键
    const built = buildRequestHeaders({
      method,
      csrfToken: isWriteMethod(method) ? dispatchSnapshot?.csrfToken : null,
      idempotent: options.idempotent,
      idempotencyKey: options.idempotencyKey,
      precondition: options.precondition,
      extraHeaders: options.headers,
      hasJsonBody,
    });

    const maxRetries = Math.max(0, options.maxRetries ?? 0);
    const retryDelayMs = options.retryDelayMs ?? this.defaultRetryDelayMs;

    const controller = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = (): void => {
      controller.abort();
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        throw new RequestCancelledError();
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    this.inFlight.add(controller);

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (controller.signal.aborted) {
          throw new RequestCancelledError();
        }
        if (!this.isSnapshotCurrent(dispatchSnapshot)) {
          throw new StaleSessionResponseError();
        }

        let response: Response;
        try {
          response = await this.fetchImpl(options.url, {
            method,
            headers: built.headers,
            body: serializedBody,
            mode: 'same-origin',
            credentials: 'same-origin',
            signal: controller.signal,
          });
        } catch (error: unknown) {
          if (controller.signal.aborted || isAbortError(error)) {
            throw new RequestCancelledError();
          }
          if (!this.isSnapshotCurrent(dispatchSnapshot)) {
            throw new StaleSessionResponseError();
          }
          const networkProblem = parseProblem(null);
          throw new ApiProblemError(networkProblem, extractResponseMeta());
        }

        if (controller.signal.aborted) {
          throw new RequestCancelledError();
        }
        if (!this.isSnapshotCurrent(dispatchSnapshot)) {
          throw new StaleSessionResponseError();
        }

        const meta = extractResponseMeta(response);
        const payload = await readResponsePayload(response);

        if (controller.signal.aborted) {
          throw new RequestCancelledError();
        }
        if (!this.isSnapshotCurrent(dispatchSnapshot)) {
          throw new StaleSessionResponseError();
        }

        // 中途 401：只通知当前会话刷新，不重放原操作
        if (response.status === 401) {
          const problem = parseProblem(payload, response);
          if (dispatchSnapshot) {
            this.sessionAdapter.onUnauthorized(dispatchSnapshot, problem);
          }
          throw new ApiProblemError(problem, meta);
        }

        // 检测到授权代次变化：立即通知会话层取消在途、清缓存并重取会话，同时丢弃当前响应
        if (
          dispatchSnapshot &&
          meta.authzGeneration !== null &&
          meta.authzGeneration !== dispatchSnapshot.authzGeneration
        ) {
          this.sessionAdapter.onAuthzGenerationChanged(dispatchSnapshot, meta.authzGeneration);
          throw new StaleSessionResponseError({
            versionConflict: response.status === 412,
            requestId: response.status === 412 ? meta.requestId : null,
          });
        }

        if (!response.ok) {
          const problem = parseProblem(payload, response);
          if (problem.retryable && attempt < maxRetries) {
            await sleepWithAbort(retryDelayMs, controller.signal);
            continue;
          }
          throw new ApiProblemError(problem, meta);
        }

        return {
          data: payload as TData,
          meta,
          status: response.status,
          idempotencyKey: built.idempotencyKey,
        };
      }

      throw new ApiProblemError(parseProblem(null), extractResponseMeta());
    } finally {
      this.inFlight.delete(controller);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  /** 发起带会话校验的 GET 请求。 */
  get<TData = unknown>(
    url: string,
    options?: Omit<ApiRequestOptions, 'url' | 'method' | 'body'>,
  ): Promise<ApiResponse<TData>> {
    return this.request<TData>({ ...options, url, method: 'GET' });
  }

  /** 发起带 CSRF 与幂等键的 POST 请求。 */
  post<TData = unknown>(
    url: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, 'url' | 'method' | 'body'>,
  ): Promise<ApiResponse<TData>> {
    return this.request<TData>({ ...options, url, method: 'POST', body });
  }

  /** 发起带 CSRF、幂等键与条件头的 PUT 请求。 */
  put<TData = unknown>(
    url: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, 'url' | 'method' | 'body'>,
  ): Promise<ApiResponse<TData>> {
    return this.request<TData>({ ...options, url, method: 'PUT', body });
  }

  /** 发起带 CSRF、幂等键与条件头的 PATCH 请求。 */
  patch<TData = unknown>(
    url: string,
    body?: unknown,
    options?: Omit<ApiRequestOptions, 'url' | 'method' | 'body'>,
  ): Promise<ApiResponse<TData>> {
    return this.request<TData>({ ...options, url, method: 'PATCH', body });
  }

  /** 发起带 CSRF、幂等键与条件头的 DELETE 请求。 */
  delete<TData = unknown>(
    url: string,
    options?: Omit<ApiRequestOptions, 'url' | 'method'>,
  ): Promise<ApiResponse<TData>> {
    return this.request<TData>({ ...options, url, method: 'DELETE' });
  }
}
