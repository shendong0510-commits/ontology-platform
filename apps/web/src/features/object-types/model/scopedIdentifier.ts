// 按授权范围和业务日声明编号末段的纯逻辑模型：资格校验、ASCII 标点判定、整项比对与无技术标识摘要。
import type { ObjectDraft, PropertyDraft } from '../../../shared/api/definitions';
import type {
  EditableObjectDraft,
  EditableProperty,
  PropertyRoleEligibility,
} from './draftModel';

const SCOPE_LABELS: Record<'plant' | 'domain', string> = {
  plant: '按授权范围',
  domain: '组内共享',
};

function resolvePlantPropertyInDraft(
  draft: Pick<EditableObjectDraft, 'plantProperty' | 'properties'>,
): EditableProperty | null {
  const ref = draft.plantProperty;
  if (!ref) {
    return null;
  }
  if (ref.rowKey) {
    return draft.properties.find((prop) => prop.rowKey === ref.rowKey) ?? null;
  }
  if (ref.fallbackStableId) {
    return draft.properties.find((prop) => prop.stableId === ref.fallbackStableId) ?? null;
  }
  return null;
}

export type EditableScopedIdentifier = NonNullable<ObjectDraft['scopedIdentifier']>;

export interface ScopedIdentifierValidation {
  readonly valid: boolean;
  readonly dataScopeError: string | null;
  readonly plantPropertyError: string | null;
  readonly codeError: string | null;
  readonly businessDateError: string | null;
  readonly separatorError: string | null;
  readonly allErrors: readonly string[];
}

export interface ScopedIdentifierPropertyLike {
  readonly stableId?: string;
  readonly name?: string;
  readonly apiName?: string;
  readonly status?: PropertyDraft['status'];
  readonly baseType?: PropertyDraft['baseType'] | '';
  readonly role?: PropertyDraft['role'] | '';
  readonly filterable?: boolean;
  readonly sensitive?: boolean;
}

/** 深拷贝编号末段声明，原样保留字面分隔符，不裁剪空白或改写内容。 */
export function cloneScopedIdentifier(
  value:
    | {
        readonly code: string;
        readonly businessDate: string;
        readonly separator: string;
      }
    | undefined
    | null,
): EditableScopedIdentifier | undefined {
  if (!value) {
    return undefined;
  }
  return {
    code: value.code,
    businessDate: value.businessDate,
    separator: value.separator,
  };
}

