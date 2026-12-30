// 行动类型纯领域逻辑：属性可写分类、草稿表单序列化、标量类型解析、试运行示例字段集合计算、查找前提解析与错误指针定位。
import type {
  ActionCandidates,
  ActionCondition,
  ActionDefault,
  ActionDraft,
  ActionField,
  ActionParameter,
  ActionRoles,
  ActionScalar,
  ActionValues,
  DefinitionStatus,
  ForeignKeyLinkInfo,
  ObjectDraft,
  PropertyBaseType,
  PropertyDraft,
  ResolvedActionObjectBundle,
  SavedActionDraft,
} from '../../../shared/api/actionTypes';
import type { SessionDomain } from '../../../shared/api/requests';
import {
  CONDITION_DISPLAY_OP_LABELS,
  CONDITION_STATUS_META,
} from '../../../shared/actions/conditionPresentation';
import type { StatusTone } from '../../../shared/ui';

export type ActionTemplateKind = ActionDraft['template'];
export type ActionRole = ActionRoles[number];
export type ActionConditionOp = ActionCondition['op'];

export const ACTION_TEMPLATE_LABELS: Record<ActionTemplateKind, string> = {
  createObject: '新建对象',
  modifyObject: '修改对象',
};

export const ACTION_ROLE_LABELS: Record<ActionRole, string> = {
  modeler: '建模者',
  businessUser: '业务人员',
};

export const CONDITION_OP_LABELS: Record<ActionConditionOp, string> = {
  eq: '等于',
  ne: '不等于',
  gt: '大于',
  gte: '不小于',
  lt: '小于',
  lte: '不大于',
  in: '属于',
  isNull: '为空',
  notNull: '不为空',
};

export const ALL_CONDITION_OPS: readonly ActionConditionOp[] = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'isNull',
  'notNull',
];

export const BOOLEAN_CONDITION_OPS: readonly ActionConditionOp[] = [
  'eq',
  'ne',
  'in',
  'isNull',
  'notNull',
];

export const BASE_TYPE_LABELS: Record<PropertyBaseType, string> = {
  string: '文本',
  integer: '整数',
  decimal: '小数',
  boolean: '是/否',
  date: '日期',
  timestamp: '时间',
};

export const DEFINITION_STATUS_META: Record<
  DefinitionStatus,
  { label: string; tone: StatusTone }
> = {
  trial: { label: '试用', tone: 'info' },
  active: { label: '正式', tone: 'ok' },
  deprecated: { label: '停用', tone: 'idle' },
};

export const TRIAL_CONDITION_STATUS_META: Record<
  'met' | 'failed' | 'not_applicable' | 'unknown',
  { label: string; tone: StatusTone }
> = CONDITION_STATUS_META;

export const TRIAL_OVERALL_STATUS_META: Record<
  'met' | 'failed' | 'unknown',
  { label: string; tone: StatusTone }
> = {
  met: { label: '检查通过', tone: 'ok' },
  failed: { label: '未通过检查', tone: 'bad' },
  unknown: { label: '对象不可见或无法判断', tone: 'warn' },
};

export const TOP_API_NAME_PATTERN = /^[A-Z][A-Za-z0-9]{0,63}$/;
export const PARAM_API_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,63}$/;
export const MAX_IN_VALUES = 100;

/* ── 列表作用域视图记忆（按成员/授权代次/域/发布/改动单严格隔离） ── */

export interface ActionScopeDescriptor {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly release: number | null;
  readonly changeSetId: string | null;
}

export interface ScopedActionListState {
  readonly searchInput: string;
  readonly appliedSearch: string;
  readonly cursorStack: ReadonlyArray<string | undefined>;
  readonly pageIndex: number;
  readonly scrollTop: number;
}

const scopedListStateStore = new Map<string, ScopedActionListState>();

export function buildActionScopeKey(scope: ActionScopeDescriptor): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainScope ?? 'none',
    scope.release === null ? 'none' : String(scope.release),
    scope.changeSetId ?? 'published',
  ].join('|');
}

export function getScopedActionListState(
  scope: ActionScopeDescriptor,
): ScopedActionListState | null {
  return scopedListStateStore.get(buildActionScopeKey(scope)) ?? null;
}

export function setScopedActionListState(
  scope: ActionScopeDescriptor,
  state: ScopedActionListState,
): void {
  scopedListStateStore.set(buildActionScopeKey(scope), state);
}

export function pruneOtherActionAuthScopes(memberId: string, authzGeneration: number): void {
  const prefix = `${memberId}|${authzGeneration}|`;
  for (const key of Array.from(scopedListStateStore.keys())) {
    if (!key.startsWith(prefix)) {
      scopedListStateStore.delete(key);
    }
  }
}

/* ── 新建目标分组解析（沿用当前可写分组，绝不静默切换分组） ── */

export type CreateActionDomainResolution =
  | { readonly kind: 'direct'; readonly domainId: string }
  | {
      readonly kind: 'prompt';
      readonly reason: 'all-domains' | 'readonly-domain';
      readonly preferredDomainId: string | null;
    }
  | { readonly kind: 'none' };

export interface ResolveCreateActionTargetDomainInput {
  readonly activeDomainId: string | null;
  readonly canEditActiveDomain: boolean;
  readonly isAllDomainsSelected: boolean;
  readonly writableDomains: readonly SessionDomain[];
  readonly activeChangeMainDomainId: string | null;
}

/** 选出推荐的可写目标分组：优先当前改动单主分组，其次首个非公共分组，最后兜底首个可写分组。 */
export function pickRecommendedActionDomain(
  writableDomains: readonly SessionDomain[],
  activeChangeMainDomainId: string | null,
): SessionDomain | null {
  if (writableDomains.length === 0) {
    return null;
  }
  if (activeChangeMainDomainId) {
    const matched = writableDomains.find((d) => d.id === activeChangeMainDomainId);
    if (matched) {
      return matched;
    }
  }
  return writableDomains.find((d) => !d.isPublic) ?? writableDomains[0] ?? null;
}

/** 解析新建行动的目标分组：当前分组可写时直接沿用；全部分组且仅 1 个可写分组时免多余弹窗；只读具体分组不静默切组。 */
export function resolveCreateActionTargetDomain(
  input: ResolveCreateActionTargetDomainInput,
): CreateActionDomainResolution {
  const {
    activeDomainId,
    canEditActiveDomain,
    isAllDomainsSelected,
    writableDomains,
    activeChangeMainDomainId,
  } = input;

  if (writableDomains.length === 0) {
    return { kind: 'none' };
  }
  if (activeDomainId && canEditActiveDomain) {
    return { kind: 'direct', domainId: activeDomainId };
  }
  const inAllDomainsView = isAllDomainsSelected || !activeDomainId;
  if (inAllDomainsView && writableDomains.length === 1) {
    const sole = writableDomains[0];
    if (sole) {
      return { kind: 'direct', domainId: sole.id };
    }
  }
  const recommended = pickRecommendedActionDomain(writableDomains, activeChangeMainDomainId);
  return {
    kind: 'prompt',
    reason: inAllDomainsView ? 'all-domains' : 'readonly-domain',
    preferredDomainId: recommended?.id ?? null,
  };
}

/* ── API 名与标识辅助 ── */

export function validateActionApiName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '请填写 API 名。';
  }
  if (trimmed.length > 64) {
    return 'API 名不能超过 64 个字符。';
  }
  if (!TOP_API_NAME_PATTERN.test(trimmed)) {
    return '须以大写英文字母开头，仅含英文字母和数字。';
  }
  return null;
}

