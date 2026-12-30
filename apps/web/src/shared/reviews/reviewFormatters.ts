// 建模历史与审批展示纯函数：将定义种类、任务状态、上版变化、字段指针与结构值转为业务中文，不展示内部编号或生硬 JSON。
import type { SessionDomain } from '../api/requests';
import type {
  ApprovalTask,
  CheckRun,
  ReviewFieldChange,
  SubmissionItem,
} from '../api/reviews';
import { entityColors } from '../domainColor';
import type { StatusTone } from '../ui/StatusDot';
import { shapes } from '../visuals/shapes';

export type FieldDiffKind = 'added' | 'removed' | 'changed';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFINITION_KIND_LABELS: Record<string, string> = {
  objectType: '对象类型',
  linkType: '链接类型',
  interface: '接口',
  sharedProperty: '共享属性',
  valueType: '值类型',
  actionType: '行动类型',
  function: '函数',
  query: '查询',
  rule: '规则',
};

const TASK_STATUS_META: Record<
  ApprovalTask['status'],
  { label: string; tone: StatusTone }
> = {
  pending: { label: '待审批', tone: 'warn' },
  approved: { label: '已批准', tone: 'ok' },
  rejected: { label: '已驳回', tone: 'bad' },
  cancelled: { label: '已撤销', tone: 'idle' },
  reused: { label: '沿用原批准', tone: 'ok' },
};

const DIFFERENCE_META: Record<
  SubmissionItem['difference'],
  { symbol: string; label: string; kind: FieldDiffKind }
> = {
  created: { symbol: '+', label: '新增', kind: 'added' },
  changed: { symbol: '~', label: '修改', kind: 'changed' },
  removed: { symbol: '−', label: '移除', kind: 'removed' },
  unchanged: { symbol: '·', label: '内容未变', kind: 'changed' },
};

const CHECK_RUN_STATE_META: Record<
  CheckRun['state'],
  { label: string; tone: StatusTone }
> = {
  queued: { label: '排队检查中', tone: 'info' },
  running: { label: '正在检查', tone: 'info' },
  complete: { label: '检查完成', tone: 'ok' },
  failed: { label: '检查失败', tone: 'bad' },
  timeout: { label: '检查超时', tone: 'warn' },
};