/** 按整项严格比较两份编号末段声明是否完全一致。 */
export function areScopedIdentifiersEqual(
  left: EditableScopedIdentifier | undefined | null,
  right: EditableScopedIdentifier | undefined | null,
): boolean {
  if (!left && !right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return (
    left.code === right.code &&
    left.businessDate === right.businessDate &&
    left.separator === right.separator
  );
}

/** 判断字段键是否为编号末段或其子字段。 */
export function isScopedIdentifierPointerField(field: string): boolean {
  return (
    field === 'scopedIdentifier' ||
    field === 'scopedIdentifier/code' ||
    field === 'scopedIdentifier/businessDate' ||
    field === 'scopedIdentifier/separator'
  );
}

/**
 * 判定字面分隔符是否为单个可见 ASCII 标点字符（0x21-0x2F, 0x3A-0x40, 0x5B-0x60, 0x7B-0x7E）。
 * 排除空白、字母、数字、控制字符及全角/非 ASCII 标点，且不做裁剪或大小写折叠。
 */
export function isVisibleAsciiPunctuation(value: string): boolean {
  if (value.length !== 1) {
    return false;
  }
  const code = value.charCodeAt(0);
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

/** 校验字面分隔符输入：必须恰好为一个可见 ASCII 标点。 */
export function validateScopedIdentifierSeparator(separator: string): string | null {
  if (separator.length === 0) {
    return '请输入分隔符。';
  }
  if (!isVisibleAsciiPunctuation(separator)) {
    return '请输入一个半角标点，如 - 或 /';
  }
  return null;
}

/** 判断属性是否已显式开启可筛选：业务日与范围属性仅 filterable === true 可用于编号末段。 */
export function isPropertyEffectivelyFilterable(
  prop: Pick<ScopedIdentifierPropertyLike, 'filterable'>,
): boolean {
  return prop.filterable === true;
}

/** 校验当前对象的数据范围与范围属性是否满足编号末段声明的前提。 */
export function getScopedPlantDependencyStatus(
  draft: Pick<
    EditableObjectDraft,
    'dataScope' | 'plantProperty' | 'properties' | 'sourceKind' | 'tableSource'
  >,
): {
  readonly dataScopeError: string | null;
  readonly plantPropertyError: string | null;
  readonly plantProperty: EditableProperty | null;
  readonly plantStableId: string | null;
} {
  if (draft.dataScope !== 'plant') {
    const currentScopeText = draft.dataScope ? SCOPE_LABELS[draft.dataScope] : '未设置';
    return {
      dataScopeError: `当前数据范围为“${currentScopeText}”，须设为“${SCOPE_LABELS.plant}”才能使用编号末段。`,
      plantPropertyError: null,
      plantProperty: null,
      plantStableId: null,
    };
  }

  const plantProp = resolvePlantPropertyInDraft(draft);
  if (!plantProp) {
    return {
      dataScopeError: null,
      plantPropertyError: '请先在来源与数据范围中指定范围属性。',
      plantProperty: null,
      plantStableId: null,
    };
  }

  const stableId = plantProp.stableId?.trim() || null;
  if (!stableId) {
    return {
      dataScopeError: null,
      plantPropertyError: '范围属性尚未保存，请先保存草稿后再应用。',
      plantProperty: plantProp,
      plantStableId: null,
    };
  }
  if (plantProp.status === 'deprecated') {
    return {
      dataScopeError: null,
      plantPropertyError: '范围属性已停用，请先改选有效属性。',
      plantProperty: plantProp,
      plantStableId: stableId,
    };
  }
  if (plantProp.sensitive) {
    return {
      dataScopeError: null,
      plantPropertyError: '范围属性不能标为敏感。',
      plantProperty: plantProp,
      plantStableId: stableId,
    };
  }
  if (
    draft.sourceKind === 'table' &&
    (plantProp.sourceKind !== 'column' ||
      !plantProp.columnBinding ||
      (draft.tableSource && plantProp.columnBinding.tableId !== draft.tableSource.main.tableId))
  ) {
    return {
      dataScopeError: null,
      plantPropertyError: '由数据表供数时，范围属性必须来自主表的列。',
      plantProperty: plantProp,
      plantStableId: stableId,
    };
  }
  if (plantProp.baseType !== 'string') {
    return {
      dataScopeError: null,
      plantPropertyError: '使用编号末段时，范围属性须为文本类型。',
      plantProperty: plantProp,
      plantStableId: stableId,
    };
  }
  if (!isPropertyEffectivelyFilterable(plantProp)) {
    return {
      dataScopeError: null,
      plantPropertyError: '范围属性须允许筛选。',
      plantProperty: plantProp,
      plantStableId: stableId,
    };
  }

  return {
    dataScopeError: null,
    plantPropertyError: null,
    plantProperty: plantProp,
    plantStableId: stableId,
  };
}

/** 校验单个属性是否可作为编号末段的“编号属性”：已保存、有效、非敏感、文本、角色为编号，且不与范围属性相同。 */
export function getScopedCodePropertyEligibility(
  prop: Pick<
    EditableProperty,
    'stableId' | 'status' | 'sensitive' | 'baseType' | 'role'
  >,
  plantStableId?: string | null,
): PropertyRoleEligibility {
  const stableId = prop.stableId?.trim() || '';
  if (!stableId) {
    return { eligible: false, reason: '该属性尚未保存，保存草稿后可选。' };
  }
  if (prop.status === 'deprecated') {
    return { eligible: false, reason: '已停用属性不可用作编号属性。' };
  }
  if (prop.sensitive) {
    return { eligible: false, reason: '敏感属性不可用作编号属性。' };
  }
  if (prop.baseType !== 'string') {
    return { eligible: false, reason: '编号属性须为文本类型。' };
  }
  if (prop.role !== 'code') {
    return { eligible: false, reason: '编号属性的语义角色须设为“编号”。' };
  }
  if (plantStableId && stableId === plantStableId) {
    return { eligible: false, reason: '编号属性不能与范围属性相同。' };
  }
  return { eligible: true, reason: null };
}

/** 校验单个属性是否可作为编号末段的“业务日属性”：已保存、有效、非敏感、日期、可筛选，且与范围属性、编号属性互异。 */
export function getScopedBusinessDatePropertyEligibility(
  prop: Pick<
    EditableProperty,
    'stableId' | 'status' | 'sensitive' | 'baseType' | 'filterable'
  >,
  plantStableId?: string | null,
  codeStableId?: string | null,
): PropertyRoleEligibility {
  const stableId = prop.stableId?.trim() || '';
  if (!stableId) {
    return { eligible: false, reason: '该属性尚未保存，保存草稿后可选。' };
  }
  if (prop.status === 'deprecated') {
    return { eligible: false, reason: '已停用属性不可用作业务日属性。' };
  }
  if (prop.sensitive) {
    return { eligible: false, reason: '敏感属性不可用作业务日属性。' };
  }
  if (prop.baseType !== 'date') {
    return { eligible: false, reason: '业务日属性须为日期类型。' };
  }
  if (!isPropertyEffectivelyFilterable(prop)) {
    return { eligible: false, reason: '业务日属性须允许筛选。' };
  }
  if (plantStableId && stableId === plantStableId) {
    return { eligible: false, reason: '业务日属性不能与范围属性相同。' };
  }
  if (codeStableId && stableId === codeStableId) {
    return { eligible: false, reason: '业务日属性不能与编号属性相同。' };
  }
  return { eligible: true, reason: null };
}

/** 校验一份待应用或已保存的编号末段声明在当前草稿下的完整性与依赖有效性。 */
export function validateScopedIdentifierCandidate(
  draft: Pick<
    EditableObjectDraft,
    'dataScope' | 'plantProperty' | 'properties' | 'sourceKind' | 'tableSource'
  >,
  candidate: {
    readonly code: string;
    readonly businessDate: string;
    readonly separator: string;
  },
): ScopedIdentifierValidation {
  const plantDep = getScopedPlantDependencyStatus(draft);
  const propByStableId = new Map<string, EditableProperty>();
  for (const prop of draft.properties) {
    const id = prop.stableId?.trim();
    if (id) {
      propByStableId.set(id, prop);
    }
  }

  let codeError: string | null = null;
  if (!candidate.code) {
    codeError = '请选择编号属性。';
  } else {
    const codeProp = propByStableId.get(candidate.code);
    if (!codeProp) {
      codeError = '原编号属性已不存在于当前对象，请改选其他属性或移除声明。';
    } else {
      const check = getScopedCodePropertyEligibility(codeProp, plantDep.plantStableId);
      if (!check.eligible) {
        codeError = check.reason;
      }
    }
  }

  let businessDateError: string | null = null;
  if (!candidate.businessDate) {
    businessDateError = '请选择业务日属性。';
  } else if (candidate.code && candidate.businessDate === candidate.code) {
    businessDateError = '业务日属性不能与编号属性相同。';
  } else {
    const dateProp = propByStableId.get(candidate.businessDate);
    if (!dateProp) {
      businessDateError = '原业务日属性已不存在于当前对象，请改选其他属性或移除声明。';
    } else {
      const check = getScopedBusinessDatePropertyEligibility(
        dateProp,
        plantDep.plantStableId,
        candidate.code || null,
      );
      if (!check.eligible) {
        businessDateError = check.reason;
      }
    }
  }

  const separatorError = validateScopedIdentifierSeparator(candidate.separator);

  const allErrors = [
    plantDep.dataScopeError,
    plantDep.plantPropertyError,
    codeError,
    businessDateError,
    separatorError,
  ].filter((msg): msg is string => Boolean(msg));

  return {
    valid: allErrors.length === 0,
    dataScopeError: plantDep.dataScopeError,
    plantPropertyError: plantDep.plantPropertyError,
    codeError,
    businessDateError,
    separatorError,
    allErrors,
  };
}

export interface ScopedPropertyDisplayIndex {
  readonly get: (
    stableId: string | undefined | null,
    options?: { readonly missingLabel?: string; readonly forcePositionSuffix?: boolean },
  ) => string;
}

/** 单次遍历建立属性显示名与位置索引（同名按位置消歧），供选项列表、摘要与冲突对照复用。 */
export function createScopedPropertyDisplayIndex(
  properties: readonly ScopedIdentifierPropertyLike[] | undefined,
): ScopedPropertyDisplayIndex {
  const list = properties ?? [];
  const counts = new Map<string, number>();
  const entryByStableId = new Map<string, { readonly base: string; readonly index: number }>();
  for (let i = 0; i < list.length; i += 1) {
    const prop = list[i];
    if (!prop) {
      continue;
    }
    const base = prop.name?.trim() || '未命名属性';
    counts.set(base, (counts.get(base) ?? 0) + 1);
    const id = prop.stableId?.trim();
    if (id && !entryByStableId.has(id)) {
      entryByStableId.set(id, { base, index: i });
    }
  }
  return {
    get(stableId, options) {
      const normalized = stableId?.trim();
      if (!normalized) {
        return '未设置';
      }
      const entry = entryByStableId.get(normalized);
      if (!entry) {
        return options?.missingLabel ?? '未匹配属性';
      }
      if (options?.forcePositionSuffix || (counts.get(entry.base) ?? 0) > 1) {
        return `${entry.base}（第 ${entry.index + 1} 项）`;
      }
      return entry.base;
    },
  };
}

/** 仅按业务显示名称（同名时按位置消歧）解析属性标签，避免暴露技术名或稳定标识。 */
export function resolveScopedPropertyDisplayName(
  properties: readonly ScopedIdentifierPropertyLike[] | undefined,
  stableId: string | undefined | null,
  options?: { readonly missingLabel?: string; readonly forcePositionSuffix?: boolean },
): string {
  return createScopedPropertyDisplayIndex(properties).get(stableId, options);
}

/** 判断属性是否因停用、敏感、类型或筛选设置而在编号末段声明中失效，返回简短中文状态标签。 */
function describeReferencedPropIssue(
  prop: ScopedIdentifierPropertyLike | undefined,
  kind: 'code' | 'businessDate' | 'plant',
): string | null {
  if (!prop) {
    return '已移除';
  }
  if (prop.status === 'deprecated') {
    return '已停用';
  }
  if (prop.sensitive) {
    return '已标敏感';
  }
  if (kind === 'code') {
    if (prop.baseType && prop.baseType !== 'string') {
      return '非文本';
    }
    if (prop.role !== 'code') {
      return '非编号角色';
    }
    return null;
  }
  if (kind === 'businessDate') {
    if (prop.baseType && prop.baseType !== 'date') {
      return '非日期';
    }
    if (!isPropertyEffectivelyFilterable(prop)) {
      return '不可筛选';
    }
    return null;
  }
  if (prop.baseType && prop.baseType !== 'string') {
    return '非文本';
  }
  if (!isPropertyEffectivelyFilterable(prop)) {
    return '不可筛选';
  }
  return null;
}

/** 构造用于冲突对照和只读摘要的整项编号末段可读文案，含范围依赖与引用状态，无技术标识和原始 JSON。 */
export function formatScopedIdentifierConflictSummary(params: {
  readonly scopedIdentifier: EditableScopedIdentifier | undefined;
  readonly dataScope: ObjectDraft['dataScope'] | '' | undefined;
  readonly plantPropertyId: string | undefined;
  readonly properties: readonly ScopedIdentifierPropertyLike[] | undefined;
  readonly forcePositionSuffix?: boolean;
}): string {
  const { scopedIdentifier, dataScope, plantPropertyId, properties, forcePositionSuffix } = params;
  if (!scopedIdentifier) {
    return '未设置';
  }
  const list = properties ?? [];
  const displayIndex = createScopedPropertyDisplayIndex(list);
  const byId = new Map<string, ScopedIdentifierPropertyLike>();
  for (const prop of list) {
    if (prop.stableId) {
      byId.set(prop.stableId, prop);
    }
  }

  const codeProp = byId.get(scopedIdentifier.code);
  const dateProp = byId.get(scopedIdentifier.businessDate);
  const codeBase = displayIndex.get(scopedIdentifier.code, {
    missingLabel: '已移除属性',
    forcePositionSuffix,
  });
  const dateBase = displayIndex.get(scopedIdentifier.businessDate, {
    missingLabel: '已移除属性',
    forcePositionSuffix,
  });
  const codeIssue = describeReferencedPropIssue(codeProp, 'code');
  const dateIssue = describeReferencedPropIssue(dateProp, 'businessDate');
  const codeText = codeIssue && codeProp ? `${codeBase}（${codeIssue}）` : codeBase;
  const dateText = dateIssue && dateProp ? `${dateBase}（${dateIssue}）` : dateBase;

  let scopeText: string;
  if (dataScope !== 'plant') {
    const scopeName = dataScope ? SCOPE_LABELS[dataScope] : '未设置';
    scopeText = `数据范围：${scopeName}（不适用）`;
  } else if (!plantPropertyId) {
    scopeText = '范围属性：未设置';
  } else {
    const plantProp = byId.get(plantPropertyId);
    const plantBase = displayIndex.get(plantPropertyId, {
      missingLabel: '已移除属性',
      forcePositionSuffix,
    });
    const plantIssue = describeReferencedPropIssue(plantProp, 'plant');
    scopeText =
      plantIssue && plantProp
        ? `范围属性：${plantBase}（${plantIssue}）`
        : `范围属性：${plantBase}`;
  }

  return `编号：${codeText}；业务日：${dateText}；分隔符：${scopedIdentifier.separator}（${scopeText}）`;
}
