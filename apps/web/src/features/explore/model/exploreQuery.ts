// 对象浏览查询模型与格式化工具：负责定义与目录合并、按类型筛选构树、多列排序、值域/时效格式化与错误分类。
import type {
  AllowedValues,
  DefinitionDetail,
  DefinitionStatus,
  DefinitionSummary,
  DefinitionVisibility,
  PropertyBaseType,
  PropertyDraft,
  PropertyRole,
} from '../../../shared/api/definitions';
import type {
  CatalogDefinition,
  MissingObject,
  ObjectCandidate,
  ObjectFilter,
  ObjectFreshness,
  ObjectItem,
  ObjectKey,
  ObjectOrder,
  ObjectRows,
  ObjectValueIssue,
  QueryValue,
  WithheldColumn,
} from '../../../shared/api/objects';
import { ApiProblemError } from '../../../shared/api/requests';

export const DEFAULT_EXPLORE_PAGE_SIZE = 50;
export const MAX_ORDER_BY_COUNT = 3;

export type FilterOperator =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'startsWith'
  | 'contains'
  | 'isNull'
  | 'notNull';

export interface ExploreFilterClause {
  id: string;
  property: string;
  op: FilterOperator;
  value?: QueryValue;
  displayValue?: string;
}

export interface ResolvedPropertyMeta {
  apiName: string;
  stableId?: string;
  name: string;
  description?: string;
  baseType?: PropertyBaseType;
  role?: PropertyRole;
  unitFixed?: string;
  unitFromProperty?: string;
  visibility?: DefinitionVisibility;
  searchable: boolean;
  filterable: boolean;
  aggregatable?: boolean;
  oneOf?: AllowedValues;
  isPrimaryKey: boolean;
  isTitle: boolean;
}

export interface LookupPrerequisiteMeta {
  role: string;
  objectType: string;
  link: string;
  objectTypeName: string;
  nestedRequires: Array<{
    role: string;
    objectType: string;
    link: string;
  }>;
}

export interface ResolvedObjectTypeMeta {
  id: string;
  apiName: string;
  /** 来自目录接口的真实发布版本号，仅存在时用于定义复核。 */
  catalogVersion?: string;
  name: string;
  description?: string;
  grain?: string;
  status: DefinitionStatus;
  showApiNames: boolean;
  primaryKeyApiName: string | null;
  titleApiName: string | null;
  properties: ResolvedPropertyMeta[];
  propertyByApiName: ReadonlyMap<string, ResolvedPropertyMeta>;
  lookupRequires: LookupPrerequisiteMeta[];
}

export type ReadErrorKind =
  | 'snapshot_expired'
  | 'invalid_cursor'
  | 'data_not_ready'
  | 'data_unavailable'
  | 'property_not_released'
  | 'limit_exceeded'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'query_timeout'
  | 'invalid_input'
  | 'unknown';

export interface ClassifiedReadError {
  kind: ReadErrorKind;
  message: string;
  requestId?: string;
  retryable: boolean;
}

export const NO_DATA_ACCESS_MESSAGE = '当前无权查看这类数据';

export const DEFINITION_STATUS_LABELS: Partial<Record<DefinitionStatus, string>> = {
  trial: '试用',
  active: '正式',
  deprecated: '停用',
};

export const FILTER_OPERATOR_LABELS: Record<FilterOperator, string> = {
  eq: '等于',
  neq: '不等于',
  gt: '大于',
  gte: '大于等于',
  lt: '小于',
  lte: '小于等于',
  startsWith: '开头为',
  contains: '包含',
  isNull: '为空',
  notNull: '非空',
};

export const MATCH_KIND_LABELS: Partial<Record<ObjectCandidate['match'], string>> = {
  name: '名称精确',
  code: '编码精确',
  alias: '别名精确',
  similar: '相似建议',
};

export const MISSING_KEY_LABELS: Partial<Record<MissingObject['reason'], string>> = {
  not_found: '未找到该对象，可能已移除。',
  unresolved: '无法确认该对象，可能不在当前可见数据范围内或已移除。',
};

