// 行动类型 API 适配层：封装行动分页列表、详情、草稿新建与条件保存、试运行及按需引用解析。
import type { QueryClient } from '@tanstack/react-query';
import {
  CHANGES_DRAFTS_API_PREFIX,
  checkDefinitionName,
  type CheckDefinitionNameParams,
  DEFINITION_RESOURCES,
  DEFINITIONS_API_PREFIX,
  formatDefinitionRevisionEtag,
  getDefinition,
  listDefinitions,
  type SaveObjectDraftPrecondition,
} from './definitions';
import type {
  ActionCandidates,
  ActionCondition,
  ActionDefault,
  ActionDetail,
  ActionDraft,
  ActionDraftReceipt,
  ActionField,
  ActionParameter,
  ActionRoles,
  ActionScalar,
  ActionTrialChange,
  ActionTrialInput,
  ActionTrialResult,
  ActionValues,
  ActionVersion,
  DefinitionDetail,
  DefinitionHit,
  DefinitionHits,
  DefinitionLabels,
  DefinitionNameCheck,
  DefinitionPage,
  DefinitionStatus,
  DefinitionSummary,
  DraftFinding,
  LinkCardinality,
  LinkDetail,
  LinkSummary,
  ObjectDraft,
  PropertyBaseType,
  PropertyDraft,
  SavedActionDraft,
} from './generated/types.gen';
import { getLink, listLinks } from './links';
import {
  ApiProblemError,
  buildQueryKey,
  isAbortOrStaleError,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
  type WorkbenchSession,
} from './requests';

export type {
  ActionCandidates,
  ActionCondition,
  ActionDefault,
  ActionDetail,
  ActionDraft,
  ActionDraftReceipt,
  ActionField,
  ActionParameter,
  ActionRoles,
  ActionScalar,
  ActionTrialChange,
  ActionTrialInput,
  ActionTrialResult,
  ActionValues,
  ActionVersion,
  DefinitionHit,
  DefinitionHits,
  DefinitionLabels,
  DefinitionNameCheck,
  DefinitionPage,
  DefinitionStatus,
  DefinitionSummary,
  DraftFinding,
  LinkCardinality,
  LinkSummary,
  ObjectDraft,
  PropertyBaseType,
  PropertyDraft,
  SavedActionDraft,
};

export const ACTION_TYPES_API_PREFIX = '/api/v1/action-types';

export const ACTION_TYPE_RESOURCES = {
  list: 'action-types:list',
  detail: 'action-types:detail',
  references: 'action-types:references',
  objectCatalog: 'action-types:object-catalog',
  objectBundle: 'action-types:object-bundle',
} as const;

export type ActionManualDocument = Exclude<ActionDetail['document'], SavedActionDraft>;

export interface ActionTypeQueryKeyOptions {
  /** 当前工作台所选域值（具体域 ID、__all__ 或 null），用于隔离缓存作用域。 */
  domainScope: string | null;
}

export interface ListActionTypesParams {
  change?: string | null;
  domainId?: string | null;
  objectType?: string | null;
  label?: string | null;
  status?: DefinitionStatus | null;
  q?: string | null;
  pageSize?: number;
  cursor?: string | null;
}

export interface GetActionTypeDetailOptions {
  change?: string | null;
  signal?: AbortSignal;
}

export interface ActionDetailRecord {
  data: ActionDetail;
  /** 本单已保存草稿的单项强 ETag；已发布基线无本单草稿时为 null。 */
  etag: string | null;
  headerRelease: number | null;
}

