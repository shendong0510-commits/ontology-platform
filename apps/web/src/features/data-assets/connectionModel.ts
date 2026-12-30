// 数据连接领域模型与文案映射：分离启停状态、上次检测结论与当前故障，规范化表单转换与异步任务终态判断。
import type {
  ConnectionChange,
  ConnectionCheck,
  ConnectionInput,
  ConnectionReport,
  DataConnection,
  DataJob,
} from '../../shared/api/dataConnections';
import { ApiProblemError } from '../../shared/api/requests';
import { isValidIanaTimezone } from '../../shared/timezone';
import type { StatusTone } from '../../shared/ui/StatusDot';

export type ConnectionCheckKey = ConnectionCheck['key'];

export const CONNECTION_CHECK_ORDER: readonly ConnectionCheckKey[] = [
  'connectivity',
  'readOnly',
  'listing',
  'systemTables',
  'snapshotRead',
  'metadata',
  'schemaHistory',
];

export interface CheckPresentationMeta {
  key: string;
  label: string;
}

const CHECK_META_MAP: Record<ConnectionCheckKey, CheckPresentationMeta> = {
  connectivity: {
    key: 'connectivity',
    label: 'Doris 查询服务连通',
  },
  readOnly: {
    key: 'readOnly',
    label: 'Doris 只读校验',
  },
  listing: {
    key: 'listing',
    label: 'Iceberg Catalog 与表列表',
  },
  systemTables: {
    key: 'systemTables',
    label: 'Iceberg 系统表读取',
  },
  snapshotRead: {
    key: 'snapshotRead',
    label: '按快照读取',
  },
  metadata: {
    key: 'metadata',
    label: '元数据服务',
  },
  schemaHistory: {
    key: 'schemaHistory',
    label: '改列回查版本条件',
  },
};

export interface CheckStatusDisplay {
  label: string;
  tone: StatusTone;
}

export interface CapabilityBadge {
  key: string;
  label: string;
  tone: StatusTone;
}

export interface ConnectionRowStatusOptions {
  syncing?: boolean;
  syncFailed?: boolean;
  probeFailed?: boolean;
}

export interface ConnectionCurrentFailure {
  badges: CapabilityBadge[];
  summaryLabel: string | null;
  hasFailure: boolean;
}

export interface ConnectionReportHistorySummary {
  kind: 'none' | 'failed' | 'empty-checks' | 'passed';
  badge: CapabilityBadge;
  extraBadges: CapabilityBadge[];
  detailText: string | null;
  detailTone: 'muted' | 'bad';
  checkedAt: string | null;
}

export interface ConnectionRowSummary {
  primaryBadge: CapabilityBadge;
  secondaryBadges: CapabilityBadge[];
  detailText: string | null;
  detailTone: 'muted' | 'bad';
  recoveryText: string | null;
}

export interface ConnectionDraftValues {
  catalog: string;
  name: string;
  sourceTimezone: string;
  namespacesText: string;
  metadataService: string;
}

export interface ConnectionFieldErrors {
  catalog?: string;
  name?: string;
  sourceTimezone?: string;
  namespaces?: string;
  metadataService?: string;
}

/** 返回单项检测的固定中文名称；未知键名原样回退，不隐藏后端返回值。 */
export function getCheckMeta(key: ConnectionCheck['key'] | string): CheckPresentationMeta {
  if (key in CHECK_META_MAP) {
    return CHECK_META_MAP[key as ConnectionCheckKey];
  }
  return {
    key,
    label: key,
  };
}

/**
 * 将后端检测项状态转为可读中文与无障碍色调。
 * schemaHistory 通过时明确表述为“满足版本条件”，避免无样本时暗示已实测历史快照。
 */
