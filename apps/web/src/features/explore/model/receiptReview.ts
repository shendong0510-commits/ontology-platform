// 读取依据、重读原页、引用复核与可见状态签名纯逻辑模型：组装回执上下文、解析重读响应与输出精炼复核结论。
import type {
  AggregateGroup,
  AggregateResult,
  LookupResult,
  MetricResult,
  MissingObject,
  ObjectCandidate,
  ObjectFreshness,
  ObjectItem,
  ObjectKey,
  ObjectResult,
  ObjectRows,
  ObjectValueIssue,
  UnlinkedObject,
  WithheldColumn,
} from '../../../shared/api/objects';
import type {
  DefinitionReference,
  ObjectReference,
  ReadReceipt,
  ReferenceCheck,
  ReferenceReview,
  ReviewReferences,
  SetReference,
} from '../../../shared/api/receipts';
import { ApiProblemError } from '../../../shared/api/requests';
import {
  type ClassifiedReadError,
  classifyReadError,
  getWithheldPropertySet,
  NO_DATA_ACCESS_MESSAGE,
  type ResolvedObjectTypeMeta,
} from './exploreQuery';

/** 用于同屏跨区域去重的结果状态签名：按行范围、发布+快照、时效和隐藏属性集合精确比对，而非仅按回执号。 */
export interface VisibleResultStatusSignature {
  readonly rowScopeKey: string;
  readonly snapshotKey: string;
  readonly isStale: boolean;
  readonly isBehind: boolean;
  readonly withheldKey: string;
}

/** 计算单次读取结果在指定对象类型下的规范状态签名，供列表、候选与详情按同屏可见性去重。 */
export function buildResultStatusSignature(
  result: {
    readonly release: number;
    readonly dataSnapshot: string;
    readonly rowScope: readonly ObjectRows[];
    readonly freshness: readonly ObjectFreshness[];
    readonly withheld: readonly WithheldColumn[];
  },
  objectTypeApiName: string,
): VisibleResultStatusSignature {
  const scopeEntry = result.rowScope.find((entry) => entry.objectType === objectTypeApiName);
  let rowScopeKey = '';
  if (scopeEntry) {
    if (scopeEntry.rows === 'plants') {
      const normalizedPlants = Array.from(new Set(scopeEntry.plants ?? [])).sort();
      rowScopeKey = `plants:${normalizedPlants.join('\u001f')}`;
    } else {
      rowScopeKey = scopeEntry.rows;
    }
  }

  const freshnessEntry = result.freshness.find((entry) => entry.objectType === objectTypeApiName);
  const withheldProps = Array.from(getWithheldPropertySet(result.withheld, objectTypeApiName)).sort();

  return {
    rowScopeKey,
    snapshotKey: `${result.release}::${result.dataSnapshot}`,
    isStale: Boolean(freshnessEntry?.stale),
    isBehind: Boolean(freshnessEntry?.behind),
    withheldKey: withheldProps.join('\u001f'),
  };
}

export type ReceiptOriginKind = 'table' | 'lookup' | 'detail' | 'relation' | 'aggregate';

export interface ReceiptEvidenceTarget {
  /** 来源上下文：区分列表查询、候选查找、单对象详情、关联对象与关联统计，绝不混用另一结果的回执。 */
  readonly origin: ReceiptOriginKind;
  readonly originLabel: string;
  readonly receiptId: string;
  /** 该结果当前所在页码（1-based），作为重读原页的默认页码。 */
  readonly currentPage: number;
  readonly release: number;
  readonly dataSnapshot: string;
  readonly dataVersion: string;
  readonly rowScope: readonly ObjectRows[];
  readonly freshness: readonly ObjectFreshness[];
  readonly withheld: readonly WithheldColumn[];
  readonly objectTypeApiName: string;
  readonly objectTypeName: string;
  /** 仅当目录真实返回版本号时携带，供复核定义使用。 */
  readonly definitionVersion?: string;
  /** 仅当从具体对象上下文打开时携带，供一并复核对象项使用。 */
  readonly selectedObject?: {
    readonly objectType: string;
    readonly key: ObjectKey;
    readonly title?: string;
  };
  /** 仅当从统计结果打开时携带，供重读原页还原分组与指标列标题。 */
  readonly aggregateLabels?: {
    readonly groupByLabels: readonly string[];
    readonly metricLabels: readonly string[];
    readonly groupBy: readonly (string | undefined)[];
    readonly metrics: readonly (string | undefined)[];
  };
}