/** 将对象类型定义与目录元数据合并为统一的浏览字段清单。 */
export function buildResolvedObjectTypeMeta(params: {
  summary: DefinitionSummary;
  detail: DefinitionDetail;
  apiName: string;
  catalogObject: CatalogDefinition | null;
  catalogProperties: readonly CatalogDefinition[];
  prereqCatalogMap: ReadonlyMap<string, CatalogDefinition>;
}): ResolvedObjectTypeMeta {
  const { summary, detail, apiName, catalogObject, catalogProperties, prereqCatalogMap } = params;
  const doc = detail.document;
  const showApiNames = Boolean(doc.apiName?.trim() || summary.apiName?.trim());

  const catalogPropMap = new Map<string, CatalogDefinition>();
  for (const item of catalogProperties) {
    const propApiName = extractPropertyApiName(item.id, apiName);
    if (propApiName) {
      catalogPropMap.set(propApiName, item);
    }
  }

  const rawProps: PropertyDraft[] = Array.isArray(doc.properties) ? doc.properties : [];
  const stableIdToApiName = new Map<string, string>();
  for (const prop of rawProps) {
    if (prop.stableId && prop.apiName?.trim()) {
      stableIdToApiName.set(prop.stableId, prop.apiName.trim());
    }
  }

  const pkFromDoc = doc.primaryKey ? stableIdToApiName.get(doc.primaryKey) ?? null : null;
  const titleFromDoc = doc.title ? stableIdToApiName.get(doc.title) ?? null : null;
  const rawCatalogPk = catalogObject?.primaryKey?.property?.trim();
  const pkFromCatalog = rawCatalogPk ? extractPropertyApiName(rawCatalogPk, apiName) : '';
  const rawCatalogDisplay = catalogObject?.displayProperty?.trim();
  const titleFromCatalog = rawCatalogDisplay
    ? extractPropertyApiName(rawCatalogDisplay, apiName)
    : '';
  const primaryKeyApiName = pkFromCatalog || pkFromDoc;
  const titleApiName = titleFromCatalog || titleFromDoc || primaryKeyApiName;

  const properties: ResolvedPropertyMeta[] = [];
  const seenApiNames = new Set<string>();

  for (const prop of rawProps) {
    const propApiName = prop.apiName?.trim();
    if (!propApiName || seenApiNames.has(propApiName)) {
      continue;
    }
    seenApiNames.add(propApiName);
    const cat = catalogPropMap.get(propApiName);
    const unitFromPropertyId = prop.unit?.fromProperty?.trim();
    const unitFromPropertyApi = unitFromPropertyId
      ? stableIdToApiName.get(unitFromPropertyId) ?? unitFromPropertyId
      : undefined;

    properties.push({
      apiName: propApiName,
      stableId: prop.stableId,
      name: prop.name?.trim() || cat?.name?.trim() || propApiName,
      description: prop.description?.trim() || cat?.description?.trim() || undefined,
      baseType: prop.baseType ?? cat?.baseType,
      role: prop.role ?? cat?.role,
      unitFixed: prop.unit?.fixed?.trim() || cat?.unit?.trim() || undefined,
      unitFromProperty: unitFromPropertyApi,
      visibility: prop.visibility,
      searchable: cat?.searchable ?? prop.searchable ?? false,
      filterable: cat?.filterable ?? prop.filterable ?? false,
      aggregatable: cat?.aggregatable ?? false,
      oneOf: cat?.oneOf ?? prop.constraints?.oneOf,
      isPrimaryKey: primaryKeyApiName === propApiName,
      isTitle: titleApiName === propApiName,
    });
  }

  // 纯业务只读视图未在定义详情中返回属性 API 名时，按目录属性清单补齐（去掉类型前缀）
  for (const cat of catalogProperties) {
    const propApiName = extractPropertyApiName(cat.id, apiName);
    if (!propApiName || seenApiNames.has(propApiName)) {
      continue;
    }
    seenApiNames.add(propApiName);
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

  const rawRequires = Array.isArray(catalogObject?.lookupRequires)
    ? catalogObject.lookupRequires
    : [];
  const lookupRequires: LookupPrerequisiteMeta[] = rawRequires.map((req) => {
    const targetDef = prereqCatalogMap.get(req.objectType);
    return {
      role: req.role,
      objectType: req.objectType,
      link: req.link,
      objectTypeName: targetDef?.name?.trim() || req.objectType,
      nestedRequires: Array.isArray(targetDef?.lookupRequires) ? targetDef.lookupRequires : [],
    };
  });

  return {
    id: summary.id,
    apiName,
    catalogVersion: catalogObject?.version?.trim() || undefined,
    name: doc.name?.trim() || summary.name || catalogObject?.name?.trim() || apiName,
    description: doc.description?.trim() || catalogObject?.description?.trim() || undefined,
    grain: doc.grain?.trim() || summary.grain?.trim() || catalogObject?.grain?.trim() || undefined,
    status: doc.status ?? summary.status,
    showApiNames,
    primaryKeyApiName,
    titleApiName,
    properties,
    propertyByApiName,
    lookupRequires,
  };
}

/** 从目录属性 ID（如 TypeName.propName）提取属性 API 名。 */
export function extractPropertyApiName(catalogId: string, objectTypeApiName: string): string {
  const trimmed = catalogId.trim();
  if (!trimmed) {
    return '';
  }
  const prefix = `${objectTypeApiName}.`;
  if (trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length).trim();
  }
  const dotIndex = trimmed.indexOf('.');
  if (dotIndex > 0 && dotIndex < trimmed.length - 1) {
    return trimmed.slice(dotIndex + 1).trim();
  }
  return trimmed;
}

