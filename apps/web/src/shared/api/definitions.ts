// 对象定义与草稿 API 适配层：封装列表、工作区、详情、API 名检查、草稿新建/保存、授权目录续页与缓存作用域辅助。
import type { QueryClient } from '@tanstack/react-query';
import type { DefinitionCounts } from './generated';
import type {
  AccessSourceContext,
  DefinitionCatalogItem,
  DefinitionListResult,
} from './accessSources';
import type {
  AccessDefinition,
  AccessDefinitionPage,
  AllowedValues,
  ColumnBinding,
  DataProfile,
  DataTableDetail,
  DefinitionDetail,
  DefinitionLabels,
  DefinitionNameCheck,
  DefinitionPage,
  DefinitionStatus,
  DefinitionSummary,
  DefinitionVisibility,
  Deprecation,
  DraftFinding,
  DraftRemoval,
  DraftWithdrawal,
  ExtensionBinding,
  ExtensionMatch,
  ExtensionPage,
  ExtensionRequest,
  InterfaceMapping,
  MatchRequest,
  ObjectDraft,
  ObjectDraftReceipt,
  ObjectFields,
  ObjectProposal,
  ObjectRestoreRequest,
  PropertyBaseType,
  PropertyConstraints,
  PropertyDraft,
  PropertyRole,
  ProposalRequest,
  RemovalReceipt,
  SavedObjectDraft,
  SavedPropertyDraft,
  SourceColumn,
  TableBinding,
  TableSource,
  ValueRange,
} from './generated/types.gen';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
  type SessionDomain,
  type WorkbenchSession,
} from './requests';

export type {
  AccessDefinition,
  AccessDefinitionPage,
  AllowedValues,
  ColumnBinding,
  DataProfile,
  DataTableDetail,
  DefinitionDetail,
  DefinitionLabels,
  DefinitionNameCheck,
  DefinitionPage,
  DefinitionStatus,
  DefinitionSummary,
  DefinitionVisibility,
  Deprecation,
  DraftFinding,
  DraftRemoval,
  DraftWithdrawal,
  ExtensionBinding,
  ExtensionMatch,
  ExtensionPage,
  ExtensionRequest,
  InterfaceMapping,
  MatchRequest,
  ObjectDraft,
  ObjectDraftReceipt,
  ObjectFields,
  ObjectProposal,
  PropertyBaseType,
  PropertyConstraints,
  PropertyDraft,
  PropertyRole,
  ProposalRequest,
  RemovalReceipt,
  SavedObjectDraft,
  SavedPropertyDraft,
  SourceColumn,
  TableBinding,
  TableSource,
  ValueRange,
};

export const DEFINITIONS_API_PREFIX = '/api/v1/definitions';
export const CHANGES_DRAFTS_API_PREFIX = '/api/v1/changes';
export const MODELING_API_PREFIX = '/api/v1/modeling';

export const DEFINITION_RESOURCES = {
  list: 'definitions:list',
  detail: 'definitions:detail',
  publishedBaseline: 'definitions:published-baseline',
  workspaceRemovals: 'definitions:workspace-removals',
  replacementCandidates: 'definitions:replacement-candidates',
  nameCheck: 'definitions:name-check',
  proposal: 'modeling:proposal',
  extensionCandidates: 'modeling:extension-candidates',
  extensionPreview: 'modeling:extension-preview',
} as const;

export interface ListDefinitionsParams {
  change?: string | null;
  domainId?: string | null;
  /** 主标签或辅助标签；传空字符串 "" 表示仅筛选未分组定义，默认省略不筛选。 */
  label?: string | null;
  status?: DefinitionStatus | null;
  q?: string | null;
  pageSize?: number;
  cursor?: string | null;
}

export interface ListWorkspaceDefinitionsParams {
  domainId?: string | null;
  q?: string | null;
  pageSize?: number;
  cursor?: string | null;
}

export interface ListAccessDefinitionsParams {
  pageSize?: number;
  cursor?: string | null;
}

export interface GetDefinitionOptions {
  change?: string | null;
  signal?: AbortSignal;
}

export interface DefinitionDetailRecord {
  data: DefinitionDetail;
  /** 本单已保存草稿的单项强 ETag；已发布对象尚无本单草稿时为 null。 */
  etag: string | null;
}

