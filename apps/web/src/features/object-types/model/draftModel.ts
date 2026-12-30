// 对象类型与属性草稿纯逻辑模型：管理前端稳定行键、序列化、API 名规则校验、后端问题锚定与过时过滤，以及 412 冲突差异生成。
import type {
  ColumnBinding,
  DefinitionDetail,
  DefinitionLabels,
  DefinitionStatus,
  DefinitionSummary,
  DefinitionVisibility,
  Deprecation,
  DraftFinding,
  ExtensionBinding,
  InterfaceMapping,
  ObjectDraft,
  PropertyConstraints,
  PropertyDraft,
  SavedPropertyDraft,
  TableBinding,
  TableSource,
} from '../../../shared/api/definitions';
import {
  formatConstraintsSummary,
  normalizeDefinitionLabels,
  normalizePropertyConstraints,
  UNGROUPED_LABEL,
} from '../../../shared/reusable';
import {
  cloneDeprecation,
  formatDeprecationSummaryForDiff,
} from './deprecation';
import {
  areScopedIdentifiersEqual,
  cloneScopedIdentifier,
  type EditableScopedIdentifier,
  formatScopedIdentifierConflictSummary,
} from './scopedIdentifier';

export type { EditableScopedIdentifier };

export interface ConflictFieldDiff {
  readonly field: string;
  readonly label: string;
  readonly kind: 'added' | 'removed' | 'changed';
  readonly latestValue: string;
  readonly localValue: string;
}

export interface ConflictDiffEntry {
  readonly id: string;
  readonly category: string;
  readonly name: string;
  readonly kind: 'added' | 'removed' | 'changed';
  readonly fields: readonly ConflictFieldDiff[];
}

export type PropertyBaseType = NonNullable<PropertyDraft['baseType']>;
export type PropertyRole = NonNullable<PropertyDraft['role']>;
export type ObjectDataScope = NonNullable<ObjectDraft['dataScope']>;

export interface PropertyRef {
  /** 指向前端属性行的永久稳定键。 */
  readonly rowKey: string | null;
  /** 当后端文档指向尚未出现在当前属性列表中的稳定 ID 时予以保留，防止无意丢失。 */
  readonly fallbackStableId: string | null;
}

export interface EditableLookupRequirement {
  /** 本对象类型已保存的外键属性稳定 ID。 */
  readonly property: string;
  /** 可选自定义小驼峰角色名；留空时按目标类型 API 名首字母小写推断。 */
  readonly role?: string;
}

export interface EditableProperty {
  /** 前端永久稳定行键，不随改名、换序或服务端新分配 stableId 变更，用作 React key。 */
  readonly rowKey: string;
  /** 服务端分配的属性稳定 ID；新增属性首次落库前为 undefined。 */
  readonly stableId?: string;
  /** 服务端返回的属性状态；新增属性首次落库前为 undefined。 */
  readonly status?: DefinitionStatus;
  /** 仅属性状态为停用时携带停用原因、期限与替代说明。 */
  readonly deprecation?: Deprecation;
  /** 是否来自已发布版本（已发布属性不可修改基础类型）。 */
  readonly isPublished?: boolean;
  readonly name: string;
  readonly apiName: string;
  readonly description: string;
  readonly baseType: PropertyBaseType | '';
  /** 绑定的共享属性稳定标识；设置后 7 项继承设置锁定由共享属性驱动。 */
  readonly sharedProperty?: string;
  /** 关联的值类型稳定标识（若绑定共享属性则由共享属性继承锁定）。 */
  readonly valueType?: string;
  /** 本属性独立维护的取值约束（oneOf、range、pattern）。 */
  readonly constraints?: PropertyConstraints;
  readonly sourceKind: '' | 'action' | 'column';
  /** 行动填写属性的必填标记；保留显式 false 与未填 undefined 的区别，避免未修改时改动原文档。 */
  readonly sourceRequired: boolean | undefined;
  /** 映射到主表或扩展表列时的完整列绑定，保存时原样保留避免丢失。 */
  readonly columnBinding?: ColumnBinding | null;
  readonly role: PropertyRole | '';
  /** 实际时间属性对应的本对象计划时间属性稳定标识。 */
  readonly plannedTimeOf?: string;
  readonly unitFixed: string;
  /** 逐行取自本对象另一属性的单位引用（属性稳定标识）。 */
  readonly unitFromProperty?: string;
  readonly displayFormat: string;
  readonly visibility: DefinitionVisibility | '';
  readonly searchable: boolean | undefined;
  readonly filterable: boolean | undefined;
  readonly aggregatable: boolean | undefined;
  /** 敏感属性标记；保留显式 false 与未填 undefined 的区别，避免未修改时改动原文档。 */
  readonly sensitive: boolean | undefined;
}

export interface EditableObjectDraft {
  /** 前端编辑会话稳定键，新建对象首次保存获得 stableId 后保持不变，防止切换组件丢焦点。 */
  readonly editorKey: string;
  /** 服务端对象稳定 ID；新建未首次保存前为 null。 */
  readonly stableId: string | null;
  /** 归属具体业务域 ID。 */
  readonly domainId: string;
  /** 本单单项草稿修订号；新建或已发布尚未在本单建草稿时为 null。 */
  readonly itemRevision: number | null;
  /** 本单单项强 ETag；为 null 时新建走 POST，已有 stableId 首次编辑走 If-None-Match: *。 */
  readonly itemEtag: string | null;
  readonly status: DefinitionStatus;
  /** 仅对象状态为停用时携带停用原因、期限与替代说明。 */
  readonly deprecation?: Deprecation;
  /** 是否源自已发布定义（已发布对象不可更换主键或互换表/行动供数种类）。 */
  readonly isPublished?: boolean;
  readonly name: string;
  readonly apiName: string;
  readonly icon?: ObjectDraft['icon'];
  readonly colorHue?: number;
  readonly aliases: readonly string[];
  readonly description: string;
  readonly visibility: DefinitionVisibility | '';
  /** 主标签（列表分段，默认“未分组”）与辅助标签（筛选）。 */
  readonly labels?: DefinitionLabels;
  /** 声明实现的接口及属性稳定标识对应关系。 */
  readonly implements?: readonly InterfaceMapping[];
  readonly grain: string;
  readonly systemOfRecord: string;
  readonly sourceKind: '' | 'action' | 'table';
  /** 由数据表供数时的主表与扩展表映射，保存时原样保留避免丢失。 */
  readonly tableSource?: TableSource | null;
  readonly primaryKey: PropertyRef | null;
  readonly title: PropertyRef | null;
  readonly dataScope: ObjectDataScope | '';
  readonly plantProperty: PropertyRef | null;
  /** 按顺序配置的查找前提（绑定本类型已保存外键属性稳定 ID 及可选角色名）。 */
  readonly lookupRequires?: readonly EditableLookupRequirement[];
  /** 按授权范围和业务日声明编号末段（引用本类型已保存属性稳定 ID）。 */
  readonly scopedIdentifier?: EditableScopedIdentifier;
  readonly properties: readonly EditableProperty[];
  /** 另一张打开的改动单也在修改该对象类型。 */
  readonly inOtherDraft: boolean;
}

export interface PropertyRoleEligibility {
  readonly eligible: boolean;
  readonly reason: string | null;
}

export type FindingTarget =
  | { readonly kind: 'object'; readonly field: string }
  | { readonly kind: 'property'; readonly rowKey: string; readonly field: string };

export interface AnchoredFinding {
  readonly id: string;
  readonly stableId: string;
  readonly pointer: string;
  readonly reason: string;
  readonly severity: 'blocking' | 'warning';
  readonly target: FindingTarget;
  /** 产生该问题时的原行与原字段值签名，用于在用户修改后过滤过时问题。 */
  readonly capturedSignature: string;
}

export interface SerializedDraftSnapshot {
  readonly document: ObjectDraft;
  /** 与提交文档 properties[] 下标一一对应的前端稳定行键顺序。 */
  readonly propertyRowKeys: readonly string[];
  /** 是否存在指向尚未拿到服务端 stableId 的新属性的引用（主键/标题/范围属性），需要在拿到 ID 后自动续存。 */
  readonly hadDeferredRefs: boolean;
}

export const OBJECT_API_NAME_PATTERN = /^[A-Z][A-Za-z0-9]{0,63}$/;
export const PROPERTY_API_NAME_PATTERN = /^[a-z][A-Za-z0-9]{0,63}$/;

export const DEFINITION_STATUS_LABELS: Record<DefinitionStatus, string> = {
  trial: '试用',
  active: '正式',
  deprecated: '停用',
};

export const DEFINITION_VISIBILITY_LABELS: Record<DefinitionVisibility, string> = {
  prominent: '重点',
  normal: '普通',
  hidden: '隐藏',
};

export const PROPERTY_BASE_TYPE_LABELS: Record<PropertyBaseType, string> = {
  string: '文本',
  integer: '整数',
  decimal: '小数',
  boolean: '是/否',
  date: '日期',
  timestamp: '时间',
};

export const PROPERTY_ROLE_LABELS: Record<PropertyRole, string> = {
  code: '编号',
  name: '名称',
  status: '状态',
  plannedTime: '计划时间',
  actualTime: '实际时间',
  deadline: '截止时间',
  quantity: '数量',
  amount: '金额',
};

export const DATA_SCOPE_LABELS: Record<ObjectDataScope, string> = {
  plant: '按授权范围',
  domain: '组内共享',
};

export const LOW_FREQUENCY_OBJECT_FIELDS = new Set<string>([
  'aliases',
  'labels',
  'lookupRequires',
  'scopedIdentifier',
  'scopedIdentifier/code',
  'scopedIdentifier/businessDate',
  'scopedIdentifier/separator',
  'systemOfRecord',
  'visibility',
  'status',
]);

export const LOW_FREQUENCY_PROPERTY_FIELDS = new Set<string>([
  'role',
  'unit',
  'plannedTimeOf',
  'valueType',
  'constraints',
  'displayFormat',
  'visibility',
  'searchable',
  'filterable',
  'aggregatable',
]);

let localKeySequence = 0;

/** 生成单调递增的前端永久行键或编辑会话键，绝不复用。 */
export function createLocalStableKey(prefix: 'obj' | 'prop'): string {
  localKeySequence += 1;
  return `${prefix}-${localKeySequence}`;
}

/** 规范化表绑定：表 UUID 存在且非空时才携带。 */
export function sanitizeTableBinding(binding: TableBinding): TableBinding {
  const uuid = binding.tableUuid?.trim();
  return {
    tableId: binding.tableId,
    ...(uuid ? { tableUuid: uuid } : {}),
    schemaId: binding.schemaId,
    namespace: binding.namespace,
    name: binding.name,
  };
}

