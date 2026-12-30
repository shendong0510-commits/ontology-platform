// 关联对象发现、单步遍历与按需统计纯逻辑模型：从目录解析可见关系与目标类型元数据，构造并校验聚合统计请求与结果格式化。
import type { DefinitionStatus } from '../../../shared/api/definitions';
import {
  type AggregateMetric,
  type CatalogDefinition,
  type CatalogRef,
  type CatalogResult,
  type CatalogStatus,
  getCatalogDefinitions,
  type MetricResult,
  type ObjectItem,
  type ObjectKey,
  type ObjectResult,
  type ObjectValueIssue,
  type UnlinkedObject,
} from '../../../shared/api/objects';
import type { RequestClient } from '../../../shared/api/requests';
import {
  extractPropertyApiName,
  findOneOfLabel,
  formatTimestampLocalMinute,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
  type ResolvedPropertyMeta,
} from './exploreQuery';

export const LINKED_PREVIEW_PAGE_SIZE = 6;
export const LINKED_LIST_PAGE_SIZE = 20;
export const AGGREGATE_DEFAULT_PAGE_SIZE = 50;
export const MAX_AGGREGATE_GROUP_BY = 3;
export const MAX_AGGREGATE_METRICS = 10;
export const MAX_LINK_QUERY_CONCURRENCY = 3;
const CATALOG_GET_BATCH_SIZE = 50;

export type AggregateOp = 'count' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max';
export type ElapsedUnit = 'second' | 'minute' | 'hour' | 'day';

export interface CatalogLinkDirection {
  readonly id: string;
  readonly linkTypeId: string;
  readonly linkTypeName: string;
  readonly linkVersion: string;
  readonly linkStatus: CatalogStatus;
  readonly side: 'from' | 'to';
  readonly endApiName: string;
  readonly endName: string;
  readonly endSentence?: string;
  readonly targetTypeApiName: string;
  readonly cardinality?: CatalogDefinition['cardinality'];
  readonly expectsAtMostOne: boolean;
}

export interface DiscoveredRelationMeta {
  readonly direction: CatalogLinkDirection;
  readonly targetMeta: ResolvedObjectTypeMeta;
}

export interface AggregateMetricDraft {
  readonly id: string;
  readonly op: AggregateOp;
  readonly valueMode: 'property' | 'elapsed';
  readonly propertyApiName: string;
  readonly elapsedStartApiName: string;
  readonly elapsedEndApiName: string;
  readonly elapsedUnit: ElapsedUnit;
}

export interface PreparedAggregateSpec {
  readonly draftId: string;
  readonly metric: AggregateMetric;
  readonly label: string;
  readonly property?: ResolvedPropertyMeta;
  readonly isElapsed: boolean;
  readonly elapsedUnit?: ElapsedUnit;
}

export const AGGREGATE_OP_LABELS: Record<AggregateOp, string> = {
  count: '计数',
  countDistinct: '去重计数',
  sum: '求和',
  avg: '平均值',
  min: '最小值',
  max: '最大值',
};

export const ELAPSED_UNIT_LABELS: Record<ElapsedUnit, string> = {
  second: '秒',
  minute: '分钟',
  hour: '小时',
  day: '天',
};

export const UNLINKED_REASON_LABELS: Record<UnlinkedObject['reason'], string> = {
  missing_key: '关联键为空',
  unmatched: '未匹配到目标对象',
  empty: '无关联对象',
  unresolved: '无法确认（受数据权限限制）',
};

function mapCatalogStatus(status: CatalogStatus): DefinitionStatus {
  if (status === 'deprecated') {
    return 'deprecated';
  }
  if (status === 'trial') {
    return 'trial';
  }
  return 'active';
}

