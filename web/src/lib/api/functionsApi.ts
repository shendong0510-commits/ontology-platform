import { prefix, request } from './api';
import type { ReadContext } from './explorerApi';
import type { Resource } from '@/lib/model/types';
import type { ActionParameter, ObjectRef } from './actionsApi';
import { actionText, functionText } from '@/lib/text/uiText';

/** 函数定义、发布版本和运行结果的接口类型。 */
/** 结构化结果里的一列。 */
export interface ResultField {
  apiName: string;
  displayName: string;
  description: string;
  required: boolean;
  dataType: { base: string; array: boolean; objectType?: string };
  valueLabels?: Record<string, string> | null;
}
export type ValueType = { base: string; array: boolean; fields?: ResultField[] };
export interface RelationStep {
  linkType: string;
  side: string;
  targetType: string;
}
/** 取行输入：从一个对象或整类对象出发，沿关系取多行。 */
export interface RowsInput {
  op: 'rows';
  start: { objectType?: string; parameter?: string };
  path: RelationStep[];
  fields: string[];
  filters?: { property: string; op: string; value?: ExpressionNode; lower?: ExpressionNode; upper?: ExpressionNode }[];
  sort?: { property: string; direction: 'asc' | 'desc' }[];
  maxRows: number;
}
export type RelationMetric = 'count' | 'countValues' | 'countDistinct' | 'sum' | 'min' | 'max' | 'avg';
export type ExpressionNode =
  | RowsInput
  | {
      op: 'relationAggregate';
      path: RelationStep[];
      metric: { op: RelationMetric; property?: string };
      filter?: { property: string; op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte'; value: ExpressionNode };
    }
  | { op: 'literal'; base: string; value: unknown }
  | { op: 'parameter'; name: string }
  | { op: 'property'; name: string }
  | { op: 'add' | 'sub' | 'mul' | 'div' | 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'if'; args: ExpressionNode[] };
export interface FunctionRelease {
  signatureVersion: string;
  implementationVersion?: string;
  implementationState?: string;
  parameters?: ActionParameter[];
  returns?: ValueType;
  expression?: ExpressionNode;
}
export interface FunctionDefinition extends Resource {
  kind: 'functionSignature';
  signatureVersion: string;
  implementationVersion?: string;
  implementationState: 'expression' | 'registeredOnly' | string;
  parameters: ActionParameter[];
  returns: ValueType;
  expression?: ExpressionNode;
  /** 引用开发者在本机登记的可信实现，只存登记名、摘要与登记时固定的读取声明。 */
  trustedImplementation?: { id: string; digest: string; inputs?: Record<string, ExpressionNode> };
}
export interface TrustedImplementation {
  id: string;
  signatureVersion: string;
  implementationVersion: string;
  parameters: ActionParameter[];
  returns: ValueType;
  digest: string;
  inputs?: Record<string, ExpressionNode>;
}
/** 登记了但不能用的实现，附原因。 */
export interface RejectedImplementation {
  id: string;
  implementationVersion: string | null;
  reason: string;
}
/** 函数的历史版本也放在 releases 字段；与值类型的 releases 同名不同形，单独取出。 */
export function functionReleases(definition: FunctionDefinition): FunctionRelease[] {
  const releases = (definition as unknown as { releases?: unknown }).releases;
  return Array.isArray(releases) ? (releases as FunctionRelease[]) : [];
}
export function isFunction(resource?: Resource): resource is FunctionDefinition {
  return resource?.kind === 'functionSignature' && Array.isArray((resource as Partial<FunctionDefinition>).parameters);
}
/** 函数的对象参数，至多一个；从整类对象开始取数的函数没有。 */
export function objectParameter(definition: FunctionDefinition | FunctionRelease) {
  return definition.parameters?.find(param => param.dataType.base === 'objectRef');
}
/** 当前与历史中所有可运行的实现版本，最新在前。 */
export function runnableVersions(definition: FunctionDefinition) {
  const runnable = (state?: string) => state === 'expression' || state === 'trusted';
  const current =
    runnable(definition.implementationState) && definition.implementationVersion
      ? [{ ...definition, implementationVersion: definition.implementationVersion }]
      : [];
  const older = functionReleases(definition).filter(
    release => release.implementationVersion && runnable(release.implementationState ?? 'expression'),
  );
  const seen = new Set<string>();
  return [...current, ...older].filter(release => {
    const key = release.implementationVersion!;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface AggregateRead {
  kind?: undefined;
  path: RelationStep[];
  metric: { op: RelationMetric; property?: string; valueType?: string };
  filter?: { property: string; op: string; value: unknown } | null;
  relatedCount: number;
  matchedCount: number;
  result: unknown;
  objects: { objectRef: ObjectRef; matched: boolean; properties: Record<string, unknown> }[];
  sourceState?: { state: string };
}
/** 取行的依据：只留范围、行数和摘要，不逐行列出。 */
export interface RowsRead {
  kind: 'rows';
  input: string;
  start: { objectType?: string; parameter?: string };
  path: RelationStep[];
  objectTypes: string[];
  fields: string[];
  filters: Record<string, unknown>[];
  sort: { property: string; direction: string }[];
  maxRows: number;
  rowCount: number;
  primaryKeyDigest: string;
  rowsDigest: string;
}
export type RelationRead = AggregateRead | RowsRead;
export const isRowsRead = (read: RelationRead): read is RowsRead => read.kind === 'rows';
export interface FunctionRun {
  result: unknown;
  relationReads?: RelationRead[];
  returns: ValueType;
  inputs: { parameters: Record<string, unknown>; properties: Record<string, unknown> };
  objectRef?: ObjectRef & { href?: string };
  implementation: {
    apiName: string;
    signatureVersion: string;
    implementationVersion: string;
    digest: string;
    trustedImplementation?: { id: string; digest: string };
  };
  sourceState?: { state: string };
  readContext?: ReadContext;
}

export async function trustedImplementations(profile: string, token: string, signal?: AbortSignal) {
  return (
    await request<{ items: TrustedImplementation[]; rejected?: RejectedImplementation[]; total: number }>(
      `${prefix(profile)}/functions/trusted-implementations`,
      token,
      'GET',
      undefined,
      signal,
    )
  ).data;
}

export const metricLabels: Record<string, string> = {
  count: '计数',
  countValues: '非空计数',
  countDistinct: '去重计数',
  sum: '求和',
  min: '最小值',
  max: '最大值',
  avg: '平均值',
};

export async function runFunction(
  profile: string,
  token: string,
  apiName: string,
  implementationVersion: string,
  parameters: Record<string, unknown>,
) {
  const response = await request<FunctionRun>(
    `${prefix(profile)}/functions/${encodeURIComponent(apiName)}/run`,
    token,
    'POST',
    { implementationVersion, parameters },
  );
  return { ...response.data, readContext: response.data.readContext ?? response.readContext };
}

/** 把表达式树写成一行可读公式，供定义详情和运行结果引用。 */
export function formatExpression(
  node: ExpressionNode | undefined,
  label: (kind: 'parameter' | 'property', name: string) => string,
  relation?: (path: RelationStep[], property?: string) => string,
): string {
  if (!node) return '—';
  const symbols: Record<string, string> = {
    add: '+',
    sub: '−',
    mul: '×',
    div: '÷',
    eq: '=',
    ne: '≠',
    lt: '<',
    lte: '≤',
    gt: '>',
    gte: '≥',
  };
  switch (node.op) {
    case 'relationAggregate': {
      const target = relation
        ? relation(node.path, node.metric.property)
        : [...node.path.map(step => step.side), ...(node.metric.property ? [node.metric.property] : [])].join('.');
      const filter = node.filter
        ? ` 且 ${relation ? relation(node.path, node.filter.property).split(' · ').at(-1) : node.filter.property} ${symbols[node.filter.op] ?? node.filter.op} ${formatExpression(node.filter.value, label, relation)}`
        : '';
      return `${metricLabels[node.metric.op] ?? node.metric.op}(${target}${filter})`;
    }
    case 'rows':
      return formatRows(node, label, relation);
    case 'literal':
      return typeof node.value === 'string'
        ? node.base === 'string'
          ? `“${node.value}”`
          : node.value
        : JSON.stringify(node.value);
    case 'parameter':
      return label('parameter', node.name);
    case 'property':
      return label('property', node.name);
    case 'if':
      return `如果 ${formatExpression(node.args[0], label)} 则 ${formatExpression(node.args[1], label)} 否则 ${formatExpression(node.args[2], label)}`;
    default:
      return `(${formatExpression(node.args[0], label)} ${symbols[node.op] ?? node.op} ${formatExpression(node.args[1], label)})`;
  }
}

function formatRows(
  node: RowsInput,
  label: Parameters<typeof formatExpression>[1],
  relation: Parameters<typeof formatExpression>[2],
): string {
  const symbols: Record<string, string> = { eq: '=', ne: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥' };
  const value = (item?: ExpressionNode) => formatExpression(item, label, relation);
  const start = node.start.parameter ? label('parameter', node.start.parameter) : (node.start.objectType ?? '');
  const path = node.path.length
    ? ' · ' + (relation ? relation(node.path) : node.path.map(step => step.side).join('.'))
    : '';
  const filters = (node.filters ?? []).map(filter =>
    filter.op === 'between'
      ? `${filter.property} 在 ${value(filter.lower)} 到 ${value(filter.upper)} 之间`
      : filter.op === 'isNull'
        ? `${filter.property} 为空`
        : `${filter.property} ${symbols[filter.op] ?? filter.op} ${value(filter.value)}`,
  );
  return [
    `取 ${start}${path} 的 ${node.fields.join('、')}`,
    ...filters,
    ...(node.sort?.length
      ? ['按 ' + node.sort.map(item => item.property + (item.direction === 'desc' ? ' 降序' : '')).join('、')]
      : []),
    `最多 ${node.maxRows} 行`,
  ].join('，');
}

/** 返回类型的短说法，清单写列数，单值写类型名。 */
export function returnsLabel(returns: ValueType): string {
  if (returns.base !== 'struct')
    return (actionText.parameterTypes[returns.base] ?? returns.base) + (returns.array ? '[]' : '');
  return returns.array
    ? functionText.table(returns.fields?.length ?? 0)
    : functionText.record(returns.fields?.length ?? 0);
}

/** 取值依据里的一个值。 */
export function showValue(value: unknown) {
  return value === null || value === undefined
    ? functionText.empty
    : typeof value === 'string'
      ? value
      : JSON.stringify(value);
}
