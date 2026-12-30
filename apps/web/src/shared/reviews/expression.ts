import type { FunctionCase, FunctionInput } from '../api/rules';

type ExpressionInputs = Readonly<Record<string, Pick<FunctionInput, 'label'>>>;

const ROUNDING_LABELS: Record<string, string> = {
  floor: '向下取整',
  truncate: '向零取整',
  half_up: '四舍五入',
};

/** 将表达式节点格式化为紧凑可读的中文表达式摘要（用于可展开技术详情）。 */
export function formatExpressionNode(
  node: Record<string, unknown> | undefined,
  inputs?: ExpressionInputs,
  onUnknown?: () => void,
): string {
  if (!node || typeof node !== 'object') {
    onUnknown?.();
    return '—';
  }
  if (typeof node.field === 'string') {
    return inputs?.[node.field]?.label ?? node.field;
  }
  if ('constant' in node) {
    const measure = node.measure as { unit?: string } | undefined;
    const rawVal =
      typeof node.constant === 'boolean'
        ? node.constant
          ? '是'
          : '否'
        : String(node.constant ?? '');
    return measure?.unit ? `${rawVal} ${measure.unit}` : rawVal;
  }
  const op = typeof node.op === 'string' ? node.op : '';
  const left = node.left as Record<string, unknown> | undefined;
  const right = node.right as Record<string, unknown> | undefined;
  if (op === 'add') {
    return `(${formatExpressionNode(left, inputs, onUnknown)} + ${formatExpressionNode(right, inputs, onUnknown)})`;
  }
  if (op === 'subtract') {
    return `(${formatExpressionNode(left, inputs, onUnknown)} − ${formatExpressionNode(right, inputs, onUnknown)})`;
  }
  if (op === 'lt') {
    return `${formatExpressionNode(left, inputs, onUnknown)} < ${formatExpressionNode(right, inputs, onUnknown)}`;
  }
  if (op === 'le') {
    return `${formatExpressionNode(left, inputs, onUnknown)} ≤ ${formatExpressionNode(right, inputs, onUnknown)}`;
  }
  if (op === 'eq') {
    return `${formatExpressionNode(left, inputs, onUnknown)} = ${formatExpressionNode(right, inputs, onUnknown)}`;
  }
  if (op === 'and') {
    return `${formatExpressionNode(left, inputs, onUnknown)} 且 ${formatExpressionNode(right, inputs, onUnknown)}`;
  }
  if (op === 'or') {
    return `${formatExpressionNode(left, inputs, onUnknown)} 或 ${formatExpressionNode(right, inputs, onUnknown)}`;
  }
  if (op === 'if') {
    const whenText = formatExpressionNode(node.when as Record<string, unknown> | undefined, inputs, onUnknown);
    const thenText = formatExpressionNode(node.then as Record<string, unknown> | undefined, inputs, onUnknown);
    const otherwiseText = formatExpressionNode(
      node.otherwise as Record<string, unknown> | undefined,
      inputs,
      onUnknown,
    );
    return `若 ${whenText} 则 ${thenText} 否则 ${otherwiseText}`;
  }
  if (op === 'within') {
    const v = formatExpressionNode(node.value as Record<string, unknown> | undefined, inputs, onUnknown);
    const s = formatExpressionNode(node.start as Record<string, unknown> | undefined, inputs, onUnknown);
    const e = formatExpressionNode(node.endExclusive as Record<string, unknown> | undefined, inputs, onUnknown);
    return `${v} ∈ [${s}, ${e})`;
  }
  if (op === 'elapsed') {
    const fromText = formatExpressionNode(node.from as Record<string, unknown> | undefined, inputs, onUnknown);
    const toText = formatExpressionNode(node.to as Record<string, unknown> | undefined, inputs, onUnknown);
    const rounding =
      typeof node.rounding === 'string' ? (ROUNDING_LABELS[node.rounding] ?? node.rounding) : '';
    return rounding
      ? `时间差(${fromText} → ${toText}，${rounding})`
      : `时间差(${fromText} → ${toText})`;
  }
  onUnknown?.();
  return '表达式';
}

export function formatExpressionCasesSummary(
  cases: readonly FunctionCase[] | undefined,
  inputs?: ExpressionInputs,
): string {
  if (!cases || cases.length === 0) {
    return '无';
  }
  return cases
    .map((item, idx) => {
      const valText = formatExpressionNode(item.value, inputs);
      if (!item.when) {
        return `${idx + 1}. 兜底：${valText}`;
      }
      return `${idx + 1}. 当 ${formatExpressionNode(item.when, inputs)} 时：${valText}`;
    })
    .join('；');
}