export type TableMappingDefinitionTarget =
  | {
      readonly kind: 'objectType';
      readonly id: string;
      readonly domainId: string;
    }
  | {
      readonly kind: 'linkType';
      readonly id: string;
      readonly domainId: string;
    };

export interface CheckDefinitionNameParams {
  change: string;
  apiName: string;
  stableId?: string | null;
  /** 指定对象类型稳定 ID 时，校验该对象下的属性与链接端命名空间（小驼峰）。 */
  objectType?: string | null;
}

export interface CreateObjectDraftOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export type SaveObjectDraftPrecondition =
  | { kind: 'first-draft' }
  | { kind: 'existing-draft'; etag: string };

export interface SaveObjectDraftOptions {
  precondition: SaveObjectDraftPrecondition;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ObjectDraftSaveResult {
  receipt: ObjectDraftReceipt;
  /** 单项最新强 ETag，仅用于该对象的后续 If-Match 条件保存。 */
  etag: string;
  idempotentReplayed: boolean;
}

export interface DefinitionRevisionSnapshot {
  /** 本单已保存草稿的单项修订；尚无本单草稿时为 null。 */
  revision: number | null;
  /** 本单单项强 ETag；尚无本单草稿时为 null。 */
  etag: string | null;
}

export interface DefinitionRemovalResult {
  receipt: RemovalReceipt;
  /** 待移除项的最新单项强 ETag，可用于后续撤回移除。 */
  etag: string;
  idempotentReplayed: boolean;
}

export interface WithdrawDefinitionDraftOptions {
  /** 撤回前已确认的单项草稿或待移除项强 ETag。 */
  etag: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface DefinitionWithdrawalResult {
  withdrawal: DraftWithdrawal;
  idempotentReplayed: boolean;
}

export interface DefinitionDraftClearedEvent {
  memberId: string;
  authzGeneration: number;
  changeId: string;
  stableId: string;
}

type DefinitionDraftClearedListener = (event: DefinitionDraftClearedEvent) => void;
const definitionDraftClearedListeners = new Set<DefinitionDraftClearedListener>();

/** 订阅内存内单项草稿移除或撤回通知，避免旧编辑缓存重新写回已撤回项。 */
export function subscribeDefinitionDraftCleared(
  listener: DefinitionDraftClearedListener,
): () => void {
  definitionDraftClearedListeners.add(listener);
  return () => {
    definitionDraftClearedListeners.delete(listener);
  };
}

/** 广播指定成员、授权代次和改动单下的单项草稿已移除或已撤回。 */
export function notifyDefinitionDraftCleared(event: DefinitionDraftClearedEvent): void {
  for (const listener of definitionDraftClearedListeners) {
    listener(event);
  }
}

export interface DefinitionQueryKeyOptions {
  /** 当前工作台所选域值（具体域 ID、__all__ 或 null），用于隔离全部域与具体域缓存。 */
  domainScope: string | null;
}

/** 构造修订号对应的强 ETag 字符串。 */
export function formatDefinitionRevisionEtag(revision: number): string {
  return `"r${revision}"`;
}

export interface BuildDefinitionNavigationPathOptions {
  readonly kind: string;
  readonly id: string;
  readonly domainId?: string | null;
  /** 目标域不可见或缺失时回退的当前域值（如当前选定域或 all）。 */
  readonly fallbackDomainValue?: string | null;
  /** 显式传入改动单 ID 时附带 change；显式传 null 时保持发布版链接且不混入其他工作草稿；省略时可由 buildPathWithDomain 继承。 */
  readonly changeId?: string | null;
  readonly propertyId?: string | null;
  readonly visibleDomains?: readonly SessionDomain[];
  readonly buildPathWithDomain?: (target: string) => string;
}

/**
 * 依据真实工作台路由构造可定位定义的站内路径；无对应页面（如未知种类）返回 null。
 * 显式携带可见目标域与指定改动单；当 changeId 为 null 时绝不混入当前标签页的其他工作草稿。
 */
export function buildDefinitionNavigationPath(
  options: BuildDefinitionNavigationPathOptions,
): string | null {
  const id = options.id.trim();
  if (!id) {
    return null;
  }

  let pathname: string;
  const query = new URLSearchParams();
  switch (options.kind) {
    case 'objectType':
      pathname = '/object-types';
      break;
    case 'linkType':
      pathname = '/link-types';
      break;
    case 'actionType':
      pathname = '/action-types';
      break;
    case 'function':
    case 'query':
      pathname = '/rules';
      break;
    case 'interface':
    case 'sharedProperty':
    case 'valueType':
      pathname = '/reusable';
      query.set('kind', options.kind);
      break;
    default:
      return null;
  }

  const domainId = options.domainId?.trim() || '';
  if (
    domainId &&
    (!options.visibleDomains ||
      options.visibleDomains.some((domain) => domain.id === domainId))
  ) {
    query.set('domain', domainId);
  } else if (options.fallbackDomainValue?.trim()) {
    query.set('domain', options.fallbackDomainValue.trim());
  }

  query.set('select', id);

  const propertyId = options.propertyId?.trim() || '';
  if (options.kind === 'objectType' && propertyId) {
    query.set('property', propertyId);
  }

  const changeId = options.changeId?.trim() || '';
  if (changeId) {
    query.set('change', changeId);
  }

  const rawPath = `${pathname}?${query.toString()}`;
  if (options.changeId === null) {
    return rawPath;
  }
  return options.buildPathWithDomain ? options.buildPathWithDomain(rawPath) : rawPath;
}

/** 拼接带查询参数的同源路径，忽略 undefined、null 与空串。 */
function buildUrlWithQuery(
  pathname: string,
  params: Record<string, string | number | undefined | null>,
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
  const query = search.toString();
  return query ? `${pathname}?${query}` : pathname;
}

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** 判定当前成员在指定业务域是否具备建模视图读取资格。 */
export function canReadModelingInDomain(
  session: WorkbenchSession,
  domain: SessionDomain,
): boolean {
  return (
    session.member.isAdmin ||
    domain.isOwner ||
    domain.role === 'modeler' ||
    domain.operations.includes('definition.read_model') ||
    domain.operations.includes('definition.edit')
  );
}

/** 仅依据服务端下发的 definition.edit 判定成员能否在该具体业务域编辑定义。 */
export function canEditDefinitionsInDomain(domain: SessionDomain): boolean {
  return domain.operations.includes('definition.edit');
}

/** 返回当前成员具备 definition.edit 权限的全部业务域。 */
export function getWritableDefinitionDomains(session: WorkbenchSession): SessionDomain[] {
  return session.domains.filter((domain) => canEditDefinitionsInDomain(domain));
}

/** 判定当前成员在任意可见域是否具备建模视图资格（用于区分纯业务人员）。 */
export function hasAnyModelingAccess(session: WorkbenchSession): boolean {
  if (session.member.isAdmin) {
    return true;
  }
  return session.domains.some((domain) => canReadModelingInDomain(session, domain));
}

/** 按业务域 ID 判定当前成员能否以建模视图查看该域下的对象定义。 */
export function canReadModelingForDomainId(
  session: WorkbenchSession,
  domainId: string,
): boolean {
  if (session.member.isAdmin) {
    return true;
  }
  const matched = session.domains.find((domain) => domain.id === domainId);
  return matched ? canReadModelingInDomain(session, matched) : false;
}

/** 按业务域 ID 判定当前成员能否在该域下编辑或新建对象定义。 */
export function canEditDefinitionsForDomainId(
  session: WorkbenchSession,
  domainId: string,
): boolean {
  const matched = session.domains.find((domain) => domain.id === domainId);
  return matched ? canEditDefinitionsInDomain(matched) : false;
}

/** 生成对象类型分页列表缓存键，严格绑定成员、授权代次、域视图、发布号、改动单与查询条件。 */
export function buildDefinitionsListQueryKey(
  scope: QueryKeyScope,
  params: {
    mode: 'published' | 'workspace';
    changeId: string | null;
    domainId: string | null;
    label?: string | null;
    q: string;
    cursor: string | null;
    pageSize: number;
  },
  options: DefinitionQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    DEFINITION_RESOURCES.list,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      mode: params.mode,
      changeId: params.changeId,
      domainId: params.domainId,
      label: params.label ?? null,
      q: params.q.trim() || null,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

/** 生成单个对象类型详情缓存键，按授权范围、域视图、改动单与对象标识隔离。 */
export function buildDefinitionDetailQueryKey(
  scope: QueryKeyScope,
  id: string,
  changeId: string | null,
  options: DefinitionQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    DEFINITION_RESOURCES.detail,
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

/** 生成已发布基线定义详情缓存键（不叠加改动单，用于区分已发布定义与新建草稿）。 */
export function buildPublishedDefinitionQueryKey(
  scope: QueryKeyScope,
  id: string,
): ScopedQueryKey {
  return buildQueryKey(
    DEFINITION_RESOURCES.publishedBaseline,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: null,
      release: scope.release,
      changeSetId: null,
    },
    { id },
  );
}

/** 生成改动单工作区首页待移除项查询缓存键。 */
export function buildChangeWorkspaceRemovalsQueryKey(
  scope: QueryKeyScope,
  changeId: string,
  changeRevision: number | null,
): ScopedQueryKey {
  return buildQueryKey(
    DEFINITION_RESOURCES.workspaceRemovals,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: null,
      release: scope.release,
      changeSetId: changeId,
    },
    {
      changeId,
      changeRevision,
    },
  );
}

/** 生成停用替代项分页搜索缓存键。 */
export function buildReplacementCandidatesQueryKey(
  scope: QueryKeyScope,
  params: {
    changeId: string | null;
    q: string;
    cursor: string | null;
    pageSize: number;
  },
): ScopedQueryKey {
  return buildQueryKey(
    DEFINITION_RESOURCES.replacementCandidates,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: null,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      changeId: params.changeId,
      q: params.q.trim() || null,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

/** 生成对象类型 API 名查重缓存键。 */
export function buildDefinitionNameCheckQueryKey(
  scope: QueryKeyScope,
  params: CheckDefinitionNameParams,
  options: DefinitionQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    DEFINITION_RESOURCES.nameCheck,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.change,
    },
    {
      change: params.change,
      apiName: params.apiName.trim().toLowerCase(),
      stableId: params.stableId ?? null,
      objectType: params.objectType ?? null,
    },
  );
}

/**
 * 生成从表建模建议与样本统计的统一缓存键：
 * 严格绑定成员、授权代次、发布号、目标域、表标识与表修订号，
 * 供选表器与向导确认步骤复用同一份统计和在途请求，避免重复扫描。
 */
export function buildModelingProposalQueryKey(
  scope: QueryKeyScope,
  params: ProposalRequest,
): ScopedQueryKey {
  return buildQueryKey(
    DEFINITION_RESOURCES.proposal,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: params.domainId,
      release: scope.release,
      changeSetId: null,
    },
    {
      domainId: params.domainId,
      tableId: params.tableId,
      revision: params.revision,
    },
  );
}

/** 生成扩展表候选分页查询缓存键。 */
export function buildExtensionCandidatesQueryKey(
  scope: QueryKeyScope,
  params: ExtensionRequest,
): ScopedQueryKey {
  return buildQueryKey(
    DEFINITION_RESOURCES.extensionCandidates,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: params.domainId,
      release: scope.release,
      changeSetId: null,
    },
    {
      domainId: params.domainId,
      mainTableId: params.main.tableId,
      mainFieldId: params.main.fieldId ?? null,
      mainColumnName: params.main.name,
      mainNativeType: params.main.nativeType,
      revision: params.revision,
      q: params.q?.trim() || null,
      cursor: params.cursor?.trim() || null,
      pageSize: params.pageSize ?? null,
    },
  );
}

