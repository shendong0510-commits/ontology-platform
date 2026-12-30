// 合并冲突与历史回退展示纯函数：区分缺失、删除、空值、空文本、布尔与复杂结构，格式化字段路径并解析手改值。
import type { MergeBatch, MergeConflict } from '../../../shared/api/merges';
import type { ReleaseDifference } from '../../../shared/api/releases';
import {
  formatDefinitionKindLabel,
  formatFieldPointerLabel,
  formatReviewFieldValue,
} from './reviewFormatters';

export type ConflictSide = 'base' | 'current' | 'draft';

export type ConflictValueDisplayKind =
  | 'missing'
  | 'deleted'
  | 'null'
  | 'empty_string'
  | 'empty_list'
  | 'boolean'
  | 'number'
  | 'text'
  | 'complex';

export interface FormattedConflictValue {
  kind: ConflictValueDisplayKind;
  /** 面向业务人员的主展示文本。 */
  text: string;
  /** 若值属于对象或数组，提供缩进 JSON 供按需展开核对。 */
  rawJson: string | null;
}

export type ManualEditorKind = 'string' | 'multiline' | 'number' | 'boolean' | 'string_list' | 'json';

const CONFLICT_REASON_META: Record<
  MergeConflict['reason'],
  { label: string; tone: 'warn' | 'bad' | 'info' }
> = {
  changed: { label: '双方均已修改', tone: 'warn' },
  deleted: { label: '删除与修改冲突', tone: 'bad' },
  mapping: { label: '键或映射冲突', tone: 'warn' },
  name: { label: '名称已被占用', tone: 'bad' },
};

const MULTILINE_POINTER_KEYS = new Set(['description', 'sentence', 'reason', 'detail']);

/** 精确判断冲突对象上某侧字段是否存在（服务端省略键表示该侧不存在，与 null 或空串不同）。 */
export function hasConflictSide(conflict: MergeConflict, side: ConflictSide): boolean {
  return Object.prototype.hasOwnProperty.call(conflict, side) && conflict[side] !== undefined;
}

/** 返回冲突原因对应的中文标签与色调。 */
export function getConflictReasonMeta(
  reason: MergeConflict['reason'],
): { label: string; tone: 'warn' | 'bad' | 'info' } {
  return CONFLICT_REASON_META[reason];
}

/** 将冲突的 JSON Pointer 转为易读中文位置；空串表示整项定义，属性路径尽量提取属性名且绝不展示原始 UUID。 */
export function formatConflictPointerLabel(conflict: MergeConflict): string {
  const trimmed = conflict.pointer.trim();
  if (!trimmed) {
    return '整项定义';
  }
  const baseLabel = formatFieldPointerLabel(trimmed);
  const segments = trimmed.replace(/^\/+/, '').split('/');
  // 若为单个嵌入属性整项冲突（如 /properties/<stableId>），尝试从已有侧提取属性名称
  if (segments.length === 2 && segments[0] === 'properties') {
    for (const side of ['draft', 'current', 'base'] as const) {
      if (!hasConflictSide(conflict, side)) {
        continue;
      }
      const val = conflict[side];
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        const propName =
          (typeof rec.name === 'string' && rec.name.trim()) ||
          (typeof rec.apiName === 'string' && rec.apiName.trim()) ||
          '';
        if (propName) {
          return `属性「${propName}」`;
        }
      }
    }
  }
  return baseLabel;
}

/**
 * 格式化冲突三方中任意一侧的值：
 * 严格区分缺失（该侧键不存在）、已删除、空值（null）、空文本（""）、空列表（[]）、布尔、数字与复杂结构。
 */
