// TanStack Query 统一缓存键工厂：固定包含成员、授权代次、业务域、发布号、改动单与规范化参数。

export interface QueryKeyScope {
  memberId: string;
  authzGeneration: number;
  domainId: string | null;
  release: number | null;
  changeSetId: string | null;
}

/** 递归规范化查询参数键顺序，确保相同语义的对象参数命中同一个缓存键。 */
export function normalizeQueryParams(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map(normalizeQueryParams);
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        normalized[key] = normalizeQueryParams(entry);
      }
    }
    return normalized;
  }
  return value;
}

export type ScopedQueryKey = readonly [
  string,
  {
    memberId: string;
    authzGeneration: number;
    domainId: string | null;
    release: number | null;
    changeSetId: string | null;
  },
  unknown,
];

/** 生成受身份与版本作用域隔离的查询缓存键，防止换人或代次变更后读到旧缓存。 */
export function buildQueryKey(
  resource: string,
  scope: QueryKeyScope,
  params?: unknown,
): ScopedQueryKey {
  return [
    resource,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: scope.domainId,
      release: scope.release,
      changeSetId: scope.changeSetId,
    },
    normalizeQueryParams(params),
  ] as const;
}
