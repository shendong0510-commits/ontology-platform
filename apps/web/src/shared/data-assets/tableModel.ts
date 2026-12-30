// 数据表浏览与选表领域模型：状态文案、样本统计严格匹配、候选键建议与可选性判定。
import type {
  ColumnChange,
  ColumnProfile,
  DataMappings,
  DataProfile,
  DataTable,
  DataTableDetail,
  SourceColumn,
} from '../api/dataTables';
import { ApiProblemError } from '../api/requests';
import type { StatusTone } from '../ui/StatusDot';

export interface TableStatusDisplay {
  label: string;
  tone: StatusTone;
}

export interface TableSelectability {
  selectable: boolean;
  reason: string | null;
}

export interface CandidateKeySuggestion {
  columnName: string;
  fieldId?: number | null;
  nativeType: string;
  source: 'identifier' | 'profile-heuristic';
  basisLabel: string;
  hasSampleAnomaly: boolean;
}

export interface FormattedColumnChange {
  key: string;
  kind: ColumnChange['kind'];
  kindLabel: string;
  tone: StatusTone;
  summary: string;
}

export interface ConfirmedCandidateKeyRecord {
  tableRevision: number;
  schemaId: string;
  columnName: string;
  fieldId: number | null;
  nativeType: string;
  dorisType: string;
}

export type SourcePlatformBaseType =
  | 'string'
  | 'integer'
  | 'decimal'
  | 'boolean'
  | 'date'
  | 'timestamp';

export interface ColumnPrimaryKeyEligibility {
  eligible: boolean;
  reason: string | null;
}

const KEY_COMPATIBLE_BASE_TYPES = new Set<SourcePlatformBaseType>(['string', 'integer']);
const CANDIDATE_KEY_NAME_PATTERN = /(?:id|no|code)$/i;
const EXPIRED_CURSOR_CODES = new Set(['invalid_cursor', 'snapshot_expired']);