export interface ParsedRereadRow {
  readonly objectType: string;
  readonly key: ObjectKey;
  readonly from?: ObjectKey;
  readonly title: string;
  readonly properties: Readonly<Record<string, string | number | boolean | null>>;
  readonly match?: ObjectCandidate['match'];
  readonly code?: string;
}

export interface ParsedRereadResult {
  readonly kind: 'lookup' | 'objects' | 'aggregate' | 'other';
  readonly items: readonly ParsedRereadRow[];
  readonly groups: readonly AggregateGroup[];
  readonly rowScope: readonly ObjectRows[];
  readonly withheld: readonly WithheldColumn[];
  readonly freshness: readonly ObjectFreshness[];
  readonly missingKeys: readonly MissingObject[];
  readonly unlinked: readonly UnlinkedObject[];
  readonly issues: readonly ObjectValueIssue[];
  readonly total?: number;
  readonly lookupStatus?: 'ok' | 'no_index';
  readonly unique?: boolean;
  readonly coverage?: 'complete' | 'partial';
}

export interface ClassifiedReceiptError extends ClassifiedReadError {
  readonly isAccessRevoked: boolean;
  readonly code?: string;
}

export type ReviewStatusTone = 'ok' | 'warn' | 'bad' | 'info' | 'neutral';

export interface FormattedReviewItem {
  readonly id: string;
  readonly label: string;
  readonly tone: ReviewStatusTone;
  readonly badge: string;
  readonly facts: readonly string[];
  readonly currentReceipt?: string;
}

/** 构造对象列表结果的读取依据上下文。 */
export function buildTableReceiptTarget(
  result: ObjectResult,
  meta: ResolvedObjectTypeMeta,
  fallbackPage: number,
): ReceiptEvidenceTarget {
  return {
    origin: 'table',
    originLabel: '对象列表',
    receiptId: result.receipt,
    currentPage: result.page || fallbackPage,
    release: result.release,
    dataSnapshot: result.dataSnapshot,
    dataVersion: result.dataVersion,
    rowScope: result.rowScope,
    freshness: result.freshness,
    withheld: result.withheld,
    objectTypeApiName: meta.apiName,
    objectTypeName: meta.name,
    definitionVersion: meta.catalogVersion,
  };
}

/** 构造名称/编码查找结果的读取依据上下文。 */
export function buildLookupReceiptTarget(
  result: LookupResult,
  meta: ResolvedObjectTypeMeta,
): ReceiptEvidenceTarget {
  return {
    origin: 'lookup',
    originLabel: '名称/编码查找',
    receiptId: result.receipt,
    currentPage: result.page || 1,
    release: result.release,
    dataSnapshot: result.dataSnapshot,
    dataVersion: result.dataVersion,
    rowScope: result.rowScope,
    freshness: result.freshness,
    withheld: result.withheld,
    objectTypeApiName: meta.apiName,
    objectTypeName: meta.name,
    definitionVersion: meta.catalogVersion,
  };
}

/** 构造对象详情结果的读取依据上下文，附带当前选中对象用于引用复核。 */
export function buildDetailReceiptTarget(
  state:
    | { readonly status: 'ready'; readonly item: ObjectItem; readonly result: ObjectResult }
    | { readonly status: 'missing'; readonly originalKey: ObjectKey; readonly result: ObjectResult },
  meta: ResolvedObjectTypeMeta,
): ReceiptEvidenceTarget {
  const { result } = state;
  return {
    origin: 'detail',
    originLabel: '对象详情',
    receiptId: result.receipt,
    currentPage: result.page || 1,
    release: result.release,
    dataSnapshot: result.dataSnapshot,
    dataVersion: result.dataVersion,
    rowScope: result.rowScope,
    freshness: result.freshness,
    withheld: result.withheld,
    objectTypeApiName: meta.apiName,
    objectTypeName: meta.name,
    definitionVersion: meta.catalogVersion,
    selectedObject:
      state.status === 'ready'
        ? {
            objectType: state.item.objectType || meta.apiName,
            key: state.item.key,
            title: state.item.title,
          }
        : {
            objectType: meta.apiName,
            key: state.originalKey,
          },
  };
}

