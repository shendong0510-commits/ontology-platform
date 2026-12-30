// 行动执行共享领域模型：解析目录行动定义、对象自动带入与消歧、默认值推导、标量契约校验、目录名称解析与主对象键计算。
import type {
  ActionDescription,
  ActionScalar,
  ActionValidation,
  AllowedValues,
  CatalogDefinition,
  CatalogRef,
  ObjectKey,
  PropertyBaseType,
} from '../api/actionExecution';
import type { StatusTone } from '../ui';
import { CONDITION_DISPLAY_OP_LABELS, CONDITION_STATUS_META } from './conditionPresentation';

export interface ParsedCatalogActionParam {
  readonly apiName: string;
  readonly name: string;
  readonly description?: string;
  readonly required: boolean;
  readonly target: boolean;
  /** 目标写入属性的目录全名（如 ObjectApi.propApi）。 */
  readonly property?: string;
  /** 对象参数引用的对象类型 API 名。 */
  readonly objectType?: string;
  readonly baseType?: PropertyBaseType;
  readonly unit?: string;
  readonly oneOf?: AllowedValues;
  readonly range?: { readonly min?: string; readonly max?: string };
  readonly pattern?: string;
  readonly hasDefaultValue: boolean;
  readonly defaultValue?: ActionScalar;
  readonly defaultFromObject?: {
    readonly parameter: string;
    readonly property: string;
  };
  readonly hasCandidates: boolean;
  /** 若 candidates.from.link 存在，记录声明的起点链接方向 API 名。 */
  readonly candidateFromLink?: string;
}

/** 批量预检单次最多可选候选项数量（与后端契约一致）。 */
export const MAX_BATCH_VALIDATE_OPTIONS = 50;
/** 候选列表单页默认条数。 */
export const CANDIDATE_PAGE_SIZE = 20;

export interface ParsedCatalogCondition {
  readonly id: string;
  readonly op: string;
  readonly leftParameter: string;
  readonly leftProperty?: string;
  readonly rightMode: 'none' | 'value' | 'values' | 'field' | 'submitTime';
  readonly rightValue?: ActionScalar;
  readonly rightValues?: readonly ActionScalar[];
  readonly rightParameter?: string;
  readonly rightProperty?: string;
  readonly message: string;
}

export interface ActionLaunchContext {
  readonly objectTypeApiName: string;
  readonly objectKey: ObjectKey;
  readonly objectTitle: string;
  readonly objectProperties?: Readonly<Record<string, ActionScalar>>;
  readonly release?: number;
  readonly dataSnapshot?: string;
}

export interface ActionCatalogLookup {
  readonly objectTypes: ReadonlyMap<string, CatalogDefinition>;
  /** 键为 "ObjectApi.propApi" 或 bare propApi -> 中文属性名。 */
  readonly propertyLabels: ReadonlyMap<string, string>;
  /** 键为 "ObjectApi.propApi" -> PropertyBaseType。 */
  readonly propertyBaseTypes: ReadonlyMap<string, PropertyBaseType>;
  /** 每个对象类型 API 名 -> { barePropApi -> 中文属性名 }，用于 lookup 候选摘要。 */
  readonly objectPropertyLabels: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** 每个对象类型 API 名 -> 主键基础类型。 */
  readonly objectPrimaryKeyTypes: ReadonlyMap<string, PropertyBaseType>;
  /** 每个对象类型 API 名 -> 编码属性（role === 'code'）的 bare API 名。 */
  readonly objectCodeProperty: ReadonlyMap<string, string>;
  /** 每个对象类型 API 名 -> 主键属性的中文名。 */
  readonly objectPrimaryKeyLabel: ReadonlyMap<string, string>;
}

export const EMPTY_ACTION_CATALOG_LOOKUP: ActionCatalogLookup = {
  objectTypes: new Map(),
  propertyLabels: new Map(),
  propertyBaseTypes: new Map(),
  objectPropertyLabels: new Map(),
  objectPrimaryKeyTypes: new Map(),
  objectCodeProperty: new Map(),
  objectPrimaryKeyLabel: new Map(),
};

export const CHECK_STATUS_META: Record<
  'met' | 'failed' | 'not_applicable' | 'unknown',
  { readonly label: string; readonly tone: StatusTone }
> = CONDITION_STATUS_META;

