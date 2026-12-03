import { compileConditions, emptyFilter, type FilterGroup, type FilterSchema } from '@/lib/model/explorerConditions';

type FilterNode = FilterGroup['children'][number];

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asGroup(node: FilterNode): FilterGroup {
  return node.kind === 'group' ? node : { kind: 'group', op: 'all', children: [node] };
}

function fromPredicate(value: unknown): FilterNode {
  if (!record(value)) throw new Error('Invalid saved filter');
  for (const op of ['all', 'any'] as const) {
    const items = value[op];
    if (Array.isArray(items)) return { kind: 'group', op, children: items.map(fromPredicate) };
  }
  if (record(value.related)) {
    const { side, quantifier, filter } = value.related;
    if (typeof side !== 'string' || (quantifier !== 'any' && quantifier !== 'none'))
      throw new Error('Invalid relation');
    return { kind: 'related', side, quantifier, filter: filter === null ? null : asGroup(fromPredicate(filter)) };
  }
  const { property, op, value: literal } = value;
  if (typeof property !== 'string' || typeof op !== 'string') throw new Error('Invalid condition');
  if (op === 'isNull') return { kind: 'property', property, op: literal === false ? 'isNotNull' : 'isNull' };
  if (literal === null && ['eq', 'ne'].includes(op)) {
    return { kind: 'property', property, op: op === 'eq' ? 'isNull' : 'isNotNull' };
  }
  if (literal == null) throw new Error('Condition has no editable value');
  return { kind: 'property', property, op, value: Array.isArray(literal) ? JSON.stringify(literal) : String(literal) };
}

// The saved DSL stays authoritative. The editor only displays forms it can compile.
export function restoreSavedFilter(filter: unknown, type: string, schema: FilterSchema): FilterGroup | undefined {
  if (filter == null) return emptyFilter();
  try {
    const tree = asGroup(fromPredicate(filter));
    compileConditions(tree, type, schema);
    return tree;
  } catch {
    return undefined;
  }
}
