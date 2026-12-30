// 健康检查纯模型与格式化逻辑：定义种类/字段定位映射、运行状态与过时判断、简洁行内容整理、跳转路由解析和带时区暂缓期限构造。
import {
  type CheckRun,
  extractHealthPointerFieldName,
  type FindingCounts,
  type FindingEvidence,
  type HealthFinding,
  type HealthReport,
  parseHealthPointerSegments,
} from '../../shared/api/healthChecks';
import type { StatusTone } from '../../shared/ui';

export const DEFINITION_KIND_LABELS: Record<string, string> = {
  objectType: '对象类型',
  linkType: '链接类型',
  interface: '接口',
  sharedProperty: '共享属性',
  valueType: '值类型',
  actionType: '行动类型',
  function: '函数',
  query: '查询',
};

export const CHECK_STAGE_LABELS: Record<CheckRun['stage'], string> = {
  draft: '草稿检查',
  submit: '送审检查',
  publish: '发布前重查',
  published: '已发布检查',
};

export const CHECK_STATE_META: Record<
  CheckRun['state'],
  { readonly label: string; readonly tone: StatusTone }
> = {
  queued: { label: '排队中', tone: 'info' },
  running: { label: '检查中', tone: 'info' },
  complete: { label: '已完成', tone: 'ok' },
  failed: { label: '检查失败', tone: 'bad' },
  timeout: { label: '检查超时', tone: 'warn' },
};

const OBJECT_FIELD_LABELS: Record<string, string> = {
  name: '名称',
  apiName: 'API 名',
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
  systemOfRecord: '权威来源',
  visibility: '可见性',
  properties: '属性',
  lookupRequires: '查找前提',
  deprecation: '停用设置',
  status: '状态',
};

const PROPERTY_FIELD_LABELS: Record<string, string> = {
  name: '名称',
  apiName: 'API 名',
  baseType: '数据类型',
  source: '取值来源',
  sourceTimeZone: '源端时区',
  sourceTimezone: '源端时区',
  sharedProperty: '共享属性',
  valueType: '值类型',
  constraints: '值约束',
  unit: '计量单位',
  role: '语义角色',
  plannedTimeOf: '对应计划时间',
  displayFormat: '显示格式',
  visibility: '可见性',
  description: '说明',
  sensitive: '敏感设置',
  searchable: '搜索设置',
  filterable: '筛选设置',
  aggregatable: '统计设置',
  status: '状态',
};

const LINK_FIELD_LABELS: Record<string, string> = {
  name: '名称',
  apiName: 'API 名',
  description: '说明',
  from: '起点对象',
  to: '终点对象',
  cardinality: '基数',
  ends: '双向命名',
  source: '连接依据',
  attribution: '分摊规则',
  aliases: '别名',
  labels: '标签',
  visibility: '可见性',
  status: '状态',
};

const REUSABLE_FIELD_LABELS: Record<string, string> = {
  name: '名称',
  apiName: 'API 名',
  description: '说明',
  baseType: '基础类型',
  namespace: '取值命名空间',
  oneOf: '可选值清单',
  range: '取值范围',
  pattern: '正则表达式',
  scale: '小数位数',
  valueType: '值类型',
  unit: '固定单位',
  role: '语义角色',
  displayFormat: '显示格式',
  properties: '接口属性',
  aliases: '别名',
  labels: '标签',
  visibility: '可见性',
  status: '状态',
};

const QUERY_FIELD_LABELS: Record<string, string> = {
  name: '名称',
  apiName: 'API 名',
  description: '说明',
  aliases: '别名',
  labels: '标签',
  status: '状态',
  objectType: '主体对象',
  implementation: '来源实现',
  operation: '查询方式',
  view: 'Doris 视图',
  request: '等价读法',
  columns: '列映射',
};