/** 提取针对指定对象类型被服务端扣下的属性集合。 */
export function getWithheldPropertySet(
  withheld: readonly WithheldColumn[] | undefined,
  objectTypeApiName: string,
): Set<string> {
  const result = new Set<string>();
  if (!withheld) {
    return result;
  }
  for (const entry of withheld) {
    if (entry.objectType === objectTypeApiName && entry.property) {
      result.add(entry.property);
    }
  }
  return result;
}

/** 生成表格可见列：标题优先、主键其次、重点属性居中、普通属性殿后，严格排除 withheld 与默认隐藏列。 */
export function buildVisibleTableColumns(
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
  items: readonly ObjectItem[],
): ResolvedPropertyMeta[] {
  const ranked: ResolvedPropertyMeta[] = [];
  const added = new Set<string>();

  const pushIfVisible = (prop: ResolvedPropertyMeta | undefined, allowHidden = false): void => {
    if (!prop || added.has(prop.apiName) || withheldSet.has(prop.apiName)) {
      return;
    }
    if (!allowHidden && prop.visibility === 'hidden') {
      return;
    }
    added.add(prop.apiName);
    ranked.push(prop);
  };

  if (meta.titleApiName) {
    pushIfVisible(meta.propertyByApiName.get(meta.titleApiName), true);
  }
  if (meta.primaryKeyApiName) {
    pushIfVisible(meta.propertyByApiName.get(meta.primaryKeyApiName), true);
  }
  for (const prop of meta.properties) {
    if (prop.visibility === 'prominent') {
      pushIfVisible(prop);
    }
  }
  for (const prop of meta.properties) {
    if (prop.visibility !== 'prominent' && prop.visibility !== 'hidden') {
      pushIfVisible(prop);
    }
  }

  // 若服务端行返回了定义中未匹配到的可见属性，按实际返回顺序补齐展示
  for (const row of items) {
    for (const key of Object.keys(row.properties)) {
      if (added.has(key) || withheldSet.has(key)) {
        continue;
      }
      const existing = meta.propertyByApiName.get(key);
      if (existing && existing.visibility === 'hidden') {
        continue;
      }
      added.add(key);
      ranked.push(
        existing ?? {
          apiName: key,
          name: key,
          searchable: false,
          filterable: false,
          isPrimaryKey: meta.primaryKeyApiName === key,
          isTitle: meta.titleApiName === key,
        },
      );
    }
  }

  return ranked;
}

/** 筛选出允许参与筛选的属性：已声明可筛选、具备基础类型且未被服务端扣下。 */
export function buildFilterableProperties(
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
): ResolvedPropertyMeta[] {
  return meta.properties.filter(
    (prop) =>
      prop.filterable &&
      Boolean(prop.baseType) &&
      !withheldSet.has(prop.apiName) &&
      (prop.visibility !== 'hidden' || prop.isPrimaryKey || prop.isTitle),
  );
}

/** 筛选出允许参与排序的属性：未被服务端扣下的可见属性。 */
export function buildSortableProperties(
  meta: ResolvedObjectTypeMeta,
  withheldSet: ReadonlySet<string>,
): ResolvedPropertyMeta[] {
  return meta.properties.filter(
    (prop) =>
      !withheldSet.has(prop.apiName) &&
      (prop.visibility !== 'hidden' || prop.isPrimaryKey || prop.isTitle),
  );
}

