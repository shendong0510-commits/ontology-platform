// 规则与口径试算纯业务逻辑：合并两版输入输出、严格类型与时区解析、载荷装配、结果与异常格式化。
import { formatChangeTimestamp } from '../../../shared/api/changes';
import type { ParsedProblem } from '../../../shared/api/requests';
import type {
  FunctionInput,
  FunctionInputValue,
  FunctionOutput,
  FunctionOutputValue,
  FunctionReferenceMap,
  FunctionTrial,
  MissingObject,
  ObjectFreshness,
  ObjectKey,
  ObjectRows,
  ObjectValueIssue,
  PropertyBaseType,
  QueryValue,
  SavedFunctionDraft,
  TrialResult,
  WithheldColumn,
} from '../../../shared/api/rules';
import { resolveObjectDisplayName, resolvePropertyDisplayName } from './ruleModel';

export const MAX_TRIAL_BATCH = 10;
export const TRIAL_BOOL_NULL_VALUE = '__null__';

const SAFE_INT_MIN = -9007199254740991n;
const SAFE_INT_MAX = 9007199254740991n;
const INTEGER_PATTERN = /^[+-]?\d+$/;
const RAW_DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const SERVER_DECIMAL_PATTERN = /^-?(0|[1-9][0-9]*)([.][0-9]+)?$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;
const MAX_TIMESTAMP_FRACTION_DIGITS = 6;

export interface TrialObjectColumn {
  readonly key: string;
  readonly label: string;
  readonly baseType: PropertyBaseType;
  readonly unit?: string;
}

export interface TrialInputField {
  readonly key: string;
  readonly label: string;
  readonly type: FunctionInput['type'];
  readonly unit?: string;
  readonly isParameter: boolean;
  readonly isAppliesAt: boolean;
  readonly versionScope: 'both' | 'draft' | 'published';
  readonly objectKeyType?: PropertyBaseType;
  readonly objectColumns?: readonly TrialObjectColumn[];
}

export interface TrialOutputMeta {
  readonly key: string;
  readonly label: string;
  readonly type: FunctionOutput['type'] | null;
  readonly unit?: string;
  readonly milliseconds?: number;
}

export interface SampleObjectRowDraft {
  readonly id: string;
  readonly key: string;
  readonly values: Readonly<Record<string, string>>;
}

export interface SampleObjectListDraft {
  readonly isNull: boolean;
  readonly rows: readonly SampleObjectRowDraft[];
}

export interface SampleGroupDraft {
  readonly id: string;
  readonly scalars: Readonly<Record<string, string>>;
  readonly objectLists: Readonly<Record<string, SampleObjectListDraft>>;
}

export interface TrialProblemDescription {
  readonly summary: string;
  readonly fieldItems: ReadonlyArray<{ readonly label: string; readonly reason: string }>;
}

type ParseScalarResult =
  | { readonly ok: true; readonly value: QueryValue | null }
  | { readonly ok: false; readonly error: string };

/** 将 ObjectKey（字符串或整数）编码为无冲突选项键，保留原始数值/文本类型。 */
export function encodeObjectKey(key: ObjectKey): string {
  return typeof key === 'number' ? `n:${key}` : `s:${key}`;
}

export function formatObjectKeyText(key: ObjectKey): string {
  return String(key);
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function getTimeZoneOffsetMinutes(utcMs: number, timeZone: string): number | null {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const parts = formatter.formatToParts(new Date(utcMs));
    const readPart = (type: Intl.DateTimeFormatPartTypes): number => {
      const value = parts.find((part) => part.type === type)?.value;
      return value ? Number.parseInt(value, 10) : Number.NaN;
    };
    const year = readPart('year');
    const month = readPart('month');
    const day = readPart('day');
    const rawHour = readPart('hour');
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = readPart('minute');
    const second = readPart('second');
    if ([year, month, day, hour, minute, second].some((n) => Number.isNaN(n))) {
      return null;
    }
    const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    return Math.round((wallAsUtc - utcMs) / 60_000);
  } catch {
    return null;
  }
}