const INTEGER_REGEX = /^-?\d+$/;
const INT64_MIN = BigInt('-9223372036854775808');
const INT64_MAX = BigInt('9223372036854775807');
const JS_SAFE_INT_MIN = BigInt('-9007199254740991');
const JS_SAFE_INT_MAX = BigInt('9007199254740991');
const DECIMAL_REGEX = /^-?\d+(?:\.\d+)?$/;
const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMESTAMP_OFFSET_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function isPropertyBaseType(value: unknown): value is PropertyBaseType {
  return (
    value === 'string' ||
    value === 'integer' ||
    value === 'decimal' ||
    value === 'boolean' ||
    value === 'date' ||
    value === 'timestamp'
  );
}

function parseAllowedValues(raw: unknown): AllowedValues | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const items: AllowedValues = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.value !== 'string') {
      continue;
    }
    items.push({
      value: entry.value,
      ...(typeof entry.label === 'string' && entry.label.trim() ? { label: entry.label.trim() } : {}),
    });
  }
  return items.length > 0 ? items : undefined;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/** 剥离目录属性全名中的类型前缀（如 "Record.note" -> "note"）。 */
export function stripObjectTypePrefix(propRef: string, objectTypeApiName?: string): string {
  const trimmed = propRef.trim();
  if (!trimmed) {
    return '';
  }
  if (objectTypeApiName && trimmed.startsWith(`${objectTypeApiName}.`)) {
    return trimmed.slice(objectTypeApiName.length + 1);
  }
  const dotIdx = trimmed.indexOf('.');
  return dotIdx >= 0 ? trimmed.slice(dotIdx + 1) : trimmed;
}

/** 将属性名规范为目录全名（如 "note" + "Record" -> "Record.note"）。 */
export function toFullCatalogPropertyId(propRef: string, objectTypeApiName?: string): string {
  const trimmed = propRef.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.includes('.')) {
    return trimmed;
  }
  return objectTypeApiName ? `${objectTypeApiName}.${trimmed}` : trimmed;
}

/** 解析运行时目录行动定义中的参数列表（保留原有声明顺序，target 排前以便清晰确认）。 */
export function parseCatalogActionParameters(
  definition: CatalogDefinition,
): ParsedCatalogActionParam[] {
  const rawParams = definition.parameters;
  if (!rawParams || typeof rawParams !== 'object') {
    return [];
  }
  const list: ParsedCatalogActionParam[] = [];
  for (const [apiName, raw] of Object.entries(rawParams)) {
    if (!isRecord(raw)) {
      continue;
    }
    const objField = isRecord(raw.object) ? asNonEmptyString(raw.object.objectType) : undefined;
    const defObj = isRecord(raw.default) ? raw.default : undefined;
    let hasDefaultValue = false;
    let defaultValue: ActionScalar | undefined;
    let defaultFromObject: { readonly parameter: string; readonly property: string } | undefined;

    if (defObj) {
      if (isRecord(defObj.fromObject)) {
        const srcParam = asNonEmptyString(defObj.fromObject.parameter);
        const srcProp = asNonEmptyString(defObj.fromObject.property);
        if (srcParam && srcProp) {
          defaultFromObject = { parameter: srcParam, property: srcProp };
        }
      } else if ('value' in defObj && defObj.value !== undefined) {
        hasDefaultValue = true;
        defaultValue = defObj.value as ActionScalar;
      }
    }

    const rawRange = isRecord(raw.range) ? raw.range : undefined;
    const rawCandidates = isRecord(raw.candidates) ? raw.candidates : undefined;
    const rawFrom = rawCandidates && isRecord(rawCandidates.from) ? rawCandidates.from : undefined;
    const candidateFromLink = rawFrom ? asNonEmptyString(rawFrom.link) : undefined;
    list.push({
      apiName,
      name: asNonEmptyString(raw.name) ?? apiName,
      description: asNonEmptyString(raw.description),
      required: Boolean(raw.required),
      target: raw.target === true,
      property: asNonEmptyString(raw.property),
      objectType: objField,
      baseType: isPropertyBaseType(raw.baseType) ? raw.baseType : undefined,
      unit: asNonEmptyString(raw.unit),
      oneOf: parseAllowedValues(raw.oneOf),
      range: rawRange
        ? {
            min: asNonEmptyString(rawRange.min),
            max: asNonEmptyString(rawRange.max),
          }
        : undefined,
      pattern: asNonEmptyString(raw.pattern),
      hasDefaultValue,
      defaultValue,
      defaultFromObject,
      hasCandidates: Boolean(rawCandidates),
      candidateFromLink,
    });
  }

  // 修改模板目标参数置顶，其余保持定义顺序
  return [...list].sort((a, b) => {
    if (a.target !== b.target) {
      return a.target ? -1 : 1;
    }
    return 0;
  });
}

