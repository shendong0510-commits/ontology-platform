// 规则与口径纯业务逻辑：标签映射、引用名称解析、换版差异业务化呈现、表单状态校验、预检载荷装配与列表位置记忆。
import { formatChangeTimestamp } from '../../../shared/api/changes';
import type { DefinitionNameCheck } from '../../../shared/api/definitions';
import type {
  AttributionBasis,
  AttributionDraft,
  AttributionPreview,
  AttributionProposal,
  DefinitionLabels,
  DefinitionStatus,
  FunctionDraft,
  FunctionEntry,
  FunctionInput,
  FunctionLink,
  FunctionOutput,
  FunctionPreview,
  FunctionProposal,
  FunctionReferenceMap,
  FunctionSource,
  MetricGroup,
  RuleListCursorState,
  RuleOrQueryPreview,
  SavedAttributionDraft,
  SavedFunctionDraft,
} from '../../../shared/api/rules';
import { formatExpressionCasesSummary } from '../../../shared/reviews/expression';

export { formatExpressionCasesSummary, formatExpressionNode } from '../../../shared/reviews/expression';

export const RULE_CATEGORY_LABELS: Record<'rule' | 'metric', string> = {
  rule: '业务规则',
  metric: '指标口径',
};

export const RULE_IMPL_KIND_LABELS: Record<FunctionEntry['implementation'], string> = {
  expression: '表达式',
  python: 'Python',
  view: 'Doris 视图',
  attribution: '分摊规则',
};

export const ENTRY_TYPE_LABELS: Record<FunctionEntry['implementation'], string> = {
  expression: '表达式函数',
  python: 'Python 函数',
  view: '视图查询',
  attribution: '分摊规则',
};

export const RULE_STATUS_LABELS: Record<DefinitionStatus, string> = {
  trial: '试用',
  active: '正式',
  deprecated: '停用',
};

export const RULE_VALUE_TYPE_LABELS: Record<
  'string' | 'integer' | 'decimal' | 'boolean' | 'date' | 'timestamp' | 'objects' | 'duration',
  string
> = {
  string: '文本',
  integer: '整数',
  decimal: '小数',
  boolean: '是/否',
  date: '日期',
  timestamp: '时间',
  objects: '对象列表',
  duration: '时长',
};

export const RULE_AGGREGATE_OP_LABELS: Record<
  'count' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max',
  string
> = {
  count: '计数',
  countDistinct: '去重计数',
  sum: '求和',
  avg: '求平均',
  min: '最小值',
  max: '最大值',
};

export const METRIC_DIRECTION_LABELS: Record<'min' | 'max', string> = {
  min: '越小越好',
  max: '越大越好',
};

export const NONE_OPTION_VALUE = '__none__';
export const TOP_API_NAME_PATTERN = /^[A-Z][A-Za-z0-9]{0,63}$/;

const TIME_UNIT_LABELS: Record<string, string> = {
  second: '秒',
  minute: '分钟',
  hour: '小时',
  day: '天',
};

const FILTER_OP_LABELS: Record<string, string> = {
  eq: '=',
  neq: '≠',
  lt: '<',
  lte: '≤',
  gt: '>',
  gte: '≥',
  in: '属于',
  notIn: '不属于',
  contains: '包含',
  isNull: '为空',
  isNotNull: '非空',
};

export type RuleApiNameCheckState =
  | 'idle'
  | 'checking'
  | DefinitionNameCheck['result']
  | 'error';

export interface OutputMetricFormRow {
  readonly direction: 'min' | 'max' | '';
  readonly forecast: boolean;
  readonly standard: string;
}

export interface RuleFormState {
  readonly name: string;
  readonly apiName: string;
  readonly aliasesText: string;
  readonly description: string;
  readonly category: 'rule' | 'metric';
  readonly outputMetrics: Readonly<Record<string, OutputMetricFormRow>>;
  readonly mandatory: string | null;
  readonly preferences: readonly string[];
  readonly defaultMetric: string | null;
}

export interface RuleFieldIssue {
  readonly pointer: string;
  readonly fieldName: string;
  readonly label: string;
  readonly reason: string;
}

export interface RuleFieldWarning {
  readonly fieldName: string;
  readonly label: string;
  readonly reason: string;
}

export interface FunctionDiffRow {
  readonly key: string;
  readonly label: string;
  readonly before: string;
  readonly after: string;
}

export interface RuleScopeDescriptor {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly release: number | null;
  readonly changeSetId: string | null;
}

export interface ScopedRuleListState {
  readonly searchInput: string;
  readonly appliedSearch: string;
  readonly cursorStack: ReadonlyArray<RuleListCursorState>;
  readonly pageIndex: number;
  readonly scrollTop: number;
}

const scopedListStore = new Map<string, ScopedRuleListState>();

export function buildRuleScopeKey(scope: RuleScopeDescriptor): string {
  return `${scope.memberId}:${scope.authzGeneration}:${scope.domainScope ?? 'none'}:${scope.release ?? 'none'}:${scope.changeSetId ?? 'pub'}`;
}

export function getScopedRuleListState(scope: RuleScopeDescriptor): ScopedRuleListState | null {
  return scopedListStore.get(buildRuleScopeKey(scope)) ?? null;
}

export function setScopedRuleListState(
  scope: RuleScopeDescriptor,
  state: ScopedRuleListState,
): void {
  scopedListStore.set(buildRuleScopeKey(scope), state);
}

export function pruneOtherRuleAuthScopes(memberId: string, authzGeneration: number): void {
  const prefix = `${memberId}:${authzGeneration}:`;
  for (const key of scopedListStore.keys()) {
    if (!key.startsWith(prefix)) {
      scopedListStore.delete(key);
    }
  }
}

/** 校验顶层函数 API 名格式（大驼峰 ASCII，最长 64）。 */
export function validateRuleApiNameFormat(raw: string): string | null {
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

/** 解析以逗号、顿号或换行分隔的别名文本，自动去重。 */
export function parseAliasesText(raw: string): string[] | undefined {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[,，、\n]/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result.length > 0 ? result : undefined;
}

/** 格式化长 SHA-256 摘要用于首屏或对比概览，完整摘要在展开区提供。 */
export function formatDigestShort(digest: string | null | undefined): string {
  const trimmed = digest?.trim();
  if (!trimmed) {
    return '无';
  }
  if (trimmed.length <= 16) {
    return trimmed;
  }
  return `${trimmed.slice(0, 10)}…${trimmed.slice(-6)}`;
}

/** 格式化列表中的输入/输出标签概览。 */
export function formatFunctionLabelsSummary(
  labels: readonly string[] | undefined,
  emptyText = '—',
): string {
  if (!labels || labels.length === 0) {
    return emptyText;
  }
  return labels.join('、');
}

/** 格式化类型、单位与时长刻度。 */
export function formatTypeWithUnit(
  type: FunctionInput['type'] | FunctionOutput['type'],
  unit?: string,
  milliseconds?: number,
): string {
  const base = RULE_VALUE_TYPE_LABELS[type] ?? type;
  const cleanUnit = unit?.trim();
  if (type === 'duration' && typeof milliseconds === 'number') {
    const scaleText = formatMillisecondsScale(milliseconds);
    return cleanUnit ? `${base}（${cleanUnit} · ${scaleText}）` : `${base}（${scaleText}）`;
  }
  return cleanUnit ? `${base} · ${cleanUnit}` : base;
}

function formatMillisecondsScale(ms: number): string {
  if (ms === 86_400_000) {
    return '按天';
  }
  if (ms === 3_600_000) {
    return '按小时';
  }
  if (ms === 60_000) {
    return '按分钟';
  }
  if (ms === 1_000) {
    return '按秒';
  }
  return `${ms} ms/单位`;
}

/** 格式化函数有效区间。 */
export function formatValidRange(
  validFrom: string | undefined,
  validUntil: string | undefined,
  businessTimezone?: string | null,
): string {
  if (!validFrom) {
    return '—';
  }
  const start = formatChangeTimestamp(validFrom, businessTimezone);
  if (!validUntil) {
    return `${start} 起长期有效`;
  }
  const end = formatChangeTimestamp(validUntil, businessTimezone);
  return `${start} 至 ${end}（不含截止）`;
}

/** 根据引用表解析对象类型业务名，未解析时避免暴露内部 UUID。 */
export function resolveObjectDisplayName(
  objectTypeId: string | undefined,
  refMap: FunctionReferenceMap,
): string {
  if (!objectTypeId?.trim()) {
    return '未指定对象';
  }
  const resolved = refMap.objects.get(objectTypeId.trim());
  if (resolved) {
    return resolved.name;
  }
  return '已引用对象';
}

/** 根据引用表解析对象属性业务名，未解析时不暴露内部 UUID。 */
export function resolvePropertyDisplayName(
  objectTypeId: string | undefined,
  propertyId: string | undefined,
  refMap: FunctionReferenceMap,
): string {
  if (!propertyId?.trim()) {
    return '未指定属性';
  }
  const obj = objectTypeId ? refMap.objects.get(objectTypeId.trim()) : undefined;
  const direct = obj?.properties.get(propertyId.trim());
  if (direct) {
    return direct.name;
  }
  for (const candidate of refMap.objects.values()) {
    const matched = candidate.properties.get(propertyId.trim());
    if (matched) {
      return matched.name;
    }
  }
  return '已引用属性';
}

/** 根据引用表与链接起点解析链接端业务名，未解析时不暴露内部 UUID。 */
export function resolveLinkDisplayName(
  link: FunctionLink | undefined,
  refMap: FunctionReferenceMap,
): string {
  if (!link?.id?.trim()) {
    return '已引用链接';
  }
  const resolved = refMap.links.get(link.id.trim());
  if (!resolved) {
    return '已引用链接';
  }
  const endName = link.start === 'from' ? resolved.fromEndName : resolved.toEndName;
  return endName || resolved.name;
}

function formatLiteralValue(
  raw: unknown,
  inputs?: Readonly<Record<string, FunctionInput>>,
): string {
  if (raw === null || raw === undefined) {
    return '空';
  }
  if (typeof raw === 'boolean') {
    return raw ? '是' : '否';
  }
  if (typeof raw === 'number' || typeof raw === 'string') {
    return String(raw);
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => formatLiteralValue(item, inputs)).join('、');
  }
  if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (typeof record.parameter === 'string') {
      const paramLabel = inputs?.[record.parameter]?.label ?? record.parameter;
      return `参数「${paramLabel}」`;
    }
  }
  return '已设条件';
}