export function validateParameterApiName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '请填写参数 API 名。';
  }
  if (trimmed.length > 64) {
    return '参数 API 名不能超过 64 个字符。';
  }
  if (!PARAM_API_NAME_PATTERN.test(trimmed)) {
    return '须以小写英文字母开头，仅含英文字母和数字。';
  }
  return null;
}

export function toPascalCaseIdentifier(raw: string | undefined, fallback: string): string {
  const tokens = (raw ?? '')
    .split(/[^A-Za-z0-9]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const merged = tokens
    .map((token) => `${token.charAt(0).toUpperCase()}${token.slice(1)}`)
    .join('')
    .replace(/^[0-9]+/, '');
  if (!merged) {
    return fallback;
  }
  const candidate = merged.slice(0, 64);
  return TOP_API_NAME_PATTERN.test(candidate) ? candidate : fallback;
}

/** 根据模板与目标对象显示名生成默认行动名称。 */
export function suggestActionDisplayName(
  template: ActionTemplateKind,
  targetObjName: string | undefined,
): string {
  const cleanName = targetObjName?.trim() || '';
  if (!cleanName) {
    return '';
  }
  return template === 'createObject' ? `新建${cleanName}` : `修改${cleanName}`;
}

export interface SuggestActionApiNameInput {
  readonly template: ActionTemplateKind;
  readonly targetObjApiName?: string;
  readonly writablePropertyApiNames?: readonly (string | undefined)[];
  readonly displayName?: string;
  readonly suffix?: number;
}

/** 按模板、目标对象及唯一修改字段自动生成合法大驼峰 API 名；支持冲突后递增数字后缀。 */
export function suggestActionApiName(input: SuggestActionApiNameInput): string {
  const prefix = input.template === 'createObject' ? 'Create' : 'Update';
  const fallbackBase = `${prefix}Action`;

  let base = '';
  const trimmedDisplay = input.displayName?.trim() ?? '';
  if (trimmedDisplay && /[A-Za-z]{2,}/.test(trimmedDisplay) && !/[\u4e00-\u9fff]/.test(trimmedDisplay)) {
    base = toPascalCaseIdentifier(trimmedDisplay, '');
  }

  if (!base) {
    const targetStem = toPascalCaseIdentifier(input.targetObjApiName, 'Object');
    const propApiNames = (input.writablePropertyApiNames ?? []).filter(
      (item): item is string => Boolean(item?.trim()),
    );
    const singlePropStem =
      input.template === 'modifyObject' && propApiNames.length === 1
        ? toPascalCaseIdentifier(propApiNames[0], '')
        : '';
    base = `${prefix}${targetStem}${singlePropStem}`;
  }

  if (!TOP_API_NAME_PATTERN.test(base.slice(0, 64))) {
    base = fallbackBase;
  }

  const suffixText = input.suffix && input.suffix >= 2 ? String(input.suffix) : '';
  const trimmedBase = base.slice(0, Math.max(1, 64 - suffixText.length));
  const candidate = `${trimmedBase}${suffixText}`;
  return TOP_API_NAME_PATTERN.test(candidate) ? candidate : fallbackBase;
}

export function toCamelCaseIdentifier(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/[^A-Za-z0-9]/g, '');
  if (!cleaned || !/^[A-Za-z]/.test(cleaned)) {
    return fallback;
  }
  const acronym = /^([A-Z]+)([A-Z][a-z].*)$/.exec(cleaned);
  let candidate: string;
  if (/^[A-Z0-9]+$/.test(cleaned)) {
    candidate = cleaned.toLowerCase();
  } else if (acronym && acronym[1] && acronym[2]) {
    candidate = `${acronym[1].toLowerCase()}${acronym[2]}`;
  } else {
    candidate = `${cleaned.charAt(0).toLowerCase()}${cleaned.slice(1)}`;
  }
  candidate = candidate.slice(0, 64);
  return PARAM_API_NAME_PATTERN.test(candidate) ? candidate : fallback;
}

export function allocateUniqueParamApiName(
  preferred: string | undefined,
  usedNames: ReadonlySet<string>,
  fallback = 'param',
): string {
  const base = toCamelCaseIdentifier(preferred, fallback);
  if (!usedNames.has(base)) {
    return base;
  }
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const suffixText = String(suffix);
    const candidate = `${base.slice(0, Math.max(1, 64 - suffixText.length))}${suffixText}`;
    if (!usedNames.has(candidate)) {
      return candidate;
    }
  }
  return `${base.slice(0, 56)}${Date.now().toString(36).slice(-6)}`;
}

/** 分配行动内唯一且永不复用已删编号的稳定条件 ID。 */
export function allocateConditionId(usedIds: ReadonlySet<string>): string {
  for (let i = 1; i < 100_000; i += 1) {
    const candidate = `c${i}`;
    if (!usedIds.has(candidate)) {
      return candidate;
    }
  }
  return `c${Date.now().toString(36)}`;
}

let localRowCounter = 0;

export function nextLocalParamUid(): string {
  localRowCounter += 1;
  return `p_${localRowCounter}_${Math.random().toString(36).slice(2, 7)}`;
}

/* ── 对象属性分类与模板资格校验 ── */

export interface ClassifiedProperty {
  readonly stableId: string;
  readonly name: string;
  readonly apiName?: string;
  readonly baseType?: PropertyBaseType;
  readonly property: PropertyDraft;
  readonly isPrimaryKey: boolean;
  readonly isPlant: boolean;
  readonly isActionSourced: boolean;
  readonly isSourceRequired: boolean;
  readonly fkLink: ForeignKeyLinkInfo | null;
  readonly isOneToOneFk: boolean;
  /** 是否允许作为当前模板的写入属性（已排除主键、非行动供数、修改模板下的范围属性）。 */
  readonly writable: boolean;
  /** 不可写或被阻断时的直接原因。 */
  readonly blockedReason: string | null;
  /** 是否可标记为“提交时刻”写入。 */
  readonly canUseSubmitTime: boolean;
  /** 在当前模板中被选中时是否必须设为必填（或新建模板下必须覆盖）。 */
  readonly forceRequired: boolean;
  /** 新建模板下是否必须提供必填参数或提交时刻来源。 */
  readonly mustCoverInCreate: boolean;
}

export function getObjectPropertyMap(
  obj: ObjectDraft | null | undefined,
): ReadonlyMap<string, PropertyDraft> {
  const map = new Map<string, PropertyDraft>();
  for (const prop of obj?.properties ?? []) {
    if (prop.stableId) {
      map.set(prop.stableId, prop);
    }
  }
  return map;
}

/** 按属性 API 名（兼顾稳定 ID 回退）映射中文属性显示名，用于候选摘要展示。 */
export function getObjectPropertyLabelByApiName(
  obj: ObjectDraft | null | undefined,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const prop of obj?.properties ?? []) {
    const displayName = prop.name?.trim() || prop.apiName?.trim();
    if (!displayName) {
      continue;
    }
    if (prop.apiName?.trim()) {
      map.set(prop.apiName.trim(), displayName);
    }
    if (prop.stableId?.trim() && !map.has(prop.stableId.trim())) {
      map.set(prop.stableId.trim(), displayName);
    }
  }
  return map;
}

export function getObjectPrimaryKeyProperty(
  obj: ObjectDraft | null | undefined,
): PropertyDraft | null {
  if (!obj?.primaryKey) {
    return null;
  }
  return (obj.properties ?? []).find((p) => p.stableId === obj.primaryKey) ?? null;
}