const ACTION_FIELD_LABELS: Record<string, string> = {
  name: '名称',
  apiName: 'API 名',
  description: '说明',
  toolDescription: '工具说明',
  objectType: '目标对象',
  template: '执行方式',
  parameters: '参数',
  submitTime: '提交时刻写入',
  conditions: '提交条件',
  submitRoles: '可提交人',
  notifyRoles: '站内通知对象',
  comparableGroup: '可比组',
  status: '状态',
  deprecation: '停用设置',
};

const FUNCTION_FIELD_LABELS: Record<string, string> = {
  name: '名称',
  apiName: 'API 名',
  description: '说明',
  aliases: '别名',
  labels: '标签',
  status: '状态',
  category: '业务用途',
  objectType: '主体对象',
  implementation: '来源实现',
  inputs: '输入',
  outputs: '输出',
  group: '可比组',
  basis: '分摊依据',
  validFrom: '生效时间',
  validUntil: '失效时间',
  appliesAt: '适用时刻',
  deprecation: '停用设置',
};

export interface HealthFixRouteTarget {
  readonly supported: boolean;
  readonly pathname: string | null;
  readonly query: Record<string, string>;
}

export interface EvaluatedHealthStatus {
  /** 仅当服务端返回完整检查且带 counts 时为 true；未查完绝不视为 0 或通过。 */
  readonly hasCompleteCounts: boolean;
  /** 仅当存在完整检查计数时返回真实计数，否则为 null。 */
  readonly counts: FindingCounts | null;
  /** 当前版本是否已有完整且仍有效（current=true）的检查结果。 */
  readonly isCurrentComplete: boolean;
  /** 仅当当前版本的排队/运行中检查有效（current=true，或回看指定运行本身）时返回；旧版排队绝不拦截重查。 */
  readonly activeProgressRun: CheckRun | null;
  /** 仅当当前版本的最近尝试失败或超时（current=true，或回看指定运行本身）时返回；旧版失败绝不冒充当前错误。 */
  readonly latestFailedRun: CheckRun | null;
  /** 当前版本已变化或最近运行已过时，需提示重新检查。 */
  readonly isStale: boolean;
  /** 存在已过时的上次完整检查报告时暴露其运行号，供单步回看。 */
  readonly latestStaleRunId: string | null;
  /** 当前版本从未查完且没有进行中/失败尝试或过时记录。 */
  readonly needsInitialCheck: boolean;
  /** 仅当处于当前最新有效完整结果且无新一轮检查进行时允许对提醒执行暂缓或取消暂缓。 */
  readonly canManageSnooze: boolean;
}

export interface FindingRowPresentation {
  /** 具体字段位置；仅指向顶层泛化位置时为 null，避免无意义重复标签。 */
  readonly fieldLocation: string | null;
  /** 首屏最具体的问题描述（优先具体 detail，无 detail 时用 title）。 */
  readonly primaryText: string;
  /** 补充影响、建议或全表统计（仅当能补充新信息时展示，不加模板前缀）。 */
  readonly secondaryText: string | null;
  /** 折叠“依据”中保留的规则分类标题（当首屏改用 detail 时保留）。 */
  readonly ruleTitleInEvidence: string | null;
  /** 折叠“依据”中保留的完整处理建议（当首屏省略重复建议时保留）。 */
  readonly resolutionInEvidence: string | null;
}

/** 获取定义种类的中文显示名。 */
export function getDefinitionKindLabel(kind: string): string {
  return DEFINITION_KIND_LABELS[kind] ?? kind;
}

/** 将问题定位转为易读的中文位置标签，不依赖旧属性序号。 */
export function formatHealthFindingLocation(finding: HealthFinding): string {
  return formatSpecificFieldLocation(finding) ?? fallbackKindLocation(finding.kind);
}

function fallbackKindLocation(kind: string): string {
  if (kind === 'objectType') {
    return '对象定义';
  }
  if (kind === 'linkType') {
    return '链接定义';
  }
  return getDefinitionKindLabel(kind);
}

