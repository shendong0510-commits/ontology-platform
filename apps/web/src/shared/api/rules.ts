// 函数与查询 API 适配层：封装函数与登记查询列表、详情（含历史发布）、仓库目录、登记预检、草稿保存、试算、视图对照读取与引用名称解析。
import type { QueryClient } from '@tanstack/react-query';
import {
  CHANGES_DRAFTS_API_PREFIX,
  DEFINITION_RESOURCES,
  DEFINITIONS_API_PREFIX,
  formatDefinitionRevisionEtag,
  type SaveObjectDraftPrecondition,
} from './definitions';
import type {
  AggregateGroup,
  AggregateMetric,
  AttributionBasis,
  AttributionDetail,
  AttributionDraft,
  AttributionDraftReceipt,
  AttributionPreview,
  AttributionProposal,
  CheckRun,
  DefinitionDetail,
  DefinitionHit,
  DefinitionHits,
  DefinitionLabels,
  DefinitionStatus,
  DraftFinding,
  FunctionCase,
  FunctionDependency,
  FunctionDetail,
  FunctionDraft,
  FunctionDraftReceipt,
  FunctionEntry,
  FunctionImplementation,
  FunctionInput,
  FunctionInputValue,
  FunctionLink,
  FunctionName,
  FunctionOutput,
  FunctionOutputValue,
  FunctionPackage,
  FunctionPreview,
  FunctionProposal,
  FunctionSelection,
  FunctionSource,
  FunctionSourcePreview,
  FunctionTrial,
  FunctionTrialValues,
  FunctionVersion,
  HealthFinding,
  HealthReport,
  LinkDetail,
  MetricGroup,
  MetricResult,
  MissingObject,
  ObjectFilter,
  ObjectFreshness,
  ObjectItem,
  ObjectKey,
  ObjectRows,
  ObjectValueIssue,
  PropertyBaseType,
  QueryDetail,
  QueryDraft,
  QueryDraftReceipt,
  QueryPreview,
  QueryProposal,
  QueryTrial,
  QueryTrialPage,
  QueryTrialResult,
  QueryValue,
  SavedAttributionDraft,
  SavedFunctionDraft,
  SavedQueryDraft,
  TrialResult,
  ViewColumns,
  ViewPath,
  ViewRequest,
  WithheldColumn,
} from './generated/types.gen';
import { HEALTH_API_PREFIX, HEALTH_RESOURCES } from './healthChecks';
import {
  buildQueryKey,
  isAbortOrStaleError,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';
import { REUSABLE_RESOURCES } from './reusable';

export type {
  AggregateGroup,
  AggregateMetric,
  AttributionBasis,
  AttributionDetail,
  AttributionDraft,
  AttributionDraftReceipt,
  AttributionPreview,
  AttributionProposal,
  CheckRun,
  DefinitionHit,
  DefinitionHits,
  DefinitionLabels,
  DefinitionStatus,
  DraftFinding,
  FunctionCase,
  FunctionDependency,
  FunctionDetail,
  FunctionDraft,
  FunctionDraftReceipt,
  FunctionEntry,
  FunctionImplementation,
  FunctionInput,
  FunctionInputValue,
  FunctionLink,
  FunctionName,
  FunctionOutput,
  FunctionOutputValue,
  FunctionPackage,
  FunctionPreview,
  FunctionProposal,
  FunctionSelection,
  FunctionSource,
  FunctionSourcePreview,
  FunctionTrial,
  FunctionTrialValues,
  FunctionVersion,
  HealthFinding,
  HealthReport,
  MetricGroup,
  MetricResult,
  MissingObject,
  ObjectFilter,
  ObjectFreshness,
  ObjectItem,
  ObjectKey,
  ObjectRows,
  ObjectValueIssue,
  PropertyBaseType,
  QueryDetail,
  QueryDraft,
  QueryDraftReceipt,
  QueryPreview,
  QueryProposal,
  QueryTrial,
  QueryTrialPage,
  QueryTrialResult,
  QueryValue,
  SavedAttributionDraft,
  SavedFunctionDraft,
  SavedQueryDraft,
  TrialResult,
  ViewColumns,
  ViewPath,
  ViewRequest,
  WithheldColumn,
};

export const FUNCTION_REPOSITORY_API_PREFIX = '/api/v1/function-repository';
export const FUNCTIONS_API_PREFIX = '/api/v1/functions';

export const RULE_RESOURCES = {
  list: 'rules:list',
  detail: 'rules:detail',
  repository: 'rules:repository',
  references: 'rules:references',
} as const;

export type FunctionManualDocument = Exclude<FunctionDetail['document'], SavedFunctionDraft>;
export type QueryManualDocument = Exclude<QueryDetail['document'], SavedQueryDraft>;
export type RuleOrQueryDetail = FunctionDetail | AttributionDetail | QueryDetail;
export type RuleOrQueryPreview = FunctionPreview | AttributionPreview | QueryPreview;
export type RuleOrQueryDraft = FunctionDraft | AttributionDraft | QueryDraft;
export type SavedRuleOrQueryDraft = SavedFunctionDraft | SavedAttributionDraft | SavedQueryDraft;
export type RuleOrQueryDraftReceipt =
  | FunctionDraftReceipt
  | AttributionDraftReceipt
  | QueryDraftReceipt;

export interface RuleQueryKeyOptions {
  /** 当前工作台所选域值（具体域 ID、__all__ 或 null），用于隔离缓存作用域。 */
  domainScope: string | null;
}

export interface ListRulesParams {
  objectType?: string | null;
  change?: string | null;
  release?: number | null;
  domainId?: string | null;
  label?: string | null;
  status?: DefinitionStatus | null;
  q?: string | null;
  pageSize?: number;
  cursor?: string | null;
}

export interface RuleListCursorState {
  readonly fnCursor: string | null;
  readonly fnDone: boolean;
  readonly fnBuffer: readonly DefinitionHit[];
  readonly qyCursor: string | null;
  readonly qyDone: boolean;
  readonly qyBuffer: readonly DefinitionHit[];
}

export const INITIAL_RULE_LIST_CURSOR: RuleListCursorState = {
  fnCursor: null,
  fnDone: false,
  fnBuffer: [],
  qyCursor: null,
  qyDone: false,
  qyBuffer: [],
};

export interface RuleListPageResult {
  readonly items: readonly DefinitionHit[];
  readonly nextCursor: RuleListCursorState | null;
  readonly changeId?: string;
  readonly changeRevision?: number;
}

export interface GetRuleDetailOptions {
  /** 与 release 互斥：传 change 查看改动单视图，传 release 查看历史发布，均不传查看当前发布。 */
  change?: string | null;
  release?: number | null;
  signal?: AbortSignal;
}

export interface FunctionDetailRecord {
  data: FunctionDetail;
  /** 本单已保存草稿的单项强 ETag；已发布基线或历史发布视图为 null。 */
  etag: string | null;
  /** 响应头 X-Release；按发布号查看历史时为所请求的历史发布号。 */
  headerRelease: number | null;
}

export interface RuleDetailRecord {
  data: RuleOrQueryDetail;
  /** 本单已保存草稿的单项强 ETag；已发布基线或历史发布视图为 null。 */
  etag: string | null;
  /** 响应头 X-Release；按发布号查看历史时为所请求的历史发布号。 */
  headerRelease: number | null;
}

export interface FunctionRepositoryPage {
  items: FunctionEntry[];
  next?: string;
}

export interface ListFunctionRepositoryParams {
  pageSize?: number;
  cursor?: string | null;
}

export interface CreateFunctionDraftOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface SaveFunctionDraftOptions {
  precondition: SaveObjectDraftPrecondition;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface FunctionDraftSaveResult {
  receipt: RuleOrQueryDraftReceipt;
  etag: string;
  idempotentReplayed: boolean;
}

export interface FunctionTrialResponseRecord {
  result: TrialResult;
  requestId: string | null;
  headerRelease: number | null;
}

export interface QueryTrialResponseRecord {
  result: QueryTrialResult;
  requestId: string | null;
  headerRelease: number | null;
}

export interface ResolvedPropertyRef {
  readonly stableId: string;
  readonly name: string;
  readonly apiName?: string;
  readonly unit?: string;
  readonly baseType?: PropertyBaseType;
}

export interface ResolvedObjectRef {
  readonly id: string;
  readonly name: string;
  readonly apiName?: string;
  readonly primaryKeyId?: string;
  readonly primaryKeyType?: PropertyBaseType;
  readonly properties: ReadonlyMap<string, ResolvedPropertyRef>;
}

export interface ResolvedLinkRef {
  readonly id: string;
  readonly name: string;
  readonly fromName?: string;
  readonly toName?: string;
  readonly fromEndName?: string;
  readonly toEndName?: string;
}

export interface FunctionReferenceMap {
  readonly objects: ReadonlyMap<string, ResolvedObjectRef>;
  readonly links: ReadonlyMap<string, ResolvedLinkRef>;
}

export interface FunctionReferenceIds {
  readonly objectTypeIds: readonly string[];
  readonly linkIds: readonly string[];
}

export const EMPTY_FUNCTION_REFERENCES: FunctionReferenceMap = {
  objects: new Map(),
  links: new Map(),
};

const MAX_REPOSITORY_PAGES = 100;
const REPOSITORY_PAGE_SIZE = 200;

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizePositiveRelease(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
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

/** 严格依据 model 标记与实现种类判断详情是否为分摊规则建模视图。 */
export function isModelingAttributionDetail(
  detail: RuleOrQueryDetail | null | undefined,
): detail is AttributionDetail {
  return Boolean(
    detail &&
      detail.model &&
      detail.document &&
      detail.document.kind === 'function' &&
      'implementation' in detail.document &&
      detail.document.implementation.kind === 'attribution' &&
      'basis' in detail.document,
  );
}

/** 严格依据 model 标记与文档结构判断普通函数（表达式/Python）详情是否为建模视图。 */
export function isModelingFunctionDetail(
  detail: RuleOrQueryDetail | null | undefined,
): detail is FunctionDetail & { model: true; document: SavedFunctionDraft } {
  return Boolean(
    detail &&
      detail.model &&
      detail.document &&
      detail.document.kind === 'function' &&
      'implementation' in detail.document &&
      detail.document.implementation.kind !== 'attribution' &&
      'inputs' in detail.document &&
      'outputs' in detail.document,
  );
}

/** 严格依据 model 标记与文档结构判断查询详情是否为建模视图。 */
export function isModelingQueryDetail(
  detail: RuleOrQueryDetail | null | undefined,
): detail is QueryDetail & { model: true; document: SavedQueryDraft } {
  return Boolean(
    detail &&
      detail.model &&
      detail.document &&
      detail.document.kind === 'query' &&
      'implementation' in detail.document &&
      'view' in detail.document &&
      'request' in detail.document &&
      'columns' in detail.document,
  );
}

/** 判断详情是否为查询定义（含读者手册与建模视图）。 */
export function isQueryDetail(
  detail: RuleOrQueryDetail | null | undefined,
): detail is QueryDetail {
  return Boolean(detail && detail.document && detail.document.kind === 'query');
}

/** 判断预检结果是否为登记查询（Doris 视图）。 */
export function isQueryPreview(
  preview: RuleOrQueryPreview | null | undefined,
): preview is QueryPreview {
  return Boolean(preview && preview.document && preview.document.kind === 'query');
}

/** 判断预检结果是否为分摊规则。 */
export function isAttributionPreview(
  preview: RuleOrQueryPreview | null | undefined,
): preview is AttributionPreview {
  return Boolean(
    preview &&
      preview.document &&
      preview.document.kind === 'function' &&
      preview.document.implementation.kind === 'attribution' &&
      'basis' in preview.document,
  );
}

/** 判断预检结果是否为普通函数（表达式/Python 规则或口径，不含分摊规则）。 */
export function isFunctionPreview(
  preview: RuleOrQueryPreview | null | undefined,
): preview is FunctionPreview {
  return Boolean(
    preview &&
      preview.document &&
      preview.document.kind === 'function' &&
      preview.document.implementation.kind !== 'attribution' &&
      'inputs' in preview.document &&
      'outputs' in preview.document,
  );
}

/** 判断已保存草稿文档是否为分摊规则。 */
export function isSavedAttributionDraft(
  doc: SavedRuleOrQueryDraft | null | undefined,
): doc is SavedAttributionDraft {
  return Boolean(doc && doc.kind === 'function' && doc.implementation.kind === 'attribution');
}

/** 判断已保存草稿文档是否为普通函数（表达式/Python）。 */
export function isSavedFunctionDraft(
  doc: SavedRuleOrQueryDraft | null | undefined,
): doc is SavedFunctionDraft {
  return Boolean(doc && doc.kind === 'function' && doc.implementation.kind !== 'attribution');
}

/** 将双流复合游标状态编码为稳定的查询缓存键片段。 */
export function serializeRuleListCursor(cursor: RuleListCursorState): string {
  const fnPart = `${cursor.fnCursor ?? (cursor.fnDone ? 'END' : 'START')}:${cursor.fnBuffer.map((i) => i.id).join(',')}`;
  const qyPart = `${cursor.qyCursor ?? (cursor.qyDone ? 'END' : 'START')}:${cursor.qyBuffer.map((i) => i.id).join(',')}`;
  return `fn(${fnPart})|qy(${qyPart})`;
}

/** 生成函数与查询分页列表缓存键。 */
export function buildRulesListQueryKey(
  scope: QueryKeyScope,
  params: {
    objectType?: string | null;
    changeId: string | null;
    release?: number | null;
    domainId: string | null;
    label?: string | null;
    status?: DefinitionStatus | null;
    q: string;
    cursor: string | null;
    pageSize: number;
  },
  options: RuleQueryKeyOptions,
): ScopedQueryKey {
  const releaseParam = normalizePositiveRelease(params.release) ?? null;
  const effectiveChangeId = releaseParam !== null ? null : params.changeId;
  return buildQueryKey(
    RULE_RESOURCES.list,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: effectiveChangeId,
    },
    {
      changeId: effectiveChangeId,
      release: releaseParam,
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

/** 生成单条函数与查询详情缓存键（严格区分草稿视图、当前发布视图与历史发布号视图）。 */
export function buildRuleDetailQueryKey(
  scope: QueryKeyScope,
  id: string,
  params: {
    changeId: string | null;
    release: number | null;
  },
  options: RuleQueryKeyOptions,
): ScopedQueryKey {
  const releaseParam = normalizePositiveRelease(params.release) ?? null;
  const effectiveChangeId = releaseParam !== null ? null : params.changeId;
  return buildQueryKey(
    RULE_RESOURCES.detail,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: effectiveChangeId,
    },
    {
      id,
      changeId: effectiveChangeId,
      release: releaseParam,
    },
  );
}

/** 生成函数仓库可选入口缓存键。 */
export function buildFunctionRepositoryQueryKey(
  scope: QueryKeyScope,
  options: RuleQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    RULE_RESOURCES.repository,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: null,
    },
    { all: true },
  );
}

/** 生成函数引用的对象/属性/链接名称解析缓存键，绑定当前视图（改动单或发布号）。 */
export function buildRuleReferencesQueryKey(
  scope: QueryKeyScope,
  refs: FunctionReferenceIds,
  view: { changeId: string | null; release: number | null },
  options: RuleQueryKeyOptions,
): ScopedQueryKey {
  const releaseParam = normalizePositiveRelease(view.release) ?? null;
  const effectiveChangeId = releaseParam !== null ? null : view.changeId;
  return buildQueryKey(
    RULE_RESOURCES.references,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: effectiveChangeId,
    },
    {
      changeId: effectiveChangeId,
      release: releaseParam,
      objectTypeIds: [...refs.objectTypeIds].sort(),
      linkIds: [...refs.linkIds].sort(),
    },
  );
}

async function listDefinitionsByKind(
  requestClient: RequestClient,
  kind: 'function' | 'query',
  params: ListRulesParams = {},
  signal?: AbortSignal,
): Promise<DefinitionHits> {
  const release = normalizePositiveRelease(params.release);
  const change = release !== undefined ? undefined : normalizeOptionalString(params.change);
  const url = buildUrlWithQuery(
    DEFINITIONS_API_PREFIX,
    {
      kind,
      change,
      release,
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

/** 分页查询函数与查询列表（kind=function），支持关键字检索、按域筛选与改动单叠加。 */
export async function listRules(
  requestClient: RequestClient,
  params: ListRulesParams = {},
  signal?: AbortSignal,
): Promise<DefinitionHits> {
  return listDefinitionsByKind(requestClient, 'function', params, signal);
}

function compareRuleOrQueryHits(a: DefinitionHit, b: DefinitionHit): number {
  const nameDiff = (a.name || '').localeCompare(b.name || '', 'zh-Hans-CN');
  if (nameDiff !== 0) {
    return nameDiff;
  }
  return a.id.localeCompare(b.id, 'en');
}

/**
 * 在同一列表内增量分取 function 与 query 两类定义：
 * 每页最多对每类各发一次 pageSize 请求，未输出项保留在下一页游标缓冲中，
 * 既不扫描全表，也不丢项或截断。
 */
export async function listRulesAndQueriesPage(
  requestClient: RequestClient,
  params: Omit<ListRulesParams, 'cursor'> = {},
  cursorState: RuleListCursorState = INITIAL_RULE_LIST_CURSOR,
  signal?: AbortSignal,
): Promise<RuleListPageResult> {
  const pageSize = params.pageSize ?? 20;
  const fnBuffer = [...cursorState.fnBuffer];
  let fnCursor = cursorState.fnCursor;
  let fnDone = cursorState.fnDone;
  const qyBuffer = [...cursorState.qyBuffer];
  let qyCursor = cursorState.qyCursor;
  let qyDone = cursorState.qyDone;

  const needFn = !fnDone && fnBuffer.length < pageSize;
  const needQy = !qyDone && qyBuffer.length < pageSize;

  const [fnRes, qyRes] = await Promise.all([
    needFn
      ? listDefinitionsByKind(
          requestClient,
          'function',
          { ...params, pageSize, cursor: fnCursor },
          signal,
        )
      : Promise.resolve(null),
    needQy
      ? listDefinitionsByKind(
          requestClient,
          'query',
          { ...params, pageSize, cursor: qyCursor },
          signal,
        )
      : Promise.resolve(null),
  ]);

  if (fnRes) {
    const existingIds = new Set(fnBuffer.map((item) => item.id));
    for (const item of fnRes.items) {
      if (!existingIds.has(item.id)) {
        existingIds.add(item.id);
        fnBuffer.push(item);
      }
    }
    const upcoming = fnRes.next?.trim() || null;
    if (!upcoming || upcoming === fnCursor) {
      fnCursor = null;
      fnDone = true;
    } else {
      fnCursor = upcoming;
    }
  }

  if (qyRes) {
    const existingIds = new Set(qyBuffer.map((item) => item.id));
    for (const item of qyRes.items) {
      if (!existingIds.has(item.id)) {
        existingIds.add(item.id);
        qyBuffer.push(item);
      }
    }
    const upcoming = qyRes.next?.trim() || null;
    if (!upcoming || upcoming === qyCursor) {
      qyCursor = null;
      qyDone = true;
    } else {
      qyCursor = upcoming;
    }
  }

  const items: DefinitionHit[] = [];
  const emittedIds = new Set<string>();
  let fnIdx = 0;
  let qyIdx = 0;

  while (items.length < pageSize && (fnIdx < fnBuffer.length || qyIdx < qyBuffer.length)) {
    const fnHead = fnIdx < fnBuffer.length ? fnBuffer[fnIdx] : null;
    const qyHead = qyIdx < qyBuffer.length ? qyBuffer[qyIdx] : null;
    let picked: DefinitionHit;
    if (fnHead && qyHead) {
      if (compareRuleOrQueryHits(fnHead, qyHead) <= 0) {
        picked = fnHead;
        fnIdx += 1;
      } else {
        picked = qyHead;
        qyIdx += 1;
      }
    } else if (fnHead) {
      picked = fnHead;
      fnIdx += 1;
    } else {
      picked = qyHead as DefinitionHit;
      qyIdx += 1;
    }

    if (!emittedIds.has(picked.id)) {
      emittedIds.add(picked.id);
      items.push(picked);
    }
  }

  const remFn = fnBuffer.slice(fnIdx);
  const remQy = qyBuffer.slice(qyIdx);
  const hasNext = remFn.length > 0 || !fnDone || remQy.length > 0 || !qyDone;

  return {
    items,
    nextCursor: hasNext
      ? {
          fnCursor,
          fnDone,
          fnBuffer: remFn,
          qyCursor,
          qyDone,
          qyBuffer: remQy,
        }
      : null,
    changeId: fnRes?.changeId ?? qyRes?.changeId,
    changeRevision: fnRes?.changeRevision ?? qyRes?.changeRevision,
  };
}

/** 读取单条规则、口径或查询详情；change 与 release 严格互斥，历史发布视图不返回可写 ETag。 */
export async function getRuleDefinition(
  requestClient: RequestClient,
  id: string,
  options: GetRuleDetailOptions = {},
): Promise<RuleDetailRecord> {
  const release = normalizePositiveRelease(options.release);
  const change = release !== undefined ? undefined : normalizeOptionalString(options.change);
  const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(id)}`, {
    change,
    release,
  });
  const response = await requestClient.get<RuleOrQueryDetail>(url, {
    signal: options.signal,
  });
  const isHistorical = release !== undefined;
  const etag = isHistorical
    ? null
    : (response.meta.etag ??
      (typeof response.data?.revision === 'number'
        ? formatDefinitionRevisionEtag(response.data.revision)
        : null));
  return {
    data: response.data,
    etag,
    headerRelease: response.meta.release,
  };
}

/** 按详情中的具体入口和清单读取只读预览，改动单与历史发布互斥。 */
export async function getFunctionSource(
  requestClient: RequestClient,
  id: string,
  options: GetRuleDetailOptions & Pick<FunctionImplementation, 'manifest' | 'entry'>,
): Promise<FunctionSourcePreview> {
  const release = normalizePositiveRelease(options.release);
  const url = buildUrlWithQuery(`${FUNCTIONS_API_PREFIX}/${encodeURIComponent(id)}/source`, {
    manifest: options.manifest,
    entry: options.entry,
    change: release === undefined ? normalizeOptionalString(options.change) : undefined,
    release,
  });
  const response = await requestClient.get<FunctionSourcePreview>(url, {
    signal: options.signal,
    headers: { 'Cache-Control': 'no-store' },
  });
  return response.data;
}

/** 读取单页批准目录中的函数仓库入口（不含源代码与文件路径）。 */
export async function listFunctionRepositoryPage(
  requestClient: RequestClient,
  params: ListFunctionRepositoryParams = {},
  signal?: AbortSignal,
): Promise<FunctionRepositoryPage> {
  const url = buildUrlWithQuery(FUNCTION_REPOSITORY_API_PREFIX, {
    pageSize: params.pageSize,
    cursor: normalizeOptionalString(params.cursor),
  });
  const response = await requestClient.get<FunctionRepositoryPage>(url, { signal });
  return {
    items: Array.isArray(response.data?.items) ? response.data.items : [],
    next: response.data?.next?.trim() || undefined,
  };
}

/** 沿 next 游标完整列出批准目录中的所有可选包、精确版本、入口与实现种类。 */
export async function listAllFunctionRepositoryEntries(
  requestClient: RequestClient,
  signal?: AbortSignal,
): Promise<FunctionEntry[]> {
  const allEntries: FunctionEntry[] = [];
  const seenKeys = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_REPOSITORY_PAGES; pageIndex += 1) {
    const page = await listFunctionRepositoryPage(
      requestClient,
      { pageSize: REPOSITORY_PAGE_SIZE, cursor },
      signal,
    );
    for (const entry of page.items) {
      const key = `${entry.package}\0${entry.version}\0${entry.entry}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        allEntries.push(entry);
      }
    }
    if (!page.next || seenCursors.has(page.next)) {
      break;
    }
    seenCursors.add(page.next);
    cursor = page.next;
  }

  return allEntries;
}