/** 仅依据目录对象定义与目录属性定义构建目标类型元数据，支持跨业务域与纯业务只读成员。 */
export function buildCatalogOnlyObjectTypeMeta(
  catalogObject: CatalogDefinition,
  catalogProperties: readonly CatalogDefinition[],
): ResolvedObjectTypeMeta {
  const apiName = catalogObject.id.trim();
  const rawPk = catalogObject.primaryKey?.property?.trim();
  const primaryKeyApiName = rawPk ? extractPropertyApiName(rawPk, apiName) : null;
  const rawDisplay = catalogObject.displayProperty?.trim();
  const titleFromCatalog = rawDisplay ? extractPropertyApiName(rawDisplay, apiName) : null;
  const titleApiName = titleFromCatalog || primaryKeyApiName;

  const properties: ResolvedPropertyMeta[] = [];
  const seen = new Set<string>();

  for (const cat of catalogProperties) {
    if (cat.kind !== 'property') {
      continue;
    }
    const propApiName = extractPropertyApiName(cat.id, apiName);
    if (!propApiName || seen.has(propApiName)) {
      continue;
    }
    seen.add(propApiName);
    properties.push({
      apiName: propApiName,
      name: cat.name?.trim() || propApiName,
      description: cat.description?.trim() || undefined,
      baseType: cat.baseType,
      role: cat.role,
      unitFixed: cat.unit?.trim() || undefined,
      visibility: cat.status === 'recommended' ? 'prominent' : 'normal',
      searchable: cat.searchable ?? false,
      filterable: cat.filterable ?? false,
      aggregatable: cat.aggregatable ?? false,
      oneOf: cat.oneOf,
      isPrimaryKey: primaryKeyApiName === propApiName,
      isTitle: titleApiName === propApiName,
    });
  }

  const propertyByApiName = new Map<string, ResolvedPropertyMeta>();
  for (const prop of properties) {
    propertyByApiName.set(prop.apiName, prop);
  }

  return {
    id: apiName,
    apiName,
    catalogVersion: catalogObject.version?.trim() || undefined,
    name: catalogObject.name?.trim() || apiName,
    description: catalogObject.description?.trim() || undefined,
    grain: catalogObject.grain?.trim() || undefined,
    status: mapCatalogStatus(catalogObject.status),
    showApiNames: false,
    primaryKeyApiName,
    titleApiName,
    properties,
    propertyByApiName,
    lookupRequires: [],
  };
}

/** 按起点类型 API 名从目录链接定义提取可查询方向，自环关系两端均可查询时分别列出。 */
export function extractLinkDirections(
  startTypeApiName: string,
  linkDefinitions: readonly CatalogDefinition[],
): CatalogLinkDirection[] {
  const directions: CatalogLinkDirection[] = [];
  const seenEndApiNames = new Set<string>();

  for (const def of linkDefinitions) {
    if (def.kind !== 'linkType') {
      continue;
    }
    const fromType = def.from?.trim();
    const toType = def.to?.trim();
    const queryable = Array.isArray(def.queryable) ? def.queryable : [];

    if (fromType === startTypeApiName && toType && queryable.includes('forward')) {
      const endApiName = def.ends?.from?.apiName?.trim() || '';
      if (endApiName && !seenEndApiNames.has(endApiName)) {
        seenEndApiNames.add(endApiName);
        directions.push({
          id: `${def.id}:from:${endApiName}`,
          linkTypeId: def.id,
          linkTypeName: def.name?.trim() || def.id,
          linkVersion: def.version,
          linkStatus: def.status,
          side: 'from',
          endApiName,
          endName: def.ends?.from?.name?.trim() || def.name?.trim() || endApiName,
          endSentence: def.ends?.from?.sentence?.trim() || undefined,
          targetTypeApiName: toType,
          cardinality: def.cardinality,
          expectsAtMostOne: def.cardinality === 'one-to-one',
        });
      }
    }

    if (toType === startTypeApiName && fromType && queryable.includes('reverse')) {
      const endApiName = def.ends?.to?.apiName?.trim() || '';
      if (endApiName && !seenEndApiNames.has(endApiName)) {
        seenEndApiNames.add(endApiName);
        directions.push({
          id: `${def.id}:to:${endApiName}`,
          linkTypeId: def.id,
          linkTypeName: def.name?.trim() || def.id,
          linkVersion: def.version,
          linkStatus: def.status,
          side: 'to',
          endApiName,
          endName: def.ends?.to?.name?.trim() || def.name?.trim() || endApiName,
          endSentence: def.ends?.to?.sentence?.trim() || undefined,
          targetTypeApiName: fromType,
          cardinality: def.cardinality,
          expectsAtMostOne:
            def.cardinality === 'one-to-one' || def.cardinality === 'one-to-many',
        });
      }
    }
  }

  return directions;
}

