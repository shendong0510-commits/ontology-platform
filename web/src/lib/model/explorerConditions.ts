import { showTime } from '@/lib/text/time';
import { codeLabel, labelsOf } from '@/lib/text/valueLabels';
import { explorerText as text, operatorText } from '@/lib/text/explorerText';
import { resourceLabel } from '@/lib/text/displayLabels';
import type { PropertyShape } from './types';

export interface Condition {
  kind: 'property';
  property: string;
  op: string;
  value?: string;
  upper?: string;
}
export type GroupOperator = 'all' | 'any';
export interface FilterGroup {
  kind: 'group';
  op: GroupOperator;
  children: FilterNode[];
}
export type RelationQuantifier = 'any' | 'none';
export interface RelationCondition {
  kind: 'related';
  side: string;
  quantifier: RelationQuantifier;
  filter: FilterGroup | null;
}
export interface FilterRelation {
  name: string;
  target: string;
  direction: 'forward' | 'reverse';
}
export interface FilterType {
  name: string;
  properties: ReadonlyMap<string, PropertyShape>;
  relations: ReadonlyMap<string, FilterRelation>;
}
export type FilterSchema = ReadonlyMap<string, FilterType>;
type FilterNode = FilterGroup | Condition | RelationCondition;
export type FilterPath = readonly (number | 'target')[];

type Predicate = { property: string; op: string; value: unknown };
type CompiledGroup = { all: CompiledNode[] } | { any: CompiledNode[] };
type CompiledRelation = { related: { side: string; quantifier: RelationQuantifier; filter: CompiledNode | null } };
type CompiledNode = CompiledGroup | Predicate | CompiledRelation;

const MAX_DEPTH = 5;
const MAX_NODES = 100;
export const MAX_RELATION_HOPS = 2;
const MAX_FILTER_TYPES = 10;
export const emptyFilter = (): FilterGroup => ({ kind: 'group', op: 'all', children: [] });

export function operators(prop: PropertyShape) {
  const systemOps = prop.dataType.array
    ? ['contains']
    : prop.dataType.base === 'string'
      ? ['contains', 'in']
      : prop.dataType.base === 'boolean'
        ? ['in']
        : ['gt', 'gte', 'lt', 'lte', 'range', 'in'];
  return ['eq', 'ne', ...systemOps, 'isNull', 'isNotNull'];
}

export function usesValue(op: string) {
  return op !== 'isNull' && op !== 'isNotNull';
}

export function usesBooleanSelect(prop: PropertyShape | undefined, op: string) {
  return prop?.dataType.base === 'boolean' && !prop.dataType.array && op !== 'in' && usesValue(op);
}

function literal(raw: string, prop: PropertyShape): unknown {
  const base = prop.dataType.base;
  if (prop.dataType.array) {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error(text.invalidValue);
    }
    if (!Array.isArray(value)) throw new Error(text.invalidValue);
    return value.map(item => scalar(item, base, false));
  }
  if (base === 'string') return raw;
  if (!raw.trim()) throw new Error(text.emptyValue);
  if (base === 'boolean') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new Error(text.invalidValue);
  }
  return scalar(base === 'integer' || base === 'double' ? Number(raw) : raw, base);
}
function scalar(value: unknown, base: string, nullable = true): unknown {
  if (value === null && nullable) return null;
  const bad = () => {
    throw new Error(text.invalidValue);
  };
  if (base === 'string') return typeof value === 'string' ? value : bad();
  if (base === 'integer') return typeof value === 'number' && Number.isSafeInteger(value) ? value : bad();
  if (base === 'double') return typeof value === 'number' && Number.isFinite(value) ? value : bad();
  if (base === 'boolean') return typeof value === 'boolean' ? value : bad();
  if (typeof value !== 'string') return bad();
  if (base === 'decimal')
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value))
      ? value
      : bad();
  if (base === 'date')
    return /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      value.slice(0, 4) !== '0000' &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 10) === value
      ? value
      : bad();
  if (base === 'timestamp')
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) &&
      value.slice(0, 4) !== '0000' &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
      ? value
      : bad();
  return bad();
}
export function compareDecimal(left: string, right: string) {
  const parts = (raw: string) => {
    const [mantissa, exponent = '0'] = raw.toLowerCase().replace(/^[+-]/, '').split('e');
    const digits = mantissa.replace('.', '').replace(/^0+/, '') || '0';
    return {
      digits,
      negative: digits !== '0' && raw.startsWith('-'),
      magnitude:
        digits === '0' ? null : BigInt(exponent) - BigInt(mantissa.split('.')[1]?.length ?? 0) + BigInt(digits.length),
    };
  };
  const a = parts(left),
    b = parts(right);
  if (a.negative !== b.negative) return a.negative ? -1 : 1;
  const sign = a.negative ? -1 : 1;
  if (a.magnitude === null || b.magnitude === null)
    return a.magnitude === b.magnitude ? 0 : a.magnitude === null ? -sign : sign;
  if (a.magnitude !== b.magnitude) return a.magnitude < b.magnitude ? -sign : sign;
  const size = Math.max(a.digits.length, b.digits.length),
    x = a.digits.padEnd(size, '0'),
    y = b.digits.padEnd(size, '0');
  return x === y ? 0 : x < y ? -sign : sign;
}