export function classifyObjectProperties(
  obj: ObjectDraft | null | undefined,
  fkMap: ReadonlyMap<string, ForeignKeyLinkInfo>,
  template: ActionTemplateKind,
): ClassifiedProperty[] {
  if (!obj) {
    return [];
  }
  const pkId = obj.primaryKey ?? '';
  const plantId = obj.plantPropertyId ?? '';
  const isPlantScoped = obj.dataScope === 'plant';
  const result: ClassifiedProperty[] = [];

  for (const prop of obj.properties ?? []) {
    if (!prop.stableId) {
      continue;
    }
    const stableId = prop.stableId;
    const isPrimaryKey = stableId === pkId;
    const isPlant = Boolean(plantId && stableId === plantId);
    const isActionSourced = prop.source?.kind === 'action';
    const isSourceRequired = prop.source?.kind === 'action' && Boolean(prop.source.required);
    const fkLink = fkMap.get(stableId) ?? null;
    const isOneToOneFk = Boolean(fkLink?.isOneToOne);

    let writable = true;
    let blockedReason: string | null = null;

    if (isPrimaryKey) {
      writable = false;
      blockedReason =
        template === 'createObject' ? '主键由平台自动生成，不作参数。' : '主键不可修改。';
    } else if (!isActionSourced) {
      writable = false;
      blockedReason = '非行动供数属性，不可由行动写入。';
    } else if (!prop.baseType) {
      writable = false;
      blockedReason = '属性尚未设置数据类型。';
    } else if (template === 'modifyObject' && isPlant) {
      writable = false;
      blockedReason = '范围属性不可在修改模板中改写。';
    } else if (isOneToOneFk) {
      writable = false;
      blockedReason = '一对一链接的外键不能由行动写入。';
    }

    const canUseSubmitTime =
      writable && !isPlant && !isOneToOneFk && prop.baseType === 'timestamp';
    const mustCoverInCreate =
      template === 'createObject' &&
      !isPrimaryKey &&
      ((isPlantScoped && isPlant) || isSourceRequired);
    const forceRequired = isSourceRequired || (template === 'createObject' && isPlantScoped && isPlant);

    result.push({
      stableId,
      name: prop.name?.trim() || prop.apiName?.trim() || '未命名属性',
      apiName: prop.apiName?.trim() || undefined,
      baseType: prop.baseType,
      property: prop,
      isPrimaryKey,
      isPlant,
      isActionSourced,
      isSourceRequired,
      fkLink,
      isOneToOneFk,
      writable,
      blockedReason,
      canUseSubmitTime,
      forceRequired,
      mustCoverInCreate,
    });
  }

  return result;
}

export function checkObjectEligibilityForTemplate(
  obj: ObjectDraft | null | undefined,
  fkMap: ReadonlyMap<string, ForeignKeyLinkInfo>,
  template: ActionTemplateKind,
): { eligible: boolean; reason: string | null } {
  if (!obj) {
    return { eligible: false, reason: '未能读取对象类型定义。' };
  }
  const props = classifyObjectProperties(obj, fkMap, template);
  if (template === 'createObject') {
    if (obj.source?.kind !== 'action') {
      return { eligible: false, reason: '新建模板仅支持纯行动供数的对象类型。' };
    }
    const pkProp = getObjectPrimaryKeyProperty(obj);
    if (
      !pkProp ||
      pkProp.baseType !== 'string' ||
      pkProp.source?.kind !== 'action' ||
      (obj.plantPropertyId && obj.plantPropertyId === obj.primaryKey)
    ) {
      return {
        eligible: false,
        reason: '新建模板要求对象具有由平台生成的文本主键，且不与范围属性重合。',
      };
    }
    return { eligible: true, reason: null };
  }

  const hasWritable = props.some((item) => item.writable);
  if (!hasWritable) {
    return { eligible: false, reason: '该对象类型暂无可由行动填写的普通属性。' };
  }
  return { eligible: true, reason: null };
}

/* ── 标量解析、校验与展示 ── */

export type ParseScalarResult =
  | { ok: true; value: Exclude<ActionScalar, null> }
  | { ok: false; error: string };

const INTEGER_REGEX = /^-?\d+$/;
const INT64_MIN = BigInt('-9223372036854775808');
const INT64_MAX = BigInt('9223372036854775807');
const JS_SAFE_INT_MIN = BigInt('-9007199254740991');
const JS_SAFE_INT_MAX = BigInt('9007199254740991');
const DECIMAL_REGEX = /^-?\d+(?:\.\d+)?$/;
const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMESTAMP_OFFSET_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2})$/;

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

/**
 * 按属性数据类型解析用户输入为符合契约的标量值：
 * - 整数用 BigInt 校验 64 位有符号范围；超出 JS 安全整数的长整数（如 9007199254740993）不经过 Number，保留规范十进制字符串；
 * - 布尔为 boolean，小数/日期/带偏移时间为 string。
 */
