// 数据状态、快照核验、业务水位与精确计数领域模型：统一状态文案、滞后时长、大整数格式化与引导建议。
import type {
  DataCheckState,
  DataJob,
  DataTableStatus,
  DataWatermark,
} from '../api/dataStatus';
import type { DataMappings, DataTable, DataTableDetail, SourceColumn } from '../api/dataTables';
import type { StatusTone } from '../ui/StatusDot';
import { getTableSelectability, type TableSelectability } from './tableModel';

export interface StatusLabelDisplay {
  label: string;
  tone: StatusTone;
}

export interface StatusGuidance {
  reason: string | null;
  nextStep: string | null;
  tone: 'info' | 'warn' | 'bad';
}

export interface EmptyTableStatusResolution {
  kind: 'replaced' | 'missing' | 'loading-context' | 'indeterminate' | 'unused';
  badgeLabel: string;
  compactText: string;
  detailMessage: string;
}

export interface ResolveEmptyTableStatusInput {
  table: Pick<DataTable, 'status' | 'inUse'>;
  mappings: DataMappings | null | undefined;
  mappingsLoading?: boolean;
  hasMappingsError?: boolean;
  statusSucceeded?: boolean;
  statusRelease?: number | null;
  expectedRelease?: number | null;
}

export interface EvaluateTableUnusedEligibilityInput {
  readonly table: DataTable;
  readonly mappings: DataMappings | null | undefined;
  readonly mappingsLoading?: boolean;
  readonly hasMappingsError?: boolean;
  /** 是否结合发布状态接口结果做跨发布一致性核对（浏览态与预选核验为 true）。 */
  readonly statusChecked?: boolean;
  readonly statusSucceeded?: boolean;
  readonly statusFetching?: boolean;
  readonly statusRelease?: number | null;
  readonly expectedRelease?: number | null;
  readonly statusItems?: readonly DataTableStatus[] | null;
  readonly isInspectingReplacedHistory?: boolean;
  readonly allowedInUseTableId?: string | null;
}

export interface TableUnusedEligibility {
  readonly selectability: TableSelectability;
  readonly statusItem: DataTableStatus | null;
  readonly hasReleaseMismatch: boolean;
  readonly emptyStatus: EmptyTableStatusResolution;
  /** 仅当表在列、身份正常、依赖已核实无占用/无隐藏引用且发布一致时为 true。 */
  readonly confirmedUnused: boolean;
}

export interface WatermarkColumnOption {
  /** 稳定选择键：有 fieldId 时按 ID+nativeType，无 fieldId 时按列名+nativeType。 */
  key: string;
  name: string;
  fieldId: number | null;
  nativeType: 'timestamp' | 'timestamptz';
  rawNativeType: string;
  comment: string | null;
}

export interface WatermarkColumnIdentity {
  fieldId?: number | null;
  name: string;
  nativeType: 'timestamp' | 'timestamptz';
}

/**
 * 生成专用水位列的稳定选项键。
 * 有 fieldId 时使用 ID 与原生时间类型，避免同名重建列静默替代旧列；无 fieldId 时使用列名与类型。
 */
export function buildWatermarkColumnKey(column: WatermarkColumnIdentity): string {
  if (typeof column.fieldId === 'number' && Number.isFinite(column.fieldId)) {
    return `id:${column.fieldId}:${column.nativeType}`;
  }
  return `name:${column.name}:${column.nativeType}`;
}

/**
 * 按稳定身份在当前有效时间列中匹配已保存的专用水位列：
 * - 已保存列含 fieldId：仅匹配相同 fieldId 且 nativeType 一致的列（允许更名，不匹配同名新列）；
 * - 已保存列无 fieldId：仅匹配同样无 fieldId、列名和 nativeType 均一致的列。
 */
