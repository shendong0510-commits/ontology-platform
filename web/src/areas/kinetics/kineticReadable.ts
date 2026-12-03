import { describeOperand, type ActionOperand, type ActionParameter } from '@/lib/api/actionsApi';
import { resourceLabel } from '@/lib/text/displayLabels';
import { codeOption } from '@/lib/text/valueLabels';
import { formatExpression, type ExpressionNode, type RowsInput } from '@/lib/api/functionsApi';
import type { Resource } from '@/lib/model/types';
import { actionText, derivedText, functionText } from '@/lib/text/uiText';

/**
 * 审阅差异里把行动、函数的结构化字段说成人话：参数、规则、提交条件、公式、可信实现的读取声明。
 * 认不出的形状返回 undefined，由调用方照旧显示原值，不猜。
 */
/** 把参数、链接、函数的 API 名换成显示名；没给时原样显示 API 名。 */
export interface KineticLabels {
  parameter?: (name: string) => string;
  link?: (apiName: string) => string;
  func?: (apiName: string) => string;
}

export function readableKinetic(path: string, value: unknown, labels: KineticLabels = {}): string[] | undefined {
  if (value === null || value === undefined) return undefined;
  // 认不出的形状一律交回原值显示；这里只做说明，不能让审阅页因此出错。
  try {
    return describe(path, value, labels);
  } catch {
    return undefined;
  }
}

function describe(path: string, value: unknown, labels: KineticLabels): string[] | undefined {
  if (path === '/parameters' && Array.isArray(value))
    return value.map(param => parameterLine(param as ActionParameter));
  if (path === '/rules' && Array.isArray(value))
    return value.map(rule => ruleLine(rule as Record<string, unknown>, labels));
  if (path === '/submissionCriteria/all' && Array.isArray(value))
    return value.map(condition => {
      const c = condition as { op: string; left: ActionOperand; right: ActionOperand; failureMessage?: string };
      return `${operand(c.left, labels)} ${actionText.operators[c.op] ?? c.op} ${operand(c.right, labels)}${c.failureMessage ? `（不满足时：${c.failureMessage}）` : ''}`;
    });
  if (path === '/expression' && typeof value === 'object')
    return [formatExpression(value as ExpressionNode, (_kind, name) => name)];
  if (path.endsWith('trustedImplementation/inputs') && typeof value === 'object' && !Array.isArray(value))
    return Object.entries(value as Record<string, ExpressionNode>).map(
      ([name, node]) => `${name} = ${formatExpression(node, (_kind, ref) => ref)}`,
    );
  // 派生属性的输入绑定——对象参数固定当前对象，标量取同对象属性或常量。
  if (path.endsWith('/derived/inputs') && typeof value === 'object' && !Array.isArray(value))
    return Object.entries(value as Record<string, Record<string, unknown>>).map(
      ([name, input]) =>
        `${name} = ${'object' in input ? derivedText.fixedObject : 'property' in input ? `${derivedText.fromProperty} ${String(input.property)}` : `${derivedText.fromLiteral} ${JSON.stringify(input.literal)}`}`,
    );
  return undefined;
}

/** 这些路径下的值是一棵整体，审阅时不要再按子键拆开。 */
export function keepWhole(path: string) {
  return path === '/expression' || path.endsWith('trustedImplementation/inputs') || path.endsWith('/derived/inputs');
}

function parameterLine(param: ActionParameter) {
  const type =
    param.dataType.base === 'objectRef'
      ? `${actionText.parameterTypes.objectRef}（${param.dataType.objectType}）`
      : `${actionText.parameterTypes[param.dataType.base] ?? param.dataType.base}${param.dataType.array ? '[]' : ''}`;
  const parts = [
    `${param.displayName || param.apiName}（${param.apiName}）`,
    type,
    param.required ? actionText.required : actionText.optional,
  ];
  if (param.defaultValue) parts.push(actionText.defaultValue(JSON.stringify(param.defaultValue.literal)));
  if (param.validation?.allowedValues?.length)
    parts.push(
      actionText.constraint.allowed(
        param.validation.allowedValues.map(code => codeOption(code, param.valueLabels).label).join('、'),
      ),
    );
  if (param.validation?.minimum !== undefined) parts.push(`≥ ${param.validation.minimum}`);
  if (param.validation?.maximum !== undefined) parts.push(`≤ ${param.validation.maximum}`);
  return parts.join(' · ');
}