export function parseTypedScalar(
  baseType: PropertyBaseType,
  raw: string,
): ParseScalarResult {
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
  // timestamp
  const tsMatch = TIMESTAMP_OFFSET_REGEX.exec(trimmed);
  if (!tsMatch) {
    return {
      ok: false,
      error: '时间须带时区偏移，例如 2026-12-19T12:00:00+08:00 或以 Z 结尾。',
    };
  }
  const y = Number(tsMatch[1]);
  const m = Number(tsMatch[2]);
  const d = Number(tsMatch[3]);
  const hh = Number(tsMatch[4]);
  const mm = Number(tsMatch[5]);
  const ss = tsMatch[6] ? Number(tsMatch[6]) : 0;
  if (
    !isValidCalendarDate(y, m, d) ||
    hh > 23 ||
    mm > 59 ||
    ss > 59
  ) {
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

export function scalarToEditText(value: ActionScalar | undefined): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  return String(value);
}

export function formatScalarDisplay(value: ActionScalar | undefined): string {
  if (value === undefined || value === null || value === '') {
    return '—';
  }
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  return String(value);
}

/** 判断修改前后标量值是否实质相等，兼容整数以 number 与十进制 string 返回的场景。 */
export function areTrialScalarsEqual(
  beforeVal: ActionScalar | undefined,
  nextVal: ActionScalar | undefined,
  baseType: PropertyBaseType | undefined,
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

/** 生成当前时刻带显式偏移的 ISO-8601 字符串，供时间字段一键填入。 */
export function formatNowWithLocalOffset(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const year = now.getFullYear();
  const month = pad(now.getMonth() + 1);
  const day = pad(now.getDate());
  const hour = pad(now.getHours());
  const minute = pad(now.getMinutes());
  const second = pad(now.getSeconds());
  const offsetMinutes = -now.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offH = pad(Math.floor(abs / 60));
  const offM = pad(abs % 60);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${offH}:${offM}`;
}

/* ── 行动编辑状态模型（保留未编辑字段 + 稳定行键 + 稳定条件 ID） ── */

export type EditableParameterKind = 'target' | 'value' | 'foreignKey';
export type EditableDefaultMode = 'none' | 'constant' | 'fromObject';
export type EditableConditionRightMode = 'constant' | 'values' | 'field' | 'submitTime';

export interface EditableActionParameter {
  readonly uid: string;
  readonly apiName: string;
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly kind: EditableParameterKind;
  readonly propertyId?: string;
  readonly objectTypeId?: string;
  readonly defaultMode: EditableDefaultMode;
  readonly defaultConstantText: string;
  readonly defaultFromParamUid: string;
  readonly defaultFromPropertyId: string;
  /** 保留此表单未编辑的候选范围，避免保存时丢失。 */
  readonly preservedCandidates?: ActionCandidates;
}

export interface EditableActionCondition {
  readonly id: string;
  readonly leftParamUid: string;
  readonly leftPropertyId: string;
  readonly op: ActionConditionOp;
  readonly rightMode: EditableConditionRightMode;
  readonly rightConstantText: string;
  readonly rightValuesText: readonly string[];
  readonly rightParamUid: string;
  readonly rightPropertyId: string;
  readonly message: string;
}

export interface PreservedActionFields {
  readonly aliases?: string[];
  readonly labels?: ActionDraft['labels'];
  readonly status?: DefinitionStatus;
  readonly comparableGroup?: string;
}

export interface ActionEditorState {
  readonly stableId?: string;
  readonly domainId: string;
  readonly template: ActionTemplateKind;
  readonly objectType: string;
  readonly name: string;
  readonly apiName: string;
  readonly description: string;
  readonly toolDescription: string;
  readonly submitRoles: readonly ActionRole[];
  readonly notifyRoles: readonly ActionRole[];
  readonly parameters: readonly EditableActionParameter[];
  readonly submitTime: readonly string[];
  readonly conditions: readonly EditableActionCondition[];
  readonly preserved: PreservedActionFields;
}

/** 根据已保存的行动文档还原完整编辑状态（保留全部未编辑字段）。 */
export function savedActionDraftToEditorState(doc: SavedActionDraft): ActionEditorState {
  const apiNameToUid = new Map<string, string>();
  const paramEntries = Object.entries(doc.parameters ?? {});
  for (const [apiName] of paramEntries) {
    apiNameToUid.set(apiName, `param:${apiName}`);
  }

  const parameters: EditableActionParameter[] = paramEntries.map(([apiName, param]) => {
    const uid = apiNameToUid.get(apiName) ?? nextLocalParamUid();
    let kind: EditableParameterKind = 'value';
    if (param.target) {
      kind = 'target';
    } else if (param.object?.objectType) {
      kind = 'foreignKey';
    }

    let defaultMode: EditableDefaultMode = 'none';
    let defaultConstantText = '';
    let defaultFromParamUid = '';
    let defaultFromPropertyId = '';
    if (param.default) {
      if (param.default.fromObject) {
        defaultMode = 'fromObject';
        defaultFromParamUid =
          apiNameToUid.get(param.default.fromObject.parameter) ??
          `missing:${param.default.fromObject.parameter}`;
        defaultFromPropertyId = param.default.fromObject.property ?? '';
      } else if ('value' in param.default && param.default.value !== undefined) {
        defaultMode = 'constant';
        defaultConstantText = scalarToEditText(param.default.value);
      }
    }

    return {
      uid,
      apiName,
      name: param.name ?? '',
      description: param.description ?? '',
      required: Boolean(param.required),
      kind,
      propertyId: param.property,
      objectTypeId: param.object?.objectType,
      defaultMode,
      defaultConstantText,
      defaultFromParamUid,
      defaultFromPropertyId,
      preservedCandidates: param.candidates,
    };
  });

  const conditions: EditableActionCondition[] = (doc.conditions ?? []).map((cond) => {
    const leftParamUid =
      apiNameToUid.get(cond.left.parameter) ?? `missing:${cond.left.parameter}`;
    const leftPropertyId = cond.left.property ?? '';

    let rightMode: EditableConditionRightMode = 'constant';
    let rightConstantText = '';
    let rightValuesText: string[] = [''];
    let rightParamUid = '';
    let rightPropertyId = '';

    const right = cond.right;
    if (cond.op === 'in') {
      rightMode = 'values';
      if (right && 'values' in right && Array.isArray(right.values)) {
        rightValuesText =
          right.values.length > 0 ? right.values.map((v) => scalarToEditText(v)) : [''];
      }
    } else if (cond.op !== 'isNull' && cond.op !== 'notNull' && right) {
      if ('submitTime' in right && right.submitTime) {
        rightMode = 'submitTime';
      } else if ('parameter' in right && typeof right.parameter === 'string') {
        rightMode = 'field';
        rightParamUid = apiNameToUid.get(right.parameter) ?? `missing:${right.parameter}`;
        rightPropertyId = right.property ?? '';
      } else if ('value' in right) {
        rightMode = 'constant';
        rightConstantText = scalarToEditText(right.value);
      }
    }

    return {
      id: cond.id,
      leftParamUid,
      leftPropertyId,
      op: cond.op,
      rightMode,
      rightConstantText,
      rightValuesText,
      rightParamUid,
      rightPropertyId,
      message: cond.message ?? '',
    };
  });

  return {
    stableId: doc.stableId,
    domainId: doc.domainId,
    template: doc.template,
    objectType: doc.objectType,
    name: doc.name ?? '',
    apiName: doc.apiName ?? '',
    description: doc.description ?? '',
    toolDescription: doc.toolDescription ?? '',
    submitRoles: [...(doc.submitRoles ?? [])],
    notifyRoles: [...(doc.notifyRoles ?? [])],
    parameters,
    submitTime: [...(doc.submitTime ?? [])],
    conditions,
    preserved: {
      aliases: doc.aliases ? [...doc.aliases] : undefined,
      labels: doc.labels,
      status: doc.status,
      comparableGroup: doc.comparableGroup,
    },
  };
}

/** 选定目标对象类型后，为新建向导初始化合理的默认参数与提交时刻配置。 */
export function buildInitialParametersForObject(
  template: ActionTemplateKind,
  bundle: ResolvedActionObjectBundle,
): { parameters: EditableActionParameter[]; submitTime: string[] } {
  const classified = classifyObjectProperties(bundle.document, bundle.foreignKeyLinks, template);
  const usedApiNames = new Set<string>();
  const parameters: EditableActionParameter[] = [];
  const submitTime: string[] = [];

  if (template === 'modifyObject') {
    const targetApiName = allocateUniqueParamApiName('target', usedApiNames, 'target');
    usedApiNames.add(targetApiName);
    parameters.push({
      uid: nextLocalParamUid(),
      apiName: targetApiName,
      name: bundle.document.name?.trim() || bundle.document.apiName?.trim() || '目标对象',
      description: '',
      required: true,
      kind: 'target',
      objectTypeId: bundle.id,
      defaultMode: 'none',
      defaultConstantText: '',
      defaultFromParamUid: '',
      defaultFromPropertyId: '',
    });
    return { parameters, submitTime };
  }

  // 新建模板：自动纳入按授权范围的对象类型的范围属性与所有必填行动属性（时间属性优先仍作为参数，可一键切提交时刻）
  for (const item of classified) {
    if (!item.writable || !item.mustCoverInCreate) {
      continue;
    }
    const apiName = allocateUniqueParamApiName(item.apiName, usedApiNames, 'field');
    usedApiNames.add(apiName);
    const isFk = Boolean(item.fkLink && !item.isOneToOneFk);
    parameters.push({
      uid: nextLocalParamUid(),
      apiName,
      name: item.name,
      description: '',
      required: true,
      kind: isFk ? 'foreignKey' : 'value',
      propertyId: item.stableId,
      objectTypeId: isFk && item.fkLink ? item.fkLink.fromObjectTypeId : undefined,
      defaultMode: 'none',
      defaultConstantText: '',
      defaultFromParamUid: '',
      defaultFromPropertyId: '',
    });
  }

  return { parameters, submitTime };
}

/** 解析单个编辑态参数对应的值数据类型（对象参数对应其主键类型，值参数对应所写属性类型）。 */
export function resolveEditableParameterBaseType(
  param: EditableActionParameter,
  targetObj: ObjectDraft | null | undefined,
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>,
): PropertyBaseType | null {
  if (param.kind === 'target' || param.kind === 'foreignKey') {
    const refObj = param.objectTypeId ? objectsById.get(param.objectTypeId)?.document : null;
    const pkProp = getObjectPrimaryKeyProperty(refObj);
    if (pkProp?.baseType) {
      return pkProp.baseType;
    }
  }
  if (param.propertyId && targetObj) {
    const prop = getObjectPropertyMap(targetObj).get(param.propertyId);
    return prop?.baseType ?? null;
  }
  return null;
}

/** 解析条件操作数（参数或对象参数的属性）的数据类型。 */
export function resolveEditableFieldBaseType(
  paramUid: string,
  propertyId: string,
  parameters: readonly EditableActionParameter[],
  targetObj: ObjectDraft | null | undefined,
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>,
): PropertyBaseType | null {
  const param = parameters.find((item) => item.uid === paramUid);
  if (!param) {
    return null;
  }
  if (propertyId) {
    if (!param.objectTypeId) {
      return null;
    }
    const refObj = objectsById.get(param.objectTypeId)?.document;
    return getObjectPropertyMap(refObj).get(propertyId)?.baseType ?? null;
  }
  return resolveEditableParameterBaseType(param, targetObj, objectsById);
}

/** 解析条件操作数对应的属性定义（用于获取可选值 oneOf 等约束）。 */
export function resolveEditableFieldProperty(
  paramUid: string,
  propertyId: string,
  parameters: readonly EditableActionParameter[],
  targetObj: ObjectDraft | null | undefined,
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>,
): PropertyDraft | null {
  const param = parameters.find((item) => item.uid === paramUid);
  if (!param) {
    return null;
  }
  if (propertyId) {
    if (!param.objectTypeId) {
      return null;
    }
    const refObj = objectsById.get(param.objectTypeId)?.document;
    return getObjectPropertyMap(refObj).get(propertyId) ?? null;
  }
  if (param.kind === 'target' || param.kind === 'foreignKey') {
    const refObj = param.objectTypeId ? objectsById.get(param.objectTypeId)?.document : null;
    return getObjectPrimaryKeyProperty(refObj);
  }
  if (param.propertyId && targetObj) {
    return getObjectPropertyMap(targetObj).get(param.propertyId) ?? null;
  }
  return null;
}

export interface EditorValidationIssue {
  readonly pointer: string;
  readonly fieldName: string;
  readonly stepId: 'template' | 'target' | 'meta' | 'confirm';
  readonly message: string;
}

export type SerializeActionDraftResult =
  | { ok: true; draft: ActionDraft }
  | { ok: false; issues: EditorValidationIssue[] };

/** 将编辑状态校验并序列化为服务端契约 ActionDraft（保留未编辑字段）。 */
export function serializeEditorStateToDraft(
  state: ActionEditorState,
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>,
  options: { includeStableId: boolean },
): SerializeActionDraftResult {
  const issues: EditorValidationIssue[] = [];
  const targetBundle = objectsById.get(state.objectType);
  const targetObj = targetBundle?.document;

  const trimmedName = state.name.trim();
  if (!trimmedName) {
    issues.push({
      pointer: '/name',
      fieldName: 'name',
      stepId: 'meta',
      message: '请填写行动名称。',
    });
  }

  const apiNameErr = validateActionApiName(state.apiName);
  if (apiNameErr) {
    issues.push({
      pointer: '/apiName',
      fieldName: 'apiName',
      stepId: 'meta',
      message: apiNameErr,
    });
  }

  if (!state.objectType || !targetBundle || !targetObj) {
    issues.push({
      pointer: '/objectType',
      fieldName: 'objectType',
      stepId: 'target',
      message: '请选择目标对象类型。',
    });
  } else {
    const eligibility = checkObjectEligibilityForTemplate(
      targetObj,
      targetBundle.foreignKeyLinks,
      state.template,
    );
    if (!eligibility.eligible && eligibility.reason) {
      issues.push({
        pointer: '/objectType',
        fieldName: 'objectType',
        stepId: 'target',
        message: eligibility.reason,
      });
    }
  }

  const uidToApiName = new Map<string, string>();
  const seenApiNames = new Set<string>();

  for (const param of state.parameters) {
    const key = param.apiName.trim();
    const keyErr = validateParameterApiName(key);
    if (keyErr) {
      issues.push({
        pointer: `/parameters/${key || param.uid}`,
        fieldName: `param-${param.uid}-apiName`,
        stepId: 'target',
        message: `参数「${param.name.trim() || key || '未命名'}」：${keyErr}`,
      });
    } else if (seenApiNames.has(key)) {
      issues.push({
        pointer: `/parameters/${key}`,
        fieldName: `param-${param.uid}-apiName`,
        stepId: 'target',
        message: `参数 API 名「${key}」重复。`,
      });
    } else {
      seenApiNames.add(key);
      uidToApiName.set(param.uid, key);
    }

    if (!param.name.trim()) {
      issues.push({
        pointer: `/parameters/${key || param.uid}`,
        fieldName: `param-${param.uid}-name`,
        stepId: 'target',
        message: `参数「${key || '未命名'}」缺少显示名称。`,
      });
    }
  }

  const targetCount = state.parameters.filter((p) => p.kind === 'target').length;
  if (state.template === 'modifyObject' && targetCount !== 1) {
    issues.push({
      pointer: '/parameters',
      fieldName: 'parameters',
      stepId: 'target',
      message: '修改模板必须包含一个必填目标对象参数。',
    });
  }
  if (state.template === 'createObject' && targetCount > 0) {
    issues.push({
      pointer: '/parameters',
      fieldName: 'parameters',
      stepId: 'target',
      message: '新建模板不能包含目标对象参数。',
    });
  }

  const writableCount =
    state.parameters.filter((p) => p.kind !== 'target').length + state.submitTime.length;
  if (state.template === 'modifyObject' && writableCount === 0) {
    issues.push({
      pointer: '/parameters',
      fieldName: 'parameters',
      stepId: 'target',
      message: '请至少选择一个要修改的属性或提交时刻属性。',
    });
  }

  const parametersRecord: Record<string, ActionParameter> = {};

  for (const param of state.parameters) {
    const key = param.apiName.trim();
    const baseType = resolveEditableParameterBaseType(param, targetObj, objectsById);

    const outParam: ActionParameter = {
      name: param.name.trim(),
      ...(param.description.trim() ? { description: param.description.trim() } : {}),
      required: param.kind === 'target' ? true : param.required,
    };

    if (param.kind === 'target') {
      outParam.target = true;
      outParam.object = { objectType: param.objectTypeId || state.objectType };
    } else {
      if (!param.propertyId) {
        issues.push({
          pointer: `/parameters/${key || param.uid}/property`,
          fieldName: `param-${param.uid}-name`,
          stepId: 'target',
          message: `参数「${param.name.trim() || key}」缺少写入属性。`,
        });
      } else {
        outParam.property = param.propertyId;
      }
      if (param.kind === 'foreignKey') {
        if (!param.objectTypeId) {
          issues.push({
            pointer: `/parameters/${key || param.uid}/object`,
            fieldName: `param-${param.uid}-name`,
            stepId: 'target',
            message: `对象参数「${param.name.trim() || key}」缺少指向的对象类型。`,
          });
        } else {
          outParam.object = { objectType: param.objectTypeId };
        }
      }
    }

    if (param.preservedCandidates && outParam.object) {
      outParam.candidates = param.preservedCandidates;
    }

    if (state.template === 'createObject' && param.kind !== 'target') {
      if (param.defaultMode === 'constant') {
        if (!baseType) {
          issues.push({
            pointer: `/parameters/${key || param.uid}/default`,
            fieldName: `param-${param.uid}-default`,
            stepId: 'target',
            message: `参数「${param.name.trim() || key}」无法确定数据类型，不能设置常量默认值。`,
          });
        } else {
          const parsed = parseTypedScalar(baseType, param.defaultConstantText);
          if (!parsed.ok) {
            issues.push({
              pointer: `/parameters/${key || param.uid}/default`,
              fieldName: `param-${param.uid}-default`,
              stepId: 'target',
              message: `参数「${param.name.trim() || key}」默认值：${parsed.error}`,
            });
          } else {
            const def: ActionDefault = { value: parsed.value };
            outParam.default = def;
          }
        }
      } else if (param.defaultMode === 'fromObject') {
        if (param.kind === 'foreignKey') {
          issues.push({
            pointer: `/parameters/${key || param.uid}/default`,
            fieldName: `param-${param.uid}-default`,
            stepId: 'target',
            message: `对象参数「${param.name.trim() || key}」不支持取其他对象属性作为默认值。`,
          });
        } else {
          const sourceParamName = uidToApiName.get(param.defaultFromParamUid);
          if (!sourceParamName || param.defaultFromParamUid === param.uid || !param.defaultFromPropertyId) {
            issues.push({
              pointer: `/parameters/${key || param.uid}/default`,
              fieldName: `param-${param.uid}-default`,
              stepId: 'target',
              message: `参数「${param.name.trim() || key}」请完整选择默认值来源的对象参数与属性。`,
            });
          } else {
            const sourceType = resolveEditableFieldBaseType(
              param.defaultFromParamUid,
              param.defaultFromPropertyId,
              state.parameters,
              targetObj,
              objectsById,
            );
            if (!baseType || !sourceType || sourceType !== baseType) {
              issues.push({
                pointer: `/parameters/${key || param.uid}/default`,
                fieldName: `param-${param.uid}-default`,
                stepId: 'target',
                message: `参数「${param.name.trim() || key}」默认值来源属性类型与本属性不一致。`,
              });
            } else {
              outParam.default = {
                fromObject: {
                  parameter: sourceParamName,
                  property: param.defaultFromPropertyId,
                },
              };
            }
          }
        }
      }
    }

    if (key) {
      parametersRecord[key] = outParam;
    }
  }

  const serializedConditions: ActionCondition[] = [];
  const seenCondIds = new Set<string>();

  state.conditions.forEach((cond, idx) => {
    const condPointer = `/conditions/${idx}`;
    if (!cond.id.trim() || seenCondIds.has(cond.id)) {
      issues.push({
        pointer: condPointer,
        fieldName: `cond-${idx}-left`,
        stepId: 'meta',
        message: `条件 #${idx + 1} 编号缺失或重复。`,
      });
    } else {
      seenCondIds.add(cond.id);
    }

    const leftParamName = uidToApiName.get(cond.leftParamUid);
    if (!leftParamName) {
      issues.push({
        pointer: condPointer,
        fieldName: `cond-${idx}-left`,
        stepId: 'meta',
        message: `条件 #${idx + 1} 请选择左侧参数或对象属性。`,
      });
      return;
    }

    const leftType = resolveEditableFieldBaseType(
      cond.leftParamUid,
      cond.leftPropertyId,
      state.parameters,
      targetObj,
      objectsById,
    );
    if (!leftType) {
      issues.push({
        pointer: condPointer,
        fieldName: `cond-${idx}-left`,
        stepId: 'meta',
        message: `条件 #${idx + 1} 左侧引用的属性已失效，请重新选择。`,
      });
      return;
    }

    if (!cond.message.trim()) {
      issues.push({
        pointer: condPointer,
        fieldName: `cond-${idx}-message`,
        stepId: 'meta',
        message: `条件 #${idx + 1} 请填写失败提示语。`,
      });
    }

    if (leftType === 'boolean' && !BOOLEAN_CONDITION_OPS.includes(cond.op)) {
      issues.push({
        pointer: condPointer,
        fieldName: `cond-${idx}-op`,
        stepId: 'meta',
        message: `条件 #${idx + 1} 是/否类型不支持大小比较。`,
      });
      return;
    }

    const leftField: ActionField = cond.leftPropertyId
      ? { parameter: leftParamName, property: cond.leftPropertyId }
      : { parameter: leftParamName };

    if (cond.op === 'isNull' || cond.op === 'notNull') {
      serializedConditions.push({
        id: cond.id,
        left: leftField,
        op: cond.op,
        message: cond.message.trim(),
      });
      return;
    }

    if (cond.op === 'in') {
      const nonEmpty = cond.rightValuesText.filter((v) =>
        leftType === 'string' ? v.length > 0 : v.trim().length > 0,
      );
      if (nonEmpty.length === 0) {
        issues.push({
          pointer: condPointer,
          fieldName: `cond-${idx}-right`,
          stepId: 'meta',
          message: `条件 #${idx + 1} “属于”至少需要 1 个比较值。`,
        });
        return;
      }
      if (nonEmpty.length > MAX_IN_VALUES) {
        issues.push({
          pointer: condPointer,
          fieldName: `cond-${idx}-right`,
          stepId: 'meta',
          message: `条件 #${idx + 1} “属于”的值不能超过 ${MAX_IN_VALUES} 个。`,
        });
        return;
      }
      const parsedValues: ActionScalar[] = [];
      for (const rawItem of nonEmpty) {
        const parsed = parseTypedScalar(leftType, rawItem);
        if (!parsed.ok) {
          issues.push({
            pointer: condPointer,
            fieldName: `cond-${idx}-right`,
            stepId: 'meta',
            message: `条件 #${idx + 1} 比较值「${rawItem}」：${parsed.error}`,
          });
          return;
        }
        parsedValues.push(parsed.value);
      }
      serializedConditions.push({
        id: cond.id,
        left: leftField,
        op: 'in',
        right: { values: parsedValues },
        message: cond.message.trim(),
      });
      return;
    }

    if (cond.rightMode === 'submitTime') {
      if (leftType !== 'timestamp') {
        issues.push({
          pointer: condPointer,
          fieldName: `cond-${idx}-right`,
          stepId: 'meta',
          message: `条件 #${idx + 1} 只有时间类型可以与提交时刻比较。`,
        });
        return;
      }
      serializedConditions.push({
        id: cond.id,
        left: leftField,
        op: cond.op,
        right: { submitTime: true },
        message: cond.message.trim(),
      });
      return;
    }

    if (cond.rightMode === 'field') {
      const rightParamName = uidToApiName.get(cond.rightParamUid);
      const rightType = resolveEditableFieldBaseType(
        cond.rightParamUid,
        cond.rightPropertyId,
        state.parameters,
        targetObj,
        objectsById,
      );
      if (!rightParamName || !rightType) {
        issues.push({
          pointer: condPointer,
          fieldName: `cond-${idx}-right`,
          stepId: 'meta',
          message: `条件 #${idx + 1} 请选择右侧对比的参数或对象属性。`,
        });
        return;
      }
      if (rightType !== leftType) {
        issues.push({
          pointer: condPointer,
          fieldName: `cond-${idx}-right`,
          stepId: 'meta',
          message: `条件 #${idx + 1} 左右两侧数据类型不一致（左侧为${BASE_TYPE_LABELS[leftType]}，右侧为${BASE_TYPE_LABELS[rightType]}）。`,
        });
        return;
      }
      const rightField: ActionField = cond.rightPropertyId
        ? { parameter: rightParamName, property: cond.rightPropertyId }
        : { parameter: rightParamName };
      serializedConditions.push({
        id: cond.id,
        left: leftField,
        op: cond.op,
        right: rightField,
        message: cond.message.trim(),
      });
      return;
    }

    // constant right operand
    const parsedRight = parseTypedScalar(leftType, cond.rightConstantText);
    if (!parsedRight.ok) {
      issues.push({
        pointer: condPointer,
        fieldName: `cond-${idx}-right`,
        stepId: 'meta',
        message: `条件 #${idx + 1} 右侧常量：${parsedRight.error}`,
      });
      return;
    }
    serializedConditions.push({
      id: cond.id,
      left: leftField,
      op: cond.op,
      right: { value: parsedRight.value },
      message: cond.message.trim(),
    });
  });

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const draft: ActionDraft = {
    kind: 'actionType',
    ...(options.includeStableId && state.stableId ? { stableId: state.stableId } : {}),
    domainId: state.domainId,
    name: trimmedName,
    apiName: state.apiName.trim(),
    ...(state.description.trim() ? { description: state.description.trim() } : {}),
    ...(state.toolDescription.trim() ? { toolDescription: state.toolDescription.trim() } : {}),
    ...(state.preserved.aliases ? { aliases: state.preserved.aliases } : {}),
    ...(state.preserved.labels ? { labels: state.preserved.labels } : {}),
    ...(state.preserved.status ? { status: state.preserved.status } : {}),
    ...(state.preserved.comparableGroup
      ? { comparableGroup: state.preserved.comparableGroup }
      : {}),
    template: state.template,
    objectType: state.objectType,
    parameters: parametersRecord,
    submitTime: [...state.submitTime],
    conditions: serializedConditions,
    submitRoles: [...state.submitRoles],
    notifyRoles: [...state.notifyRoles],
  };

  return { ok: true, draft };
}