export function getCheckStatusDisplay(check: ConnectionCheck): CheckStatusDisplay {
  if (check.key === 'schemaHistory') {
    if (check.status === 'passed') {
      return { label: '满足版本条件', tone: 'ok' };
    }
    if (check.status === 'unverified') {
      return { label: '未验证', tone: 'warn' };
    }
    if (check.status === 'failed') {
      return { label: '未通过', tone: 'bad' };
    }
    return { label: '未配置', tone: 'idle' };
  }

  if (check.status === 'passed') {
    return { label: '通过', tone: 'ok' };
  }
  if (check.status === 'unverified') {
    return { label: '未验证', tone: 'warn' };
  }
  if (check.status === 'failed') {
    return { label: '未通过', tone: 'bad' };
  }
  return { label: '未配置', tone: 'idle' };
}

/** 按固定逻辑顺序排列检测项，未知键名保留在末尾，绝不捏造后端未返回的项。 */
export function sortConnectionChecks(checks: readonly ConnectionCheck[]): ConnectionCheck[] {
  const orderIndex = new Map<string, number>();
  CONNECTION_CHECK_ORDER.forEach((key, index) => {
    orderIndex.set(key, index);
  });

  return [...checks].sort((left, right) => {
    const leftOrder = orderIndex.get(left.key) ?? Number.MAX_SAFE_INTEGER;
    const rightOrder = orderIndex.get(right.key) ?? Number.MAX_SAFE_INTEGER;
    return leftOrder - rightOrder;
  });
}

/** 安全读取报告中的检测项数组，缺失或为空时返回空数组。 */
export function getReportChecks(
  report: ConnectionReport | null | undefined,
): ConnectionCheck[] {
  return Array.isArray(report?.checks) ? report.checks : [];
}

/** 判断连接是否已有有效历史检测报告（具备检测时间或检测项明细）。 */
export function hasConnectionReport(
  report: ConnectionReport | null | undefined,
): report is ConnectionReport {
  if (!report) {
    return false;
  }
  return Boolean(report.checkedAt?.trim() || getReportChecks(report).length > 0);
}

/** 仅向管理员返回原始同步错误文案；非管理员始终视为不可见，避免跨身份暴露。 */
export function getVisibleSyncError(
  connection: Pick<DataConnection, 'syncError'>,
  isAdmin: boolean,
): string | null {
  if (!isAdmin) {
    return null;
  }
  const trimmed = connection.syncError?.trim() ?? '';
  return trimmed ? trimmed : null;
}

/** 按检测项键值查找报告中的单项结果，未返回时为 undefined。 */
export function findConnectionCheck(
  report: ConnectionReport | null | undefined,
  key: ConnectionCheckKey,
): ConnectionCheck | undefined {
  return getReportChecks(report).find((item) => item.key === key);
}

/** 判断异步复测或同步任务是否处于失败终态。 */
export function isConnectionTaskFailurePhase(phase: string | null | undefined): boolean {
  return phase === 'failed' || phase === 'manual' || phase === 'error';
}

/** 仅面向管理员汇总当前已知运行故障（持久化 syncError、本次同步或复测失败）。 */
export function resolveConnectionCurrentFailure(
  connection: Pick<DataConnection, 'syncError'>,
  isAdmin: boolean,
  options: ConnectionRowStatusOptions = {},
): ConnectionCurrentFailure {
  if (!isAdmin) {
    return { badges: [], summaryLabel: null, hasFailure: false };
  }

  const hasSyncFailure =
    !options.syncing &&
    (Boolean(getVisibleSyncError(connection, true)) || Boolean(options.syncFailed));
  const hasProbeFailure = Boolean(options.probeFailed);

  const badges: CapabilityBadge[] = [];
  if (hasSyncFailure) {
    badges.push({ key: 'sync-error', label: '元数据同步失败', tone: 'bad' });
  }
  if (hasProbeFailure) {
    badges.push({ key: 'probe-error', label: '重新检测失败', tone: 'bad' });
  }

  const summaryLabel =
    hasSyncFailure && hasProbeFailure
      ? '同步与检测均失败'
      : (badges[0]?.label ?? null);

  return { badges, summaryLabel, hasFailure: badges.length > 0 };
}

const CHECK_ALERT_BADGES: Partial<
  Record<
    ConnectionCheckKey,
    Partial<Record<'failed' | 'unverified', { label: string; tone: StatusTone }>>
  >
