// 停用信息、业务时区到期判定与移除前置校验纯函数。
import type {
  DefinitionStatus,
  Deprecation,
} from '../../../shared/api/definitions';
import { isValidIanaTimezone } from '../../../shared/timezone';

export interface BusinessTodayInfo {
  readonly today: string;
  readonly timezone: string;
  readonly usedFallback: boolean;
}

export interface DeprecationDeadlineCheck {
  readonly valid: boolean;
  readonly passed: boolean;
  readonly today: string;
  readonly timezone: string;
  readonly nextEligibleDate: string | null;
}

export interface DeprecationValidationInput {
  readonly reason: string;
  readonly deadline: string;
  readonly replacementMode: 'target' | 'none' | null;
  readonly replacedBy: string;
  readonly noReplacementReason: string;
}

export interface DeprecationValidationResult {
  readonly valid: boolean;
  readonly reasonError: string | null;
  readonly deadlineError: string | null;
  readonly replacementError: string | null;
  readonly deprecation: Deprecation | null;
}

export interface RemovalEligibilityInput {
  readonly isPublished: boolean;
  readonly publishedStatus: DefinitionStatus | null;
  readonly publishedDeprecation?: Deprecation;
  readonly businessTimezone: string | null | undefined;
  readonly targetKind: 'objectType' | 'property';
}

export interface RemovalEligibilityResult {
  readonly eligible: boolean;
  readonly reason: string | null;
  readonly needsDeprecationFirst: boolean;
  readonly waitingForDeadline: boolean;
  readonly deadline: string | null;
  readonly today: string;
  readonly timezone: string;
}

/** 规格 1.7 固定提示：停用对象类型时必须展示且不随是否存在无权查看的链接变化。 */
export const OBJECT_DEPRECATION_LINK_CONSEQUENCE =
  '以它为一端的链接会一起停用，你看不到的由审批人处理';

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 深拷贝停用信息，省略空替代字段。 */
export function cloneDeprecation(deprecation: Deprecation | undefined): Deprecation | undefined {
  if (!deprecation) {
    return undefined;
  }
  const replacedBy = deprecation.replacedBy?.trim();
  const noReplacementReason = deprecation.noReplacementReason?.trim();
  return {
    reason: deprecation.reason,
    deadline: deprecation.deadline,
    ...(replacedBy ? { replacedBy } : {}),
    ...(noReplacementReason ? { noReplacementReason } : {}),
  };
}

/**
 * 判定停用项的替代项是否因读取人无权查看而被服务端省略。
 * 服务端读取时仅保留 { reason, deadline } 且同时不含 replacedBy 与 noReplacementReason。
 */
export function isReplacementHidden(
  status: DefinitionStatus | undefined,
  deprecation: Deprecation | undefined,
): boolean {
  if (status !== 'deprecated' || !deprecation) {
    return false;
  }
  return !deprecation.replacedBy?.trim() && !deprecation.noReplacementReason?.trim();
}

export interface HiddenReplacementBlocker {
  readonly hasHiddenReplacement: boolean;
  readonly hasHiddenObjectReplacement: boolean;
  readonly hiddenPropertyRowKeys: readonly string[];
  readonly hiddenPropertyNames: readonly string[];
}

/** 扫描对象与全部属性草稿，识别因当前用户无权查看替代项而省略 replacedBy 的停用项。 */
export function findHiddenReplacementBlockers(draft: {
  readonly status?: DefinitionStatus;
  readonly deprecation?: Deprecation;
  readonly properties: ReadonlyArray<{
    readonly rowKey: string;
    readonly name: string;
    readonly apiName: string;
    readonly status?: DefinitionStatus;
    readonly deprecation?: Deprecation;
  }>;
}): HiddenReplacementBlocker {
  const hasHiddenObjectReplacement = isReplacementHidden(draft.status, draft.deprecation);
  const hiddenPropertyRowKeys: string[] = [];
  const hiddenPropertyNames: string[] = [];
  for (const prop of draft.properties) {
    if (isReplacementHidden(prop.status, prop.deprecation)) {
      hiddenPropertyRowKeys.push(prop.rowKey);
      hiddenPropertyNames.push(prop.name.trim() || prop.apiName.trim() || '未命名属性');
    }
  }
  return {
    hasHiddenReplacement: hasHiddenObjectReplacement || hiddenPropertyRowKeys.length > 0,
    hasHiddenObjectReplacement,
    hiddenPropertyRowKeys,
    hiddenPropertyNames,
  };
}