/* ── 试运行：精确计算未发布纯行动对象所需示例属性（与后端 modules/actions/objects.py 一致） ── */

/**
 * 计算一次试运行中每个“已填写且尚未发布的纯行动供数对象参数”所需的确切属性稳定 ID 集合：
 * 1. 目标对象参数：所有 submitTime 属性 + 本次 parameters 中实际传入的写入参数对应属性；
 * 2. 被省略且带有 fromObject 默认值的参数：其来源对象参数对应属性；
 * 3. 所有条件左右两端引用的对象属性；
 * 4. 若该对象类型为按授权范围（dataScope === 'plant'），必含 plantPropertyId。
 */
export function computeTrialRequiredSampleFields(
  doc: SavedActionDraft,
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>,
  providedParameterKeys: ReadonlySet<string>,
  providedObjectKeys: ReadonlySet<string>,
): ReadonlyMap<string, readonly string[]> {
  const neededByParam = new Map<string, Set<string>>();

  const addNeeded = (paramName: string, propId: string | undefined): void => {
    if (!propId || !providedObjectKeys.has(paramName)) {
      return;
    }
    let set = neededByParam.get(paramName);
    if (!set) {
      set = new Set<string>();
      neededByParam.set(paramName, set);
    }
    set.add(propId);
  };

  for (const [paramName, param] of Object.entries(doc.parameters)) {
    if (param.object?.objectType && providedObjectKeys.has(paramName)) {
      if (!neededByParam.has(paramName)) {
        neededByParam.set(paramName, new Set<string>());
      }
      const bundle = objectsById.get(param.object.objectType);
      if (bundle?.document.dataScope === 'plant' && bundle.document.plantPropertyId) {
        addNeeded(paramName, bundle.document.plantPropertyId);
      }
    }

    if (param.target) {
      for (const stPropId of doc.submitTime) {
        addNeeded(paramName, stPropId);
      }
      for (const [otherKey, otherParam] of Object.entries(doc.parameters)) {
        if (otherParam.property && providedParameterKeys.has(otherKey)) {
          addNeeded(paramName, otherParam.property);
        }
      }
    }

    if (!providedParameterKeys.has(paramName) && param.default?.fromObject) {
      addNeeded(param.default.fromObject.parameter, param.default.fromObject.property);
    }
  }

  for (const cond of doc.conditions) {
    if (cond.left.property) {
      addNeeded(cond.left.parameter, cond.left.property);
    }
    if (cond.right && 'parameter' in cond.right && cond.right.property) {
      addNeeded(cond.right.parameter, cond.right.property);
    }
  }

  const ordered = new Map<string, readonly string[]>();
  for (const [paramName, propSet] of neededByParam.entries()) {
    const param = doc.parameters[paramName];
    const objTypeId = param?.object?.objectType;
    const bundle = objTypeId ? objectsById.get(objTypeId) : undefined;
    // 只为未发布且纯行动供数的对象参数返回示例需求集合
    if (!bundle || bundle.isPublished || bundle.document.source?.kind !== 'action') {
      continue;
    }
    const objPropOrder = (bundle.document.properties ?? [])
      .map((p) => p.stableId)
      .filter((id): id is string => Boolean(id && propSet.has(id)));
    const remaining = Array.from(propSet).filter((id) => !objPropOrder.includes(id));
    ordered.set(paramName, [...objPropOrder, ...remaining]);
  }
  return ordered;
}