/** 规范化列绑定：fieldId 为有效数字才携带，sourceTimezone 非空才携带，保留完整原生类型。 */
export function sanitizeColumnBinding(binding: ColumnBinding): ColumnBinding {
  const tz = binding.sourceTimezone?.trim();
  return {
    kind: 'column',
    tableId: binding.tableId,
    ...(typeof binding.fieldId === 'number' && Number.isFinite(binding.fieldId)
      ? { fieldId: binding.fieldId }
      : {}),
    name: binding.name,
    nativeType: binding.nativeType,
    ...(tz ? { sourceTimezone: tz } : {}),
  };
}

/** 规范化数据表来源结构（含主表与同连接扩展表列表）。 */
export function sanitizeTableSource(source: TableSource): TableSource {
  const extensions: ExtensionBinding[] = (source.extensions ?? []).map((ext) => ({
    table: sanitizeTableBinding(ext.table),
    key: sanitizeColumnBinding(ext.key),
    baseType: ext.baseType,
  }));
  return {
    kind: 'table',
    main: sanitizeTableBinding(source.main),
    extensions,
  };
}

/** 查找某个 tableId 在当前对象表来源中的位置与可读表名。 */
export function resolveTableLabelInSource(
  tableSource: TableSource | null | undefined,
  tableId: string,
): { isMain: boolean; label: string; shortName: string; namespace: string } | null {
  if (!tableSource) {
    return null;
  }
  if (tableSource.main.tableId === tableId) {
    const namespace = tableSource.main.namespace?.trim() ?? '';
    const label = namespace ? `${namespace}.${tableSource.main.name}` : tableSource.main.name;
    return { isMain: true, label, shortName: tableSource.main.name, namespace };
  }
  const matchedExt = tableSource.extensions.find((ext) => ext.table.tableId === tableId);
  if (matchedExt) {
    const namespace = matchedExt.table.namespace?.trim() ?? '';
    const label = namespace
      ? `${namespace}.${matchedExt.table.name}`
      : matchedExt.table.name;
    return { isMain: false, label, shortName: matchedExt.table.name, namespace };
  }
  return null;
}

/** 格式化属性列表中的取值来源简短说明。 */
export function formatPropertySourceBrief(
  prop: Pick<EditableProperty, 'sourceKind' | 'sourceRequired' | 'columnBinding'>,
  tableSource?: TableSource | null,
): string {
  if (prop.sourceKind === 'column' && prop.columnBinding) {
    const tableInfo = resolveTableLabelInSource(tableSource, prop.columnBinding.tableId);
    if (tableInfo && !tableInfo.isMain) {
      return `${tableInfo.shortName}.${prop.columnBinding.name}`;
    }
    return `列：${prop.columnBinding.name}`;
  }
  if (prop.sourceKind === 'action') {
    return prop.sourceRequired ? '行动必填' : '行动填写';
  }
  return '未指定';
}

/** 创建空白属性行；不默认来源或敏感设置。 */
export function createEmptyProperty(rowKey?: string): EditableProperty {
  return {
    rowKey: rowKey ?? createLocalStableKey('prop'),
    stableId: undefined,
    status: undefined,
    isPublished: false,
    name: '',
    apiName: '',
    description: '',
    baseType: '',
    sourceKind: '',
    sourceRequired: undefined,
    columnBinding: null,
    role: '',
    unitFixed: '',
    displayFormat: '',
    visibility: '',
    searchable: undefined,
    filterable: undefined,
    aggregatable: undefined,
    sensitive: undefined,
  };
}

/** 创建指定具体业务域下的空白对象类型草稿；未填来源和数据范围均留空，不默认行动供数或组内共享。 */
export function createEmptyObjectDraft(domainId: string, editorKey?: string): EditableObjectDraft {
  return {
    editorKey: editorKey ?? createLocalStableKey('obj'),
    stableId: null,
    domainId,
    itemRevision: null,
    itemEtag: null,
    status: 'trial',
    isPublished: false,
    name: '',
    apiName: '',
    aliases: [],
    description: '',
    visibility: '',
    grain: '',
    systemOfRecord: '',
    sourceKind: '',
    tableSource: null,
    primaryKey: null,
    title: null,
    dataScope: '',
    plantProperty: null,
    properties: [],
    inOtherDraft: false,
  };
}

function buildPropertyRefFromStableId(
  stableId: string | undefined,
  rowKeyByStableId: ReadonlyMap<string, string>,
): PropertyRef | null {
  if (!stableId) {
    return null;
  }
  const matchedRowKey = rowKeyByStableId.get(stableId) ?? null;
  if (matchedRowKey) {
    return { rowKey: matchedRowKey, fallbackStableId: null };
  }
  return { rowKey: null, fallbackStableId: stableId };
}

/** 将服务端返回的对象详情转换为可编辑草稿状态，保留原文空白并分配前端稳定行键。 */
export function draftFromDefinitionDetail(
  detail: DefinitionDetail,
  etag: string | null,
  options?: {
    editorKey?: string;
    existingRowKeyByStableId?: ReadonlyMap<string, string>;
  },
): EditableObjectDraft {
  const doc = detail.document;
  const fromPublishedRelease = Boolean(doc.stableId && detail.revision === undefined);
  const objectIsPublished = Boolean(
    fromPublishedRelease || doc.status === 'active' || doc.status === 'deprecated',
  );
  const rowKeyByStableId = new Map<string, string>();
  const properties: EditableProperty[] = (doc.properties ?? []).map((prop) => {
    const reusedKey = prop.stableId
      ? options?.existingRowKeyByStableId?.get(prop.stableId)
      : undefined;
    const rowKey = reusedKey ?? createLocalStableKey('prop');
    if (prop.stableId) {
      rowKeyByStableId.set(prop.stableId, rowKey);
    }
    const isColumnSource = prop.source?.kind === 'column';
    const isActionSource = prop.source?.kind === 'action';
    const propIsPublished = Boolean(
      prop.stableId &&
        (fromPublishedRelease || prop.status === 'active' || prop.status === 'deprecated'),
    );
    return {
      rowKey,
      stableId: prop.stableId,
      status: prop.status,
      deprecation: prop.status === 'deprecated' ? cloneDeprecation(prop.deprecation) : undefined,
      isPublished: propIsPublished,
      name: prop.name ?? '',
      apiName: prop.apiName ?? '',
      description: prop.description ?? '',
      baseType: prop.baseType ?? '',
      sharedProperty: prop.sharedProperty,
      valueType: prop.valueType,
      constraints: prop.constraints,
      sourceKind: isColumnSource ? 'column' : isActionSource ? 'action' : '',
      sourceRequired:
        isActionSource &&
        prop.source?.kind === 'action' &&
        typeof prop.source.required === 'boolean'
          ? prop.source.required
          : undefined,
      columnBinding: isColumnSource && prop.source?.kind === 'column'
        ? sanitizeColumnBinding(prop.source)
        : null,
      role: prop.role ?? '',
      plannedTimeOf: prop.plannedTimeOf,
      unitFixed: prop.unit?.fixed ?? '',
      unitFromProperty: prop.unit?.fromProperty,
      displayFormat: prop.displayFormat ?? '',
      visibility: prop.visibility ?? '',
      searchable: typeof prop.searchable === 'boolean' ? prop.searchable : undefined,
      filterable: typeof prop.filterable === 'boolean' ? prop.filterable : undefined,
      aggregatable: typeof prop.aggregatable === 'boolean' ? prop.aggregatable : undefined,
      sensitive: typeof prop.sensitive === 'boolean' ? prop.sensitive : undefined,
    };
  });

  const isTableSource = doc.source?.kind === 'table';
  const isActionSource = doc.source?.kind === 'action';

  return {
    editorKey: options?.editorKey ?? createLocalStableKey('obj'),
    stableId: doc.stableId ?? null,
    domainId: doc.domainId,
    itemRevision: typeof detail.revision === 'number' ? detail.revision : null,
    itemEtag: etag,
    status: doc.status ?? 'trial',
    deprecation: doc.status === 'deprecated' ? cloneDeprecation(doc.deprecation) : undefined,
    isPublished: objectIsPublished,
    name: doc.name ?? '',
    apiName: doc.apiName ?? '',
    icon: doc.icon,
    colorHue: doc.colorHue,
    aliases: Array.isArray(doc.aliases) ? [...doc.aliases] : [],
    description: doc.description ?? '',
    visibility: doc.visibility ?? '',
    labels: normalizeDefinitionLabels(doc.labels),
    implements: Array.isArray(doc.implements)
      ? doc.implements.map((item) => ({
          interface: item.interface,
          properties: item.properties.map((m) => ({
            interfaceProperty: m.interfaceProperty,
            property: m.property,
          })),
        }))
      : undefined,
    grain: doc.grain ?? '',
    systemOfRecord: doc.systemOfRecord ?? '',
    sourceKind: isTableSource ? 'table' : isActionSource ? 'action' : '',
    tableSource: isTableSource && doc.source?.kind === 'table'
      ? sanitizeTableSource(doc.source)
      : null,
    primaryKey: buildPropertyRefFromStableId(doc.primaryKey, rowKeyByStableId),
    title: buildPropertyRefFromStableId(doc.title, rowKeyByStableId),
    dataScope: doc.dataScope ?? '',
    plantProperty: buildPropertyRefFromStableId(doc.plantPropertyId, rowKeyByStableId),
    lookupRequires:
      Array.isArray(doc.lookupRequires) && doc.lookupRequires.length > 0
        ? doc.lookupRequires.map((entry) => ({
            property: entry.property,
            ...(entry.role !== undefined ? { role: entry.role } : {}),
          }))
        : undefined,
    scopedIdentifier: cloneScopedIdentifier(doc.scopedIdentifier),
    properties,
    inOtherDraft: Boolean(detail.inOtherDraft),
  };
}

/** 判定草稿是否已录入任意实际字段或属性，避免打开新建即发送全空对象。 */
export function hasMeaningfulDraftContent(draft: EditableObjectDraft): boolean {
  if (
    draft.name.trim().length > 0 ||
    draft.apiName.trim().length > 0 ||
    draft.description.length > 0 ||
    draft.grain.trim().length > 0 ||
    draft.systemOfRecord.trim().length > 0 ||
    draft.sourceKind !== '' ||
    Boolean(draft.tableSource) ||
    draft.dataScope !== '' ||
    draft.visibility !== '' ||
    Boolean(normalizeDefinitionLabels(draft.labels)) ||
    Boolean(draft.implements && draft.implements.length > 0) ||
    Boolean(draft.lookupRequires && draft.lookupRequires.length > 0) ||
    Boolean(draft.scopedIdentifier) ||
    draft.aliases.some((alias) => alias.trim().length > 0) ||
    draft.properties.length > 0
  ) {
    return true;
  }
  return false;
}

