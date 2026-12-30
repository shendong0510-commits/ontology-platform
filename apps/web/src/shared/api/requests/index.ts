// 请求封装与缓存键公共导出入口，供工作台外壳与各业务模块复用。
export {
  buildRequestHeaders,
  createIdempotencyKey,
  EMPTY_COLLECTION_ETAG,
  isWriteMethod,
  resolveConditionalHeaders,
  type BuildRequestHeadersOptions,
  type BuiltRequestHeaders,
  type HttpMethod,
  type WritePrecondition,
} from './headers';
export {
  ApiProblemError,
  defaultMessageForStatus,
  extractResponseMeta,
  isAbortOrStaleError,
  parseNonNegativeInt,
  parseProblem,
  RequestCancelledError,
  StaleSessionResponseError,
  type ParsedProblem,
  type ResponseMeta,
} from './problem';
export {
  buildQueryKey,
  normalizeQueryParams,
  type QueryKeyScope,
  type ScopedQueryKey,
} from './queryKeys';
export {
  RequestClient,
  type ApiRequestOptions,
  type ApiResponse,
  type RequestClientConfig,
  type RequestSessionAdapter,
} from './requestClient';
export {
  normalizeSessionResponse,
  type DomainRole,
  type RawSessionResponse,
  type SessionDomain,
  type SessionInitialization,
  type SessionSnapshot,
  type WorkbenchSession,
} from './sessionTypes';