/** 将统计或对象列表中的筛选条件转为可读中文业务描述。 */
export function formatWhereClause(
  where: Record<string, unknown> | undefined,
  targetObjectTypeId: string | undefined,
  refMap: FunctionReferenceMap,
  inputs?: Readonly<Record<string, FunctionInput>>,
): string {
  if (!where || typeof where !== 'object') {
    return '';
  }
  const op = typeof where.op === 'string' ? where.op : '';
  if ((op === 'and' || op === 'or') && Array.isArray(where.conditions)) {
    const joiner = op === 'and' ? ' 且 ' : ' 或 ';
    const parts = where.conditions
      .map((cond) =>
        cond && typeof cond === 'object'
          ? formatWhereClause(cond as Record<string, unknown>, targetObjectTypeId, refMap, inputs)
          : '',
      )
      .filter(Boolean);
    return parts.join(joiner);
  }
  if (op === 'not' && where.condition && typeof where.condition === 'object') {
    const inner = formatWhereClause(
      where.condition as Record<string, unknown>,
      targetObjectTypeId,
      refMap,
      inputs,
    );
    return inner ? `非（${inner}）` : '';
  }
  if (typeof where.property === 'string') {
    const propName = resolvePropertyDisplayName(targetObjectTypeId, where.property, refMap);
    const opLabel = FILTER_OP_LABELS[op] ?? op;
    if (op === 'isNull' || op === 'isNotNull') {
      return `${propName}${opLabel}`;
    }
    const valText = formatLiteralValue(where.value, inputs);
    return `${propName} ${opLabel} ${valText}`;
  }
  return '含筛选条件';
}

function formatAggregateTargetValue(
  value: string | Record<string, unknown> | undefined,
  targetObjectTypeId: string | undefined,
  refMap: FunctionReferenceMap,
): string {
  if (!value) {
    return '';
  }
  if (typeof value === 'string') {
    return resolvePropertyDisplayName(targetObjectTypeId, value, refMap);
  }
  if (typeof value === 'object' && value.elapsed && typeof value.elapsed === 'object') {
    const elapsed = value.elapsed as Record<string, unknown>;
    const startName =
      typeof elapsed.start === 'string'
        ? resolvePropertyDisplayName(targetObjectTypeId, elapsed.start, refMap)
        : '开始时间';
    const endName =
      typeof elapsed.end === 'string'
        ? resolvePropertyDisplayName(targetObjectTypeId, elapsed.end, refMap)
        : '结束时间';
    const unitLabel =
      typeof elapsed.unit === 'string' ? (TIME_UNIT_LABELS[elapsed.unit] ?? elapsed.unit) : '';
    return unitLabel
      ? `时间差（${startName} → ${endName}，${unitLabel}）`
      : `时间差（${startName} → ${endName}）`;
  }
  return '';
}

/** 将函数输入来源格式化为易读的业务中文，使用已解析的对象/属性/链接名。 */
export function formatFunctionInputSource(
  source: FunctionSource | undefined,
  subjectObjectTypeId: string | undefined,
  refMap: FunctionReferenceMap,
  inputs?: Readonly<Record<string, FunctionInput>>,
): string {
  if (!source) {
    return '—';
  }
  if (source.parameter) {
    return '调用参数（必填）';
  }
  if (source.property) {
    const subjectName = resolveObjectDisplayName(subjectObjectTypeId, refMap);
    const propName = resolvePropertyDisplayName(subjectObjectTypeId, source.property, refMap);
    return `主体属性：${subjectName}.${propName}`;
  }
  if (source.aggregate) {
    const agg = source.aggregate;
    const linkName = resolveLinkDisplayName(agg.link, refMap);
    const targetName = resolveObjectDisplayName(agg.objectType, refMap);
    const opLabel = RULE_AGGREGATE_OP_LABELS[agg.op] ?? agg.op;
    const valDesc = formatAggregateTargetValue(agg.value, agg.objectType, refMap);
    const head = valDesc
      ? `沿「${linkName}」对「${targetName}」的 ${valDesc} ${opLabel}`
      : `沿「${linkName}」对「${targetName}」${opLabel}`;
    const whereText = formatWhereClause(agg.where, agg.objectType, refMap, inputs);
    return whereText ? `${head}（条件：${whereText}）` : head;
  }
  if (source.objects) {
    const objs = source.objects;
    const linkName = resolveLinkDisplayName(objs.link, refMap);
    const targetName = resolveObjectDisplayName(objs.objectType, refMap);
    const selectedCols = Object.entries(objs.select ?? {}).map(([alias, propId]) => {
      const propName = resolvePropertyDisplayName(objs.objectType, propId, refMap);
      return propName !== '已引用属性' ? propName : alias;
    });
    const colPart = selectedCols.length > 0 ? `，选列：${selectedCols.join('、')}` : '';
    const whereText = formatWhereClause(objs.where, objs.objectType, refMap, inputs);
    const wherePart = whereText ? `（条件：${whereText}）` : '';
    return `沿「${linkName}」读取「${targetName}」列表${colPart}${wherePart}`;
  }
  return '—';
}

function unescapePointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