/** 判断属性是否允许在本单删除（未落库的新属性或未发布试用属性可删，正式/停用属性不可直接删）。 */
export function canDeletePropertyInDraft(prop: EditableProperty): boolean {
  return !prop.status || prop.status === 'trial';
}

/** 判断已发布对象是否允许更换主键。 */
export function canChangeObjectPrimaryKey(
  draft: Pick<EditableObjectDraft, 'isPublished' | 'status'>,
): PropertyRoleEligibility {
  if (draft.isPublished || draft.status === 'active' || draft.status === 'deprecated') {
    return {
      eligible: false,
      reason: '已发布对象类型不可更换主键，如需更换请新建对象类型。',
    };
  }
  return { eligible: true, reason: null };
}

/** 判断对象是否允许切换供数种类（已发布类型不可在数据表供数与行动供数之间互换）。 */
export function canChangeObjectSourceKind(
  draft: Pick<EditableObjectDraft, 'isPublished' | 'status' | 'sourceKind'>,
  nextKind: '' | 'action' | 'table',
): PropertyRoleEligibility {
  if (draft.sourceKind === nextKind) {
    return { eligible: true, reason: null };
  }
  const published = Boolean(
    draft.isPublished || draft.status === 'active' || draft.status === 'deprecated',
  );
  if (published && draft.sourceKind !== '') {
    return {
      eligible: false,
      reason: '已发布对象类型不可更改供数种类，如需互换请新建对象类型。',
    };
  }
  return { eligible: true, reason: null };
}

/**
 * 统一校验属性是否可作为对象主键：
 * - 敏感属性不可作主键；
 * - 数据表供数时须为主表的文本或整数列；
 * - 行动供数时仅支持文本类型；
 * - 未指定来源时支持文本或整数类型。
 */
export function getPrimaryKeyEligibility(
  draft: Pick<EditableObjectDraft, 'sourceKind' | 'tableSource'>,
  prop: EditableProperty,
): PropertyRoleEligibility {
  if (prop.sensitive) {
    return {
      eligible: false,
      reason: '敏感属性不能设为主键，请先关闭敏感标记。',
    };
  }
  if (draft.sourceKind === 'table') {
    if (prop.sourceKind === 'action') {
      return {
        eligible: false,
        reason: '由数据表供数时，主键须来自主表的列，不能使用行动填写属性。',
      };
    }
    if (prop.sourceKind !== 'column' || !prop.columnBinding) {
      return {
        eligible: false,
        reason: '由数据表供数时，主键须映射到主表的列。',
      };
    }
    if (draft.tableSource && prop.columnBinding.tableId !== draft.tableSource.main.tableId) {
      return {
        eligible: false,
        reason: '主键必须来自主表，不能使用扩展表的列。',
      };
    }
    if (!prop.baseType) {
      return {
        eligible: false,
        reason: '请先将数据类型设为文本或整数后再设为主键。',
      };
    }
    if (prop.baseType !== 'string' && prop.baseType !== 'integer') {
      return {
        eligible: false,
        reason: '主表主键仅支持文本或整数类型。',
      };
    }
    return { eligible: true, reason: null };
  }

  if (draft.sourceKind === 'action') {
    if (prop.baseType !== 'string') {
      return {
        eligible: false,
        reason: '由行动供数时，主键仅支持文本类型。',
      };
    }
    return { eligible: true, reason: null };
  }

  if (!prop.baseType) {
    return {
      eligible: false,
      reason: '请先将数据类型设为文本或整数后再设为主键。',
    };
  }
  if (prop.baseType !== 'string' && prop.baseType !== 'integer') {
    return {
      eligible: false,
      reason: '主键仅支持文本或整数类型。',
    };
  }
  return { eligible: true, reason: null };
}

/** 统一校验属性是否可作为对象标题：敏感属性不可设为标题。 */
export function getTitleEligibility(prop: EditableProperty): PropertyRoleEligibility {
  if (prop.sensitive) {
    return {
      eligible: false,
      reason: '敏感属性不能设为标题，请先关闭敏感标记。',
    };
  }
  return { eligible: true, reason: null };
}

/** 统一校验属性是否可作为范围属性：不可敏感、仅文本或整数，且数据表供数时须来自主表列。 */
export function getPlantPropertyEligibility(
  draft: Pick<EditableObjectDraft, 'sourceKind' | 'tableSource'>,
  prop: EditableProperty,
): PropertyRoleEligibility {
  if (prop.sensitive) {
    return {
      eligible: false,
      reason: '敏感属性不能设为范围属性，请先关闭敏感标记。',
    };
  }
  if (draft.sourceKind === 'table') {
    if (
      prop.sourceKind !== 'column' ||
      !prop.columnBinding ||
      (draft.tableSource && prop.columnBinding.tableId !== draft.tableSource.main.tableId)
    ) {
      return {
        eligible: false,
        reason: '由数据表供数时，范围属性必须来自主表的列。',
      };
    }
  }
  if (prop.baseType !== 'string' && prop.baseType !== 'integer') {
    return {
      eligible: false,
      reason: '范围属性仅支持文本或整数类型。',
    };
  }
  return { eligible: true, reason: null };
}

/** 解析属性引用在当前草稿中命中的属性行。 */
export function resolvePropertyRef(
  draft: EditableObjectDraft,
  ref: PropertyRef | null,
): EditableProperty | null {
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

/** 判断指定属性行是否被选为主键、标题或范围属性。 */
export function getPropertyKeyUsage(
  draft: EditableObjectDraft,
  rowKey: string,
): { isPrimaryKey: boolean; isTitle: boolean; isPlantProperty: boolean } {
  const isPrimaryKey = resolvePropertyRef(draft, draft.primaryKey)?.rowKey === rowKey;
  const isTitle = resolvePropertyRef(draft, draft.title)?.rowKey === rowKey;
  const isPlantProperty =
    draft.dataScope === 'plant' &&
    resolvePropertyRef(draft, draft.plantProperty)?.rowKey === rowKey;
  return { isPrimaryKey, isTitle, isPlantProperty };
}

/** 校验对象类型 API 名格式（大驼峰 ASCII 字母与数字，最长 64 字符）。 */
export function validateObjectApiNameFormat(apiName: string): string | null {
  const trimmed = apiName.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > 64) {
    return 'API 名不能超过 64 个字符。';
  }
  if (!OBJECT_API_NAME_PATTERN.test(trimmed)) {
    return '须以大写英文字母开头，仅含英文字母和数字。';
  }
  return null;
}

/** 校验属性 API 名格式与对象内大小写不敏感查重（小驼峰 ASCII 字母与数字，最长 64 字符）。 */
export function validatePropertyApiName(
  properties: readonly EditableProperty[],
  targetRowKey: string,
): string | null {
  const target = properties.find((prop) => prop.rowKey === targetRowKey);
  if (!target) {
    return null;
  }
  const trimmed = target.apiName.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > 64) {
    return '属性 API 名不能超过 64 个字符。';
  }
  if (!PROPERTY_API_NAME_PATTERN.test(trimmed)) {
    return '须以小写英文字母开头，仅含英文字母和数字。';
  }
  const lower = trimmed.toLowerCase();
  const duplicate = properties.some(
    (other) => other.rowKey !== targetRowKey && other.apiName.trim().toLowerCase() === lower,
  );
  if (duplicate) {
    return '当前对象类型中已存在相同（不区分大小写）的属性 API 名。';
  }
  return null;
}

/** 按被依赖目标类型的 API 名推断默认查找前提角色（首字母小写，需符合小驼峰规范）。 */
export function suggestDefaultLookupRole(targetApiName: string | undefined): string {
  const trimmed = targetApiName?.trim() ?? '';
  if (!trimmed) {
    return '';
  }
  const candidate = `${trimmed.charAt(0).toLowerCase()}${trimmed.slice(1)}`;
  return PROPERTY_API_NAME_PATTERN.test(candidate) ? candidate : '';
}

/** 校验查找前提自定义角色名格式（小驼峰 ASCII 字母与数字，最长 64 字符；留空视为使用默认角色）。 */
export function validateLookupRequireRoleFormat(role: string): string | null {
  const trimmed = role.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > 64) {
    return '角色名不能超过 64 个字符。';
  }
  if (!PROPERTY_API_NAME_PATTERN.test(trimmed)) {
    return '须以小写英文字母开头，仅含英文字母和数字。';
  }
  return null;
}