> = {
  connectivity: {
    failed: { label: '查询服务未连通', tone: 'bad' },
    unverified: { label: '查询服务未验证', tone: 'warn' },
  },
  listing: {
    failed: { label: '目录列表未通过', tone: 'bad' },
    unverified: { label: '目录列表未验证', tone: 'warn' },
  },
  readOnly: {
    failed: { label: '只读未通过', tone: 'bad' },
    unverified: { label: '只读未验证', tone: 'warn' },
  },
  systemTables: {
    failed: { label: '系统表未通过', tone: 'bad' },
  },
  snapshotRead: {
    failed: { label: '按快照读未通过', tone: 'bad' },
    unverified: { label: '按快照读未验证', tone: 'warn' },
  },
  metadata: {
    failed: { label: '元数据未通过', tone: 'bad' },
  },
  schemaHistory: {
    failed: { label: '改列回查未通过', tone: 'bad' },
  },
};

/** 归纳上次检测报告结论、时间与关键能力明细，不混入当前运行故障或实时在线推断。 */
export function summarizeConnectionReportHistory(
  report: ConnectionReport | null | undefined,
  options: { mutedPassed?: boolean; includePassedNotes?: boolean } = {},
): ConnectionReportHistorySummary {
  if (!hasConnectionReport(report)) {
    return {
      kind: 'none',
      badge: { key: 'no-report', label: '无检测报告', tone: 'idle' },
      extraBadges: [],
      detailText: null,
      detailTone: 'muted',
      checkedAt: null,
    };
  }

  const checkedAt = report.checkedAt?.trim() || null;
  const checks = sortConnectionChecks(getReportChecks(report));

  if (!report.canEnable) {
    const failedLabels = checks
      .filter((item) => item.status === 'failed')
      .map((item) => getCheckMeta(item.key).label);
    return {
      kind: 'failed',
      badge: { key: 'last-check-failed', label: '上次检测未通过', tone: 'bad' },
      extraBadges: [],
      detailText: failedLabels.join('、') || '未满足启用条件',
      detailTone: 'bad',
      checkedAt,
    };
  }

  if (checks.length === 0) {
    return {
      kind: 'empty-checks',
      badge: { key: 'no-checks', label: '上次检测无明细', tone: 'idle' },
      extraBadges: [],
      detailText: null,
      detailTone: 'muted',
      checkedAt,
    };
  }

  const extraBadges: CapabilityBadge[] = [];
  const passedNotes: string[] = [];
  let hasCoreFailure = false;

  for (const check of checks) {
    if (check.status === 'passed') {
      if (check.key === 'readOnly') {
        passedNotes.push('只读');
      } else if (check.key === 'snapshotRead') {
        passedNotes.push('可按快照读取');
      }
      continue;
    }

    if (check.status === 'failed' && check.key !== 'metadata' && check.key !== 'schemaHistory') {
      hasCoreFailure = true;
    }

    if (check.status === 'failed' || check.status === 'unverified') {
      const alert = CHECK_ALERT_BADGES[check.key]?.[check.status];
      if (alert) {
        extraBadges.push({ key: check.key, ...alert });
      }
    }
  }

  const connectivity = findConnectionCheck(report, 'connectivity');
  const listing = findConnectionCheck(report, 'listing');
  const badge: CapabilityBadge = hasCoreFailure
    ? { key: 'last-check-failed', label: '上次检测存在异常', tone: 'bad' }
    : {
        key: 'last-check-passed',
        label:
          connectivity?.status === 'passed' && listing?.status === 'passed'
            ? '上次检测通过'
            : '上次检测可启用',
        tone: options.mutedPassed ? 'idle' : 'ok',
      };

  return {
    kind: 'passed',
    badge,
    extraBadges,
    detailText:
      options.includePassedNotes && passedNotes.length > 0
        ? passedNotes.join(' · ')
        : null,
    detailTone: 'muted',
    checkedAt,
  };
}

function getDisabledRecoveryText(canEnable: boolean, isAdmin: boolean): string {
  if (canEnable) {
    return isAdmin ? '可重新启用' : '需管理员恢复';
  }
  return isAdmin ? '修复并重新检测后可启用' : '需管理员排查恢复';
}