export function matchWatermarkColumnOption(
  options: readonly WatermarkColumnOption[],
  saved: WatermarkColumnIdentity,
): WatermarkColumnOption | null {
  const hasSavedId = typeof saved.fieldId === 'number' && Number.isFinite(saved.fieldId);
  if (hasSavedId) {
    return (
      options.find(
        (opt) => opt.fieldId === saved.fieldId && opt.nativeType === saved.nativeType,
      ) ?? null
    );
  }
  return (
    options.find(
      (opt) =>
        opt.fieldId === null &&
        opt.name === saved.name &&
        opt.nativeType === saved.nativeType,
    ) ?? null
  );
}

/**
 * 将表在当前发布中的核验读取状态映射为中文标签与无障碍色调。
 * 区分读取版本状态与业务覆盖陈旧，避免“正常/落后”与“数据陈旧”并列时含义模糊。
 */
export function formatDataStatusState(
  state: DataTableStatus['state'],
  stale?: boolean | null,
): StatusLabelDisplay {
  switch (state) {
    case 'ok':
      return stale === true
        ? { label: '核验通过', tone: 'ok' }
        : { label: '可读取', tone: 'ok' };
    case 'checking':
      return { label: '核验中', tone: 'info' };
    case 'behind':
      return { label: '仍读已验证版', tone: 'warn' };
    case 'not_ready':
      return { label: '待核验', tone: 'info' };
    case 'pending':
      return { label: '身份待确认', tone: 'warn' };
    case 'unavailable':
      return { label: '不可读取', tone: 'bad' };
  }
}

/** 严格区分快照核验记录中的“未核验”“未通过”“结构无法确认”“未跑完”等状态。 */
export function formatCheckState(state: DataCheckState): StatusLabelDisplay {
  switch (state) {
    case 'verified':
      return { label: '已通过', tone: 'ok' };
    case 'unchecked':
      return { label: '未核验', tone: 'idle' };
    case 'queued':
      return { label: '核验中', tone: 'info' };
    case 'failed':
      return { label: '未通过', tone: 'bad' };
    case 'unknown_schema':
      return { label: '结构无法确认', tone: 'warn' };
    case 'skipped':
      return { label: '已跳过', tone: 'idle' };
    case 'incomplete':
      return { label: '未跑完', tone: 'warn' };
  }
}

/** 判断异步任务是否已进入终态。 */
export function isTerminalDataJobState(state: DataJob['state']): boolean {
  return (
    state === 'succeeded' ||
    state === 'failed' ||
    state === 'manual' ||
    state === 'superseded'
  );
}

/** 将滞后秒数转为易读中文时长；未知时明确返回“未知”，超前负值标为异常。 */
export function formatLagDuration(lagSeconds: number | null | undefined): string {
  if (typeof lagSeconds !== 'number' || !Number.isFinite(lagSeconds)) {
    return '未知';
  }
  if (lagSeconds < 0) {
    return '超前（异常）';
  }
  if (lagSeconds < 60) {
    return '不足 1 分钟';
  }
  const totalMinutes = Math.floor(lagSeconds / 60);
  if (totalMinutes < 60) {
    return `${totalMinutes} 分钟`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remainMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remainMinutes > 0 ? `${totalHours} 小时 ${remainMinutes} 分钟` : `${totalHours} 小时`;
  }
  const days = Math.floor(totalHours / 24);
  const remainHours = totalHours % 24;
  return remainHours > 0 ? `${days} 天 ${remainHours} 小时` : `${days} 天`;
}

/**
 * 格式化业务覆盖滞后摘要：
 * 陈旧且刚超过阈值不足一分钟（取整后易与阈值重合）时显示“滞后超过 N 分钟”，其余情况照常显示滞后时长。
 */
export function formatCoverageLagSummary(
  status: Pick<DataTableStatus, 'lagSeconds' | 'stale' | 'staleAfterMinutes'>,
): string {
  const { lagSeconds, stale, staleAfterMinutes } = status;
  if (typeof lagSeconds !== 'number' || !Number.isFinite(lagSeconds)) {
    return '滞后未知';
  }
  if (
    stale === true &&
    typeof staleAfterMinutes === 'number' &&
    Number.isFinite(staleAfterMinutes) &&
    staleAfterMinutes >= 1
  ) {
    const thresholdMinutes = Math.round(staleAfterMinutes);
    const thresholdSeconds = thresholdMinutes * 60;
    if (lagSeconds >= thresholdSeconds && lagSeconds < thresholdSeconds + 60) {
      return `滞后超过 ${thresholdMinutes} 分钟`;
    }
  }
  return `滞后 ${formatLagDuration(lagSeconds)}`;
}

