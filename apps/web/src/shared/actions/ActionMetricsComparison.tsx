// 候选指标比较组件：挂载在行动候选区内，按发布目录口径与固定读取清单只读呈现多项业务指标、状态区分与按需依据。
import {
  Fragment,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import {
  type ActionCandidatePage,
  type ActionValues,
  type CandidateMetricsResult,
  type CatalogDefinition,
  type CatalogFunctionInput,
  type CatalogFunctionOutput,
  type FunctionInputValue,
  type FunctionOutputValue,
  getCandidateMetrics,
  loadComparisonCatalog,
  type ObjectFreshness,
  type ObjectKey,
  type ObjectRows,
  type ObjectValueIssue,
  type OptionMetrics,
  type PropertyBaseType,
  type QueryValue,
  validateCandidateMetricsResult,
  type WithheldColumn,
} from '../api/actionMetrics';
import { ApiProblemError, isAbortOrStaleError } from '../api/requests';
import {
  Button,
  ErrorNotice,
  GRule,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconRefresh,
  Input,
  Select,
  type SelectOption,
  StatusDot,
} from '../ui';
import {
  type ActionCatalogLookup,
  buildActionCatalogLookup,
  buildCandidateDistinguishers,
  EMPTY_ACTION_CATALOG_LOOKUP,
  formatAppliedTimestamp,
  formatExecutionScalar,
  formatLocalNowWithOffset,
  parseCatalogActionParameters,
  resolveCatalogObjectName,
  resolveCatalogPropertyName,
} from './actionExecutionModel';
import styles from './ActionMetricsComparison.module.css';

export interface ActionMetricsComparisonProps {
  ontology: string;
  action: string;
  group: string;
  release: number;
  dataSnapshot: string;
  parameter: string;
  from?: ObjectKey;
  options: readonly ActionCandidatePage['items'][number][];
  parameters: ActionValues;
  onClose: () => void;
}

interface MetricParameterSpec {
  readonly name: string;
  readonly label: string;
  readonly type: PropertyBaseType;
  readonly unit?: string;
}

interface MetricColumnSpec {
  readonly key: string;
  readonly label: string;
  readonly type: CatalogFunctionOutput['type'];
  readonly unit?: string;
  readonly direction?: 'min' | 'max';
  readonly forecast: boolean;
  readonly standard?: string;
  readonly role: 'mandatory' | 'default' | 'preference' | 'none';
}

interface CarriedParamMatch {
  readonly value: QueryValue;
  readonly rawText: string;
}

interface CatalogLoadState {
  readonly status: 'loading' | 'ready' | 'error';
  readonly groupDefinition: CatalogDefinition | null;
  readonly actionDefinition: CatalogDefinition | null;
  readonly lookup: ActionCatalogLookup;
  readonly errorMessage: string | null;
  readonly errorRequestId: string | null;
  readonly errorCanRetry: boolean;
}

interface MetricsErrorState {
  readonly message: string;
  readonly requestId: string | null;
  readonly fieldErrors: Readonly<Record<string, string>>;
  readonly canRetry: boolean;
}

type CellDisplayState =
  | { readonly kind: 'null' }
  | { readonly kind: 'unknown'; readonly missingText: string; readonly detailText?: string }
  | {
      readonly kind: 'incomparable';
      readonly valueText: string;
      readonly actualUnit?: string;
      readonly reason: string;
    }
  | {
      readonly kind: 'value';
      readonly valueText: string;
      readonly unit?: string;
      readonly forecastNote?: string;
    };

const MAX_OPTIONS_PER_COMPARISON = 50;
const INTEGER_REGEX = /^-?(?:0|[1-9]\d*)$/;
const DECIMAL_REGEX = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMESTAMP_OFFSET_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:\d{2})$/;
const JS_SAFE_INT_MIN = BigInt('-9007199254740991');
const JS_SAFE_INT_MAX = BigInt('9007199254740991');

const INPUT_UNKNOWN_REASON_LABELS: Record<NonNullable<FunctionInputValue['reason']>, string> = {
  null: '无值',
  empty: '无有效数据',
  not_covered: '数据未覆盖',
  out_of_range: '数值超界',
};

const ISSUE_KIND_LABELS: Record<ObjectValueIssue['kind'], string> = {
  out_of_domain: '值超出允许范围',
  unmapped: '存在未映射属性',
  cardinality: '关联基数不符',
};

function isRuntimeNull(value: unknown): value is null {
  return value === null;
}