function leafPredicates(condition: Condition, prop: PropertyShape): Predicate[] {
  const { op, value: raw } = condition;
  const predicate = (op: string, value: unknown): Predicate => ({ property: prop.apiName, op, value });
  if (!operators(prop).includes(op)) throw new Error(text.invalidOperator);
  if (!usesValue(op)) return [predicate('isNull', op === 'isNull')];
  if (raw === undefined) throw new Error(text.emptyValue);
  if (op === 'in') {
    let values: unknown;
    try {
      values = JSON.parse(raw);
    } catch {
      throw new Error(text.invalidList);
    }
    if (!Array.isArray(values) || !values.length || values.length > 200) throw new Error(text.invalidList);
    return [
      predicate(
        op,
        values.map(item => scalar(item, prop.dataType.base)),
      ),
    ];
  }
  const dataProperty =
    op === 'contains' && prop.dataType.array ? { ...prop, dataType: { ...prop.dataType, array: false } } : prop;
  const value = literal(raw, dataProperty);
  if (op !== 'range') return [predicate(op, value)];
  if (condition.upper === undefined) throw new Error(text.emptyValue);
  const upper = literal(condition.upper, prop);
  const compare = ['date', 'timestamp'].includes(prop.dataType.base) ? (v: unknown) => Date.parse(String(v)) : Number;
  if (
    prop.dataType.base === 'decimal'
      ? compareDecimal(String(value), String(upper)) > 0
      : compare(value) > compare(upper)
  ) {
    throw new Error(text.invalidRange);
  }
  return [predicate('gte', value), predicate('lte', upper)];
}

const badDepth = () => new Error(text.filterDepth(MAX_DEPTH));
const badCount = () => new Error(text.filterNodes(MAX_NODES));
const badRelationDepth = () => new Error(text.relatedDepth(MAX_RELATION_HOPS));

export function checkFilterBudget(tree: FilterGroup) {
  let nodes = 0;
  function visit(depth: number, count = 1) {
    if (depth > MAX_DEPTH) throw badDepth();
    nodes += count;
    if (nodes > MAX_NODES) throw badCount();
  }
  function groupBudget(group: FilterGroup, depth: number, hops = 0, target = false) {
    const compact = target && group.children.length === 1;
    const only = group.children[0];
    // A related operand with one condition does not need another all/any level in the request.
    const wrap = !compact || (only.kind === 'property' && only.op === 'range');
    if (wrap) visit(depth);
    if (depth === MAX_DEPTH && !group.children.length) throw badDepth();
    const childDepth = wrap ? depth + 1 : depth;
    for (const child of group.children) {
      if (child.kind === 'group') groupBudget(child, childDepth, hops);
      else if (child.kind === 'related') {
        visit(childDepth);
        if (hops === MAX_RELATION_HOPS) throw badRelationDepth();
        if (child.filter?.children.length) groupBudget(child.filter, childDepth + 1, hops + 1, true);
      } else if (child.op !== 'range') visit(childDepth);
      else if (group.op === 'all' || compact) visit(childDepth, 2);
      else {
        // Under OR, the two inclusive bounds must be one AND operand.
        visit(childDepth);
        visit(childDepth + 1, 2);
      }
    }
  }
  groupBudget(tree, 1);
}

export function checkCondition(condition: Condition, prop: PropertyShape) {
  leafPredicates(condition, prop);
}