/** 生成扩展表样本内匹配预览缓存键。 */
export function buildExtensionPreviewQueryKey(
  scope: QueryKeyScope,
  params: MatchRequest,
): ScopedQueryKey {
  return buildQueryKey(
    DEFINITION_RESOURCES.extensionPreview,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: params.domainId,
      release: scope.release,
      changeSetId: null,
    },
    {
      domainId: params.domainId,
      mainTableId: params.main.tableId,
      mainFieldId: params.main.fieldId ?? null,
      mainColumnName: params.main.name,
      mainNativeType: params.main.nativeType,
      revision: params.revision,
      extTableId: params.extension.tableId,
      extFieldId: params.extension.fieldId ?? null,
      extColumnName: params.extension.name,
      extNativeType: params.extension.nativeType,
      extensionRevision: params.extensionRevision,
    },
  );
}

/** 按当前选择和权限计算侧栏数量。 */
export async function getDefinitionCounts(
  client: RequestClient,
  params: {domainId?: string; change?: string | null},
  signal?: AbortSignal,
): Promise<DefinitionCounts['counts'] | undefined> {
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/counts`, params);
  const result = await client.get<DefinitionCounts>(url, {signal});
  return result.data?.counts;
}

/** 列表与侧栏共用当前发布和指定改动单的可见范围。 */
export async function listDefinitions(
  requestClient: RequestClient,
  params: ListDefinitionsParams = {},
  signal?: AbortSignal,
): Promise<DefinitionPage> {
  const baseUrl = buildUrlWithQuery(DEFINITIONS_API_PREFIX, {
    change: normalizeOptionalString(params.change),
    domainId: normalizeOptionalString(params.domainId),
    status: normalizeOptionalString(params.status),
    q: normalizeOptionalString(params.q),
    pageSize: params.pageSize,
    cursor: normalizeOptionalString(params.cursor),
  });
  let url = baseUrl;
  if (params.label !== undefined && params.label !== null) {
    const sep = url.includes('?') ? '&' : '?';
    url = `${url}${sep}label=${encodeURIComponent(params.label)}`;
  }
  const response = await requestClient.get<DefinitionPage>(url, { signal });
  return {
    changeId: response.data?.changeId,
    changeRevision: response.data?.changeRevision,
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 按当前权限恢复当前发布叠加指定改动单的对象列表。 */
export async function getChangeWorkspace(
  requestClient: RequestClient,
  changeId: string,
  params: ListWorkspaceDefinitionsParams = {},
  signal?: AbortSignal,
): Promise<DefinitionPage> {
  const url = buildUrlWithQuery(
    `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/workspace`,
    {
      domainId: normalizeOptionalString(params.domainId),
      q: normalizeOptionalString(params.q),
      pageSize: params.pageSize,
      cursor: normalizeOptionalString(params.cursor),
    },
  );
  const response = await requestClient.get<DefinitionPage>(url, { signal });
  return {
    changeId: response.data?.changeId,
    changeRevision: response.data?.changeRevision,
    removals: Array.isArray(response.data?.removals) ? response.data.removals : undefined,
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 窄化解析 GET /api/v1/definitions/{id} 的真实响应，仅接受完整的 objectType 或 linkType；
 * 对未知种类、缺少关键字段或标识不一致的响应返回 null，绝不按 200 猜测类型。
 */
export function parseTableMappingDefinitionTarget(
  raw: unknown,
  expectedId: string,
): TableMappingDefinitionTarget | null {
  const normalizedExpectedId = expectedId.trim();
  if (!normalizedExpectedId || !isPlainRecord(raw)) {
    return null;
  }
  const doc = raw.document;
  if (!isPlainRecord(doc)) {
    return null;
  }

  const kind = readNonEmptyString(doc.kind);
  const docStableId = readNonEmptyString(doc.stableId);
  if (docStableId && docStableId !== normalizedExpectedId) {
    return null;
  }
  const docDomainId = readNonEmptyString(doc.domainId);

  if (kind === 'objectType') {
    if (!docDomainId) {
      return null;
    }
    return {
      kind: 'objectType',
      id: docStableId ?? normalizedExpectedId,
      domainId: docDomainId,
    };
  }

  if (kind === 'linkType') {
    const summary = isPlainRecord(raw.summary) ? raw.summary : null;
    if (!summary) {
      return null;
    }
    const summaryId = readNonEmptyString(summary.id);
    if (!summaryId || summaryId !== normalizedExpectedId) {
      return null;
    }
    const summaryDomainId = readNonEmptyString(summary.domainId);
    if (summaryDomainId && docDomainId && summaryDomainId !== docDomainId) {
      return null;
    }
    const domainId = summaryDomainId ?? docDomainId;
    if (!domainId) {
      return null;
    }
    return {
      kind: 'linkType',
      id: summaryId,
      domainId,
    };
  }

  return null;
}

/** 单次请求 GET /api/v1/definitions/{id} 并按真实 document.kind 窄化为对象类型或链接类型目标。 */
export async function getDefinitionTarget(
  requestClient: RequestClient,
  id: string,
  options: GetDefinitionOptions = {},
): Promise<TableMappingDefinitionTarget | null> {
  const normalizedId = id.trim();
  if (!normalizedId) {
    return null;
  }
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(normalizedId)}`, {
    change: normalizeOptionalString(options.change),
  });
  const response = await requestClient.get<unknown>(url, {
    signal: options.signal,
  });
  return parseTableMappingDefinitionTarget(response.data, normalizedId);
}

