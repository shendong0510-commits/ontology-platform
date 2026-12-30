// 可复用定义与标签分组纯逻辑：主标签分段、约束规范化与校验、共享属性 7 项继承与解除、接口属性兼容性判定及错误指针映射。
import type {
  AllowedValues,
  DefinitionHit,
  DefinitionLabels,
  DefinitionStatus,
  DefinitionVisibility,
  InterfaceDraft,
  InterfaceProperty,
  PropertyBaseType,
  PropertyConstraints,
  PropertyRole,
  ReusableDetail,
  ReusableDraft,
  ReusableKind,
  ReusableManual,
  SearchableDefinitionKind,
  SharedPropertyDraft,
  ValueRange,
  ValueTypeDraft,
} from '../api/reusable';

export const UNGROUPED_LABEL = '未标记';
export const ALL_LABELS_FILTER = '__all__';
export const UNGROUPED_FILTER = '__ungrouped__';

export const REUSABLE_KIND_LABELS: Record<ReusableKind, string> = {
  interface: '接口',
  sharedProperty: '共享属性',
  valueType: '值类型',
};

export const DEFINITION_KIND_LABELS: Record<SearchableDefinitionKind, string> = {
  objectType: '对象类型',
  linkType: '链接类型',
  interface: '接口',
  sharedProperty: '共享属性',
  valueType: '值类型',
  function: '函数',
  query: '查询',
  actionType: '行动类型',
};

export const REUSABLE_STATUS_LABELS: Record<DefinitionStatus, string> = {
  trial: '试用',
  active: '正式',
  deprecated: '停用',
};

export const REUSABLE_VISIBILITY_LABELS: Record<DefinitionVisibility, string> = {
  prominent: '重点',
  normal: '普通',
  hidden: '隐藏',
};

export const REUSABLE_BASE_TYPE_LABELS: Record<PropertyBaseType, string> = {
  string: '文本',
  integer: '整数',
  decimal: '小数',
  boolean: '是/否',
  date: '日期',
  timestamp: '时间',
};

export const REUSABLE_ROLE_LABELS: Record<PropertyRole, string> = {
  code: '编号',
  name: '名称',
  status: '状态',
  plannedTime: '计划时间',
  actualTime: '实际时间',
  deadline: '截止时间',
  quantity: '数量',
  amount: '金额',
};

/** 共享属性锁定的 7 项继承设置说明。 */
export const SHARED_INHERITED_FIELDS_TEXT =
  '名称、说明、数据类型、值类型、固定单位、语义角色、显示格式';

export const TOP_API_NAME_PATTERN = /^[A-Z][A-Za-z0-9]{0,63}$/;
export const MEMBER_API_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,63}$/;

/** 校验可复用定义顶层 API 名（大驼峰 ASCII，最长 64）。 */
export function validateReusableApiNameFormat(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > 64) {
    return 'API 名不能超过 64 个字符。';
  }
  if (!TOP_API_NAME_PATTERN.test(trimmed)) {
    return '须以大写英文字母开头，仅含英文字母和数字。';
  }
  return null;
}

/** 校验接口属性 API 名（小驼峰 ASCII，最长 64）。 */
export function validateInterfacePropertyApiName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > 64) {
    return '属性 API 名不能超过 64 个字符。';
  }
  if (!MEMBER_API_NAME_PATTERN.test(trimmed)) {
    return '须以小写英文字母开头，仅含英文字母和数字。';
  }
  return null;
}

/**
 * 由共享属性的大驼峰 API 名生成不与已有属性冲突的小驼峰默认值（仅在新增且本地 API 名为空时调用）。
 * 非法或非 ASCII 输入返回空字符串。
 */