function formatOffsetMinutes(totalMinutes: number): string {
  const sign = totalMinutes < 0 ? '-' : '+';
  const abs = Math.abs(totalMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

function resolveOffsetForWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): string | null {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const firstPass = getTimeZoneOffsetMinutes(guessUtc, timeZone);
  if (firstPass === null) {
    return null;
  }
  const refinedUtc = guessUtc - firstPass * 60_000;
  const secondPass = getTimeZoneOffsetMinutes(refinedUtc, timeZone);
  return formatOffsetMinutes(secondPass ?? firstPass);
}

/** 格式化当前业务时区标注；未配置业务时区时明确提示需带偏移，不推算本地时区。 */
export function formatBusinessTimezoneBadge(businessTimezone: string | null): string {
  const tz = businessTimezone?.trim();
  if (!tz) {
    return '需写明时区偏移';
  }
  const offset = getTimeZoneOffsetMinutes(Date.now(), tz);
  if (offset === null) {
    return tz;
  }
  return `${tz} (UTC${formatOffsetMinutes(offset)})`;
}

/** 按服务端 -?(0|[1-9][0-9]*)([.][0-9]+)? 纯文本规范化十进制数，不经浮点转换、不损精度。 */
function normalizeCanonicalDecimal(raw: string): string | null {
  if (!RAW_DECIMAL_PATTERN.test(raw)) {
    return null;
  }
  const isNegative = raw.startsWith('-');
  const unsigned = raw.startsWith('+') || raw.startsWith('-') ? raw.slice(1) : raw;
  const dotIndex = unsigned.indexOf('.');
  const rawInt = dotIndex >= 0 ? unsigned.slice(0, dotIndex) : unsigned;
  const rawFrac = dotIndex >= 0 ? unsigned.slice(dotIndex + 1) : null;

  const intPart = (rawInt || '0').replace(/^0+(?=\d)/, '') || '0';
  const isAllZero = intPart === '0' && (!rawFrac || /^0+$/.test(rawFrac));
  const sign = isNegative && !isAllZero ? '-' : '';
  const canonical = rawFrac !== null ? `${sign}${intPart}.${rawFrac}` : `${sign}${intPart}`;
  return SERVER_DECIMAL_PATTERN.test(canonical) ? canonical : null;
}

/** 按类型与业务时区严格校验并转换单个输入值：布尔含 false、整数含 0 且守 ±(2^53-1)、小数按服务端十进制文本规范化、时间明确时区且小数秒最多 6 位。 */
export function parseScalarInputValue(
  raw: string,
  type: PropertyBaseType,
  options: { readonly required: boolean; readonly businessTimezone: string | null },
): ParseScalarResult {
  if (type === 'boolean') {
    if (raw === 'true') {
      return { ok: true, value: true };
    }
    if (raw === 'false') {
      return { ok: true, value: false };
    }
    if (!options.required && (raw === '' || raw === TRIAL_BOOL_NULL_VALUE)) {
      return { ok: true, value: null };
    }
    return { ok: false, error: '请选择“是”或“否”。' };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    if (options.required) {
      return { ok: false, error: '请填写此项。' };
    }
    return { ok: true, value: null };
  }

  if (type === 'string') {
    return { ok: true, value: raw };
  }

  if (type === 'integer') {
    if (!INTEGER_PATTERN.test(trimmed)) {
      return { ok: false, error: '请输入有效整数。' };
    }
    try {
      const parsed = BigInt(trimmed);
      if (parsed < SAFE_INT_MIN || parsed > SAFE_INT_MAX) {
        return { ok: false, error: '整数超出支持范围（±9007199254740991）。' };
      }
      const num = Number(trimmed);
      return { ok: true, value: Object.is(num, -0) ? 0 : num };
    } catch {
      return { ok: false, error: '请输入有效整数。' };
    }
  }

  if (type === 'decimal') {
    const canonical = normalizeCanonicalDecimal(trimmed);
    if (!canonical) {
      return { ok: false, error: '请输入十进制数字（不支持科学计数法）。' };
    }
    return { ok: true, value: canonical };
  }

  if (type === 'date') {
    const match = DATE_PATTERN.exec(trimmed);
    if (!match) {
      return { ok: false, error: '请按 YYYY-MM-DD 填写日期。' };
    }
    const year = Number.parseInt(match[1], 10);
    const month = Number.parseInt(match[2], 10);
    const day = Number.parseInt(match[3], 10);
    if (!isValidCalendarDate(year, month, day)) {
      return { ok: false, error: '日期不存在，请核对年月日。' };
    }
    return { ok: true, value: trimmed };
  }

  // timestamp（小数秒最多 6 位微秒精度）
  const match = TIMESTAMP_PATTERN.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: options.businessTimezone
        ? '请按 YYYY-MM-DD HH:mm:ss 或带时区的 RFC 3339 格式填写。'
        : '请填写带时区偏移的时间（如 2026-12-19T12:00:00+08:00 或 Z）。',
    };
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const hour = Number.parseInt(match[4], 10);
  const minute = Number.parseInt(match[5], 10);
  const second = match[6] ? Number.parseInt(match[6], 10) : 0;
  const fraction = match[7] ?? '';
  const explicitOffset = match[8];

  if (fraction.length > MAX_TIMESTAMP_FRACTION_DIGITS + 1) {
    return { ok: false, error: '时间小数秒最多 6 位（微秒精度）。' };
  }
  if (!isValidCalendarDate(year, month, day)) {
    return { ok: false, error: '日期不存在，请核对年月日。' };
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return { ok: false, error: '时分秒超出有效范围。' };
  }

  const hh = match[4];
  const mm = match[5];
  const ss = match[6] ?? '00';
  const baseDateTime = `${match[1]}-${match[2]}-${match[3]}T${hh}:${mm}:${ss}${fraction}`;

  if (explicitOffset) {
    if (explicitOffset !== 'Z') {
      const offsetHours = Number.parseInt(explicitOffset.slice(1, 3), 10);
      const offsetMins = Number.parseInt(explicitOffset.slice(4, 6), 10);
      if (offsetHours > 23 || offsetMins > 59) {
        return { ok: false, error: '时区偏移超出范围。' };
      }
    }
    return { ok: true, value: `${baseDateTime}${explicitOffset}` };
  }

  const tz = options.businessTimezone?.trim();
  if (!tz) {
    return {
      ok: false,
      error: '当前未配置业务时区，请明确写出时区偏移（如 +08:00 或 Z）。',
    };
  }
  const resolvedOffset = resolveOffsetForWallClock(year, month, day, hour, minute, second, tz);
  if (!resolvedOffset) {
    return {
      ok: false,
      error: '无法识别当前业务时区，请直接填写带偏移的时间（如 +08:00 或 Z）。',
    };
  }
  return { ok: true, value: `${baseDateTime}${resolvedOffset}` };
}

