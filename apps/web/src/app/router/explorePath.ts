// 对象浏览只定位已发布类型。外壳和各入口均从白名单字段构造地址。
export const EXPLORE_PATH = '/explore';

export function buildExplorePath(domainId: string | null, typeId?: string | null): string {
  const params = new URLSearchParams();
  if (domainId) params.set('domain', domainId);
  if (typeId) params.set('type', typeId);
  return params.size ? `${EXPLORE_PATH}?${params}` : EXPLORE_PATH;
}

const STABLE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 仅未指定类型时返回 null。失效分组可能已被外壳回退，不能用回退后的首项代查。 */
export function readExploreType(params: URLSearchParams, selectedDomain: string | null): string | null {
  const types = params.getAll('type');
  if (!types.length) return null;
  const groups = params.getAll('domain');
  if (
    types.length !== 1 || !STABLE_ID.test(types[0]) ||
    groups.length > 1 || (groups.length === 1 && groups[0] !== selectedDomain)
  ) return '';
  return types[0].toLowerCase();
}
