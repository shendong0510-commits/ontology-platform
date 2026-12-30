// 发布核对与历史展示纯函数：将发布锁内核对项与 /definitions/{stableId}/... 指针转为业务中文。
import {
  formatDefinitionKindLabel,
  formatFieldPointerLabel,
} from './reviewFormatters';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VERIFICATION_CHECK_LABELS: Record<string, string> = {
  publisher: '发布人资格',
  author: '作者编辑资格',
  base: '发布版本核对',
  fingerprint: '检查输入指纹',
  dependencies: '数据与行动依赖',
  approvals: '审批有效性',
  names: '名称唯一性',
  references: '引用完整性',
  static: '静态规则检查',
  removal: '移除前置条件',
  consumers: '消费应用开放',
  actions: '行动写入数据',
  deprecation: '停用规范核对',
};

const BLOCKING_STEP_GUIDANCE: Record<string, string> = {
  consumers: '请先在对应消费应用中解除对该定义的开放后再重新尝试。',
  removal: '请确认停用期限已过（按业务时区，不含到期当日）且引用已解除，或先撤回移除申请。',
  actions: '该定义存在已落库的行动写入数据，不能直接移除。建议撤回移除申请并保持停用状态。',
  references: '仍有其他定义正在引用该项，请先解除相关引用后再移除。',
  deprecation: '请核对停用原因、停用期限及替代方案是否完整有效。',
  base: '单内定义已有新的线上发布，请重开并同步最新发布后再送审。',
  approvals: '审批范围或审批人资格已变更，请重开并重新送审。',
};

/** 将服务端返回的阻断步骤编码转为可行动的中文下一步建议。 */
export function formatBlockingStepGuidance(step: string | undefined): string | null {
  if (!step) {
    return null;
  }
  return BLOCKING_STEP_GUIDANCE[step.trim()] ?? null;
}

export interface VisibleResourceInfo {
  name: string;
  kind: string;
}

export interface FormattedPublishIssue {
  key: string;
  targetLabel: string;
  fieldLabel: string | null;
  reason: string;
}

/** 将发布核对键（verification.checks）转为面向业务人员的中文名称，不暴露英文内部名。 */
export function formatVerificationCheckLabel(checkKey: string): string {
  return VERIFICATION_CHECK_LABELS[checkKey.trim()] ?? '发布核对项';
}

/** 解析 URL 查询参数中的正整数发布号；0、负数或非数字一律返回 null，不把 0 当成发布记录。 */
export function parsePositiveReleaseParam(raw: string | null): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

function unescapePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

/**
 * 将发布失败返回的 fieldErrors（如 /definitions/{stableId}/properties/...）定位为可见资源名称、字段与原因。
 * 未在可见定义表中的标识绝不直接暴露原始 UUID。
 */
export function formatPublishFieldErrors(
  fieldErrors: ReadonlyArray<{ pointer: string; reason: string }>,
  resourceByStableId: ReadonlyMap<string, VisibleResourceInfo>,
): FormattedPublishIssue[] {
  return fieldErrors.map((entry, idx) => {
    const segments = entry.pointer
      .trim()
      .replace(/^\/+/, '')
      .split('/')
      .map(unescapePointerSegment)
      .filter((seg) => seg.length > 0);

    if (segments[0] === 'definitions' && segments.length >= 2) {
      const stableId = segments[1] ?? '';
      const matched = resourceByStableId.get(stableId);
      const restSegments = segments.slice(2);
      const restPointer = restSegments.length > 0 ? `/${restSegments.join('/')}` : '';
      const fieldLabel = restPointer ? formatFieldPointerLabel(restPointer) : null;

      if (matched) {
        const kindLabel = formatDefinitionKindLabel(matched.kind);
        const displayName = matched.name.trim() || kindLabel;
        return {
          key: `${entry.pointer}-${idx}`,
          targetLabel: `${kindLabel}「${displayName}」`,
          fieldLabel,
          reason: entry.reason,
        };
      }

      return {
        key: `${entry.pointer}-${idx}`,
        targetLabel: UUID_PATTERN.test(stableId) ? '受影响定义' : stableId || '受影响定义',
        fieldLabel,
        reason: entry.reason,
      };
    }

    const fallbackField = formatFieldPointerLabel(entry.pointer);
    return {
      key: `${entry.pointer}-${idx}`,
      targetLabel: fallbackField,
      fieldLabel: null,
      reason: entry.reason,
    };
  });
}