function collectMergedObjectColumns(
  draftInput: FunctionInput | undefined,
  pubInput: FunctionInput | undefined,
  refMap: FunctionReferenceMap,
): { objectKeyType?: PropertyBaseType; columns: TrialObjectColumn[] } {
  const columns: TrialObjectColumn[] = [];
  const seen = new Set<string>();
  let objectKeyType: PropertyBaseType | undefined;

  for (const source of [draftInput?.source?.objects, pubInput?.source?.objects]) {
    if (!source) {
      continue;
    }
    const targetRef = refMap.objects.get(source.objectType);
    if (!objectKeyType && targetRef?.primaryKeyType) {
      objectKeyType = targetRef.primaryKeyType;
    }
    for (const [alias, propId] of Object.entries(source.select ?? {})) {
      if (seen.has(alias)) {
        continue;
      }
      seen.add(alias);
      const propRef = targetRef?.properties.get(propId);
      const resolvedName = resolvePropertyDisplayName(source.objectType, propId, refMap);
      columns.push({
        key: alias,
        label: propRef?.name || (resolvedName !== '已引用属性' ? resolvedName : alias),
        baseType: propRef?.baseType ?? 'string',
        unit: propRef?.unit,
      });
    }
  }

  return { objectKeyType, columns };
}

/** 收集改动单草稿与当前发布两版输入的并集（用于对象模式参数表单与样例模式全输入表单）。 */
export function collectTrialInputs(
  draftDoc: SavedFunctionDraft,
  publishedDoc: SavedFunctionDraft | null,
  refMap: FunctionReferenceMap,
): TrialInputField[] {
  const draftInputs = draftDoc.inputs ?? {};
  const pubInputs = publishedDoc && publishedDoc !== draftDoc ? (publishedDoc.inputs ?? {}) : null;
  const hasSeparatePublished = Boolean(pubInputs);

  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const key of Object.keys(draftInputs)) {
    seen.add(key);
    orderedKeys.push(key);
  }
  if (pubInputs) {
    for (const key of Object.keys(pubInputs)) {
      if (!seen.has(key)) {
        seen.add(key);
        orderedKeys.push(key);
      }
    }
  }

  const result: TrialInputField[] = [];
  for (const key of orderedKeys) {
    const draftIn = draftInputs[key];
    const pubIn = pubInputs?.[key];
    const primary = draftIn ?? pubIn;
    if (!primary) {
      continue;
    }
    const versionScope: TrialInputField['versionScope'] = !hasSeparatePublished
      ? 'both'
      : draftIn && pubIn
        ? 'both'
        : draftIn
          ? 'draft'
          : 'published';
    const isParameter = Boolean(draftIn?.source?.parameter || pubIn?.source?.parameter);
    const isAppliesAt = draftDoc.appliesAt === key || publishedDoc?.appliesAt === key;

    if (primary.type === 'objects') {
      const merged = collectMergedObjectColumns(draftIn, pubIn, refMap);
      result.push({
        key,
        label: primary.label || key,
        type: 'objects',
        unit: primary.unit,
        isParameter,
        isAppliesAt,
        versionScope,
        objectKeyType: merged.objectKeyType,
        objectColumns: merged.columns,
      });
      continue;
    }

    result.push({
      key,
      label: primary.label || key,
      type: primary.type,
      unit: primary.unit,
      isParameter,
      isAppliesAt,
      versionScope,
    });
  }
  return result;
}