const POINTER_SEGMENT_LABELS: Record<string, string> = {
  name: '名称',
  icon: '图标',
  colorHue: '颜色',
  apiName: '接口标识',
  aliases: '别名',
  description: '说明',
  status: '生命周期状态',
  visibility: '展示级别',
  labels: '标签',
  primary: '主标签',
  others: '辅助标签',
  domainId: '所属分组',
  kind: '定义类型',
  grain: '记录粒度',
  systemOfRecord: '权威系统',
  source: '数据来源',
  main: '主表',
  extensions: '扩展表',
  table: '数据表',
  tableName: '数据表',
  namespace: '命名空间',
  key: '关联键',
  column: '数据列',
  fromColumn: '起点列',
  toColumn: '终点列',
  nativeType: '源列类型',
  sourceTimezone: '源端时区',
  primaryKey: '主键属性',
  title: '标题属性',
  dataScope: '数据可见范围',
  plantPropertyId: '范围属性',
  plant: '范围值',
  lookupRequires: '查找条件',
  scopedIdentifier: '编号末段',
  code: '编号属性',
  businessDate: '业务日属性',
  separator: '分隔符',
  properties: '属性',
  implements: '实现接口',
  interface: '接口',
  interfaceProperty: '接口属性',
  property: '映射属性',
  baseType: '基础类型',
  valueType: '值类型',
  sharedProperty: '共享属性',
  constraints: '约束条件',
  oneOf: '允许值',
  range: '取值范围',
  min: '最小值',
  max: '最大值',
  pattern: '格式规则',
  unit: '单位',
  fixed: '固定单位',
  fromProperty: '单位来源属性',
  role: '语义角色',
  displayFormat: '展示格式',
  plannedTimeOf: '对应实际时间属性',
  searchable: '可搜索',
  filterable: '可筛选',
  aggregatable: '可聚合',
  sensitive: '敏感属性',
  required: '必填',
  scale: '小数位数',
  from: '起点对象',
  to: '终点对象',
  cardinality: '数量关系',
  ends: '两端含义',
  sentence: '关系描述',
  objectType: '对象类型',
  attribution: '分摊规则',
  basis: '分摊依据',
  stableId: '稳定标识',
  tableId: '表标识',
  tableUuid: '表标识',
  schemaId: '结构版本',
  fieldId: '列标识',
  template: '执行方式',
  parameters: '参数',
  parameter: '参数',
  target: '目标对象',
  default: '默认值',
  fromObject: '取自对象',
  candidates: '候选范围',
  object: '对象',
  submitTime: '提交时刻写入',
  conditions: '提交条件',
  left: '比较项',
  op: '运算方式',
  right: '比较值',
  values: '允许值',
  message: '不满足时提示',
  submitRoles: '可提交人',
  notifyRoles: '站内通知对象',
  toolDescription: '工具说明',
  comparableGroup: '可比组',
  category: '业务用途',
  implementation: '实现',
  package: '来源包',
  version: '版本',
  entry: '入口',
  manifest: '清单摘要',
  artifact: '制品摘要',
  module: '模块',
  function: '函数',
  dependencies: '依赖项',
  validFrom: '生效时间',
  validUntil: '失效时间',
  appliesAt: '适用时刻',
  inputs: '输入',
  outputs: '输出',
  type: '类型',
  cutoff: '截止依据',
  cases: '分支',
  when: '满足条件',
  milliseconds: '毫秒数',
  metric: '指标口径',
  direction: '优劣方向',
  forecast: '允许预报',
  standard: '比较标准',
  group: '可比组',
  mandatory: '强制标准',
  preferences: '可选偏好',
  defaultMetric: '默认标准',
  view: '视图',
  columns: '列映射',
  catalog: '目录',
  database: '数据库',
  operation: '查询方式',
  request: '查询内容',
  objectSet: '对象集',
  where: '筛选条件',
  select: '选择字段',
  groupBy: '分组依据',
  metrics: '统计项',
  aggregate: '聚合',
  objects: '明细对象',
  link: '链接',
  start: '方向',
  input: '输入项',
  field: '输入字段',
  measure: '度量',
  then: '满足时',
  otherwise: '否则',
  endExclusive: '结束时刻（不含）',
  rounding: '取整方式',
  constant: '常量',
  id: '标识',
  createSha256: '视图摘要',
  fromLink: '起点链接',
  toLink: '终点链接',
  deprecation: '停用设置',
  deprecated: '停用设置',
  reason: '原因',
  deadline: '期限',
  until: '期限',
  replacement: '替代项',
  replacedBy: '替代项',
  replaced_by: '替代项',
  replacementId: '替代项',
  replacedById: '替代项',
  replaced: '替代项',
  noReplacementReason: '无替代理由',
  no_replacement_reason: '无替代理由',
  automatic: '随对象自动停用',
  remove: '移除标记',
  value: '取值',
  label: '显示名称',
};

const POINTER_SEGMENT_LABELS_NORMALIZED: Record<string, string> = Object.fromEntries(
  Object.entries(POINTER_SEGMENT_LABELS).map(([key, label]) => [
    key.replace(/[_-]/g, '').toLowerCase(),
    label,
  ]),
);