/* ── 已发布对象查找前提解析（lookupRequires -> constraints 键与提示） ── */

export interface LookupPrerequisiteSpec {
  readonly constraintKey: string;
  readonly label: string;
  readonly propertyId: string;
  readonly targetObjectName: string;
  readonly targetApiName?: string;
  readonly fromObjectTypeId?: string;
}

export function resolveLookupPrerequisites(
  bundle: ResolvedActionObjectBundle | undefined,
): LookupPrerequisiteSpec[] {
  if (!bundle) {
    return [];
  }
  const requires = bundle.publishedLookupRequires ?? bundle.document.lookupRequires;
  if (!requires || requires.length === 0) {
    return [];
  }
  const propMap = getObjectPropertyMap(bundle.document);
  const specs: LookupPrerequisiteSpec[] = [];

  for (const req of requires) {
    const fk = bundle.foreignKeyLinks.get(req.property);
    const prop = propMap.get(req.property);
    const inferredRole = fk?.fromApiName
      ? `${fk.fromApiName.charAt(0).toLowerCase()}${fk.fromApiName.slice(1)}`
      : prop?.apiName ?? req.property;
    const constraintKey = req.role?.trim() || inferredRole;
    const targetObjectName = fk?.fromName || prop?.name || constraintKey;
    specs.push({
      constraintKey,
      label: prop?.name?.trim() || targetObjectName,
      propertyId: req.property,
      targetObjectName,
      targetApiName: fk?.fromApiName,
      fromObjectTypeId: fk?.fromObjectTypeId,
    });
  }

  return specs;
}

