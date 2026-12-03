import type { ExpressionNode, RelationMetric, RelationStep } from '@/lib/api/functionsApi';

/**
 * 函数公式的文本形式与表达式树互转。语法只覆盖后端受限表达式：
 * 数字、"文本"、true/false、属性或参数的 API 名、+ - * /、比较 = != < <= > >=、if(条件, 真值, 假值)、括号。
 * 名称先按参数解析，再按对象属性解析；都不是就报出位置，不猜。
 * 关系聚合：sum(orders.orderedQuantity where status = "open")、count(orders)，最多两跳；
 * 路径里的名字是从起点类型出发的链接侧名，最后一段是终点类型的属性（count 可省略属性）。
 */
export interface FormulaScope {
  parameters: string[];
  properties: string[];
  rootType?: string;
  resolveSide?: (fromType: string, side: string) => RelationStep | undefined;
  propertiesOf?: (type: string) => string[];
}
const metrics: RelationMetric[] = ['count', 'countValues', 'countDistinct', 'sum', 'min', 'max', 'avg'];
export class FormulaError extends Error {
  constructor(
    message: string,
    public position: number,
  ) {
    super(message);
  }
}

type Token = { kind: 'number' | 'string' | 'name' | 'op' | 'punct'; value: string; at: number };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const start = i;
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      while (i < source.length && /[0-9.]/.test(source[i])) i++;
      tokens.push({ kind: 'number', value: source.slice(start, i), at: start });
      continue;
    }
    if (ch === '"' || ch === '“' || ch === "'") {
      const close = ch === '“' ? '”' : ch;
      i++;
      while (i < source.length && source[i] !== close) i++;
      if (i >= source.length) throw new FormulaError('文本缺少结束引号', start);
      tokens.push({ kind: 'string', value: source.slice(start + 1, i), at: start });
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i])) i++;
      tokens.push({ kind: 'name', value: source.slice(start, i), at: start });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (['<=', '>=', '!=', '=='].includes(two)) {
      tokens.push({ kind: 'op', value: two, at: start });
      i += 2;
      continue;
    }
    if ('+-*/<>=≠≤≥×÷−'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch, at: start });
      i++;
      continue;
    }
    if (ch === '.') {
      tokens.push({ kind: 'punct', value: '.', at: start });
      i++;
      continue;
    }
    if ('(),，（）'.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch === '，' ? ',' : ch === '（' ? '(' : ch === '）' ? ')' : ch, at: start });
      i++;
      continue;
    }
    throw new FormulaError(`无法识别的字符“${ch}”`, start);
  }
  return tokens;
}

const comparison: Record<string, ExpressionNode['op']> = {
  '=': 'eq',
  '==': 'eq',
  '!=': 'ne',
  '≠': 'ne',
  '<': 'lt',
  '<=': 'lte',
  '≤': 'lte',
  '>': 'gt',
  '>=': 'gte',
  '≥': 'gte',
};
const additive: Record<string, ExpressionNode['op']> = { '+': 'add', '-': 'sub', '−': 'sub' };
const multiplicative: Record<string, ExpressionNode['op']> = { '*': 'mul', '×': 'mul', '/': 'div', '÷': 'div' };