export function suggestLocalPropertyApiNameFromShared(
  sharedApiName: string | undefined,
  existingApiNames: readonly string[],
): string {
  const raw = sharedApiName?.trim() ?? '';
  if (!raw || !/^[A-Za-z][A-Za-z0-9]*$/.test(raw)) {
    return '';
  }

  let base: string;
  if (/^[A-Z0-9]+$/.test(raw)) {
    base = raw.toLowerCase();
  } else {
    const acronymPrefix = /^([A-Z]+)([A-Z][a-z].*)$/.exec(raw);
    if (acronymPrefix && acronymPrefix[1] && acronymPrefix[2]) {
      base = `${acronymPrefix[1].toLowerCase()}${acronymPrefix[2]}`;
    } else {
      base = `${raw.charAt(0).toLowerCase()}${raw.slice(1)}`;
    }
  }

  base = base.slice(0, 64);
  if (!MEMBER_API_NAME_PATTERN.test(base)) {
    return '';
  }

  const usedLower = new Set<string>();
  for (const name of existingApiNames) {
    const trimmed = name.trim().toLowerCase();
    if (trimmed) {
      usedLower.add(trimmed);
    }
  }

  if (!usedLower.has(base.toLowerCase())) {
    return base;
  }

  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const suffixText = String(suffix);
    const candidate = `${base.slice(0, Math.max(1, 64 - suffixText.length))}${suffixText}`;
    if (MEMBER_API_NAME_PATTERN.test(candidate) && !usedLower.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return '';
}

/** 规范化主标签与辅助标签；均为空时返回 undefined。 */
export function normalizeDefinitionLabels(
  labels: DefinitionLabels | null | undefined,
): DefinitionLabels | undefined {
  if (!labels) {
    return undefined;
  }
  const primary = labels.primary?.trim() || '';
  const seen = new Set<string>();
  if (primary) {
    seen.add(primary);
  }
  const others: string[] = [];
  for (const raw of labels.others ?? []) {
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      others.push(trimmed);
    }
  }
  if (!primary && others.length === 0) {
    return undefined;
  }
  return {
    ...(primary ? { primary } : {}),
    ...(others.length > 0 ? { others } : {}),
  };
}

/** 将标签筛选下拉值转换为接口 query 的 label 参数（null 表示不筛选，"" 表示仅未分组）。 */
export function labelFilterValueToApiParam(filterValue: string): string | null {
  if (!filterValue || filterValue === ALL_LABELS_FILTER) {
    return null;
  }
  if (filterValue === UNGROUPED_FILTER) {
    return '';
  }
  return filterValue;
}

export interface PrimaryLabelGroup<T> {
  readonly groupKey: string;
  readonly groupLabel: string;
  readonly items: readonly T[];
}

/** 按主标签分段：有主标签的分组按首次出现顺序排列，未填主标签归入“未分组”置底。 */
export function groupItemsByPrimaryLabel<T>(
  items: readonly T[],
  getPrimary: (item: T) => string | undefined,
): PrimaryLabelGroup<T>[] {
  const map = new Map<string, T[]>();
  const ungrouped: T[] = [];

  for (const item of items) {
    const primary = getPrimary(item)?.trim() || '';
    if (!primary) {
      ungrouped.push(item);
      continue;
    }
    const bucket = map.get(primary);
    if (bucket) {
      bucket.push(item);
    } else {
      map.set(primary, [item]);
    }
  }

  const groups: PrimaryLabelGroup<T>[] = [];
  for (const [label, groupItems] of map.entries()) {
    groups.push({ groupKey: `label:${label}`, groupLabel: label, items: groupItems });
  }
  if (ungrouped.length > 0) {
    groups.push({ groupKey: 'label:__ungrouped__', groupLabel: UNGROUPED_LABEL, items: ungrouped });
  }
  return groups;
}