/** 分批拉取目录项（每批最多 50 项，严格附带指定发布号），返回含 related 的完整目录项。 */
export async function fetchCatalogItemsInBatches(
  requestClient: RequestClient,
  ontology: string,
  release: number | undefined,
  refs: readonly CatalogRef[],
  signal: AbortSignal,
): Promise<CatalogResult['items']> {
  if (refs.length === 0) {
    return [];
  }
  const collected: CatalogResult['items'] = [];
  for (let offset = 0; offset < refs.length; offset += CATALOG_GET_BATCH_SIZE) {
    const batch = refs.slice(offset, offset + CATALOG_GET_BATCH_SIZE);
    const res = await getCatalogDefinitions(
      requestClient,
      {
        ontology,
        ...(release !== undefined ? { release } : {}),
        refs: batch,
      },
      signal,
    );
    for (const item of res.items) {
      collected.push(item);
    }
  }
  return collected;
}

/** 通过已发布目录发现当前对象类型在指定发布下的可见关系方向，并批量补齐目标对象类型与属性元数据。 */
export async function discoverObjectRelationsFromCatalog(
  requestClient: RequestClient,
  ontology: string,
  release: number | undefined,
  startTypeApiName: string,
  signal: AbortSignal,
): Promise<DiscoveredRelationMeta[]> {
  const startItems = await fetchCatalogItemsInBatches(
    requestClient,
    ontology,
    release,
    [{ kind: 'objectType', id: startTypeApiName }],
    signal,
  );
  const startEntry = startItems.find(
    (entry) =>
      entry.definition.kind === 'objectType' && entry.definition.id === startTypeApiName,
  );
  if (!startEntry?.related || startEntry.related.length === 0) {
    return [];
  }

  const linkRefs: CatalogRef[] = [];
  const seenLinkIds = new Set<string>();
  for (const rel of startEntry.related) {
    if (rel.kind === 'linkType' && rel.id && !seenLinkIds.has(rel.id)) {
      seenLinkIds.add(rel.id);
      linkRefs.push({ kind: 'linkType', id: rel.id });
    }
  }
  if (linkRefs.length === 0) {
    return [];
  }

  const linkItems = await fetchCatalogItemsInBatches(
    requestClient,
    ontology,
    release,
    linkRefs,
    signal,
  );
  const directions = extractLinkDirections(
    startTypeApiName,
    linkItems.map((entry) => entry.definition),
  );
  if (directions.length === 0) {
    return [];
  }

  const uniqueTargetTypeIds = Array.from(
    new Set(directions.map((dir) => dir.targetTypeApiName)),
  );
  const targetTypeItems = await fetchCatalogItemsInBatches(
    requestClient,
    ontology,
    release,
    uniqueTargetTypeIds.map((id) => ({ kind: 'objectType' as const, id })),
    signal,
  );

  const targetObjectByApiName = new Map<string, CatalogDefinition>();
  const propRefs: CatalogRef[] = [];
  const seenPropIds = new Set<string>();

  for (const item of targetTypeItems) {
    if (item.definition.kind !== 'objectType') {
      continue;
    }
    const targetApiName = item.definition.id.trim();
    if (!targetApiName) {
      continue;
    }
    targetObjectByApiName.set(targetApiName, item.definition);
    for (const rel of item.related ?? []) {
      if (rel.kind === 'property' && rel.id && !seenPropIds.has(rel.id)) {
        seenPropIds.add(rel.id);
        propRefs.push({ kind: 'property', id: rel.id });
      }
    }
  }

  const targetPropItems = await fetchCatalogItemsInBatches(
    requestClient,
    ontology,
    release,
    propRefs,
    signal,
  );

  const propsByTargetType = new Map<string, CatalogDefinition[]>();
  for (const entry of targetPropItems) {
    const def = entry.definition;
    if (def.kind !== 'property') {
      continue;
    }
    const ownerType =
      def.objectType?.trim() ||
      (def.id.includes('.') ? def.id.slice(0, def.id.indexOf('.')).trim() : '');
    if (!ownerType) {
      continue;
    }
    const list = propsByTargetType.get(ownerType) ?? [];
    list.push(def);
    propsByTargetType.set(ownerType, list);
  }

  const targetMetaByApiName = new Map<string, ResolvedObjectTypeMeta>();
  for (const [targetApiName, catalogObject] of targetObjectByApiName.entries()) {
    const props = propsByTargetType.get(targetApiName) ?? [];
    targetMetaByApiName.set(
      targetApiName,
      buildCatalogOnlyObjectTypeMeta(catalogObject, props),
    );
  }

  const resolved: DiscoveredRelationMeta[] = [];
  for (const direction of directions) {
    const targetMeta = targetMetaByApiName.get(direction.targetTypeApiName);
    if (!targetMeta) {
      continue;
    }
    resolved.push({ direction, targetMeta });
  }
  return resolved;
}