/** 提取指向具体字段的可读位置；仅指向定义整体时返回 null。 */
function formatSpecificFieldLocation(finding: HealthFinding): string | null {
  const segments = parseHealthPointerSegments(finding.pointer);
  const fieldName = extractHealthPointerFieldName(finding.pointer);
  const isEmbeddedProperty =
    finding.kind === 'objectType' &&
    (finding.stableId !== finding.definitionId ||
      (segments[0] === 'properties' && segments.length >= 2));

  if (isEmbeddedProperty) {
    const label = PROPERTY_FIELD_LABELS[fieldName];
    return label ? `属性 · ${label}` : '属性';
  }

  if (finding.kind === 'objectType') {
    return OBJECT_FIELD_LABELS[fieldName] ?? null;
  }
  if (finding.kind === 'linkType') {
    return LINK_FIELD_LABELS[fieldName] ?? null;
  }
  if (
    finding.kind === 'interface' ||
    finding.kind === 'sharedProperty' ||
    finding.kind === 'valueType'
  ) {
    if (
      finding.kind === 'interface' &&
      (finding.stableId !== finding.definitionId || segments[0] === 'properties')
    ) {
      const label = REUSABLE_FIELD_LABELS[fieldName];
      return label && fieldName !== 'properties' ? `接口属性 · ${label}` : '接口属性';
    }
    return REUSABLE_FIELD_LABELS[fieldName] ?? null;
  }
  if (finding.kind === 'actionType') {
    return ACTION_FIELD_LABELS[fieldName] ?? null;
  }
  if (finding.kind === 'function') {
    return FUNCTION_FIELD_LABELS[fieldName] ?? null;
  }
  if (finding.kind === 'query') {
    if (segments[0] === 'columns') {
      const colName = segments[1]?.trim();
      return colName ? `列映射 · ${colName}` : '列映射';
    }
    if (segments[0] === 'view') {
      return 'Doris 视图';
    }
    if (segments[0] === 'request') {
      if (segments[1] === 'objectSet' && segments[2] === 'where') {
        return '等价读法 · 筛选条件';
      }
      if (segments[1] === 'groupBy') {
        return '等价读法 · 分组';
      }
      if (segments[1] === 'metrics') {
        return '等价读法 · 统计项';
      }
      if (segments[1] === 'select') {
        return '等价读法 · 读取列';
      }
      return '等价读法';
    }
    return QUERY_FIELD_LABELS[fieldName] ?? null;
  }
  return null;
}

/** 按结构化字段整理问题行展示：优先最具体的描述，保留真实影响与全表指标，减少重复套话。 */
export function buildFindingPresentation(finding: HealthFinding): FindingRowPresentation {
  const fieldLocation = formatSpecificFieldLocation(finding);
  const title = finding.title.trim();
  const detail = finding.detail?.trim() ?? '';
  const resolution = finding.resolution.trim();
  const isFullScan = finding.evidence.scope === 'full';
  const metrics = isFullScan ? formatEvidenceMetrics(finding.evidence) : [];

  const hasSpecificDetail = Boolean(detail && detail !== title);
  const primaryText = hasSpecificDetail ? detail : title;

  // 有具体 detail 的静态检查通常 detail 已点明待改项，将泛化分类标题与通用建议收纳到“依据”以保持行内紧凑；
  // 缺少 detail 或全表数据核验时直接展示影响、实测统计与处理方向。
  const showResolutionInline = Boolean(
    resolution && resolution !== primaryText && (!hasSpecificDetail || isFullScan),
  );
  const secondaryParts: string[] = [];
  if (metrics.length > 0) {
    secondaryParts.push(metrics.join(' · '));
  }
  if (showResolutionInline) {
    secondaryParts.push(resolution);
  }

  return {
    fieldLocation,
    primaryText,
    secondaryText: secondaryParts.length > 0 ? secondaryParts.join(' · ') : null,
    ruleTitleInEvidence: hasSpecificDetail && title ? title : null,
    resolutionInEvidence: !showResolutionInline && resolution ? resolution : null,
  };
}

