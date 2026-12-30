// 身份与权限页面的外部数据来源接入点：供数据接入与建模模块注入连接列表和定义目录，未注册时不发起未登记请求。
import type { RequestClient } from './requests';

export interface AccessSourceContext {
  requestClient: RequestClient;
  signal?: AbortSignal;
  /** 续读分页来源时透传的游标；不传时默认自动按 next 续读完整集合。 */
  cursor?: string;
}

/**
 * 已启用的数据连接摘要。
 * 约定：数据接入模块负责筛选真实列表，仅返回当前已启用的数据连接摘要；
 * 检测记录、全部停用或已删除时返回空列表，身份与权限侧不自行解释状态字段或检测结果含义。
 */
export interface ConnectionSummary {
  id: string;
  name?: string;
  status?: string;
}

export interface ConnectionListResult {
  items: readonly ConnectionSummary[];
  next?: string;
}

export type DefinitionCatalogKind = 'plant-scoped-type' | 'sensitive-property';

export interface DefinitionCatalogItem {
  /** 定义类型：按厂隔离的对象类型或敏感属性。 */
  kind: DefinitionCatalogKind;
  /** 稳定标识（对象类型 ID 或敏感属性 ID）。 */
  id: string;
  /** 界面展示名称。 */
  name: string;
  /** 归属业务域 ID。 */
  domainId: string;
  /** 可选所属对象类型显示名，供敏感属性列表展示上下文。 */
  objectTypeName?: string;
}

export interface DefinitionListResult {
  items: readonly DefinitionCatalogItem[];
  next?: string;
}

export type ListConnectionsFn = (
  context: AccessSourceContext,
) => Promise<ConnectionListResult>;

export type ListDefinitionsFn = (
  context: AccessSourceContext,
) => Promise<DefinitionListResult>;

export interface AccessDataSources {
  listConnections?: ListConnectionsFn;
  listDefinitions?: ListDefinitionsFn;
}

export interface AccessSourcesSnapshot {
  version: number;
  hasConnections: boolean;
  hasDefinitions: boolean;
}

let registeredSources: AccessDataSources = {};
let snapshot: AccessSourcesSnapshot = {
  version: 0,
  hasConnections: false,
  hasDefinitions: false,
};
const listeners = new Set<() => void>();

function updateSnapshot(): void {
  snapshot = {
    version: snapshot.version + 1,
    hasConnections: typeof registeredSources.listConnections === 'function',
    hasDefinitions: typeof registeredSources.listDefinitions === 'function',
  };
  for (const listener of listeners) {
    listener();
  }
}

/** 注册外部数据连接列表或定义目录查询实现，返回注销函数以便模块卸载或隔离清理。 */
export function registerAccessSources(sources: AccessDataSources): () => void {
  registeredSources = {
    ...registeredSources,
    ...sources,
  };
  updateSnapshot();

  return () => {
    const next: AccessDataSources = { ...registeredSources };
    if (sources.listConnections && next.listConnections === sources.listConnections) {
      delete next.listConnections;
    }
    if (sources.listDefinitions && next.listDefinitions === sources.listDefinitions) {
      delete next.listDefinitions;
    }
    registeredSources = next;
    updateSnapshot();
  };
}

/** 重置全部已注册外部来源，恢复默认未接入状态。 */
export function resetAccessSources(): void {
  registeredSources = {};
  updateSnapshot();
}

/** 读取当前来源注册状态快照，可供 useSyncExternalStore 订阅。 */
export function getAccessSourcesSnapshot(): AccessSourcesSnapshot {
  return snapshot;
}

/** 订阅外部来源注册变更。 */
export function subscribeAccessSources(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function drainSourcePages<TItem>(
  fetchPage: (cursor?: string) => Promise<{ items: readonly TItem[]; next?: string }>,
  getKey: (item: TItem) => string,
): Promise<{ items: TItem[] }> {
  const items: TItem[] = [];
  const seenKeys = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  while (true) {
    const page = await fetchPage(cursor);
    for (const item of page.items) {
      const key = getKey(item);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        items.push(item);
      }
    }

    const next = page.next?.trim();
    if (!next) {
      break;
    }
    if (seenCursors.has(next)) {
      throw new Error('列表分页游标异常，已中止读取以避免遗漏数据，请重试。');
    }
    seenCursors.add(next);
    cursor = next;
  }

  return { items };
}

/**
 * 查询已启用的数据连接列表；未注册来源时返回空集合，未显式传 cursor 时自动按 next 续读完整列表。
 * 约定：数据接入来源仅返回已启用连接摘要；检测记录、全部停用或已删除时返回空列表，使用方仅据此 items.length 判定是否已有可用连接。
 */
export async function listConnections(
  context: AccessSourceContext,
): Promise<ConnectionListResult> {
  const fetcher = registeredSources.listConnections;
  if (!fetcher) {
    return { items: [] };
  }
  if (context.cursor !== undefined) {
    return fetcher(context);
  }
  return drainSourcePages(
    (cursor) => fetcher({ ...context, cursor }),
    (item) => item.id,
  );
}

/** 查询按厂类型与敏感属性定义目录；未注册来源时返回空集合，未显式传 cursor 时自动按 next 续读完整目录。 */
export async function listDefinitions(
  context: AccessSourceContext,
): Promise<DefinitionListResult> {
  const fetcher = registeredSources.listDefinitions;
  if (!fetcher) {
    return { items: [] };
  }
  if (context.cursor !== undefined) {
    return fetcher(context);
  }
  return drainSourcePages(
    (cursor) => fetcher({ ...context, cursor }),
    (item) => `${item.kind}:${item.id}`,
  );
}

export interface SplitDefinitionCatalog {
  plantScopedTypes: DefinitionCatalogItem[];
  sensitiveProperties: DefinitionCatalogItem[];
  hasDataScopeDefinitions: boolean;
}

/** 将定义目录拆分为按厂类型与敏感属性，并判定是否应展示数据范围页签。 */
export function splitDefinitionCatalog(
  result: DefinitionListResult | undefined,
): SplitDefinitionCatalog {
  const items = result?.items ?? [];
  const plantScopedTypes: DefinitionCatalogItem[] = [];
  const sensitiveProperties: DefinitionCatalogItem[] = [];

  for (const item of items) {
    if (item.kind === 'plant-scoped-type') {
      plantScopedTypes.push(item);
    } else if (item.kind === 'sensitive-property') {
      sensitiveProperties.push(item);
    }
  }

  return {
    plantScopedTypes,
    sensitiveProperties,
    hasDataScopeDefinitions: plantScopedTypes.length > 0 || sensitiveProperties.length > 0,
  };
}
