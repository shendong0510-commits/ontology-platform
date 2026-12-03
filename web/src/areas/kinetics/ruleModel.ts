import type { ActionOperand } from '@/lib/api/actionsApi';

/** 属性赋值的取值来源。 */
export type OperandKind = 'parameter' | 'objectProperty' | 'actorId' | 'submittedAt' | 'literal';

export function operandKind(operand: ActionOperand): OperandKind {
  if ('parameter' in operand) return 'parameter';
  if ('objectProperty' in operand) return 'objectProperty';
  if ('context' in operand) return operand.context === 'submittedAt' ? 'submittedAt' : 'actorId';
  return 'literal';
}

export function startOperand(
  kind: OperandKind,
  initial: { parameter: string; source: string; property: string; literal: unknown },
): ActionOperand {
  switch (kind) {
    case 'parameter':
      return { parameter: initial.parameter };
    case 'objectProperty':
      return { objectProperty: { parameter: initial.source, property: initial.property } };
    case 'actorId':
    case 'submittedAt':
      return { context: kind };
    case 'literal':
      return { literal: initial.literal };
  }
}

/** 平台生成主键的默认前缀，取类型名里的大写字母，如 PurchaseOrder 得 PO-。 */
export function keyPrefix(apiName: string): string {
  return (apiName.match(/[A-Z]/g)?.join('') || 'ID') + '-';
}