export function formatConflictSideValue(
  conflict: MergeConflict,
  side: ConflictSide,
  batchKind: MergeBatch['kind'],
  domainNameById?: ReadonlyMap<string, string>,
): FormattedConflictValue {
  const present = hasConflictSide(conflict, side);
  if (!present) {
    const basePresent = hasConflictSide(conflict, 'base');
    if (side === 'base') {
      return { kind: 'missing', text: '原版本无此项', rawJson: null };
    }
    if (basePresent || conflict.reason === 'deleted') {
      if (conflict.pointer === '') {
        return {
          kind: 'deleted',
          text:
            side === 'current'
              ? '当前发布已移除'
              : batchKind === 'rollback'
                ? '回退后移除'
                : '本单已移除',
          rawJson: null,
        };
      }
      return {
        kind: 'deleted',
        text:
          side === 'current'
            ? '当前发布已删除'
            : batchKind === 'rollback'
              ? '发布前无此项（将删除）'
              : '本单已删除',
        rawJson: null,
      };
    }
    return { kind: 'missing', text: '此侧未设置', rawJson: null };
  }

  return formatConcreteConflictValue(conflict[side], conflict.pointer, domainNameById);
}

/** 格式化已存在的具体冲突值（用于三方展示与已保存手改值回显）。 */
export function formatConcreteConflictValue(
  value: unknown,
  pointer: string,
  domainNameById?: ReadonlyMap<string, string>,
): FormattedConflictValue {
  if (value === undefined) {
    return { kind: 'missing', text: '未设置', rawJson: null };
  }
  if (value === null) {
    return { kind: 'null', text: '无', rawJson: null };
  }
  if (typeof value === 'boolean') {
    return { kind: 'boolean', text: value ? '是' : '否', rawJson: null };
  }
  if (typeof value === 'number') {
    return { kind: 'number', text: String(value), rawJson: null };
  }
  if (typeof value === 'string') {
    if (value === '') {
      return { kind: 'empty_string', text: '留空', rawJson: null };
    }
    const readable = formatReviewFieldValue(value, pointer, domainNameById);
    // 名称、接口标识或非枚举字符串直接保留原文，枚举或域 ID 呈现易读中文
    return { kind: 'text', text: readable, rawJson: null };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { kind: 'empty_list', text: '空列表', rawJson: '[]' };
    }
    let rawJson: string | null = null;
    try {
      rawJson = JSON.stringify(value, null, 2);
    } catch {
      rawJson = null;
    }
    const summary = formatReviewFieldValue(
      rawJson ?? '',
      pointer,
      domainNameById,
    );
    return {
      kind: 'complex',
      text: summary && summary !== '（空）' ? summary : `共 ${value.length} 项`,
      rawJson,
    };
  }
  if (typeof value === 'object') {
    let rawJson: string | null = null;
    try {
      rawJson = JSON.stringify(value, null, 2);
    } catch {
      rawJson = null;
    }
    const summary = formatReviewFieldValue(rawJson ?? '', pointer, domainNameById);
    return {
      kind: 'complex',
      text: summary && summary !== '（空）' ? summary : '结构配置',
      rawJson,
    };
  }
  return { kind: 'text', text: String(value), rawJson: null };
}

function getLeafKey(pointer: string): string {
  const segments = pointer.trim().replace(/^\/+/, '').split('/').filter(Boolean);
  return segments[segments.length - 1] ?? '';
}