/** 读取单个对象类型详情；若本单已有草稿则返回单项强 ETag，否则返回 null。 */
export async function getDefinition(
  requestClient: RequestClient,
  id: string,
  options: GetDefinitionOptions = {},
): Promise<DefinitionDetailRecord> {
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(id)}`, {
    change: normalizeOptionalString(options.change),
  });
  const response = await requestClient.get<DefinitionDetail>(url, {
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
  };
}

/** 按需读取任意种类定义在指定改动单中的单项修订与强 ETag，用于单项撤回前条件核对。 */
export async function getDefinitionRevision(
  requestClient: RequestClient,
  id: string,
  changeId: string,
  signal?: AbortSignal,
): Promise<DefinitionRevisionSnapshot> {
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(id)}`, {
    change: normalizeOptionalString(changeId),
  });
  const response = await requestClient.get<{ revision?: number }>(url, { signal });
  const revision = typeof response.data?.revision === 'number' ? response.data.revision : null;
  const etag =
    response.meta.etag ?? (revision !== null ? formatDefinitionRevisionEtag(revision) : null);
  return { revision, etag };
}

/** 在有编辑权的改动单中检查顶层定义或对象内属性/链接端 API 名是否合法或冲突。 */
export async function checkDefinitionName(
  requestClient: RequestClient,
  params: CheckDefinitionNameParams,
  signal?: AbortSignal,
): Promise<DefinitionNameCheck> {
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/name-check`, {
    change: params.change,
    apiName: params.apiName,
    stableId: normalizeOptionalString(params.stableId),
    objectType: normalizeOptionalString(params.objectType),
  });
  const response = await requestClient.get<DefinitionNameCheck>(url, { signal });
  return response.data;
}

/** 只读 POST：按当前表结构和修订生成对象属性、键候选、跳过列与样本统计（不保存草稿，不返回行值）。 */
export async function proposeObjectType(
  requestClient: RequestClient,
  request: ProposalRequest,
  signal?: AbortSignal,
): Promise<ObjectProposal> {
  const response = await requestClient.post<ObjectProposal>(
    `${MODELING_API_PREFIX}/proposals`,
    request,
    { idempotent: false, signal },
  );
  const data = response.data;
  return {
    suggested: data.suggested,
    keyCandidates: Array.isArray(data.keyCandidates) ? data.keyCandidates : [],
    plantCandidates: Array.isArray(data.plantCandidates) ? data.plantCandidates : [],
    skipped: Array.isArray(data.skipped) ? data.skipped : [],
    profile: data.profile,
  };
}

/** 只读 POST：按主表主键与修订分页列出同连接且具备同平台类型键列的空闲扩展表。 */
export async function listExtensionCandidates(
  requestClient: RequestClient,
  request: ExtensionRequest,
  signal?: AbortSignal,
): Promise<ExtensionPage> {
  const body: ExtensionRequest = {
    domainId: request.domainId,
    main: request.main,
    revision: request.revision,
    ...(normalizeOptionalString(request.q) ? { q: normalizeOptionalString(request.q) } : {}),
    ...(normalizeOptionalString(request.cursor)
      ? { cursor: normalizeOptionalString(request.cursor) }
      : {}),
    ...(typeof request.pageSize === 'number' ? { pageSize: request.pageSize } : {}),
  };
  const response = await requestClient.post<ExtensionPage>(
    `${MODELING_API_PREFIX}/extension-candidates`,
    body,
    { idempotent: false, signal },
  );
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 只读 POST：在主表与扩展表各自快照的前 1,000 行上预览样本内匹配统计（不返回原始行值）。 */
export async function previewExtensionMatch(
  requestClient: RequestClient,
  request: MatchRequest,
  signal?: AbortSignal,
): Promise<ExtensionMatch> {
  const response = await requestClient.post<ExtensionMatch>(
    `${MODELING_API_PREFIX}/previews`,
    request,
    { idempotent: false, signal },
  );
  return response.data;
}

/** 在当前改动单中新建未映射对象类型及其属性草稿（新建时不传稳定标识）。 */
export async function createObjectDraft(
  requestClient: RequestClient,
  changeId: string,
  document: ObjectDraft,
  options: CreateObjectDraftOptions = {},
): Promise<ObjectDraftSaveResult> {
  const response = await requestClient.post<ObjectDraftReceipt>(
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
 * 按单项条件保存对象类型草稿：
 * - 首次编辑已发布项传 first-draft（If-None-Match: *）
 * - 修改本单已有草稿传 existing-draft（If-Match: 单项 ETag）
 */
export async function saveObjectDraft(
  requestClient: RequestClient,
  changeId: string,
  stableId: string,
  document: ObjectDraft | ObjectRestoreRequest,
  options: SaveObjectDraftOptions,
): Promise<ObjectDraftSaveResult> {
  const url = `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/drafts/${encodeURIComponent(stableId)}`;
  const { precondition } = options;
  const response = await requestClient.put<ObjectDraftReceipt>(url, document, {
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

/** 在当前改动单中登记移除一个顶层定义（PUT /drafts/{stableId} 传 { remove: true }）。 */
export async function removeDefinitionDraft(
  requestClient: RequestClient,
  changeId: string,
  stableId: string,
  options: SaveObjectDraftOptions,
): Promise<DefinitionRemovalResult> {
  const url = `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/drafts/${encodeURIComponent(stableId)}`;
  const { precondition } = options;
  const body: DraftRemoval = { remove: true };
  const response = await requestClient.put<RemovalReceipt>(url, body, {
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

/** 撤回本改动单中单个定义的全部修改或移除申请（DELETE /drafts/{stableId}，要求单项 If-Match）。 */
export async function withdrawDefinitionDraft(
  requestClient: RequestClient,
  changeId: string,
  stableId: string,
  options: WithdrawDefinitionDraftOptions,
): Promise<DefinitionWithdrawalResult> {
  const url = `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/drafts/${encodeURIComponent(stableId)}`;
  const response = await requestClient.delete<DraftWithdrawal>(url, {
    idempotencyKey: options.idempotencyKey,
    precondition: { kind: 'existing-resource', etag: options.etag },
    signal: options.signal,
  });

  return {
    withdrawal: response.data,
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 读取当前发布用于权限与数据范围配置的按厂类型和敏感属性分页目录（不含草稿）。 */
export async function listAccessDefinitions(
  requestClient: RequestClient,
  params: ListAccessDefinitionsParams = {},
  signal?: AbortSignal,
): Promise<AccessDefinitionPage> {
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/access-catalog`, {
    cursor: normalizeOptionalString(params.cursor),
    pageSize: params.pageSize,
  });
  const response = await requestClient.get<AccessDefinitionPage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/**
 * 供权限模块 accessSources.listDefinitions 注册使用的授权目录适配：
 * 透传 cursor 与 signal，并原样返回 next 以支持按页续读完整发布目录。
 */