/** 解析运行时目录行动定义中的提交条件。 */
export function parseCatalogActionConditions(
  definition: CatalogDefinition,
): ParsedCatalogCondition[] {
  if (!Array.isArray(definition.conditions)) {
    return [];
  }
  const list: ParsedCatalogCondition[] = [];
  for (const raw of definition.conditions) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.op !== 'string') {
      continue;
    }
    const left = isRecord(raw.left) ? raw.left : null;
    const leftParameter = left ? asNonEmptyString(left.parameter) : undefined;
    if (!leftParameter) {
      continue;
    }
    const leftProperty = left ? asNonEmptyString(left.property) : undefined;
    const message = typeof raw.message === 'string' ? raw.message : '';
    const right = isRecord(raw.right) ? raw.right : null;

    let rightMode: ParsedCatalogCondition['rightMode'] = 'none';
    let rightValue: ActionScalar | undefined;
    let rightValues: ActionScalar[] | undefined;
    let rightParameter: string | undefined;
    let rightProperty: string | undefined;

    if (right) {
      if (right.submitTime === true) {
        rightMode = 'submitTime';
      } else if (typeof right.parameter === 'string' && right.parameter.trim()) {
        rightMode = 'field';
        rightParameter = right.parameter.trim();
        rightProperty = asNonEmptyString(right.property);
      } else if (Array.isArray(right.values)) {
        rightMode = 'values';
        rightValues = right.values as ActionScalar[];
      } else if ('value' in right) {
        rightMode = 'value';
        rightValue = right.value as ActionScalar;
      }
    }

    list.push({
      id: raw.id,
      op: raw.op,
      leftParameter,
      leftProperty,
      rightMode,
      rightValue,
      rightValues,
      rightParameter,
      rightProperty,
      message,
    });
  }
  return list;
}

/** 收集行动执行弹窗所需的目录定义引用（目标类型、对象参数类型及直接涉及的属性）。 */
export function collectCatalogRefsForAction(
  definition: CatalogDefinition,
  params: readonly ParsedCatalogActionParam[],
  conditions: readonly ParsedCatalogCondition[],
): CatalogRef[] {
  const refs: CatalogRef[] = [];
  const seen = new Set<string>();
  const add = (kind: CatalogRef['kind'], id: string | undefined): void => {
    const trimmed = id?.trim();
    if (!trimmed) {
      return;
    }
    const key = `${kind}:${trimmed}`;
    if (!seen.has(key)) {
      seen.add(key);
      refs.push({ kind, id: trimmed });
    }
  };

  add('objectType', definition.objectType);
  for (const p of params) {
    if (p.objectType) {
      add('objectType', p.objectType);
    }
    if (p.property) {
      add('property', toFullCatalogPropertyId(p.property, definition.objectType));
    }
    if (p.defaultFromObject) {
      const srcParam = params.find((x) => x.apiName === p.defaultFromObject?.parameter);
      add('property', toFullCatalogPropertyId(p.defaultFromObject.property, srcParam?.objectType));
    }
  }
  for (const st of definition.submitTime ?? []) {
    add('property', toFullCatalogPropertyId(st, definition.objectType));
  }
  for (const cond of conditions) {
    if (cond.leftProperty) {
      const lp = params.find((x) => x.apiName === cond.leftParameter);
      add('property', toFullCatalogPropertyId(cond.leftProperty, lp?.objectType));
    }
    if (cond.rightProperty && cond.rightParameter) {
      const rp = params.find((x) => x.apiName === cond.rightParameter);
      add('property', toFullCatalogPropertyId(cond.rightProperty, rp?.objectType));
    }
  }
  return refs;
}

