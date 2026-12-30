// 请求头装配：统一处理防跨站令牌、幂等键、ETag 条件写入（If-Match / If-None-Match）。

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export const EMPTY_COLLECTION_ETAG = '"r0"';

export type WritePrecondition =
  | { kind: 'none' }
  | { kind: 'existing-resource'; etag: string }
  | { kind: 'replace-collection'; etag?: string | null }
  | { kind: 'create-domain-member' };

export interface BuildRequestHeadersOptions {
  method: HttpMethod;
  csrfToken?: string | null;
  /** 是否需要附带幂等键；普通写请求默认为 true。 */
  idempotent?: boolean;
  /** 同一用户操作复用的幂等键；不传时按需自动生成。 */
  idempotencyKey?: string;
  precondition?: WritePrecondition;
  extraHeaders?: Record<string, string>;
  hasJsonBody?: boolean;
}

export interface BuiltRequestHeaders {
  headers: Record<string, string>;
  idempotencyKey: string | null;
}

/** 判断请求方法是否属于会改变服务端状态的写请求。 */
export function isWriteMethod(method: HttpMethod): boolean {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

/** 为一次用户写操作生成唯一幂等键；同一操作自动重试时须沿用同一个键。 */
export function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** 按契约解析条件写入头：改已有资源带 If-Match，空集合整体替换带 "r0"，新加域内成员带 If-None-Match: *。 */
export function resolveConditionalHeaders(
  precondition: WritePrecondition | undefined,
): Record<string, string> {
  if (!precondition || precondition.kind === 'none') {
    return {};
  }

  if (precondition.kind === 'existing-resource') {
    const etag = precondition.etag.trim();
    if (!etag) {
      throw new Error('修改已有资源必须提供有效的 ETag 作为 If-Match。');
    }
    return { 'If-Match': etag };
  }

  if (precondition.kind === 'replace-collection') {
    const etag = precondition.etag?.trim();
    return { 'If-Match': etag || EMPTY_COLLECTION_ETAG };
  }

  return { 'If-None-Match': '*' };
}

/** 组装单次请求头并返回本次使用的幂等键，供调用方或重试逻辑复用。 */
export function buildRequestHeaders(options: BuildRequestHeadersOptions): BuiltRequestHeaders {
  const headers: Record<string, string> = {};

  if (options.extraHeaders) {
    for (const [key, value] of Object.entries(options.extraHeaders)) {
      headers[key] = value;
    }
  }

  if (options.hasJsonBody && !('Content-Type' in headers)) {
    headers['Content-Type'] = 'application/json';
  }

  let usedIdempotencyKey: string | null = null;
  if (isWriteMethod(options.method)) {
    const csrf = options.csrfToken?.trim();
    if (csrf) {
      headers['X-CSRF-Token'] = csrf;
    }

    const shouldAttachIdempotency = options.idempotent ?? true;
    if (shouldAttachIdempotency) {
      usedIdempotencyKey = options.idempotencyKey?.trim() || createIdempotencyKey();
      headers['Idempotency-Key'] = usedIdempotencyKey;
    } else {
      delete headers['Idempotency-Key'];
    }

    const conditional = resolveConditionalHeaders(options.precondition);
    Object.assign(headers, conditional);
  }

  return {
    headers,
    idempotencyKey: usedIdempotencyKey,
  };
}