export function compileConditions(tree: FilterGroup, typeName: string, schema: FilterSchema): CompiledNode | undefined {
  if (!tree.children.length) return undefined;
  checkFilterBudget(tree);
  const types = new Set([typeName]);
  function compileGroup(group: FilterGroup, type: string, target = false): CompiledNode {
    if (!group.children.length) throw new Error(text.emptyFilterGroup);
    const scope = schema.get(type);
    const compact = target && group.children.length === 1;
    const op = compact ? 'all' : group.op;
    const nodes = group.children.flatMap((child): CompiledNode[] => {
      if (child.kind === 'group') return [compileGroup(child, type)];
      if (child.kind === 'related') {
        const relation = scope?.relations.get(child.side);
        if (!relation) throw new Error(text.invalidRelation);
        types.add(relation.target);
        if (types.size > MAX_FILTER_TYPES) throw new Error(text.relatedTypes(MAX_FILTER_TYPES));
        const filter = child.filter?.children.length ? compileGroup(child.filter, relation.target, true) : null;
        return [{ related: { side: child.side, quantifier: child.quantifier, filter } }];
      }
      const prop = scope?.properties.get(child.property);
      if (!prop) throw new Error(text.invalidProperty);
      const predicates = leafPredicates(child, prop);
      return op === 'any' && predicates.length > 1 ? [{ all: predicates }] : predicates;
    });
    if (compact && nodes.length === 1) return nodes[0];
    return op === 'all' ? { all: nodes } : { any: nodes };
  }
  return compileGroup(tree, typeName);
}

function record(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw);
}

function decodeCondition(raw: unknown, legacy: boolean): Condition {
  if (
    !record(raw) ||
    typeof raw.property !== 'string' ||
    typeof raw.op !== 'string' ||
    ('value' in raw && typeof raw.value !== 'string') ||
    ('upper' in raw && typeof raw.upper !== 'string')
  ) {
    throw new Error(text.invalidUrl);
  }
  if (
    !legacy &&
    (raw.kind !== 'property' ||
      Object.keys(raw).some(key => !['kind', 'property', 'op', 'value', 'upper'].includes(key)) ||
      (usesValue(raw.op) ? typeof raw.value !== 'string' : 'value' in raw) ||
      (raw.op === 'range' ? typeof raw.upper !== 'string' : 'upper' in raw))
  ) {
    throw new Error(text.invalidUrl);
  }
  const value = usesValue(raw.op) ? (legacy ? (raw.value ?? '') : raw.value) : undefined;
  const upper = raw.op === 'range' ? (legacy ? (raw.upper ?? '') : raw.upper) : undefined;
  return {
    kind: 'property',
    property: raw.property,
    op: raw.op,
    ...(typeof value === 'string' ? { value } : {}),
    ...(typeof upper === 'string' ? { upper } : {}),
  };
}

export function readFilters(raw: string | null): FilterGroup {
  if (!raw) return emptyFilter();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(text.invalidUrl);
  }
  if (Array.isArray(value)) {
    if (value.length >= MAX_NODES) throw badCount();
    return { ...emptyFilter(), children: value.map(item => decodeCondition(item, true)) };
  }
  if (!record(value) || Object.keys(value).length !== 2 || !('version' in value) || !('tree' in value)) {
    throw new Error(text.invalidUrl);
  }
  const version = value.version;
  if (version !== 1 && version !== 2) throw new Error(text.filterVersion);
  let nodes = 0;
  function decodeNode(rawNode: unknown, depth: number, hops = 0): FilterNode {
    // Limit the editor form before compiling. A related scope can add a group the wire filter omits.
    if (depth > MAX_DEPTH + hops) throw badDepth();
    if (++nodes > (version === 2 ? MAX_NODES * 2 : MAX_NODES)) throw badCount();
    if (record(rawNode) && rawNode.kind === 'group') {
      const { op, children } = rawNode;
      if ((op !== 'all' && op !== 'any') || !Array.isArray(children) || Object.keys(rawNode).length !== 3) {
        throw new Error(text.invalidUrl);
      }
      if (!children.length) throw new Error(text.emptyFilterGroup);
      return { kind: 'group', op, children: children.map(child => decodeNode(child, depth + 1, hops)) };
    }
    if (version === 2 && record(rawNode) && rawNode.kind === 'related') {
      if (hops === MAX_RELATION_HOPS) throw badRelationDepth();
      const { side, quantifier, filter } = rawNode;
      if (
        typeof side !== 'string' ||
        !side ||
        (quantifier !== 'any' && quantifier !== 'none') ||
        Object.keys(rawNode).length !== 4
      ) {
        throw new Error(text.invalidUrl);
      }
      const target = filter === null ? null : decodeNode(filter, depth + 1, hops + 1);
      if (target && target.kind !== 'group') throw new Error(text.invalidUrl);
      return { kind: 'related', side, quantifier, filter: target };
    }
    return decodeCondition(rawNode, false);
  }
  const tree = decodeNode(value.tree, 1);
  if (tree.kind !== 'group') throw new Error(text.invalidUrl);
  checkFilterBudget(tree);
  return tree;
}

