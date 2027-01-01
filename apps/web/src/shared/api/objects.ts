// 对象读取、统计聚合、定义目录与标题预览 API 适配层：封装对象集查询、统计聚合、按原话查找、目录定义补取与已发布列标题样例预览。
import type {
  AggregateGroup,
  AggregateMetric,
  AggregateResult,
  CatalogDefinition,
  CatalogGet,
  CatalogKind,
  CatalogRef,
  CatalogResult,
  CatalogStatus,
  CatalogVersion,
  GroupKey,
  LinkEnd,
  LinkEnds,
  LookupResult,
  MetricResult,
  MissingObject,
  ObjectAggregate,
  ObjectCandidate,
  ObjectDraft,
  ObjectFilter,
  ObjectFreshness,
  ObjectItem,
  ObjectKey,
  ObjectLookup,
  ObjectOrder,
  ObjectQuery,
  ObjectResult,
  ObjectRows,
  ObjectSet,
  ObjectValueIssue,
  QueryValue,
  TitlePreview,
  WithheldColumn,
} from './generated/types.gen';
import type { RequestClient } from './requests';

export type UnlinkedObject = NonNullable<ObjectResult['unlinked']>[number];

export type {
  AggregateGroup,
  AggregateMetric,
  AggregateResult,
  CatalogDefinition,
  CatalogGet,
  CatalogKind,
  CatalogRef,
  CatalogResult,
  CatalogStatus,
  CatalogVersion,
  GroupKey,
  LinkEnd,
  LinkEnds,
  LookupResult,
  MetricResult,
  MissingObject,
  ObjectAggregate,
  ObjectCandidate,
  ObjectDraft,
  ObjectFilter,
  ObjectFreshness,
  ObjectItem,
  ObjectKey,
  ObjectLookup,
  ObjectOrder,
  ObjectQuery,
  ObjectResult,
  ObjectRows,
  ObjectSet,
  ObjectValueIssue,
  QueryValue,
  TitlePreview,
  WithheldColumn,
};

export const OBJECTS_API_PREFIX = '/api/v1/objects';
export const CATALOG_API_PREFIX = '/api/v1/catalog';
export const MODELING_TITLE_PREVIEW_ENDPOINT = '/api/v1/modeling/title-preview';

export const OBJECT_QUERY_ENDPOINT = `${OBJECTS_API_PREFIX}/query`;
export const OBJECT_AGGREGATE_ENDPOINT = `${OBJECTS_API_PREFIX}/aggregate`;
export const OBJECT_LOOKUP_ENDPOINT = `${OBJECTS_API_PREFIX}/lookup`;
export const CATALOG_GET_ENDPOINT = `${CATALOG_API_PREFIX}/get`;

/** 目录返回的 release 是本次读取发布号，与单个定义的修订号分开核对。 */
function checkRelease(expected: number | undefined, actual: number): void {
  if (!Number.isSafeInteger(actual) || actual < 0 || (expected !== undefined && actual !== expected)) {
    throw new Error('返回的发布与本次查询不一致，请重新查询。');
  }
}

/** 翻页请求仍按原参数发送。游标内的读取清单在返回后按上一页核对。 */
export function assertReadContext(
  expected: { release?: number; dataSnapshot?: string },
  actual: { release: number; dataSnapshot: string },
): void {
  checkRelease(expected.release, actual.release);
  if (!actual.dataSnapshot?.trim() ||
      (expected.dataSnapshot !== undefined && actual.dataSnapshot !== expected.dataSnapshot)) {
    throw new Error('返回的读取清单与本次查询不一致，请重新查询。');
  }
}