function ruleLine(rule: Record<string, unknown>, labels: KineticLabels) {
  const kind = actionText.ruleKinds[String(rule.kind)] ?? String(rule.kind);
  const param = (name: unknown) => (labels.parameter ? labels.parameter(String(name)) : String(name));
  const link = (name: unknown) => (labels.link ? labels.link(String(name)) : String(name));
  if (
    (rule.kind === 'modifyObject' || rule.kind === 'createObject') &&
    (rule.set === undefined || typeof rule.set === 'object')
  ) {
    const assignments = Object.entries((rule.set ?? {}) as Record<string, ActionOperand>)
      .map(([prop, value]) => `${prop} ← ${operand(value, labels)}`)
      .join('，');
    const key = (rule.generatedPrimaryKey as { prefix?: string } | undefined)?.prefix;
    return `${kind} ${param(rule.targetParameter)}${key ? `（${actionText.generatedKey(key)}）` : ''}${assignments ? `：${assignments}` : ''}`;
  }
  if (rule.kind === 'deleteObject') return `${kind} ${param(rule.targetParameter)}`;
  if (rule.kind === 'setForeignKey')
    return `${kind} ${link(rule.linkType)}：${param(rule.ownerParameter)} → ${rule.targetParameter === null ? actionText.clearTarget : param(rule.targetParameter)}`;
  if (rule.kind === 'addLink' || rule.kind === 'removeLink')
    return `${kind} ${link(rule.linkType)}：${param(rule.sourceParameter)} ↔ ${param(rule.targetParameter)}`;
  if (rule.kind === 'function') {
    const args = Object.entries((rule.arguments ?? {}) as Record<string, string>)
      .map(([fnParam, actionParam]) => `${fnParam}=${param(actionParam)}`)
      .join('，');
    const mapping =
      rule.booleanValues && typeof rule.booleanValues === 'object'
        ? `（${actionText.booleanValues(JSON.stringify((rule.booleanValues as { onTrue: unknown }).onTrue), JSON.stringify((rule.booleanValues as { onFalse: unknown }).onFalse))}）`
        : '';
    const fn = labels.func ? labels.func(String(rule.function)) : String(rule.function);
    return `${kind} ${fn} ${String(rule.implementationVersion)}（${args}）→ ${param(rule.targetParameter)}.${String(rule.property)}${mapping}`;
  }
  return `${String(rule.kind)} ${JSON.stringify(Object.fromEntries(Object.entries(rule).filter(([key]) => key !== 'kind')))}`;
}

function operand(value: ActionOperand, labels: KineticLabels) {
  const param = (name: string) => (labels.parameter ? labels.parameter(name) : name);
  return describeOperand(value, {
    parameter: name => actionText.fromParameter(param(name)),
    property: (name, prop) => actionText.ofObject(param(name), prop),
    context: actionText.operandContext,
  });
}

/** 取行输入。 */
export const isRows = (node: ExpressionNode): node is RowsInput => node.op === 'rows';

/** 一行话说清读哪些对象类型。 */
export function readsSummary(inputs: Record<string, ExpressionNode>, all: Resource[]) {
  const names = [
    ...new Set(
      Object.values(inputs)
        .filter(isRows)
        .map(node => node.path.at(-1)?.targetType ?? node.start.objectType ?? ''),
    ),
  ].filter(Boolean);
  const label = (name: string) => {
    const type = all.find(doc => doc.kind === 'objectType' && doc.apiName === name);
    return type ? resourceLabel(type) : name;
  };
  return names.length ? functionText.reads.summary(names.length, names.map(label).join('、')) : '';
}