/** 合并两版与响应中的输出元信息，保证展示完整且保留业务名称与单位。 */
export function collectTrialOutputs(
  draftDoc: SavedFunctionDraft,
  publishedDoc: SavedFunctionDraft | null,
  item?: TrialResult['items'][number],
): TrialOutputMeta[] {
  const ordered: TrialOutputMeta[] = [];
  const seen = new Set<string>();

  const addFromDoc = (doc: SavedFunctionDraft | null): void => {
    if (!doc) {
      return;
    }
    for (const [key, output] of Object.entries(doc.outputs ?? {})) {
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      ordered.push({
        key,
        label: output.label || key,
        type: output.type,
        unit: output.unit,
        milliseconds: output.milliseconds,
      });
    }
  };

  addFromDoc(draftDoc);
  if (publishedDoc && publishedDoc !== draftDoc) {
    addFromDoc(publishedDoc);
  }

  if (item) {
    for (const key of Object.keys(item.draft?.outputs ?? {})) {
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push({ key, label: key, type: null });
      }
    }
    if (item.published) {
      for (const key of Object.keys(item.published.outputs ?? {})) {
        if (!seen.has(key)) {
          seen.add(key);
          ordered.push({ key, label: key, type: null });
        }
      }
    }
  }

  return ordered;
}

/** 创建空白样例组；默认保留当前已填参数值，数据读取项默认为空值（null）。 */
export function createEmptySampleGroup(
  id: string,
  allInputs: readonly TrialInputField[],
  seedParams?: Readonly<Record<string, string>>,
): SampleGroupDraft {
  const scalars: Record<string, string> = {};
  const objectLists: Record<string, SampleObjectListDraft> = {};

  for (const field of allInputs) {
    if (field.type === 'objects') {
      objectLists[field.key] = { isNull: false, rows: [] };
    } else if (field.isParameter) {
      scalars[field.key] = seedParams?.[field.key] ?? '';
    } else {
      scalars[field.key] = field.type === 'boolean' ? TRIAL_BOOL_NULL_VALUE : '';
    }
  }

  return { id, scalars, objectLists };
}

export function createEmptySampleObjectRow(
  id: string,
  columns: readonly TrialObjectColumn[],
): SampleObjectRowDraft {
  const values: Record<string, string> = {};
  for (const col of columns) {
    values[col.key] = col.baseType === 'boolean' ? TRIAL_BOOL_NULL_VALUE : '';
  }
  return { id, key: '', values };
}