/**
 * 合成连接列表行摘要：先独立计算当前故障（仅管理员）与历史报告，再按“当前故障优先”合成。
 */
export function summarizeConnectionRow(
  connection: DataConnection,
  isAdmin: boolean,
  options: ConnectionRowStatusOptions = {},
): ConnectionRowSummary {
  const current = resolveConnectionCurrentFailure(connection, isAdmin, options);
  const isDisabled = connection.status === 'disabled';
  const history = summarizeConnectionReportHistory(connection.report, {
    mutedPassed: isDisabled || current.hasFailure,
    includePassedNotes: !isDisabled && !current.hasFailure,
  });
  const canReenable = hasConnectionReport(connection.report) && connection.report.canEnable;
  const recoveryText = isDisabled ? getDisabledRecoveryText(canReenable, isAdmin) : null;

  if (!current.hasFailure) {
    return {
      primaryBadge: history.badge,
      secondaryBadges: history.extraBadges,
      detailText: history.detailText,
      detailTone: history.detailTone,
      recoveryText,
    };
  }

  const secondaryBadges = [...current.badges.slice(1)];
  let detailText: string | null = history.badge.label;
  let detailTone: 'muted' | 'bad' = 'muted';

  if (history.kind === 'failed') {
    secondaryBadges.push(history.badge);
    detailText = history.detailText;
    detailTone = 'bad';
  } else if (history.kind === 'passed') {
    for (const badge of history.extraBadges) {
      if (badge.tone === 'bad') {
        secondaryBadges.push(badge);
      }
    }
    const snapshotUnverified = history.extraBadges.some(
      (badge) => badge.key === 'snapshotRead' && badge.tone === 'warn',
    );
    detailText = snapshotUnverified
      ? `${history.badge.label} · 按快照读未验证`
      : history.badge.label;
  }

  return {
    primaryBadge: current.badges[0],
    secondaryBadges,
    detailText,
    detailTone,
    recoveryText,
  };
}

/**
 * 识别“满足启用条件且因无可见表或尚无快照导致按快照读取未验证”的两种明确业务状态；
 * 其它失败或异常场景返回 null，不误判为无表或无快照。
 */
export function resolveUnverifiedSnapshotState(
  report: ConnectionReport | null | undefined,
): 'no-tables' | 'no-snapshots' | null {
  if (!hasConnectionReport(report) || !report.canEnable) {
    return null;
  }
  const snapshotRead = findConnectionCheck(report, 'snapshotRead');
  if (snapshotRead?.status !== 'unverified') {
    return null;
  }
  const systemTables = findConnectionCheck(report, 'systemTables');
  if (systemTables?.status === 'unverified') {
    return 'no-tables';
  }
  if (systemTables?.status === 'passed') {
    return 'no-snapshots';
  }
  return null;
}

/**
 * 依据后端 report.canEnable（不在前端重算）、启停状态、当前故障与角色给出检测报告顶部结论。
 * 详情模式将“上次检测结论”与连接启停解耦；已有同步/复测故障或连接已停用时，旧检测通过不再使用绿色。
 */