export async function listAccessDefinitionsForAccess(
  context: AccessSourceContext,
): Promise<DefinitionListResult> {
  const page = await listAccessDefinitions(
    context.requestClient,
    { cursor: context.cursor },
    context.signal,
  );

  const items: DefinitionCatalogItem[] = [];
  for (const entry of page.items) {
    if (entry.kind !== 'plant-scoped-type' && entry.kind !== 'sensitive-property') {
      continue;
    }
    items.push({
      kind: entry.kind,
      id: entry.id,
      name: entry.name,
      domainId: entry.domainId,
      objectTypeName: entry.objectTypeName,
    });
  }

  return {
    items,
    next: page.next,
  };
}

function matchesDefinitionCacheScope(
  keyScope: unknown,
  target: QueryKeyScope,
  changeSetId: string | null,
  domainScope?: string | null,
): boolean {
  if (!keyScope || typeof keyScope !== 'object') {
    return false;
  }
  const candidate = keyScope as Partial<QueryKeyScope>;
  if (
    candidate.memberId !== target.memberId ||
    candidate.authzGeneration !== target.authzGeneration ||
    candidate.release !== target.release ||
    candidate.changeSetId !== changeSetId
  ) {
    return false;
  }
  if (domainScope !== undefined && candidate.domainId !== domainScope) {
    return false;
  }
  return true;
}