/** 构造关联对象查询结果的读取依据上下文，使用该次关联查询自身返回的回执号。 */
export function buildRelationReceiptTarget(
  result: ObjectResult,
  targetMeta: ResolvedObjectTypeMeta,
  relationLabel: string,
  fallbackPage: number,
): ReceiptEvidenceTarget {
  return {
    origin: 'relation',
    originLabel: `关联对象 · ${relationLabel}`,
    receiptId: result.receipt,
    currentPage: result.page || fallbackPage,
    release: result.release,
    dataSnapshot: result.dataSnapshot,
    dataVersion: result.dataVersion,
    rowScope: result.rowScope,
    freshness: result.freshness,
    withheld: result.withheld,
    objectTypeApiName: targetMeta.apiName,
    objectTypeName: targetMeta.name,
    definitionVersion: targetMeta.catalogVersion,
  };
}

/** 构造关联对象统计结果的读取依据上下文，使用统计接口自身返回的回执号。 */
export function buildAggregateReceiptTarget(
  result: AggregateResult,
  targetMeta: ResolvedObjectTypeMeta,
  relationLabel: string,
  aggregateLabels: {
    readonly groupByLabels: readonly string[];
    readonly metricLabels: readonly string[];
  },
  fallbackPage: number,
): ReceiptEvidenceTarget {
  return {
    origin: 'aggregate',
    originLabel: `关联统计 · ${relationLabel}`,
    receiptId: result.receipt,
    currentPage: result.page || fallbackPage,
    release: result.release,
    dataSnapshot: result.dataSnapshot,
    dataVersion: result.dataVersion,
    rowScope: result.rowScope,
    freshness: result.freshness,
    withheld: result.withheld,
    objectTypeApiName: targetMeta.apiName,
    objectTypeName: targetMeta.name,
    definitionVersion: targetMeta.catalogVersion,
    aggregateLabels: {
      ...aggregateLabels,
      groupBy: (result.request.groupBy ?? []).map((key) => typeof key === 'string' ? key : undefined),
      metrics: result.request.metrics.map((metric) =>
        metric.op !== 'count' && typeof metric.value === 'string' ? metric.value : undefined),
    },
  };
}

export const RECEIPT_SOURCE_LABELS: Partial<Record<ReadReceipt['source'], string>> = {
  browse: '对象浏览',
  api: '业务应用',
  agent: 'Agent',
  sample: '样例预览',
  trial: '试算试运行',
  review: '复核重跑',
  precheck: '提交预检',
};

export const RECEIPT_TOOL_LABELS: Readonly<Record<string, string>> = {
  query_objects: '对象集查询',
  lookup_objects: '按名称或编码查找',
  aggregate_objects: '对象统计',
  call_function: '函数调用',
  get_metrics: '指标查询',
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObjectKey(value: unknown): value is ObjectKey {
  return typeof value === 'string' || typeof value === 'number';
}

function isScalarValue(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function parseScalarRecord(
  raw: unknown,
): Readonly<Record<string, string | number | boolean | null>> {
  if (!isPlainRecord(raw)) {
    return {};
  }
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isScalarValue(v)) {
      out[k] = v;
    }
  }
  return out;
}

function parseRowScopeList(raw: unknown): ObjectRows[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: ObjectRows[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.objectType !== 'string') {
      continue;
    }
    const rows = item.rows;
    if (rows !== 'all' && rows !== 'plants' && rows !== 'none') {
      continue;
    }
    const plants = Array.isArray(item.plants)
      ? item.plants.filter((p): p is string => typeof p === 'string')
      : undefined;
    result.push({
      objectType: item.objectType,
      rows,
      ...(plants ? { plants } : {}),
    });
  }
  return result;
}

function parseWithheldList(raw: unknown): WithheldColumn[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: WithheldColumn[] = [];
  for (const item of raw) {
    if (
      isPlainRecord(item) &&
      typeof item.objectType === 'string' &&
      typeof item.property === 'string' &&
      item.reason === 'not_released'
    ) {
      result.push({
        objectType: item.objectType,
        property: item.property,
        reason: 'not_released',
      });
    }
  }
  return result;
}

function parseFreshnessList(raw: unknown): ObjectFreshness[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: ObjectFreshness[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.objectType !== 'string') {
      continue;
    }
    result.push({
      objectType: item.objectType,
      behind: Boolean(item.behind),
      ...(typeof item.unknownReason === 'string' ? { unknownReason: item.unknownReason } : {}),
      ...(typeof item.coveredThrough === 'string' ? { coveredThrough: item.coveredThrough } : {}),
      ...(typeof item.lagSeconds === 'number' ? { lagSeconds: item.lagSeconds } : {}),
      ...(typeof item.stale === 'boolean' ? { stale: item.stale } : {}),
    });
  }
  return result;
}