/** 由目录定义批量结果装配名称与主键类型查表。 */
export function buildActionCatalogLookup(
  definitions: readonly CatalogDefinition[],
): ActionCatalogLookup {
  const objectTypes = new Map<string, CatalogDefinition>();
  const propertyLabels = new Map<string, string>();
  const propertyBaseTypes = new Map<string, PropertyBaseType>();
  const objectPropertyLabels = new Map<string, Map<string, string>>();
  const objectPrimaryKeyTypes = new Map<string, PropertyBaseType>();
  const objectCodeProperty = new Map<string, string>();
  const objectPrimaryKeyLabel = new Map<string, string>();

  for (const def of definitions) {
    if (def.kind === 'objectType') {
      objectTypes.set(def.id, def);
    } else if (def.kind === 'property') {
      const label = def.name?.trim() || stripObjectTypePrefix(def.id, def.objectType);
      propertyLabels.set(def.id, label);
      const bare = stripObjectTypePrefix(def.id, def.objectType);
      if (def.baseType) {
        propertyBaseTypes.set(def.id, def.baseType);
      }
      const ownerType = def.objectType?.trim() || (def.id.includes('.') ? def.id.split('.')[0] : '');
      if (ownerType && bare) {
        let map = objectPropertyLabels.get(ownerType);
        if (!map) {
          map = new Map<string, string>();
          objectPropertyLabels.set(ownerType, map);
        }
        map.set(bare, label);
        if (def.role === 'code' && !objectCodeProperty.has(ownerType)) {
          objectCodeProperty.set(ownerType, bare);
        }
      }
    }
  }

  for (const [typeId, def] of objectTypes.entries()) {
    const pkPropId = def.primaryKey?.property
      ? toFullCatalogPropertyId(def.primaryKey.property, typeId)
      : '';
    const pkType = pkPropId ? propertyBaseTypes.get(pkPropId) : undefined;
    if (pkType) {
      objectPrimaryKeyTypes.set(typeId, pkType);
    }
    const pkLabel = pkPropId ? propertyLabels.get(pkPropId) : undefined;
    if (pkLabel) {
      objectPrimaryKeyLabel.set(typeId, pkLabel);
    }
  }

  return {
    objectTypes,
    propertyLabels,
    propertyBaseTypes,
    objectPropertyLabels,
    objectPrimaryKeyTypes,
    objectCodeProperty,
    objectPrimaryKeyLabel,
  };
}

export function resolveCatalogObjectName(
  lookup: ActionCatalogLookup,
  objectTypeApiName: string | undefined,
): string {
  if (!objectTypeApiName) {
    return '对象';
  }
  return lookup.objectTypes.get(objectTypeApiName)?.name?.trim() || objectTypeApiName;
}

export function resolveCatalogPropertyName(
  lookup: ActionCatalogLookup,
  objectTypeApiName: string | undefined,
  propRef: string,
): string {
  const fullId = toFullCatalogPropertyId(propRef, objectTypeApiName);
  const direct = lookup.propertyLabels.get(fullId) ?? lookup.propertyLabels.get(propRef);
  if (direct) {
    return direct;
  }
  if (objectTypeApiName) {
    const bare = stripObjectTypePrefix(propRef, objectTypeApiName);
    const byObj = lookup.objectPropertyLabels.get(objectTypeApiName)?.get(bare);
    if (byObj) {
      return byObj;
    }
  }
  return stripObjectTypePrefix(propRef, objectTypeApiName) || propRef;
}

/** 格式化目录条件为清晰可读中文表达式（使用 = ≠ ≥ ≤ > <、为空/不为空，避免误展示失败提示）。 */
export function formatCatalogConditionReadable(
  cond: ParsedCatalogCondition,
  params: readonly ParsedCatalogActionParam[],
  lookup: ActionCatalogLookup,
): string {
  const paramMap = new Map(params.map((p) => [p.apiName, p]));
  const formatField = (paramApi: string, propRef?: string): string => {
    const param = paramMap.get(paramApi);
    const paramLabel = param?.name || paramApi;
    if (!propRef) {
      return paramLabel;
    }
    const propLabel = resolveCatalogPropertyName(lookup, param?.objectType, propRef);
    return `${paramLabel}.${propLabel}`;
  };

  const leftText = formatField(cond.leftParameter, cond.leftProperty);
  const opText = CONDITION_DISPLAY_OP_LABELS[cond.op] ?? cond.op;
  if (cond.op === 'isNull' || cond.op === 'notNull') {
    return `${leftText}${opText}`;
  }
  if (cond.rightMode === 'submitTime') {
    return `${leftText} ${opText} 提交时刻`;
  }
  if (cond.rightMode === 'field' && cond.rightParameter) {
    return `${leftText} ${opText} ${formatField(cond.rightParameter, cond.rightProperty)}`;
  }
  if (cond.rightMode === 'values' && cond.rightValues) {
    return `${leftText} ${opText} ${cond.rightValues.map((v) => formatExecutionScalar(v)).join('、')}`;
  }
  if (cond.rightMode === 'value') {
    return `${leftText} ${opText} ${formatExecutionScalar(cond.rightValue)}`;
  }
  return `${leftText} ${opText}`;
}