/** 只读 POST：按所选改动单、包、版本与入口执行登记预检，返回函数或登记查询拟登记文档、检查项与换版差异。 */
export async function previewFunctionRegistration(
  requestClient: RequestClient,
  selection: FunctionSelection,
  signal?: AbortSignal,
): Promise<RuleOrQueryPreview> {
  const body: FunctionSelection = {
    change: selection.change,
    ...(normalizeOptionalString(selection.stableId)
      ? { stableId: normalizeOptionalString(selection.stableId) }
      : {}),
    package: selection.package,
    version: selection.version,
    entry: selection.entry,
  };
  const response = await requestClient.post<RuleOrQueryPreview>(
    `${FUNCTION_REPOSITORY_API_PREFIX}/preview`,
    body,
    { idempotent: false, signal },
  );
  const data = response.data;
  return {
    ...data,
    checks: Array.isArray(data?.checks) ? data.checks : [],
    changed: Array.isArray(data?.changed) ? data.changed : undefined,
  };
}

function normalizeQueryTrialPage(page: QueryTrialPage): QueryTrialPage {
  return {
    ...page,
    rowScope: Array.isArray(page.rowScope) ? page.rowScope : [],
    withheld: Array.isArray(page.withheld) ? page.withheld : [],
    freshness: Array.isArray(page.freshness) ? page.freshness : [],
    issues: Array.isArray(page.issues) ? page.issues : [],
    missingKeys: Array.isArray(page.missingKeys) ? page.missingKeys : undefined,
    items: Array.isArray(page.items) ? page.items : undefined,
    groups: Array.isArray(page.groups) ? page.groups : undefined,
  };
}