/* ── 人类可读展示与错误指针映射 ── */

export function formatActionRolesSummary(
  roles: readonly ActionRole[],
  options?: { readonly isPublicDomain?: boolean },
): string {
  if (!roles || roles.length === 0) {
    return options?.isPublicDomain ? '仅管理员' : '仅本组负责人和管理员';
  }
  return roles.map((r) => ACTION_ROLE_LABELS[r] ?? r).join('、');
}

export function formatNotifyRolesSummary(roles: readonly ActionRole[]): string {
  if (!roles || roles.length === 0) {
    return '不发送站内通知';
  }
  return roles.map((r) => ACTION_ROLE_LABELS[r] ?? r).join('、');
}

export function formatActionFieldLabel(
  field: ActionField,
  doc: SavedActionDraft,
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>,
): string {
  const param = doc.parameters[field.parameter];
  const paramLabel = param?.name?.trim() || field.parameter;
  if (!field.property) {
    return paramLabel;
  }
  const objTypeId = param?.object?.objectType;
  const refObj = objTypeId ? objectsById.get(objTypeId)?.document : null;
  const prop = getObjectPropertyMap(refObj).get(field.property);
  const propLabel = prop?.name?.trim() || prop?.apiName?.trim() || '未知属性';
  return `${paramLabel}.${propLabel}`;
}