/** 校验并构造对象模式请求载荷（keys 1–10 个 + 两版参数并集）。 */
export function buildObjectTrialPayload(options: {
  readonly changeId: string;
  readonly keys: readonly ObjectKey[];
  readonly parameters: readonly TrialInputField[];
  readonly paramValues: Readonly<Record<string, string>>;
  readonly businessTimezone: string | null;
}):
  | { readonly ok: true; readonly payload: FunctionTrial }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> } {
  const errors: Record<string, string> = {};

  if (options.keys.length === 0) {
    errors.keys = '请至少选择一个主体对象。';
  } else if (options.keys.length > MAX_TRIAL_BATCH) {
    errors.keys = `单次最多试算 ${MAX_TRIAL_BATCH} 个对象。`;
  }

  const args: Record<string, QueryValue> = {};
  for (const param of options.parameters) {
    if (param.type === 'objects') {
      continue;
    }
    const parsed = parseScalarInputValue(options.paramValues[param.key] ?? '', param.type, {
      required: true,
      businessTimezone: options.businessTimezone,
    });
    if (!parsed.ok || parsed.value === null) {
      errors[`param:${param.key}`] = parsed.ok ? '请填写此项。' : parsed.error;
    } else {
      args[param.key] = parsed.value;
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  const payload: FunctionTrial = {
    change: options.changeId,
    keys: [...options.keys],
    ...(Object.keys(args).length > 0 ? { arguments: args } : {}),
  };
  return { ok: true, payload };
}

type SampleEntryPayload = NonNullable<FunctionTrial['samples']>[number];
type SampleObjectRowPayload = {
  key: ObjectKey;
  [col: string]: string | number | boolean | null | ObjectKey;
};

/** 校验并构造手填样例载荷（1–10 组，每组包含两版全部输入并集，读取空值传 null，列表行内保留 null）。 */
export function buildSampleTrialPayload(options: (
  | { readonly changeId: string }
  | { readonly release: number }
) & {
  readonly allInputs: readonly TrialInputField[];
  readonly groups: readonly SampleGroupDraft[];
  readonly businessTimezone: string | null;
}):
  | { readonly ok: true; readonly payload: FunctionTrial }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> } {
  const errors: Record<string, string> = {};

  if (options.groups.length === 0) {
    errors.samples = '请至少填写一组样例。';
    return { ok: false, errors };
  }
  if (options.groups.length > MAX_TRIAL_BATCH) {
    errors.samples = `单次最多填写 ${MAX_TRIAL_BATCH} 组样例。`;
    return { ok: false, errors };
  }

  const samples: SampleEntryPayload[] = [];

  options.groups.forEach((group, groupIndex) => {
    const sampleObj: SampleEntryPayload = {};

    for (const field of options.allInputs) {
      if (field.type === 'objects') {
        const listDraft = group.objectLists[field.key] ?? { isNull: false, rows: [] };
        if (listDraft.isNull) {
          sampleObj[field.key] = null;
          continue;
        }
        const columns = field.objectColumns ?? [];
        const rowsPayload: SampleObjectRowPayload[] = [];

        listDraft.rows.forEach((row, rowIndex) => {
          const rawKey = row.key.trim();
          let parsedKey: ObjectKey | null = null;
          if (!rawKey) {
            errors[`sample:${groupIndex}:${field.key}:${rowIndex}:key`] = '请填写主键。';
          } else if (field.objectKeyType === 'integer') {
            const intKey = parseScalarInputValue(rawKey, 'integer', {
              required: true,
              businessTimezone: options.businessTimezone,
            });
            if (!intKey.ok || typeof intKey.value !== 'number') {
              errors[`sample:${groupIndex}:${field.key}:${rowIndex}:key`] = intKey.ok
                ? '主键须为有效整数。'
                : intKey.error;
            } else {
              parsedKey = intKey.value;
            }
          } else {
            parsedKey = rawKey;
          }

          const rowRecord: SampleObjectRowPayload = { key: parsedKey ?? '' };
          for (const col of columns) {
            const parsedCol = parseScalarInputValue(row.values[col.key] ?? '', col.baseType, {
              required: false,
              businessTimezone: options.businessTimezone,
            });
            if (!parsedCol.ok) {
              errors[`sample:${groupIndex}:${field.key}:${rowIndex}:${col.key}`] = parsedCol.error;
            } else {
              rowRecord[col.key] = parsedCol.value;
            }
          }
          rowsPayload.push(rowRecord);
        });

        sampleObj[field.key] = rowsPayload;
        continue;
      }

      const raw = group.scalars[field.key] ?? '';
      const parsed = parseScalarInputValue(raw, field.type, {
        required: field.isParameter,
        businessTimezone: options.businessTimezone,
      });
      if (!parsed.ok) {
        errors[`sample:${groupIndex}:${field.key}`] = parsed.error;
      } else {
        sampleObj[field.key] = parsed.value;
      }
    }

    samples.push(sampleObj);
  });

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    payload: 'release' in options
      ? { release: options.release, samples }
      : { change: options.changeId, samples },
  };
}

/** 格式化试算标量输出或输入值（小数保持原文本、布尔译为是/否、时间按业务时区呈现）。 */
export function formatTrialValueText(
  value: QueryValue | null | undefined,
  unit: string | undefined,
  type: FunctionInput['type'] | FunctionOutput['type'] | null | undefined,
  businessTimezone: string | null,
): string {
  if (value === undefined || value === null || value === '') {
    return '—';
  }
  let base: string;
  if (typeof value === 'boolean') {
    base = value ? '是' : '否';
  } else if (type === 'timestamp' && typeof value === 'string') {
    base = formatChangeTimestamp(value, businessTimezone);
  } else {
    base = String(value);
  }
  const cleanUnit = unit?.trim();
  return cleanUnit ? `${base} ${cleanUnit}` : base;
}