const ENUM_VALUE_LABELS: Record<string, Record<string, string>> = {
  status: {
    trial: '试用',
    active: '正式',
    deprecated: '已停用',
  },
  visibility: {
    prominent: '突出显示',
    normal: '常规显示',
    hidden: '默认隐藏',
  },
  baseType: {
    string: '文本',
    integer: '整数',
    decimal: '小数',
    boolean: '布尔',
    date: '日期',
    timestamp: '时间戳',
  },
  role: {
    code: '编码',
    name: '名称',
    status: '状态',
    plannedTime: '计划时间',
    actualTime: '实际时间',
    deadline: '截止时间',
    quantity: '数量',
    amount: '金额',
  },
  cardinality: {
    oneToOne: '一对一',
    oneToMany: '一对多',
    manyToMany: '多对多',
  },
  dataScope: {
    plant: '按授权范围',
    domain: '组内共享',
  },
  template: { createObject: '新建对象', modifyObject: '修改对象' },
  submitRoles: { modeler: '建模者', businessUser: '业务人员' },
  notifyRoles: { modeler: '建模者', businessUser: '业务人员' },
  category: { rule: '业务规则', metric: '指标口径' },
  operation: { objects: '明细查询', aggregate: '统计查询' },
  basis: { even: '平均分摊' },
  start: { from: '从起点出发', to: '从终点出发' },
  direction: { min: '越小越好', max: '越大越好' },
  op: {
    add: '相加', subtract: '相减', and: '且', or: '或', if: '条件判断', le: '小于等于',
    elapsed: '时间差', within: '在区间内', eq: '等于', ne: '不等于', neq: '不等于', lt: '小于', lte: '小于等于',
    gt: '大于', gte: '大于等于', in: '属于', notIn: '不属于',
    isNull: '为空', notNull: '不为空', isNotNull: '不为空', contains: '包含',
    count: '计数', countDistinct: '去重计数', sum: '求和', avg: '平均值',
    min: '最小值', max: '最大值',
  },
  type: {
    string: '文本', integer: '整数', decimal: '小数', boolean: '布尔',
    date: '日期', timestamp: '时间戳', duration: '时长', objects: '对象集合',
  },
  icon: Object.fromEntries(Object.entries(shapes).map(([key, [label]]) => [key, label])),
  kind: {
    python: 'Python 函数',
    expression: '表达式函数',
    view: '视图查询',
    attribution: '分摊规则',
    table: '数据表',
    action: '行动写入',
    column: '数据列',
    fk: '外键关联',
    joinTable: '关联表',
    via: '中间对象',
    ...DEFINITION_KIND_LABELS,
  },
};

const HIDDEN_OBJECT_KEYS = new Set([
  'stableId',
  'tableId',
  'tableUuid',
  'schemaId',
  'fieldId',
  'contentId',
]);

/** 将定义类型标识转为中文名称。 */
export function formatDefinitionKindLabel(kind: string): string {
  return DEFINITION_KIND_LABELS[kind] ?? '定义';
}

/** 返回审批任务状态对应的中文标签与色调。 */
export function getApprovalTaskStatusMeta(
  status: ApprovalTask['status'],
): { label: string; tone: StatusTone } {
  return TASK_STATUS_META[status];
}

/** 返回送审项差异类别的符号、中文标签与样式类型。 */
export function getSubmissionDifferenceMeta(
  difference: SubmissionItem['difference'],
): { symbol: string; label: string; kind: FieldDiffKind } {
  return DIFFERENCE_META[difference];
}

/** 将送审项相对上一版的变化标记合并去重：合并等价的正文/有效内容变化，仅保留不同维度的依赖或继承提示。 */
export function formatSincePreviousTags(
  tags: readonly SubmissionItem['changesSincePrevious'][number][],
): string[] {
  if (tags.length === 0) {
    return [];
  }
  const set = new Set(tags);
  const result: string[] = [];

  if (set.has('added')) {
    result.push('较上版新增');
  } else if (set.has('body') || set.has('effective')) {
    result.push('内容已更新');
  }

  if (set.has('dependencies')) {
    result.push('关联依赖有变化');
  }
  if (set.has('automaticLinks')) {
    result.push('自动关联链接有变化');
  }
  if (set.has('newType')) {
    result.push('引用的新建类型已变');
  }
  return result;
}

/** 返回检查运行状态对应的中文标签与色调。 */
export function getCheckRunStateMeta(
  state: CheckRun['state'],
): { label: string; tone: StatusTone } {
  return CHECK_RUN_STATE_META[state];
}

/** 构造可见分组编号到名称的查找表。 */
export function buildDomainNameMap(domains: readonly SessionDomain[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const domain of domains) {
    map.set(domain.id, domain.name);
  }
  return map;
}

function unescapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function splitPointerSegments(pointer: string): string[] {
  const trimmed = pointer.trim();
  if (!trimmed || trimmed === '/') {
    return [];
  }
  return trimmed
    .replace(/^\/+/, '')
    .split('/')
    .map(unescapeJsonPointerSegment)
    .filter((segment) => segment.length > 0);
}