export interface ObjectPrefillResolution {
  /** 无需询问即可直接带入当前对象的唯一参数名；存在多个同类参数且无 target 时为 null。 */
  readonly autoBindParamApiName: string | null;
  /** 存在多个同类型对象参数且无 target 时，交由用户单点消歧的候选参数列表。 */
  readonly ambiguousParams: readonly ParsedCatalogActionParam[];
}

/** 根据启动来源对象自动确定带入参数：优先 target，其次唯一匹配的对象参数，多个同类时要求消歧。 */
export function resolveActionObjectPrefill(
  params: readonly ParsedCatalogActionParam[],
  launchContext: ActionLaunchContext | undefined,
): ObjectPrefillResolution {
  if (!launchContext) {
    return { autoBindParamApiName: null, ambiguousParams: [] };
  }
  const matching = params.filter((p) => p.objectType === launchContext.objectTypeApiName);
  if (matching.length === 0) {
    return { autoBindParamApiName: null, ambiguousParams: [] };
  }
  const targetMatch = matching.find((p) => p.target);
  if (targetMatch) {
    return { autoBindParamApiName: targetMatch.apiName, ambiguousParams: [] };
  }
  if (matching.length === 1 && matching[0]) {
    return { autoBindParamApiName: matching[0].apiName, ambiguousParams: [] };
  }
  return { autoBindParamApiName: null, ambiguousParams: matching };
}

export interface ParamDefaultHint {
  readonly hasDefault: boolean;
  readonly resolvedText: string | null;
  /** 可直接填入控件的原始值字符串（如 "北区"、"0"、"false"）；为空值或尚未解析时为 null。 */
  readonly resolvedInputValue: string | null;
  readonly sourceLabel: string | null;
}

function scalarToInputValue(value: ActionScalar | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return String(value);
}

/** 推导某参数当前可展示与可直填控件的默认值（静态常量或来自已选对象属性的实时值，正确保留 false 与 0）。 */
export function deriveParamDefaultHint(
  param: ParsedCatalogActionParam,
  selectedObjects: ReadonlyMap<
    string,
    {
      readonly key: ObjectKey;
      readonly title: string;
      readonly properties?: Readonly<Record<string, ActionScalar>>;
    }
  >,
  params: readonly ParsedCatalogActionParam[],
  lookup: ActionCatalogLookup,
): ParamDefaultHint {
  if (param.hasDefaultValue) {
    return {
      hasDefault: true,
      resolvedText: formatExecutionScalar(param.defaultValue),
      resolvedInputValue: scalarToInputValue(param.defaultValue),
      sourceLabel: null,
    };
  }
  if (param.defaultFromObject) {
    const srcParam = params.find((p) => p.apiName === param.defaultFromObject?.parameter);
    const srcObj = selectedObjects.get(param.defaultFromObject.parameter);
    const bareProp = stripObjectTypePrefix(param.defaultFromObject.property, srcParam?.objectType);
    const propLabel = resolveCatalogPropertyName(
      lookup,
      srcParam?.objectType,
      param.defaultFromObject.property,
    );
    const sourceLabel = `${srcParam?.name || param.defaultFromObject.parameter}的${propLabel}`;

    if (srcObj?.properties) {
      if (bareProp in srcObj.properties) {
        const val = srcObj.properties[bareProp];
        if (val !== undefined && val !== null) {
          return {
            hasDefault: true,
            resolvedText: formatExecutionScalar(val),
            resolvedInputValue: scalarToInputValue(val),
            sourceLabel,
          };
        }
      } else if (param.defaultFromObject.property in srcObj.properties) {
        const val = srcObj.properties[param.defaultFromObject.property];
        if (val !== undefined && val !== null) {
          return {
            hasDefault: true,
            resolvedText: formatExecutionScalar(val),
            resolvedInputValue: scalarToInputValue(val),
            sourceLabel,
          };
        }
      }
    }
    return {
      hasDefault: true,
      resolvedText: null,
      resolvedInputValue: null,
      sourceLabel,
    };
  }
  return { hasDefault: false, resolvedText: null, resolvedInputValue: null, sourceLabel: null };
}

interface CandidateAttrPair {
  readonly propKey: string;
  readonly label: string;
  readonly valueText: string;
  readonly isCode: boolean;
}

export interface DistinguishableCandidate {
  readonly key: ObjectKey;
  readonly title: string;
  readonly code?: string;
  readonly properties: Readonly<Record<string, ActionScalar>>;
}

