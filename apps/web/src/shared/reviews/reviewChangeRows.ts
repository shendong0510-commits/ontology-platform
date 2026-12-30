import { formatExpressionNode } from './expression';
import type { ReviewFieldChange, SubmissionItem } from '../api/reviews';
import {
  formatFieldPointerLabel,
  formatReviewFieldValue,
  splitPointerSegments,
} from './reviewFormatters';

export interface ReviewChangeContext {
  item: Pick<SubmissionItem, 'kind' | 'name' | 'difference' | 'fields' | 'beforeLabels' | 'afterLabels'>;
  domains: ReadonlyMap<string, string>;
  resources?: ReadonlyMap<string, string>;
  isPublic?: boolean;
}

export interface ReviewRow {
  label: string;
  before?: string;
  after?: string;
}

type Side = 'before' | 'after';

const order = new Intl.Collator('en', { numeric: true });
const sections = [
  '基本信息', '参数', '执行效果', '提交条件', '提交权限与通知',
  '实现版本', '输入', '输出', '指标口径', '链接方向', '关联键', '属性', '数据来源',
];

function sectionFor(kind: string, [root, , field]: string[]) {
  switch (root) {
    case 'parameters': return field === 'property' ? '执行效果' : '参数';
    case 'template':
    case 'submitTime': return '执行效果';
    case 'conditions': return '提交条件';
    case 'notifyRoles':
    case 'submitRoles': return '提交权限与通知';
    case 'implementation': return '实现版本';
    case 'inputs': return '输入';
    case 'outputs': return field === 'metric' ? '指标口径' : '输出';
    case 'group': return '指标口径';
    case 'properties': return '属性';
    case 'from':
    case 'to':
    case 'ends':
    case 'cardinality': return '链接方向';
    case 'source': return kind === 'linkType' ? '关联键' : '数据来源';
    default: return '基本信息';
  }
}

const labels = new Map([
  ['/ends/from/name', '正向名称'], ['/ends/to/name', '反向名称'],
  ['/ends/from/sentence', '正向描述'], ['/ends/to/sentence', '反向描述'],
  ['/implementation/kind', '实现方式'], ['/source/kind', '关联方式'],
  ['/source/property', '外键属性'], ['/source/objectType', '中间对象'],
  ['/objectType', '目标对象'],
]);

// 仅从这一侧的可见内容还原名称，避免把新名称用到改前的引用上。
function namesFor({ item, resources }: ReviewChangeContext, side: Side) {
  const names = new Map<string, string>(resources);
  for (const field of item.fields) {
    const value = field[side];
    if (value && resources?.has(value)) names.set(value, resources.get(value)!);
    if (value && /^\/(properties|parameters|inputs|outputs)\/[^/]+\/(name|label)$/.test(field.pointer)) {
      names.set(field.pointer.slice(0, field.pointer.lastIndexOf('/')), value);
    }
  }
  for (const { pointer, [side]: id } of item.fields) {
    if (id && /^\/properties\/\d+\/stableId$/.test(pointer)) {
      const name = names.get(pointer.slice(0, pointer.lastIndexOf('/')));
      if (name) names.set(id, name);
    }
  }
  for (const [key, name] of Object.entries((side === 'before' ? item.beforeLabels : item.afterLabels) ?? {})) {
    names.set(key, name);
  }
  return names;
}

function fieldText(
  field: ReviewFieldChange,
  side: Side,
  names: ReadonlyMap<string, string>,
  { domains, isPublic }: ReviewChangeContext,
) {
  const raw = field[side];
  if (raw === undefined) return undefined;
  const path = field.pointer;
  if ((path === '/validFrom' || path === '/validUntil') && /^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    return raw.replace('T', ' ').replace(/Z$/, ' UTC');
  }
  if (path === '/submitRoles' && raw === '[]') {
    if (isPublic === undefined) return '未额外授权';
    return isPublic ? '仅管理员' : '仅本组负责人和管理员';
  }
  if (path === '/notifyRoles' && raw === '[]') return '不发送站内通知';
  if (path.endsWith('/parameter')) {
    if (path.startsWith('/inputs/') && raw === 'true') return '手动输入';
    return names.get('/parameters/' + raw.replaceAll('~', '~0').replaceAll('/', '~1')) ?? raw;
  }
  if (path.endsWith('/field') || path.endsWith('/input') || path === '/appliesAt' || path.endsWith('/cutoff')) {
    return names.get('/inputs/' + raw) ?? raw;
  }
  if (path.endsWith('/right/submitTime') && raw === 'true') return '提交时刻';
  return formatReviewFieldValue(raw, path, domains, names);
}