/** 将 JSON Pointer 字段路径转为面向业务人员的中文名称，不泄露原始斜杠指针或 UUID。 */
export function formatFieldPointerLabel(pointer: string): string {
  const segments = splitPointerSegments(pointer);
  if (segments.length === 0) {
    return '定义内容';
  }
  const parts: string[] = [];
  for (const segment of segments) {
    if (UUID_PATTERN.test(segment)) {
      continue;
    }
    if (/^\d+$/.test(segment)) {
      const index = Number.parseInt(segment, 10);
      parts.push(`第 ${index + 1} 项`);
      continue;
    }
    const mapped =
      (Object.hasOwn(POINTER_SEGMENT_LABELS, segment) ? POINTER_SEGMENT_LABELS[segment] : undefined) ??
      POINTER_SEGMENT_LABELS_NORMALIZED[segment.replace(/[_-]/g, '').toLowerCase()];
    if (mapped) {
      parts.push(mapped);
    } else {
      parts.push(segment);
    }
  }
  return parts.length > 0 ? parts.join(' · ') : '定义内容';
}

function getLeafPointerKey(pointer: string): string {
  const segments = splitPointerSegments(pointer);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg && !UUID_PATTERN.test(seg) && !/^\d+$/.test(seg)) {
      return seg;
    }
  }
  return '';
}

function formatStructuredValue(
  value: unknown,
  fieldKey: string,
  domainNameById?: ReadonlyMap<string, string>,
  depth = 0,
  resourceNameById?: ReadonlyMap<string, string>,
  inDeprecationContext = false,
): string {
  if (value === null || value === undefined || value === '') {
    return '（空）';
  }
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  if (fieldKey === 'colorHue' && (typeof value === 'number' || typeof value === 'string')) {
    return entityColors.find(([hue]) => hue === Number(value))?.[1] ?? `自定义色相 ${String(value)}°`;
  }
  if (typeof value === 'number') {
    return String(value);
  }
  if (typeof value === 'string') {
    if (fieldKey === 'separator') {
      return value.length > 0 ? value : '（空）';
    }
    const trimmed = value.trim();
    if (!trimmed) {
      return '（空）';
    }
    if (fieldKey === 'domainId') {
      return domainNameById?.get(trimmed) ?? '其他分组';
    }
    const enumTable = ENUM_VALUE_LABELS[fieldKey];
    if (enumTable && Object.hasOwn(enumTable, trimmed)) {
      return enumTable[trimmed] as string;
    }
    if (UUID_PATTERN.test(trimmed)) {
      const normalizedField = fieldKey.replace(/[_-]/g, '').toLowerCase();
      if (
        inDeprecationContext ||
        normalizedField === 'replacedby' ||
        normalizedField === 'replacement' ||
        normalizedField === 'replacementid' ||
        normalizedField === 'replacedbyid' ||
        normalizedField === 'replaced'
      ) {
        return resourceNameById?.get(trimmed) ?? '已指定替代项';
      }
      if (
        fieldKey === 'code' ||
        fieldKey === 'businessDate' ||
        fieldKey === 'plantPropertyId'
      ) {
        return resourceNameById?.get(trimmed) ?? '已关联属性';
      }
      return resourceNameById?.get(trimmed) ?? domainNameById?.get(trimmed) ?? '已关联项';
    }
    return trimmed;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '无';
    }
    const formatted = value
      .map((entry) =>
        formatStructuredValue(
          entry,
          fieldKey,
          domainNameById,
          depth + 1,
          resourceNameById,
          inDeprecationContext,
        ),
      )
      .filter((text) => text !== '（空）');
    return formatted.length > 0 ? formatted.join('、') : '无';
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (depth >= 2) {
      if (typeof record.name === 'string' && record.name.trim()) {
        return record.name.trim();
      }
      if (typeof record.label === 'string' && record.label.trim()) {
        return record.label.trim();
      }
      if (typeof record.value === 'string' && record.value.trim()) {
        return record.value.trim();
      }
      return '已配置';
    }
    // 编号末段按固定业务顺序展开（编号属性、业务日属性、分隔符），避免技术字段顺序与原始 JSON
    if (fieldKey === 'scopedIdentifier') {
      const orderedKeys = ['code', 'businessDate', 'separator'] as const;
      const scopedEntries: string[] = [];
      for (const key of orderedKeys) {
        const entryVal = record[key];
        if (entryVal === undefined || entryVal === null || entryVal === '') {
          continue;
        }
        const keyLabel = POINTER_SEGMENT_LABELS[key] ?? key;
        const valText = formatStructuredValue(
          entryVal,
          key,
          domainNameById,
          depth + 1,
          resourceNameById,
          inDeprecationContext,
        );
        if (valText !== '（空）') {
          scopedEntries.push(`${keyLabel}：${valText}`);
        }
      }
      if (scopedEntries.length > 0) {
        return scopedEntries.join('；');
      }
      return '已配置';
    }
    // 允许值条目 { value, label } 优先渲染“标签（取值）”
    if (typeof record.value === 'string' && Object.keys(record).every((k) => k === 'value' || k === 'label')) {
      const label = typeof record.label === 'string' ? record.label.trim() : '';
      return label && label !== record.value ? `${label}（${record.value}）` : record.value;
    }
    const entries: string[] = [];
    for (const [key, entryVal] of Object.entries(record)) {
      if (entryVal === undefined || entryVal === null || entryVal === '') {
        continue;
      }
      if (HIDDEN_OBJECT_KEYS.has(key)) {
        continue;
      }
      const keyLabel =
        POINTER_SEGMENT_LABELS[key] ??
        POINTER_SEGMENT_LABELS_NORMALIZED[key.replace(/[_-]/g, '').toLowerCase()] ??
        key;
      const valText = formatStructuredValue(
        entryVal,
        key,
        domainNameById,
        depth + 1,
        resourceNameById,
        inDeprecationContext || key === 'deprecation' || key === 'deprecated',
      );
      if (valText !== '（空）') {
        entries.push(`${keyLabel}：${valText}`);
      }
    }
    if (entries.length > 0) {
      return entries.join('；');
    }
    return '已配置';
  }
  return '—';
}