/** 只读 POST：在指定改动单上下文下试算登记查询的第一页授权结果（不附带幂等键，保留响应请求编号）。 */
export async function runQueryTrial(
  requestClient: RequestClient,
  stableId: string,
  body: QueryTrial,
  signal?: AbortSignal,
): Promise<QueryTrialResponseRecord> {
  const response = await requestClient.post<QueryTrialResult>(
    `${FUNCTIONS_API_PREFIX}/${encodeURIComponent(stableId)}/trial-runs`,
    body,
    { idempotent: false, signal },
  );
  const data = response.data;
  const normalized: QueryTrialResult = {
    ...data,
    rowScope: Array.isArray(data?.rowScope) ? data.rowScope : [],
    draft: normalizeQueryTrialPage(data.draft),
    published: data.published ? normalizeQueryTrialPage(data.published) : undefined,
  };
  return {
    result: normalized,
    requestId: response.meta.requestId,
    headerRelease: response.meta.release,
  };
}

/**
 * 读取指定查询定义在当前发布或改动单下的健康检查报告（保留 viewComparisons 视图全量对照结果）。
 * 只读 GET，不自动发起重查。
 */
export async function getQueryHealthReport(
  requestClient: RequestClient,
  params: { definitionId: string; change?: string | null; pageSize?: number },
  signal?: AbortSignal,
): Promise<HealthReport> {
  const url = buildUrlWithQuery(`${HEALTH_API_PREFIX}/findings`, {
    change: normalizeOptionalString(params.change),
    definitionId: normalizeOptionalString(params.definitionId),
    pageSize: params.pageSize ?? 50,
  });
  const response = await requestClient.get<HealthReport>(url, { signal });
  const data = response.data;
  return {
    run: data?.run,
    latest: data?.latest,
    counts: data?.counts,
    viewComparisons: Array.isArray(data?.viewComparisons) ? data.viewComparisons : undefined,
    items: Array.isArray(data?.items) ? data.items : [],
    next: data?.next?.trim() || undefined,
  };
}