export function formatConditionReadable(
  cond: ActionCondition,
  doc: SavedActionDraft,
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>,
): string {
  const leftText = formatActionFieldLabel(cond.left, doc, objectsById);
  const opText = CONDITION_DISPLAY_OP_LABELS[cond.op] ?? cond.op;
  if (cond.op === 'isNull' || cond.op === 'notNull') {
    return `${leftText}${opText}`;
  }
  const right = cond.right;
  if (!right) {
    return `${leftText} ${opText}`;
  }
  if ('submitTime' in right && right.submitTime) {
    return `${leftText} ${opText} 提交时刻`;
  }
  if ('parameter' in right && typeof right.parameter === 'string') {
    const rightText = formatActionFieldLabel(right, doc, objectsById);
    return `${leftText} ${opText} ${rightText}`;
  }
  if ('values' in right && Array.isArray(right.values)) {
    const formatted = right.values.map((v) => formatScalarDisplay(v)).join('、');
    return `${leftText} ${opText} ${formatted}`;
  }
  if ('value' in right) {
    return `${leftText} ${opText} ${formatScalarDisplay(right.value)}`;
  }
  return `${leftText} ${opText}`;
}

export function formatParameterDefaultSummary(
  param: ActionParameter,
  doc: SavedActionDraft,
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>,
): string {
  if (!param.default) {
    return '—';
  }
  if (param.default.fromObject) {
    return `取自 ${formatActionFieldLabel(param.default.fromObject, doc, objectsById)}`;
  }
  if ('value' in param.default && param.default.value !== undefined) {
    return formatScalarDisplay(param.default.value);
  }
  return '—';
}

export function buildEffectPreviewSummary(
  state: ActionEditorState,
  targetObj: ObjectDraft | null | undefined,
): string {
  const targetName = targetObj?.name?.trim() || targetObj?.apiName?.trim() || '目标对象';
  const propMap = getObjectPropertyMap(targetObj);
  const writtenNames: string[] = [];

  for (const param of state.parameters) {
    if (param.kind === 'target') {
      continue;
    }
    const propName = param.propertyId
      ? propMap.get(param.propertyId)?.name?.trim() || param.name.trim()
      : param.name.trim();
    if (propName) {
      writtenNames.push(propName);
    }
  }
  for (const stPropId of state.submitTime) {
    const propName = propMap.get(stPropId)?.name?.trim() || propMap.get(stPropId)?.apiName?.trim();
    if (propName) {
      writtenNames.push(`${propName}（提交时刻）`);
    }
  }

  const prefix = state.template === 'createObject' ? `新建一条${targetName}` : `修改${targetName}`;
  if (writtenNames.length === 0) {
    return prefix;
  }
  return `${prefix}，写入${writtenNames.join('、')}`;
}

export interface ActionPointerTarget {
  readonly label: string;
  readonly fieldName: string;
  readonly stepId: 'template' | 'target' | 'meta' | 'confirm';
  readonly conditionIndex: number | null;
  readonly paramApiName: string | null;
}

/** 将后端 JSON Pointer 映射为可读中文名称、表单聚焦名与向导步骤。 */
export function mapActionPointerToTarget(pointer: string): ActionPointerTarget {
  const segments = pointer
    .trim()
    .replace(/^\//, '')
    .split('/')
    .filter(Boolean)
    .map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'));

  const head = segments[0] ?? '';
  if (head === 'name') {
    return { label: '行动名称', fieldName: 'name', stepId: 'meta', conditionIndex: null, paramApiName: null };
  }
  if (head === 'apiName') {
    return { label: 'API 名', fieldName: 'apiName', stepId: 'meta', conditionIndex: null, paramApiName: null };
  }
  if (head === 'description') {
    return { label: '业务说明', fieldName: 'description', stepId: 'meta', conditionIndex: null, paramApiName: null };
  }
  if (head === 'toolDescription') {
    return { label: 'Agent 工具说明', fieldName: 'toolDescription', stepId: 'meta', conditionIndex: null, paramApiName: null };
  }
  if (head === 'submitRoles') {
    return { label: '可提交角色', fieldName: 'submitRoles', stepId: 'meta', conditionIndex: null, paramApiName: null };
  }
  if (head === 'notifyRoles') {
    return { label: '通知角色', fieldName: 'notifyRoles', stepId: 'meta', conditionIndex: null, paramApiName: null };
  }
  if (head === 'template') {
    return { label: '行动模板', fieldName: 'template', stepId: 'template', conditionIndex: null, paramApiName: null };
  }
  if (head === 'objectType') {
    return { label: '目标对象类型', fieldName: 'objectType', stepId: 'target', conditionIndex: null, paramApiName: null };
  }
  if (head === 'parameters') {
    const paramName = segments[1] ?? null;
    return {
      label: paramName ? `参数 ${paramName}` : '参数配置',
      fieldName: paramName ? `param-api-${paramName}` : 'parameters',
      stepId: 'target',
      conditionIndex: null,
      paramApiName: paramName,
    };
  }
  if (head === 'submitTime') {
    return { label: '提交时刻属性', fieldName: 'parameters', stepId: 'target', conditionIndex: null, paramApiName: null };
  }
  if (head === 'conditions') {
    const idx = segments[1] && /^\d+$/.test(segments[1]) ? Number.parseInt(segments[1], 10) : null;
    return {
      label: idx !== null ? `提交条件 #${idx + 1}` : '提交条件',
      fieldName: idx !== null ? `cond-${idx}-left` : 'conditions',
      stepId: 'meta',
      conditionIndex: idx,
      paramApiName: null,
    };
  }
  if (head === 'comparableGroup') {
    return { label: '可比组引用', fieldName: 'comparableGroup', stepId: 'meta', conditionIndex: null, paramApiName: null };
  }
  return { label: '行动配置', fieldName: '', stepId: 'meta', conditionIndex: null, paramApiName: null };
}

/** 结合当前编辑态参数表将 JSON Pointer 映射到实际表单控件 name（解决参数按内部 uid 命名）。 */
export function resolveActionFieldNameForEditor(
  pointer: string,
  parameters: readonly EditableActionParameter[],
): string {
  const mapped = mapActionPointerToTarget(pointer);
  if (mapped.paramApiName) {
    const matched = parameters.find((p) => p.apiName.trim() === mapped.paramApiName);
    if (matched) {
      const segments = pointer
        .trim()
        .replace(/^\//, '')
        .split('/')
        .filter(Boolean);
      const sub = segments[2] ?? '';
      if (sub === 'default') {
        return `param-${matched.uid}-default`;
      }
      if (sub === 'name') {
        return `param-${matched.uid}-name`;
      }
      return `param-${matched.uid}-apiName`;
    }
  }
  return mapped.fieldName;
}

/** 根据已解析的 parameters 映射值构建对象参数键集合，用于试运行提交前核验。 */
export function collectProvidedParameterKeys(
  values: ActionValues,
  doc: SavedActionDraft,
): { providedParams: Set<string>; providedObjects: Set<string> } {
  const providedParams = new Set<string>();
  const providedObjects = new Set<string>();
  for (const [key, val] of Object.entries(values)) {
    providedParams.add(key);
    if (val !== null && doc.parameters[key]?.object?.objectType) {
      providedObjects.add(key);
    }
  }
  return { providedParams, providedObjects };
}
