// 定义使用情况 API 适配层：同源复用生成的 getDefinitionUsage，并将局部 fetch 桥接到 RequestClient。
import {
  type DefinitionUsage,
  getDefinitionUsage as generatedGetDefinitionUsage,
} from './generated';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';

export type { DefinitionUsage };

export const DEFINITION_USAGE_RESOURCE = 'definitions:usage';

/** 生成定义近 30 天使用情况缓存键，按成员、授权代次、业务域、发布号、改动单与定义稳定 ID 隔离。 */
export function buildDefinitionUsageQueryKey(
  scope: QueryKeyScope,
  resource: string,
): ScopedQueryKey {
  return buildQueryKey(DEFINITION_USAGE_RESOURCE, scope, {
    resource: resource.trim(),
  });
}

/** 查询单个已发布定义近 30 天的使用情况，保留 usage=null 与 applications 缺省语义。 */
export async function getDefinitionUsage(
  requestClient: RequestClient,
  resource: string,
  signal?: AbortSignal,
): Promise<DefinitionUsage> {
  const origin = globalThis.location?.origin;
  const baseUrl = origin && origin !== 'null' ? origin : undefined;

  const bridgedFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request && init === undefined ? input : new Request(input, init);
    const parsed = new URL(req.url, baseUrl);
    const response = await requestClient.get<DefinitionUsage>(
      `${parsed.pathname}${parsed.search}`,
      { signal: signal ?? req.signal },
    );
    return Response.json(response.data, { status: response.status });
  };

  const result = await generatedGetDefinitionUsage({
    query: { resource: resource.trim() },
    ...(baseUrl ? { baseUrl } : {}),
    signal,
    throwOnError: true,
    fetch: bridgedFetch,
  });

  return result.data;
}