export interface CreateActionDraftOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface SaveActionDraftOptions {
  precondition: SaveObjectDraftPrecondition;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ActionDraftSaveResult {
  receipt: ActionDraftReceipt;
  etag: string;
  idempotentReplayed: boolean;
}

/** 指向某个外键属性的链接摘要（to 端即该属性所属对象类型，from 端即被引用的对象类型）。 */
export interface ForeignKeyLinkInfo {
  readonly linkId: string;
  readonly linkName: string;
  readonly propertyId: string;
  readonly fromObjectTypeId: string;
  readonly fromName: string;
  readonly fromApiName?: string;
  readonly cardinality: LinkCardinality;
  readonly isOneToOne: boolean;
}

/** 行动建模与试运行按需解析出的单个对象类型完整包。 */
export interface ResolvedActionObjectBundle {
  readonly id: string;
  readonly detail: DefinitionDetail;
  readonly document: ObjectDraft;
  /** 本对象是否已存在于当前发布版中（仅未发布的纯行动供数对象允许填写试运行示例）。 */
  readonly isPublished: boolean;
  /** 若对象已发布，记录当前发布版中的对象 API 名与查找前提，避免草稿改名导致 lookup 失配。 */
  readonly publishedApiName?: string;
  readonly publishedLookupRequires?: ObjectDraft['lookupRequires'];
  /** 本对象作为终点（to）的外键属性 -> 外键链接信息映射。 */
  readonly foreignKeyLinks: ReadonlyMap<string, ForeignKeyLinkInfo>;
}

export interface ActionReferenceBundle {
  readonly objects: ReadonlyMap<string, ResolvedActionObjectBundle>;
}

export const EMPTY_ACTION_REFERENCES: ActionReferenceBundle = {
  objects: new Map(),
};

const MAX_OBJECT_LINK_PAGES = 20;

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function buildUrlWithQuery(
  pathname: string,
  params: Record<string, string | number | undefined | null>,
  label?: string | null,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) {
      continue;
    }
    const text = String(value);
    if (text.length === 0) {
      continue;
    }
    search.set(key, text);
  }
  if (label !== undefined && label !== null) {
    search.set('label', label);
  }
  const query = search.toString();
  return query ? `${pathname}?${query}` : pathname;
}

function normalizeHitsResponse(data: DefinitionHits | undefined): DefinitionHits {
  return {
    kind: 'definitions',
    changeId: data?.changeId,
    changeRevision: data?.changeRevision,
    items: Array.isArray(data?.items) ? data.items : [],
    next: data?.next?.trim() || undefined,
  };
}

/** 严格依据 model 标记与文档结构判断行动详情是否为建模视图。 */
export function isModelingActionDetail(
  detail: ActionDetail | null | undefined,
): detail is ActionDetail & { model: true; document: SavedActionDraft } {
  return Boolean(
    detail &&
      detail.model &&
      detail.document &&
      detail.document.kind === 'actionType' &&
      'template' in detail.document &&
      'objectType' in detail.document &&
      'parameters' in detail.document &&
      'conditions' in detail.document,
  );
}

/** 判定当前成员在指定业务域是否具备试运行资格（本域建模者、负责人、管理员或服务端显式下发 action.test_run）。 */
export function canTestRunActionInDomain(
  session: WorkbenchSession,
  domainId: string,
): boolean {
  if (session.member.isAdmin) {
    return true;
  }
  const matched = session.domains.find((domain) => domain.id === domainId);
  if (!matched) {
    return false;
  }
  if (matched.operations.includes('action.test_run')) {
    return true;
  }
  return matched.isOwner || matched.role === 'modeler';
}

/** 生成行动类型分页列表缓存键。 */
export function buildActionTypesListQueryKey(
  scope: QueryKeyScope,
  params: {
    changeId: string | null;
    domainId: string | null;
    objectType?: string | null;
    label?: string | null;
    status?: DefinitionStatus | null;
    q: string;
    cursor: string | null;
    pageSize: number;
  },
  options: ActionTypeQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    ACTION_TYPE_RESOURCES.list,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      changeId: params.changeId,
      domainId: params.domainId,
      objectType: params.objectType ?? null,
      label: params.label ?? null,
      status: params.status ?? null,
      q: params.q.trim() || null,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

/** 生成单条行动类型详情缓存键。 */
export function buildActionTypeDetailQueryKey(
  scope: QueryKeyScope,
  id: string,
  changeId: string | null,
  options: ActionTypeQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    ACTION_TYPE_RESOURCES.detail,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: changeId,
    },
    {
      id,
      changeId,
    },
  );
}

/** 生成行动引用对象及其外键链接解析缓存键。 */
export function buildActionTypeReferencesQueryKey(
  scope: QueryKeyScope,
  objectTypeIds: readonly string[],
  changeId: string | null,
  options: ActionTypeQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    ACTION_TYPE_RESOURCES.references,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: changeId,
    },
    {
      changeId,
      objectTypeIds: [...new Set(objectTypeIds.filter((id) => Boolean(id.trim())))].sort(),
    },
  );
}