/** 根据冲突已有三方值与已存修改值推断合适的手动修改形态，支持非文本（布尔、数字、列表与结构 JSON）；服务端手动值禁止 null。 */
export function inferManualEditorKind(conflict: MergeConflict): {
  editorKind: ManualEditorKind;
  seedValue: unknown;
} {
  const candidates: unknown[] = [];
  if (
    conflict.decision?.choice === 'manual' &&
    conflict.decision.value !== undefined &&
    conflict.decision.value !== null
  ) {
    candidates.push(conflict.decision.value);
  }
  if (hasConflictSide(conflict, 'draft')) {
    candidates.push(conflict.draft);
  }
  if (hasConflictSide(conflict, 'current')) {
    candidates.push(conflict.current);
  }
  if (hasConflictSide(conflict, 'base')) {
    candidates.push(conflict.base);
  }

  const nonNull = candidates.find((v) => v !== null && v !== undefined);
  const seedValue =
    conflict.decision?.choice === 'manual' &&
    conflict.decision.value !== undefined &&
    conflict.decision.value !== null
      ? conflict.decision.value
      : nonNull !== undefined
        ? nonNull
        : null;

  if (conflict.reason === 'name') {
    return { editorKind: 'string', seedValue: typeof seedValue === 'string' ? seedValue : '' };
  }

  if (typeof nonNull === 'boolean') {
    return { editorKind: 'boolean', seedValue };
  }
  if (typeof nonNull === 'number') {
    return { editorKind: 'number', seedValue };
  }
  if (Array.isArray(nonNull)) {
    if (nonNull.every((item) => typeof item === 'string')) {
      return { editorKind: 'string_list', seedValue };
    }
    return { editorKind: 'json', seedValue };
  }
  if (nonNull !== undefined && typeof nonNull === 'object') {
    return { editorKind: 'json', seedValue };
  }

  const leafKey = getLeafKey(conflict.pointer);
  const isLongText =
    MULTILINE_POINTER_KEYS.has(leafKey) ||
    (typeof nonNull === 'string' && (nonNull.includes('\n') || nonNull.length > 60));

  return {
    editorKind: isLongText ? 'multiline' : 'string',
    seedValue: seedValue ?? '',
  };
}

/** 将结构化初始值序列化为编辑框文本。 */
export function serializeManualInputText(value: unknown, editorKind: ManualEditorKind): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (editorKind === 'string_list') {
    if (Array.isArray(value)) {
      return value.map((item) => String(item)).join('\n');
    }
    return '';
  }
  if (editorKind === 'json') {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return '';
    }
  }
  return String(value);
}

/** 解析并校验手动修改输出为发往后端的真实非空类型值，拒绝 JSON null。 */
export function parseManualEditorValue(
  editorKind: ManualEditorKind,
  rawText: string,
  boolValue: boolean | null,
  conflict: MergeConflict,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (editorKind === 'boolean') {
    if (boolValue === null) {
      return { ok: false, error: '请选择“是”或“否”。' };
    }
    return { ok: true, value: boolValue };
  }

  if (editorKind === 'number') {
    const trimmed = rawText.trim();
    if (!trimmed) {
      return { ok: false, error: '请输入有效数字。' };
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: '请输入合法数字，不能包含非数字字符。' };
    }
    return { ok: true, value: parsed };
  }

  if (editorKind === 'string_list') {
    const lines = rawText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return { ok: true, value: lines };
  }

  if (editorKind === 'json') {
    const trimmed = rawText.trim();
    if (!trimmed) {
      return { ok: false, error: '请输入完整的 JSON 结构值。' };
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed === null) {
        return {
          ok: false,
          error: '手动修改值不能为 null，请填写有效值或直接选择上方已有版本。',
        };
      }
      return { ok: true, value: parsed };
    } catch {
      return { ok: false, error: 'JSON 格式有误，请检查引号、逗号与括号是否匹配。' };
    }
  }

  if (conflict.reason === 'name') {
    const trimmed = rawText.trim();
    if (!trimmed) {
      return { ok: false, error: '请填写未被占用的新名称。' };
    }
    return { ok: true, value: trimmed };
  }

  return { ok: true, value: rawText };
}

/** 返回回退预览中某条直接改动的预计反向动作标签与样式类别。 */
export function getRollbackReverseMeta(
  difference: ReleaseDifference['difference'],
): { symbol: string; label: string; kind: 'added' | 'removed' | 'changed' } {
  if (difference === 'created') {
    return { symbol: '−', label: '预计移除', kind: 'removed' };
  }
  if (difference === 'removed') {
    return { symbol: '+', label: '预计恢复', kind: 'added' };
  }
  return { symbol: '~', label: '预计还原', kind: 'changed' };
}

/** 返回单条冲突在界面上呈现的资源标题（不含原始 UUID）。 */
export function formatConflictResourceTitle(conflict: MergeConflict): {
  kindLabel: string;
  displayName: string;
} {
  const kindLabel = formatDefinitionKindLabel(conflict.kind);
  const displayName = conflict.name.trim() || kindLabel;
  return { kindLabel, displayName };
}