/** 保存草稿成功后就地同步同身份、同发布号、同域视图与同改动单下的列表缓存摘要，避免跨范围污染。 */
export function patchDefinitionsListCache(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeId: string,
  summary: DefinitionSummary,
  changeRevision: number,
  domainScope?: string | null,
): void {
  const queries = queryClient.getQueriesData<DefinitionPage>({
    predicate: (query) => {
      const [resource, keyScope] = query.queryKey;
      return (
        resource === DEFINITION_RESOURCES.list &&
        matchesDefinitionCacheScope(keyScope, scope, changeId, domainScope)
      );
    },
  });

  for (const [queryKey, page] of queries) {
    if (!page) {
      continue;
    }
    const keyScope = queryKey[1] as Partial<QueryKeyScope> | undefined;
    const params = queryKey[2] as { domainId?: string | null; q?: string | null; cursor?: string | null } | undefined;
    if (params?.domainId && params.domainId !== summary.domainId) {
      continue;
    }
    if (
      keyScope?.domainId &&
      keyScope.domainId !== '__all__' &&
      keyScope.domainId !== summary.domainId
    ) {
      continue;
    }

    const existingIndex = page.items.findIndex((item) => item.id === summary.id);
    if (existingIndex >= 0) {
      const nextItems = [...page.items];
      nextItems[existingIndex] = summary;
      queryClient.setQueryData<DefinitionPage>(queryKey, {
        ...page,
        changeRevision,
        items: nextItems,
      });
      continue;
    }

    // 仅在首页且无搜索词（或名称/API 名命中搜索词）时直接前置新对象摘要
    const queryText = params?.q?.trim().toLowerCase() ?? '';
    const matchesSearch =
      !queryText ||
      summary.name.toLowerCase().includes(queryText) ||
      (summary.apiName?.toLowerCase().includes(queryText) ?? false);
    if (!params?.cursor && matchesSearch) {
      queryClient.setQueryData<DefinitionPage>(queryKey, {
        ...page,
        changeRevision,
        items: [summary, ...page.items],
      });
    }
  }
}