/** 解析健康问题应跳往的真实页面路径与稳定查询参数；未开放的定义种类不伪造跳转。 */
export function resolveHealthFixRoute(finding: HealthFinding): HealthFixRouteTarget {
  if (!finding.definitionId) {
    return { supported: false, pathname: null, query: {} };
  }
  if (finding.kind === 'objectType') {
    return {
      supported: true,
      pathname: '/object-types',
      query: { select: finding.definitionId },
    };
  }
  if (finding.kind === 'linkType') {
    return {
      supported: true,
      pathname: '/link-types',
      query: { select: finding.definitionId },
    };
  }
  if (
    finding.kind === 'interface' ||
    finding.kind === 'sharedProperty' ||
    finding.kind === 'valueType'
  ) {
    return {
      supported: true,
      pathname: '/reusable',
      query: { kind: finding.kind, select: finding.definitionId },
    };
  }
  if (finding.kind === 'actionType') {
    return {
      supported: true,
      pathname: '/action-types',
      query: { select: finding.definitionId },
    };
  }
  if (finding.kind === 'function' || finding.kind === 'query') {
    return {
      supported: true,
      pathname: '/rules',
      query: { select: finding.definitionId },
    };
  }
  return { supported: false, pathname: null, query: {} };
}

/**
 * 综合评估当前健康报告状态：
 * - 没有 counts 时明确视为未查完，绝不补 0 或显示通过；
 * - 仅将 current=true 的最新排队/运行/失败/超时视为当前运行，旧修订的 latest.current=false 绝不冒充当前状态或拦截重查；
 * - current=false 或编辑返回后标记过时并禁止对旧证据暂缓。
 */
export function evaluateHealthReportState(
  report: HealthReport | undefined,
  options: {
    readonly isSpecificRun: boolean;
    readonly returnedAfterEdit: boolean;
    readonly trackingRun: CheckRun | null;
  },
): EvaluatedHealthStatus {
  const { isSpecificRun, returnedAfterEdit, trackingRun } = options;
  const run = report?.run ?? null;
  const latest = report?.latest ?? null;

  const isInProgress = (candidate: CheckRun | null, requireCurrent: boolean): boolean =>
    candidate !== null &&
    (!requireCurrent || candidate.current === true) &&
    (candidate.state === 'queued' || candidate.state === 'running');

  const isTerminalFailure = (candidate: CheckRun | null, requireCurrent: boolean): boolean =>
    candidate !== null &&
    (!requireCurrent || candidate.current === true) &&
    (candidate.state === 'failed' || candidate.state === 'timeout');

  let activeProgressRun: CheckRun | null = null;
  if (isSpecificRun) {
    if (isInProgress(run, false)) {
      activeProgressRun = run;
    }
  } else if (isInProgress(trackingRun, true)) {
    activeProgressRun = trackingRun;
  } else if (isInProgress(latest, true)) {
    activeProgressRun = latest;
  }

  let latestFailedRun: CheckRun | null = null;
  if (!activeProgressRun) {
    if (isSpecificRun) {
      if (isTerminalFailure(run, false)) {
        latestFailedRun = run;
      }
    } else if (isTerminalFailure(trackingRun, true)) {
      latestFailedRun = trackingRun;
    } else if (isTerminalFailure(latest, true)) {
      latestFailedRun = latest;
    }
  }

  const hasCompleteCounts = Boolean(report?.counts && run?.state === 'complete');
  const counts = hasCompleteCounts && report?.counts ? report.counts : null;
  const hasCurrentComplete = Boolean(hasCompleteCounts && run?.current === true);

  const runOutdated = run !== null && run.current === false;
  const latestOutdated = !isSpecificRun && !hasCurrentComplete && latest !== null && latest.current === false;
  const isStale = !isSpecificRun && (returnedAfterEdit || runOutdated || latestOutdated);

  const latestStaleRunId =
    !isSpecificRun && !run && latest && latest.state === 'complete' && latest.current === false
      ? latest.runId
      : null;

  const isCurrentComplete = Boolean(
    hasCompleteCounts && (isSpecificRun || (run?.current === true && !isStale)),
  );

  const needsInitialCheck =
    !isSpecificRun && !hasCompleteCounts && !activeProgressRun && !latestFailedRun && !isStale;

  const canManageSnooze =
    !isSpecificRun &&
    Boolean(
      run?.state === 'complete' &&
        run.current === true &&
        !returnedAfterEdit &&
        !activeProgressRun,
    );

  return {
    hasCompleteCounts,
    counts,
    isCurrentComplete,
    activeProgressRun,
    latestFailedRun,
    isStale,
    latestStaleRunId,
    needsInitialCheck,
    canManageSnooze,
  };
}