/** 按属性基础类型与可搜索标记返回合法的筛选运算符列表。 */
export function getOperatorsForProperty(prop: ResolvedPropertyMeta): FilterOperator[] {
  switch (prop.baseType) {
    case 'string': {
      const ops: FilterOperator[] = ['eq', 'neq'];
      if (prop.searchable) {
        ops.push('startsWith', 'contains');
      }
      ops.push('isNull', 'notNull');
      return ops;
    }
    case 'integer':
    case 'decimal':
    case 'date':
    case 'timestamp':
      return ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'isNull', 'notNull'];
    case 'boolean':
      return ['eq', 'isNull', 'notNull'];
    default:
      return ['eq', 'isNull', 'notNull'];
  }
}

/** 判断运算符是否不需要用户输入值。 */
export function isUnaryFilterOperator(op: FilterOperator): boolean {
  return op === 'isNull' || op === 'notNull';
}

/** 计算指定 IANA 时区在给定时刻的 UTC 偏移字符串（如 +08:00），失败时回退浏览器本地偏移。 */
export function resolveTimezoneOffset(date: Date, timeZone: string | null | undefined): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        timeZoneName: 'longOffset',
      }).formatToParts(date);
      const tzPart = parts.find((part) => part.type === 'timeZoneName')?.value ?? '';
      if (tzPart === 'GMT' || tzPart === 'UTC') {
        return '+00:00';
      }
      const match = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(tzPart);
      if (match) {
        const sign = match[1];
        const hours = match[2].padStart(2, '0');
        const minutes = (match[3] ?? '00').padStart(2, '0');
        return `${sign}${hours}:${minutes}`;
      }
    } catch {
      // 忽略无效 IANA 时区名称，回退浏览器本地偏移
    }
  }

  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hours = String(Math.floor(abs / 60)).padStart(2, '0');
  const minutes = String(abs % 60).padStart(2, '0');
  return `${sign}${hours}:${minutes}`;
}

/** 校验并按属性契约转换筛选值，返回合法 QueryValue 与展示文案。 */
export function parseFilterInputValue(
  prop: ResolvedPropertyMeta,
  op: FilterOperator,
  rawValue: string,
  businessTimezone: string | null,
): { ok: true; value: QueryValue; displayValue: string } | { ok: false; error: string } {
  const trimmed = rawValue.trim();

  if (prop.baseType === 'boolean') {
    if (trimmed === 'true') {
      return { ok: true, value: true, displayValue: '是' };
    }
    if (trimmed === 'false') {
      return { ok: true, value: false, displayValue: '否' };
    }
    return { ok: false, error: '请选择“是”或“否”。' };
  }

  if (trimmed.length === 0) {
    return { ok: false, error: '请输入筛选值。' };
  }

  if (prop.baseType === 'integer') {
    if (!/^-?\d+$/.test(trimmed)) {
      return { ok: false, error: '请输入有效的整数。' };
    }
    const num = Number(trimmed);
    const value: QueryValue = Number.isSafeInteger(num) ? num : trimmed;
    const optionLabel = findOneOfLabel(prop.oneOf, trimmed);
    return {
      ok: true,
      value,
      displayValue: optionLabel ?? trimmed,
    };
  }

  if (prop.baseType === 'decimal') {
    if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      return { ok: false, error: '请输入十进制数字，不支持科学计数法。' };
    }
    const optionLabel = findOneOfLabel(prop.oneOf, trimmed);
    return {
      ok: true,
      value: trimmed,
      displayValue: optionLabel ?? trimmed,
    };
  }

  if (prop.baseType === 'date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return { ok: false, error: '请按 YYYY-MM-DD 格式选择日期。' };
    }
    return { ok: true, value: trimmed, displayValue: trimmed };
  }

  if (prop.baseType === 'timestamp') {
    // 兼容完整的 RFC 3339 文本与 datetime-local 控件值
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
      return {
        ok: true,
        value: trimmed,
        displayValue: formatTimestampDisplay(trimmed),
      };
    }
    const localMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?$/.exec(trimmed);
    if (!localMatch) {
      return { ok: false, error: '请选择完整日期和时间，或输入带时区偏移的时间。' };
    }
    const datePart = localMatch[1];
    const hmPart = localMatch[2];
    const secPart = localMatch[3] ?? '00';
    const probeDate = new Date(`${datePart}T${hmPart}:${secPart}`);
    const offset = resolveTimezoneOffset(
      Number.isNaN(probeDate.getTime()) ? new Date() : probeDate,
      businessTimezone,
    );
    const rfc3339 = `${datePart}T${hmPart}:${secPart}${offset}`;
    return {
      ok: true,
      value: rfc3339,
      displayValue: `${datePart} ${hmPart}:${secPart} (${offset})`,
    };
  }

  // string 或其他文本
  const rawString = op === 'startsWith' || op === 'contains' ? rawValue : trimmed;
  if (!rawString) {
    return { ok: false, error: '请输入筛选文本。' };
  }
  const optionLabel =
    op === 'eq' || op === 'neq' ? findOneOfLabel(prop.oneOf, rawString) : undefined;
  return {
    ok: true,
    value: rawString,
    displayValue: optionLabel ?? rawString,
  };
}