function parseMissingKeysList(raw: unknown): MissingObject[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: MissingObject[] = [];
  for (const item of raw) {
    if (
      isPlainRecord(item) &&
      isObjectKey(item.key) &&
      (item.reason === 'not_found' || item.reason === 'unresolved')
    ) {
      result.push({
        key: item.key,
        reason: item.reason,
      });
    }
  }
  return result;
}

function parseUnlinkedList(raw: unknown): UnlinkedObject[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: UnlinkedObject[] = [];
  for (const item of raw) {
    if (
      isPlainRecord(item) &&
      isObjectKey(item.key) &&
      (item.reason === 'missing_key' ||
        item.reason === 'unmatched' ||
        item.reason === 'empty' ||
        item.reason === 'unresolved')
    ) {
      result.push({
        key: item.key,
        reason: item.reason,
      });
    }
  }
  return result;
}

function parseMetricResult(raw: unknown): MetricResult | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const rows = typeof raw.rows === 'number' ? raw.rows : 0;
  const nulls = typeof raw.nulls === 'number' ? raw.nulls : 0;
  const value = isScalarValue(raw.value) ? raw.value : null;
  const byUnit: Array<{ unit: string; value: string | number | boolean | null }> | undefined =
    Array.isArray(raw.byUnit)
      ? raw.byUnit.reduce<Array<{ unit: string; value: string | number | boolean | null }>>(
          (acc, entry) => {
            if (isPlainRecord(entry) && typeof entry.unit === 'string') {
              acc.push({
                unit: entry.unit,
                value: isScalarValue(entry.value) ? entry.value : null,
              });
            }
            return acc;
          },
          [],
        )
      : undefined;

  return {
    value,
    rows,
    nulls,
    ...(typeof raw.unit === 'string' && raw.unit.length > 0 ? { unit: raw.unit } : {}),
    ...(typeof raw.exact === 'boolean' ? { exact: raw.exact } : {}),
    ...(typeof raw.missingUnit === 'number' ? { missingUnit: raw.missingUnit } : {}),
    ...(byUnit ? { byUnit } : {}),
  };
}

function parseAggregateGroups(raw: unknown): AggregateGroup[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const groups: AggregateGroup[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || !Array.isArray(item.metrics)) {
      continue;
    }
    const key = Array.isArray(item.key)
      ? item.key.map((entry) => (isScalarValue(entry) ? entry : null))
      : [];
    const metrics: MetricResult[] = [];
    for (const rawMetric of item.metrics) {
      const parsedMetric = parseMetricResult(rawMetric);
      if (parsedMetric) {
        metrics.push(parsedMetric);
      }
    }
    groups.push({ key, metrics });
  }
  return groups;
}

function parseIssuesList(raw: unknown): ObjectValueIssue[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: ObjectValueIssue[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.objectType !== 'string') {
      continue;
    }
    if (
      item.kind === 'out_of_domain' &&
      isObjectKey(item.key) &&
      typeof item.property === 'string' &&
      typeof item.constraint === 'string'
    ) {
      result.push({
        objectType: item.objectType,
        key: item.key,
        property: item.property,
        kind: 'out_of_domain',
        constraint: item.constraint,
      });
    } else if (item.kind === 'cardinality') {
      result.push({
        objectType: item.objectType,
        kind: 'cardinality',
        ...(isObjectKey(item.key) ? { key: item.key } : {}),
        ...(typeof item.link === 'string' ? { link: item.link } : {}),
      });
    } else if (item.kind === 'unmapped' && typeof item.property === 'string') {
      result.push({
        objectType: item.objectType,
        kind: 'unmapped',
        property: item.property,
      });
    }
  }
  return result;
}

function isCandidateMatch(value: unknown): value is ObjectCandidate['match'] {
  return value === 'name' || value === 'alias' || value === 'code' || value === 'similar';
}