function businessLabel(kind: string, path: string) {
  if (path === '/source/kind' && kind !== 'linkType') return '来源类型';
  return labels.get(path) ?? formatFieldPointerLabel(
    path.replace(/^\/(source|implementation)\//, '/'),
  );
}

function describePart(path: string, value: string) {
  switch (path) {
    case '/source/required':
    case '/required': return value === '是' ? '必填' : '选填';
    case '/type':
    case '/status':
    case '/source/kind':
    case '/baseType':
    case '/description':
    case '/source/parameter': return value;
    case '/source/property': return '取自 ' + value;
    case '/default/value': return '默认值 ' + value;
    case '/object/objectType': return '对象 ' + value;
    default: return formatFieldPointerLabel(path) + ' ' + value;
  }
}

// 只有整项新增、移除时才有完整公式。将已知叶子还原给函数详情使用的同一展示器。
function describeCases(fields: ReviewFieldChange[], side: Side, names: ReadonlyMap<string, string>) {
  const inputs = Object.fromEntries(
    Array.from(names)
      .filter(([path]) => path.startsWith('/inputs/'))
      .map(([path, label]) => [splitPointerSegments(path)[1], { label }]),
  );
  const cases = Map.groupBy(fields, (field) => splitPointerSegments(field.pointer)[3]);
  const lines = [];
  for (const [index, entries] of cases) {
    const no = Number(index) + 1;
    const branch: Record<string, unknown> = {};
    const unknown = new Set<string>();
    for (const entry of entries) {
      const path = splitPointerSegments(entry.pointer).slice(4);
      const value = entry[side];
      const leaf = path.pop();
      if (!leaf || value === undefined ||
        !/^(when|value)(\/(left|right|when|then|otherwise|value|from|to|start|endExclusive))*(\/measure)?$/.test(path.join('/')) ||
        !['op', 'field', 'constant', 'rounding', 'type', 'unit', 'milliseconds'].includes(leaf)) {
        unknown.add(leaf ?? '分支');
        continue;
      }
      let node = branch;
      for (const key of path) {
        node = (node[key] ??= {}) as Record<string, unknown>;
      }
      node[leaf] = leaf === 'constant' && (value === 'true' || value === 'false') ? value === 'true' : value;
    }
    const format = (key: 'when' | 'value') => {
      const node = branch[key] as Record<string, unknown>;
      const text = formatExpressionNode(node, inputs, () => unknown.add(key === 'when' ? '判断' : '结果'));
      return node?.op === 'add' || node?.op === 'subtract' ? text.slice(1, -1) : text;
    };
    const value = format('value');
    const condition = branch.when ? format('when') : undefined;
    if (unknown.size) {
      lines.push('分支 ' + no + '（' + Array.from(unknown).join('、') + '见技术明细）');
    } else if (cases.size === 1 && !condition) {
      lines.push(value);
    } else {
      lines.push(no + '. ' + (condition ? '当 ' + condition + ' 时，' : '否则，') + value);
    }
  }
  return lines.join('\n');
}

// 审阅接口只返回变化的叶子。新增、移除的完整条目可合并，修改时逐项保留准确的前后值。
export function groupReviewChanges(context: ReviewChangeContext) {
  const { item } = context;
  const beforeNames = namesFor(context, 'before');
  const afterNames = namesFor(context, 'after');
  const groups = new Map(sections.map((name) => [name, new Map<string, ReviewRow>()]));
  const whole = item.difference === 'created' || item.difference === 'removed';
  const side = item.difference === 'removed' ? 'before' : 'after';
  const outputCases = new Map<string, ReviewFieldChange[]>();
  const scopedIdentifierLeaves = new Map<'code' | 'businessDate' | 'separator', ReviewFieldChange>();

  for (const field of item.fields.toSorted((a, b) => order.compare(a.pointer, b.pointer))) {
    const path = field.pointer;
    const parts = splitPointerSegments(path);
    const [root, key, fieldName] = parts;
    if (
      root === 'scopedIdentifier' &&
      parts.length === 2 &&
      (key === 'code' || key === 'businessDate' || key === 'separator')
    ) {
      scopedIdentifierLeaves.set(key, field);
      continue;
    }
    if (whole && /^\/outputs\/[^/]+\/cases\/\d+\//.test(path)) {
      const prefix = path.split('/').slice(0, 3).join('/');
      if (!outputCases.has(prefix)) outputCases.set(prefix, []);
      outputCases.get(prefix)!.push(field);
      continue;
    }
    if (/\/(apiName|stableId|manifest|artifact|createSha256)$/.test(path)
      || (whole && /\/(tableUuid|tableId|schemaId|fieldId)$/.test(path))
      || /^\/implementation\/(module|function|dependencies)(\/|$)/.test(path)
      || /^\/conditions\/\d+\/id$/.test(path)) continue;
    if (whole && path === '/name' && field[side] === item.name) continue;

    const rows = groups.get(sectionFor(item.kind, parts))!;
    const before = fieldText(field, 'before', beforeNames, context);
    const after = fieldText(field, 'after', afterNames, context);
    let label = businessLabel(item.kind, path);
    if (root === 'conditions' && key && whole && fieldName !== 'message' &&
      /^(left\/(parameter|property)|op|right\/(value|parameter|property|values\/\d+|submitTime))$/.test(
        parts.slice(2).join('/'),
      )) {
      const id = '/conditions/' + key;
      const row = rows.get(id) ?? { label: '条件 ' + (Number(key) + 1) };
      const separator = parts[3] === 'property' ? '.' : parts[3] === 'values' && parts[4] !== '0' ? '、' : ' ';
      row[side] = [row[side], side === 'before' ? before : after].filter(Boolean).join(separator);
      rows.set(id, row);
      continue;
    }

    if (root === 'submitRoles' || root === 'notifyRoles' || root === 'submitTime') {
      // 空数组和首项是两个不同路径，合并在一行才能看清由谁改为谁。
      const previous = rows.get(root);
      rows.set(root, {
        label: formatFieldPointerLabel('/' + root),
        before: [previous?.before, before].filter(Boolean).join('、') || undefined,
        after: [previous?.after, after].filter(Boolean).join('、') || undefined,
      });
      continue;
    }
    if (key && ['parameters', 'inputs', 'outputs', 'properties', 'conditions'].includes(root)) {
      const prefix = path.split('/').slice(0, 3).join('/');
      const suffix = path.slice(prefix.length);
      const name = afterNames.get(prefix) ?? beforeNames.get(prefix);
      const title = name ?? (root === 'properties' ? '属性 ' + (Number(key) + 1) : key);
      if (root === 'conditions') {
        const condition = '条件 ' + (Number(key) + 1) + (name ? ' · ' + name : '');
        label = whole && fieldName === 'message'
          ? '条件 ' + (Number(key) + 1) + ' 不满足时'
          : condition + ' · ' + formatFieldPointerLabel(suffix);
      } else if (root === 'parameters' && fieldName === 'property') {
        label = '将「' + title + '」写入';
      } else if (whole && fieldName && fieldName !== 'metric') {
        const row = rows.get(prefix) ?? { label: title };
        const part = fieldName === 'name' || fieldName === 'label'
          ? ''
          : describePart(suffix, (side === 'after' ? after : before) ?? '—');
        row[side] = [row[side], part].filter(Boolean).join(' · ');
        rows.set(prefix, row);
        continue;
      } else {
        label = title + ' · ' + formatFieldPointerLabel(suffix.replace(/^\/metric\//, '/'));
      }
    }
    const sameText = before === after && field.before !== field.after;
    rows.set(path, { label, before, after: sameText ? after + '（已更改）' : after });
  }

  if (scopedIdentifierLeaves.size > 0) {
    const basicRows = groups.get('基本信息')!;
    const orderedKeys = ['code', 'businessDate', 'separator'] as const;
    const hasAllThree = orderedKeys.every((key) => scopedIdentifierLeaves.has(key));
    if (hasAllThree) {
      const formatBundleSide = (
        bundleSide: Side,
        names: ReadonlyMap<string, string>,
      ): string | undefined => {
        const partsText: string[] = [];
        for (const key of orderedKeys) {
          const leaf = scopedIdentifierLeaves.get(key)!;
          const val = fieldText(leaf, bundleSide, names, context);
          if (val !== undefined) {
            partsText.push(`${formatFieldPointerLabel('/' + key)}：${val}`);
          }
        }
        return partsText.length > 0 ? partsText.join('；') : undefined;
      };
      const before = formatBundleSide('before', beforeNames);
      const after = formatBundleSide('after', afterNames);
      const rawChanged = orderedKeys.some((key) => {
        const leaf = scopedIdentifierLeaves.get(key)!;
        return leaf.before !== leaf.after;
      });
      const sameText = before !== undefined && before === after && rawChanged;
      basicRows.set('/scopedIdentifier', {
        label: formatFieldPointerLabel('/scopedIdentifier'),
        before,
        after: sameText ? after + '（已更改）' : after,
      });
    } else {
      for (const key of orderedKeys) {
        const leaf = scopedIdentifierLeaves.get(key);
        if (!leaf) continue;
        const before = fieldText(leaf, 'before', beforeNames, context);
        const after = fieldText(leaf, 'after', afterNames, context);
        const sameText = before === after && leaf.before !== leaf.after;
        basicRows.set(leaf.pointer, {
          label: businessLabel(item.kind, leaf.pointer),
          before,
          after: sameText ? after + '（已更改）' : after,
        });
      }
    }
  }

  for (const [prefix, fields] of outputCases) {
    const names = side === 'after' ? afterNames : beforeNames;
    const outputs = groups.get('输出')!;
    const row = outputs.get(prefix) ?? { label: names.get(prefix) ?? splitPointerSegments(prefix)[1] };
    row[side] = [row[side], describeCases(fields, side, names)].filter(Boolean).join(' · ');
    outputs.set(prefix, row);
  }

  return Array.from(groups, ([name, rows]) => ({ name, rows: Array.from(rows.values()) }))
    .filter((section) => section.rows.length > 0);
}