function extractCandidateAttrPairs(
  candidate: DistinguishableCandidate,
  objectTypeApiName: string,
  lookup: ActionCatalogLookup,
): CandidateAttrPair[] {
  const title = candidate.title.trim() || String(candidate.key);
  const propLabels = lookup.objectPropertyLabels.get(objectTypeApiName);
  const codePropApi = lookup.objectCodeProperty.get(objectTypeApiName);
  const pairs: CandidateAttrPair[] = [];
  const seenKeys = new Set<string>();

  const trimmedCode = candidate.code?.trim();
  if (trimmedCode && trimmedCode !== title) {
    const codeKey = codePropApi ?? '__code__';
    const codeLabel =
      (codePropApi ? propLabels?.get(codePropApi) : undefined) ?? '编码';
    seenKeys.add(codeKey);
    pairs.push({
      propKey: codeKey,
      label: codeLabel,
      valueText: trimmedCode,
      isCode: true,
    });
  }

  for (const [propApi, val] of Object.entries(candidate.properties)) {
    if (val === null || val === undefined || val === '') {
      continue;
    }
    if (seenKeys.has(propApi)) {
      continue;
    }
    const valueText = formatExecutionScalar(val);
    if (valueText === title) {
      continue;
    }
    seenKeys.add(propApi);
    const label =
      propLabels?.get(propApi) ??
      resolveCatalogPropertyName(lookup, objectTypeApiName, propApi);
    pairs.push({
      propKey: propApi,
      label,
      valueText,
      isCode: propApi === codePropApi,
    });
  }

  return pairs;
}

/**
 * 为一次对象查找的候选集合生成清晰辨别摘要：
 * - 首选获准的编码或存在差异的属性；
 * - 同名候选优先展示互相不同的属性；
 * - 仅当同名候选在所有获准属性下仍完全一致时，附加可见键用于辨别。
 */
export function buildCandidateDistinguishers(
  candidates: readonly DistinguishableCandidate[],
  objectTypeApiName: string,
  lookup: ActionCatalogLookup,
  options?: { readonly includeKeyFallback?: boolean },
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  if (candidates.length === 0) {
    return result;
  }
  const includeKeyFallback = options?.includeKeyFallback ?? true;

  const pairsByIdx = candidates.map((cand) =>
    extractCandidateAttrPairs(cand, objectTypeApiName, lookup),
  );
  const titleOf = (cand: DistinguishableCandidate): string =>
    cand.title.trim() || String(cand.key);

  const groupIndicesByTitle = new Map<string, number[]>();
  candidates.forEach((cand, idx) => {
    const t = titleOf(cand);
    const list = groupIndicesByTitle.get(t);
    if (list) {
      list.push(idx);
    } else {
      groupIndicesByTitle.set(t, [idx]);
    }
  });

  const baseSummaryByIdx: string[] = new Array(candidates.length).fill('');

  for (const indices of groupIndicesByTitle.values()) {
    const isHomonymGroup = indices.length >= 2;
    const differingProps = new Set<string>();

    if (isHomonymGroup) {
      const valueSets = new Map<string, Set<string>>();
      const presentCounts = new Map<string, number>();
      for (const idx of indices) {
        for (const pair of pairsByIdx[idx] ?? []) {
          let set = valueSets.get(pair.propKey);
          if (!set) {
            set = new Set<string>();
            valueSets.set(pair.propKey, set);
          }
          set.add(pair.valueText);
          presentCounts.set(pair.propKey, (presentCounts.get(pair.propKey) ?? 0) + 1);
        }
      }
      for (const [propKey, vals] of valueSets.entries()) {
        if (vals.size > 1 || (presentCounts.get(propKey) ?? 0) < indices.length) {
          differingProps.add(propKey);
        }
      }
    }

    for (const idx of indices) {
      const pairs = [...(pairsByIdx[idx] ?? [])].sort((a, b) => {
        if (isHomonymGroup) {
          const aDiff = differingProps.has(a.propKey) ? 1 : 0;
          const bDiff = differingProps.has(b.propKey) ? 1 : 0;
          if (aDiff !== bDiff) {
            return bDiff - aDiff;
          }
        }
        const aCode = a.isCode ? 1 : 0;
        const bCode = b.isCode ? 1 : 0;
        if (aCode !== bCode) {
          return bCode - aCode;
        }
        return 0;
      });
      baseSummaryByIdx[idx] = pairs
        .slice(0, 3)
        .map((p) => `${p.label}：${p.valueText}`)
        .join(' · ');
    }

    // 若同名候选经获准属性后仍存在重复摘要，仅在允许回退时附加可见键作最后辨别
    if (isHomonymGroup && includeKeyFallback) {
      const summaryCounts = new Map<string, number>();
      for (const idx of indices) {
        const s = baseSummaryByIdx[idx] ?? '';
        summaryCounts.set(s, (summaryCounts.get(s) ?? 0) + 1);
      }
      const pkLabel = lookup.objectPrimaryKeyLabel.get(objectTypeApiName) || '编号';
      for (const idx of indices) {
        const s = baseSummaryByIdx[idx] ?? '';
        const cand = candidates[idx];
        if (!cand) {
          continue;
        }
        if ((summaryCounts.get(s) ?? 0) >= 2) {
          const keyText = String(cand.key);
          const keyLabelled = `${pkLabel}：${keyText}`;
          baseSummaryByIdx[idx] = s ? `${s} · ${keyLabelled}` : keyLabelled;
        }
      }
    }
  }

  candidates.forEach((cand, idx) => {
    result.set(`${String(cand.key)}::${idx}`, baseSummaryByIdx[idx] ?? '');
  });
  return result;
}