/** 将界面筛选条款转为后端 ObjectFilter 树，自动剔除已被扣下的属性。 */
export function buildWhereFilter(
  clauses: readonly ExploreFilterClause[],
  withheldSet: ReadonlySet<string>,
): ObjectFilter | undefined {
  const filters: ObjectFilter[] = [];

  for (const clause of clauses) {
    if (withheldSet.has(clause.property)) {
      continue;
    }
    if (clause.op === 'isNull') {
      filters.push({ op: 'isNull', property: clause.property });
    } else if (clause.op === 'notNull') {
      filters.push({
        op: 'not',
        condition: { op: 'isNull', property: clause.property },
      });
    } else if (clause.op === 'neq') {
      if (clause.value !== undefined) {
        filters.push({
          op: 'not',
          condition: { op: 'eq', property: clause.property, value: clause.value },
        });
      }
    } else if (clause.value !== undefined) {
      filters.push({
        op: clause.op,
        property: clause.property,
        value: clause.value,
      });
    }
  }

  if (filters.length === 0) {
    return undefined;
  }
  if (filters.length === 1) {
    return filters[0];
  }
  return { op: 'and', conditions: filters };
}

/** 生成筛选标签的简洁可读文案。 */
export function formatFilterChipText(
  clause: ExploreFilterClause,
  prop: ResolvedPropertyMeta | undefined,
): string {
  const name = prop?.name ?? clause.property;
  const opLabel = FILTER_OPERATOR_LABELS[clause.op];
  if (isUnaryFilterOperator(clause.op)) {
    return `${name} ${opLabel}`;
  }
  const valueText = clause.displayValue ?? String(clause.value ?? '');
  const unitSuffix = prop?.unitFixed ? ` ${prop.unitFixed}` : '';
  return `${name} ${opLabel} ${valueText}${unitSuffix}`;
}

/** 切换列排序：普通点击切换单列主排序，按住 Shift 叠加最多 3 列排序。 */
export function toggleColumnOrderBy(
  current: readonly ObjectOrder[],
  property: string,
  additive: boolean,
): ObjectOrder[] {
  const existingIndex = current.findIndex((item) => item.property === property);

  if (!additive) {
    if (existingIndex === 0 && current.length === 1) {
      const existing = current[0];
      if (existing.direction === 'asc') {
        return [{ property, direction: 'desc' }];
      }
      return [];
    }
    if (existingIndex >= 0) {
      const existing = current[existingIndex];
      const next = [...current];
      if (existing.direction === 'asc') {
        next[existingIndex] = { property, direction: 'desc' };
        return next;
      }
      next.splice(existingIndex, 1);
      return next;
    }
    return [{ property, direction: 'asc' }];
  }

  if (existingIndex >= 0) {
    const existing = current[existingIndex];
    const next = [...current];
    if (existing.direction === 'asc') {
      next[existingIndex] = { property, direction: 'desc' };
      return next;
    }
    next.splice(existingIndex, 1);
    return next;
  }

  if (current.length >= MAX_ORDER_BY_COUNT) {
    return [...current.slice(0, MAX_ORDER_BY_COUNT - 1), { property, direction: 'asc' }];
  }

  return [...current, { property, direction: 'asc' }];
}

