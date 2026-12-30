// 行动提交条件展示共享常量与状态整理：仅用于页面展示文案，不参与业务比较或校验。
import type { StatusTone } from '../ui';

export type ConditionCheckStatus = 'met' | 'failed' | 'not_applicable' | 'unknown';

export interface ConditionStatusMeta {
  readonly label: string;
  readonly tone: StatusTone;
}

/** 提交条件四态展示文案与色调；unknown 独立保留为“未判断”，不混入通过或失败。 */
export const CONDITION_STATUS_META: Readonly<Record<ConditionCheckStatus, ConditionStatusMeta>> = {
  met: { label: '已通过', tone: 'ok' },
  failed: { label: '未通过', tone: 'bad' },
  not_applicable: { label: '不适用', tone: 'idle' },
  unknown: { label: '未判断', tone: 'warn' },
};

/** 仅用于展示的比较符号与空值判词，不影响编辑表单选项及实际校验。 */
export const CONDITION_DISPLAY_OP_LABELS: Readonly<Record<string, string>> = {
  eq: '=',
  ne: '≠',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  in: '属于',
  isNull: '为空',
  notNull: '不为空',
};

export interface ResolvedConditionDisplay {
  readonly label: string;
  readonly status: ConditionStatusMeta;
  readonly detail?: string;
}

/** 整理单条提交条件的左侧说明、右侧状态与失败/未判断原因；无表达式时退回 1 开始序号，通过项绝不输出失败提示。 */
export function resolveConditionDisplay(
  check: {
    readonly status: ConditionCheckStatus;
    readonly message?: string;
    readonly reason?: string;
  },
  index: number,
  expression?: string,
): ResolvedConditionDisplay {
  const status = CONDITION_STATUS_META[check.status] ?? CONDITION_STATUS_META.unknown;
  const label = expression?.trim() || `条件 ${index + 1}`;
  const detail =
    check.status === 'failed'
      ? check.message?.trim() || check.reason?.trim() || undefined
      : check.status === 'unknown' || check.status === 'not_applicable'
        ? check.reason?.trim() || undefined
        : undefined;
  return { label, status, detail };
}