/** 从列表条目中收集可见的主/辅助标签去重清单，供筛选下拉使用。 */
export function collectDistinctLabels<T>(
  items: readonly T[],
  getLabels: (item: T) => DefinitionLabels | undefined,
): string[] {
  const set = new Set<string>();
  for (const item of items) {
    const labels = getLabels(item);
    const primary = labels?.primary?.trim();
    if (primary) {
      set.add(primary);
    }
    for (const other of labels?.others ?? []) {
      const trimmed = other.trim();
      if (trimmed) {
        set.add(trimmed);
      }
    }
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
}

/** 规范化可选值列表：保留规范文本与可选显示名，去除全空行。 */
export function normalizeAllowedValues(
  oneOf: AllowedValues | undefined,
): AllowedValues | undefined {
  if (!oneOf || oneOf.length === 0) {
    return undefined;
  }
  const clean: AllowedValues = [];
  for (const entry of oneOf) {
    const value = entry.value.trim();
    if (!value) {
      continue;
    }
    const label = entry.label?.trim();
    clean.push(label ? { value, label } : { value });
  }
  return clean.length > 0 ? clean : undefined;
}

/** 规范化范围约束（含端点，全部存字符串）；两侧为空返回 undefined。 */
export function normalizeValueRange(range: ValueRange | undefined): ValueRange | undefined {
  if (!range) {
    return undefined;
  }
  const min = range.min?.trim();
  const max = range.max?.trim();
  if (!min && !max) {
    return undefined;
  }
  return {
    ...(min ? { min } : {}),
    ...(max ? { max } : {}),
  };
}

/** 规范化属性本地约束对象；所有子项为空时返回 undefined。 */
export function normalizePropertyConstraints(
  constraints: PropertyConstraints | null | undefined,
  baseType?: PropertyBaseType | '',
): PropertyConstraints | undefined {
  if (!constraints) {
    return undefined;
  }
  const oneOf = normalizeAllowedValues(constraints.oneOf);
  const range = baseType === 'boolean' ? undefined : normalizeValueRange(constraints.range);
  const pattern =
    baseType && baseType !== 'string' ? undefined : constraints.pattern?.trim() || undefined;
  if (!oneOf && !range && !pattern) {
    return undefined;
  }
  return {
    ...(oneOf ? { oneOf } : {}),
    ...(range ? { range } : {}),
    ...(pattern ? { pattern } : {}),
  };
}

/** 校验整值正则基本规范（不得书写首尾锚点 ^ / $，避免多引擎语义偏差）。 */
export function validatePatternConstraint(pattern: string | undefined): string | null {
  const trimmed = pattern?.trim() ?? '';
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('^') || (trimmed.endsWith('$') && !trimmed.endsWith('\\$'))) {
    return '正则默认按整值匹配，请去掉首尾 ^ 和 $ 锚点。';
  }
  if (/\\[dwsb]|\\u[0-9a-fA-F]{4}|\(\?[=!<]/.test(trimmed)) {
    return '暂不支持 \\d/\\w/\\s/\\b、\\u 转义或前后查找，请改用字符集（如 [0-9]）。';
  }
  try {
    // 仅作基础语法检查，最终规则由服务端统一复核
    new RegExp(`^(?:${trimmed})$`, 'u');
  } catch {
    return '正则表达式语法无效，请检查括号或转义符。';
  }
  return null;
}

/** 生成用于列表或摘要展示的简短约束概述。 */
export function formatConstraintsSummary(
  constraints: { oneOf?: AllowedValues; range?: ValueRange; pattern?: string } | undefined,
  scale?: number,
): string {
  const parts: string[] = [];
  if (constraints?.oneOf && constraints.oneOf.length > 0) {
    parts.push(`可选值 ${constraints.oneOf.length} 项`);
  }
  if (constraints?.range && (constraints.range.min || constraints.range.max)) {
    const min = constraints.range.min ?? '无下限';
    const max = constraints.range.max ?? '无上限';
    parts.push(`范围 ${min} ~ ${max}`);
  }
  if (typeof scale === 'number') {
    parts.push(`小数位 ${scale}`);
  }
  if (constraints?.pattern?.trim()) {
    parts.push('正则约束');
  }
  return parts.join(' · ');
}

/** 窄化可复用定义文档为可建模的草稿/正式定义（严格依据 detail.model，不靠断言绕过契约）。 */
export function getModelingReusableDocument(
  detail: ReusableDetail | null | undefined,
): ReusableDraft | null {
  if (!detail || !detail.model) {
    return null;
  }
  const doc = detail.document;
  if (doc.kind === 'valueType' && 'baseType' in doc) {
    return doc;
  }
  if (doc.kind === 'sharedProperty' && 'baseType' in doc) {
    return doc;
  }
  if (doc.kind === 'interface' && 'properties' in doc && Array.isArray(doc.properties)) {
    const first = doc.properties[0];
    if (!first || 'required' in first) {
      return doc as InterfaceDraft;
    }
  }
  return null;
}

export function isValueTypeDraft(doc: ReusableDraft | ReusableManual): doc is ValueTypeDraft {
  return doc.kind === 'valueType' && 'baseType' in doc;
}

export function isSharedPropertyDraft(
  doc: ReusableDraft | ReusableManual,
): doc is SharedPropertyDraft {
  return doc.kind === 'sharedProperty' && 'baseType' in doc;
}

export function isInterfaceDraft(doc: ReusableDraft | ReusableManual): doc is InterfaceDraft {
  if (doc.kind !== 'interface' || !('properties' in doc) || !Array.isArray(doc.properties)) {
    return false;
  }
  const first = doc.properties[0];
  return !first || 'required' in first;
}

/**
 * 将共享属性的 7 项继承设置应用到对象属性草稿：
 * - 覆盖并锁定 name、description、baseType、valueType、unitFixed、role、displayFormat；
 * - 显式清空旧共享有而新共享没有的继承项（含清除 unitFromProperty）；
 * - 原样保留本地项（apiName、stableId、source、constraints、sensitive、搜索筛选开关等）。
 */
export function applySharedPropertyToLocalFields<
  T extends {
    readonly name: string;
    readonly description: string;
    readonly baseType: PropertyBaseType | '';
    readonly sharedProperty?: string;
    readonly valueType?: string;
    readonly unitFixed: string;
    readonly unitFromProperty?: string;
    readonly role: PropertyRole | '';
    readonly displayFormat: string;
    readonly plannedTimeOf?: string;
  },
>(prop: T, sharedId: string, shared: SharedPropertyDraft): T {
  const nextRole: PropertyRole | '' = shared.role ?? '';
  return {
    ...prop,
    sharedProperty: sharedId,
    name: shared.name ?? '',
    description: shared.description ?? '',
    baseType: shared.baseType,
    valueType: shared.valueType ?? undefined,
    unitFixed: shared.unit?.fixed ?? '',
    unitFromProperty: undefined,
    role: nextRole,
    displayFormat: shared.displayFormat ?? '',
    plannedTimeOf: nextRole === 'actualTime' ? prop.plannedTimeOf : undefined,
  };
}

/** 解除属性与共享属性的绑定：去掉 sharedProperty 编号，已继承值保留为可自由编辑的本地设置。 */
export function detachSharedPropertyFromLocalFields<
  T extends { readonly sharedProperty?: string },
>(prop: T): T {
  return {
    ...prop,
    sharedProperty: undefined,
  };
}

export interface InterfacePropertyCandidate {
  readonly stableId?: string;
  readonly name: string;
  readonly apiName: string;
  readonly baseType: PropertyBaseType | '';
  readonly sharedProperty?: string;
  readonly valueType?: string;
  readonly role: PropertyRole | '';
}

export interface InterfaceMatchEvaluation {
  readonly compatible: boolean;
  readonly reason: string | null;
}

/**
 * 核对对象本地属性是否满足接口属性声明要求：
 * - 必须是对象已保存获得 stableId 的属性；
 * - 属性显示名与 API 名允许不同；
 * - 接口属性已指定的 sharedProperty、baseType、valueType、role 均须与本地属性一致。
 */
export function evaluateInterfacePropertyMatch(
  ifaceProp: InterfaceProperty,
  localProp: InterfacePropertyCandidate,
): InterfaceMatchEvaluation {
  if (!localProp.stableId) {
    return {
      compatible: false,
      reason: '该属性尚未保存，请等待自动保存分配编号后再对应。',
    };
  }
  if (ifaceProp.sharedProperty && localProp.sharedProperty !== ifaceProp.sharedProperty) {
    return {
      compatible: false,
      reason: '接口要求使用指定的共享属性，当前属性未绑定该共享属性。',
    };
  }
  if (ifaceProp.baseType && localProp.baseType !== ifaceProp.baseType) {
    const reqType = REUSABLE_BASE_TYPE_LABELS[ifaceProp.baseType] ?? ifaceProp.baseType;
    const curType = localProp.baseType
      ? REUSABLE_BASE_TYPE_LABELS[localProp.baseType] ?? localProp.baseType
      : '未设置';
    return {
      compatible: false,
      reason: `数据类型不匹配（要求 ${reqType}，当前为 ${curType}）。`,
    };
  }
  if (ifaceProp.valueType && localProp.valueType !== ifaceProp.valueType) {
    return {
      compatible: false,
      reason: '值类型不一致，请先将本地属性设为接口要求的值类型。',
    };
  }
  if (ifaceProp.role && localProp.role !== ifaceProp.role) {
    const reqRole = REUSABLE_ROLE_LABELS[ifaceProp.role] ?? ifaceProp.role;
    const curRole = localProp.role
      ? REUSABLE_ROLE_LABELS[localProp.role] ?? localProp.role
      : '未设置';
    return {
      compatible: false,
      reason: `语义角色不匹配（要求 ${reqRole}，当前为 ${curRole}）。`,
    };
  }
  return { compatible: true, reason: null };
}

/** 根据跨定义命中项生成目标路由与定位参数（保留当前域与改动单由调用方 buildPathWithDomain 补齐）。 */
export function buildDefinitionTargetPath(hit: Pick<DefinitionHit, 'kind' | 'id'>): string {
  const encodedId = encodeURIComponent(hit.id);
  if (hit.kind === 'objectType') {
    return `/object-types?select=${encodedId}`;
  }
  if (hit.kind === 'linkType') {
    return `/link-types?select=${encodedId}`;
  }
  if (hit.kind === 'actionType') {
    return `/action-types?select=${encodedId}`;
  }
  if (hit.kind === 'function' || hit.kind === 'query') {
    return `/rules?select=${encodedId}`;
  }
  return `/reusable?kind=${encodeURIComponent(hit.kind)}&select=${encodedId}`;
}

/** 将服务端可复用定义 JSON Pointer 映射为可读字段名与 DOM 定位名。 */
export function mapReusablePointerToField(pointer: string): {
  fieldName: string;
  label: string;
  propertyIndex: number | null;
} {
  const normalized = pointer.trim();
  const segments = normalized
    .replace(/^\//, '')
    .split('/')
    .map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'));

  if (segments[0] === 'properties' && segments[1] && /^\d+$/.test(segments[1])) {
    const idx = Number.parseInt(segments[1], 10);
    const sub = segments[2] ?? '';
    return {
      fieldName: sub ? `ifaceProp-${idx}-${sub}` : `ifaceProp-${idx}-name`,
      label: `接口属性 #${idx + 1}`,
      propertyIndex: idx,
    };
  }

  switch (segments[0]) {
    case 'name':
      return { fieldName: 'name', label: '名称', propertyIndex: null };
    case 'apiName':
      return { fieldName: 'apiName', label: 'API 名', propertyIndex: null };
    case 'description':
      return { fieldName: 'description', label: '说明', propertyIndex: null };
    case 'baseType':
      return { fieldName: 'baseType', label: '数据类型', propertyIndex: null };
    case 'namespace':
      return { fieldName: 'namespace', label: '命名空间', propertyIndex: null };
    case 'oneOf':
      return { fieldName: 'oneOf', label: '可选值', propertyIndex: null };
    case 'range':
      return { fieldName: 'rangeMin', label: '范围', propertyIndex: null };
    case 'pattern':
      return { fieldName: 'pattern', label: '正则', propertyIndex: null };
    case 'scale':
      return { fieldName: 'scale', label: '小数位', propertyIndex: null };
    case 'valueType':
      return { fieldName: 'valueType', label: '值类型', propertyIndex: null };
    case 'unit':
      return { fieldName: 'unitFixed', label: '固定单位', propertyIndex: null };
    case 'role':
      return { fieldName: 'role', label: '语义角色', propertyIndex: null };
    case 'displayFormat':
      return { fieldName: 'displayFormat', label: '显示格式', propertyIndex: null };
    case 'labels':
      return { fieldName: 'primaryLabel', label: '标签', propertyIndex: null };
    case 'aliases':
      return { fieldName: 'aliases', label: '别名', propertyIndex: null };
    case 'visibility':
      return { fieldName: 'visibility', label: '可见性', propertyIndex: null };
    default:
      return { fieldName: '', label: '定义字段', propertyIndex: null };
  }
}