export function describeReportBanner(
  report: ConnectionReport | null | undefined,
  options: {
    mode: 'preview' | 'detail';
    status?: DataConnection['status'];
    isAdmin: boolean;
    hasKnownFailure?: boolean;
  },
): { label: string; tone: StatusTone; note: string | null } {
  const { mode, status, isAdmin, hasKnownFailure = false } = options;

  if (!hasConnectionReport(report)) {
    if (mode === 'preview') {
      return {
        label: '暂未获得检测报告',
        tone: 'idle',
        note: '请重新检测当前配置。',
      };
    }
    return {
      label: '无检测报告',
      tone: 'idle',
      note: isAdmin
        ? '可点击“重新检测”核验连接能力。'
        : '尚无历史检测记录，待管理员检测。',
    };
  }

  const checks = getReportChecks(report);
  const unverifiedState = resolveUnverifiedSnapshotState(report);
  let unverifiedNote: string | null = null;
  if (unverifiedState) {
    const cause =
      unverifiedState === 'no-tables' ? '当前范围内没有可见表。' : '表中还没有快照。';
    const nextAction =
      mode === 'preview' || isAdmin
        ? '有快照后请重新检测。'
        : '有快照后由管理员重新检测。';
    unverifiedNote = `${cause}${nextAction}`;
  }

  if (mode === 'preview') {
    if (report.canEnable) {
      return {
        label: '满足启用条件',
        tone: 'ok',
        note: unverifiedNote,
      };
    }
    return {
      label: '暂不满足启用条件',
      tone: 'bad',
      note: '请按下方原因修复后重新检测。',
    };
  }

  if (!report.canEnable) {
    return {
      label: '上次检测未通过',
      tone: 'bad',
      note: isAdmin
        ? '请按下方原因修复后重新检测。'
        : '存在未通过项，请联系管理员排查。',
    };
  }

  if (checks.length === 0) {
    return {
      label: '上次检测无明细',
      tone: 'idle',
      note: null,
    };
  }

  return {
    label: '上次检测通过',
    tone: hasKnownFailure || status === 'disabled' ? 'idle' : 'ok',
    note: unverifiedNote,
  };
}

/** 创建空白的连接配置草稿。 */
export function createEmptyConnectionDraft(): ConnectionDraftValues {
  return {
    catalog: '',
    name: '',
    sourceTimezone: '',
    namespacesText: '',
    metadataService: '',
  };
}

/** 从已落库连接详情初始化编辑表单值。 */
export function createDraftFromConnection(connection: DataConnection): ConnectionDraftValues {
  return {
    catalog: connection.catalog,
    name: connection.name,
    sourceTimezone: connection.sourceTimezone ?? '',
    namespacesText: formatNamespacesInput(connection.namespaces),
    metadataService: connection.metadataService ?? '',
  };
}

/** 判断登记草稿是否包含任何用户已输入的非空内容。 */
export function hasDraftInput(draft: ConnectionDraftValues): boolean {
  return Boolean(
    draft.catalog.trim() ||
      draft.name.trim() ||
      draft.sourceTimezone.trim() ||
      draft.namespacesText.trim() ||
      draft.metadataService.trim(),
  );
}

/** 判断草稿中是否填写了任意高级可选配置项（用于决定是否自动展开高级区块）。 */
export function hasAdvancedDraftValues(draft: ConnectionDraftValues): boolean {
  return Boolean(
    draft.sourceTimezone.trim() ||
      draft.namespacesText.trim() ||
      draft.metadataService.trim(),
  );
}