/** 逐项校验查找前提的角色名格式与同类型内生效角色查重（大小写不敏感）。 */
export function validateLookupRequiresEntries(
  entries: readonly EditableLookupRequirement[],
  defaultRoleByProperty: ReadonlyMap<string, string>,
): readonly (string | null)[] {
  const effectiveRoles = entries.map((entry) => {
    const explicit = entry.role?.trim() ?? '';
    return explicit || (defaultRoleByProperty.get(entry.property) ?? '');
  });
  const counts = new Map<string, number>();
  for (const role of effectiveRoles) {
    if (!role) {
      continue;
    }
    const key = role.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return entries.map((entry, index) => {
    const formatError = validateLookupRequireRoleFormat(entry.role ?? '');
    if (formatError) {
      return formatError;
    }
    const effective = effectiveRoles[index] ?? '';
    if (effective && (counts.get(effective.toLowerCase()) ?? 0) > 1) {
      return `角色「${effective}」重复，请填写自定义角色名以区分。`;
    }
    return null;
  });
}

function serializePropertyRef(
  draft: EditableObjectDraft,
  ref: PropertyRef | null,
  usePropertyRefs: boolean,
): { stableId?: string; propertyIndex?: number; deferred: boolean } {
  if (!ref) {
    return { deferred: false };
  }
  if (ref.rowKey) {
    const matchedIndex = draft.properties.findIndex((prop) => prop.rowKey === ref.rowKey);
    if (matchedIndex < 0) {
      return { deferred: false };
    }
    const matched = draft.properties[matchedIndex];
    if (!matched) {
      return { deferred: false };
    }
    if (matched.stableId) {
      return { stableId: matched.stableId, deferred: false };
    }
    if (usePropertyRefs) {
      // 按本次提交中属性位置从 0 引用，不与同一字段的 stableId 同时传
      return { propertyIndex: matchedIndex, deferred: false };
    }
    return { deferred: true };
  }
  if (ref.fallbackStableId) {
    return { stableId: ref.fallbackStableId, deferred: false };
  }
  return { deferred: false };
}

/**
 * 将本地草稿状态严格按契约序列化为 ObjectDraft，同时保留当次提交的属性行键顺序。
 * 说明字段保留原文空白；完整保留表与列映射；未填来源与数据范围省略，不默认行动或组内共享。
 */
export function serializeObjectDraft(
  draft: EditableObjectDraft,
  options: { includeObjectStableId: boolean; usePropertyRefs?: boolean },
): SerializedDraftSnapshot {
  const usePropertyRefs = Boolean(options.usePropertyRefs);
  const propertyRowKeys: string[] = [];
  const serializedProps: PropertyDraft[] = [];

  for (const prop of draft.properties) {
    propertyRowKeys.push(prop.rowKey);
    const out: PropertyDraft = {};
    if (prop.stableId) {
      out.stableId = prop.stableId;
    }
    if (prop.name.trim().length > 0) {
      out.name = prop.name;
    }
    if (prop.apiName.trim().length > 0) {
      out.apiName = prop.apiName.trim();
    }
    if (prop.description.length > 0) {
      out.description = prop.description;
    }
    if (prop.status) {
      out.status = prop.status;
    }
    if (prop.status === 'deprecated' && prop.deprecation) {
      out.deprecation = cloneDeprecation(prop.deprecation);
    }
    if (prop.visibility) {
      out.visibility = prop.visibility;
    }
    if (prop.baseType) {
      out.baseType = prop.baseType;
    }
    if (prop.sharedProperty) {
      out.sharedProperty = prop.sharedProperty;
    }
    if (prop.valueType) {
      out.valueType = prop.valueType;
    }
    const cleanConstraints = normalizePropertyConstraints(prop.constraints, prop.baseType);
    if (cleanConstraints) {
      out.constraints = cleanConstraints;
    }
    if (prop.sourceKind === 'column' && prop.columnBinding) {
      out.source = sanitizeColumnBinding(prop.columnBinding);
    } else if (prop.sourceKind === 'action') {
      out.source =
        typeof prop.sourceRequired === 'boolean'
          ? { kind: 'action', required: prop.sourceRequired }
          : { kind: 'action' };
    }
    if (prop.role) {
      out.role = prop.role;
    }
    if (prop.role === 'actualTime' && prop.plannedTimeOf) {
      out.plannedTimeOf = prop.plannedTimeOf;
    }
    if (prop.unitFixed.trim().length > 0) {
      out.unit = { fixed: prop.unitFixed.trim() };
    } else if (!prop.sharedProperty && prop.unitFromProperty) {
      out.unit = { fromProperty: prop.unitFromProperty };
    }
    if (prop.displayFormat.trim().length > 0) {
      out.displayFormat = prop.displayFormat.trim();
    }
    if (typeof prop.searchable === 'boolean') {
      out.searchable = prop.searchable;
    }
    if (typeof prop.filterable === 'boolean') {
      out.filterable = prop.filterable;
    }
    if (typeof prop.aggregatable === 'boolean') {
      out.aggregatable = prop.aggregatable;
    }
    if (typeof prop.sensitive === 'boolean') {
      out.sensitive = prop.sensitive;
    }
    serializedProps.push(out);
  }

  const pk = serializePropertyRef(draft, draft.primaryKey, usePropertyRefs);
  const title = serializePropertyRef(draft, draft.title, usePropertyRefs);
  const plant =
    draft.dataScope === 'plant'
      ? serializePropertyRef(draft, draft.plantProperty, usePropertyRefs)
      : { stableId: undefined, propertyIndex: undefined, deferred: false };

  const doc: ObjectDraft = {
    kind: 'objectType',
    domainId: draft.domainId,
  };

  if (options.includeObjectStableId && draft.stableId) {
    doc.stableId = draft.stableId;
  }
  if (draft.name.trim().length > 0) {
    doc.name = draft.name;
  }
  if (draft.apiName.trim().length > 0) {
    doc.apiName = draft.apiName.trim();
  }
  if (draft.icon) {
    doc.icon = draft.icon;
  }
  if (draft.colorHue !== undefined) {
    doc.colorHue = draft.colorHue;
  }
  const cleanAliases = draft.aliases
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (cleanAliases.length > 0) {
    doc.aliases = cleanAliases;
  }
  if (draft.description.length > 0) {
    doc.description = draft.description;
  }
  if (options.includeObjectStableId && draft.status) {
    doc.status = draft.status;
  }
  if (options.includeObjectStableId && draft.status === 'deprecated' && draft.deprecation) {
    doc.deprecation = cloneDeprecation(draft.deprecation);
  }
  if (draft.visibility) {
    doc.visibility = draft.visibility;
  }
  const cleanLabels = normalizeDefinitionLabels(draft.labels);
  if (cleanLabels) {
    doc.labels = cleanLabels;
  }
  if (draft.implements && draft.implements.length > 0) {
    doc.implements = draft.implements.map((item) => ({
      interface: item.interface,
      properties: item.properties.map((m) => ({
        interfaceProperty: m.interfaceProperty,
        property: m.property,
      })),
    }));
  }
  if (draft.grain.trim().length > 0) {
    doc.grain = draft.grain;
  }
  if (draft.systemOfRecord.trim().length > 0) {
    doc.systemOfRecord = draft.systemOfRecord;
  }
  if (draft.sourceKind === 'table' && draft.tableSource) {
    doc.source = sanitizeTableSource(draft.tableSource);
  } else if (draft.sourceKind === 'action') {
    doc.source = { kind: 'action' };
  }

  const propertyRefs: NonNullable<ObjectDraft['propertyRefs']> = {};
  if (pk.stableId) {
    doc.primaryKey = pk.stableId;
  } else if (typeof pk.propertyIndex === 'number') {
    propertyRefs.primaryKey = pk.propertyIndex;
  }
  if (title.stableId) {
    doc.title = title.stableId;
  } else if (typeof title.propertyIndex === 'number') {
    propertyRefs.title = title.propertyIndex;
  }
  if (draft.dataScope) {
    doc.dataScope = draft.dataScope;
  }
  if (plant.stableId) {
    doc.plantPropertyId = plant.stableId;
  } else if (typeof plant.propertyIndex === 'number') {
    propertyRefs.plantPropertyId = plant.propertyIndex;
  }
  if (
    propertyRefs.primaryKey !== undefined ||
    propertyRefs.title !== undefined ||
    propertyRefs.plantPropertyId !== undefined
  ) {
    doc.propertyRefs = propertyRefs;
  }

  if (draft.lookupRequires && draft.lookupRequires.length > 0) {
    doc.lookupRequires = draft.lookupRequires.map((entry) => {
      const role = entry.role?.trim();
      return role ? { property: entry.property, role } : { property: entry.property };
    });
  }

  if (draft.scopedIdentifier) {
    doc.scopedIdentifier = {
      code: draft.scopedIdentifier.code,
      businessDate: draft.scopedIdentifier.businessDate,
      separator: draft.scopedIdentifier.separator,
    };
  }

  if (serializedProps.length > 0) {
    doc.properties = serializedProps;
  }

  return {
    document: doc,
    propertyRowKeys,
    hadDeferredRefs: pk.deferred || title.deferred || plant.deferred,
  };
}

/** 由本地草稿投影出与列表视图一致的最新摘要条目，使列表与编辑区共用最新草稿。 */
export function buildSummaryFromDraft(
  draft: EditableObjectDraft,
  overrideId?: string,
): DefinitionSummary {
  return {
    id: overrideId ?? draft.stableId ?? draft.editorKey,
    domainId: draft.domainId,
    name: draft.name.trim() || '未命名对象类型',
    status: draft.status,
    revision: draft.itemRevision ?? undefined,
    apiName: draft.apiName.trim() || undefined,
    icon: draft.icon,
    colorHue: draft.colorHue,
    sourceName: draft.sourceKind === 'table' ? draft.tableSource?.main.name : undefined,
    hasSource:
      draft.sourceKind === 'action' ||
      (draft.sourceKind === 'table' && Boolean(draft.tableSource?.main.tableId)),
    labels: normalizeDefinitionLabels(draft.labels),
    grain: draft.grain.trim() || undefined,
  };
}

/**
 * 仅刷新本地草稿中已绑定共享属性的 7 项继承字段（当同改动单内共享属性更新且对象自身 revision 未变时调用）。
 * 保持其他在编字段、全部 rowKey 与组件焦点完全不动；无任何继承变化时原样返回同一对象引用。
 */
export function syncInheritedSharedFieldsFromDetail(
  localDraft: EditableObjectDraft,
  serverDetail: DefinitionDetail,
): EditableObjectDraft {
  const serverProps = serverDetail.document.properties ?? [];
  if (serverProps.length === 0) {
    return localDraft;
  }
  const serverByStableId = new Map<string, PropertyDraft>();
  for (const sp of serverProps) {
    if (sp.stableId) {
      serverByStableId.set(sp.stableId, sp);
    }
  }

  let changed = false;
  const nextProperties = localDraft.properties.map((prop) => {
    if (!prop.stableId || !prop.sharedProperty) {
      return prop;
    }
    const serverProp = serverByStableId.get(prop.stableId);
    if (!serverProp || serverProp.sharedProperty !== prop.sharedProperty) {
      return prop;
    }
    const nextName = serverProp.name ?? '';
    const nextDescription = serverProp.description ?? '';
    const nextBaseType: PropertyBaseType | '' = serverProp.baseType ?? '';
    const nextValueType = serverProp.valueType ?? undefined;
    const nextUnitFixed = serverProp.unit?.fixed ?? '';
    const nextRole: PropertyRole | '' = serverProp.role ?? '';
    const nextDisplayFormat = serverProp.displayFormat ?? '';

    if (
      prop.name === nextName &&
      prop.description === nextDescription &&
      prop.baseType === nextBaseType &&
      prop.valueType === nextValueType &&
      prop.unitFixed === nextUnitFixed &&
      !prop.unitFromProperty &&
      prop.role === nextRole &&
      prop.displayFormat === nextDisplayFormat
    ) {
      return prop;
    }
    changed = true;
    return {
      ...prop,
      name: nextName,
      description: nextDescription,
      baseType: nextBaseType,
      valueType: nextValueType,
      unitFixed: nextUnitFixed,
      unitFromProperty: undefined,
      role: nextRole,
      displayFormat: nextDisplayFormat,
      plannedTimeOf: nextRole === 'actualTime' ? prop.plannedTimeOf : undefined,
    };
  });

  if (!changed) {
    return localDraft;
  }
  return {
    ...localDraft,
    properties: nextProperties,
  };
}

/** 解析 JSON Pointer，区分对象字段与属性行字段。 */
export function parseDraftPointer(pointer: string): {
  propertyIndex: number | null;
  field: string;
} {
  const normalized = pointer.trim();
  if (!normalized || normalized === '/') {
    return { propertyIndex: null, field: '' };
  }
  const segments = normalized
    .replace(/^\//, '')
    .split('/')
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'));

  if (segments[0] === 'properties' && segments.length >= 2 && /^\d+$/.test(segments[1] ?? '')) {
    return {
      propertyIndex: Number.parseInt(segments[1] ?? '0', 10),
      field: segments[2] ?? '',
    };
  }
  if (segments[0] === 'scopedIdentifier') {
    const sub = segments[1];
    if (sub === 'code' || sub === 'businessDate' || sub === 'separator') {
      return {
        propertyIndex: null,
        field: `scopedIdentifier/${sub}`,
      };
    }
    return {
      propertyIndex: null,
      field: 'scopedIdentifier',
    };
  }
  return {
    propertyIndex: null,
    field: segments[0] ?? '',
  };
}

interface DraftLookupIndex {
  readonly byRowKey: ReadonlyMap<string, EditableProperty>;
  readonly byStableId: ReadonlyMap<string, EditableProperty>;
  readonly primaryKeyRowKey: string | null;
  readonly titleRowKey: string | null;
  readonly plantRowKey: string | null;
}

function resolvePropertyFromIndex(
  ref: PropertyRef | null,
  byRowKey: ReadonlyMap<string, EditableProperty>,
  byStableId: ReadonlyMap<string, EditableProperty>,
): EditableProperty | null {
  if (!ref) {
    return null;
  }
  if (ref.rowKey) {
    const byRow = byRowKey.get(ref.rowKey);
    if (byRow) {
      return byRow;
    }
  }
  if (ref.fallbackStableId) {
    return byStableId.get(ref.fallbackStableId) ?? null;
  }
  return null;
}

function buildDraftLookupIndex(draft: EditableObjectDraft): DraftLookupIndex {
  const byRowKey = new Map<string, EditableProperty>();
  const byStableId = new Map<string, EditableProperty>();
  for (const prop of draft.properties) {
    byRowKey.set(prop.rowKey, prop);
    if (prop.stableId) {
      byStableId.set(prop.stableId, prop);
    }
  }
  return {
    byRowKey,
    byStableId,
    primaryKeyRowKey:
      resolvePropertyFromIndex(draft.primaryKey, byRowKey, byStableId)?.rowKey ?? null,
    titleRowKey: resolvePropertyFromIndex(draft.title, byRowKey, byStableId)?.rowKey ?? null,
    plantRowKey:
      resolvePropertyFromIndex(draft.plantProperty, byRowKey, byStableId)?.rowKey ?? null,
  };
}

function refSignature(ref: PropertyRef | null, lookup: DraftLookupIndex): string {
  if (!ref) {
    return '';
  }
  const prop = resolvePropertyFromIndex(ref, lookup.byRowKey, lookup.byStableId);
  if (!prop) {
    return ref.fallbackStableId ?? '';
  }
  return `${prop.rowKey}:${prop.stableId ?? ''}:${prop.baseType}:${prop.sourceKind}:${prop.sensitive}:${String(prop.filterable)}:${prop.status ?? ''}`;
}

function scopedPropertySignature(
  stableId: string | undefined,
  lookup: DraftLookupIndex,
): string {
  if (!stableId) {
    return '';
  }
  const prop = lookup.byStableId.get(stableId);
  if (!prop) {
    return `missing:${stableId}`;
  }
  return `${prop.rowKey}:${prop.stableId ?? ''}:${prop.baseType}:${prop.role}:${String(prop.filterable)}:${String(prop.sensitive)}:${prop.status ?? ''}:${prop.sourceKind}`;
}

/** 计算指定对象或属性字段在某份草稿快照中的值签名，供旧问题按原行原值过滤使用。 */
export function computeFindingFieldSignature(
  draft: EditableObjectDraft,
  target: FindingTarget,
  prebuiltIndex?: DraftLookupIndex,
): string {
  const lookup = prebuiltIndex ?? buildDraftLookupIndex(draft);

  if (target.kind === 'property') {
    const prop = lookup.byRowKey.get(target.rowKey);
    if (!prop) {
      return '__DELETED_ROW__';
    }
    const isPrimaryKey = lookup.primaryKeyRowKey === prop.rowKey;
    const isTitle = lookup.titleRowKey === prop.rowKey;
    const isPlantProperty = lookup.plantRowKey === prop.rowKey;
    switch (target.field) {
      case 'name':
        return prop.name;
      case 'apiName':
        return prop.apiName.trim().toLowerCase();
      case 'description':
        return prop.description;
      case 'baseType':
        return `${prop.baseType}:${isPrimaryKey}:${isPlantProperty}:${draft.sourceKind}`;
      case 'source':
        return `${prop.sourceKind}:${prop.sourceRequired}:${prop.columnBinding?.tableId ?? ''}:${prop.columnBinding?.fieldId ?? ''}:${prop.columnBinding?.name ?? ''}:${prop.columnBinding?.nativeType ?? ''}:${prop.columnBinding?.sourceTimezone ?? ''}:${draft.sourceKind}`;
      case 'role':
        return prop.role;
      case 'plannedTimeOf':
        return `${prop.role}:${prop.plannedTimeOf ?? ''}`;
      case 'sharedProperty':
        return prop.sharedProperty ?? '';
      case 'valueType':
        return `${prop.baseType}:${prop.valueType ?? ''}`;
      case 'constraints':
        return JSON.stringify(prop.constraints ?? null);
      case 'unit':
        return `${prop.unitFixed.trim()}|${prop.unitFromProperty ?? ''}`;
      case 'displayFormat':
        return prop.displayFormat.trim();
      case 'visibility':
        return prop.visibility;
      case 'searchable':
        return String(prop.searchable);
      case 'filterable':
        return String(prop.filterable);
      case 'aggregatable':
        return String(prop.aggregatable);
      case 'sensitive':
        return `${prop.sensitive}:${isPrimaryKey}:${isTitle}:${isPlantProperty}`;
      case 'status':
        return prop.status ?? '';
      case 'deprecation':
        return JSON.stringify([prop.status ?? '', prop.deprecation ?? null]);
      default:
        return JSON.stringify([
          prop.name,
          prop.apiName.trim().toLowerCase(),
          prop.baseType,
          prop.sourceKind,
          prop.sourceRequired,
          prop.description,
          prop.sensitive,
          prop.role,
          prop.unitFixed,
        ]);
    }
  }

  switch (target.field) {
    case 'name':
      return draft.name;
    case 'apiName':
      return draft.apiName.trim().toLowerCase();
    case 'icon':
      return draft.icon ?? '';
    case 'colorHue':
      return String(draft.colorHue ?? '');
    case 'description':
      return draft.description;
    case 'grain':
      return draft.grain;
    case 'systemOfRecord':
      return draft.systemOfRecord;
    case 'source':
      return `${draft.sourceKind}:${draft.tableSource?.main.tableId ?? ''}:${draft.tableSource?.main.schemaId ?? ''}:${(draft.tableSource?.extensions ?? []).map((e) => `${e.table.tableId}:${e.key.name}`).join(',')}`;
    case 'visibility':
      return draft.visibility;
    case 'aliases':
      return draft.aliases.map((item) => item.trim()).join('\u0000');
    case 'labels':
      return JSON.stringify(normalizeDefinitionLabels(draft.labels) ?? null);
    case 'implements':
      return JSON.stringify(draft.implements ?? []);
    case 'lookupRequires':
      return JSON.stringify(
        (draft.lookupRequires ?? []).map((entry) => ({
          property: entry.property,
          role: entry.role?.trim() ?? '',
        })),
      );
    case 'scopedIdentifier':
      return [
        draft.dataScope,
        refSignature(draft.plantProperty, lookup),
        draft.scopedIdentifier ? 'set' : 'unset',
        scopedPropertySignature(draft.scopedIdentifier?.code, lookup),
        scopedPropertySignature(draft.scopedIdentifier?.businessDate, lookup),
        draft.scopedIdentifier?.separator ?? '',
      ].join('|');
    case 'scopedIdentifier/code':
      return [
        draft.scopedIdentifier ? 'set' : 'unset',
        draft.scopedIdentifier?.code ?? '',
        scopedPropertySignature(draft.scopedIdentifier?.code, lookup),
        draft.scopedIdentifier?.businessDate ?? '',
        refSignature(draft.plantProperty, lookup),
      ].join('|');
    case 'scopedIdentifier/businessDate':
      return [
        draft.scopedIdentifier ? 'set' : 'unset',
        draft.scopedIdentifier?.businessDate ?? '',
        scopedPropertySignature(draft.scopedIdentifier?.businessDate, lookup),
        draft.scopedIdentifier?.code ?? '',
        refSignature(draft.plantProperty, lookup),
      ].join('|');
    case 'scopedIdentifier/separator':
      return draft.scopedIdentifier ? `set:${draft.scopedIdentifier.separator}` : 'unset';
    case 'primaryKey':
      return `${refSignature(draft.primaryKey, lookup)}|${draft.sourceKind}`;
    case 'title':
      return refSignature(draft.title, lookup);
    case 'dataScope':
      return `${draft.dataScope}|${refSignature(draft.plantProperty, lookup)}|${draft.scopedIdentifier ? `${draft.scopedIdentifier.code}:${draft.scopedIdentifier.businessDate}:${draft.scopedIdentifier.separator}` : ''}`;
    case 'plantPropertyId':
      return `${draft.dataScope}|${refSignature(draft.plantProperty, lookup)}|${draft.scopedIdentifier ? `${draft.scopedIdentifier.code}:${draft.scopedIdentifier.businessDate}:${draft.scopedIdentifier.separator}` : ''}`;
    case 'properties':
      return `${draft.properties.length}|${draft.properties
        .map((p) => `${p.rowKey}:${p.apiName.trim().toLowerCase()}:${p.baseType}`)
        .join(',')}`;
    case 'status':
      return draft.status;
    case 'deprecation':
      return JSON.stringify([draft.status, draft.deprecation ?? null]);
    default:
      return JSON.stringify([
        draft.name,
        draft.apiName.trim().toLowerCase(),
        draft.sourceKind,
        draft.dataScope,
        draft.properties.length,
      ]);
  }
}

export function publicationFindings<T extends Pick<DraftFinding, 'severity'>>(items: readonly T[]) {
  const required = items.filter((item) => item.severity === 'blocking');
  const suggestions = items.filter((item) => item.severity === 'warning');
  return {
    summary: required.length
      ? `发布前必补 ${required.length} 项`
      : `必填已齐 · 建议 ${suggestions.length} 项`,
    groups: [
      { label: '必补', items: required },
      { label: '建议', items: suggestions },
    ].filter((group) => group.items.length > 0),
  };
}

/** 将后端返回的 findings 按稳定标识与提交行键顺序锚定到具体对象字段或属性行。 */
export function anchorDraftFindings(
  findings: readonly DraftFinding[] | undefined,
  snapshotDraft: EditableObjectDraft,
  propertyRowKeys: readonly string[],
  savedProperties?: readonly SavedPropertyDraft[],
): AnchoredFinding[] {
  if (!findings || findings.length === 0) {
    return [];
  }

  const snapshotIndex = buildDraftLookupIndex(snapshotDraft);
  const rowKeyByStableId = new Map<string, string>();
  for (const prop of snapshotDraft.properties) {
    if (prop.stableId) {
      rowKeyByStableId.set(prop.stableId, prop.rowKey);
    }
  }
  if (savedProperties) {
    for (let i = 0; i < propertyRowKeys.length; i += 1) {
      const rowKey = propertyRowKeys[i];
      const savedProp = savedProperties[i];
      if (rowKey && savedProp?.stableId) {
        rowKeyByStableId.set(savedProp.stableId, rowKey);
      }
    }
  }

  const anchored: AnchoredFinding[] = [];
  for (let idx = 0; idx < findings.length; idx += 1) {
    const finding = findings[idx];
    if (!finding) {
      continue;
    }
    const parsed = parseDraftPointer(finding.pointer);
    let target: FindingTarget;

    const matchedRowKeyById = rowKeyByStableId.get(finding.stableId);
    if (matchedRowKeyById) {
      target = { kind: 'property', rowKey: matchedRowKeyById, field: parsed.field };
    } else if (parsed.propertyIndex !== null && propertyRowKeys[parsed.propertyIndex]) {
      target = {
        kind: 'property',
        rowKey: propertyRowKeys[parsed.propertyIndex] as string,
        field: parsed.field,
      };
    } else {
      target = { kind: 'object', field: parsed.field };
    }

    const capturedSignature = computeFindingFieldSignature(snapshotDraft, target, snapshotIndex);
    const id = `${finding.stableId}|${finding.pointer}|${finding.severity}|${finding.reason}|${idx}`;
    anchored.push({
      id,
      stableId: finding.stableId,
      pointer: finding.pointer,
      reason: finding.reason,
      severity: finding.severity,
      target,
      capturedSignature,
    });
  }

  return anchored;
}

/** 按当前最新草稿状态过滤已过时的后端问题：单次建索引，原属性行已删或原字段值已改的问题立即隐藏。 */
export function filterActiveFindings(
  findings: readonly AnchoredFinding[],
  currentDraft: EditableObjectDraft,
): AnchoredFinding[] {
  if (findings.length === 0) {
    return [];
  }
  const lookup = buildDraftLookupIndex(currentDraft);
  const active: AnchoredFinding[] = [];
  for (const finding of findings) {
    const { target } = finding;
    if (target.kind === 'property' && !lookup.byRowKey.has(target.rowKey)) {
      continue;
    }
    const currentSignature = computeFindingFieldSignature(currentDraft, target, lookup);
    if (currentSignature !== finding.capturedSignature) {
      continue;
    }
    active.push(finding);
  }
  return active;
}

/** 将问题定位转换为可读中文位置标签。 */
export function formatFindingLocation(
  finding: AnchoredFinding,
  draft: EditableObjectDraft,
): string {
  const objectFieldLabels: Record<string, string> = {
    name: '名称',
    apiName: 'API 名',
    icon: '图标',
    colorHue: '颜色',
    description: '说明',
    grain: '一条记录代表什么',
    source: '数据来源',
    primaryKey: '主键',
    title: '标题',
    dataScope: '数据范围',
    plantPropertyId: '范围属性',
    aliases: '别名',
    labels: '标签',
    implements: '实现接口',
    lookupRequires: '查找前提',
    scopedIdentifier: '编号末段',
    'scopedIdentifier/code': '编号末段 · 编号属性',
    'scopedIdentifier/businessDate': '编号末段 · 业务日属性',
    'scopedIdentifier/separator': '编号末段 · 分隔符',
    systemOfRecord: '权威来源',
    visibility: '可见性',
    status: '状态',
    deprecation: '停用信息',
    properties: '属性',
  };
  const propFieldLabels: Record<string, string> = {
    name: '名称',
    apiName: 'API 名',
    baseType: '类型',
    sharedProperty: '共享属性',
    valueType: '值类型',
    constraints: '值约束',
    source: '取值来源',
    description: '说明',
    sensitive: '敏感设置',
    role: '语义角色',
    plannedTimeOf: '对应计划时间',
    unit: '单位',
    displayFormat: '显示格式',
    visibility: '可见性',
    status: '状态',
    deprecation: '停用信息',
    searchable: '搜索设置',
    filterable: '筛选设置',
    aggregatable: '统计设置',
  };

  const { target } = finding;
  if (target.kind === 'property') {
    const { rowKey, field } = target;
    const prop = draft.properties.find((item) => item.rowKey === rowKey);
    const propName = prop?.name.trim() || prop?.apiName.trim() || '未命名属性';
    const fieldLabel = propFieldLabels[field];
    return fieldLabel ? `属性「${propName}」· ${fieldLabel}` : `属性「${propName}」`;
  }
  return objectFieldLabels[target.field] ?? '对象类型';
}

function formatObjectSource(source?: ObjectDraft['source']): string {
  if (source?.kind === 'action') {
    return '由行动供数';
  }
  if (source?.kind === 'table') {
    const mainName = source.main.namespace
      ? `${source.main.namespace}.${source.main.name}`
      : source.main.name;
    const extParts = (source.extensions ?? []).map((ext) => {
      const extName = ext.table.namespace
        ? `${ext.table.namespace}.${ext.table.name}`
        : ext.table.name;
      return `${extName}（键：${ext.key.name}）`;
    });
    return extParts.length > 0
      ? `主表 ${mainName}；扩展表：${extParts.join('、')}`
      : `主表 ${mainName}`;
  }
  return '未指定';
}

function formatPropertySource(
  source?: PropertyDraft['source'],
  tableSource?: ObjectDraft['source'],
): string {
  if (source?.kind === 'column') {
    const tableInfo =
      tableSource?.kind === 'table'
        ? resolveTableLabelInSource(tableSource, source.tableId)
        : null;
    const prefix = tableInfo ? `${tableInfo.label}.` : '';
    const tzPart = source.sourceTimezone ? ` · 时区 ${source.sourceTimezone}` : '';
    return `列 ${prefix}${source.name}（${source.nativeType}）${tzPart}`;
  }
  if (source?.kind !== 'action') {
    return '未指定';
  }
  return source.required ? '行动填写（必填）' : '行动填写';
}

function formatTriStateBoolean(value: boolean | undefined): string {
  if (value === true) {
    return '开启';
  }
  if (value === false) {
    return '关闭';
  }
  return '跟随默认';
}

function countPropertyBaseNames(
  props: readonly { readonly name?: string; readonly apiName?: string }[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const prop of props) {
    const base = prop.name?.trim() || prop.apiName?.trim() || '未命名属性';
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return counts;
}

function formatDisambiguatedPropLabel(
  prop: { readonly name?: string; readonly apiName?: string },
  index: number,
  nameCounts: ReadonlyMap<string, number>,
  forceApiSuffix = false,
): string {
  const base = prop.name?.trim() || prop.apiName?.trim() || '未命名属性';
  const api = prop.apiName?.trim() || '';
  if (forceApiSuffix || (nameCounts.get(base) ?? 0) > 1) {
    if (api && api !== base) {
      return `${base}（${api}）`;
    }
    return `${base}（第 ${index + 1} 项）`;
  }
  return base;
}

function formatChangedOrderSummary(
  latestItems: readonly string[],
  localItems: readonly string[],
): { latestText: string; localText: string } {
  const maxFull = 8;
  if (latestItems.length <= maxFull) {
    return {
      latestText: latestItems.join(' → '),
      localText: localItems.join(' → '),
    };
  }
  let firstDiff = 0;
  while (firstDiff < latestItems.length && latestItems[firstDiff] === localItems[firstDiff]) {
    firstDiff += 1;
  }
  let lastDiff = latestItems.length - 1;
  while (lastDiff > firstDiff && latestItems[lastDiff] === localItems[lastDiff]) {
    lastDiff -= 1;
  }
  const start = Math.max(0, firstDiff);
  const end = Math.min(latestItems.length, Math.min(lastDiff + 1, start + maxFull));
  const prefix = start > 0 ? '… → ' : '';
  const suffix = end < latestItems.length ? ' → …' : '';
  return {
    latestText: `${prefix}${latestItems.slice(start, end).join(' → ')}${suffix}`,
    localText: `${prefix}${localItems.slice(start, end).join(' → ')}${suffix}`,
  };
}

/** 构造 HTTP 412 版本冲突时“最新版本”与“我的输入”的完整差异，覆盖对象字段、引用标识、属性顺序与全部可编辑属性配置。 */
export function buildConflictDiffEntries(
  serverDoc: ObjectDraft,
  localDraft: EditableObjectDraft,
): ConflictDiffEntry[] {
  const localSerialized = serializeObjectDraft(localDraft, { includeObjectStableId: true }).document;
  const entries: ConflictDiffEntry[] = [];

  const serverProps = serverDoc.properties ?? [];
  const serverIndexById = new Map<string, number>();
  const serverById = new Map<string, PropertyDraft>();
  for (let i = 0; i < serverProps.length; i += 1) {
    const prop = serverProps[i];
    if (prop?.stableId) {
      serverById.set(prop.stableId, prop);
      serverIndexById.set(prop.stableId, i);
    }
  }
  const localIndexByRowKey = new Map<string, number>();
  const localByStableId = new Map<string, EditableProperty>();
  for (let i = 0; i < localDraft.properties.length; i += 1) {
    const prop = localDraft.properties[i];
    if (prop) {
      localIndexByRowKey.set(prop.rowKey, i);
      if (prop.stableId) {
        localByStableId.set(prop.stableId, prop);
      }
    }
  }
  const serverNameCounts = countPropertyBaseNames(serverProps);
  const localNameCounts = countPropertyBaseNames(localDraft.properties);

  const objectFields: ConflictFieldDiff[] = [];
  const compareScalar = (
    field: string,
    label: string,
    latest: string | undefined,
    local: string | undefined,
  ): void => {
    const latestText = latest ?? '';
    const localText = local ?? '';
    if (latestText === localText) {
      return;
    }
    objectFields.push({
      field,
      label,
      kind: !latestText ? 'added' : !localText ? 'removed' : 'changed',
      latestValue: latestText || '未填写',
      localValue: localText || '未填写',
    });
  };

  const comparePropertyRef = (
    field: string,
    label: string,
    serverRefId: string | undefined,
    localRef: PropertyRef | null,
  ): void => {
    const serverIdentity = serverRefId ? `id:${serverRefId}` : null;
    const localProp = resolvePropertyRef(localDraft, localRef);
    const localIdentity = localProp
      ? localProp.stableId
        ? `id:${localProp.stableId}`
        : `local:${localProp.rowKey}`
      : localRef?.fallbackStableId
        ? `id:${localRef.fallbackStableId}`
        : null;

    if (serverIdentity === localIdentity) {
      return;
    }

    const serverProp = serverRefId ? serverById.get(serverRefId) : undefined;
    const serverIdx = serverRefId ? (serverIndexById.get(serverRefId) ?? 0) : 0;
    const localIdx = localProp ? (localIndexByRowKey.get(localProp.rowKey) ?? 0) : 0;

    let latestLabel = !serverIdentity
      ? '未设置'
      : serverProp
        ? formatDisambiguatedPropLabel(serverProp, serverIdx, serverNameCounts)
        : '其他属性';
    let localLabel = !localIdentity
      ? '未设置'
      : localProp
        ? formatDisambiguatedPropLabel(localProp, localIdx, localNameCounts)
        : '其他属性';

    // 同名不同属性时追加 API 名或位置区分，避免误看成相同且不暴露内部稳定标识
    if (latestLabel === localLabel) {
      if (serverProp) {
        latestLabel = formatDisambiguatedPropLabel(serverProp, serverIdx, serverNameCounts, true);
      }
      if (localProp) {
        localLabel = formatDisambiguatedPropLabel(localProp, localIdx, localNameCounts, true);
      }
      if (latestLabel === localLabel) {
        latestLabel = `${latestLabel}（最新版本属性）`;
        localLabel = localProp && !localProp.stableId ? `${localLabel}（本地新增属性）` : `${localLabel}（本地属性）`;
      }
    }

    objectFields.push({
      field,
      label,
      kind: !serverIdentity ? 'added' : !localIdentity ? 'removed' : 'changed',
      latestValue: latestLabel,
      localValue: localLabel,
    });
  };

  compareScalar('name', '名称', serverDoc.name, localSerialized.name);
  compareScalar('apiName', 'API 名', serverDoc.apiName, localSerialized.apiName);
  compareScalar('description', '说明', serverDoc.description, localSerialized.description);
  compareScalar('grain', '一条记录代表什么', serverDoc.grain, localSerialized.grain);
  compareScalar(
    'source',
    '数据来源',
    formatObjectSource(serverDoc.source),
    formatObjectSource(localSerialized.source),
  );
  comparePropertyRef('primaryKey', '主键', serverDoc.primaryKey, localDraft.primaryKey);
  comparePropertyRef('title', '标题', serverDoc.title, localDraft.title);
  compareScalar(
    'dataScope',
    '数据范围',
    serverDoc.dataScope ? DATA_SCOPE_LABELS[serverDoc.dataScope] : '未设置',
    localSerialized.dataScope ? DATA_SCOPE_LABELS[localSerialized.dataScope] : '未设置',
  );
  comparePropertyRef(
    'plantPropertyId',
    '范围属性',
    serverDoc.plantPropertyId,
    localDraft.plantProperty,
  );
  compareScalar('icon', '图标', serverDoc.icon, localSerialized.icon);
  compareScalar(
    'colorHue',
    '颜色',
    serverDoc.colorHue == null ? '跟随分组' : String(serverDoc.colorHue),
    localSerialized.colorHue == null ? '跟随分组' : String(localSerialized.colorHue),
  );
  compareScalar(
    'aliases',
    '别名',
    (serverDoc.aliases ?? []).join('、'),
    (localSerialized.aliases ?? []).join('、'),
  );
  compareScalar(
    'systemOfRecord',
    '权威来源',
    serverDoc.systemOfRecord,
    localSerialized.systemOfRecord,
  );
  compareScalar(
    'visibility',
    '可见性',
    serverDoc.visibility ? DEFINITION_VISIBILITY_LABELS[serverDoc.visibility] : '',
    localSerialized.visibility ? DEFINITION_VISIBILITY_LABELS[localSerialized.visibility] : '',
  );
  compareScalar(
    'status',
    '状态',
    serverDoc.status ? DEFINITION_STATUS_LABELS[serverDoc.status] : '',
    localSerialized.status ? DEFINITION_STATUS_LABELS[localSerialized.status] : '',
  );
  if (
    JSON.stringify(serverDoc.status === 'deprecated' ? (serverDoc.deprecation ?? null) : null) !==
    JSON.stringify(
      localSerialized.status === 'deprecated' ? (localSerialized.deprecation ?? null) : null,
    )
  ) {
    const serverDepText = formatDeprecationSummaryForDiff(serverDoc.status, serverDoc.deprecation);
    const localDepText = formatDeprecationSummaryForDiff(
      localSerialized.status,
      localSerialized.deprecation,
    );
    objectFields.push({
      field: 'deprecation',
      label: '停用信息',
      kind:
        serverDoc.status !== 'deprecated'
          ? 'added'
          : localSerialized.status !== 'deprecated'
            ? 'removed'
            : 'changed',
      latestValue: serverDepText,
      localValue:
        localDepText === serverDepText ? `${localDepText}（替代项已变更）` : localDepText,
    });
  }
  const formatLabelsText = (labels: DefinitionLabels | undefined): string => {
    const clean = normalizeDefinitionLabels(labels);
    if (!clean) {
      return UNGROUPED_LABEL;
    }
    const primary = clean.primary ?? UNGROUPED_LABEL;
    return clean.others && clean.others.length > 0
      ? `${primary}（辅助：${clean.others.join('、')}）`
      : primary;
  };
  compareScalar(
    'labels',
    '标签',
    formatLabelsText(serverDoc.labels),
    formatLabelsText(localSerialized.labels),
  );
  const formatImplementsText = (impls: readonly InterfaceMapping[] | undefined): string => {
    if (!impls || impls.length === 0) {
      return '';
    }
    return impls
      .map(
        (m) =>
          `${m.interface}:${m.properties
            .map((p) => `${p.interfaceProperty}=${p.property}`)
            .sort()
            .join(',')}`,
      )
      .sort()
      .join(';');
  };
  if (
    formatImplementsText(serverDoc.implements) !==
    formatImplementsText(localSerialized.implements)
  ) {
    const serverCount = serverDoc.implements?.length ?? 0;
    const localCount = localSerialized.implements?.length ?? 0;
    objectFields.push({
      field: 'implements',
      label: '实现接口',
      kind: serverCount === 0 ? 'added' : localCount === 0 ? 'removed' : 'changed',
      latestValue: serverCount > 0 ? `已声明 ${serverCount} 个接口` : '未声明',
      localValue: localCount > 0 ? `已声明 ${localCount} 个接口` : '未声明',
    });
  }

  const formatLookupRequiresSig = (
    items: ObjectDraft['lookupRequires'] | undefined,
  ): string =>
    (items ?? [])
      .map((entry) => `${entry.property}:${entry.role?.trim() ?? ''}`)
      .join('|');
  const formatLookupRequiresDisplay = (
    items: ObjectDraft['lookupRequires'] | undefined,
    resolveLabel: (propertyId: string, index: number) => string,
  ): string => {
    if (!items || items.length === 0) {
      return '未设置';
    }
    return items
      .map((entry, idx) => {
        const propLabel = resolveLabel(entry.property, idx);
        const role = entry.role?.trim();
        return role ? `${propLabel}（角色 ${role}）` : propLabel;
      })
      .join(' → ');
  };
  if (
    formatLookupRequiresSig(serverDoc.lookupRequires) !==
    formatLookupRequiresSig(localSerialized.lookupRequires)
  ) {
    const serverReqs = serverDoc.lookupRequires ?? [];
    const localReqs = localSerialized.lookupRequires ?? [];
    objectFields.push({
      field: 'lookupRequires',
      label: '查找前提',
      kind:
        serverReqs.length === 0
          ? 'added'
          : localReqs.length === 0
            ? 'removed'
            : 'changed',
      latestValue: formatLookupRequiresDisplay(serverReqs, (propId, idx) => {
        const sp = serverById.get(propId);
        return sp
          ? formatDisambiguatedPropLabel(sp, serverIndexById.get(propId) ?? idx, serverNameCounts)
          : `外键属性 #${idx + 1}`;
      }),
      localValue: formatLookupRequiresDisplay(localReqs, (propId, idx) => {
        const lp = localByStableId.get(propId);
        return lp
          ? formatDisambiguatedPropLabel(lp, localIndexByRowKey.get(lp.rowKey) ?? idx, localNameCounts)
          : `外键属性 #${idx + 1}`;
      }),
    });
  }

  // 编号末段按整项比较（不得拆分拼接成员），任一侧已声明且整项或依赖状态变化时一并呈现
  if (serverDoc.scopedIdentifier || localSerialized.scopedIdentifier) {
    const serverScoped = serverDoc.scopedIdentifier;
    const localScoped = localSerialized.scopedIdentifier;
    const resolvedLocalPlantId =
      localDraft.dataScope === 'plant'
        ? (resolvePropertyRef(localDraft, localDraft.plantProperty)?.stableId ??
          localDraft.plantProperty?.fallbackStableId ??
          undefined)
        : undefined;
    let latestScopedText = formatScopedIdentifierConflictSummary({
      scopedIdentifier: serverScoped,
      dataScope: serverDoc.dataScope,
      plantPropertyId: serverDoc.plantPropertyId,
      properties: serverProps,
    });
    let localScopedText = formatScopedIdentifierConflictSummary({
      scopedIdentifier: localScoped,
      dataScope: localSerialized.dataScope,
      plantPropertyId: resolvedLocalPlantId,
      properties: localDraft.properties,
    });
    const scopedValueChanged = !areScopedIdentifiersEqual(serverScoped, localScoped);
    if (scopedValueChanged || latestScopedText !== localScopedText) {
      if (scopedValueChanged && latestScopedText === localScopedText) {
        latestScopedText = formatScopedIdentifierConflictSummary({
          scopedIdentifier: serverScoped,
          dataScope: serverDoc.dataScope,
          plantPropertyId: serverDoc.plantPropertyId,
          properties: serverProps,
          forcePositionSuffix: true,
        });
        localScopedText = formatScopedIdentifierConflictSummary({
          scopedIdentifier: localScoped,
          dataScope: localSerialized.dataScope,
          plantPropertyId: resolvedLocalPlantId,
          properties: localDraft.properties,
          forcePositionSuffix: true,
        });
        if (latestScopedText === localScopedText) {
          latestScopedText = `${latestScopedText}（最新版本）`;
          localScopedText = `${localScopedText}（我的输入）`;
        }
      }
      objectFields.push({
        field: 'scopedIdentifier',
        label: '编号末段',
        kind: !serverScoped ? 'added' : !localScoped ? 'removed' : 'changed',
        latestValue: latestScopedText,
        localValue: localScopedText,
      });
    }
  }

  // 检查共有属性相对顺序是否变化，避免仅调整属性顺序时误报“无差异”
  const serverCommon = serverProps.filter((prop): prop is PropertyDraft & { stableId: string } =>
    Boolean(prop.stableId && localByStableId.has(prop.stableId)),
  );
  const localCommon = localDraft.properties.filter(
    (prop): prop is EditableProperty & { stableId: string } =>
      Boolean(prop.stableId && serverById.has(prop.stableId)),
  );
  if (
    serverCommon.length >= 2 &&
    serverCommon.length === localCommon.length &&
    serverCommon.some((prop, idx) => prop.stableId !== localCommon[idx]?.stableId)
  ) {
    const latestOrderLabels = serverCommon.map((prop) =>
      formatDisambiguatedPropLabel(
        prop,
        serverIndexById.get(prop.stableId) ?? 0,
        serverNameCounts,
      ),
    );
    const localOrderLabels = localCommon.map((prop) =>
      formatDisambiguatedPropLabel(
        prop,
        localIndexByRowKey.get(prop.rowKey) ?? 0,
        localNameCounts,
      ),
    );
    const orderSummary = formatChangedOrderSummary(latestOrderLabels, localOrderLabels);
    objectFields.push({
      field: 'propertiesOrder',
      label: '属性顺序',
      kind: 'changed',
      latestValue: orderSummary.latestText,
      localValue: orderSummary.localText,
    });
  }

  if (objectFields.length > 0) {
    entries.push({
      id: 'object-main',
      category: '对象类型',
      name: localDraft.name.trim() || serverDoc.name?.trim() || '当前对象类型',
      kind: 'changed',
      fields: objectFields,
    });
  }

  const matchedServerIds = new Set<string>();

  for (let localIdx = 0; localIdx < localDraft.properties.length; localIdx += 1) {
    const localProp = localDraft.properties[localIdx];
    if (!localProp) {
      continue;
    }
    const serverProp = localProp.stableId ? serverById.get(localProp.stableId) : undefined;
    if (!serverProp) {
      entries.push({
        id: `prop-added-${localProp.rowKey}`,
        category: '属性',
        name: formatDisambiguatedPropLabel(localProp, localIdx, localNameCounts),
        kind: 'added',
        fields: [
          {
            field: 'summary',
            label: '属性内容',
            kind: 'added',
            latestValue: '无此属性',
            localValue: [
              localProp.apiName.trim() || null,
              localProp.baseType ? PROPERTY_BASE_TYPE_LABELS[localProp.baseType] : '未设类型',
              localProp.sourceKind === 'column' && localProp.columnBinding
                ? `列 ${localProp.columnBinding.name}（${localProp.columnBinding.nativeType}）`
                : localProp.sourceKind === 'action'
                  ? '行动填写'
                  : '未指定来源',
            ]
              .filter(Boolean)
              .join(' · '),
          },
        ],
      });
      continue;
    }

    if (localProp.stableId) {
      matchedServerIds.add(localProp.stableId);
    }
    const propFields: ConflictFieldDiff[] = [];
    const cmpProp = (
      field: string,
      label: string,
      latest: string | boolean | undefined,
      local: string | boolean | undefined,
    ): void => {
      const latestDisplay =
        typeof latest === 'boolean' ? (latest ? '是' : '否') : (latest ?? '') || '未填写';
      const localDisplay =
        typeof local === 'boolean' ? (local ? '是' : '否') : (local ?? '') || '未填写';
      if (latestDisplay === localDisplay) {
        return;
      }
      propFields.push({
        field,
        label,
        kind: 'changed',
        latestValue: latestDisplay,
        localValue: localDisplay,
      });
    };

    cmpProp('name', '名称', serverProp.name ?? '', localProp.name);
    cmpProp('apiName', 'API 名', serverProp.apiName ?? '', localProp.apiName.trim());
    cmpProp(
      'baseType',
      '类型',
      serverProp.baseType ? PROPERTY_BASE_TYPE_LABELS[serverProp.baseType] : '未设置',
      localProp.baseType ? PROPERTY_BASE_TYPE_LABELS[localProp.baseType] : '未设置',
    );
    cmpProp(
      'source',
      '取值来源',
      formatPropertySource(serverProp.source, serverDoc.source),
      localProp.sourceKind === 'column' && localProp.columnBinding
        ? formatPropertySource(sanitizeColumnBinding(localProp.columnBinding), localSerialized.source)
        : localProp.sourceKind === 'action'
          ? localProp.sourceRequired
            ? '行动填写（必填）'
            : '行动填写'
          : '未指定',
    );
    cmpProp('description', '说明', serverProp.description ?? '', localProp.description);
    cmpProp('sensitive', '敏感属性', Boolean(serverProp.sensitive), Boolean(localProp.sensitive));
    cmpProp(
      'role',
      '语义角色',
      serverProp.role ? PROPERTY_ROLE_LABELS[serverProp.role] : '未设置',
      localProp.role ? PROPERTY_ROLE_LABELS[localProp.role] : '未设置',
    );
    cmpProp('unit', '单位',
      serverProp.unit?.fixed
        ? serverProp.unit.fixed
        : serverProp.unit?.fromProperty
          ? `取自属性：${serverById.get(serverProp.unit.fromProperty)?.name || '其他属性'}`
          : '',
      localProp.unitFixed.trim()
        ? localProp.unitFixed.trim()
        : localProp.unitFromProperty
          ? `取自属性：${localByStableId.get(localProp.unitFromProperty)?.name || '其他属性'}`
          : '',
    );
    cmpProp(
      'sharedProperty',
      '共享属性',
      serverProp.sharedProperty ? '已绑定共享属性' : '本地属性',
      localProp.sharedProperty ? '已绑定共享属性' : '本地属性',
    );
    if (
      serverProp.sharedProperty &&
      localProp.sharedProperty &&
      serverProp.sharedProperty !== localProp.sharedProperty
    ) {
      propFields.push({
        field: 'sharedPropertyTarget',
        label: '共享属性引用',
        kind: 'changed',
        latestValue: '原共享属性',
        localValue: '已更换共享属性',
      });
    }
    if ((serverProp.valueType ?? '') !== (localProp.valueType ?? '')) {
      propFields.push({
        field: 'valueType',
        label: '值类型',
        kind: !serverProp.valueType ? 'added' : !localProp.valueType ? 'removed' : 'changed',
        latestValue: serverProp.valueType ? '已指定值类型' : '未指定',
        localValue: localProp.valueType ? '已指定值类型' : '未指定',
      });
    }
    const serverConstraintsText = formatConstraintsSummary(serverProp.constraints);
    const localConstraintsText = formatConstraintsSummary(
      normalizePropertyConstraints(localProp.constraints, localProp.baseType),
    );
    if (
      JSON.stringify(serverProp.constraints ?? null) !==
      JSON.stringify(normalizePropertyConstraints(localProp.constraints, localProp.baseType) ?? null)
    ) {
      propFields.push({
        field: 'constraints',
        label: '本地值约束',
        kind: !serverConstraintsText ? 'added' : !localConstraintsText ? 'removed' : 'changed',
        latestValue: serverConstraintsText || '无',
        localValue: localConstraintsText || '无',
      });
    }
    if ((serverProp.plannedTimeOf ?? '') !== (localProp.plannedTimeOf ?? '')) {
      propFields.push({
        field: 'plannedTimeOf',
        label: '对应计划时间',
        kind: !serverProp.plannedTimeOf ? 'added' : !localProp.plannedTimeOf ? 'removed' : 'changed',
        latestValue: serverProp.plannedTimeOf
          ? (serverById.get(serverProp.plannedTimeOf)?.name || '已指定')
          : '未指定',
        localValue: localProp.plannedTimeOf
          ? (localByStableId.get(localProp.plannedTimeOf)?.name || '已指定')
          : '未指定',
      });
    }
    cmpProp('displayFormat', '显示格式', serverProp.displayFormat ?? '', localProp.displayFormat.trim());
    cmpProp(
      'visibility',
      '可见性',
      serverProp.visibility ? DEFINITION_VISIBILITY_LABELS[serverProp.visibility] : '未设置',
      localProp.visibility ? DEFINITION_VISIBILITY_LABELS[localProp.visibility] : '未设置',
    );
    cmpProp(
      'searchable',
      '允许搜索',
      formatTriStateBoolean(serverProp.searchable),
      formatTriStateBoolean(localProp.searchable),
    );
    cmpProp(
      'filterable',
      '允许筛选',
      formatTriStateBoolean(serverProp.filterable),
      formatTriStateBoolean(localProp.filterable),
    );
    cmpProp(
      'aggregatable',
      '允许统计',
      formatTriStateBoolean(serverProp.aggregatable),
      formatTriStateBoolean(localProp.aggregatable),
    );
    cmpProp(
      'status',
      '状态',
      serverProp.status ? DEFINITION_STATUS_LABELS[serverProp.status] : '试用',
      localProp.status ? DEFINITION_STATUS_LABELS[localProp.status] : '试用',
    );
    if (
      JSON.stringify(serverProp.status === 'deprecated' ? (serverProp.deprecation ?? null) : null) !==
      JSON.stringify(localProp.status === 'deprecated' ? (localProp.deprecation ?? null) : null)
    ) {
      const serverDepText = formatDeprecationSummaryForDiff(
        serverProp.status,
        serverProp.deprecation,
        (id) => serverById.get(id)?.name?.trim() || null,
      );
      const localDepText = formatDeprecationSummaryForDiff(
        localProp.status,
        localProp.deprecation,
        (id) => localByStableId.get(id)?.name?.trim() || null,
      );
      propFields.push({
        field: 'deprecation',
        label: '停用信息',
        kind:
          serverProp.status !== 'deprecated'
            ? 'added'
            : localProp.status !== 'deprecated'
              ? 'removed'
              : 'changed',
        latestValue: serverDepText,
        localValue:
          localDepText === serverDepText ? `${localDepText}（替代项已变更）` : localDepText,
      });
    }

    if (propFields.length > 0) {
      entries.push({
        id: `prop-changed-${localProp.rowKey}`,
        category: '属性',
        name: formatDisambiguatedPropLabel(localProp, localIdx, localNameCounts),
        kind: 'changed',
        fields: propFields,
      });
    }
  }

  for (let serverIdx = 0; serverIdx < serverProps.length; serverIdx += 1) {
    const serverProp = serverProps[serverIdx];
    if (serverProp?.stableId && !matchedServerIds.has(serverProp.stableId)) {
      entries.push({
        id: `prop-removed-${serverProp.stableId}`,
        category: '属性',
        name: formatDisambiguatedPropLabel(serverProp, serverIdx, serverNameCounts),
        kind: 'removed',
        fields: [
          {
            field: 'summary',
            label: '属性内容',
            kind: 'removed',
            latestValue: [
              serverProp.apiName || null,
              serverProp.baseType ? PROPERTY_BASE_TYPE_LABELS[serverProp.baseType] : '未设类型',
            ]
              .filter(Boolean)
              .join(' · '),
            localValue: '已移除',
          },
        ],
      });
    }
  }

  return entries;
}