/** 将未知输入原因转为可读中文。 */
export function formatUnknownInputReason(
  input: FunctionInputValue,
  businessTimezone: string | null,
): string {
  if (input.reason === 'null') {
    return '无值';
  }
  if (input.reason === 'empty') {
    return '无有效值';
  }
  if (input.reason === 'not_covered') {
    if (input.coveredThrough) {
      return `数据仅覆盖至 ${formatChangeTimestamp(input.coveredThrough, businessTimezone)}`;
    }
    return '数据覆盖时刻未知';
  }
  if (input.reason === 'out_of_range') {
    return '超出整数范围';
  }
  return '未知原因';
}

/** 格式化单条输入依据（区分对象列表行数、未知原因与已知标量值）。 */
export function formatTrialInputSummary(
  input: FunctionInputValue | undefined,
  fieldType: FunctionInput['type'] | undefined,
  businessTimezone: string | null,
): string {
  if (!input) {
    return '—';
  }
  if (input.unknown) {
    return `未知（${formatUnknownInputReason(input, businessTimezone)}）`;
  }
  if (typeof input.rows === 'number') {
    return `${input.rows} 行`;
  }
  return formatTrialValueText(input.value, input.unit, fieldType, businessTimezone);
}

/** 格式化单条输出值的未知缺项说明。 */
export function formatOutputMissingLabels(
  output: FunctionOutputValue,
  inputLabelMap: ReadonlyMap<string, string>,
): string | null {
  if (!output.unknown) {
    return null;
  }
  if (!output.missing || output.missing.length === 0) {
    return null;
  }
  const names = output.missing.map((key) => inputLabelMap.get(key) ?? key);
  return `缺少 ${names.join('、')}`;
}

export function formatMissingObjectReason(reason: MissingObject['reason']): string {
  return reason === 'not_found' ? '未找到' : '无权读取或不在可见范围';
}

function resolveObjectNameByApiOrId(objectType: string, refMap: FunctionReferenceMap): string {
  const byId = refMap.objects.get(objectType);
  if (byId) {
    return byId.name;
  }
  for (const ref of refMap.objects.values()) {
    if (ref.apiName === objectType) {
      return ref.name;
    }
  }
  return objectType;
}

/** 仅在当前集合内按稳定标识或唯一 API 名定位，不跨对象借用同名属性。 */
function uniqueRef<T extends { readonly apiName?: string }>(
  items: ReadonlyMap<string, T>,
  key: string,
): T | undefined {
  const byId = items.get(key);
  if (byId) return byId;
  let matched: T | undefined;
  for (const item of items.values()) {
    if (item.apiName === key) {
      if (matched) return undefined;
      matched = item;
    }
  }
  return matched;
}

export function formatRowScopeLine(scope: ObjectRows, refMap: FunctionReferenceMap): string {
  const name = resolveObjectNameByApiOrId(scope.objectType, refMap);
  if (scope.rows === 'all') {
    return `${name}：全部数据`;
  }
  if (scope.rows === 'none') {
    return `${name}：无可见数据`;
  }
  return `${name}：${scope.plants?.join('、') || '仅限授权范围'}`;
}

export function formatFreshnessLine(
  freshness: ObjectFreshness,
  refMap: FunctionReferenceMap,
  businessTimezone: string | null,
): string {
  const name = resolveObjectNameByApiOrId(freshness.objectType, refMap);
  const parts: string[] = [];
  if (freshness.coveredThrough) {
    parts.push(`覆盖至 ${formatChangeTimestamp(freshness.coveredThrough, businessTimezone)}`);
  } else if (freshness.unknownReason) {
    parts.push(`覆盖时刻未知（${freshness.unknownReason}）`);
  }
  if (freshness.behind) {
    parts.push('快照滞后');
  }
  if (freshness.stale) {
    parts.push('数据已过期');
  }
  if (typeof freshness.lagSeconds === 'number' && freshness.lagSeconds > 0) {
    parts.push(`延迟 ${freshness.lagSeconds} 秒`);
  }
  return parts.length > 0 ? `${name}：${parts.join('，')}` : `${name}：水位正常`;
}

export function formatWithheldLine(
  withheld: WithheldColumn,
  refMap: FunctionReferenceMap,
): string {
  const obj = uniqueRef(refMap.objects, withheld.objectType);
  const prop = obj ? uniqueRef(obj.properties, withheld.property) : undefined;
  const objName = obj?.name.trim() || withheld.objectType;
  const propName = prop?.name.trim() || withheld.property;
  return `${objName} · ${propName}`;
}