/** 在关联查询结果中查找指定起点对象的未关联原因（区分无数据与受行范围限制无法确认）。 */
export function findUnlinkedForKey(
  result: ObjectResult | null,
  startKey: ObjectKey,
): UnlinkedObject | null {
  if (!result?.unlinked || result.unlinked.length === 0) {
    return null;
  }
  const targetStr = objectKeyToString(startKey);
  return (
    result.unlinked.find((entry) => objectKeyToString(entry.key) === targetStr) ?? null
  );
}

/** 判断查询结果中是否包含基数异常记录。 */
export function hasCardinalityIssue(
  issues: readonly ObjectValueIssue[] | undefined,
  endApiName?: string,
): boolean {
  if (!issues || issues.length === 0) {
    return false;
  }
  return issues.some(
    (issue) =>
      issue.kind === 'cardinality' &&
      (!endApiName || !issue.link || issue.link === endApiName),
  );
}

/** 仅当同组关联卡片出现重名标题时，按编码属性或主键生成简短区分副标，非重名不附加冗余信息。 */
export function buildHomonymChipSubLabels(
  items: readonly ObjectItem[],
  targetMeta: ResolvedObjectTypeMeta,
): ReadonlyMap<string, string> {
  const titleCounts = new Map<string, number>();
  for (const item of items) {
    const title = item.title?.trim() || objectKeyToString(item.key);
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }

  const codeProp = targetMeta.properties.find(
    (prop) => prop.role === 'code' && prop.apiName !== targetMeta.titleApiName,
  );

  const map = new Map<string, string>();
  items.forEach((item, index) => {
    const keyStr = objectKeyToString(item.key);
    const title = item.title?.trim() || keyStr;
    if ((titleCounts.get(title) ?? 0) < 2) {
      return;
    }
    const codeVal = codeProp ? item.properties[codeProp.apiName] : undefined;
    const sub =
      codeVal !== undefined && codeVal !== null && String(codeVal).trim().length > 0
        ? String(codeVal).trim()
        : keyStr;
    if (sub && sub !== title) {
      map.set(`${keyStr}::${index}`, sub);
    }
  });

  return map;
}

/** 返回可用于分组的授权可见维度属性（严格排除 withheld，不要求 aggregatable）。 */
export function getGroupableProperties(
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
): ResolvedPropertyMeta[] {
  const eligible = meta.properties.filter(
    (prop) =>
      !withheldSet.has(prop.apiName) &&
      (prop.visibility !== 'hidden' || prop.isPrimaryKey || prop.isTitle),
  );
  return [...eligible].sort((a, b) => {
    const scoreA = (a.filterable ? 2 : 0) + (a.aggregatable ? 1 : 0);
    const scoreB = (b.filterable ? 2 : 0) + (b.aggregatable ? 1 : 0);
    return scoreB - scoreA;
  });
}

/** 返回可用于带 value 指标的已开启统计且获准可见属性（必须 aggregatable === true 且排除 withheld）。 */
export function getAggregatableProperties(
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
): ResolvedPropertyMeta[] {
  return meta.properties.filter(
    (prop) =>
      prop.aggregatable === true &&
      !withheldSet.has(prop.apiName) &&
      (prop.visibility !== 'hidden' || prop.isPrimaryKey || prop.isTitle),
  );
}