/** 仅解析 RereadPage.result 中真实返回的授权数据，绝不沿用原页面数据或输出裸 JSON。 */
export function parseRereadPageResult(rawResult: Record<string, unknown>): ParsedRereadResult {
  const rowScope = parseRowScopeList(rawResult.rowScope);
  const withheld = parseWithheldList(rawResult.withheld);
  const freshness = parseFreshnessList(rawResult.freshness);
  const missingKeys = parseMissingKeysList(rawResult.missingKeys);
  const unlinked = parseUnlinkedList(rawResult.unlinked);
  const issues = parseIssuesList(rawResult.issues);
  const total = typeof rawResult.total === 'number' ? rawResult.total : undefined;
  const groups = parseAggregateGroups(rawResult.groups);

  const isLookupShape =
    (rawResult.status === 'ok' || rawResult.status === 'no_index') &&
    (typeof rawResult.unique === 'boolean' ||
      rawResult.coverage === 'complete' ||
      rawResult.coverage === 'partial');

  const items: ParsedRereadRow[] = [];
  if (Array.isArray(rawResult.items)) {
    for (const rawItem of rawResult.items) {
      if (!isPlainRecord(rawItem) || !isObjectKey(rawItem.key)) {
        continue;
      }
      items.push({
        objectType: typeof rawItem.objectType === 'string' ? rawItem.objectType : '',
        key: rawItem.key,
        ...(isObjectKey(rawItem.from) ? { from: rawItem.from } : {}),
        title: typeof rawItem.title === 'string' ? rawItem.title : String(rawItem.key),
        properties: parseScalarRecord(rawItem.properties),
        ...(isCandidateMatch(rawItem.match) ? { match: rawItem.match } : {}),
        ...(typeof rawItem.code === 'string' && rawItem.code.length > 0 ? { code: rawItem.code } : {}),
      });
    }
  }

  const kind: ParsedRereadResult['kind'] = Array.isArray(rawResult.groups)
    ? 'aggregate'
    : isLookupShape
      ? 'lookup'
      : Array.isArray(rawResult.items)
        ? 'objects'
        : 'other';

  return {
    kind,
    items,
    groups,
    rowScope,
    withheld,
    freshness,
    missingKeys,
    unlinked,
    issues,
    total,
    lookupStatus:
      rawResult.status === 'ok' || rawResult.status === 'no_index' ? rawResult.status : undefined,
    unique: typeof rawResult.unique === 'boolean' ? rawResult.unique : undefined,
    coverage:
      rawResult.coverage === 'complete' || rawResult.coverage === 'partial'
        ? rawResult.coverage
        : undefined,
  };
}

/** 构造 POST /api/v1/references/review 的请求体；仅在具备真实版本时纳入定义项。 */
export function buildReviewReferencesRequest(
  ontology: string,
  target: ReceiptEvidenceTarget,
  receiptId: string,
): ReviewReferences {
  const refs: Array<DefinitionReference | ObjectReference | SetReference> = [
    {
      id: 'set',
      kind: 'set',
      receipt: receiptId,
    },
  ];

  if (target.selectedObject) {
    refs.push({
      id: 'object',
      kind: 'object',
      objectType: target.selectedObject.objectType,
      key: target.selectedObject.key,
      ...(target.selectedObject.title ? { title: target.selectedObject.title } : {}),
    });
  }

  if (target.definitionVersion) {
    refs.push({
      id: 'definition',
      kind: 'definition',
      definition: {
        kind: 'objectType',
        id: target.objectTypeApiName,
        version: target.definitionVersion,
      },
    });
  }

  return { ontology, refs };
}

/** 将回执读取、重读或复核错误转换为准确中文原因，并区分快照过期与权限收回。 */
export function classifyReceiptError(
  error: unknown,
  context: 'receipt' | 'reread' | 'review',
): ClassifiedReceiptError {
  if (error instanceof ApiProblemError) {
    const { problem } = error;
    const requestId = problem.requestId ?? undefined;
    const isAccessRevoked = problem.status === 403 || problem.status === 404;

    if (problem.code === 'not_replayable') {
      return {
        kind: 'invalid_input',
        code: problem.code,
        message: problem.detail || '此回执不支持重读原页与复核。',
        requestId,
        retryable: false,
        isAccessRevoked: false,
      };
    }
    if (problem.code === 'data_unavailable' && context === 'reread') {
      return {
        kind: 'data_unavailable',
        code: problem.code,
        message:
          problem.detail ||
          '原读取清单引用的历史快照已过期或不可用，无法重读原页（不会改用最新数据替代）。',
        requestId,
        retryable: false,
        isAccessRevoked: false,
      };
    }
    if (problem.status === 404 && (context === 'receipt' || context === 'reread')) {
      return {
        kind: 'not_found',
        code: problem.code,
        message: problem.detail || '未找到该读取回执，可能无权查看或所属对象类型的访问权限已收回。',
        requestId,
        retryable: false,
        isAccessRevoked: true,
      };
    }
    if (problem.status === 403) {
      return {
        kind: 'forbidden',
        code: problem.code,
        message: problem.detail || '当前身份无权执行此核验操作。',
        requestId,
        retryable: false,
        isAccessRevoked: true,
      };
    }

    const base = classifyReadError(error);
    return {
      ...base,
      code: problem.code,
      isAccessRevoked,
    };
  }

  const base = classifyReadError(error);
  return {
    ...base,
    isAccessRevoked: false,
  };
}