export function formatValueIssueLine(
  issue: ObjectValueIssue,
  refMap: FunctionReferenceMap,
): string {
  const objName = resolveObjectNameByApiOrId(issue.objectType, refMap);
  const kindLabel =
    issue.kind === 'out_of_domain'
      ? '超出值域'
      : issue.kind === 'unmapped'
        ? '未映射'
        : '基数异常';
  const target = [
    objName,
    issue.key !== undefined ? `#${issue.key}` : '',
    issue.property ? `.${issue.property}` : '',
    issue.link ? `（链接 ${issue.link}）` : '',
  ]
    .filter(Boolean)
    .join('');
  return `${target}：${kindLabel}`;
}

function unescapePointer(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

function mapTrialFieldPointer(
  pointer: string,
  inputLabelMap: ReadonlyMap<string, string>,
  columnLabelMap: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string {
  const parts = pointer
    .trim()
    .replace(/^\//, '')
    .split('/')
    .filter(Boolean)
    .map(unescapePointer);
  if (parts.length === 0) {
    return '';
  }
  const [root, second, third, fourth, fifth] = parts;
  if (root === 'change') {
    return '改动单';
  }
  if (root === 'keys') {
    if (second !== undefined && /^\d+$/.test(second)) {
      return `第 ${Number.parseInt(second, 10) + 1} 个主体对象`;
    }
    return '主体对象';
  }
  if (root === 'arguments') {
    if (second) {
      return `参数「${inputLabelMap.get(second) ?? second}」`;
    }
    return '参数';
  }
  if (root === 'samples') {
    const idxText =
      second !== undefined && /^\d+$/.test(second)
        ? `样例 ${Number.parseInt(second, 10) + 1}`
        : '手填样例';
    if (!third) {
      return idxText;
    }
    const inputLabel = inputLabelMap.get(third) ?? third;
    if (fourth !== undefined && /^\d+$/.test(fourth)) {
      const rowNum = Number.parseInt(fourth, 10) + 1;
      if (fifth === 'key') {
        return `${idxText} · ${inputLabel} 第 ${rowNum} 行主键`;
      }
      if (fifth) {
        const colLabel = columnLabelMap.get(third)?.get(fifth) ?? fifth;
        return `${idxText} · ${inputLabel} 第 ${rowNum} 行「${colLabel}」`;
      }
      return `${idxText} · ${inputLabel} 第 ${rowNum} 行`;
    }
    return `${idxText} · ${inputLabel}`;
  }
  if (root === 'function' || root === 'definition') {
    return '规则定义';
  }
  return '输入项';
}

const GENERIC_PROBLEM_TEXTS = new Set([
  '请求处理失败，请稍后重试。',
  '依赖服务暂时不可用，请稍后重试。',
  '请求过于频繁，请稍后重试。',
  '提交的信息存在不合法字段，请检查后重试。',
  '你没有执行该操作的权限。',
]);

const FIELD_REASON_LABELS: Readonly<Record<string, string>> = {
  not_callable: '当前环境未启用此类函数执行，或该定义不可试算',
  not_applicable: '适用时刻不在规则有效区间内，请调整适用时刻后重试',
  invalid_definition: '当前定义存在未通过的检查项，请先修复定义后再试算',
  property_not_released: '存在未开放的敏感字段，请联系管理员开放后再试',
  not_released: '存在未开放的敏感字段，请联系管理员开放后再试',
  missing: '缺少必填项',
  required: '缺少必填项',
  invalid_type: '取值类型与定义不符',
  type_mismatch: '取值类型与定义不符',
  invalid_format: '格式不符合要求',
  out_of_range: '数值超出支持范围',
  too_many: '数量超出单次上限',
  limit_exceeded: '数量超出单次上限',
  too_few: '请至少提供一项有效输入',
  empty: '请至少提供一项有效输入',
  duplicate: '存在重复项，请去重后重试',
  unknown_field: '包含未声明的输入项',
  unexpected: '包含未声明的输入项',
  not_found: '引用的对象或属性不可见',
};

const TECHNICAL_TOKEN_PATTERN = /^[A-Za-z0-9_.:/-]+$/;

function containsChinese(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function pickSafeServerDetail(problem: ParsedProblem): string | null {
  const detail = problem.detail?.trim();
  if (!detail) {
    return null;
  }
  if (GENERIC_PROBLEM_TEXTS.has(detail)) {
    return null;
  }
  if (TECHNICAL_TOKEN_PATTERN.test(detail)) {
    return null;
  }
  if (/traceback|exception:|stack\s*trace/i.test(detail)) {
    return null;
  }
  return detail;
}

function translateFieldErrorReason(rawReason: string): string {
  const trimmed = rawReason.trim();
  if (!trimmed) {
    return '取值不符合要求，请核对后重试';
  }
  const mapped = FIELD_REASON_LABELS[trimmed];
  if (mapped) {
    return mapped;
  }
  if (containsChinese(trimmed) && !/^[a-z0-9_]+$/i.test(trimmed)) {
    return trimmed;
  }
  return '取值不符合要求，请核对后重试';
}

/** 区分服务端返回的各类试算异常并映射字段错误：优先展示服务端明确 detail 一次，不重复措辞、不暴露内部码、不引导绕过权限。 */
export function describeTrialProblem(
  problem: ParsedProblem,
  inputLabelMap: ReadonlyMap<string, string>,
  columnLabelMap: ReadonlyMap<string, ReadonlyMap<string, string>>,
): TrialProblemDescription {
  const rawFieldErrors = problem.fieldErrors ?? [];
  const translatedFields = rawFieldErrors.map((err) => ({
    rawReason: err.reason.trim(),
    label: mapTrialFieldPointer(err.pointer, inputLabelMap, columnLabelMap),
    reason: translateFieldErrorReason(err.reason),
  }));
  const fieldItems = translatedFields.map(({ label, reason }) => ({ label, reason }));

  const safeDetail = pickSafeServerDetail(problem);

  if (problem.code === 'property_not_released') {
    return {
      summary:
        safeDetail && /管理员|放行/.test(safeDetail)
          ? safeDetail
          : '此规则依赖的敏感字段当前未开放，请联系管理员开放后再试。',
      fieldItems: [],
    };
  }

  if (problem.code === 'data_unavailable') {
    return {
      summary: safeDetail || '业务数据暂不可用，请检查业务时区配置或数据源状态后再试。',
      fieldItems,
    };
  }

  if (problem.code === 'rate_limited' || problem.status === 429) {
    return {
      summary: safeDetail || '执行排队超时，请稍后重试。',
      fieldItems,
    };
  }

  if (problem.code === 'query_timeout' || problem.status === 504) {
    return {
      summary: safeDetail || '试算超时，请减少对象数量后重试。',
      fieldItems,
    };
  }

  if (problem.code === 'limit_exceeded') {
    return {
      summary: safeDetail || '超出试算资源或输出上限，请减少对象数量后重试。',
      fieldItems,
    };
  }

  if (problem.code === 'dependency_unavailable' || problem.status === 503) {
    return {
      summary: safeDetail || '执行或查询服务暂时不可用，请稍后重试。',
      fieldItems,
    };
  }

  if (problem.code === 'internal_error' || problem.status >= 500) {
    return {
      summary: safeDetail || '服务内部异常，请凭请求编号联系管理员排查。',
      fieldItems,
    };
  }

  if (problem.code === 'not_callable') {
    return {
      summary: safeDetail || '当前环境未启用此类函数执行，或该定义不可试算。',
      fieldItems: [],
    };
  }

  if (problem.code === 'not_applicable') {
    return {
      summary: safeDetail || '适用时刻不在规则有效区间内，请调整适用时刻后重试。',
      fieldItems: [],
    };
  }

  if (problem.code === 'forbidden' || problem.status === 403) {
    return {
      summary: safeDetail || '当前账号无权在此分组或改动单上执行试算，请联系管理员核对权限。',
      fieldItems: [],
    };
  }

  if (problem.code === 'not_found' || problem.status === 404) {
    return {
      summary: safeDetail || '未找到该定义，或所引用的对象、属性在当前视图不可见。',
      fieldItems: [],
    };
  }

  if (problem.code === 'invalid_input' || problem.status === 400 || problem.status === 422) {
    const special = translatedFields.find(
      (item) =>
        item.rawReason === 'not_callable' ||
        item.rawReason === 'not_applicable' ||
        item.rawReason === 'invalid_definition',
    );
    if (special) {
      const summary = special.label
        ? `${special.label}：${special.reason}。`
        : `${special.reason}。`;
      const remaining = translatedFields
        .filter((item) => item !== special)
        .map(({ label, reason }) => ({ label, reason }));
      return { summary, fieldItems: remaining };
    }
    if (!safeDetail && fieldItems.length === 1) {
      const only = fieldItems[0];
      return {
        summary: only.label ? `${only.label}：${only.reason}。` : `${only.reason}。`,
        fieldItems: [],
      };
    }
    return {
      summary: safeDetail || '输入不符合规则要求，请核对后重试。',
      fieldItems,
    };
  }

  return {
    summary: safeDetail || '试算失败，请稍后重试。',
    fieldItems,
  };
}

export function resolveSubjectDisplayName(
  draftDoc: SavedFunctionDraft,
  refMap: FunctionReferenceMap,
): string {
  return resolveObjectDisplayName(draftDoc.objectType, refMap);
}
