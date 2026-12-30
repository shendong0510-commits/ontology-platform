// 读取回执与引用复核 API 适配层：封装回执详情、按页重读原快照与当前引用复核。
import type {
  CatalogVersion,
  DefinitionReference,
  ObjectKey,
  ObjectReference,
  ReadReceipt,
  ReceiptSource,
  ReferenceCheck,
  ReferenceReview,
  RereadPage,
  ReviewReferences,
  SetReference,
} from './generated/types.gen';
import type { RequestClient } from './requests';

export type {
  CatalogVersion,
  DefinitionReference,
  ObjectKey,
  ObjectReference,
  ReadReceipt,
  ReceiptSource,
  ReferenceCheck,
  ReferenceReview,
  RereadPage,
  ReviewReferences,
  SetReference,
};

export const RECEIPTS_API_PREFIX = '/api/v1/receipts';
export const REFERENCES_REVIEW_ENDPOINT = '/api/v1/references/review';

/** 读取指定回执的读取人、时刻、发布号、表快照来源、已读页数及可重读状态。 */
export async function getReadReceipt(
  requestClient: RequestClient,
  id: string,
  signal?: AbortSignal,
): Promise<ReadReceipt> {
  const url = `${RECEIPTS_API_PREFIX}/${encodeURIComponent(id)}`;
  const response = await requestClient.get<ReadReceipt>(url, { signal });
  const data = response.data;
  return {
    ...data,
    sources: Array.isArray(data.sources) ? data.sources : [],
  };
}

/** 按回执原发布与原读取清单、以当前身份权限重读指定已读页（只读 POST，无业务请求体，不附带幂等键）。 */
export async function rereadReceiptPage(
  requestClient: RequestClient,
  id: string,
  page: number,
  signal?: AbortSignal,
): Promise<RereadPage> {
  const url = `${RECEIPTS_API_PREFIX}/${encodeURIComponent(id)}/pages/${encodeURIComponent(String(page))}/reread`;
  const response = await requestClient.post<RereadPage>(url, undefined, {
    idempotent: false,
    signal,
  });
  const data = response.data;
  return {
    ...data,
    result:
      data.result && typeof data.result === 'object' && !Array.isArray(data.result)
        ? data.result
        : {},
  };
}

/** 按当前发布、新读取清单与当前权限批量复核定义、对象或历史读取回执（只读 POST，不附带幂等键）。 */
export async function reviewReferences(
  requestClient: RequestClient,
  body: ReviewReferences,
  signal?: AbortSignal,
): Promise<ReferenceReview> {
  const response = await requestClient.post<ReferenceReview>(REFERENCES_REVIEW_ENDPOINT, body, {
    idempotent: false,
    signal,
  });
  const data = response.data;
  return {
    ...data,
    items: Array.isArray(data.items) ? data.items : [],
  };
}