function formatHistoricalLine(historical: ReferenceCheck['historical']): string | null {
  if (historical === 'available') {
    return '原快照仍在保留期内，可重读原页';
  }
  if (historical === 'unavailable') {
    return '原快照已过期或不可用，无法重读原页';
  }
  return null;
}

/** 按 ReferenceCheck 格式化“原查询结果”复核结论：保留精准短结论与必要事实，不附加同义复述。 */
export function formatSetReviewCheck(check: ReferenceCheck): FormattedReviewItem {
  const histLine = formatHistoricalLine(check.historical);
  const withHist = (lines: string[]): string[] => (histLine ? [...lines, histLine] : lines);

  if (check.access === 'denied') {
    return {
      id: check.id,
      label: '原查询结果',
      tone: 'bad',
      badge: '无权复核',
      facts: withHist(['当前身份无权按此回执复核。']),
    };
  }
  if (check.access === 'unavailable') {
    return {
      id: check.id,
      label: '原查询结果',
      tone: 'warn',
      badge: '暂不可复核',
      facts: withHist(['当前数据或快照暂不可用，请稍后重试。']),
    };
  }

  const currentReceipt = check.current?.receipt;

  if (check.status === 'unchanged') {
    return {
      id: check.id,
      label: '原查询结果',
      tone: 'ok',
      badge: '与原结果一致',
      facts: withHist([]),
      currentReceipt,
    };
  }

  if (check.status === 'changed') {
    if (check.reason === 'request_invalid') {
      return {
        id: check.id,
        label: '原查询结果',
        tone: 'warn',
        badge: '原查询条件已失效',
        facts: withHist(['原查询引用的定义或条件在当前发布下已不适用，请重新发起查询。']),
        currentReceipt,
      };
    }
    return {
      id: check.id,
      label: '原查询结果',
      tone: 'warn',
      badge: '当前结果已变化',
      facts: withHist(['重跑后的结果、可见数据范围或可见属性与原读取不同。']),
      currentReceipt,
    };
  }

  if (check.reason === 'incomplete') {
    return {
      id: check.id,
      label: '原查询结果',
      tone: 'neutral',
      badge: '原读取未读完',
      facts: withHist(['翻至最后一页后再复核全量结果；单页核对可使用“重读原页”。']),
      currentReceipt,
    };
  }
  if (check.reason === 'too_large') {
    return {
      id: check.id,
      label: '原查询结果',
      tone: 'neutral',
      badge: '超出复核上限',
      facts: withHist(['原读取记录数超过单次复核上限，请缩小筛选范围后重查。']),
      currentReceipt,
    };
  }
  if (check.reason === 'request_invalid') {
    return {
      id: check.id,
      label: '原查询结果',
      tone: 'warn',
      badge: '原查询条件已失效',
      facts: withHist(['原查询引用的定义或条件在当前发布下已失效，请重新发起查询。']),
      currentReceipt,
    };
  }

  return {
    id: check.id,
    label: '原查询结果',
    tone: 'neutral',
    badge: '无法判定',
    facts: withHist([]),
    currentReceipt,
  };
}