/** 格式化证据中的实际统计数字，仅展示服务端真实返回的字段，绝不用 0 替代缺失值。 */
export function formatEvidenceMetrics(evidence: FindingEvidence): string[] {
  const parts: string[] = [];
  if (typeof evidence.problems === 'number' && typeof evidence.denominator === 'number') {
    parts.push(
      `问题数 ${evidence.problems.toLocaleString('zh-CN')} / 分母 ${evidence.denominator.toLocaleString('zh-CN')}`,
    );
  } else {
    if (typeof evidence.problems === 'number') {
      parts.push(`问题数 ${evidence.problems.toLocaleString('zh-CN')}`);
    }
    if (typeof evidence.denominator === 'number') {
      parts.push(`有效分母 ${evidence.denominator.toLocaleString('zh-CN')}`);
    }
  }
  if (typeof evidence.rows === 'number') {
    parts.push(`总行数 ${evidence.rows.toLocaleString('zh-CN')}`);
  }
  return parts;
}

/** 格式化跨表匹配检查的对端表与快照列表，不输出裸 JSON。 */
export function formatTargetSnapshots(
  targetSnapshots: FindingEvidence['targetSnapshots'],
): string[] {
  if (!targetSnapshots) {
    return [];
  }
  return Object.entries(targetSnapshots)
    .filter(([tableKey, snap]) => Boolean(tableKey && snap))
    .map(([tableKey, snap]) => `${tableKey}：快照 ${snap}`);
}

/** 将 HTML datetime-local 值转换为带本地时区偏移的 RFC 3339 时间戳，供暂缓接口使用。 */
export function buildZonedUntilIso(
  localDateTimeValue: string,
  nowMs: number = Date.now(),
): { readonly iso: string | null; readonly error: string | null } {
  const trimmed = localDateTimeValue.trim();
  if (!trimmed) {
    return { iso: null, error: '请选择到期时间。' };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (!match) {
    return { iso: null, error: '到期时间格式无效。' };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? '0');
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  if (Number.isNaN(date.getTime())) {
    return { iso: null, error: '到期时间无效。' };
  }
  if (date.getTime() <= nowMs) {
    return { iso: null, error: '到期时间必须晚于当前时刻。' };
  }

  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMinutes = Math.abs(offsetMinutes);
  const offH = String(Math.floor(absMinutes / 60)).padStart(2, '0');
  const offM = String(absMinutes % 60).padStart(2, '0');
  const pad2 = (n: number): string => String(n).padStart(2, '0');

  const iso = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}${sign}${offH}:${offM}`;
  return { iso, error: null };
}

/** 生成默认 90 天后的 datetime-local 初始值，便于用户微调自定义到期时间。 */
export function formatDefaultCustomUntilInput(nowMs: number = Date.now()): string {
  const target = new Date(nowMs + 90 * 24 * 60 * 60 * 1000);
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}T${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
}