/** 在可选值清单中查找规范值对应的显示名。 */
export function findOneOfLabel(
  oneOf: AllowedValues | undefined,
  rawValue: string,
): string | undefined {
  if (!oneOf || oneOf.length === 0) {
    return undefined;
  }
  const matched = oneOf.find((option) => option.value === rawValue);
  const label = matched?.label?.trim();
  return label ? label : undefined;
}

/** 按用户本地时区将 RFC 3339 时间戳格式化到分钟（YYYY-MM-DD HH:mm）；纯日期文本原样返回不改日。 */
export function formatTimestampLocalMinute(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const hasTime = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(trimmed);
  if (!hasTime) {
    return trimmed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return trimmed;
  }
  const yyyy = String(parsed.getFullYear());
  const mm = String(parsed.getMonth() + 1).padStart(2, '0');
  const dd = String(parsed.getDate()).padStart(2, '0');
  const hh = String(parsed.getHours()).padStart(2, '0');
  const mi = String(parsed.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

/** 格式化带原始偏移与秒级精度的 RFC 3339 时间戳，供详情与读取依据按需查验。 */
export function formatTimestampExact(raw: string): string {
  const trimmed = raw.trim();
  const match =
    /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:\d{2})?$/.exec(trimmed);
  if (!match) {
    return trimmed;
  }
  const [, datePart, timePart, offset] = match;
  if (!offset) {
    return `${datePart} ${timePart}`;
  }
  return `${datePart} ${timePart} ${offset}`;
}

/** 格式化时间戳为默认界面展示文本（用户当地时区到分钟）。 */
export function formatTimestampDisplay(raw: string): string {
  return formatTimestampLocalMinute(raw);
}

/** 解析单元格实际展示单位：优先固定单位，其次同行引用单位列。 */
export function resolvePropertyUnit(
  prop: ResolvedPropertyMeta | undefined,
  rowProperties: Readonly<Record<string, string | number | boolean | null>>,
): string | null {
  if (!prop) {
    return null;
  }
  if (prop.unitFixed) {
    return prop.unitFixed;
  }
  if (prop.unitFromProperty) {
    const dynamicUnit = rowProperties[prop.unitFromProperty];
    if (typeof dynamicUnit === 'string' && dynamicUnit.trim()) {
      return dynamicUnit.trim();
    }
  }
  return null;
}

/** 格式化单元格与详情属性值；值域外的值按服务端原值显示，时间默认按当地到分并保留精确偏移文本，日期型不改日。 */
export function formatPropertyValue(
  raw: string | number | boolean | null | undefined,
  prop: ResolvedPropertyMeta | undefined,
  rowProperties: Readonly<Record<string, string | number | boolean | null>>,
  isOutOfDomain: boolean,
): { text: string; rawText: string | null; exactText?: string; isEmpty: boolean } {
  if (raw === null || raw === undefined) {
    return { text: '—', rawText: null, isEmpty: true };
  }

  if (typeof raw === 'boolean') {
    return { text: raw ? '是' : '否', rawText: String(raw), isEmpty: false };
  }

  const rawString = String(raw);
  if (isOutOfDomain) {
    return { text: rawString, rawText: rawString, isEmpty: false };
  }

  if (prop?.baseType === 'date' && typeof raw === 'string') {
    // 日期型严禁按本地时区换算，原样保留日期
    return {
      text: rawString,
      rawText: rawString,
      isEmpty: false,
    };
  }

  if (prop?.baseType === 'timestamp' && typeof raw === 'string') {
    return {
      text: formatTimestampLocalMinute(raw),
      rawText: raw,
      exactText: formatTimestampExact(raw),
      isEmpty: false,
    };
  }

  const oneOfLabel = findOneOfLabel(prop?.oneOf, rawString);
  if (oneOfLabel) {
    return {
      text: oneOfLabel,
      rawText: rawString,
      isEmpty: false,
    };
  }

  const unit = resolvePropertyUnit(prop, rowProperties);
  // 表格列头已带固定单位时，表格内部可由调用方控制是否拼接；动态单位始终跟值显示
  if (prop?.unitFromProperty && unit) {
    return {
      text: `${rawString} ${unit}`,
      rawText: rawString,
      isEmpty: false,
    };
  }

  return {
    text: rawString,
    rawText: rawString,
    isEmpty: false,
  };
}

/** 规范化对象键的字符串比较形式。 */
export function objectKeyToString(key: ObjectKey): string {
  return String(key);
}

/** 按 (key, property) 构建值域外问题索引，便于表格与详情精准定位。 */
export function indexValueIssues(
  issues: readonly ObjectValueIssue[] | undefined,
  objectTypeApiName: string,
): Map<string, ObjectValueIssue> {
  const map = new Map<string, ObjectValueIssue>();
  if (!issues) {
    return map;
  }
  for (const issue of issues) {
    if (
      issue.objectType === objectTypeApiName &&
      issue.kind === 'out_of_domain' &&
      issue.key !== undefined &&
      Boolean(issue.property)
    ) {
      map.set(`${objectKeyToString(issue.key)}::${issue.property}`, issue);
    }
  }
  return map;
}

/** 格式化可见数据范围结论，仅基于服务端返回数据。 */
export function formatRowScopeSummary(
  rowScope: readonly ObjectRows[] | undefined,
  objectTypeApiName: string,
): {
  summary: string | null;
  fullText: string | null;
  isAll: boolean;
  isNone: boolean;
  plants: string[];
  truncated: boolean;
} {
  const entry = rowScope?.find((item) => item.objectType === objectTypeApiName);
  if (!entry) {
    return { summary: null, fullText: null, isAll: false, isNone: false, plants: [], truncated: false };
  }
  if (entry.rows === 'all') {
    return {
      summary: '可见数据范围：全部',
      fullText: '全部',
      isAll: true,
      isNone: false,
      plants: [],
      truncated: false,
    };
  }
  if (entry.rows === 'none') {
    return {
      summary: NO_DATA_ACCESS_MESSAGE,
      fullText: '无权查看',
      isAll: false,
      isNone: true,
      plants: [],
      truncated: false,
    };
  }
  const plants = Array.isArray(entry.plants) ? entry.plants : [];
  if (plants.length === 0) {
    return {
      summary: '受数据权限限制',
      fullText: '受数据权限限制',
      isAll: false,
      isNone: false,
      plants: [],
      truncated: false,
    };
  }
  if (plants.length <= 3) {
    const joined = plants.join('、');
    return {
      summary: `可见数据范围：${joined}`,
      fullText: joined,
      isAll: false,
      isNone: false,
      plants,
      truncated: false,
    };
  }
  return {
    summary: `可见数据范围：${plants.slice(0, 3).join('、')} 等 ${plants.length} 项`,
    fullText: plants.join('、'),
    isAll: false,
    isNone: false,
    plants,
    truncated: true,
  };
}

/** 格式化滞后秒数为简洁中文时长。 */
export function formatLagSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '';
  }
  const rounded = Math.round(seconds);
  if (rounded < 60) {
    return `${rounded} 秒`;
  }
  const minutes = Math.floor(rounded / 60);
  if (minutes < 60) {
    return `${minutes} 分钟`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 24) {
    return remMinutes > 0 ? `${hours} 小时 ${remMinutes} 分` : `${hours} 小时`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

/** 格式化服务端返回的数据覆盖时点与陈旧状态，不捏造读取时刻或物理表快照。 */
export function formatFreshnessSummary(
  freshness: readonly ObjectFreshness[] | undefined,
  objectTypeApiName: string,
): {
  text: string | null;
  exactCoveredThrough: string | null;
  isStale: boolean;
  isBehind: boolean;
  lagText: string | null;
} {
  const entry = freshness?.find((item) => item.objectType === objectTypeApiName);
  if (!entry) {
    return { text: null, exactCoveredThrough: null, isStale: false, isBehind: false, lagText: null };
  }
  const lagText =
    typeof entry.lagSeconds === 'number' && entry.lagSeconds >= 0
      ? formatLagSeconds(entry.lagSeconds)
      : null;

  if (entry.coveredThrough) {
    return {
      text: `覆盖至 ${formatTimestampLocalMinute(entry.coveredThrough)}`,
      exactCoveredThrough: formatTimestampExact(entry.coveredThrough),
      isStale: Boolean(entry.stale),
      isBehind: Boolean(entry.behind),
      lagText,
    };
  }

  if (entry.unknownReason) {
    return {
      text: `覆盖时间未知（${entry.unknownReason}）`,
      exactCoveredThrough: null,
      isStale: Boolean(entry.stale),
      isBehind: Boolean(entry.behind),
      lagText,
    };
  }

  return {
    text: null,
    exactCoveredThrough: null,
    isStale: Boolean(entry.stale),
    isBehind: Boolean(entry.behind),
    lagText,
  };
}

/** 对对象查询/查找错误按错误码和状态码归类，便于给出准确原因与就地恢复动作。 */
export function classifyReadError(error: unknown): ClassifiedReadError {
  if (error instanceof ApiProblemError) {
    const { problem } = error;
    const code = problem.code;
    const fieldReasons = problem.fieldErrors
      .map((item) => item.reason.trim())
      .filter((reason) => reason.length > 0);
    const baseDetail = problem.detail || problem.title;
    const combinedMessage =
      fieldReasons.length > 0 && !fieldReasons.every((reason) => baseDetail.includes(reason))
        ? `${baseDetail}（${fieldReasons.join('；')}）`
        : baseDetail;
    const requestId = problem.requestId ?? undefined;

    if (code === 'snapshot_expired') {
      return {
        kind: 'snapshot_expired',
        message: problem.detail || '当前读取清单或发布版本已超过有效期，请重新查询最新数据。',
        requestId,
        retryable: true,
      };
    }
    if (code === 'invalid_cursor') {
      return {
        kind: 'invalid_cursor',
        message: problem.detail || '当前翻页游标已失效，请重新查询。',
        requestId,
        retryable: true,
      };
    }
    if (code === 'data_not_ready') {
      return {
        kind: 'data_not_ready',
        message: problem.detail || '该类型的数据快照尚未完成核验，请稍后重新查询。',
        requestId,
        retryable: true,
      };
    }
    if (code === 'data_unavailable') {
      return {
        kind: 'data_unavailable',
        message: problem.detail || '当前读取清单引用的数据快照已不可用，请重新查询。',
        requestId,
        retryable: true,
      };
    }
    if (code === 'property_not_released') {
      return {
        kind: 'property_not_released',
        message: problem.detail || '查询条件、分组或统计项包含无权查看的属性。',
        requestId,
        retryable: false,
      };
    }
    if (code === 'limit_exceeded') {
      return {
        kind: 'limit_exceeded',
        message: problem.detail || '当前读取或统计超出平台上限，请收窄筛选条件后重试。',
        requestId,
        retryable: false,
      };
    }
    if (problem.detail === 'attribution_required') {
      return {
        kind: 'invalid_input',
        message: '多对多关系按起点汇总数值需先配置归属口径，请改用计数或移除按起点分组。',
        requestId,
        retryable: false,
      };
    }
    if (code === 'rate_limited' || problem.status === 429) {
      return {
        kind: 'rate_limited',
        message: problem.detail || '当前并发查询已达上限，请稍后重试。',
        requestId,
        retryable: true,
      };
    }
    if (code === 'query_timeout' || problem.status === 504) {
      return {
        kind: 'query_timeout',
        message: problem.detail || '查询超时，请收窄筛选范围后重试。',
        requestId,
        retryable: true,
      };
    }
    if (code === 'invalid_input' || problem.status === 422) {
      return {
        kind: 'invalid_input',
        message: combinedMessage || '查询参数无效，请检查筛选条件后重试。',
        requestId,
        retryable: false,
      };
    }
    if (problem.status === 403) {
      return {
        kind: 'forbidden',
        message: problem.detail || `${NO_DATA_ACCESS_MESSAGE}。`,
        requestId,
        retryable: false,
      };
    }
    if (problem.status === 404) {
      return {
        kind: 'not_found',
        message: problem.detail || '未找到该已发布对象类型，可能已下线或无权访问。',
        requestId,
        retryable: false,
      };
    }
    if (problem.status === 410) {
      return {
        kind: 'snapshot_expired',
        message: problem.detail || '读取清单或游标已失效，请重新查询。',
        requestId,
        retryable: true,
      };
    }
    if (problem.status === 503) {
      return {
        kind: 'data_unavailable',
        message: problem.detail || '数据读取服务暂不可用，请稍后重新查询。',
        requestId,
        retryable: true,
      };
    }

    return {
      kind: 'unknown',
      message: combinedMessage || '读取失败，请重试。',
      requestId,
      retryable: problem.retryable,
    };
  }

  return {
    kind: 'unknown',
    message: error instanceof Error && error.message ? error.message : '读取失败，请重试。',
    retryable: true,
  };
}