/** 按发布与读取清单执行对象集查询（只读 POST，附带会话防跨站头，不附带幂等键）。 */
export async function queryObjects(
  requestClient: RequestClient,
  body: ObjectQuery,
  signal?: AbortSignal,
): Promise<ObjectResult> {
  const response = await requestClient.post<ObjectResult>(OBJECT_QUERY_ENDPOINT, body, {
    idempotent: false,
    signal,
  });
  const data = response.data;
  assertReadContext(body, data);
  return {
    ...data,
    rowScope: Array.isArray(data.rowScope) ? data.rowScope : [],
    withheld: Array.isArray(data.withheld) ? data.withheld : [],
    freshness: Array.isArray(data.freshness) ? data.freshness : [],
    issues: Array.isArray(data.issues) ? data.issues : [],
    items: Array.isArray(data.items) ? data.items : [],
    missingKeys: Array.isArray(data.missingKeys) ? data.missingKeys : [],
    ...(Array.isArray(data.unlinked) ? { unlinked: data.unlinked } : {}),
    next: data.next?.trim() || undefined,
  };
}

/** 按发布与读取清单对授权对象集执行分组与聚合统计（只读 POST，附带会话防跨站头，不附带幂等键）。 */
export async function aggregateObjects(
  requestClient: RequestClient,
  body: ObjectAggregate,
  signal?: AbortSignal,
): Promise<AggregateResult> {
  const response = await requestClient.post<AggregateResult>(OBJECT_AGGREGATE_ENDPOINT, body, {
    idempotent: false,
    signal,
  });
  const data = response.data;
  assertReadContext(body, data);
  return {
    ...data,
    rowScope: Array.isArray(data.rowScope) ? data.rowScope : [],
    withheld: Array.isArray(data.withheld) ? data.withheld : [],
    freshness: Array.isArray(data.freshness) ? data.freshness : [],
    issues: Array.isArray(data.issues) ? data.issues : [],
    groups: Array.isArray(data.groups) ? data.groups : [],
    next: data.next?.trim() || undefined,
  };
}

/** 按名称或编码在已发布对象中查找候选（只读 POST，始终传入 constraints 对象）。 */
export async function lookupObjects(
  requestClient: RequestClient,
  body: ObjectLookup,
  signal?: AbortSignal,
): Promise<LookupResult> {
  const payload: ObjectLookup = {
    ...body,
    constraints: body.constraints ?? {},
  };
  const response = await requestClient.post<LookupResult>(OBJECT_LOOKUP_ENDPOINT, payload, {
    idempotent: false,
    signal,
  });
  const data = response.data;
  assertReadContext(body, data);
  return {
    ...data,
    rowScope: Array.isArray(data.rowScope) ? data.rowScope : [],
    withheld: Array.isArray(data.withheld) ? data.withheld : [],
    freshness: Array.isArray(data.freshness) ? data.freshness : [],
    issues: Array.isArray(data.issues) ? data.issues : [],
    items: Array.isArray(data.items) ? data.items : [],
    corrections: Array.isArray(data.corrections) ? data.corrections : [],
    searched: Array.isArray(data.searched) ? data.searched : [],
    next: data.next?.trim() || undefined,
  };
}

/** 按定义种类与稳定 ID 或外部 API 名补取目录定义、lookupRequires 与关联项。 */
export async function getCatalogDefinitions(
  requestClient: RequestClient,
  body: CatalogGet,
  signal?: AbortSignal,
): Promise<CatalogResult> {
  const response = await requestClient.post<CatalogResult>(CATALOG_GET_ENDPOINT, body, {
    idempotent: false,
    signal,
  });
  const data = response.data;
  checkRelease(body.release, data.release);
  return {
    ...data,
    items: Array.isArray(data.items) ? data.items : [],
    missing: Array.isArray(data.missing) ? data.missing : [],
  };
}

/** 按候选对象草稿与当前成员权限预览已发布标题列的少量真实样例（只读 POST，附带防跨站头，不附带幂等键）。 */
export async function previewObjectTitle(
  requestClient: RequestClient,
  body: ObjectDraft,
  signal?: AbortSignal,
): Promise<TitlePreview> {
  const response = await requestClient.post<TitlePreview>(
    MODELING_TITLE_PREVIEW_ENDPOINT,
    body,
    {
      idempotent: false,
      signal,
    },
  );
  const data = response.data;
  return {
    titles: Array.isArray(data?.titles)
      ? data.titles.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [],
    receipt: data?.receipt,
    release: typeof data?.release === 'number' ? data.release : undefined,
    dataSnapshot: data?.dataSnapshot,
  };
}