/** 安全格式化字符串形式的超大整数（如物理行数），保留完整精度并加千分位分隔符。 */
export function formatBigIntCount(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return '—';
  }
  if (!/^\d+$/.test(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 将较长快照号在紧凑表格中缩短展示，完整快照号通过提示或诊断区提供。 */
export function shortenSnapshotId(snapshotId: string | null | undefined): string {
  const trimmed = snapshotId?.trim() ?? '';
  if (!trimmed) {
    return '—';
  }
  if (trimmed.length <= 16) {
    return trimmed;
  }
  return `${trimmed.slice(0, 12)}…`;
}

function hasRecheckHint(reason: string): boolean {
  return reason.includes('重新检查') || reason.includes('重查');
}

/**
 * 根据表状态、原因与滞后情况生成精简诊断与下一步建议。
 * 正常且未陈旧、无诊断原因时返回 null；后端原因已包含恢复动作时不再追加重复说明。
 */
export function summarizeStatusGuidance(status: DataTableStatus): StatusGuidance | null {
  const reason = status.reason?.trim() || null;

  if (status.state === 'ok' && status.stale !== true && !reason) {
    return null;
  }

  if (status.state === 'unavailable') {
    if (reason) {
      return {
        reason,
        nextStep: hasRecheckHint(reason)
          ? null
          : status.canRecheck
            ? '修复后点击“重新检查”。'
            : '当前无可读快照。',
        tone: 'bad',
      };
    }
    return {
      reason: '暂无可读的已验证快照。',
      nextStep: status.canRecheck ? '修复来源后点击“重新检查”。' : null,
      tone: 'bad',
    };
  }

  if (status.state === 'behind') {
    if (reason) {
      return {
        reason,
        nextStep: hasRecheckHint(reason)
          ? null
          : status.canRecheck
            ? '修复后点击“重新检查”。'
            : null,
        tone: 'warn',
      };
    }
    return {
      reason: '最新快照未通过核验。',
      nextStep: status.canRecheck ? '修复来源后点击“重新检查”。' : null,
      tone: 'warn',
    };
  }

  if (status.state === 'pending') {
    if (reason) {
      return {
        reason,
        nextStep: reason.includes('确认身份')
          ? '读取点已暂停推进。'
          : '读取点已暂停，需管理员确认身份。',
        tone: 'warn',
      };
    }
    return {
      reason: '表身份待确认，读取点已暂停。',
      nextStep: '请由管理员在数据表详情确认身份。',
      tone: 'warn',
    };
  }

  if (status.state === 'checking') {
    return {
      reason: reason ?? (status.snapshotId ? '新快照核验中，仍读已验证版。' : '最新快照核验中。'),
      nextStep: null,
      tone: 'info',
    };
  }

  if (status.state === 'not_ready') {
    if (reason) {
      return {
        reason,
        nextStep: hasRecheckHint(reason)
          ? null
          : status.canRecheck
            ? '可稍候或点击“重新检查”。'
            : null,
        tone: 'info',
      };
    }
    return {
      reason: '当前发布更新了表用途，正在按新用途核验。',
      nextStep: status.canRecheck ? '可稍候或点击“重新检查”。' : null,
      tone: 'info',
    };
  }

  if (status.stale === true) {
    return {
      reason,
      nextStep: reason ? null : '请核实数据装载与水位更新。',
      tone: 'warn',
    };
  }

  return reason
    ? {
        reason,
        nextStep: null,
        tone: 'info',
      }
    : null;
}

/** 从源列清单中提取可用作专用水位列的受支持时间列（timestamp / timestamptz）。 */
export function resolveWatermarkColumns(
  columns: readonly SourceColumn[],
): WatermarkColumnOption[] {
  const result: WatermarkColumnOption[] = [];
  for (const column of columns) {
    if (!column.supported) {
      continue;
    }
    const normalized = column.nativeType.trim().toLowerCase();
    let kind: 'timestamp' | 'timestamptz' | null = null;
    if (normalized === 'timestamptz' || normalized.startsWith('timestamptz(')) {
      kind = 'timestamptz';
    } else if (normalized === 'timestamp' || normalized.startsWith('timestamp(')) {
      kind = 'timestamp';
    }
    if (!kind) {
      continue;
    }
    const normalizedFieldId =
      typeof column.fieldId === 'number' && Number.isFinite(column.fieldId)
        ? column.fieldId
        : null;
    result.push({
      key: buildWatermarkColumnKey({
        fieldId: normalizedFieldId,
        name: column.name,
        nativeType: kind,
      }),
      name: column.name,
      fieldId: normalizedFieldId,
      nativeType: kind,
      rawNativeType: column.nativeType,
      comment: column.comment?.trim() || null,
    });
  }
  return result;
}

/** 格式化单表当前水位配置摘要，供管理员在数据表详情查看。 */
export function formatWatermarkSummary(
  watermark: DataWatermark | undefined,
  controlTableLabel?: string | null,
): string {
  if (!watermark || watermark.kind === 'none') {
    return '未设置';
  }
  if (watermark.kind === 'control') {
    return `控制表：${controlTableLabel?.trim() || watermark.table}`;
  }
  const typeTag =
    watermark.column.nativeType === 'timestamptz' ? 'timestamptz' : 'timestamp';
  return `专用列：${watermark.column.name}（${typeTag}）`;
}

/** 判断单张表的专用 timestamp 水位列是否具备有效源端时区（表级或连接级）。 */
export function hasEffectiveTimezoneForTimestampColumn(
  tableTimezoneInput: string,
  connectionTimezone: string | null | undefined,
): boolean {
  return Boolean(tableTimezoneInput.trim() || connectionTimezone?.trim());
}

/** 获取表级陈旧阈值（分钟），未返回时回退规格默认值 30 分钟。 */
export function resolveStaleAfterMinutes(detail: DataTableDetail): number {
  if (
    typeof detail.staleAfterMinutes === 'number' &&
    Number.isFinite(detail.staleAfterMinutes) &&
    detail.staleAfterMinutes >= 1
  ) {
    return Math.round(detail.staleAfterMinutes);
  }
  return 30;
}

/**
 * 当单表状态接口返回空列表时，统一判定该表的真实状态语义。
 * 仅在表处于 listed、发布版本一致、table.inUse=false 且发布依赖明确可见且无占用/无隐藏分组时，
 * 才可称为“当前发布未使用”；其余缺失、冲突、异常或存在占用信号一律给出中性提示，绝不杜撰未使用。
 */
export function resolveEmptyTableStatusState({
  table,
  mappings,
  mappingsLoading = false,
  hasMappingsError = false,
  statusSucceeded = true,
  statusRelease,
  expectedRelease,
}: ResolveEmptyTableStatusInput): EmptyTableStatusResolution {
  if (table.status === 'replaced') {
    return {
      kind: 'replaced',
      badgeLabel: '已替换',
      compactText: '已替换，未纳入核验',
      detailMessage: '已被同名新表替换，未纳入当前发布。',
    };
  }

  if (table.status === 'missing') {
    return {
      kind: 'missing',
      badgeLabel: '已消失',
      compactText: '已消失，不可读取',
      detailMessage: '已从目录消失，不可读取。',
    };
  }

  if (!statusSucceeded) {
    return {
      kind: 'indeterminate',
      badgeLabel: '尚未获取读取状态',
      compactText: '尚未获取读取状态',
      detailMessage: '当前范围内尚未获取该表的读取状态。',
    };
  }

  const releaseMismatch =
    typeof expectedRelease === 'number' &&
    typeof statusRelease === 'number' &&
    statusRelease !== expectedRelease;

  if (releaseMismatch) {
    return {
      kind: 'indeterminate',
      badgeLabel: '尚未获取读取状态',
      compactText: '尚未获取读取状态',
      detailMessage: '发布版本已变化，当前范围读取状态待确认。',
    };
  }

  if (!table.inUse && mappingsLoading && !mappings && !hasMappingsError) {
    return {
      kind: 'loading-context',
      badgeLabel: '读取状态确认中',
      compactText: '读取状态确认中…',
      detailMessage: '正在核对发布依赖与读取状态…',
    };
  }

  const confirmedUnused = Boolean(
    !table.inUse &&
      !mappingsLoading &&
      !hasMappingsError &&
      mappings &&
      mappings.available === true &&
      mappings.hidden === false &&
      mappings.items.length === 0,
  );

  if (confirmedUnused) {
    return {
      kind: 'unused',
      badgeLabel: '当前发布未使用',
      compactText: '当前发布未使用',
      detailMessage: '当前发布未使用此表。',
    };
  }

  return {
    kind: 'indeterminate',
    badgeLabel: '尚未获取读取状态',
    compactText: '尚未获取读取状态',
    detailMessage: '当前范围内尚未获取该表的读取状态。',
  };
}

/**
 * 统一判定一张表是否“确实未占用且可用于新建对象”：
 * 供表概览、浏览动作插槽与从表预选核验共用，保证跨发布错配、隐藏或不可用依赖、
 * 核验中、非在列、身份待确认与历史旧表均不会被误判为未占用。
 */
export function evaluateTableUnusedEligibility({
  table,
  mappings,
  mappingsLoading = false,
  hasMappingsError = false,
  statusChecked = false,
  statusSucceeded = true,
  statusFetching = false,
  statusRelease = null,
  expectedRelease = null,
  statusItems = null,
  isInspectingReplacedHistory = false,
  allowedInUseTableId = null,
}: EvaluateTableUnusedEligibilityInput): TableUnusedEligibility {
  const selectability: TableSelectability = isInspectingReplacedHistory
    ? {
        selectable: false,
        reason: '该表已被同名新表替换，不能作为来源选用。',
      }
    : getTableSelectability(table, mappings, allowedInUseTableId);

  const hasReleaseMismatch = Boolean(
    statusChecked &&
      statusSucceeded &&
      typeof expectedRelease === 'number' &&
      typeof statusRelease === 'number' &&
      statusRelease !== expectedRelease,
  );

  const statusItem =
    statusChecked && statusSucceeded && !hasReleaseMismatch
      ? (statusItems?.find((item) => item.tableId === table.id) ?? null)
      : null;

  const emptyStatus = resolveEmptyTableStatusState({
    table,
    mappings,
    mappingsLoading,
    hasMappingsError,
    statusSucceeded: statusChecked ? statusSucceeded : true,
    statusRelease: statusChecked ? statusRelease : null,
    expectedRelease,
  });

  const confirmedUnused = Boolean(
    !isInspectingReplacedHistory &&
      selectability.selectable &&
      !mappingsLoading &&
      !hasMappingsError &&
      mappings?.available === true &&
      mappings.hidden === false &&
      mappings.items.length === 0 &&
      (!statusChecked ||
        (statusSucceeded &&
          !statusFetching &&
          !hasReleaseMismatch &&
          !statusItem &&
          emptyStatus.kind === 'unused')),
  );

  return {
    selectability,
    statusItem,
    hasReleaseMismatch,
    emptyStatus,
    confirmedUnused,
  };
}

/** 按 tableId 构造状态索引表，便于对象详情与列表快速查找。 */
export function buildTableStatusIndex(
  items: readonly DataTableStatus[],
): Map<string, DataTableStatus> {
  const map = new Map<string, DataTableStatus>();
  for (const item of items) {
    map.set(item.tableId, item);
  }
  return map;
}