/** 生成向导/选择器可见对象类型分页缓存键（不按当前域收窄，以便选择跨域可见类型）。 */
export function buildActionObjectCatalogQueryKey(
  scope: QueryKeyScope,
  params: {
    changeId: string | null;
    domainId: string | null;
    q: string;
    cursor: string | null;
    pageSize: number;
  },
  options: ActionTypeQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    ACTION_TYPE_RESOURCES.objectCatalog,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      changeId: params.changeId,
      domainId: params.domainId,
      q: params.q.trim() || null,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

/** 生成单个对象类型详情及外键包缓存键（供向导选定对象或编辑参数时按需读取）。 */
export function buildActionObjectBundleQueryKey(
  scope: QueryKeyScope,
  objectTypeId: string,
  changeId: string | null,
  options: ActionTypeQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    ACTION_TYPE_RESOURCES.objectBundle,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: changeId,
    },
    {
      objectTypeId,
      changeId,
    },
  );
}

/** 分页查询可见行动类型列表（kind=actionType），仅取当页，支持关键字、域和改动单叠加。 */
export async function listActionTypes(
  requestClient: RequestClient,
  params: ListActionTypesParams = {},
  signal?: AbortSignal,
): Promise<DefinitionHits> {
  const url = buildUrlWithQuery(
    DEFINITIONS_API_PREFIX,
    {
      kind: 'actionType',
      change: normalizeOptionalString(params.change),
      domainId: normalizeOptionalString(params.domainId),
      objectType: normalizeOptionalString(params.objectType),
      status: normalizeOptionalString(params.status),
      q: normalizeOptionalString(params.q),
      pageSize: params.pageSize,
      cursor: normalizeOptionalString(params.cursor),
    },
    params.label,
  );
  const response = await requestClient.get<DefinitionHits>(url, { signal });
  return normalizeHitsResponse(response.data);
}