function tryParseJson(raw: string): { parsed: boolean; value: unknown } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { parsed: false, value: raw };
  }
  const first = trimmed[0];
  const mightBeJson =
    first === '{' ||
    first === '[' ||
    first === '"' ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null';
  if (!mightBeJson) {
    return { parsed: false, value: raw };
  }
  try {
    return { parsed: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { parsed: false, value: raw };
  }
}

/** 将送审字段差异中的改前或改后值转为可读业务文本，避免生硬 JSON 与内部标识。 */
export function formatReviewFieldValue(
  raw: string | undefined,
  pointer: string,
  domainNameById?: ReadonlyMap<string, string>,
  resourceNameById?: ReadonlyMap<string, string>,
): string {
  if (raw === undefined) {
    return '—';
  }
  const leafKey = getLeafPointerKey(pointer);
  if (leafKey === 'separator') {
    if (raw === '' || raw === 'null') {
      return '（空）';
    }
    if (raw.length >= 2 && raw[0] === '"' && raw[raw.length - 1] === '"') {
      const { parsed, value } = tryParseJson(raw);
      if (parsed && typeof value === 'string') {
        return value.length > 0 ? value : '（空）';
      }
    }
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') {
    return '（空）';
  }
  const segments = splitPointerSegments(pointer);
  const inDeprecationContext = segments.some(
    (seg) => seg === 'deprecation' || seg === 'deprecated',
  );
  const { parsed, value } = tryParseJson(trimmed);
  if (parsed) {
    return formatStructuredValue(
      value,
      leafKey,
      domainNameById,
      0,
      resourceNameById,
      inDeprecationContext,
    );
  }
  return formatStructuredValue(
    trimmed,
    leafKey,
    domainNameById,
    0,
    resourceNameById,
    inDeprecationContext,
  );
}

/** 根据改前、改后是否存在判定单个字段的新增/删除/修改类别。 */
export function classifyFieldChange(field: ReviewFieldChange): FieldDiffKind {
  const hasBefore = field.before !== undefined;
  const hasAfter = field.after !== undefined;
  if (!hasBefore && hasAfter) {
    return 'added';
  }
  if (hasBefore && !hasAfter) {
    return 'removed';
  }
  return 'changed';
}

/** 格式化字段变更徽标的符号与中文文案。 */
export function getFieldDiffBadgeMeta(kind: FieldDiffKind): { symbol: string; label: string } {
  if (kind === 'added') {
    return { symbol: '+', label: '新增' };
  }
  if (kind === 'removed') {
    return { symbol: '−', label: '删除' };
  }
  return { symbol: '~', label: '修改' };
}
