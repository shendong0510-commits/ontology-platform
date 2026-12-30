// 字段定位与聚焦工具：供检查清单、分步弹窗与右侧抽屉共用的步骤解析和字段聚焦逻辑。

export type FocusTargetKind = 'step-dialog' | 'drawer';

export interface FieldLocator {
  targetKind: FocusTargetKind;
  targetId: string;
  stepId?: string;
  fieldName: string;
}

export interface StepReference {
  id: string;
}

/** 根据定位信息解析目标步骤下标；未指定或不存在时返回 null。 */
export function resolveStepIndexForLocator(
  steps: readonly StepReference[],
  locator: Pick<FieldLocator, 'stepId'> | null | undefined,
): number | null {
  if (!locator?.stepId) {
    return null;
  }
  const index = steps.findIndex((step) => step.id === locator.stepId);
  return index >= 0 ? index : null;
}

/** 转义属性选择器中的引号与反斜杠，避免字段名含特殊字符时查询失败。 */
function escapeAttrValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

/** 为字段定位生成匹配选择器，依次兼容 data-field 与表单控件 name 属性。 */
export function buildFieldSelector(fieldName: string): string {
  const escaped = escapeAttrValue(fieldName);
  return `[data-field="${escaped}"], [name="${escaped}"]`;
}

/** 判断元素自身是否可直接接收键盘焦点。 */
function isDirectlyFocusable(element: HTMLElement): boolean {
  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement ||
    element instanceof HTMLButtonElement
  ) {
    return !element.disabled;
  }
  const tabIndexAttr = element.getAttribute('tabindex');
  return tabIndexAttr !== null && Number.parseInt(tabIndexAttr, 10) >= 0;
}

/** 在指定容器内查找目标字段并落焦；找到并成功调用 focus 时返回 true，否则返回 false。 */
export function focusFieldInContainer(
  container: HTMLElement | null,
  fieldName: string,
): boolean {
  if (!container || !fieldName) {
    return false;
  }

  const selector = buildFieldSelector(fieldName);
  const matched = container.querySelector<HTMLElement>(selector);
  if (!matched) {
    return false;
  }

  const focusable = isDirectlyFocusable(matched)
    ? matched
    : matched.querySelector<HTMLElement>(
        'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );

  const target = focusable ?? matched;
  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ block: 'nearest' });
  }
  target.focus();
  return document.activeElement === target;
}