/** 清理指定成员、发布号与改动单下的列表和查重缓存，供切单、冲突恢复或显式刷新使用。 */
export async function invalidateDefinitionListQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeSetId: string | null,
  domainScope?: string | null,
): Promise<void> {
  await queryClient.invalidateQueries({
    predicate: (query) => {
      const [resource, keyScope] = query.queryKey;
      if (
        resource !== DEFINITION_RESOURCES.list &&
        resource !== DEFINITION_RESOURCES.nameCheck
      ) {
        return false;
      }
      return matchesDefinitionCacheScope(keyScope, scope, changeSetId, domainScope);
    },
  });
}

/** 在移除或撤回单项草稿后清理受影响的详情、列表、待移除清单与引用缓存。 */
export async function invalidateDefinitionAfterDraftChange(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeSetId: string,
  stableId?: string | null,
): Promise<void> {
  if (stableId) {
    queryClient.removeQueries({
      predicate: (query) => {
        const [resource, keyScope, params] = query.queryKey;
        if (resource !== DEFINITION_RESOURCES.detail) {
          return false;
        }
        if (!matchesDefinitionCacheScope(keyScope, scope, changeSetId)) {
          return false;
        }
        const detailParams = params as { id?: string } | undefined;
        return detailParams?.id === stableId;
      },
    });
  }

  await queryClient.invalidateQueries({
    predicate: (query) => {
      const [resource, keyScope] = query.queryKey;
      if (
        resource !== DEFINITION_RESOURCES.list &&
        resource !== DEFINITION_RESOURCES.nameCheck &&
        resource !== DEFINITION_RESOURCES.workspaceRemovals &&
        resource !== DEFINITION_RESOURCES.replacementCandidates &&
        resource !== 'reusable:uses'
      ) {
        return false;
      }
      return matchesDefinitionCacheScope(keyScope, scope, changeSetId);
    },
  });
}
