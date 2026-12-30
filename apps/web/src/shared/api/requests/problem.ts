// 接口响应元信息与 Problem Details 解析：提取版本头、请求编号并统一构造可读错误。
import type { Problem } from '../generated';

export interface ResponseMeta {
  requestId: string | null;
  release: number | null;
  authzGeneration: number | null;
  etag: string | null;
  idempotentReplayed: boolean;
}

export interface ParsedProblem {
  status: number;
  code: string;
  title: string;
  detail: string;
  requestId: string | null;
  retryable: boolean;
  step?: string;
  runId?: string;
  fieldErrors: Array<{ pointer: string; reason: string }>;
}

/** 将响应头字符串解析为非负整数；缺失或格式无效时返回 null。 */
export function parseNonNegativeInt(raw: string | null | undefined): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** 从 HTTP 响应头提取追踪编号、发布号、授权代次、ETag 与幂等重放标记。 */
export function extractResponseMeta(response?: Response): ResponseMeta {
  const headers = response?.headers;
  return {
    requestId: headers?.get('X-Request-Id')?.trim() || null,
    release: parseNonNegativeInt(headers?.get('X-Release')),
    authzGeneration: parseNonNegativeInt(headers?.get('X-Authz-Generation')),
    etag: headers?.get('ETag')?.trim() || null,
    idempotentReplayed: headers?.get('Idempotent-Replayed')?.trim().toLowerCase() === 'true',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 根据状态码给出面向用户的兜底中文说明，不暴露堆栈或底层协议细节。 */
export function defaultMessageForStatus(status: number): string {
  if (status === 401) {
    return '当前会话已失效，请重试。';
  }
  if (status === 403) {
    return '你没有执行该操作的权限。';
  }
  if (status === 404) {
    return '未找到对应内容，可能已被移除或无权查看。';
  }
  if (status === 409) {
    return '当前状态已变化，请刷新页面后重试。';
  }
  if (status === 412 || status === 428) {
    return '内容版本已更新，请刷新后重新提交。';
  }
  if (status === 422) {
    return '提交的信息存在不合法字段，请检查后重试。';
  }
  if (status === 429) {
    return '请求过于频繁，请稍后重试。';
  }
  if (status === 503) {
    return '依赖服务暂时不可用，请稍后重试。';
  }
  if (status === 0) {
    return '无法连接到平台服务，请检查网络或服务状态后重试。';
  }
  return '请求处理失败，请稍后重试。';
}

/** 解析 RFC 9457 Problem Details 响应体，缺失字段时按响应头与状态码安全补齐。 */
export function parseProblem(raw: unknown, response?: Response): ParsedProblem {
  const meta = extractResponseMeta(response);
  const fallbackStatus = typeof response?.status === 'number' ? response.status : 0;

  if (isRecord(raw)) {
    const candidate = raw as Partial<Problem>;
    const status = typeof candidate.status === 'number' ? candidate.status : fallbackStatus;
    const code =
      typeof candidate.code === 'string' && candidate.code.trim()
        ? candidate.code.trim()
        : status === 0
          ? 'network_error'
          : 'http_error';
    const title =
      typeof candidate.title === 'string' && candidate.title.trim()
        ? candidate.title.trim()
        : defaultMessageForStatus(status);
    const detail =
      typeof candidate.detail === 'string' && candidate.detail.trim()
        ? candidate.detail.trim()
        : title;
    const requestId =
      typeof candidate.requestId === 'string' && candidate.requestId.trim()
        ? candidate.requestId.trim()
        : meta.requestId;
    const retryable =
      typeof candidate.retryable === 'boolean'
        ? candidate.retryable
        : status === 429 || status === 503;
    const step =
      typeof candidate.step === 'string' && candidate.step.trim()
        ? candidate.step.trim()
        : undefined;
    const runId =
      typeof candidate.runId === 'string' && candidate.runId.trim()
        ? candidate.runId.trim()
        : undefined;

    const fieldErrors: Array<{ pointer: string; reason: string }> = [];
    if (Array.isArray(candidate.fieldErrors)) {
      for (const item of candidate.fieldErrors) {
        if (
          isRecord(item) &&
          typeof item.pointer === 'string' &&
          typeof item.reason === 'string'
        ) {
          fieldErrors.push({ pointer: item.pointer, reason: item.reason });
        }
      }
    }

    return {
      status,
      code,
      title,
      detail,
      requestId,
      retryable,
      ...(step !== undefined ? { step } : {}),
      ...(runId !== undefined ? { runId } : {}),
      fieldErrors,
    };
  }

  const fallbackMessage = defaultMessageForStatus(fallbackStatus);
  return {
    status: fallbackStatus,
    code: fallbackStatus === 0 ? 'network_error' : 'http_error',
    title: fallbackMessage,
    detail: fallbackMessage,
    requestId: meta.requestId,
    retryable: fallbackStatus === 429 || fallbackStatus === 503,
    fieldErrors: [],
  };
}

/** 业务或接口失败时抛出的结构化错误，便于界面只展示一句话并折叠请求编号。 */
export class ApiProblemError extends Error {
  readonly problem: ParsedProblem;
  readonly meta: ResponseMeta;

  constructor(problem: ParsedProblem, meta: ResponseMeta) {
    super(problem.detail || problem.title);
    this.name = 'ApiProblemError';
    this.problem = problem;
    this.meta = meta;
  }
}

export interface StaleSessionResponseErrorOptions {
  /** 丢弃的响应是否为 412 版本冲突（仅携带状态信号，不含旧业务正文）。 */
  versionConflict?: boolean;
  /** 版本冲突时附带的可追踪请求编号。 */
  requestId?: string | null;
}

/** 响应回来时会话成员、授权代次或会话标记已变，为避免污染新会话而丢弃该响应。 */
export class StaleSessionResponseError extends Error {
  readonly versionConflict: boolean;
  readonly requestId: string | null;

  constructor(options?: StaleSessionResponseErrorOptions) {
    super(
      options?.versionConflict
        ? '内容版本已更新，请重新载入后再修改。'
        : '响应所属会话已过期，已忽略本次结果。',
    );
    this.name = 'StaleSessionResponseError';
    this.versionConflict = Boolean(options?.versionConflict);
    this.requestId = options?.versionConflict ? (options.requestId ?? null) : null;
  }
}

/** 请求因切换账号、刷新权限或组件卸载而被主动取消时抛出的错误。 */
export class RequestCancelledError extends Error {
  constructor() {
    super('请求已取消。');
    this.name = 'RequestCancelledError';
  }
}

/** 判断未知异常是否属于主动取消或已过期会话丢弃。 */
export function isAbortOrStaleError(error: unknown): boolean {
  if (error instanceof RequestCancelledError || error instanceof StaleSessionResponseError) {
    return true;
  }
  return (error instanceof DOMException || error instanceof Error) && error.name === 'AbortError';
}
