import { common } from '@/lib/model/model';
import type { ActionTypeDefinition } from '@/lib/api/actionsApi';
import type { FunctionDefinition } from '@/lib/api/functionsApi';

/** 新建行动类型、函数时的空白定义。 */
export function newActionType(): ActionTypeDefinition {
  return {
    ...common('actionType'),
    kind: 'actionType',
    parameters: [],
    rules: [],
    submissionCriteria: { all: [] },
  } as ActionTypeDefinition;
}
export function newFunction(): FunctionDefinition {
  return {
    ...common('functionSignature'),
    kind: 'functionSignature',
    signatureVersion: '1.0.0',
    implementationVersion: '1.0.0',
    implementationState: 'expression',
    parameters: [{ apiName: 'object', required: true, dataType: { base: 'objectRef', array: false, objectType: '' } }],
    returns: { base: 'double', array: false },
    expression: undefined,
  } as FunctionDefinition;
}

export const valueBases = ['string', 'boolean', 'integer', 'double', 'decimal', 'date', 'timestamp'];
export const lowerName = /^[a-z][A-Za-z0-9]{0,99}$/;

export function withoutKey<T extends object>(value: T | undefined, key: keyof T): T {
  const next = { ...(value ?? {}) } as T;
  delete next[key];
  return next;
}
export function literalFor(base: string, raw: string): unknown {
  if (base === 'integer' && /^-?\d+$/.test(raw)) return Number(raw);
  if (base === 'double' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  if (base === 'boolean') return raw === 'true' || raw === '是';
  return raw; // decimal 与其他类型按文本保存
}