/** 严格校验 YYYY-MM-DD 格式及真实日历日期（拒绝 2026-02-30 等无效日期）。 */
export function isValidCalendarDate(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const match = DATE_PATTERN.exec(raw.trim());
  if (!match) {
    return false;
  }
  const year = Number.parseInt(match[1] ?? '', 10);
  const month = Number.parseInt(match[2] ?? '', 10);
  const day = Number.parseInt(match[3] ?? '', 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

/** 计算给定合法 YYYY-MM-DD 日期的次日日期字符串，用于说明可移除的最早日期。 */
export function getNextCalendarDate(raw: string | undefined): string | null {
  if (!raw || !isValidCalendarDate(raw)) {
    return null;
  }
  const match = DATE_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }
  const year = Number.parseInt(match[1] ?? '', 10);
  const month = Number.parseInt(match[2] ?? '', 10);
  const day = Number.parseInt(match[3] ?? '', 10);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const y = String(next.getUTCFullYear()).padStart(4, '0');
  const m = String(next.getUTCMonth() + 1).padStart(2, '0');
  const d = String(next.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 按租户业务时区获取当前自然日（YYYY-MM-DD）；缺失或非法时回退 UTC。 */
export function getTodayInBusinessTimezone(
  businessTimezone: string | null | undefined,
  now: Date = new Date(),
): BusinessTodayInfo {
  const candidate = businessTimezone?.trim() ?? '';
  const validTz = candidate && isValidIanaTimezone(candidate);
  const timezone = validTz ? candidate : 'UTC';
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value ?? '1970';
  const month = parts.find((part) => part.type === 'month')?.value ?? '01';
  const day = parts.find((part) => part.type === 'day')?.value ?? '01';
  return {
    today: `${year}-${month}-${day}`,
    timezone,
    usedFallback: !validTz,
  };
}

/** 按业务时区判定停用期限是否已严格过去（today > deadline，到期当日不含在内）。 */
export function checkDeprecationDeadlinePassed(
  deadline: string | undefined,
  businessTimezone: string | null | undefined,
  now: Date = new Date(),
): DeprecationDeadlineCheck {
  const { today, timezone } = getTodayInBusinessTimezone(businessTimezone, now);
  const trimmed = deadline?.trim() ?? '';
  if (!isValidCalendarDate(trimmed)) {
    return {
      valid: false,
      passed: false,
      today,
      timezone,
      nextEligibleDate: null,
    };
  }
  return {
    valid: true,
    passed: today > trimmed,
    today,
    timezone,
    nextEligibleDate: getNextCalendarDate(trimmed),
  };
}

/** 校验停用弹窗的表单输入并生成符合契约的 Deprecation 对象。 */
export function validateDeprecationForm(
  input: DeprecationValidationInput,
): DeprecationValidationResult {
  const reason = input.reason.trim();
  const deadline = input.deadline.trim();
  const replacedBy = input.replacedBy.trim();
  const noReplacementReason = input.noReplacementReason.trim();

  const reasonError = reason ? null : '请填写停用原因。';
  const deadlineError = !deadline
    ? '请选择停用期限。'
    : !isValidCalendarDate(deadline)
      ? '请填写有效的日期（YYYY-MM-DD）。'
      : null;

  let replacementError: string | null = null;
  if (input.replacementMode === 'target') {
    if (!replacedBy) {
      replacementError = '请选择一个可用的同类替代项。';
    }
  } else if (input.replacementMode === 'none') {
    if (!noReplacementReason) {
      replacementError = '请说明无替代项的理由。';
    }
  } else {
    replacementError = '请选择替代项，或选择无替代项并填写理由。';
  }

  if (reasonError || deadlineError || replacementError) {
    return {
      valid: false,
      reasonError,
      deadlineError,
      replacementError,
      deprecation: null,
    };
  }

  const deprecation: Deprecation =
    input.replacementMode === 'target'
      ? { reason, deadline, replacedBy }
      : { reason, deadline, noReplacementReason };

  return {
    valid: true,
    reasonError: null,
    deadlineError: null,
    replacementError: null,
    deprecation,
  };
}

/**
 * 依据已发布基线状态与租户业务时区校验是否允许发起移除：
 * - 已发布试用项可直接移除（实际引用与数据占用仍由服务端送审与发布复核）；
 * - 已发布正式项禁止直接移除，必须先停用并发布；
 * - 已发布停用项必须严格过停用期限（次日及之后，到期当日不可移除）。
 */
export function evaluateRemovalEligibility(
  input: RemovalEligibilityInput,
  now: Date = new Date(),
): RemovalEligibilityResult {
  const { today, timezone } = getTodayInBusinessTimezone(input.businessTimezone, now);
  const kindLabel = input.targetKind === 'objectType' ? '对象类型' : '属性';

  if (!input.isPublished) {
    return {
      eligible: true,
      reason: null,
      needsDeprecationFirst: false,
      waitingForDeadline: false,
      deadline: null,
      today,
      timezone,
    };
  }

  if (input.publishedStatus === 'trial') {
    return {
      eligible: true,
      reason: null,
      needsDeprecationFirst: false,
      waitingForDeadline: false,
      deadline: null,
      today,
      timezone,
    };
  }

  if (input.publishedStatus === 'active' || input.publishedStatus === null) {
    return {
      eligible: false,
      reason: `正式状态的${kindLabel}不能直接移除，请先停用并发布。`,
      needsDeprecationFirst: true,
      waitingForDeadline: false,
      deadline: null,
      today,
      timezone,
    };
  }

  const publishedDeadline = input.publishedDeprecation?.deadline?.trim() ?? '';
  const deadlineCheck = checkDeprecationDeadlinePassed(
    publishedDeadline,
    input.businessTimezone,
    now,
  );

  if (!deadlineCheck.valid) {
    return {
      eligible: false,
      reason: `缺少有效停用期限，暂无法确认是否已到期。`,
      needsDeprecationFirst: false,
      waitingForDeadline: true,
      deadline: null,
      today,
      timezone,
    };
  }

  if (!deadlineCheck.passed) {
    const earliest = deadlineCheck.nextEligibleDate ?? publishedDeadline;
    return {
      eligible: false,
      reason: `停用期限为 ${publishedDeadline}（${timezone}），最早可在 ${earliest} 申请移除。`,
      needsDeprecationFirst: false,
      waitingForDeadline: true,
      deadline: publishedDeadline,
      today,
      timezone,
    };
  }

  return {
    eligible: true,
    reason: null,
    needsDeprecationFirst: false,
    waitingForDeadline: false,
    deadline: publishedDeadline,
    today,
    timezone,
  };
}

/** 构造停用信息用于 412 冲突对比或签名的可读文本，不暴露内部 UUID。 */
export function formatDeprecationSummaryForDiff(
  status: DefinitionStatus | undefined,
  deprecation: Deprecation | undefined,
  resolveReplacementName?: (id: string) => string | null,
): string {
  if (status !== 'deprecated' || !deprecation) {
    return '未停用';
  }
  const parts: string[] = [];
  if (deprecation.deadline) {
    parts.push(`期限 ${deprecation.deadline}`);
  }
  if (deprecation.reason) {
    parts.push(`原因：${deprecation.reason}`);
  }
  if (deprecation.replacedBy) {
    const resolved = resolveReplacementName?.(deprecation.replacedBy);
    parts.push(resolved ? `替代项：${resolved}` : '替代项：已指定替代项');
  } else if (deprecation.noReplacementReason) {
    parts.push(`无替代理由：${deprecation.noReplacementReason}`);
  } else {
    parts.push('替代项：当前无权查看');
  }
  return parts.join('；') || '已停用';
}