/** 读取单条行动类型详情及单项强 ETag（已发布项无本单草稿时 etag 为 null）。 */
export async function getActionTypeDefinition(
  requestClient: RequestClient,
  id: string,
  options: GetActionTypeDetailOptions = {},
): Promise<ActionDetailRecord> {
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(id)}`, {
    change: normalizeOptionalString(options.change),
  });
  const response = await requestClient.get<ActionDetail>(url, {
    signal: options.signal,
  });
  const etag =
    response.meta.etag ??
    (typeof response.data?.revision === 'number'
      ? formatDefinitionRevisionEtag(response.data.revision)
      : null);
  return {
    data: response.data,
    etag,
    headerRelease: response.meta.release,
  };
}

/** 检查行动类型顶层大驼峰 API 名是否可用。 */
export async function checkActionTypeName(
  requestClient: RequestClient,
  params: CheckDefinitionNameParams,
  signal?: AbortSignal,
): Promise<DefinitionNameCheck> {
  return checkDefinitionName(requestClient, params, signal);
}

/** 在当前可写改动单中新建行动类型草稿（不传 stableId）。 */
export async function createActionTypeDraft(
  requestClient: RequestClient,
  changeId: string,
  document: ActionDraft,
  options: CreateActionDraftOptions = {},
): Promise<ActionDraftSaveResult> {
  const response = await requestClient.post<ActionDraftReceipt>(
    `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/drafts`,
    document,
    {
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    },
  );
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatDefinitionRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/**
 * 条件保存已有行动类型草稿：
 * - 首改已发布行动时传 first-draft（If-None-Match: *）
 * - 续改本单已有草稿时传 existing-draft（If-Match: 单项强 ETag）
 */
export async function saveActionTypeDraft(
  requestClient: RequestClient,
  changeId: string,
  stableId: string,
  document: ActionDraft,
  options: SaveActionDraftOptions,
): Promise<ActionDraftSaveResult> {
  const url = `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/drafts/${encodeURIComponent(stableId)}`;
  const { precondition } = options;
  const response = await requestClient.put<ActionDraftReceipt>(url, document, {
    idempotencyKey: options.idempotencyKey,
    precondition:
      precondition.kind === 'first-draft'
        ? { kind: 'none' }
        : { kind: 'existing-resource', etag: precondition.etag },
    headers: precondition.kind === 'first-draft' ? { 'If-None-Match': '*' } : undefined,
    signal: options.signal,
  });
  return {
    receipt: response.data,
    etag: response.meta.etag ?? formatDefinitionRevisionEtag(response.data.revision),
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 对已保存的行动类型执行只读试运行，不产生业务写入、通知或确认凭据。 */
export async function runActionTrial(
  requestClient: RequestClient,
  actionTypeId: string,
  input: ActionTrialInput,
  signal?: AbortSignal,
): Promise<ActionTrialResult> {
  const response = await requestClient.post<ActionTrialResult>(
    `${ACTION_TYPES_API_PREFIX}/${encodeURIComponent(actionTypeId)}/trial-runs`,
    input,
    { idempotent: false, signal },
  );
  return {
    ...response.data,
    conditions: Array.isArray(response.data?.conditions) ? response.data.conditions : [],
    parameterErrors: Array.isArray(response.data?.parameterErrors)
      ? response.data.parameterErrors
      : [],
    changes: Array.isArray(response.data?.changes) ? response.data.changes : [],
    parameters: response.data?.parameters ?? {},
  };
}

/** 分页查询当前可见的对象类型列表，供向导与参数配置选择目标（可跨域筛选或按关键字搜索）。 */
export async function listVisibleObjectTypes(
  requestClient: RequestClient,
  params: {
    change?: string | null;
    domainId?: string | null;
    q?: string | null;
    cursor?: string | null;
    pageSize?: number;
  } = {},
  signal?: AbortSignal,
): Promise<DefinitionPage> {
  return listDefinitions(
    requestClient,
    {
      change: params.change,
      domainId: params.domainId,
      q: params.q,
      cursor: params.cursor,
      pageSize: params.pageSize ?? 25,
    },
    signal,
  );
}

/** 收集指向目标对象类型的全部可见外键链接摘要，并按需拉取外键属性稳定 ID。 */
async function fetchForeignKeyLinksForObject(
  requestClient: RequestClient,
  objectTypeId: string,
  initialLinks: DefinitionDetail['links'],
  changeId: string | null,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, ForeignKeyLinkInfo>> {
  const summaries: LinkSummary[] = [];
  const seenLinkIds = new Set<string>();

  const collectSummaries = (items: readonly LinkSummary[]): void => {
    for (const item of items) {
      if (item.to === objectTypeId && item.sourceKind === 'fk' && !seenLinkIds.has(item.id)) {
        seenLinkIds.add(item.id);
        summaries.push(item);
      }
    }
  };

  if (initialLinks?.items) {
    collectSummaries(initialLinks.items);
  }

  let nextCursor = initialLinks?.next?.trim() || undefined;
  const seenCursors = new Set<string>();
  for (let pageIndex = 0; nextCursor && pageIndex < MAX_OBJECT_LINK_PAGES; pageIndex += 1) {
    if (seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    const page = await listLinks(
      requestClient,
      {
        change: changeId,
        objectType: objectTypeId,
        cursor: nextCursor,
        pageSize: 100,
      },
      signal,
    );
    collectSummaries(page.items);
    nextCursor = page.next?.trim() || undefined;
  }

  if (summaries.length === 0) {
    return new Map();
  }

  const resolvedDetails = await Promise.all(
    summaries.map(async (summary): Promise<ForeignKeyLinkInfo | null> => {
      try {
        const record = await getLink(requestClient, summary.id, {
          change: changeId,
          signal,
        });
        const detail: LinkDetail = record.data;
        const source = detail.document?.source;
        if (!source || source.kind !== 'fk' || !source.property) {
          return null;
        }
        return {
          linkId: summary.id,
          linkName: summary.name || detail.document.name || '未命名链接',
          propertyId: source.property,
          fromObjectTypeId: summary.from,
          fromName: summary.fromName || '未命名对象',
          fromApiName: summary.fromApiName,
          cardinality: summary.cardinality,
          isOneToOne: summary.cardinality === 'oneToOne',
        };
      } catch (err) {
        if (isAbortOrStaleError(err)) {
          throw err;
        }
        return null;
      }
    }),
  );

  const fkMap = new Map<string, ForeignKeyLinkInfo>();
  for (const info of resolvedDetails) {
    if (info) {
      fkMap.set(info.propertyId, info);
    }
  }
  return fkMap;
}

/**
 * 按需拉取单个对象类型详情、外键映射与发布态核验：
 * - 无 change 时对象来自当前发布版；
 * - 有 change 且无本单修订时对象同样已发布；
 * - 有 change 且存在本单修订、且当前发布号 > 0 时，不带 change 探测一次以区分已发布改草稿与尚未发布的纯草稿对象。
 */
export async function fetchResolvedActionObjectBundle(
  requestClient: RequestClient,
  objectTypeId: string,
  options: {
    changeId: string | null;
    currentRelease: number | null;
    signal?: AbortSignal;
  },
): Promise<ResolvedActionObjectBundle | null> {
  try {
    const record = await getDefinition(requestClient, objectTypeId, {
      change: options.changeId,
      signal: options.signal,
    });
    const detail = record.data;
    if (!detail?.document || detail.document.kind !== 'objectType') {
      return null;
    }

    const foreignKeyLinks = await fetchForeignKeyLinksForObject(
      requestClient,
      objectTypeId,
      detail.links,
      options.changeId,
      options.signal,
    );

    let isPublished = false;
    let publishedApiName = detail.document.apiName;
    let publishedLookupRequires = detail.document.lookupRequires;

    if (!options.changeId) {
      isPublished = true;
    } else if (typeof detail.revision !== 'number') {
      isPublished = true;
    } else if (options.currentRelease === 0) {
      isPublished = false;
    } else {
      try {
        const pubRecord = await getDefinition(requestClient, objectTypeId, {
          change: null,
          signal: options.signal,
        });
        if (pubRecord.data?.document?.kind === 'objectType') {
          isPublished = true;
          publishedApiName = pubRecord.data.document.apiName ?? publishedApiName;
          publishedLookupRequires = pubRecord.data.document.lookupRequires;
        }
      } catch (pubErr) {
        if (isAbortOrStaleError(pubErr)) {
          throw pubErr;
        }
        if (pubErr instanceof ApiProblemError && pubErr.problem.status === 404) {
          isPublished = false;
        } else {
          // 读取发布态失败时不盲目假设未发布，避免误放开示例输入
          isPublished = true;
        }
      }
    }

    return {
      id: objectTypeId,
      detail,
      document: detail.document,
      isPublished,
      publishedApiName,
      publishedLookupRequires,
      foreignKeyLinks,
    };
  } catch (err) {
    if (isAbortOrStaleError(err)) {
      throw err;
    }
    return null;
  }
}

/** 并发按需解析行动类型涉及的目标对象类型和全部对象参数引用的类型包。 */
export async function fetchActionTypeReferences(
  requestClient: RequestClient,
  objectTypeIds: readonly string[],
  options: {
    changeId: string | null;
    currentRelease: number | null;
    signal?: AbortSignal;
  },
): Promise<ActionReferenceBundle> {
  const uniqueIds = Array.from(
    new Set(objectTypeIds.map((id) => id.trim()).filter(Boolean)),
  ).sort();
  if (uniqueIds.length === 0) {
    return EMPTY_ACTION_REFERENCES;
  }

  const entries = await Promise.all(
    uniqueIds.map(async (id): Promise<[string, ResolvedActionObjectBundle] | null> => {
      const bundle = await fetchResolvedActionObjectBundle(requestClient, id, options);
      return bundle ? [id, bundle] : null;
    }),
  );

  const objects = new Map<string, ResolvedActionObjectBundle>();
  for (const entry of entries) {
    if (entry) {
      objects.set(entry[0], entry[1]);
    }
  }
  return { objects };
}

function matchesMemberReleaseChange(
  keyScope: unknown,
  target: QueryKeyScope,
  changeId: string,
): boolean {
  if (!keyScope || typeof keyScope !== 'object') {
    return false;
  }
  const candidate = keyScope as Partial<QueryKeyScope>;
  return (
    candidate.memberId === target.memberId &&
    candidate.authzGeneration === target.authzGeneration &&
    candidate.release === target.release &&
    candidate.changeSetId === changeId
  );
}

/** 保存行动类型草稿后，同步失效同身份/发布/改动单下的行动列表、详情、引用与查重缓存。 */
export async function invalidateActionTypeQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeId: string,
): Promise<void> {
  await queryClient.invalidateQueries({
    predicate: (query) => {
      const [resource, keyScope] = query.queryKey;
      if (
        resource !== ACTION_TYPE_RESOURCES.list &&
        resource !== ACTION_TYPE_RESOURCES.detail &&
        resource !== ACTION_TYPE_RESOURCES.references &&
        resource !== DEFINITION_RESOURCES.nameCheck &&
        resource !== 'reusable:search' &&
        resource !== 'reusable:uses'
      ) {
        return false;
      }
      return matchesMemberReleaseChange(keyScope, scope, changeId);
    },
  });
}