function isScalarBaseType(value: CatalogFunctionInput['type']): value is PropertyBaseType {
  return (
    value === 'string' ||
    value === 'integer' ||
    value === 'decimal' ||
    value === 'boolean' ||
    value === 'date' ||
    value === 'timestamp'
  );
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

function normalizeUnit(unit: string | undefined): string {
  return unit?.trim() ?? '';
}

function normalizeLabel(label: string | undefined): string {
  return label?.trim() ?? '';
}

/** 按指定业务时区生成带明确偏移量的当前 ISO-8601 时刻；无有效时区时退回本地偏移。 */
function formatCurrentTimestampForTimezone(businessTimezone: string | null): string {
  if (!businessTimezone) {
    return formatLocalNowWithOffset();
  }
  try {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: businessTimezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(now);

    const pick = (partType: Intl.DateTimeFormatPartTypes): string =>
      parts.find((part) => part.type === partType)?.value ?? '';
    const yearStr = pick('year');
    const monthStr = pick('month');
    const dayStr = pick('day');
    const rawHourStr = pick('hour');
    const minuteStr = pick('minute');
    const secondStr = pick('second');

    if (yearStr && monthStr && dayStr && rawHourStr && minuteStr && secondStr) {
      const yearNum = Number(yearStr);
      const monthNum = Number(monthStr);
      const dayNum = Number(dayStr);
      const hourNum = Number(rawHourStr) % 24;
      const minuteNum = Number(minuteStr);
      const secondNum = Number(secondStr);

      const pad = (n: number): string => String(n).padStart(2, '0');
      const nowSecMs = Math.floor(now.getTime() / 1000) * 1000;
      const tzAsUtcMs = Date.UTC(yearNum, monthNum - 1, dayNum, hourNum, minuteNum, secondNum);
      const offsetMinutes = Math.round((tzAsUtcMs - nowSecMs) / 60_000);
      const absOffset = Math.abs(offsetMinutes);
      const offset =
        offsetMinutes === 0
          ? 'Z'
          : `${offsetMinutes > 0 ? '+' : '-'}${pad(Math.floor(absOffset / 60))}:${pad(absOffset % 60)}`;

      const candidate = `${String(yearNum).padStart(4, '0')}-${pad(monthNum)}-${pad(dayNum)}T${pad(hourNum)}:${pad(minuteNum)}:${pad(secondNum)}${offset}`;
      if (TIMESTAMP_OFFSET_REGEX.test(candidate)) {
        return candidate;
      }
    }
  } catch {
    // 退回本地偏移
  }
  return formatLocalNowWithOffset();
}

/** 严格解析并校验指标参数输入，保持小数文本与整数精确范围，不经浮点转换。 */
function parseMetricArgumentInput(
  type: PropertyBaseType,
  raw: string,
): { readonly ok: true; readonly value: QueryValue } | { readonly ok: false; readonly error: string } {
  if (raw.includes('\0')) {
    return { ok: false, error: '内容包含不支持的空字符。' };
  }
  if (type === 'string') {
    if (raw.trim().length === 0) {
      return { ok: false, error: '请填写必填项。' };
    }
    return { ok: true, value: raw };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '请填写必填项。' };
  }
  if (type === 'boolean') {
    if (trimmed === 'true') {
      return { ok: true, value: true };
    }
    if (trimmed === 'false') {
      return { ok: true, value: false };
    }
    return { ok: false, error: '请选择“是”或“否”。' };
  }
  if (type === 'integer') {
    if (!INTEGER_REGEX.test(trimmed)) {
      return { ok: false, error: '请输入有效整数（不含前导零）。' };
    }
    let parsed: bigint;
    try {
      parsed = BigInt(trimmed);
    } catch {
      return { ok: false, error: '请输入有效整数。' };
    }
    if (parsed < JS_SAFE_INT_MIN || parsed > JS_SAFE_INT_MAX) {
      return { ok: false, error: '整数须在 -(2^53-1) 至 (2^53-1) 范围内。' };
    }
    return { ok: true, value: Number(parsed) };
  }
  if (type === 'decimal') {
    if (!DECIMAL_REGEX.test(trimmed)) {
      return { ok: false, error: '请输入十进制数字（无前导零与科学计数法）。' };
    }
    return { ok: true, value: trimmed };
  }
  if (type === 'date') {
    const match = DATE_REGEX.exec(trimmed);
    if (!match) {
      return { ok: false, error: '请按 YYYY-MM-DD 格式填写日期。' };
    }
    if (!isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
      return { ok: false, error: '日期无效，请核对年月日。' };
    }
    return { ok: true, value: trimmed };
  }
  const tsMatch = TIMESTAMP_OFFSET_REGEX.exec(trimmed);
  if (!tsMatch) {
    return {
      ok: false,
      error: '时间须带明确时区偏移（YYYY-MM-DDTHH:mm:ss+08:00 或 Z），小数秒最多 6 位。',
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

/** 仅当类型、实际值形态与约束严格吻合时，将已显式提供的行动参数值转为指标参数值，绝不凭字符串猜测。 */
function extractValidatedCarriedValue(
  expectedType: PropertyBaseType,
  rawVal: unknown,
): CarriedParamMatch | null {
  if (rawVal === undefined || rawVal === null) {
    return null;
  }
  if (expectedType === 'boolean') {
    if (typeof rawVal === 'boolean') {
      return { value: rawVal, rawText: rawVal ? 'true' : 'false' };
    }
    return null;
  }
  if (expectedType === 'integer') {
    if (typeof rawVal === 'number' && Number.isSafeInteger(rawVal)) {
      return { value: rawVal, rawText: String(rawVal) };
    }
    return null;
  }
  if (expectedType === 'decimal') {
    if (typeof rawVal === 'string' && DECIMAL_REGEX.test(rawVal)) {
      return { value: rawVal, rawText: rawVal };
    }
    return null;
  }
  if (expectedType === 'date') {
    if (typeof rawVal === 'string') {
      const parsed = parseMetricArgumentInput('date', rawVal);
      if (parsed.ok) {
        return { value: parsed.value, rawText: String(parsed.value) };
      }
    }
    return null;
  }
  if (expectedType === 'timestamp') {
    if (typeof rawVal === 'string') {
      const parsed = parseMetricArgumentInput('timestamp', rawVal);
      if (parsed.ok) {
        return { value: parsed.value, rawText: String(parsed.value) };
      }
    }
    return null;
  }
  if (typeof rawVal === 'string' && rawVal.trim().length > 0 && !rawVal.includes('\0')) {
    return { value: rawVal, rawText: rawVal };
  }
  return null;
}

/** 提取口径目录定义中所有 source.parameter === true 的必填标量参数。 */
function extractMetricParameters(groupDef: CatalogDefinition | null): {
  readonly specs: readonly MetricParameterSpec[];
  readonly unsupportedNames: readonly string[];
} {
  if (!groupDef?.inputs) {
    return { specs: [], unsupportedNames: [] };
  }
  const specs: MetricParameterSpec[] = [];
  const unsupportedNames: string[] = [];
  for (const [name, inputDef] of Object.entries(groupDef.inputs)) {
    if (inputDef.source.parameter !== true) {
      continue;
    }
    if (!isScalarBaseType(inputDef.type)) {
      unsupportedNames.push(inputDef.label || name);
      continue;
    }
    specs.push({
      name,
      label: normalizeLabel(inputDef.label) || name,
      type: inputDef.type,
      unit: normalizeUnit(inputDef.unit) || undefined,
    });
  }
  return { specs, unsupportedNames };
}

/**
 * 严格计算可从行动共同 parameters 自动带出的指标参数：
 * 仅在已知已发布行动参数定义、非对象参数、非候选参数、类型一致、单位一致、业务语义一致且用户明确提供有效值时带出。
 */
function resolveCarriedMetricArguments(
  specs: readonly MetricParameterSpec[],
  actionDef: CatalogDefinition | null,
  candidateParameterApiName: string,
  actionParameters: ActionValues,
): ReadonlyMap<string, CarriedParamMatch> {
  const carried = new Map<string, CarriedParamMatch>();
  if (!actionDef || specs.length === 0) {
    return carried;
  }

  const parsedActionParams = parseCatalogActionParameters(actionDef);
  const eligibleActionParams = parsedActionParams.filter(
    (ap) =>
      !ap.objectType &&
      ap.apiName !== candidateParameterApiName &&
      ap.baseType !== undefined &&
      Object.prototype.hasOwnProperty.call(actionParameters, ap.apiName) &&
      actionParameters[ap.apiName] !== undefined &&
      actionParameters[ap.apiName] !== null,
  );

  if (eligibleActionParams.length === 0) {
    return carried;
  }

  for (const spec of specs) {
    const specUnit = normalizeUnit(spec.unit);
    const specLabel = normalizeLabel(spec.label);

    const typeAndUnitMatches = eligibleActionParams.filter(
      (ap) => ap.baseType === spec.type && normalizeUnit(ap.unit) === specUnit,
    );
    if (typeAndUnitMatches.length === 0) {
      continue;
    }

    // 1. 精确 API 名匹配：需业务名称一致或未产生语义冲突（非写入其他业务属性的参数）
    const byApiName = typeAndUnitMatches.find((ap) => ap.apiName === spec.name);
    if (byApiName) {
      const apLabel = normalizeLabel(byApiName.name);
      const labelsAlign =
        apLabel === specLabel ||
        apLabel === byApiName.apiName ||
        specLabel === spec.name;
      if (labelsAlign) {
        const validated = extractValidatedCarriedValue(spec.type, actionParameters[byApiName.apiName]);
        if (validated) {
          carried.set(spec.name, validated);
          continue;
        }
      }
    }

    // 2. 精确业务名唯一匹配：无同名 API 参数冲突时按唯一业务名、同类型、同单位带出
    if (specLabel && specLabel !== spec.name) {
      const hasConflictingApiName = parsedActionParams.some((ap) => ap.apiName === spec.name);
      if (!hasConflictingApiName) {
        const byUniqueLabel = typeAndUnitMatches.filter(
          (ap) => normalizeLabel(ap.name) === specLabel,
        );
        if (byUniqueLabel.length === 1 && byUniqueLabel[0]) {
          const validated = extractValidatedCarriedValue(
            spec.type,
            actionParameters[byUniqueLabel[0].apiName],
          );
          if (validated) {
            carried.set(spec.name, validated);
          }
        }
      }
    }
  }

  return carried;
}

/** 按口径 metricGroup 与 outputs 声明构建有序的指标列定义。 */
function extractMetricColumns(groupDef: CatalogDefinition | null): readonly MetricColumnSpec[] {
  if (!groupDef?.outputs) {
    return [];
  }
  const outputs = groupDef.outputs;
  const metricGroup = groupDef.metricGroup;
  const prefix = `${groupDef.id}.`;

  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  const addKey = (rawKey: string): void => {
    const key = rawKey.startsWith(prefix) ? rawKey.slice(prefix.length) : rawKey;
    if (Object.prototype.hasOwnProperty.call(outputs, key) && !seen.has(key)) {
      seen.add(key);
      orderedKeys.push(key);
    }
  };

  for (const metricId of metricGroup?.metrics ?? []) {
    addKey(metricId);
  }
  for (const key of Object.keys(outputs)) {
    addKey(key);
  }

  return orderedKeys.map((key) => {
    const outDef = outputs[key];
    let role: MetricColumnSpec['role'] = 'none';
    if (metricGroup?.mandatory === key) {
      role = 'mandatory';
    } else if (metricGroup?.defaultMetric === key) {
      role = 'default';
    } else if (metricGroup?.preferences?.includes(key)) {
      role = 'preference';
    }
    return {
      key,
      label: normalizeLabel(outDef?.label) || key,
      type: outDef?.type ?? 'string',
      unit: normalizeUnit(outDef?.unit) || undefined,
      direction: outDef?.metric?.direction,
      forecast: outDef?.metric?.forecast === true,
      standard: normalizeLabel(outDef?.metric?.standard) || undefined,
      role,
    };
  });
}

function buildStandardSummaryText(columns: readonly MetricColumnSpec[]): string {
  const mandatory = columns.find((col) => col.role === 'mandatory');
  if (mandatory) {
    return `强制标准：${mandatory.standard || mandatory.label}`;
  }
  const parts: string[] = [];
  const defaultCol = columns.find((col) => col.role === 'default');
  if (defaultCol) {
    parts.push(`默认：${defaultCol.standard || defaultCol.label}`);
  }
  const prefCols = columns.filter((col) => col.role === 'preference');
  if (prefCols.length > 0) {
    parts.push(`偏好：${prefCols.map((col) => col.standard || col.label).join('、')}`);
  }
  return parts.join(' · ');
}

function formatMetricScalarValue(
  value: QueryValue,
  type: CatalogFunctionOutput['type'],
  businessTimezone: string | null,
): string {
  if (type === 'boolean' || typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  if (type === 'timestamp' && typeof value === 'string') {
    return formatAppliedTimestamp(value, businessTimezone);
  }
  if (typeof value === 'string' && value === '') {
    return '—';
  }
  return String(value);
}

function formatCompactTime(iso: string, businessTimezone: string | null): string {
  const formatted = formatAppliedTimestamp(iso, businessTimezone);
  return formatted;
}

/** 评估单个候选项的单个指标单元格状态，严格区分空值、未知缺项、不可比与正常值，绝不以 0 补值或混排异单位。 */
function evaluateMetricCell(
  col: MetricColumnSpec,
  item: OptionMetrics,
  groupDef: CatalogDefinition | null,
  observedUnits: ReadonlySet<string>,
  compareAtTimestamp: string | null,
  businessTimezone: string | null,
): CellDisplayState {
  const metricVal: FunctionOutputValue | undefined = item.metrics?.[col.key];
  if (!metricVal) {
    return { kind: 'unknown', missingText: '未返回该指标' };
  }

  if (metricVal.unknown === true) {
    const missingKeys = Array.isArray(metricVal.missing) ? metricVal.missing : [];
    if (missingKeys.length === 0) {
      return { kind: 'unknown', missingText: '未算出值' };
    }
    const missingLabels = missingKeys.map(
      (inName) => normalizeLabel(groupDef?.inputs?.[inName]?.label) || inName,
    );
    const reasonNotes: string[] = [];
    for (const inName of missingKeys) {
      const inVal = item.inputs?.[inName];
      if (inVal?.unknown === true && inVal.reason) {
        const reasonLabel = INPUT_UNKNOWN_REASON_LABELS[inVal.reason];
        if (inVal.reason === 'not_covered' && inVal.coveredThrough) {
          reasonNotes.push(`仅覆盖至 ${formatCompactTime(inVal.coveredThrough, businessTimezone)}`);
        } else if (!reasonNotes.includes(reasonLabel)) {
          reasonNotes.push(reasonLabel);
        }
      }
    }
    return {
      kind: 'unknown',
      missingText: `缺：${missingLabels.join('、')}`,
      detailText: reasonNotes.length > 0 ? reasonNotes.join('；') : undefined,
    };
  }

  if (isRuntimeNull(metricVal.value)) {
    return { kind: 'null' };
  }

  if (metricVal.value === undefined) {
    return { kind: 'unknown', missingText: '未返回数值' };
  }

  const valueText = formatMetricScalarValue(metricVal.value, col.type, businessTimezone);
  const declaredUnit = normalizeUnit(col.unit);
  const actualUnit = normalizeUnit(metricVal.unit);
  const effectiveUnit = actualUnit || declaredUnit || undefined;

  // 单位不符或同列混杂多种单位时标记不可比，绝不混排
  if (declaredUnit && actualUnit && actualUnit !== declaredUnit) {
    return {
      kind: 'incomparable',
      valueText,
      actualUnit,
      reason: `单位不符（口径单位：${declaredUnit}）`,
    };
  }
  if (!declaredUnit && actualUnit) {
    return {
      kind: 'incomparable',
      valueText,
      actualUnit,
      reason: '单位与口径声明不一致',
    };
  }
  if (observedUnits.size > 1) {
    return {
      kind: 'incomparable',
      valueText,
      actualUnit: effectiveUnit,
      reason: '同指标存在不同单位，不可混排比较',
    };
  }

  // 预报指标：仅在生成覆盖时刻不晚于比较时刻时可比
  if (col.forecast) {
    if (metricVal.generatedAt && compareAtTimestamp) {
      const genMs = Date.parse(metricVal.generatedAt);
      const cmpMs = Date.parse(compareAtTimestamp);
      if (!Number.isNaN(genMs) && !Number.isNaN(cmpMs) && genMs > cmpMs) {
        return {
          kind: 'incomparable',
          valueText,
          actualUnit: effectiveUnit,
          reason: `预报覆盖时刻晚于比较时刻（${formatCompactTime(metricVal.generatedAt, businessTimezone)}）`,
        };
      }
    }
    const forecastNote = metricVal.generatedAt
      ? `预报覆盖至 ${formatCompactTime(metricVal.generatedAt, businessTimezone)}`
      : '预报覆盖时刻未知';
    return {
      kind: 'value',
      valueText,
      unit: effectiveUnit,
      forecastNote,
    };
  }

  return {
    kind: 'value',
    valueText,
    unit: valueText === '—' ? undefined : effectiveUnit,
  };
}

function formatInputEvidenceValue(
  inputVal: FunctionInputValue,
  inputDef: CatalogFunctionInput | undefined,
  businessTimezone: string | null,
): string {
  if (inputVal.unknown === true) {
    const reasonText = inputVal.reason
      ? INPUT_UNKNOWN_REASON_LABELS[inputVal.reason]
      : '未知原因';
    if (inputVal.reason === 'not_covered' && inputVal.coveredThrough) {
      return `未知（${reasonText}，覆盖至 ${formatCompactTime(inputVal.coveredThrough, businessTimezone)}）`;
    }
    return `未知（${reasonText}）`;
  }
  if (typeof inputVal.rows === 'number') {
    return `共 ${inputVal.rows} 行`;
  }
  if (isRuntimeNull(inputVal.value) || inputVal.value === undefined || inputVal.value === '') {
    return '—';
  }
  const formatted =
    inputDef?.type === 'timestamp' && typeof inputVal.value === 'string'
      ? formatAppliedTimestamp(inputVal.value, businessTimezone)
      : formatExecutionScalar(inputVal.value);
  const unit = normalizeUnit(inputVal.unit) || normalizeUnit(inputDef?.unit);
  return unit ? `${formatted} ${unit}` : formatted;
}

function formatRowScopeSummary(
  rowScope: readonly ObjectRows[],
  lookup: ActionCatalogLookup,
): { readonly text: string; readonly restricted: boolean } {
  if (rowScope.length === 0) {
    return { text: '', restricted: false };
  }
  const parts: string[] = [];
  let restricted = false;
  for (const entry of rowScope) {
    const typeName = resolveCatalogObjectName(lookup, entry.objectType);
    if (entry.rows === 'none') {
      restricted = true;
      parts.push(`${typeName}无可见行`);
    } else if (entry.rows === 'plants') {
      restricted = true;
      const plantsText = entry.plants && entry.plants.length > 0 ? entry.plants.join('、') : '限定范围';
      parts.push(`${typeName}仅限 ${plantsText}`);
    } else {
      parts.push(`${typeName}全部可见`);
    }
  }
  return { text: parts.join('；'), restricted };
}

function formatFreshnessEntry(
  entry: ObjectFreshness,
  lookup: ActionCatalogLookup,
  businessTimezone: string | null,
): string {
  const typeName = resolveCatalogObjectName(lookup, entry.objectType);
  const details: string[] = [];
  if (entry.coveredThrough) {
    details.push(`覆盖至 ${formatCompactTime(entry.coveredThrough, businessTimezone)}`);
  } else if (entry.unknownReason) {
    details.push(`覆盖时刻未知（${entry.unknownReason}）`);
  } else {
    details.push('覆盖时刻未知');
  }
  if (entry.behind) {
    details.push('落后于最新快照');
  }
  if (entry.stale) {
    details.push('已超出时效阈值');
  }
  return `${typeName}：${details.join('，')}`;
}

function formatWithheldSummary(
  withheld: readonly WithheldColumn[],
  lookup: ActionCatalogLookup,
): string {
  if (withheld.length === 0) {
    return '';
  }
  const labels = withheld.map((entry) =>
    resolveCatalogPropertyName(lookup, entry.objectType, entry.property),
  );
  return Array.from(new Set(labels)).join('、');
}

function mapMetricsProblemError(
  err: unknown,
  groupDef: CatalogDefinition | null,
  businessTimezone: string | null,
): MetricsErrorState {
  if (!(err instanceof ApiProblemError)) {
    return {
      message: '请求候选指标比较失败，请稍后重试。',
      requestId: null,
      fieldErrors: {},
      canRetry: true,
    };
  }

  const { status, code, detail, fieldErrors: rawFieldErrors } = err.problem;
  const requestId = err.meta.requestId ?? err.problem.requestId ?? null;
  const fieldErrorMap: Record<string, string> = {};
  const topReasons = new Set<string>();

  for (const fe of rawFieldErrors ?? []) {
    topReasons.add(fe.reason);
    if (fe.pointer.startsWith('/arguments/')) {
      const argName = fe.pointer.slice('/arguments/'.length).split('/')[0];
      if (argName) {
        if (fe.reason === 'not_applicable') {
          fieldErrorMap[argName] = '该时刻不在口径有效区间内。';
        } else {
          fieldErrorMap[argName] = detail || '请核对该参数格式或取值。';
        }
      }
    }
  }

  if (code === 'property_not_released') {
    return {
      message:
        detail ||
        '当前身份未获准读取所需敏感属性，无法计算比较指标，请联系管理员调整数据权限。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: false,
    };
  }

  if (status === 403 || code === 'forbidden') {
    return {
      message: detail || '当前身份无权使用该口径或比较所选候选项。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: false,
    };
  }

  if (status === 404 || code === 'not_found') {
    return {
      message: detail || '当前发布与权限范围内未找到对应的口径或行动。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: false,
    };
  }

  if (code === 'snapshot_expired') {
    return {
      message: detail || '当前候选读取清单已过期，请关闭比较并刷新候选列表后再试。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: false,
    };
  }

  if (code === 'data_not_ready' || code === 'data_unavailable') {
    return {
      message: detail || '相关业务数据暂未就绪，请稍后重试。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: true,
    };
  }

  if (status === 429 || code === 'rate_limited') {
    return {
      message: detail || '执行队列繁忙，请稍后重试。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: true,
    };
  }

  if (status === 504 || code === 'query_timeout' || code === 'timeout') {
    return {
      message: detail || '指标计算超时，可减少同时比较的候选项后重试。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: true,
    };
  }

  if (code === 'limit_exceeded') {
    return {
      message: detail || '超出单次指标比较的数据量或资源上限，请减少候选项后再试。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: false,
    };
  }

  if (code === 'dependency_unavailable' || status === 503) {
    return {
      message: detail || '指标执行服务暂不可用，请稍后重试。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: true,
    };
  }

  if (code === 'invalid_input') {
    if (topReasons.has('cross_group')) {
      return {
        message: '所选候选项包含不属于当前可比组的行动，不能跨组比较。',
        requestId,
        fieldErrors: fieldErrorMap,
        canRetry: false,
      };
    }
    if (topReasons.has('no_group')) {
      return {
        message: '当前口径未配置可比组，无法用于候选比较。',
        requestId,
        fieldErrors: fieldErrorMap,
        canRetry: false,
      };
    }
    if (topReasons.has('not_callable')) {
      return {
        message: detail || '当前环境未启用此口径的执行能力，暂无法计算。',
        requestId,
        fieldErrors: fieldErrorMap,
        canRetry: false,
      };
    }
    if (topReasons.has('not_applicable')) {
      const rangeText = groupDef?.validFrom
        ? `（有效区间：${formatAppliedTimestamp(groupDef.validFrom, businessTimezone)} 至 ${
            groupDef.validUntil
              ? formatAppliedTimestamp(groupDef.validUntil, businessTimezone)
              : '长期有效'
          }）`
        : '';
      return {
        message: `${detail || '当前比较时刻不在口径有效区间内。'}${rangeText}`,
        requestId,
        fieldErrors: fieldErrorMap,
        canRetry: false,
      };
    }
    return {
      message: detail || '指标比较参数校验未通过，请核对后重试。',
      requestId,
      fieldErrors: fieldErrorMap,
      canRetry: false,
    };
  }

  return {
    message: detail || '服务端计算候选指标时出现异常，请凭请求编号排查。',
    requestId,
    fieldErrors: fieldErrorMap,
    canRetry: status >= 500 || status === 0,
  };
}

/**
 * 候选指标比较独立组件：
 * - 按传入发布号只读业务目录口径定义（不访问建模草稿）；
 * - 仅询问不能可靠带出的 source.parameter 必填项，无待填项时自动比较一次；
 * - 按 optionKey 合并并严格保持传入顺序，不排序、不推荐、不更改选中态、不提交行动。
 */
export function ActionMetricsComparison({
  ontology,
  action,
  group,
  release,
  dataSnapshot,
  parameter,
  from,
  options,
  parameters,
  onClose,
}: ActionMetricsComparisonProps): ReactElement {
  const requestClient = useRequestClient();
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();

  const businessTimezone = session.settings.businessTimezone;
  const memberId = session.member.id;
  const authzGeneration = session.authzGeneration;
  const domainScope = workspace.selectedDomainValue ?? '';

  const optionsSignature = useMemo(
    () =>
      options
        .map((opt) => {
          const propPairs = Object.entries(opt.properties)
            .sort(([a], [b]) => a.localeCompare(b));
          return `${opt.optionKey}\u001f${opt.objectType}\u001f${String(opt.key)}\u001f${opt.title}\u001f${JSON.stringify(propPairs)}`;
        })
        .join('\u001e'),
    [options],
  );

  const candidateObjectTypesKey = useMemo(
    () =>
      Array.from(new Set(options.map((opt) => opt.objectType.trim()).filter(Boolean)))
        .sort()
        .join('\u001f'),
    [options],
  );

  const parametersSignature = useMemo(() => {
    const sorted = Object.entries(parameters)
      .filter(([, val]) => val !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify(sorted);
  }, [parameters]);

  // 按值稳定化 options 与 parameters，避免父组件重渲染产生新引用而重复发起比较留下多张回执
  const stableOptionsRef = useRef<{
    sig: string;
    value: readonly ActionCandidatePage['items'][number][];
  }>({ sig: optionsSignature, value: options });
  if (stableOptionsRef.current.sig !== optionsSignature) {
    stableOptionsRef.current = { sig: optionsSignature, value: options };
  }
  const stableOptions = stableOptionsRef.current.value;

  const stableParamsRef = useRef<{ sig: string; value: ActionValues }>({
    sig: parametersSignature,
    value: parameters,
  });
  if (stableParamsRef.current.sig !== parametersSignature) {
    stableParamsRef.current = { sig: parametersSignature, value: parameters };
  }
  const stableParameters = stableParamsRef.current.value;

  const catalogScopeKey = useMemo(
    () =>
      [
        memberId,
        String(authzGeneration),
        domainScope,
        ontology,
        action,
        group,
        String(release),
        candidateObjectTypesKey,
      ].join('|'),
    [
      memberId,
      authzGeneration,
      domainScope,
      ontology,
      action,
      group,
      release,
      candidateObjectTypesKey,
    ],
  );

  const contextScopeKey = useMemo(
    () =>
      [
        memberId,
        String(authzGeneration),
        domainScope,
        ontology,
        action,
        group,
        String(release),
        dataSnapshot,
        parameter,
        from !== undefined ? String(from) : '',
        optionsSignature,
        parametersSignature,
      ].join('|'),
    [
      memberId,
      authzGeneration,
      domainScope,
      ontology,
      action,
      group,
      release,
      dataSnapshot,
      parameter,
      from,
      optionsSignature,
      parametersSignature,
    ],
  );

  const [catalogReloadSeq, setCatalogReloadSeq] = useState(0);
  const [catalogState, setCatalogState] = useState<CatalogLoadState>({
    status: 'loading',
    groupDefinition: null,
    actionDefinition: null,
    lookup: EMPTY_ACTION_CATALOG_LOOKUP,
    errorMessage: null,
    errorRequestId: null,
    errorCanRetry: false,
  });

  const [argInputs, setArgInputs] = useState<Record<string, string>>({});
  const [localArgErrors, setLocalArgErrors] = useState<Record<string, string>>({});
  const [paramsExpanded, setParamsExpanded] = useState(false);

  const [loadingMetrics, setLoadingMetrics] = useState(false);
  const [metricsResult, setMetricsResult] = useState<CandidateMetricsResult | null>(null);
  const [submittedArguments, setSubmittedArguments] = useState<Readonly<
    Record<string, QueryValue>
  > | null>(null);
  const [metricsError, setMetricsError] = useState<MetricsErrorState | null>(null);
  const [expandedOptionKeys, setExpandedOptionKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const catalogAbortRef = useRef<AbortController | null>(null);
  const catalogSeqRef = useRef(0);
  const metricsAbortRef = useRef<AbortController | null>(null);
  const metricsSeqRef = useRef(0);

  const abortMetricsRequest = useCallback(() => {
    metricsSeqRef.current += 1;
    metricsAbortRef.current?.abort();
    metricsAbortRef.current = null;
    setLoadingMetrics(false);
  }, []);

  const abortAllRequests = useCallback(() => {
    catalogSeqRef.current += 1;
    catalogAbortRef.current?.abort();
    catalogAbortRef.current = null;
    abortMetricsRequest();
  }, [abortMetricsRequest]);

  useEffect(() => abortAllRequests, [abortAllRequests]);

  // 1. 按传入发布号读取业务目录口径定义、行动定义与涉及的对象/属性中文名称
  useEffect(() => {
    catalogAbortRef.current?.abort();
    abortMetricsRequest();
    setMetricsResult(null);
    setSubmittedArguments(null);
    setMetricsError(null);
    setExpandedOptionKeys(new Set());

    if (!ontology.trim() || !group.trim()) {
      setCatalogState({
        status: 'ready',
        groupDefinition: null,
        actionDefinition: null,
        lookup: EMPTY_ACTION_CATALOG_LOOKUP,
        errorMessage: null,
        errorRequestId: null,
        errorCanRetry: false,
      });
      return;
    }

    const controller = new AbortController();
    catalogAbortRef.current = controller;
    const seq = ++catalogSeqRef.current;

    setCatalogState({
      status: 'loading',
      groupDefinition: null,
      actionDefinition: null,
      lookup: EMPTY_ACTION_CATALOG_LOOKUP,
      errorMessage: null,
      errorRequestId: null,
      errorCanRetry: false,
    });

    const objectTypes = candidateObjectTypesKey ? candidateObjectTypesKey.split('\u001f') : [];

    void (async () => {
      try {
        const bundle = await loadComparisonCatalog(
          requestClient,
          {
            ontology,
            release,
            group,
            action,
            candidateObjectTypes: objectTypes,
          },
          controller.signal,
        );
        if (controller.signal.aborted || seq !== catalogSeqRef.current) {
          return;
        }
        setCatalogState({
          status: 'ready',
          groupDefinition: bundle.groupDefinition,
          actionDefinition: bundle.actionDefinition,
          lookup: buildActionCatalogLookup(bundle.definitions),
          errorMessage: null,
          errorRequestId: null,
          errorCanRetry: false,
        });
      } catch (err) {
        if (controller.signal.aborted || seq !== catalogSeqRef.current || isAbortOrStaleError(err)) {
          return;
        }
        const mapped = mapMetricsProblemError(err, null, businessTimezone);
        setCatalogState({
          status: 'error',
          groupDefinition: null,
          actionDefinition: null,
          lookup: EMPTY_ACTION_CATALOG_LOOKUP,
          errorMessage: mapped.message,
          errorRequestId: mapped.requestId,
          errorCanRetry: mapped.canRetry,
        });
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    catalogScopeKey,
    catalogReloadSeq,
    ontology,
    release,
    group,
    action,
    candidateObjectTypesKey,
    requestClient,
    businessTimezone,
    abortMetricsRequest,
  ]);

  const groupDef = catalogState.groupDefinition;
  const actionDef = catalogState.actionDefinition;
  const lookup = catalogState.lookup;

  const isValidComparableGroup = Boolean(
    groupDef &&
      groupDef.kind === 'function' &&
      groupDef.category === 'metric' &&
      groupDef.metricGroup,
  );

  const { specs: paramSpecs, unsupportedNames: unsupportedParamNames } = useMemo(
    () => extractMetricParameters(isValidComparableGroup ? groupDef : null),
    [groupDef, isValidComparableGroup],
  );

  const metricColumns = useMemo(
    () => extractMetricColumns(isValidComparableGroup ? groupDef : null),
    [groupDef, isValidComparableGroup],
  );

  const carriedMatches = useMemo(
    () =>
      resolveCarriedMetricArguments(
        paramSpecs,
        actionDef,
        parameter,
        stableParameters,
      ),
    [paramSpecs, actionDef, parameter, stableParameters],
  );

  const unfilledSpecs = useMemo(
    () => paramSpecs.filter((spec) => !carriedMatches.has(spec.name)),
    [paramSpecs, carriedMatches],
  );

  const carriedSpecs = useMemo(
    () => paramSpecs.filter((spec) => carriedMatches.has(spec.name)),
    [paramSpecs, carriedMatches],
  );

  const isOptionsCountValid = options.length >= 1 && options.length <= MAX_OPTIONS_PER_COMPARISON;

  // 2. 上下文或目录变化时清空旧结果与在途请求，并按可靠带出初始化参数状态
  useEffect(() => {
    abortMetricsRequest();
    setMetricsResult(null);
    setSubmittedArguments(null);
    setMetricsError(null);
    setLocalArgErrors({});
    setExpandedOptionKeys(new Set());

    const initialInputs: Record<string, string> = {};
    for (const spec of paramSpecs) {
      const matched = carriedMatches.get(spec.name);
      initialInputs[spec.name] = matched ? matched.rawText : '';
    }
    setArgInputs(initialInputs);
    setParamsExpanded(false);
  }, [contextScopeKey, catalogState.status, groupDef?.id, groupDef?.version, paramSpecs, carriedMatches, abortMetricsRequest]);

  // 3. 发起只读指标比较请求（严格白名单字段、按会话与响应一致性核对）
  const executeMetricsRequest = useCallback(
    async (
      args: Readonly<Record<string, QueryValue>>,
      externalController?: AbortController,
    ): Promise<void> => {
      if (stableOptions.length === 0 || stableOptions.length > MAX_OPTIONS_PER_COMPARISON) {
        return;
      }

      if (!externalController) {
        metricsAbortRef.current?.abort();
      }
      const controller = externalController ?? new AbortController();
      metricsAbortRef.current = controller;
      const seq = ++metricsSeqRef.current;
      const expectedOptionKeys = stableOptions.map((opt) => opt.optionKey);

      setLoadingMetrics(true);
      setMetricsError(null);

      try {
        const { data, requestId } = await getCandidateMetrics(
          requestClient,
          {
            ontology,
            group,
            release,
            dataSnapshot,
            optionKeys: expectedOptionKeys,
            arguments: args,
          },
          controller.signal,
        );

        if (controller.signal.aborted || seq !== metricsSeqRef.current) {
          return;
        }

        const check = validateCandidateMetricsResult(data, {
          group,
          release,
          dataSnapshot,
          optionKeys: expectedOptionKeys,
        });
        if (!check.valid) {
          setMetricsResult(null);
          setSubmittedArguments(null);
          setMetricsError({
            message: check.reason || '返回结果与当前比较上下文不一致，请重新比较。',
            requestId,
            fieldErrors: {},
            canRetry: true,
          });
          return;
        }

        setMetricsResult(data);
        setSubmittedArguments(args);
        setMetricsError(null);
      } catch (err) {
        if (controller.signal.aborted || seq !== metricsSeqRef.current || isAbortOrStaleError(err)) {
          return;
        }
        setMetricsResult(null);
        setSubmittedArguments(null);
        setMetricsError(mapMetricsProblemError(err, groupDef, businessTimezone));
      } finally {
        if (seq === metricsSeqRef.current) {
          setLoadingMetrics(false);
          if (metricsAbortRef.current === controller) {
            metricsAbortRef.current = null;
          }
        }
      }
    },
    [requestClient, ontology, group, release, dataSnapshot, stableOptions, groupDef, businessTimezone],
  );

  // 4. 无待填参数时，目录就绪后直接执行一次比较；上下文变化或卸载时取消在途请求
  const canAutoCompare =
    catalogState.status === 'ready' &&
    isValidComparableGroup &&
    metricColumns.length > 0 &&
    unsupportedParamNames.length === 0 &&
    unfilledSpecs.length === 0 &&
    isOptionsCountValid;

  const autoCompareKey = useMemo(() => {
    if (!canAutoCompare || !groupDef) {
      return '';
    }
    const carriedEntries = paramSpecs
      .map((spec) => [spec.name, carriedMatches.get(spec.name)?.value ?? null] as const);
    return `${contextScopeKey}|${groupDef.id}|${groupDef.version}|${JSON.stringify(carriedEntries)}`;
  }, [canAutoCompare, groupDef, contextScopeKey, paramSpecs, carriedMatches]);

  useEffect(() => {
    if (!autoCompareKey) {
      return;
    }
    const args: Record<string, QueryValue> = {};
    for (const spec of paramSpecs) {
      const matched = carriedMatches.get(spec.name);
      if (matched) {
        args[spec.name] = matched.value;
      }
    }
    const controller = new AbortController();
    void executeMetricsRequest(args, controller);
    return () => {
      controller.abort();
    };
  }, [autoCompareKey, paramSpecs, carriedMatches, executeMetricsRequest]);

  // 5. 同名候选项的业务区分字段（仅重名项展示副标，严格保留传入顺序）
  const homonymDistinguishers = useMemo(() => {
    const titleCounts = new Map<string, number>();
    for (const opt of options) {
      const key = opt.title.trim() || String(opt.key);
      titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
    }

    const byType = new Map<
      string,
      Array<{ readonly idx: number; readonly opt: ActionCandidatePage['items'][number] }>
    >();
    options.forEach((opt, idx) => {
      const list = byType.get(opt.objectType);
      if (list) {
        list.push({ idx, opt });
      } else {
        byType.set(opt.objectType, [{ idx, opt }]);
      }
    });

    const out = new Map<number, string>();
    for (const [objType, entries] of byType.entries()) {
      const candidates = entries.map((e) => ({
        objectType: e.opt.objectType,
        key: e.opt.key,
        title: e.opt.title,
        properties: e.opt.properties,
        match: 'name' as const,
      }));
      const map = buildCandidateDistinguishers(candidates, objType, lookup);
      entries.forEach((entry, localIdx) => {
        const titleKey = entry.opt.title.trim() || String(entry.opt.key);
        if ((titleCounts.get(titleKey) ?? 0) >= 2) {
          const dist = map.get(`${String(entry.opt.key)}::${localIdx}`) ?? '';
          if (dist) {
            out.set(entry.idx, dist);
          }
        }
      });
    }
    return out;
  }, [options, lookup]);

  // 按 optionKey 映射结果项，同时渲染严格遵循 options 传入顺序
  const resultByOptionKey = useMemo(() => {
    const map = new Map<string, OptionMetrics>();
    if (metricsResult) {
      for (const item of metricsResult.items) {
        map.set(item.optionKey, item);
      }
    }
    return map;
  }, [metricsResult]);

  // 统计每列实际返回的非空单位集合，避免跨行混排异单位
  const observedUnitsByColumn = useMemo(() => {
    const map = new Map<string, Set<string>>();
    if (!metricsResult) {
      return map;
    }
    for (const col of metricColumns) {
      const units = new Set<string>();
      for (const item of metricsResult.items) {
        if (item.status !== 'ok') {
          continue;
        }
        const mVal = item.metrics?.[col.key];
        if (!mVal || mVal.unknown === true || mVal.value === undefined || isRuntimeNull(mVal.value)) {
          continue;
        }
        const unitText = normalizeUnit(mVal.unit) || normalizeUnit(col.unit);
        if (unitText) {
          units.add(unitText);
        }
      }
      map.set(col.key, units);
    }
    return map;
  }, [metricsResult, metricColumns]);

  const compareAtTimestamp = useMemo(() => {
    const appliesAtKey = groupDef?.appliesAt;
    if (!appliesAtKey || !submittedArguments) {
      return null;
    }
    const raw = submittedArguments[appliesAtKey];
    return typeof raw === 'string' ? raw : null;
  }, [groupDef?.appliesAt, submittedArguments]);

  const incompleteSummary = useMemo(() => {
    if (!metricsResult) {
      return { hasIncomplete: false, hasIncomparable: false };
    }
    let hasIncomplete = false;
    let hasIncomparable = false;
    for (const opt of options) {
      const item = resultByOptionKey.get(opt.optionKey);
      if (!item || item.status !== 'ok') {
        hasIncomplete = true;
        continue;
      }
      for (const col of metricColumns) {
        const cell = evaluateMetricCell(
          col,
          item,
          groupDef,
          observedUnitsByColumn.get(col.key) ?? new Set<string>(),
          compareAtTimestamp,
          businessTimezone,
        );
        if (cell.kind === 'unknown' || cell.kind === 'null') {
          hasIncomplete = true;
        } else if (cell.kind === 'incomparable') {
          hasIncomparable = true;
        }
      }
    }
    return { hasIncomplete, hasIncomparable };
  }, [
    metricsResult,
    options,
    resultByOptionKey,
    metricColumns,
    groupDef,
    observedUnitsByColumn,
    compareAtTimestamp,
    businessTimezone,
  ]);

  const standardSummary = useMemo(() => buildStandardSummaryText(metricColumns), [metricColumns]);

  const handleArgChange = (name: string, nextValue: string): void => {
    abortMetricsRequest();
    setMetricsResult(null);
    setSubmittedArguments(null);
    setMetricsError(null);
    setExpandedOptionKeys(new Set());
    setArgInputs((prev) => ({ ...prev, [name]: nextValue }));
    setLocalArgErrors((prev) => {
      if (!(name in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[name];
      return next;
    });
  };

  const handleSubmitParams = (): void => {
    if (loadingMetrics || !isOptionsCountValid) {
      return;
    }
    const nextArgs: Record<string, QueryValue> = {};
    const nextErrors: Record<string, string> = {};

    for (const spec of paramSpecs) {
      const raw = argInputs[spec.name] ?? '';
      const parsed = parseMetricArgumentInput(spec.type, raw);
      if (!parsed.ok) {
        nextErrors[spec.name] = parsed.error;
      } else {
        nextArgs[spec.name] = parsed.value;
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setLocalArgErrors(nextErrors);
      return;
    }

    setLocalArgErrors({});
    void executeMetricsRequest(nextArgs);
  };

  const handleCloseClick = (): void => {
    abortAllRequests();
    onClose();
  };

  const toggleOptionEvidence = (optionKey: string): void => {
    setExpandedOptionKeys((prev) => {
      const next = new Set(prev);
      if (next.has(optionKey)) {
        next.delete(optionKey);
      } else {
        next.add(optionKey);
      }
      return next;
    });
  };

  const visibleParamSpecs: readonly MetricParameterSpec[] =
    unfilledSpecs.length > 0
      ? paramsExpanded
        ? paramSpecs
        : unfilledSpecs
      : paramsExpanded
        ? paramSpecs
        : [];

  const showParamToggle =
    catalogState.status === 'ready' &&
    isValidComparableGroup &&
    carriedSpecs.length > 0 &&
    unsupportedParamNames.length === 0;

  const rowScopeInfo = metricsResult
    ? formatRowScopeSummary(metricsResult.rowScope, lookup)
    : { text: '', restricted: false };
  const withheldText = metricsResult
    ? formatWithheldSummary(metricsResult.withheld, lookup)
    : '';
  const hasFreshnessWarning = Boolean(
    metricsResult?.freshness.some((f) => f.behind || f.stale || !f.coveredThrough),
  );

  const isPanelReady =
    isOptionsCountValid &&
    catalogState.status === 'ready' &&
    isValidComparableGroup &&
    metricColumns.length > 0 &&
    unsupportedParamNames.length === 0;
  const showHeaderStandard = Boolean(
    standardSummary && isPanelReady && !metricsResult && visibleParamSpecs.length > 0,
  );
  const headingTitle = groupDef?.name?.trim() || '候选指标比较';
  const totalColCount = metricColumns.length + 2;

  return (
    <section
      className={styles.panel}
      aria-label={headingTitle}
      data-testid="action-metrics-comparison"
    >
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <span className={styles.titleIcon} aria-hidden="true">
            <GRule size={16} />
          </span>
          <h3 className={styles.title}>{headingTitle}</h3>
          {showHeaderStandard && (
            <span className={styles.standardSummary}>{standardSummary}</span>
          )}
        </div>
        <div className={styles.headerActions}>
          {showParamToggle && (
            <Button
              type="button"
              size="sm"
              kind="ghost"
              aria-expanded={paramsExpanded}
              onClick={() => setParamsExpanded((prev) => !prev)}
            >
              {paramsExpanded
                ? unfilledSpecs.length > 0
                  ? '收起已带入参数'
                  : '收起参数'
                : unfilledSpecs.length > 0
                  ? `含已带入参数（${carriedSpecs.length}）`
                  : '调整参数'}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            kind="ghost"
            data-testid="action-metrics-close"
            onClick={handleCloseClick}
          >
            <IconClose size={14} aria-hidden="true" />
            <span>关闭</span>
          </Button>
        </div>
      </header>

      {!isOptionsCountValid ? (
        <div className={styles.calloutWarn} role="status">
          {options.length === 0
            ? '请先选择至少 1 项候选后再比较。'
            : `单次最多比较 ${MAX_OPTIONS_PER_COMPARISON} 项候选，当前已选 ${options.length} 项。`}
        </div>
      ) : catalogState.status === 'loading' ? (
        <div className={styles.statusMessage} role="status">
          正在读取口径定义…
        </div>
      ) : catalogState.status === 'error' ? (
        <ErrorNotice
          message={catalogState.errorMessage || '读取口径定义失败，请重试。'}
          requestId={catalogState.errorRequestId ?? undefined}
          action={
            catalogState.errorCanRetry ? (
              <Button
                type="button"
                size="sm"
                kind="secondary"
                onClick={() => setCatalogReloadSeq((prev) => prev + 1)}
              >
                <IconRefresh size={14} aria-hidden="true" />
                <span>重试</span>
              </Button>
            ) : undefined
          }
        />
      ) : !groupDef ? (
        <div className={styles.calloutWarn} role="alert">
          当前身份在发布 #{release} 中无权读取该口径，暂无法比较。
        </div>
      ) : !isValidComparableGroup ? (
        <div className={styles.calloutWarn} role="alert">
          当前口径未配置可比组，暂无法用于候选比较。
        </div>
      ) : metricColumns.length === 0 ? (
        <div className={styles.calloutWarn} role="alert">
          当前口径未声明可比较的指标输出。
        </div>
      ) : unsupportedParamNames.length > 0 ? (
        <div className={styles.calloutWarn} role="alert">
          存在当前界面暂不支持的参数类型：{unsupportedParamNames.join('、')}。
        </div>
      ) : (
        <>
          {visibleParamSpecs.length > 0 && (() => {
            const renderParamControl = (
              spec: MetricParameterSpec,
              inputId: string,
              valueText: string,
              fieldError: string | undefined,
            ): ReactElement => {
              if (spec.type === 'boolean') {
                const boolOptions: SelectOption<string>[] = [
                  { value: '__empty__', label: '请选择' },
                  { value: 'true', label: '是' },
                  { value: 'false', label: '否' },
                ];
                return (
                  <Select
                    aria-label={spec.label}
                    options={boolOptions}
                    value={valueText === 'true' || valueText === 'false' ? valueText : '__empty__'}
                    error={fieldError}
                    onValueChange={(nextVal) =>
                      handleArgChange(
                        spec.name,
                        !nextVal || nextVal === '__empty__' ? '' : nextVal,
                      )
                    }
                  />
                );
              }

              if (spec.type === 'timestamp') {
                return (
                  <div className={styles.paramRow}>
                    <Input
                      id={inputId}
                      size="sm"
                      type="text"
                      monospace
                      wrapperClassName={styles.paramGrow}
                      value={valueText}
                      error={fieldError}
                      placeholder="YYYY-MM-DDTHH:mm:ss+08:00"
                      data-testid={`metrics-arg-input-${spec.name}`}
                      onChange={(e) => handleArgChange(spec.name, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleSubmitParams();
                        }
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      kind="secondary"
                      onClick={() =>
                        handleArgChange(
                          spec.name,
                          formatCurrentTimestampForTimezone(businessTimezone),
                        )
                      }
                    >
                      当前时刻
                    </Button>
                  </div>
                );
              }

              return (
                <Input
                  id={inputId}
                  size="sm"
                  type={spec.type === 'date' ? 'date' : 'text'}
                  inputMode={
                    spec.type === 'integer'
                      ? 'numeric'
                      : spec.type === 'decimal'
                        ? 'decimal'
                        : undefined
                  }
                  monospace={spec.type === 'integer' || spec.type === 'decimal'}
                  value={valueText}
                  error={fieldError}
                  data-testid={`metrics-arg-input-${spec.name}`}
                  onChange={(e) => handleArgChange(spec.name, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSubmitParams();
                    }
                  }}
                />
              );
            };

            const submitButton = (
              <Button
                type="button"
                size="sm"
                kind="primary"
                loading={loadingMetrics}
                data-testid="action-metrics-submit"
                onClick={handleSubmitParams}
              >
                {metricsResult ? '重新比较' : '开始比较'}
              </Button>
            );

            if (visibleParamSpecs.length === 1 && visibleParamSpecs[0]) {
              const spec = visibleParamSpecs[0];
              const inputId = `metrics-arg-${spec.name}`;
              const valueText = argInputs[spec.name] ?? '';
              const fieldError =
                localArgErrors[spec.name] ?? metricsError?.fieldErrors[spec.name];
              const carriedMatch = carriedMatches.get(spec.name);
              const isModifiedCarried =
                carriedMatch !== undefined && valueText !== carriedMatch.rawText;

              return (
                <div
                  className={styles.paramForm}
                  role="group"
                  aria-label="比较参数"
                  data-testid="action-metrics-params-form"
                >
                  <div className={styles.paramInlineRow}>
                    <div className={styles.paramInlineHead}>
                      <span className={styles.paramLabelGroup}>
                        {spec.type === 'boolean' ? (
                          <span className={styles.paramLabel}>{spec.label}</span>
                        ) : (
                          <label htmlFor={inputId} className={styles.paramLabel}>
                            {spec.label}
                          </label>
                        )}
                        {spec.unit && <span className={styles.paramUnit}>{spec.unit}</span>}
                      </span>
                      {isModifiedCarried && carriedMatch && (
                        <button
                          type="button"
                          className={styles.inlineLinkBtn}
                          onClick={() => handleArgChange(spec.name, carriedMatch.rawText)}
                        >
                          恢复带入值
                        </button>
                      )}
                    </div>
                    <div
                      className={
                        spec.type === 'timestamp'
                          ? styles.paramInlineControlWide
                          : styles.paramInlineControl
                      }
                    >
                      {renderParamControl(spec, inputId, valueText, fieldError)}
                    </div>
                    <div className={styles.paramInlineAction}>{submitButton}</div>
                  </div>
                </div>
              );
            }

            return (
              <div
                className={styles.paramForm}
                role="group"
                aria-label="比较参数"
                data-testid="action-metrics-params-form"
              >
                <div className={styles.paramGrid}>
                  {visibleParamSpecs.map((spec) => {
                    const inputId = `metrics-arg-${spec.name}`;
                    const valueText = argInputs[spec.name] ?? '';
                    const fieldError =
                      localArgErrors[spec.name] ?? metricsError?.fieldErrors[spec.name];
                    const carriedMatch = carriedMatches.get(spec.name);
                    const isModifiedCarried =
                      carriedMatch !== undefined && valueText !== carriedMatch.rawText;

                    return (
                      <div key={spec.name} className={styles.paramField}>
                        <div className={styles.paramHead}>
                          <span className={styles.paramLabelGroup}>
                            {spec.type === 'boolean' ? (
                              <span className={styles.paramLabel}>{spec.label}</span>
                            ) : (
                              <label htmlFor={inputId} className={styles.paramLabel}>
                                {spec.label}
                              </label>
                            )}
                            {spec.unit && <span className={styles.paramUnit}>{spec.unit}</span>}
                          </span>
                          {isModifiedCarried && carriedMatch && (
                            <button
                              type="button"
                              className={styles.inlineLinkBtn}
                              onClick={() => handleArgChange(spec.name, carriedMatch.rawText)}
                            >
                              恢复带入值
                            </button>
                          )}
                        </div>
                        {renderParamControl(spec, inputId, valueText, fieldError)}
                      </div>
                    );
                  })}
                </div>

                <div className={styles.paramActions}>{submitButton}</div>
              </div>
            );
          })()}

          {metricsError && (
            <ErrorNotice
              message={metricsError.message}
              requestId={metricsError.requestId ?? undefined}
              action={
                metricsError.canRetry ? (
                  <Button
                    type="button"
                    size="sm"
                    kind="secondary"
                    loading={loadingMetrics}
                    onClick={handleSubmitParams}
                  >
                    <IconRefresh size={14} aria-hidden="true" />
                    <span>重试</span>
                  </Button>
                ) : undefined
              }
            />
          )}

          {loadingMetrics && !metricsResult && (
            <div className={styles.statusMessage} role="status">
              正在计算 {options.length} 项候选的比较指标…
            </div>
          )}

          {metricsResult && (
            <>
              <div className={styles.scopeBar} role="status">
                <span>已比较 {options.length} 项</span>
                {rowScopeInfo.text && (
                  <span className={rowScopeInfo.restricted ? styles.scopeWarn : undefined}>
                    数据范围：{rowScopeInfo.text}
                  </span>
                )}
                {withheldText && (
                  <span className={styles.scopeWarn}>受限未展示属性：{withheldText}</span>
                )}
                {hasFreshnessWarning && (
                  <span className={styles.scopeWarn}>部分数据存在延迟或覆盖时刻未知</span>
                )}
                {incompleteSummary.hasIncomplete && (
                  <span className={styles.scopeWarn}>部分候选缺值或未解析，比较不完整</span>
                )}
                {incompleteSummary.hasIncomparable && (
                  <span className={styles.scopeWarn}>存在不可比项，请核对单位或预报覆盖时刻</span>
                )}
              </div>

              <div className={styles.tableWrap}>
                <table className={styles.table} data-testid="action-metrics-table">
                  <thead>
                    <tr>
                      <th scope="col" className={styles.optionCol}>
                        候选项
                      </th>
                      {metricColumns.map((col) => (
                        <th key={col.key} scope="col" className={styles.metricCol}>
                          <div className={styles.colHeadMain}>
                            <span>{col.label}</span>
                            {col.unit && (
                              <span className={styles.colHeadUnit}>（{col.unit}）</span>
                            )}
                          </div>
                          <div className={styles.colHeadMeta}>
                            {col.direction && (
                              <span>{col.direction === 'min' ? '↓ 越小越好' : '↑ 越大越好'}</span>
                            )}
                            {col.standard && <span>{col.standard}</span>}
                            {col.forecast && <span className={styles.roleTag}>预报</span>}
                            {col.role === 'mandatory' && (
                              <span className={`${styles.roleTag} ${styles.roleTagStrong}`}>
                                强制
                              </span>
                            )}
                            {col.role === 'default' && (
                              <span className={`${styles.roleTag} ${styles.roleTagStrong}`}>
                                默认
                              </span>
                            )}
                            {col.role === 'preference' && (
                              <span className={styles.roleTag}>偏好</span>
                            )}
                          </div>
                        </th>
                      ))}
                      <th scope="col" className={styles.evidenceCol}>
                        依据
                      </th>
                    </tr>
                  </thead>

                  <tbody>
                    {options.map((opt, idx) => {
                      const item = resultByOptionKey.get(opt.optionKey);
                      const titleText = opt.title.trim() || String(opt.key);
                      const subLabel = homonymDistinguishers.get(idx);
                      const isExpanded = expandedOptionKeys.has(opt.optionKey);
                      const detailRowId = `metrics-evidence-${idx}`;

                      const inputEntries = item?.inputs ? Object.entries(item.inputs) : [];
                      const branchEntries =
                        item?.status === 'ok'
                          ? metricColumns
                              .map((col) => {
                                const mVal = item.metrics?.[col.key];
                                return typeof mVal?.case === 'number'
                                  ? { label: col.label, caseNum: mVal.case }
                                  : null;
                              })
                              .filter(
                                (entry): entry is { readonly label: string; readonly caseNum: number } =>
                                  entry !== null,
                              )
                          : [];

                      return (
                        <Fragment key={`${opt.optionKey}-${idx}`}>
                          <tr
                            className={styles.dataRow}
                            data-testid={`action-metrics-row-${idx}`}
                          >
                            <th scope="row" className={styles.optionCol}>
                              <div className={styles.optionCell}>
                                <span className={styles.optionTitle}>{titleText}</span>
                                {subLabel && <span className={styles.optionSub}>{subLabel}</span>}
                              </div>
                            </th>

                            {!item ? (
                              <td colSpan={Math.max(1, metricColumns.length)}>
                                <StatusDot tone="warn" label="未返回结果" />
                              </td>
                            ) : item.status === 'not_found' ? (
                              <td colSpan={Math.max(1, metricColumns.length)}>
                                <StatusDot tone="idle" label="未找到" />
                              </td>
                            ) : item.status === 'unresolved' ? (
                              <td colSpan={Math.max(1, metricColumns.length)}>
                                <StatusDot tone="warn" label="未解析" />
                              </td>
                            ) : (
                              metricColumns.map((col) => {
                                const cell = evaluateMetricCell(
                                  col,
                                  item,
                                  groupDef,
                                  observedUnitsByColumn.get(col.key) ?? new Set<string>(),
                                  compareAtTimestamp,
                                  businessTimezone,
                                );

                                return (
                                  <td key={col.key} className={styles.metricCol}>
                                    <div className={styles.metricCell}>
                                      {cell.kind === 'null' ? (
                                        <span className={styles.metricNull}>—</span>
                                      ) : cell.kind === 'unknown' ? (
                                        <>
                                          <StatusDot tone="warn" label="未知" />
                                          <span className={styles.metricSub}>
                                            {cell.missingText}
                                          </span>
                                          {cell.detailText && (
                                            <span className={styles.metricWarnText}>
                                              {cell.detailText}
                                            </span>
                                          )}
                                        </>
                                      ) : cell.kind === 'incomparable' ? (
                                        <>
                                          <StatusDot tone="warn" label="不可比" />
                                          <span className={styles.metricSub}>
                                            {cell.valueText}
                                            {cell.actualUnit ? ` ${cell.actualUnit}` : ''}
                                          </span>
                                          <span className={styles.metricWarnText}>
                                            {cell.reason}
                                          </span>
                                        </>
                                      ) : (
                                        <>
                                          <span className={styles.metricValue}>
                                            {cell.valueText}
                                            {cell.unit && (
                                              <span className={styles.metricUnitInline}>
                                                {cell.unit}
                                              </span>
                                            )}
                                          </span>
                                          {cell.forecastNote && (
                                            <span className={styles.metricSub}>
                                              {cell.forecastNote}
                                            </span>
                                          )}
                                        </>
                                      )}
                                    </div>
                                  </td>
                                );
                              })
                            )}

                            <td className={styles.evidenceCol}>
                              <button
                                type="button"
                                className={styles.evidenceBtn}
                                aria-expanded={isExpanded}
                                aria-controls={detailRowId}
                                data-testid={`action-metrics-evidence-btn-${idx}`}
                                onClick={() => toggleOptionEvidence(opt.optionKey)}
                              >
                                {isExpanded ? (
                                  <IconChevronDown size={13} aria-hidden="true" />
                                ) : (
                                  <IconChevronRight size={13} aria-hidden="true" />
                                )}
                                <span>依据</span>
                              </button>
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr id={detailRowId} className={styles.detailRow}>
                              <td colSpan={totalColCount}>
                                <div className={styles.detailBox}>
                                  {!item ? (
                                    <span>服务端未返回该选项的计算结果。</span>
                                  ) : item.status === 'not_found' ? (
                                    <span>当前读取清单中未找到该对象，未参与指标计算。</span>
                                  ) : item.status === 'unresolved' ? (
                                    <span>
                                      当前身份授权范围无法解析该对象，未返回其指标与输入。
                                    </span>
                                  ) : (
                                    <>
                                      {inputEntries.length > 0 && (
                                        <div>
                                          <div className={styles.detailSectionTitle}>计算输入</div>
                                          <ul className={styles.detailList}>
                                            {inputEntries.map(([inName, inVal]) => {
                                              const inDef = groupDef.inputs?.[inName];
                                              const inLabel =
                                                normalizeLabel(inDef?.label) || inName;
                                              return (
                                                <li key={inName} className={styles.detailItem}>
                                                  <span className={styles.detailKey}>
                                                    {inLabel}：
                                                  </span>
                                                  <span className={styles.detailVal}>
                                                    {formatInputEvidenceValue(
                                                      inVal,
                                                      inDef,
                                                      businessTimezone,
                                                    )}
                                                  </span>
                                                </li>
                                              );
                                            })}
                                          </ul>
                                        </div>
                                      )}

                                      {branchEntries.length > 0 && (
                                        <div>
                                          <div className={styles.detailSectionTitle}>命中分支</div>
                                          <ul className={styles.detailList}>
                                            {branchEntries.map((entry) => (
                                              <li key={entry.label} className={styles.detailItem}>
                                                <span className={styles.detailKey}>
                                                  {entry.label}：
                                                </span>
                                                <span className={styles.detailVal}>
                                                  第 {entry.caseNum} 分支
                                                </span>
                                              </li>
                                            ))}
                                          </ul>
                                        </div>
                                      )}
                                    </>
                                  )}
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <details
                className={styles.receiptDetails}
                data-testid="action-metrics-receipt-details"
              >
                <summary>
                  读取依据与回执 · 口径 v{metricsResult.group.version}
                </summary>
                <dl className={styles.receiptGrid}>
                  <dt>口径版本</dt>
                  <dd>
                    v{metricsResult.group.version}（发布 #{metricsResult.release}）
                  </dd>
                  <dt>读取回执</dt>
                  <dd className={styles.mono}>{metricsResult.receipt}</dd>
                  <dt>读取清单</dt>
                  <dd className={styles.mono}>{metricsResult.dataSnapshot}</dd>
                  {metricsResult.freshness.length > 0 && (
                    <>
                      <dt>数据时间</dt>
                      <dd>
                        {metricsResult.freshness
                          .map((entry) => formatFreshnessEntry(entry, lookup, businessTimezone))
                          .join('；')}
                      </dd>
                    </>
                  )}
                  {rowScopeInfo.text && (
                    <>
                      <dt>数据范围</dt>
                      <dd>{rowScopeInfo.text}</dd>
                    </>
                  )}
                  {withheldText && (
                    <>
                      <dt>受限属性</dt>
                      <dd>{withheldText}</dd>
                    </>
                  )}
                  {metricsResult.issues.length > 0 && (
                    <>
                      <dt>数据提示</dt>
                      <dd>
                        {metricsResult.issues
                          .map((issue) => {
                            const typeName = resolveCatalogObjectName(lookup, issue.objectType);
                            const propText = issue.property
                              ? `.${resolveCatalogPropertyName(lookup, issue.objectType, issue.property)}`
                              : '';
                            return `${typeName}${propText}：${ISSUE_KIND_LABELS[issue.kind]}`;
                          })
                          .join('；')}
                      </dd>
                    </>
                  )}
                  {metricsResult.group.manifest && (
                    <>
                      <dt>清单摘要</dt>
                      <dd className={styles.mono}>{metricsResult.group.manifest}</dd>
                    </>
                  )}
                  {metricsResult.group.artifact && (
                    <>
                      <dt>制品摘要</dt>
                      <dd className={styles.mono}>{metricsResult.group.artifact}</dd>
                    </>
                  )}
                </dl>
              </details>
            </>
          )}
        </>
      )}
    </section>
  );
}