function parsePointerSegments(pointer: string): string[] {
  return pointer
    .trim()
    .replace(/^\//, '')
    .split('/')
    .filter((s) => s.length > 0)
    .map(unescapePointerSegment);
}

function formatDependenciesList(
  deps: ReadonlyArray<{ name: string; version: string }> | undefined,
): string {
  if (!deps || deps.length === 0) {
    return '无依赖';
  }
  return deps.map((d) => `${d.name}==${d.version}`).join('、');
}

function formatSingleInputSummary(
  input: FunctionInput | undefined,
  objectTypeId: string | undefined,
  refMap: FunctionReferenceMap,
  allInputs?: Readonly<Record<string, FunctionInput>>,
): string {
  if (!input) {
    return '无';
  }
  const typeText = formatTypeWithUnit(input.type, input.unit);
  const sourceText = formatFunctionInputSource(input.source, objectTypeId, refMap, allInputs);
  const cutoffText = input.cutoff
    ? `，截止：${allInputs?.[input.cutoff]?.label ?? input.cutoff}`
    : '';
  return `${input.label}（${typeText}；${sourceText}${cutoffText}）`;
}

function formatSingleOutputSummary(
  output: FunctionOutput | undefined,
  allInputs?: Readonly<Record<string, FunctionInput>>,
): string {
  if (!output) {
    return '无';
  }
  const typeText = formatTypeWithUnit(output.type, output.unit, output.milliseconds);
  const caseText =
    output.cases && output.cases.length > 0
      ? `；${output.cases.length} 条分支（${formatExpressionCasesSummary(output.cases, allInputs)}）`
      : '';
  return `${output.label}（${typeText}${caseText}）`;
}

/**
 * 将重新登记预检返回的 current、changed 与 document 转为面向业务的差异列表（旧值 → 新值），
 * 不直接输出 JSON Pointer，并优先使用已解析的对象/属性/链接业务名。
 */
export function buildFunctionChangeDiffs(
  current: SavedFunctionDraft | undefined,
  nextDoc: FunctionProposal,
  changedPointers: readonly string[] | undefined,
  refMap: FunctionReferenceMap,
  businessTimezone?: string | null,
): FunctionDiffRow[] {
  if (!current || !changedPointers || changedPointers.length === 0) {
    return [];
  }

  const rows: FunctionDiffRow[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (row: FunctionDiffRow): void => {
    if (seenKeys.has(row.key)) {
      return;
    }
    if (row.before === row.after) {
      return;
    }
    seenKeys.add(row.key);
    rows.push(row);
  };

  for (const rawPointer of changedPointers) {
    const segments = parsePointerSegments(rawPointer);
    const root = segments[0];
    if (!root) {
      continue;
    }

    if (root === 'implementation') {
      const sub = segments[1];
      if (!sub) {
        pushUnique({
          key: 'impl:summary',
          label: '实现来源',
          before: `${RULE_IMPL_KIND_LABELS[current.implementation.kind]} · ${current.implementation.package}@${current.implementation.version} · ${current.implementation.entry}`,
          after: `${RULE_IMPL_KIND_LABELS[nextDoc.implementation.kind]} · ${nextDoc.implementation.package}@${nextDoc.implementation.version} · ${nextDoc.implementation.entry}`,
        });
        continue;
      }
      if (sub === 'kind') {
        pushUnique({
          key: 'impl:kind',
          label: '实现方式',
          before: RULE_IMPL_KIND_LABELS[current.implementation.kind],
          after: RULE_IMPL_KIND_LABELS[nextDoc.implementation.kind],
        });
      } else if (sub === 'package') {
        pushUnique({
          key: 'impl:package',
          label: '来源包',
          before: current.implementation.package,
          after: nextDoc.implementation.package,
        });
      } else if (sub === 'version') {
        pushUnique({
          key: 'impl:version',
          label: '包版本',
          before: current.implementation.version,
          after: nextDoc.implementation.version,
        });
      } else if (sub === 'entry') {
        pushUnique({
          key: 'impl:entry',
          label: '入口名',
          before: current.implementation.entry,
          after: nextDoc.implementation.entry,
        });
      } else if (sub === 'manifest') {
        pushUnique({
          key: 'impl:manifest',
          label: '清单摘要',
          before: formatDigestShort(current.implementation.manifest),
          after: formatDigestShort(nextDoc.implementation.manifest),
        });
      } else if (sub === 'artifact') {
        pushUnique({
          key: 'impl:artifact',
          label: '制品摘要',
          before: formatDigestShort(current.implementation.artifact),
          after: formatDigestShort(nextDoc.implementation.artifact),
        });
      } else if (sub === 'module') {
        pushUnique({
          key: 'impl:module',
          label: 'Python 模块',
          before: current.implementation.module || '无',
          after: nextDoc.implementation.module || '无',
        });
      } else if (sub === 'function') {
        pushUnique({
          key: 'impl:function',
          label: 'Python 函数',
          before: current.implementation.function || '无',
          after: nextDoc.implementation.function || '无',
        });
      } else if (sub === 'dependencies') {
        pushUnique({
          key: 'impl:dependencies',
          label: 'Python 依赖',
          before: formatDependenciesList(current.implementation.dependencies),
          after: formatDependenciesList(nextDoc.implementation.dependencies),
        });
      }
      continue;
    }

    if (root === 'objectType') {
      pushUnique({
        key: 'objectType',
        label: '主体对象',
        before: resolveObjectDisplayName(current.objectType, refMap),
        after: resolveObjectDisplayName(nextDoc.objectType, refMap),
      });
      continue;
    }

    if (root === 'validFrom') {
      pushUnique({
        key: 'validFrom',
        label: '生效开始时间',
        before: formatChangeTimestamp(current.validFrom, businessTimezone),
        after: formatChangeTimestamp(nextDoc.validFrom, businessTimezone),
      });
      continue;
    }

    if (root === 'validUntil') {
      pushUnique({
        key: 'validUntil',
        label: '生效截止时间',
        before: current.validUntil
          ? formatChangeTimestamp(current.validUntil, businessTimezone)
          : '长期有效',
        after: nextDoc.validUntil
          ? formatChangeTimestamp(nextDoc.validUntil, businessTimezone)
          : '长期有效',
      });
      continue;
    }

    if (root === 'appliesAt') {
      const oldLabel = current.appliesAt
        ? (current.inputs[current.appliesAt]?.label ?? current.appliesAt)
        : '按读取时刻';
      const newLabel = nextDoc.appliesAt
        ? (nextDoc.inputs[nextDoc.appliesAt]?.label ?? nextDoc.appliesAt)
        : '按读取时刻';
      pushUnique({
        key: 'appliesAt',
        label: '适用时刻依据',
        before: oldLabel,
        after: newLabel,
      });
      continue;
    }

    if (root === 'inputs') {
      const inputKey = segments[1];
      if (!inputKey) {
        const allKeys = new Set([
          ...Object.keys(current.inputs ?? {}),
          ...Object.keys(nextDoc.inputs ?? {}),
        ]);
        for (const key of allKeys) {
          const oldIn = current.inputs?.[key];
          const newIn = nextDoc.inputs?.[key];
          const displayName = newIn?.label ?? oldIn?.label ?? key;
          pushUnique({
            key: `input:${key}`,
            label: `输入「${displayName}」`,
            before: formatSingleInputSummary(oldIn, current.objectType, refMap, current.inputs),
            after: formatSingleInputSummary(newIn, nextDoc.objectType, refMap, nextDoc.inputs),
          });
        }
        continue;
      }

      const oldIn = current.inputs?.[inputKey];
      const newIn = nextDoc.inputs?.[inputKey];
      const displayName = newIn?.label ?? oldIn?.label ?? inputKey;
      const sub = segments[2];

      if (!sub || !oldIn || !newIn) {
        pushUnique({
          key: `input:${inputKey}`,
          label: `输入「${displayName}」`,
          before: oldIn
            ? formatSingleInputSummary(oldIn, current.objectType, refMap, current.inputs)
            : '无（新增）',
          after: newIn
            ? formatSingleInputSummary(newIn, nextDoc.objectType, refMap, nextDoc.inputs)
            : '已移除',
        });
      } else if (sub === 'label') {
        pushUnique({
          key: `input:${inputKey}:label`,
          label: `输入「${displayName}」显示名`,
          before: oldIn.label,
          after: newIn.label,
        });
      } else if (sub === 'type' || sub === 'unit') {
        pushUnique({
          key: `input:${inputKey}:typeUnit`,
          label: `输入「${displayName}」类型与单位`,
          before: formatTypeWithUnit(oldIn.type, oldIn.unit),
          after: formatTypeWithUnit(newIn.type, newIn.unit),
        });
      } else if (sub === 'cutoff') {
        pushUnique({
          key: `input:${inputKey}:cutoff`,
          label: `输入「${displayName}」截止参数`,
          before: oldIn.cutoff ? (current.inputs[oldIn.cutoff]?.label ?? oldIn.cutoff) : '无',
          after: newIn.cutoff ? (nextDoc.inputs[newIn.cutoff]?.label ?? newIn.cutoff) : '无',
        });
      } else if (sub === 'source') {
        pushUnique({
          key: `input:${inputKey}:source`,
          label: `输入「${displayName}」来源`,
          before: formatFunctionInputSource(oldIn.source, current.objectType, refMap, current.inputs),
          after: formatFunctionInputSource(newIn.source, nextDoc.objectType, refMap, nextDoc.inputs),
        });
      }
      continue;
    }

    if (root === 'outputs') {
      const outputKey = segments[1];
      if (!outputKey) {
        const allKeys = new Set([
          ...Object.keys(current.outputs ?? {}),
          ...Object.keys(nextDoc.outputs ?? {}),
        ]);
        for (const key of allKeys) {
          const oldOut = current.outputs?.[key];
          const newOut = nextDoc.outputs?.[key];
          const displayName = newOut?.label ?? oldOut?.label ?? key;
          pushUnique({
            key: `output:${key}`,
            label: `输出「${displayName}」`,
            before: formatSingleOutputSummary(oldOut, current.inputs),
            after: formatSingleOutputSummary(newOut, nextDoc.inputs),
          });
        }
        continue;
      }

      const oldOut = current.outputs?.[outputKey];
      const newOut = nextDoc.outputs?.[outputKey];
      const displayName = newOut?.label ?? oldOut?.label ?? outputKey;
      const sub = segments[2];

      if (!sub || !oldOut || !newOut) {
        pushUnique({
          key: `output:${outputKey}`,
          label: `输出「${displayName}」`,
          before: oldOut ? formatSingleOutputSummary(oldOut, current.inputs) : '无（新增）',
          after: newOut ? formatSingleOutputSummary(newOut, nextDoc.inputs) : '已移除',
        });
      } else if (sub === 'label') {
        pushUnique({
          key: `output:${outputKey}:label`,
          label: `输出「${displayName}」显示名`,
          before: oldOut.label,
          after: newOut.label,
        });
      } else if (sub === 'type' || sub === 'unit' || sub === 'milliseconds') {
        pushUnique({
          key: `output:${outputKey}:typeUnit`,
          label: `输出「${displayName}」类型与单位`,
          before: formatTypeWithUnit(oldOut.type, oldOut.unit, oldOut.milliseconds),
          after: formatTypeWithUnit(newOut.type, newOut.unit, newOut.milliseconds),
        });
      } else if (sub === 'cases') {
        pushUnique({
          key: `output:${outputKey}:cases`,
          label: `输出「${displayName}」表达式分支`,
          before: formatExpressionCasesSummary(oldOut.cases, current.inputs),
          after: formatExpressionCasesSummary(newOut.cases, nextDoc.inputs),
        });
      }
      continue;
    }

    pushUnique({
      key: `other:${segments.join('.')}`,
      label: '其他计算字段',
      before: '原版本设置',
      after: '新版本设置',
    });
  }

  return rows;
}

export interface RuleFormAutoSnapshot {
  readonly name?: string;
  readonly apiName?: string;
  readonly aliasesText?: string;
  readonly description?: string;
  readonly category?: 'rule' | 'metric';
}

/** 由仓库函数/分摊入口名自动建议顶层大驼峰 API 名（仅含 ASCII 字母与数字，大写字母开头）。 */
export function suggestFunctionApiName(entry: string | undefined): string {
  const raw = entry?.trim() ?? '';
  if (!raw) {
    return '';
  }
  const tokens = raw
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return '';
  }
  const merged = tokens
    .map((tok) => tok.charAt(0).toUpperCase() + tok.slice(1))
    .join('')
    .replace(/^[^A-Za-z]+/, '');
  if (!merged) {
    return '';
  }
  const candidate = (merged.charAt(0).toUpperCase() + merged.slice(1)).slice(0, 64);
  return TOP_API_NAME_PATTERN.test(candidate) ? candidate : '';
}

function shouldFollowAutoField(
  prevVal: string,
  autoVal: string | undefined,
): boolean {
  if (!prevVal.trim()) {
    return true;
  }
  return autoVal !== undefined && prevVal === autoVal;
}

/** 从预检结果初始化登记/重新登记表单；新建时自动带出可推导标识与类别，重登时沿用已有配置。 */
export function buildRuleFormFromPreview(
  preview: FunctionPreview,
  mode: 'create' | 'reregister',
  lockedApiName?: string,
): RuleFormState {
  const doc = preview.document;
  const current = mode === 'reregister' ? preview.current : undefined;
  const outputKeys = Object.keys(doc.outputs ?? {});
  const outputKeySet = new Set(outputKeys);

  const outputMetrics: Record<string, OutputMetricFormRow> = {};
  for (const key of outputKeys) {
    const existingMetric = current?.outputs?.[key]?.metric ?? doc.outputs?.[key]?.metric;
    outputMetrics[key] = {
      direction: existingMetric?.direction ?? 'max',
      forecast: Boolean(existingMetric?.forecast),
      standard: existingMetric?.standard ?? '',
    };
  }

  const rawGroup = current?.group ?? doc.group;
  const mandatory =
    rawGroup?.mandatory && outputKeySet.has(rawGroup.mandatory) ? rawGroup.mandatory : null;
  const preferences = mandatory
    ? []
    : (rawGroup?.preferences ?? []).filter((key) => outputKeySet.has(key));
  const defaultMetric =
    mandatory
      ? null
      : rawGroup?.defaultMetric && outputKeySet.has(rawGroup.defaultMetric)
        ? rawGroup.defaultMetric
        : null;

  const inferredCategory: 'rule' | 'metric' =
    current?.category ??
    (doc.category === 'metric' ||
    Boolean(doc.group) ||
    outputKeys.some((key) => Boolean(doc.outputs?.[key]?.metric))
      ? 'metric'
      : 'rule');

  return {
    name: current?.name ?? doc.name ?? '',
    apiName:
      mode === 'reregister'
        ? (lockedApiName ?? current?.apiName ?? doc.apiName ?? '')
        : doc.apiName?.trim() || suggestFunctionApiName(doc.implementation.entry),
    aliasesText: (current?.aliases ?? doc.aliases ?? []).join('、'),
    description: current?.description ?? doc.description ?? '',
    category: inferredCategory,
    outputMetrics,
    mandatory,
    preferences,
    defaultMetric,
  };
}

/** 用户切回步骤 1 换选另一版入口后，保留手工已填业务信息，同步未手改的推导项与新预检输出集合。 */
export function reconcileRuleFormWithPreview(
  prevForm: RuleFormState,
  preview: FunctionPreview,
  mode: 'create' | 'reregister',
  lockedApiName?: string,
  autoSnapshot?: RuleFormAutoSnapshot,
): RuleFormState {
  const doc = preview.document;
  const current = mode === 'reregister' ? preview.current : undefined;
  const nextAuto = buildRuleFormFromPreview(preview, mode, lockedApiName);
  const outputKeys = Object.keys(doc.outputs ?? {});
  const outputKeySet = new Set(outputKeys);

  const outputMetrics: Record<string, OutputMetricFormRow> = {};
  for (const key of outputKeys) {
    const prevRow = prevForm.outputMetrics[key];
    if (prevRow) {
      outputMetrics[key] = prevRow;
    } else {
      const fallback = current?.outputs?.[key]?.metric ?? doc.outputs?.[key]?.metric;
      outputMetrics[key] = {
        direction: fallback?.direction ?? 'max',
        forecast: Boolean(fallback?.forecast),
        standard: fallback?.standard ?? '',
      };
    }
  }

  const mandatory =
    prevForm.mandatory && outputKeySet.has(prevForm.mandatory) ? prevForm.mandatory : null;
  const preferences = mandatory
    ? []
    : prevForm.preferences.filter((key) => outputKeySet.has(key));
  const defaultMetric =
    mandatory
      ? null
      : prevForm.defaultMetric && outputKeySet.has(prevForm.defaultMetric)
        ? prevForm.defaultMetric
        : null;

  const isCreate = mode === 'create';
  const name =
    isCreate && autoSnapshot && shouldFollowAutoField(prevForm.name, autoSnapshot.name)
      ? nextAuto.name
      : prevForm.name;
  const apiName =
    mode === 'reregister'
      ? (lockedApiName ?? current?.apiName ?? prevForm.apiName)
      : autoSnapshot && shouldFollowAutoField(prevForm.apiName, autoSnapshot.apiName)
        ? nextAuto.apiName
        : prevForm.apiName.trim()
          ? prevForm.apiName
          : nextAuto.apiName;
  const aliasesText =
    isCreate && autoSnapshot && shouldFollowAutoField(prevForm.aliasesText, autoSnapshot.aliasesText)
      ? nextAuto.aliasesText
      : prevForm.aliasesText;
  const description =
    isCreate && autoSnapshot && shouldFollowAutoField(prevForm.description, autoSnapshot.description)
      ? nextAuto.description
      : prevForm.description;
  const category =
    isCreate && autoSnapshot && prevForm.category === autoSnapshot.category
      ? nextAuto.category
      : prevForm.category;

  return {
    ...prevForm,
    name,
    apiName,
    aliasesText,
    description,
    category,
    outputMetrics,
    mandatory,
    preferences,
    defaultMetric,
  };
}

/** 判断步骤 3「技术标识与别名」区是否需要自动展开（仅在 API 名待补全、格式异常、冲突或报错时展开）。 */
export function shouldAutoExpandRuleTechSettings(params: {
  readonly mode: 'create' | 'reregister';
  readonly apiName: string;
  readonly apiNameState: RuleApiNameCheckState;
  readonly hasApiNameIssue: boolean;
  readonly hasAliasesIssue: boolean;
}): boolean {
  if (params.hasApiNameIssue || params.hasAliasesIssue) {
    return true;
  }
  if (params.mode === 'create') {
    if (!params.apiName.trim() || validateRuleApiNameFormat(params.apiName) !== null) {
      return true;
    }
    if (
      params.apiNameState === 'taken' ||
      params.apiNameState === 'invalid' ||
      params.apiNameState === 'otherDraft'
    ) {
      return true;
    }
  }
  return false;
}

/** 判断步骤 3「可比组」低频区是否应自动展开（已配置任意标准/偏好，或存在校验问题时展开）。 */
export function shouldAutoExpandComparableGroup(params: {
  readonly mandatory: string | null;
  readonly defaultMetric: string | null;
  readonly preferences: readonly string[];
  readonly hasGroupIssue: boolean;
}): boolean {
  return (
    params.hasGroupIssue ||
    params.mandatory !== null ||
    params.defaultMetric !== null ||
    params.preferences.length > 0
  );
}

/** 生成可比组折叠区标题行摘要。 */
export function formatComparableGroupSummary(
  form: Pick<RuleFormState, 'mandatory' | 'defaultMetric' | 'preferences'>,
  outputs: Record<string, FunctionOutput> | undefined,
): string {
  const labelOf = (key: string): string => outputs?.[key]?.label || key;
  if (form.mandatory) {
    return `强制：${labelOf(form.mandatory)}`;
  }
  const parts: string[] = [];
  if (form.defaultMetric) {
    parts.push(`默认：${labelOf(form.defaultMetric)}`);
  }
  if (form.preferences.length > 0) {
    parts.push(`偏好 ${form.preferences.length} 项`);
  }
  return parts.length > 0 ? parts.join(' · ') : '未设置';
}

/** 按规则与口径规格 1.7、2.11（LOG-004）执行前端表单校验，区分阻断项与非阻断提醒。 */
export function validateRuleForm(
  form: RuleFormState,
  previewDoc: FunctionProposal | null,
  mode: 'create' | 'reregister',
  apiNameState: RuleApiNameCheckState,
): { issues: RuleFieldIssue[]; warnings: RuleFieldWarning[] } {
  const issues: RuleFieldIssue[] = [];
  const warnings: RuleFieldWarning[] = [];

  if (!form.name.trim()) {
    issues.push({
      pointer: '/name',
      fieldName: 'name',
      label: '名称',
      reason: '请填写名称。',
    });
  }

  if (mode === 'create') {
    const apiFormatErr = validateRuleApiNameFormat(form.apiName);
    if (apiFormatErr) {
      issues.push({
        pointer: '/apiName',
        fieldName: 'apiName',
        label: 'API 名',
        reason: apiFormatErr,
      });
    } else if (apiNameState === 'taken') {
      issues.push({
        pointer: '/apiName',
        fieldName: 'apiName',
        label: 'API 名',
        reason: '该 API 名已被其他定义占用，请更换。',
      });
    } else if (apiNameState === 'invalid') {
      issues.push({
        pointer: '/apiName',
        fieldName: 'apiName',
        label: 'API 名',
        reason: 'API 名格式不符合要求。',
      });
    } else if (apiNameState === 'otherDraft') {
      warnings.push({
        fieldName: 'apiName',
        label: 'API 名',
        reason: '另一张未发布改动单正在使用相同 API 名，发布时需协调避免冲突。',
      });
    }
  }

  if (form.category === 'metric' && previewDoc) {
    const outputEntries = Object.entries(previewDoc.outputs ?? {});
    const outputKeySet = new Set(outputEntries.map(([k]) => k));
    const standardOwners = new Map<string, string[]>();

    for (const [key, out] of outputEntries) {
      const row = form.outputMetrics[key];
      const outLabel = out.label || key;
      if (!row || (row.direction !== 'min' && row.direction !== 'max')) {
        issues.push({
          pointer: `/outputs/${key}/metric/direction`,
          fieldName: `metric-${key}-direction`,
          label: `输出「${outLabel}」优劣方向`,
          reason: '请选择优劣方向。',
        });
      }
      const trimmedStandard = row?.standard.trim() ?? '';
      if (!trimmedStandard) {
        issues.push({
          pointer: `/outputs/${key}/metric/standard`,
          fieldName: `metric-${key}-standard`,
          label: `输出「${outLabel}」比较标准`,
          reason: '请填写简短比较标准。',
        });
      } else {
        const list = standardOwners.get(trimmedStandard) ?? [];
        list.push(outLabel);
        standardOwners.set(trimmedStandard, list);
      }
    }

    for (const [standard, owners] of standardOwners.entries()) {
      if (owners.length > 1) {
        warnings.push({
          fieldName: 'metricGroup',
          label: '比较标准',
          reason: `输出 ${owners.join('、')} 使用了相同的比较标准「${standard}」，可能影响自动匹配。`,
        });
      }
    }

    if (form.mandatory !== null && !outputKeySet.has(form.mandatory)) {
      issues.push({
        pointer: '/group/mandatory',
        fieldName: 'group-mandatory',
        label: '可比组 · 强制标准',
        reason: '强制标准必须指向当前口径的输出。',
      });
    }
    if (form.mandatory !== null && (form.preferences.length > 0 || form.defaultMetric !== null)) {
      issues.push({
        pointer: '/group',
        fieldName: 'group-mandatory',
        label: '可比组',
        reason: '设置强制标准后不能同时配置可选偏好或默认标准。',
      });
    }
    if (form.defaultMetric !== null && !outputKeySet.has(form.defaultMetric)) {
      issues.push({
        pointer: '/group/defaultMetric',
        fieldName: 'group-defaultMetric',
        label: '可比组 · 默认标准',
        reason: '默认标准必须指向当前口径的输出。',
      });
    }
    for (const pref of form.preferences) {
      if (!outputKeySet.has(pref)) {
        issues.push({
          pointer: '/group/preferences',
          fieldName: 'group-preferences',
          label: '可比组 · 可选偏好',
          reason: '可选偏好只能包含当前口径的输出。',
        });
        break;
      }
    }
  }

  return { issues, warnings };
}

/**
 * 保留预检原件的所有计算字段，仅写入允许修改的业务字段、口径指标设置与可比组，
 * 绝不篡改 implementation、objectType、有效区间、inputs、输出计算部分与稳定编号。
 */
export function buildFunctionDraftPayload(
  previewDoc: FunctionProposal,
  form: RuleFormState,
  options: {
    domainId: string;
    stableId: string | null;
    lockedApiName?: string;
    preservedStatus?: DefinitionStatus;
    preservedLabels?: DefinitionLabels;
  },
): FunctionDraft {
  const aliases = parseAliasesText(form.aliasesText);
  const name = form.name.trim();
  const apiName =
    options.stableId !== null
      ? (options.lockedApiName?.trim() || previewDoc.apiName?.trim() || form.apiName.trim())
      : form.apiName.trim();
  const description = form.description.trim();

  const outputs: Record<string, FunctionOutput> = {};
  const validOutputKeys = new Set<string>();
  for (const [key, rawOutput] of Object.entries(previewDoc.outputs ?? {})) {
    validOutputKeys.add(key);
    const baseOutput: FunctionOutput = { ...rawOutput };
    delete baseOutput.metric;
    if (form.category === 'metric') {
      const row = form.outputMetrics[key];
      outputs[key] = {
        ...baseOutput,
        metric: {
          direction: row?.direction === 'min' ? 'min' : 'max',
          forecast: Boolean(row?.forecast),
          standard: row?.standard.trim() ?? '',
        },
      };
    } else {
      outputs[key] = baseOutput;
    }
  }

  let group: MetricGroup | undefined;
  if (form.category === 'metric') {
    const mandatory =
      form.mandatory && validOutputKeys.has(form.mandatory) ? form.mandatory : null;
    if (mandatory) {
      group = {
        mandatory,
        preferences: [],
        defaultMetric: null,
      };
    } else {
      const preferences = form.preferences.filter((k) => validOutputKeys.has(k));
      const defaultMetric =
        form.defaultMetric && validOutputKeys.has(form.defaultMetric) ? form.defaultMetric : null;
      group = {
        mandatory: null,
        preferences,
        defaultMetric,
      };
    }
  }

  const labels = options.preservedLabels ?? previewDoc.labels;
  const status = options.preservedStatus ?? previewDoc.status;

  const payload: FunctionDraft = {
    kind: 'function',
    domainId: options.domainId,
    ...(options.stableId ? { stableId: options.stableId } : {}),
    ...(status ? { status } : {}),
    name,
    apiName,
    ...(aliases ? { aliases } : {}),
    ...(description ? { description } : {}),
    ...(labels ? { labels } : {}),
    category: form.category,
    implementation: previewDoc.implementation,
    objectType: previewDoc.objectType,
    validFrom: previewDoc.validFrom,
    ...(previewDoc.validUntil !== undefined ? { validUntil: previewDoc.validUntil } : {}),
    ...(previewDoc.appliesAt !== undefined ? { appliesAt: previewDoc.appliesAt } : {}),
    inputs: previewDoc.inputs,
    outputs,
    ...(group ? { group } : {}),
  };

  return payload;
}

/** 将服务端返回的 JSON Pointer 映射为可读业务字段名与步骤定位字段名。 */
export function mapFunctionPointerToField(
  pointer: string,
  previewDoc?: FunctionProposal | null,
): { fieldName: string; label: string; stepId: 'select' | 'review' | 'metadata' } {
  const segments = parsePointerSegments(pointer);
  const root = segments[0];

  if (root === 'name') {
    return { fieldName: 'name', label: '名称', stepId: 'metadata' };
  }
  if (root === 'apiName') {
    return { fieldName: 'apiName', label: 'API 名', stepId: 'metadata' };
  }
  if (root === 'aliases') {
    return { fieldName: 'aliases', label: '别名', stepId: 'metadata' };
  }
  if (root === 'description') {
    return { fieldName: 'description', label: '业务说明', stepId: 'metadata' };
  }
  if (root === 'category') {
    return { fieldName: 'category', label: '类别', stepId: 'metadata' };
  }
  if (root === 'group') {
    const sub = segments[1];
    if (sub === 'mandatory') {
      return { fieldName: 'group-mandatory', label: '可比组 · 强制标准', stepId: 'metadata' };
    }
    if (sub === 'preferences') {
      return { fieldName: 'group-preferences', label: '可比组 · 可选偏好', stepId: 'metadata' };
    }
    if (sub === 'defaultMetric') {
      return { fieldName: 'group-defaultMetric', label: '可比组 · 默认标准', stepId: 'metadata' };
    }
    return { fieldName: 'group-mandatory', label: '可比组', stepId: 'metadata' };
  }
  if (root === 'outputs' && segments[1]) {
    const outKey = segments[1];
    const outLabel = previewDoc?.outputs?.[outKey]?.label ?? outKey;
    if (segments[2] === 'metric') {
      const sub = segments[3];
      if (sub === 'direction') {
        return {
          fieldName: `metric-${outKey}-direction`,
          label: `输出「${outLabel}」优劣方向`,
          stepId: 'metadata',
        };
      }
      if (sub === 'standard') {
        return {
          fieldName: `metric-${outKey}-standard`,
          label: `输出「${outLabel}」比较标准`,
          stepId: 'metadata',
        };
      }
      return {
        fieldName: `metric-${outKey}-standard`,
        label: `输出「${outLabel}」指标设置`,
        stepId: 'metadata',
      };
    }
    return { fieldName: '', label: `输出「${outLabel}」`, stepId: 'review' };
  }
  if (root === 'inputs' && segments[1]) {
    const inKey = segments[1];
    const inLabel = previewDoc?.inputs?.[inKey]?.label ?? inKey;
    return { fieldName: '', label: `输入「${inLabel}」`, stepId: 'review' };
  }
  if (root === 'implementation') {
    return { fieldName: '', label: '实现清单与制品', stepId: 'select' };
  }
  if (root === 'objectType') {
    return { fieldName: '', label: '主体对象', stepId: 'review' };
  }
  if (root === 'basis') {
    return { fieldName: '', label: '分摊依据', stepId: 'review' };
  }
  if (root === 'package' || root === 'version' || root === 'entry') {
    return { fieldName: '', label: '函数入口选择', stepId: 'select' };
  }
  return { fieldName: '', label: '定义配置', stepId: 'metadata' };
}

export interface PreviewRiskNotice {
  readonly key: string;
  readonly kind: 'inputs-unreleased' | 'warning';
  readonly text: string;
}

/**
 * 合并预检中的敏感输入权限状态与检查提醒：
 * 仅在当前账号确实未放行（inputsReleased === false）时输出未放行提示；
 * 已有放行权限时，LOG-002 仅表示输入含敏感属性而非当前未放行，不作为未放行提醒展示。
 * 始终保留其他独立检查提醒。
 */
export function buildPreviewRiskNotices(
  preview: RuleOrQueryPreview | null | undefined,
): PreviewRiskNotice[] {
  if (!preview) {
    return [];
  }
  const notices: PreviewRiskNotice[] = [];
  const warningChecks = (preview.checks ?? []).filter((check) => check.status === 'warning');
  const otherChecks = warningChecks.filter((check) => check.rule !== 'LOG-002');

  if (!preview.inputsReleased) {
    notices.push({
      key: 'inputs-unreleased',
      kind: 'inputs-unreleased',
      text: '你尚无权读取部分敏感输入，仍可登记。',
    });
  }

  otherChecks.forEach((check, idx) => {
    const detail = check.detail?.trim();
    notices.push({
      key: `${check.rule}-${idx}`,
      kind: 'warning',
      text: detail || check.rule,
    });
  });

  return notices;
}

function normalizeStringList(items: readonly string[] | undefined): string[] {
  return Array.isArray(items) ? items.map((s) => s.trim()).filter(Boolean) : [];
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function formatMetricSummary(output: FunctionOutput | undefined): string {
  const m = output?.metric;
  if (!m) {
    return '未设置';
  }
  const parts = [
    METRIC_DIRECTION_LABELS[m.direction] ?? m.direction,
    m.forecast ? '预报' : '非预报',
    m.standard.trim() || '未填标准',
  ];
  return parts.join(' · ');
}

function formatMetricGroupSummary(
  group: MetricGroup | undefined,
  outputs: Record<string, FunctionOutput> | undefined,
): string {
  if (!group) {
    return '无';
  }
  const labelOf = (key: string): string => outputs?.[key]?.label || key;
  if (group.mandatory) {
    return `强制：${labelOf(group.mandatory)}`;
  }
  const prefs = group.preferences.length > 0 ? group.preferences.map(labelOf).join('、') : '无';
  const def = group.defaultMetric ? labelOf(group.defaultMetric) : '无';
  return `偏好：${prefs}；默认：${def}`;
}

/**
 * 核对单片详情与预检返回的 current 文档是否指向同一状态，
 * 用于 412 冲突重核时排除核对期间发生的二次并发覆盖。
 */
export function areSavedFunctionDocsConsistent(
  a: SavedFunctionDraft,
  b: SavedFunctionDraft | undefined,
): boolean {
  if (!b) {
    return false;
  }
  if (
    a.stableId !== b.stableId ||
    a.domainId !== b.domainId ||
    (a.name ?? '') !== (b.name ?? '') ||
    (a.apiName ?? '') !== (b.apiName ?? '') ||
    (a.description ?? '') !== (b.description ?? '') ||
    a.category !== b.category ||
    a.status !== b.status ||
    a.objectType !== b.objectType ||
    a.validFrom !== b.validFrom ||
    (a.validUntil ?? null) !== (b.validUntil ?? null) ||
    (a.appliesAt ?? null) !== (b.appliesAt ?? null)
  ) {
    return false;
  }
  if (!areStringArraysEqual(normalizeStringList(a.aliases), normalizeStringList(b.aliases))) {
    return false;
  }
  if (
    a.implementation.kind !== b.implementation.kind ||
    a.implementation.package !== b.implementation.package ||
    a.implementation.version !== b.implementation.version ||
    a.implementation.entry !== b.implementation.entry ||
    a.implementation.manifest !== b.implementation.manifest ||
    (a.implementation.artifact ?? null) !== (b.implementation.artifact ?? null)
  ) {
    return false;
  }
  const groupA = a.group;
  const groupB = b.group;
  if (Boolean(groupA) !== Boolean(groupB)) {
    return false;
  }
  if (groupA && groupB) {
    if (
      (groupA.mandatory ?? null) !== (groupB.mandatory ?? null) ||
      (groupA.defaultMetric ?? null) !== (groupB.defaultMetric ?? null) ||
      !areStringArraysEqual(groupA.preferences ?? [], groupB.preferences ?? [])
    ) {
      return false;
    }
  }
  const outKeysA = Object.keys(a.outputs ?? {}).sort();
  const outKeysB = Object.keys(b.outputs ?? {}).sort();
  if (!areStringArraysEqual(outKeysA, outKeysB)) {
    return false;
  }
  for (const key of outKeysA) {
    const mA = a.outputs?.[key]?.metric;
    const mB = b.outputs?.[key]?.metric;
    if (Boolean(mA) !== Boolean(mB)) {
      return false;
    }
    if (mA && mB) {
      if (
        mA.direction !== mB.direction ||
        Boolean(mA.forecast) !== Boolean(mB.forecast) ||
        mA.standard !== mB.standard
      ) {
        return false;
      }
    }
  }
  return true;
}

/** 对比当前改动单最新已保存草稿与用户准备提交的内容，生成冲突核对差异行。 */
export function buildConflictComparisonRows(
  latestDoc: SavedFunctionDraft,
  candidateDoc: FunctionDraft,
): FunctionDiffRow[] {
  const rows: FunctionDiffRow[] = [];
  const pushIfChanged = (key: string, label: string, before: string, after: string): void => {
    if (before !== after) {
      rows.push({ key, label, before, after });
    }
  };

  pushIfChanged(
    'name',
    '名称',
    latestDoc.name?.trim() || '未填写',
    candidateDoc.name?.trim() || '未填写',
  );
  pushIfChanged(
    'category',
    '类别',
    RULE_CATEGORY_LABELS[latestDoc.category] ?? latestDoc.category,
    RULE_CATEGORY_LABELS[candidateDoc.category] ?? candidateDoc.category,
  );
  pushIfChanged(
    'aliases',
    '别名',
    normalizeStringList(latestDoc.aliases).join('、') || '无',
    normalizeStringList(candidateDoc.aliases).join('、') || '无',
  );
  pushIfChanged(
    'description',
    '业务说明',
    latestDoc.description?.trim() || '无',
    candidateDoc.description?.trim() || '无',
  );
  pushIfChanged(
    'impl-pkg',
    '来源包与包版本',
    `${latestDoc.implementation.package} @ ${latestDoc.implementation.version}`,
    `${candidateDoc.implementation.package} @ ${candidateDoc.implementation.version}`,
  );
  pushIfChanged(
    'impl-entry',
    '入口与实现',
    `${latestDoc.implementation.entry} · ${RULE_IMPL_KIND_LABELS[latestDoc.implementation.kind]}`,
    `${candidateDoc.implementation.entry} · ${RULE_IMPL_KIND_LABELS[candidateDoc.implementation.kind]}`,
  );
  pushIfChanged(
    'impl-manifest',
    '清单摘要',
    formatDigestShort(latestDoc.implementation.manifest),
    formatDigestShort(candidateDoc.implementation.manifest),
  );
  const oldArtifact = latestDoc.implementation.artifact
    ? formatDigestShort(latestDoc.implementation.artifact)
    : '无';
  const newArtifact = candidateDoc.implementation.artifact
    ? formatDigestShort(candidateDoc.implementation.artifact)
    : '无';
  pushIfChanged('impl-artifact', '制品摘要', oldArtifact, newArtifact);

  if (latestDoc.category === 'metric' || candidateDoc.category === 'metric') {
    const allOutKeys = Array.from(
      new Set([...Object.keys(latestDoc.outputs ?? {}), ...Object.keys(candidateDoc.outputs ?? {})]),
    );
    for (const outKey of allOutKeys) {
      const oldOut = latestDoc.outputs?.[outKey];
      const newOut = candidateDoc.outputs?.[outKey];
      const label = newOut?.label || oldOut?.label || outKey;
      pushIfChanged(
        `metric:${outKey}`,
        `输出「${label}」指标`,
        formatMetricSummary(oldOut),
        formatMetricSummary(newOut),
      );
    }
    pushIfChanged(
      'group',
      '可比组',
      formatMetricGroupSummary(latestDoc.group, latestDoc.outputs),
      formatMetricGroupSummary(candidateDoc.group, candidateDoc.outputs),
    );
  }

  return rows;
}

const UUID_LIKE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 格式化分摊依据可读名：优先使用服务端顶层提供的 basisLabel，绝不泄漏属性 UUID。 */
export function formatAttributionBasisDisplay(
  basisLabel: string | null | undefined,
  basis?: AttributionBasis | null,
): string {
  const trimmed = basisLabel?.trim();
  if (trimmed && !UUID_LIKE_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (basis === 'even') {
    return '均摊';
  }
  if (basis && typeof basis === 'object' && basis.property) {
    return '按属性分摊';
  }
  return '—';
}

/** 由仓库分摊入口名建议顶层大驼峰 API 名（仅含 ASCII 字母与数字）。 */
export function suggestAttributionApiName(entry: string | undefined): string {
  return suggestFunctionApiName(entry);
}

function areAttributionBasesEqual(a: AttributionBasis, b: AttributionBasis): boolean {
  if (a === 'even' || b === 'even') {
    return a === b;
  }
  return a.property === b.property;
}

/** 从分摊预检初始化登记/重新登记表单：类别固定为规则，不带口径与可比组字段。 */
export function buildAttributionFormFromPreview(
  preview: AttributionPreview,
  mode: 'create' | 'reregister',
  lockedApiName?: string,
): RuleFormState {
  const doc = preview.document;
  const current = mode === 'reregister' ? preview.current : undefined;
  return {
    name: current?.name ?? doc.name ?? '',
    apiName:
      mode === 'reregister'
        ? (lockedApiName ?? current?.apiName ?? doc.apiName ?? '')
        : doc.apiName?.trim() || suggestAttributionApiName(doc.implementation.entry),
    aliasesText: (current?.aliases ?? doc.aliases ?? []).join('、'),
    description: current?.description ?? doc.description ?? '',
    category: 'rule',
    outputMetrics: {},
    mandatory: null,
    preferences: [],
    defaultMetric: null,
  };
}

/** 分摊向导切回选实现并重选入口时，保留手工业务信息，同步未手改的推导项并确保类别锁定为规则。 */
export function reconcileAttributionFormWithPreview(
  prevForm: RuleFormState,
  preview: AttributionPreview,
  mode: 'create' | 'reregister',
  lockedApiName?: string,
  autoSnapshot?: RuleFormAutoSnapshot,
): RuleFormState {
  const current = mode === 'reregister' ? preview.current : undefined;
  const nextAuto = buildAttributionFormFromPreview(preview, mode, lockedApiName);
  const isCreate = mode === 'create';
  return {
    ...prevForm,
    name:
      isCreate && autoSnapshot && shouldFollowAutoField(prevForm.name, autoSnapshot.name)
        ? nextAuto.name
        : prevForm.name,
    apiName:
      mode === 'reregister'
        ? (lockedApiName ?? current?.apiName ?? prevForm.apiName)
        : autoSnapshot && shouldFollowAutoField(prevForm.apiName, autoSnapshot.apiName)
          ? nextAuto.apiName
          : prevForm.apiName.trim()
            ? prevForm.apiName
            : nextAuto.apiName,
    aliasesText:
      isCreate && autoSnapshot && shouldFollowAutoField(prevForm.aliasesText, autoSnapshot.aliasesText)
        ? nextAuto.aliasesText
        : prevForm.aliasesText,
    description:
      isCreate && autoSnapshot && shouldFollowAutoField(prevForm.description, autoSnapshot.description)
        ? nextAuto.description
        : prevForm.description,
    category: 'rule',
    outputMetrics: {},
    mandatory: null,
    preferences: [],
    defaultMetric: null,
  };
}

/**
 * 装配分摊规则保存载荷：仅保留预检原件的 implementation 与 basis 及业务命名字段，
 * 不传预检顶层的 basisLabel / currentBasisLabel，也不写主体、输入输出或可比组。
 */
export function buildAttributionDraftPayload(
  previewDoc: AttributionProposal,
  form: RuleFormState,
  options: {
    domainId: string;
    stableId: string | null;
    lockedApiName?: string;
    preservedStatus?: DefinitionStatus;
    preservedLabels?: DefinitionLabels;
  },
): AttributionDraft {
  const aliases = parseAliasesText(form.aliasesText);
  const name = form.name.trim();
  const isReregister = options.stableId !== null;
  const apiName = isReregister
    ? (options.lockedApiName?.trim() || previewDoc.apiName?.trim() || form.apiName.trim())
    : form.apiName.trim();
  const description = form.description.trim();
  const labels = options.preservedLabels ?? previewDoc.labels;
  const status = isReregister ? (options.preservedStatus ?? previewDoc.status) : undefined;

  return {
    kind: 'function',
    domainId: options.domainId,
    ...(isReregister && options.stableId ? { stableId: options.stableId } : {}),
    ...(status ? { status } : {}),
    name,
    apiName,
    ...(aliases ? { aliases } : {}),
    ...(description ? { description } : {}),
    ...(labels ? { labels } : {}),
    category: 'rule',
    implementation: previewDoc.implementation,
    basis: previewDoc.basis,
  };
}

/** 按预检返回的 changed 指针与顶层可读分摊依据名称生成分摊规则换版差异行。 */
export function buildAttributionChangeDiffs(
  current: SavedAttributionDraft | undefined,
  nextDoc: AttributionProposal,
  changedPointers: readonly string[] | undefined,
  basisLabels: {
    readonly currentBasisLabel?: string;
    readonly nextBasisLabel?: string;
  },
): FunctionDiffRow[] {
  if (!current || !changedPointers || changedPointers.length === 0) {
    return [];
  }
  const rows: FunctionDiffRow[] = [];
  const seenKeys = new Set<string>();
  const pushUnique = (row: FunctionDiffRow): void => {
    if (seenKeys.has(row.key) || row.before === row.after) {
      return;
    }
    seenKeys.add(row.key);
    rows.push(row);
  };

  for (const rawPointer of changedPointers) {
    const segments = parsePointerSegments(rawPointer);
    const root = segments[0];
    if (!root) {
      continue;
    }

    if (root === 'basis') {
      pushUnique({
        key: 'basis',
        label: '分摊依据',
        before: formatAttributionBasisDisplay(basisLabels.currentBasisLabel, current.basis),
        after: formatAttributionBasisDisplay(basisLabels.nextBasisLabel, nextDoc.basis),
      });
      continue;
    }

    if (root === 'implementation') {
      const sub = segments[1];
      if (!sub) {
        pushUnique({
          key: 'impl:summary',
          label: '实现来源',
          before: `${RULE_IMPL_KIND_LABELS[current.implementation.kind]} · ${current.implementation.package}@${current.implementation.version} · ${current.implementation.entry}`,
          after: `${RULE_IMPL_KIND_LABELS[nextDoc.implementation.kind]} · ${nextDoc.implementation.package}@${nextDoc.implementation.version} · ${nextDoc.implementation.entry}`,
        });
      } else if (sub === 'package') {
        pushUnique({
          key: 'impl:package',
          label: '来源包',
          before: current.implementation.package,
          after: nextDoc.implementation.package,
        });
      } else if (sub === 'version') {
        pushUnique({
          key: 'impl:version',
          label: '包版本',
          before: current.implementation.version,
          after: nextDoc.implementation.version,
        });
      } else if (sub === 'entry') {
        pushUnique({
          key: 'impl:entry',
          label: '入口名',
          before: current.implementation.entry,
          after: nextDoc.implementation.entry,
        });
      } else if (sub === 'manifest') {
        pushUnique({
          key: 'impl:manifest',
          label: '清单摘要',
          before: formatDigestShort(current.implementation.manifest),
          after: formatDigestShort(nextDoc.implementation.manifest),
        });
      } else if (sub === 'dependencies') {
        pushUnique({
          key: 'impl:dependencies',
          label: '依赖清单',
          before: formatDependenciesList(current.implementation.dependencies),
          after: formatDependenciesList(nextDoc.implementation.dependencies),
        });
      }
      continue;
    }

    pushUnique({
      key: `other:${segments.join('.')}`,
      label: '其他计算字段',
      before: '原版本设置',
      after: '新版本设置',
    });
  }

  return rows;
}

/** 核对分摊规则详情与预检返回的 current 文档是否一致，防御 412 重核期间的二次并发修改。 */
export function areSavedAttributionDocsConsistent(
  a: SavedAttributionDraft,
  b: SavedAttributionDraft | undefined,
): boolean {
  if (!b) {
    return false;
  }
  if (
    a.stableId !== b.stableId ||
    a.domainId !== b.domainId ||
    (a.name ?? '') !== (b.name ?? '') ||
    (a.apiName ?? '') !== (b.apiName ?? '') ||
    (a.description ?? '') !== (b.description ?? '') ||
    a.status !== b.status
  ) {
    return false;
  }
  if (!areStringArraysEqual(normalizeStringList(a.aliases), normalizeStringList(b.aliases))) {
    return false;
  }
  if (
    a.implementation.kind !== b.implementation.kind ||
    a.implementation.package !== b.implementation.package ||
    a.implementation.version !== b.implementation.version ||
    a.implementation.entry !== b.implementation.entry ||
    a.implementation.manifest !== b.implementation.manifest
  ) {
    return false;
  }
  return areAttributionBasesEqual(a.basis, b.basis);
}

/** 对比当前改动单最新已保存分摊规则草稿与用户准备提交的内容，生成冲突核对差异行。 */
export function buildAttributionConflictComparisonRows(
  latestDoc: SavedAttributionDraft,
  candidateDoc: AttributionDraft,
  basisLabels: {
    readonly latestBasisLabel?: string;
    readonly candidateBasisLabel?: string;
  },
): FunctionDiffRow[] {
  const rows: FunctionDiffRow[] = [];
  const pushIfChanged = (key: string, label: string, before: string, after: string): void => {
    if (before !== after) {
      rows.push({ key, label, before, after });
    }
  };

  pushIfChanged(
    'name',
    '名称',
    latestDoc.name?.trim() || '未填写',
    candidateDoc.name?.trim() || '未填写',
  );
  pushIfChanged(
    'aliases',
    '别名',
    normalizeStringList(latestDoc.aliases).join('、') || '无',
    normalizeStringList(candidateDoc.aliases).join('、') || '无',
  );
  pushIfChanged(
    'description',
    '业务说明',
    latestDoc.description?.trim() || '无',
    candidateDoc.description?.trim() || '无',
  );
  pushIfChanged(
    'impl-pkg',
    '来源包与包版本',
    `${latestDoc.implementation.package} @ ${latestDoc.implementation.version}`,
    `${candidateDoc.implementation.package} @ ${candidateDoc.implementation.version}`,
  );
  pushIfChanged(
    'impl-entry',
    '入口与实现',
    `${latestDoc.implementation.entry} · ${RULE_IMPL_KIND_LABELS[latestDoc.implementation.kind]}`,
    `${candidateDoc.implementation.entry} · ${RULE_IMPL_KIND_LABELS[candidateDoc.implementation.kind]}`,
  );
  pushIfChanged(
    'impl-manifest',
    '清单摘要',
    formatDigestShort(latestDoc.implementation.manifest),
    formatDigestShort(candidateDoc.implementation.manifest),
  );
  if (!areAttributionBasesEqual(latestDoc.basis, candidateDoc.basis)) {
    pushIfChanged(
      'basis',
      '分摊依据',
      formatAttributionBasisDisplay(basisLabels.latestBasisLabel, latestDoc.basis),
      formatAttributionBasisDisplay(basisLabels.candidateBasisLabel, candidateDoc.basis),
    );
  }
  return rows;
}