/** 为直接带入或已选定的对象提取简短辨别副标（优先编码属性，其次首个非重名获准属性），不暴露无关技术键。 */
export function deriveSelectedObjectSubLabel(
  properties: Readonly<Record<string, ActionScalar>> | undefined,
  title: string,
  objectTypeApiName: string,
  lookup: ActionCatalogLookup,
): string {
  if (!properties) {
    return '';
  }
  const normalizedTitle = title.trim();
  const propLabels = lookup.objectPropertyLabels.get(objectTypeApiName);
  const codePropApi = lookup.objectCodeProperty.get(objectTypeApiName);

  if (codePropApi && codePropApi in properties) {
    const val = properties[codePropApi];
    if (val !== null && val !== undefined && val !== '') {
      const text = formatExecutionScalar(val);
      if (text !== normalizedTitle) {
        const label = propLabels?.get(codePropApi) ?? codePropApi;
        return `${label}：${text}`;
      }
    }
  }

  const pkPropId = lookup.objectTypes.get(objectTypeApiName)?.primaryKey?.property;
  const pkBare = pkPropId ? stripObjectTypePrefix(pkPropId, objectTypeApiName) : '';
  for (const [propApi, val] of Object.entries(properties)) {
    if (propApi === pkBare || val === null || val === undefined || val === '') {
      continue;
    }
    const text = formatExecutionScalar(val);
    if (text === normalizedTitle) {
      continue;
    }
    const label =
      propLabels?.get(propApi) ??
      resolveCatalogPropertyName(lookup, objectTypeApiName, propApi);
    return `${label}：${text}`;
  }
  return '';
}

export type ParseExecutionScalarResult =
  | { readonly ok: true; readonly value: Exclude<ActionScalar, null> }
  | { readonly ok: false; readonly error: string };