export function parseFormula(source: string, scope: FormulaScope): ExpressionNode {
  const tokens = tokenize(source);
  let pos = 0;
  const peek = () => tokens[pos];
  const end = () => source.length;
  const expect = (value: string) => {
    const token = tokens[pos];
    if (!token || token.value !== value) throw new FormulaError(`这里需要“${value}”`, token?.at ?? end());
    pos++;
  };
  const binary = (op: ExpressionNode['op'], left: ExpressionNode, right: ExpressionNode) =>
    ({ op, args: [left, right] }) as ExpressionNode;
  function expression(): ExpressionNode {
    const left = sum();
    const token = peek();
    if (token?.kind === 'op' && comparison[token.value]) {
      pos++;
      return binary(comparison[token.value], left, sum());
    }
    return left;
  }
  function sum(): ExpressionNode {
    let node = product();
    while (peek()?.kind === 'op' && additive[peek()!.value]) {
      const op = additive[tokens[pos++].value];
      node = binary(op, node, product());
    }
    return node;
  }
  function product(): ExpressionNode {
    let node = unary();
    while (peek()?.kind === 'op' && multiplicative[peek()!.value]) {
      const op = multiplicative[tokens[pos++].value];
      node = binary(op, node, unary());
    }
    return node;
  }
  function unary(): ExpressionNode {
    const token = peek();
    if (token?.kind === 'op' && (token.value === '-' || token.value === '−')) {
      pos++;
      const next = peek();
      if (next?.kind === 'number') {
        pos++;
        return number('-' + next.value, next.at);
      }
      return binary('sub', { op: 'literal', base: 'integer', value: 0 }, primary());
    }
    return primary();
  }
  function number(text: string, at: number): ExpressionNode {
    if (!/^-?(\d+\.?\d*|\.\d+)$/.test(text)) throw new FormulaError(`数字“${text}”格式不对`, at);
    return text.includes('.')
      ? { op: 'literal', base: 'double', value: Number(text) }
      : { op: 'literal', base: 'integer', value: Number(text) };
  }
  function primary(): ExpressionNode {
    const token = tokens[pos++];
    if (!token) throw new FormulaError('公式不完整', end());
    if (token.kind === 'number') return number(token.value, token.at);
    if (token.kind === 'string') return { op: 'literal', base: 'string', value: token.value };
    if (token.kind === 'punct' && token.value === '(') {
      const inner = expression();
      expect(')');
      return inner;
    }
    if (token.kind === 'name') {
      if (token.value === 'true' || token.value === 'false')
        return { op: 'literal', base: 'boolean', value: token.value === 'true' };
      if ((metrics as string[]).includes(token.value) && peek()?.value === '(') {
        pos++;
        return aggregate(token.value as RelationMetric, token.at);
      }
      if (token.value === 'if' && peek()?.value === '(') {
        pos++;
        const condition = expression();
        expect(',');
        const then = expression();
        expect(',');
        const otherwise = expression();
        expect(')');
        return { op: 'if', args: [condition, then, otherwise] };
      }
      if (scope.parameters.includes(token.value)) return { op: 'parameter', name: token.value };
      if (scope.properties.includes(token.value)) return { op: 'property', name: token.value };
      throw new FormulaError(`“${token.value}”不是参数，也不是对象属性的 API 名`, token.at);
    }
    throw new FormulaError(`这里不能出现“${token.value}”`, token.at);
  }
  function aggregate(metric: RelationMetric, at: number): ExpressionNode {
    if (!scope.rootType || !scope.resolveSide || !scope.propertiesOf)
      throw new FormulaError('先在签名里选好对象参数的对象类型', at);
    const segments: Token[] = [];
    const first = tokens[pos++];
    if (first?.kind !== 'name') throw new FormulaError('这里需要链接侧的 API 名', first?.at ?? end());
    segments.push(first);
    while (peek()?.kind === 'punct' && peek()!.value === '.') {
      pos++;
      const next = tokens[pos++];
      if (next?.kind !== 'name') throw new FormulaError('点号后面需要链接侧或属性的 API 名', next?.at ?? end());
      segments.push(next);
    }
    const path: RelationStep[] = [];
    let current = scope.rootType;
    let property: string | undefined;
    segments.forEach((segment, index) => {
      const last = index === segments.length - 1;
      const step = scope.resolveSide!(current, segment.value);
      // 最后一段优先当属性（count 除外），这样 sum(orders.orderedQuantity) 不会被误当成链接侧。
      if (last && metric !== 'count' && scope.propertiesOf!(current).includes(segment.value)) {
        property = segment.value;
        return;
      }
      if (step) {
        path.push(step);
        current = step.targetType;
        return;
      }
      if (last && scope.propertiesOf!(current).includes(segment.value)) {
        property = segment.value;
        return;
      }
      throw new FormulaError(`“${segment.value}”不是 ${current} 的链接侧${last ? '或属性' : ''}`, segment.at);
    });
    if (!path.length) throw new FormulaError('关系聚合至少要经过一个链接侧', at);
    if (path.length > 2) throw new FormulaError('关系聚合最多两跳', at);
    if (metric !== 'count' && !property) throw new FormulaError(`${metric} 需要终点对象的属性`, at);
    let filter: { property: string; op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte'; value: ExpressionNode } | undefined;
    if (peek()?.kind === 'name' && peek()!.value === 'where') {
      pos++;
      const field = tokens[pos++];
      if (field?.kind !== 'name' || !scope.propertiesOf(current).includes(field.value))
        throw new FormulaError('where 后面需要终点对象的属性', field?.at ?? end());
      const op = tokens[pos++];
      if (op?.kind !== 'op' || !comparison[op.value]) throw new FormulaError('这里需要比较符号', op?.at ?? end());
      filter = { property: field.value, op: comparison[op.value] as 'eq', value: sum() };
    }
    expect(')');
    return {
      op: 'relationAggregate',
      path,
      metric: { op: metric, ...(property ? { property } : {}) },
      ...(filter ? { filter } : {}),
    };
  }
  if (!tokens.length) throw new FormulaError('请输入公式', 0);
  const tree = expression();
  if (pos < tokens.length) throw new FormulaError(`多余的“${tokens[pos].value}”`, tokens[pos].at);
  return tree;
}

/** 树转回可编辑的公式文本（用 API 名），用于打开已有函数时回填。 */
export function toFormula(node: ExpressionNode | undefined): string {
  if (!node) return '';
  const symbols: Record<string, string> = {
    add: '+',
    sub: '-',
    mul: '*',
    div: '/',
    eq: '=',
    ne: '!=',
    lt: '<',
    lte: '<=',
    gt: '>',
    gte: '>=',
  };
  switch (node.op) {
    case 'rows':
      return ''; // 取行只用于可信实现，不会写成公式
    case 'literal':
      return node.base === 'string' ? JSON.stringify(node.value) : String(node.value);
    case 'parameter':
    case 'property':
      return node.name;
    case 'relationAggregate': {
      const path = [...node.path.map(step => step.side), ...(node.metric.property ? [node.metric.property] : [])].join(
        '.',
      );
      const filter = node.filter
        ? ` where ${node.filter.property} ${symbols[node.filter.op] ?? node.filter.op} ${toFormula(node.filter.value)}`
        : '';
      return `${node.metric.op}(${path}${filter})`;
    }
    case 'if':
      return `if(${toFormula(node.args[0])}, ${toFormula(node.args[1])}, ${toFormula(node.args[2])})`;
    default:
      return `(${toFormula(node.args[0])} ${symbols[node.op] ?? node.op} ${toFormula(node.args[1])})`;
  }
}