/** 只读 POST：在指定改动单上下文下试算规则或口径（不附带幂等键，保留响应请求编号）。 */
export async function runFunctionTrial(
  requestClient: RequestClient,
  stableId: string,
  body: FunctionTrial,
  signal?: AbortSignal,
): Promise<FunctionTrialResponseRecord> {
  const response = await requestClient.post<TrialResult>(
    `${FUNCTIONS_API_PREFIX}/${encodeURIComponent(stableId)}/trial-runs`,
    body,
    { idempotent: false, signal },
  );
  const data = response.data;
  const normalized: TrialResult = {
    ...data,
    items: Array.isArray(data?.items) ? data.items : [],
    rowScope: Array.isArray(data?.rowScope) ? data.rowScope : undefined,
    withheld: Array.isArray(data?.withheld) ? data.withheld : undefined,
    freshness: Array.isArray(data?.freshness) ? data.freshness : undefined,
    issues: Array.isArray(data?.issues) ? data.issues : undefined,
    missingKeys: Array.isArray(data?.missingKeys) ? data.missingKeys : undefined,
  };
  return {
    result: normalized,
    requestId: response.meta.requestId,
    headerRelease: response.meta.release,
  };
}

/** 在当前可写改动单中新建规则、口径或登记查询草稿（不传 stableId）。 */
export async function createFunctionDraft(
  requestClient: RequestClient,
  changeId: string,
  document: RuleOrQueryDraft,
  options: CreateFunctionDraftOptions = {},
): Promise<FunctionDraftSaveResult> {
  const response = await requestClient.post<RuleOrQueryDraftReceipt>(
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

/** 条件保存已有规则、口径或登记查询草稿（重新登记）：首改已发布传 first-draft（If-None-Match: *），续改传 existing-draft（If-Match）。 */
export async function saveFunctionDraft(
  requestClient: RequestClient,
  changeId: string,
  stableId: string,
  document: RuleOrQueryDraft,
  options: SaveFunctionDraftOptions,
): Promise<FunctionDraftSaveResult> {
  const url = `${CHANGES_DRAFTS_API_PREFIX}/${encodeURIComponent(changeId)}/drafts/${encodeURIComponent(stableId)}`;
  const { precondition } = options;
  const response = await requestClient.put<RuleOrQueryDraftReceipt>(url, document, {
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

/** 从一份或多份函数或登记查询建模文档中提取涉及的对象类型与链接类型稳定标识（分摊规则不查对象目录）。 */
export function extractFunctionReferenceIds(
  documents: ReadonlyArray<
    | Pick<FunctionProposal, 'objectType' | 'inputs'>
    | Pick<QueryProposal, 'objectType' | 'request'>
    | Pick<AttributionProposal, 'implementation' | 'basis'>
    | null
    | undefined
  >,
): FunctionReferenceIds {
  const objectSet = new Set<string>();
  const linkSet = new Set<string>();

  for (const doc of documents) {
    if (!doc) {
      continue;
    }
    if ('objectType' in doc && doc.objectType?.trim()) {
      objectSet.add(doc.objectType.trim());
    }
    if (
      'request' in doc &&
      doc.request?.objectSet?.objectType?.trim() &&
      doc.request.objectSet.objectType.includes('-')
    ) {
      objectSet.add(doc.request.objectSet.objectType.trim());
    }
    if ('inputs' in doc && doc.inputs) {
      for (const input of Object.values(doc.inputs)) {
        const agg = input?.source?.aggregate;
        if (agg) {
          if (agg.objectType?.trim()) {
            objectSet.add(agg.objectType.trim());
          }
          if (agg.link?.id?.trim()) {
            linkSet.add(agg.link.id.trim());
          }
        }
        const objs = input?.source?.objects;
        if (objs) {
          if (objs.objectType?.trim()) {
            objectSet.add(objs.objectType.trim());
          }
          if (objs.link?.id?.trim()) {
            linkSet.add(objs.link.id.trim());
          }
        }
      }
    }
  }

  return {
    objectTypeIds: Array.from(objectSet).sort(),
    linkIds: Array.from(linkSet).sort(),
  };
}

function parseResolvedObjectRef(id: string, raw: unknown): ResolvedObjectRef | null {
  if (!raw || typeof raw !== 'object' || !('document' in raw)) {
    return null;
  }
  const detail = raw as Partial<DefinitionDetail>;
  const doc = detail.document;
  if (!doc || typeof doc !== 'object' || doc.kind !== 'objectType') {
    return null;
  }
  const properties = new Map<string, ResolvedPropertyRef>();
  if (Array.isArray(doc.properties)) {
    for (const prop of doc.properties) {
      if (prop.stableId) {
        properties.set(prop.stableId, {
          stableId: prop.stableId,
          name: prop.name?.trim() || prop.apiName?.trim() || '未命名属性',
          apiName: prop.apiName?.trim() || undefined,
          unit: prop.unit?.fixed?.trim() || undefined,
          baseType: prop.baseType,
        });
      }
    }
  }
  const primaryKeyId = doc.primaryKey?.trim() || undefined;
  const primaryKeyType = primaryKeyId ? properties.get(primaryKeyId)?.baseType : undefined;
  return {
    id,
    name: doc.name?.trim() || doc.apiName?.trim() || '未命名对象',
    apiName: doc.apiName?.trim() || undefined,
    primaryKeyId,
    primaryKeyType,
    properties,
  };
}

function parseResolvedLinkRef(id: string, raw: unknown): ResolvedLinkRef | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const detail = raw as Partial<LinkDetail>;
  const doc = detail.document;
  const summary = detail.summary;
  if ((!doc || doc.kind !== 'linkType') && !summary) {
    return null;
  }
  const ends = doc?.ends ?? summary?.ends;
  const name = doc?.name?.trim() || summary?.name?.trim() || '未命名链接';
  return {
    id,
    name,
    fromName: summary?.fromName?.trim() || undefined,
    toName: summary?.toName?.trim() || undefined,
    fromEndName: ends?.from?.name?.trim() || ends?.from?.apiName?.trim() || undefined,
    toEndName: ends?.to?.name?.trim() || ends?.to?.apiName?.trim() || undefined,
  };
}

/**
 * 按当前视图（改动单、当前发布或历史发布）并发解析函数引用的对象、属性与链接名称；
 * 单项无权或不存在时静默跳过，不中断页面呈现，也不泄漏不可见标识。
 */
export async function fetchFunctionReferences(
  requestClient: RequestClient,
  refs: FunctionReferenceIds,
  view: { change?: string | null; release?: number | null },
  signal?: AbortSignal,
): Promise<FunctionReferenceMap> {
  if (refs.objectTypeIds.length === 0 && refs.linkIds.length === 0) {
    return EMPTY_FUNCTION_REFERENCES;
  }

  const release = normalizePositiveRelease(view.release);
  const change = release !== undefined ? undefined : normalizeOptionalString(view.change);

  const objectEntries = await Promise.all(
    refs.objectTypeIds.map(async (objectId): Promise<[string, ResolvedObjectRef] | null> => {
      try {
        const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(objectId)}`, {
          change,
          release,
        });
        const response = await requestClient.get<DefinitionDetail>(url, { signal });
        const parsed = parseResolvedObjectRef(objectId, response.data);
        return parsed ? [objectId, parsed] : null;
      } catch (err) {
        if (isAbortOrStaleError(err)) {
          throw err;
        }
        return null;
      }
    }),
  );

  const linkEntries = await Promise.all(
    refs.linkIds.map(async (linkId): Promise<[string, ResolvedLinkRef] | null> => {
      try {
        const url = buildUrlWithQuery(`${DEFINITIONS_API_PREFIX}/${encodeURIComponent(linkId)}`, {
          change,
          release,
        });
        const response = await requestClient.get<LinkDetail>(url, { signal });
        const parsed = parseResolvedLinkRef(linkId, response.data);
        return parsed ? [linkId, parsed] : null;
      } catch (err) {
        if (isAbortOrStaleError(err)) {
          throw err;
        }
        return null;
      }
    }),
  );

  const objects = new Map<string, ResolvedObjectRef>();
  for (const entry of objectEntries) {
    if (entry) {
      objects.set(entry[0], entry[1]);
    }
  }

  const links = new Map<string, ResolvedLinkRef>();
  for (const entry of linkEntries) {
    if (entry) {
      links.set(entry[0], entry[1]);
    }
  }

  return { objects, links };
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

/** 保存函数草稿后，同步失效同身份/发布/改动单下的规则列表、详情、全局搜索、影响清单与查重缓存。 */
export async function invalidateRuleQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeId: string,
): Promise<void> {
  await queryClient.invalidateQueries({
    predicate: (query) => {
      const [resource, keyScope] = query.queryKey;
      if (
        resource !== RULE_RESOURCES.list &&
        resource !== RULE_RESOURCES.detail &&
        resource !== RULE_RESOURCES.references &&
        resource !== REUSABLE_RESOURCES.search &&
        resource !== REUSABLE_RESOURCES.uses &&
        resource !== DEFINITION_RESOURCES.nameCheck &&
        resource !== HEALTH_RESOURCES.findings
      ) {
        return false;
      }
      return matchesMemberReleaseChange(keyScope, scope, changeId);
    },
  });
}