/** 按后端契约解析标量输入：int64 经 BigInt 校验范围，超出 JS 安全整数保留十进制字符串，小数用精确十进制字符串，时间带偏移。 */
export function parseExecutionScalar(
  baseType: PropertyBaseType,
  raw: string,
): ParseExecutionScalarResult {
  if (raw.includes('\0')) {
    return { ok: false, error: '内容包含不支持的空字符。' };
  }
  if (baseType === 'string') {
    return { ok: true, value: raw };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '请填写有效值。' };
  }
  if (baseType === 'boolean') {
    if (trimmed === 'true') {
      return { ok: true, value: true };
    }
    if (trimmed === 'false') {
      return { ok: true, value: false };
    }
    return { ok: false, error: '请选择“是”或“否”。' };
  }
  if (baseType === 'integer') {
    if (!INTEGER_REGEX.test(trimmed)) {
      return { ok: false, error: '请输入整数。' };
    }
    let parsed: bigint;
    try {
      parsed = BigInt(trimmed);
    } catch {
      return { ok: false, error: '请输入整数。' };
    }
    if (parsed < INT64_MIN || parsed > INT64_MAX) {
      return {
        ok: false,
        error: '整数超出 64 位整数范围（-9223372036854775808 至 9223372036854775807）。',
      };
    }
    if (parsed >= JS_SAFE_INT_MIN && parsed <= JS_SAFE_INT_MAX) {
      return { ok: true, value: Number(parsed) };
    }
    return { ok: true, value: parsed.toString() };
  }
  if (baseType === 'decimal') {
    if (!DECIMAL_REGEX.test(trimmed)) {
      return { ok: false, error: '请输入十进制数字（不使用科学计数法）。' };
    }
    return { ok: true, value: trimmed };
  }
  if (baseType === 'date') {
    const match = DATE_REGEX.exec(trimmed);
    if (!match) {
      return { ok: false, error: '请按 YYYY-MM-DD 格式填写日期。' };
    }
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    if (!isValidCalendarDate(y, m, d)) {
      return { ok: false, error: '日期无效，请核对年月日。' };
    }
    return { ok: true, value: trimmed };
  }
  const tsMatch = TIMESTAMP_OFFSET_REGEX.exec(trimmed);
  if (!tsMatch) {
    return {
      ok: false,
      error: '时间须带时区偏移（YYYY-MM-DDTHH:mm:ss+08:00 或以 Z 结尾）。',
    };
  }
  const y = Number(tsMatch[1]);
  const m = Number(tsMatch[2]);
  const d = Number(tsMatch[3]);
  const hh = Number(tsMatch[4]);
  const mm = Number(tsMatch[5]);
  const ss = tsMatch[6] ? Number(tsMatch[6]) : 0;
  if (!isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) {
    return { ok: false, error: '时间值无效，请核对日期与时分秒。' };
  }
  const offset = tsMatch[8];
  if (offset !== 'Z') {
    const offH = Number(offset.slice(1, 3));
    const offM = Number(offset.slice(4, 6));
    if (offH > 23 || offM > 59) {
      return { ok: false, error: '时区偏移无效。' };
    }
  }
  const normalized = trimmed.replace(' ', 'T');
  if (Number.isNaN(Date.parse(normalized))) {
    return { ok: false, error: '时间格式无效。' };
  }
  return { ok: true, value: normalized };
}

export function formatExecutionScalar(value: ActionScalar | undefined): string {
  if (value === undefined || value === null || value === '') {
    return '—';
  }
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  return String(value);
}

export function areExecutionScalarsEqual(
  beforeVal: ActionScalar | undefined,
  nextVal: ActionScalar | undefined,
  baseType?: PropertyBaseType,
): boolean {
  if (beforeVal === nextVal) {
    return true;
  }
  if (
    baseType === 'integer' &&
    beforeVal !== null &&
    beforeVal !== undefined &&
    nextVal !== null &&
    nextVal !== undefined
  ) {
    return String(beforeVal) === String(nextVal);
  }
  return false;
}

/** 生成当前时刻带本地时区偏移的 ISO-8601 文本。 */
export function formatLocalNowWithOffset(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const offsetMinutes = -now.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 将服务端 ISO 时刻按工作台业务时区格式化，失败时退回原文。 */
export function formatAppliedTimestamp(
  iso: string | undefined,
  businessTimezone: string | null,
): string {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      ...(businessTimezone ? { timeZone: businessTimezone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return iso;
  }
}

/**
 * 计算 POST /api/v1/actions/submit 所需的权威主对象键 `object`（与从哪条记录打开无关）：
 * - 修改模板：取 target 参数值；
 * - 新建模板且有带 candidates 的对象参数：取该对象参数值；
 * - 其余新建模板：取预检 changes[0].key。
 */
export function resolveSubmitMainObjectKey(
  description: ActionDescription,
  params: readonly ParsedCatalogActionParam[],
  validation: ActionValidation,
): ObjectKey | null {
  const template = description.definition.template;
  if (template === 'modifyObject') {
    const targetParam = params.find((p) => p.target);
    const val = targetParam ? validation.parameters[targetParam.apiName] : undefined;
    if (typeof val === 'string' || typeof val === 'number') {
      return val;
    }
  } else {
    const candidateParam = params.find((p) => p.hasCandidates && p.objectType);
    if (candidateParam) {
      const val = validation.parameters[candidateParam.apiName];
      if (typeof val === 'string' || typeof val === 'number') {
        return val;
      }
    }
  }
  const firstChangeKey = validation.changes[0]?.key;
  if (typeof firstChangeKey === 'string' || typeof firstChangeKey === 'number') {
    return firstChangeKey;
  }
  return null;
}

/** 判断确认凭据是否已过有效期。 */
export function isConfirmationExpired(expiresAt: string | undefined): boolean {
  if (!expiresAt) {
    return false;
  }
  const ts = Date.parse(expiresAt);
  if (Number.isNaN(ts)) {
    return false;
  }
  return Date.now() >= ts;
}