export function hasRelationConditions(tree: FilterGroup): boolean {
  return tree.children.some(
    child => child.kind === 'related' || (child.kind === 'group' && hasRelationConditions(child)),
  );
}

export function encodeFilters(tree: FilterGroup) {
  if (!tree.children.length) return undefined;
  if (!hasRelationConditions(tree)) return JSON.stringify({ version: 1, tree });
  function normalize(group: FilterGroup): FilterGroup {
    return {
      ...group,
      children: group.children.map(child => {
        if (child.kind === 'group') return normalize(child);
        if (child.kind === 'related')
          return { ...child, filter: child.filter?.children.length ? normalize(child.filter) : null };
        return child;
      }),
    };
  }
  return JSON.stringify({ version: 2, tree: normalize(tree) });
}

export function filterNodeAt(tree: FilterGroup, path: FilterPath): FilterNode | undefined {
  let node: FilterNode | undefined = tree;
  for (const index of path) {
    if (index === 'target') node = node?.kind === 'related' ? (node.filter ?? emptyFilter()) : undefined;
    else node = node?.kind === 'group' ? node.children[index] : undefined;
  }
  return node;
}

export function updateFilterGroup(
  tree: FilterGroup,
  path: FilterPath,
  update: (node: FilterGroup) => FilterGroup,
): FilterGroup {
  if (!path.length) return update(tree);
  const [index, ...rest] = path;
  return {
    ...tree,
    children: tree.children.map((child, i) => {
      if (i !== index) return child;
      if (child.kind === 'group') return updateFilterGroup(child, rest, update);
      if (child.kind === 'related' && rest[0] === 'target') {
        return { ...child, filter: updateFilterGroup(child.filter ?? emptyFilter(), rest.slice(1), update) };
      }
      return child;
    }),
  };
}

export function mergeFilterGroups(group: FilterGroup): FilterGroup {
  const children = group.children.flatMap((child): FilterNode[] => {
    if (child.kind === 'property') return [child];
    if (child.kind === 'related') return [{ ...child, filter: child.filter ? mergeFilterGroups(child.filter) : null }];
    const merged = mergeFilterGroups(child);
    return merged.op === group.op && merged.children.length ? merged.children : [merged];
  });
  return { ...group, children };
}

export function conditionLabel(condition: Condition, properties: ReadonlyMap<string, PropertyShape>) {
  const property = properties.get(condition.property);
  const displayName = property ? resourceLabel(property) : condition.property;
  const operator = operatorText[condition.op] ?? condition.op;
  if (!usesValue(condition.op)) return displayName + ' ' + operator;
  const labels = labelsOf(property);
  const timed = property?.dataType.base === 'timestamp' && condition.op !== 'in';
  const value =
    condition.value === ''
      ? '“”'
      : labels
        ? String(condition.value ?? '')
            .split(/[,，]/)
            .map(code => codeLabel(code.trim(), labels))
            .join('、')
        : timed
          ? showTime(String(condition.value))
          : condition.value;
  return `${displayName} ${operator} ${value ?? ''}${condition.op === 'range' ? ' ～ ' + (timed ? showTime(String(condition.upper)) : condition.upper) : ''}`;
}

export function relationLabel(relation: FilterRelation, schema: FilterSchema) {
  const target = schema.get(relation.target)?.name ?? relation.target;
  const direction = text[relation.direction];
  return relation.name === target ? `${target} · ${direction}` : `${relation.name} · ${direction} → ${target}`;
}

export function relatedSummary(condition: RelationCondition, type: string, schema: FilterSchema): string {
  const relation = schema.get(type)?.relations.get(condition.side);
  const label = relation ? relationLabel(relation, schema) : condition.side;
  const matching = !!condition.filter?.children.length;
  const quantifier = matching
    ? text.relatedQuantifiers[condition.quantifier]
    : text.relatedExistence[condition.quantifier];
  const tests =
    matching && relation && condition.filter ? filterSummary(condition.filter, relation.target, schema) : '';
  return `${quantifier} · ${label}${tests ? `（${tests}）` : ''}`;
}

export function filterSummary(group: FilterGroup, type: string, schema: FilterSchema): string {
  const properties = schema.get(type)?.properties ?? new Map<string, PropertyShape>();
  return group.children
    .map(child => {
      if (child.kind === 'group') return `(${filterSummary(child, type, schema) || text.emptyFilterGroupLabel})`;
      if (child.kind === 'related') return relatedSummary(child, type, schema);
      return conditionLabel(child, properties);
    })
    .join(group.op === 'all' ? ' 且 ' : ' 或 ');
}