/** 返回可用于数值求和/平均的授权可见属性（必须 aggregatable === true、仅 integer / decimal 且排除 withheld）。 */
export function getNumericProperties(
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
): ResolvedPropertyMeta[] {
  return getAggregatableProperties(meta, withheldSet).filter(
    (prop) => prop.baseType === 'integer' || prop.baseType === 'decimal',
  );
}

/** 返回可用于计算时长差值的授权可见时间属性（必须 aggregatable === true、仅 timestamp 且排除 withheld）。 */
export function getTimestampProperties(
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
): ResolvedPropertyMeta[] {
  return getAggregatableProperties(meta, withheldSet).filter(
    (prop) => prop.baseType === 'timestamp',
  );
}

/** 按所选统计运算返回合法的授权统计属性候选清单（除 count 外均须 aggregatable === true）。 */
export function getMetricCandidateProperties(
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
  op: AggregateOp,
): ResolvedPropertyMeta[] {
  if (op === 'count') {
    return [];
  }
  if (op === 'sum' || op === 'avg') {
    return getNumericProperties(meta, withheldSet);
  }
  return getAggregatableProperties(meta, withheldSet);
}

/** 计算当前目标类型在已获准属性下可实际执行的统计运算清单，无可用属性时不诱导手填。 */
export function getAvailableAggregateOps(
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
): AggregateOp[] {
  const ops: AggregateOp[] = ['count'];
  const allAgg = getAggregatableProperties(meta, withheldSet);
  const numAgg = getNumericProperties(meta, withheldSet);
  const canElapsed = getTimestampProperties(meta, withheldSet).length >= 2;

  if (allAgg.length > 0 || canElapsed) {
    ops.push('countDistinct');
  }
  if (numAgg.length > 0 || canElapsed) {
    ops.push('sum', 'avg');
  }
  if (allAgg.length > 0 || canElapsed) {
    ops.push('min', 'max');
  }
  return ops;
}

/** 判断统计配置是否为“不分组且仅计数”的默认口径（可直接复用同清单列表计数）。 */
export function isDefaultSingleCountConfig(
  groupBy: readonly string[],
  drafts: readonly AggregateMetricDraft[],
): boolean {
  return groupBy.length === 0 && drafts.length === 1 && drafts[0]?.op === 'count';
}

/** 创建一条默认统计指标草稿。 */
export function createDefaultMetricDraft(id: string): AggregateMetricDraft {
  return {
    id,
    op: 'count',
    valueMode: 'property',
    propertyApiName: '',
    elapsedStartApiName: '',
    elapsedEndApiName: '',
    elapsedUnit: 'hour',
  };
}