/** 将湖表原生类型或 Doris 类型映射为平台基础类型；不支持的列返回 null。 */
export function mapSourceColumnBaseType(
  column: Pick<SourceColumn, 'nativeType' | 'dorisType' | 'supported'>,
): SourcePlatformBaseType | null {
  if (!column.supported) {
    return null;
  }
  const candidates = [column.nativeType, column.dorisType];
  for (const raw of candidates) {
    const token = normalizeTypeName(raw).split(/[(\s<]/)[0]?.trim() ?? '';
    if (!token) {
      continue;
    }
    if (token === 'string' || token === 'varchar' || token === 'char' || token === 'text') {
      return 'string';
    }
    if (
      token === 'int' ||
      token === 'integer' ||
      token === 'long' ||
      token === 'bigint' ||
      token === 'smallint' ||
      token === 'tinyint'
    ) {
      return 'integer';
    }
    if (
      token === 'decimal' ||
      token === 'numeric' ||
      token === 'float' ||
      token === 'double'
    ) {
      return 'decimal';
    }
    if (token === 'boolean' || token === 'bool') {
      return 'boolean';
    }
    if (token === 'date') {
      return 'date';
    }
    if (
      token === 'timestamp' ||
      token === 'timestamptz' ||
      token === 'timestamp_ltz' ||
      token === 'datetime'
    ) {
      return 'timestamp';
    }
  }
  return null;
}

/** 统一校验源表列是否符合主表主键约束：须为受支持列且平台类型为文本或整数。 */
export function getSourceColumnPrimaryKeyEligibility(
  column: Pick<SourceColumn, 'nativeType' | 'dorisType' | 'supported' | 'reason'>,
): ColumnPrimaryKeyEligibility {
  if (!column.supported) {
    return {
      eligible: false,
      reason: column.reason?.trim() || '当前平台暂不支持该列类型。',
    };
  }
  const baseType = mapSourceColumnBaseType(column);
  if (!baseType || !KEY_COMPATIBLE_BASE_TYPES.has(baseType)) {
    return {
      eligible: false,
      reason: '主表主键仅支持文本或整数列。',
    };
  }
  return { eligible: true, reason: null };
}

/** 判断分页列表报错是否属于游标失效或快照过期（含 400/410/422 及特定错误码）。 */
export function isCursorInvalidError(error: unknown, pageIndex: number): boolean {
  if (pageIndex <= 0 || !(error instanceof ApiProblemError)) {
    return false;
  }
  const code = error.problem.code.trim().toLowerCase();
  if (EXPIRED_CURSOR_CODES.has(code)) {
    return true;
  }
  return (
    error.problem.status === 400 ||
    error.problem.status === 410 ||
    error.problem.status === 422
  );
}

/**
 * 校验已保存的手工候选键在当前表修订和结构下是否仍然有效。
 * 表修订或结构版本变化、列消失、重建（fieldId 改变）、不再受支持或类型变更时一律失效，返回 null。
 */
export function resolveValidConfirmedCandidateKey(
  record: ConfirmedCandidateKeyRecord | null | undefined,
  detail: DataTableDetail | null | undefined,
): string | null {
  if (!record || !detail) {
    return null;
  }
  if (
    detail.table.revision !== record.tableRevision ||
    detail.table.schemaId !== record.schemaId
  ) {
    return null;
  }
  const matched = detail.columns.find((column) => {
    if (record.fieldId !== null) {
      return column.fieldId === record.fieldId && column.name === record.columnName;
    }
    return (
      (column.fieldId === null || column.fieldId === undefined) &&
      column.name === record.columnName
    );
  });
  if (!matched || !getSourceColumnPrimaryKeyEligibility(matched).eligible) {
    return null;
  }
  if (
    normalizeTypeName(matched.nativeType) !== normalizeTypeName(record.nativeType) ||
    normalizeTypeName(matched.dorisType) !== normalizeTypeName(record.dorisType)
  ) {
    return null;
  }
  return matched.name;
}

/** 将非负整数格式化为易读千分位数字。 */
export function formatCount(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(value);
}

/** 格式化快照摘要估算行数；缺失时明确标为未知，绝不显示为 0。 */
export function formatRowEstimate(estimatedRows?: number | null): string {
  if (typeof estimatedRows !== 'number' || !Number.isFinite(estimatedRows)) {
    return '行数未知';
  }
  return `约 ${formatCount(estimatedRows)} 行`;
}

/** 将表目录状态转为文字与无障碍色调。 */
export function formatTableStatus(status: DataTable['status']): TableStatusDisplay {
  if (status === 'listed') {
    return { label: '在列', tone: 'ok' };
  }
  if (status === 'replaced') {
    return { label: '已被替换', tone: 'warn' };
  }
  return { label: '已消失', tone: 'bad' };
}

/** 将表身份状态转为文字与色调。 */
export function formatTableIdentity(identity: DataTable['identity']): TableStatusDisplay {
  if (identity === 'pending') {
    return { label: '身份待确认', tone: 'warn' };
  }
  return { label: '身份正常', tone: 'ok' };
}

/** 格式化当前结构的元数据来源。 */
export function formatSchemaSource(source: DataTableDetail['schemaSource']): string {
  return source === 'metadata' ? '元数据接口' : 'Doris 描述';
}

export interface SchemaVersionDisplay {
  shortText: string;
  fullText: string;
  isTruncated: boolean;
}

/** 格式化结构版本：较长的 Doris 摘要首屏展示短值并在展开项中提供完整值。 */
export function formatSchemaVersionDisplay(
  schemaId: string,
  schemaSource: DataTableDetail['schemaSource'],
): SchemaVersionDisplay {
  const trimmed = schemaId.trim();
  if (!trimmed) {
    return { shortText: '—', fullText: '', isTruncated: false };
  }
  const shouldShorten =
    (schemaSource === 'doris' && trimmed.length > 14) || trimmed.length > 20;
  if (!shouldShorten) {
    return { shortText: trimmed, fullText: trimmed, isTruncated: false };
  }
  return {
    shortText: `${trimmed.slice(0, 12)}…`,
    fullText: trimmed,
    isTruncated: true,
  };
}

/** 按表级优先、连接级兜底的顺序展示有效源端时区。 */
export function formatEffectiveTimezone(detail: DataTableDetail): string {
  const tableTz = detail.sourceTimezone?.trim();
  if (tableTz) {
    return `${tableTz}（表级）`;
  }
  const connTz = detail.connectionTimezone?.trim();
  if (connTz) {
    return `${connTz}（沿用连接）`;
  }
  return '未声明';
}

/** 判断当前用户是否可对该表执行“确认身份”动作：仅管理员且表处于 listed 与 pending 时允许。 */
export function canConfirmTableIdentity(
  table: DataTable | null | undefined,
  isAdmin: boolean,
): boolean {
  return Boolean(isAdmin && table && table.status === 'listed' && table.identity === 'pending');
}

/** 判断该表是否允许请求列级样本统计：无快照、身份未确认、已消失或已被替换时不请求统计。 */
export function canFetchTableProfile(table: DataTable | null | undefined): boolean {
  if (!table) {
    return false;
  }
  if (table.status !== 'listed') {
    return false;
  }
  if (table.identity !== 'confirmed') {
    return false;
  }
  return Boolean(table.snapshotId?.trim());
}

/** 返回不发起样本统计的明确业务说明。 */
export function getProfileUnavailableReason(table: DataTable): string {
  if (table.status === 'missing') {
    return '表已消失，无样本统计';
  }
  if (table.status === 'replaced') {
    return '已替换旧表，无样本统计';
  }
  if (table.identity === 'pending') {
    return '身份待确认，暂不统计';
  }
  if (!table.snapshotId?.trim()) {
    return '暂无快照，无样本统计';
  }
  return '暂无样本统计';
}

function normalizeTypeName(raw: string | null | undefined): string {
  return (raw ?? '').trim().toLowerCase();
}

function isProfileColumnTypeCompatible(
  column: SourceColumn,
  candidate: ColumnProfile,
): boolean {
  const extended = candidate as ColumnProfile & {
    nativeType?: string | null;
    dorisType?: string | null;
  };
  if (
    typeof extended.nativeType === 'string' &&
    extended.nativeType.trim() &&
    normalizeTypeName(extended.nativeType) !== normalizeTypeName(column.nativeType)
  ) {
    return false;
  }
  if (
    typeof extended.dorisType === 'string' &&
    extended.dorisType.trim() &&
    normalizeTypeName(extended.dorisType) !== normalizeTypeName(column.dorisType)
  ) {
    return false;
  }
  return true;
}

/**
 * 将列级样本统计严格匹配到当前结构列：
 * - 有字段 ID 时仅按字段 ID 匹配（避免同名重建列串用统计）；
 * - 无字段 ID 时按列名匹配；
 * - 校验可选类型字段一致且不支持列不强配；缺样本列返回 null，绝不按 0 处理。
 */
export function matchColumnProfile(
  column: SourceColumn,
  profile: DataProfile | null | undefined,
): ColumnProfile | null {
  if (!column.supported || !profile || profile.columns.length === 0) {
    return null;
  }

  let candidate: ColumnProfile | undefined;
  if (column.fieldId !== null && column.fieldId !== undefined) {
    candidate = profile.columns.find((item) => item.fieldId === column.fieldId);
  } else {
    candidate = profile.columns.find(
      (item) =>
        (item.fieldId === null || item.fieldId === undefined) && item.name === column.name,
    );
  }

  if (!candidate) {
    return null;
  }
  if (!isProfileColumnTypeCompatible(column, candidate)) {
    return null;
  }
  if (
    !Number.isFinite(candidate.nulls) ||
    !Number.isFinite(candidate.blanks) ||
    !Number.isFinite(candidate.distinct)
  ) {
    return null;
  }

  return candidate;
}

/** 匹配单列在最近一次结构变化中的变动记录，便于在列结构区标注。 */
export function findColumnChange(
  column: SourceColumn,
  changes: readonly ColumnChange[],
): ColumnChange | null {
  if (changes.length === 0) {
    return null;
  }
  if (column.fieldId !== null && column.fieldId !== undefined) {
    const byId = changes.find((change) => change.fieldId === column.fieldId);
    if (byId) {
      return byId;
    }
  }
  return (
    changes.find(
      (change) =>
        (change.fieldId === null || change.fieldId === undefined) &&
        change.name === column.name,
    ) ?? null
  );
}

/** 将后端结构变更条目转为中文可读摘要与状态色。 */
export function formatColumnChange(change: ColumnChange, index: number): FormattedColumnChange {
  const key = `${change.kind}:${change.fieldId ?? change.name}:${index}`;
  if (change.kind === 'added') {
    return {
      key,
      kind: change.kind,
      kindLabel: '新增列',
      tone: 'info',
      summary: change.nativeType ? `${change.name}（${change.nativeType}）` : change.name,
    };
  }
  if (change.kind === 'removed') {
    return {
      key,
      kind: change.kind,
      kindLabel: '删除列',
      tone: 'bad',
      summary: change.previousType ? `${change.name}（原 ${change.previousType}）` : change.name,
    };
  }
  if (change.kind === 'renamed') {
    const renamePath = change.previousName ? `${change.previousName} → ${change.name}` : change.name;
    return {
      key,
      kind: change.kind,
      kindLabel: '列改名',
      tone: 'warn',
      summary: change.nativeType ? `${renamePath}（${change.nativeType}）` : renamePath,
    };
  }
  if (change.kind === 'typeChanged') {
    const typePath =
      change.previousType && change.nativeType
        ? `${change.previousType} → ${change.nativeType}`
        : (change.nativeType ?? change.previousType ?? '类型已变化');
    return {
      key,
      kind: change.kind,
      kindLabel: '类型变更',
      tone: 'bad',
      summary: `${change.name}（${typePath}）`,
    };
  }
  return {
    key,
    kind: change.kind,
    kindLabel: '同名重建',
    tone: 'bad',
    summary: change.nativeType ? `${change.name}（${change.nativeType}）` : change.name,
  };
}

/**
 * 判断一张表在选表模式下是否允许被确认选用：
 * 已用、已消失、被替换、身份待确认的表一律禁止选择并给出清晰原因。
 */
export function getTableSelectability(
  table: DataTable,
  mappings?: DataMappings | null,
  allowedInUseTableId?: string | null,
): TableSelectability {
  if (table.status === 'replaced') {
    return {
      selectable: false,
      reason: '该表已被同名新表替换，不能作为来源选用。',
    };
  }
  if (table.status === 'missing') {
    return {
      selectable: false,
      reason: '该表已从数据目录消失，不能选用。',
    };
  }
  if (table.identity === 'pending') {
    return {
      selectable: false,
      reason: '该表身份待确认，需由管理员确认身份后才能选用。',
    };
  }
  const isAllowedOwnTable = Boolean(allowedInUseTableId && table.id === allowedInUseTableId);
  const usedInMappings = Boolean(
    mappings?.available && (mappings.hidden || mappings.items.length > 0),
  );
  if (!isAllowedOwnTable && (table.inUse || usedInMappings)) {
    return {
      selectable: false,
      reason: '该表已被已有定义使用，不可重复选用。',
    };
  }
  return {
    selectable: true,
    reason: null,
  };
}

/**
 * 推导候选键建议（仅供用户参考，绝不自动替用户选中）：
 * 1. 表元数据标记为 identifier 且类型受支持的列；
 * 2. 列名以 id/no/code 结尾、类型适合做键、且样本行数 > 0 并无缺失/空串/重复的受支持列。
 * 样本统计不能证明全表唯一。
 */
export function computeCandidateKeySuggestions(
  columns: readonly SourceColumn[],
  profile: DataProfile | null | undefined,
): CandidateKeySuggestion[] {
  const identifierSuggestions: CandidateKeySuggestion[] = [];
  const heuristicSuggestions: CandidateKeySuggestion[] = [];

  for (const column of columns) {
    if (!getSourceColumnPrimaryKeyEligibility(column).eligible) {
      continue;
    }

    const stats = matchColumnProfile(column, profile);
    const hasSampleRows = Boolean(profile && profile.rows > 0 && stats);

    if (column.identifier) {
      if (hasSampleRows && profile && stats) {
        const cleanSample =
          stats.nulls === 0 && stats.blanks === 0 && stats.distinct === profile.rows;
        identifierSuggestions.push({
          columnName: column.name,
          fieldId: column.fieldId,
          nativeType: column.nativeType,
          source: 'identifier',
          hasSampleAnomaly: !cleanSample,
          basisLabel: cleanSample
            ? `标识字段 · 前 ${formatCount(profile.rows)} 行样本无缺失、空白或重复`
            : `标识字段 · 前 ${formatCount(profile.rows)} 行样本存在缺失、空白或重复，请核实`,
        });
      } else {
        identifierSuggestions.push({
          columnName: column.name,
          fieldId: column.fieldId,
          nativeType: column.nativeType,
          source: 'identifier',
          hasSampleAnomaly: false,
          basisLabel: '表元数据标识字段',
        });
      }
      continue;
    }

    if (!CANDIDATE_KEY_NAME_PATTERN.test(column.name.trim())) {
      continue;
    }
    if (!hasSampleRows || !profile || !stats) {
      continue;
    }
    if (stats.nulls === 0 && stats.blanks === 0 && stats.distinct === profile.rows) {
      heuristicSuggestions.push({
        columnName: column.name,
        fieldId: column.fieldId,
        nativeType: column.nativeType,
        source: 'profile-heuristic',
        hasSampleAnomaly: false,
        basisLabel: `前 ${formatCount(profile.rows)} 行样本无缺失、空白或重复`,
      });
    }
  }

  return [...identifierSuggestions, ...heuristicSuggestions];
}