/** 按 ReferenceCheck 格式化“对象可见性与标题”复核结论，仅呈现真实可读性与标题变化事实。 */
export function formatObjectReviewCheck(
  check: ReferenceCheck,
  previousTitle?: string,
): FormattedReviewItem {
  const label = '对象可见性与标题';

  if (check.access === 'denied') {
    return {
      id: check.id,
      label,
      tone: 'bad',
      badge: '无权读取',
      facts: [`${NO_DATA_ACCESS_MESSAGE}。`],
    };
  }
  if (check.access === 'unavailable') {
    return {
      id: check.id,
      label,
      tone: 'warn',
      badge: '暂不可复核',
      facts: ['该对象当前数据暂不可用，请稍后重试。'],
    };
  }

  if (check.status === 'unchanged') {
    return {
      id: check.id,
      label,
      tone: 'ok',
      badge: previousTitle ? '可读，标题未变' : '当前仍可读',
      facts: check.current?.title !== undefined ? [`当前标题：${check.current.title}`] : [],
    };
  }

  if (check.status === 'changed') {
    if (check.current?.title !== undefined) {
      return {
        id: check.id,
        label,
        tone: 'warn',
        badge: '标题已变化',
        facts: [
          previousTitle
            ? `标题：${previousTitle} → ${check.current.title}`
            : `当前标题：${check.current.title}`,
        ],
      };
    }
    return {
      id: check.id,
      label,
      tone: 'warn',
      badge: '当前未读到',
      facts: ['该对象已移除或不在当前可见数据范围内。'],
    };
  }

  return {
    id: check.id,
    label,
    tone: 'neutral',
    badge: '无法判定',
    facts: [],
  };
}

/** 按 ReferenceCheck 格式化“类型定义”复核结论，仅呈现生效版本与实质变更事实。 */
export function formatDefinitionReviewCheck(
  check: ReferenceCheck,
  previousVersion: string,
): FormattedReviewItem {
  const versionFacts: string[] = [];
  if (check.current?.version) {
    versionFacts.push(
      check.current.version === previousVersion
        ? `生效版本 v${check.current.version}`
        : `版本 v${previousVersion} → 当前 v${check.current.version}`,
    );
  }
  if (check.replacement) {
    versionFacts.push(`已替代为 ${check.replacement.id}（v${check.replacement.version}）`);
  }

  if (check.access === 'denied') {
    return {
      id: check.id,
      label: '类型定义',
      tone: 'bad',
      badge: '无权或已移除',
      facts: ['当前身份无法查看该定义，或该定义已移除。', ...versionFacts],
    };
  }
  if (check.access === 'unavailable') {
    return {
      id: check.id,
      label: '类型定义',
      tone: 'warn',
      badge: '暂不可复核',
      facts: versionFacts,
    };
  }
  if (check.status === 'unchanged') {
    return {
      id: check.id,
      label: '类型定义',
      tone: 'ok',
      badge: '定义未实质变更',
      facts: versionFacts,
    };
  }
  if (check.status === 'changed') {
    return {
      id: check.id,
      label: '类型定义',
      tone: 'warn',
      badge: '定义已变更',
      facts: versionFacts,
    };
  }
  return {
    id: check.id,
    label: '类型定义',
    tone: 'neutral',
    badge: '无法判定',
    facts: versionFacts,
  };
}

/** 按引用 id 组装去重后的复核结论列表，每项仅展示一次。 */
export function formatReviewItemsList(
  reviewData: ReferenceReview,
  target: ReceiptEvidenceTarget,
): FormattedReviewItem[] {
  const checkById = new Map<string, ReferenceCheck>();
  for (const item of reviewData.items) {
    if (!checkById.has(item.id)) {
      checkById.set(item.id, item);
    }
  }

  const formatted: FormattedReviewItem[] = [];
  const setCheck = checkById.get('set');
  if (setCheck) {
    formatted.push(formatSetReviewCheck(setCheck));
  }

  const objectCheck = checkById.get('object');
  if (objectCheck) {
    formatted.push(formatObjectReviewCheck(objectCheck, target.selectedObject?.title));
  }

  const defCheck = checkById.get('definition');
  if (defCheck && target.definitionVersion) {
    formatted.push(formatDefinitionReviewCheck(defCheck, target.definitionVersion));
  }

  return formatted;
}

/** 格式化重读原页的空结果提示：仅在明确无权限查看这类数据时提示无权，否则保持查空含义。 */
export function formatRereadEmptyMessage(
  kind: 'aggregate' | 'lookup' | 'objects',
  isNoPermission: boolean,
): string {
  if (isNoPermission) {
    return NO_DATA_ACCESS_MESSAGE;
  }
  if (kind === 'aggregate') {
    return '本页无统计分组。';
  }
  if (kind === 'lookup') {
    return '本页无匹配候选。';
  }
  return '本页无可见记录。';
}