/** 校验并编译界面统计指标草稿为服务端 AggregateMetric 数组与展示列标题。 */
export function prepareAggregateMetrics(
  drafts: readonly AggregateMetricDraft[],
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
): { readonly ok: true; readonly specs: PreparedAggregateSpec[] } | { readonly ok: false; readonly error: string } {
  if (drafts.length === 0) {
    return { ok: false, error: '请至少保留一项统计指标。' };
  }
  if (drafts.length > MAX_AGGREGATE_METRICS) {
    return { ok: false, error: `单次最多统计 ${MAX_AGGREGATE_METRICS} 项指标。` };
  }

  const specs: PreparedAggregateSpec[] = [];

  for (let i = 0; i < drafts.length; i += 1) {
    const draft = drafts[i];
    const rowNum = i + 1;

    if (draft.op === 'count') {
      specs.push({
        draftId: draft.id,
        metric: { op: 'count' },
        label: '计数',
        isElapsed: false,
      });
      continue;
    }

    if (draft.valueMode === 'elapsed') {
      const startProp = meta.propertyByApiName.get(draft.elapsedStartApiName);
      const endProp = meta.propertyByApiName.get(draft.elapsedEndApiName);
      if (!startProp || !endProp) {
        return { ok: false, error: `第 ${rowNum} 项指标请选择完整的开始与结束时间属性。` };
      }
      if (withheldSet.has(startProp.apiName) || withheldSet.has(endProp.apiName)) {
        return { ok: false, error: `第 ${rowNum} 项指标包含无权查看的属性，请重新选择。` };
      }
      if (startProp.aggregatable !== true || endProp.aggregatable !== true) {
        return { ok: false, error: `第 ${rowNum} 项指标的时长起止属性均须已开启统计。` };
      }
      if (startProp.baseType !== 'timestamp' || endProp.baseType !== 'timestamp') {
        return { ok: false, error: `第 ${rowNum} 项指标的时长计算需要两个时间属性。` };
      }
      const unitLabel = ELAPSED_UNIT_LABELS[draft.elapsedUnit];
      specs.push({
        draftId: draft.id,
        metric: {
          op: draft.op,
          value: {
            elapsed: {
              start: startProp.apiName,
              end: endProp.apiName,
              unit: draft.elapsedUnit,
            },
          },
        },
        label: `${startProp.name}至${endProp.name}${AGGREGATE_OP_LABELS[draft.op]}（${unitLabel}）`,
        isElapsed: true,
        elapsedUnit: draft.elapsedUnit,
      });
      continue;
    }

    const prop = meta.propertyByApiName.get(draft.propertyApiName);
    if (!prop) {
      return { ok: false, error: `第 ${rowNum} 项指标请选择待统计属性。` };
    }
    if (withheldSet.has(prop.apiName)) {
      return { ok: false, error: `第 ${rowNum} 项指标的属性无权查看，请移除或更换。` };
    }
    if (prop.aggregatable !== true) {
      return { ok: false, error: `第 ${rowNum} 项指标的属性未开启统计，请更换为已开启统计的属性。` };
    }
    if (
      (draft.op === 'sum' || draft.op === 'avg') &&
      prop.baseType !== 'integer' &&
      prop.baseType !== 'decimal'
    ) {
      return { ok: false, error: `第 ${rowNum} 项指标的${AGGREGATE_OP_LABELS[draft.op]}仅支持数值属性。` };
    }
    specs.push({
      draftId: draft.id,
      metric: {
        op: draft.op,
        value: prop.apiName,
      },
      label: `${prop.name}${AGGREGATE_OP_LABELS[draft.op]}`,
      property: prop,
      isElapsed: false,
    });
  }

  return { ok: true, specs };
}

/** 格式化统计结果的单位文本（时长单位转中文，业务计量单位保留原文）。 */
export function formatAggregateUnit(unit: string | undefined): string {
  if (!unit) {
    return '';
  }
  if (unit === 'second' || unit === 'minute' || unit === 'hour' || unit === 'day') {
    return ELAPSED_UNIT_LABELS[unit];
  }
  return unit;
}

/** 格式化分组键值展示，日期型原样保留，时间型按当地到分展示。 */
export function formatAggregateGroupKeyValue(
  raw: string | number | boolean | null | undefined,
  prop: ResolvedPropertyMeta | undefined,
): string {
  if (raw === null || raw === undefined) {
    return '—';
  }
  if (typeof raw === 'boolean') {
    return raw ? '是' : '否';
  }
  const text = String(raw);
  if (prop?.baseType === 'date') {
    return text;
  }
  if (prop?.baseType === 'timestamp' && typeof raw === 'string') {
    return formatTimestampLocalMinute(raw);
  }
  const label = findOneOfLabel(prop?.oneOf, text);
  if (label) {
    return label;
  }
  return text;
}

/** 格式化单个聚合指标标量值（保留服务端原始十进制与计数精度，时间型按当地到分展示）。 */
export function formatAggregateScalarValue(
  value: MetricResult['value'],
  prop?: ResolvedPropertyMeta,
): string {
  if (value === null || value === undefined) {
    return '—';
  }
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  if (typeof value === 'string' && prop?.baseType === 'timestamp') {
    return formatTimestampLocalMinute(value);
  }
  return String(value);
}

/** 格式化统计指标中的缺失记录数；无缺失时返回 null。 */
export function formatAggregateNullCount(nulls: number): string | null {
  if (!Number.isFinite(nulls) || nulls <= 0) {
    return null;
  }
  return `缺失 ${nulls} 条`;
}