/** 将多行或逗号分隔的命名空间白名单文本解析为去重后的字符串数组。 */
export function parseNamespacesInput(raw: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const tokens = raw.split(/[\r\n,，]+/);
  for (const token of tokens) {
    const trimmed = token.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

/** 将命名空间数组格式化为每行一项的多行输入文本。 */
export function formatNamespacesInput(namespaces?: readonly string[] | null): string {
  if (!namespaces || namespaces.length === 0) {
    return '';
  }
  return namespaces.join('\n');
}

/**
 * 将登记向导表单转换为与预检（POST connections/probe）及登记（POST connections）
 * 完全一致的 ConnectionInput 请求体。
 */
export function buildConnectionInput(draft: ConnectionDraftValues): ConnectionInput {
  const sourceTimezone = draft.sourceTimezone.trim();
  const metadataService = draft.metadataService.trim();
  return {
    catalog: draft.catalog.trim(),
    name: draft.name.trim(),
    sourceTimezone: sourceTimezone ? sourceTimezone : null,
    namespaces: parseNamespacesInput(draft.namespacesText),
    metadataService: metadataService ? metadataService : null,
  };
}

/** 生成用于判断“预检结果是否与当前输入一致”的稳定指纹字符串。 */
export function buildConnectionInputFingerprint(draft: ConnectionDraftValues): string {
  return JSON.stringify(buildConnectionInput(draft));
}

function areStringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/**
 * 计算修改配置时的 PATCH 请求体：
 * 绝不含 catalog 与 enabled；清除时区或元数据服务时显式传 null，清空命名空间时显式传 []。
 */
export function buildConnectionChange(
  original: DataConnection,
  draft: ConnectionDraftValues,
): ConnectionChange {
  const change: ConnectionChange = {};

  const nextName = draft.name.trim();
  if (nextName !== original.name) {
    change.name = nextName;
  }

  const nextTimezone = draft.sourceTimezone.trim() ? draft.sourceTimezone.trim() : null;
  const origTimezone = original.sourceTimezone?.trim() || null;
  if (nextTimezone !== origTimezone) {
    change.sourceTimezone = nextTimezone;
  }

  const nextNamespaces = parseNamespacesInput(draft.namespacesText);
  const origNamespaces = original.namespaces ?? [];
  if (!areStringArraysEqual(nextNamespaces, origNamespaces)) {
    change.namespaces = nextNamespaces;
  }

  const nextMetadataService = draft.metadataService.trim() ? draft.metadataService.trim() : null;
  const origMetadataService = original.metadataService?.trim() || null;
  if (nextMetadataService !== origMetadataService) {
    change.metadataService = nextMetadataService;
  }

  return change;
}

/** 对登记或修改连接表单做客户端就地校验；源端时区可选，非空时复用共享 IANA 校验（允许合法别名）。 */
export function validateConnectionDraft(
  draft: ConnectionDraftValues,
  options: { requireCatalog: boolean },
): ConnectionFieldErrors {
  const errors: ConnectionFieldErrors = {};

  if (options.requireCatalog && !draft.catalog.trim()) {
    errors.catalog = '请选择一个可登记的 Iceberg Catalog。';
  }

  if (!draft.name.trim()) {
    errors.name = '请填写连接显示名称。';
  }

  const tz = draft.sourceTimezone.trim();
  if (tz && !isValidIanaTimezone(tz)) {
    errors.sourceTimezone = '请填写有效的 IANA 时区名称，例如 Asia/Shanghai 或 UTC。';
  }

  return errors;
}

/** 从 RFC 9457 Problem Details 的 fieldErrors 指针提取连接表单字段级报错（兼容 /namespaces/0 等路径）。 */
export function extractConnectionFieldErrors(error: unknown): ConnectionFieldErrors {
  if (!(error instanceof ApiProblemError)) {
    return {};
  }
  const errors: ConnectionFieldErrors = {};
  for (const entry of error.problem.fieldErrors) {
    const segments = entry.pointer
      .trim()
      .replace(/^\/+/, '')
      .split('/')
      .filter(Boolean);
    const root = segments[0] ?? '';
    const leaf = segments[segments.length - 1] ?? '';
    const candidate = root === 'namespaces' ? 'namespaces' : leaf || root;

    if (candidate === 'catalog' && !errors.catalog) {
      errors.catalog = entry.reason;
    } else if (candidate === 'name' && !errors.name) {
      errors.name = entry.reason;
    } else if (candidate === 'sourceTimezone' && !errors.sourceTimezone) {
      errors.sourceTimezone = entry.reason;
    } else if (candidate === 'namespaces' && !errors.namespaces) {
      errors.namespaces = entry.reason;
    } else if (candidate === 'metadataService' && !errors.metadataService) {
      errors.metadataService = entry.reason;
    }
  }
  return errors;
}

/** 判断异步检测或同步任务是否已进入终态。 */
export function isTerminalDataJobState(state: DataJob['state']): boolean {
  return (
    state === 'succeeded' ||
    state === 'failed' ||
    state === 'manual' ||
    state === 'superseded'
  );
}

/** 判断数据连接是否有效且允许发起目录同步：仅已启用、存在检测报告且满足启用条件时允许。 */
export function canSyncConnection(connection: DataConnection | null | undefined): boolean {
  if (!connection || !hasConnectionReport(connection.report)) {
    return false;
  }
  return connection.status === 'enabled' && connection.report.canEnable;
}
