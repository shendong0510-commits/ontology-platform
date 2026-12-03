import { propertyLabel, resourceLabel } from '@/lib/text/displayLabels';
import { formatExpression, type ExpressionNode, type RowsInput } from '@/lib/api/functionsApi';
import { relationLabel } from '@/lib/text/relationLabel';
import type { Resource } from '@/lib/model/types';
import { isRows } from './kineticReadable';
import { functionText as text } from '@/lib/text/uiText';

const symbols: Record<string, string> = { eq: '=', ne: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥' };

/** 可信实现读什么：每个取数输入一行，类型、关系、属性都用显示名。 */
export function DeclaredReads({
  inputs,
  all,
  parameter,
}: {
  inputs: Record<string, ExpressionNode>;
  all: Resource[];
  parameter: (name: string) => string;
}) {
  const typeOf = (name?: string) => all.find(doc => doc.kind === 'objectType' && doc.apiName === name);
  const typeName = (name?: string) => {
    const type = typeOf(name);
    return type ? resourceLabel(type) : (name ?? '');
  };
  const value = (node?: ExpressionNode) =>
    formatExpression(node, (kind, name) => (kind === 'parameter' ? text.ofParameter(parameter(name)) : name));
  const rows = Object.entries(inputs).filter((entry): entry is [string, RowsInput] => isRows(entry[1]));
  const others = Object.entries(inputs).filter(([, node]) => !isRows(node) && node.op !== 'parameter');
  return (
    <>
      {rows.length > 0 && (
        <table className="tw-mini-table declared-reads">
          <thead>
            <tr>
              <th>{text.reads.what}</th>
              <th>{text.reads.from}</th>
              <th>{text.reads.fields}</th>
              <th>{text.reads.filter}</th>
              <th>{text.reads.limit}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, node]) => {
              const target = node.path.at(-1)?.targetType ?? node.start.objectType;
              const type = typeOf(target);
              const filters = (node.filters ?? []).map(filter => {
                const label = propertyLabel(type, filter.property);
                return filter.op === 'between'
                  ? `${label} ${value(filter.lower)} ～ ${value(filter.upper)}`
                  : filter.op === 'isNull'
                    ? `${label} ${text.isEmpty}`
                    : `${label} ${symbols[filter.op] ?? filter.op} ${value(filter.value)}`;
              });
              return (
                <tr key={name}>
                  <td title={name}>{typeName(target)}</td>
                  <td>
                    {node.start.parameter
                      ? [text.ofParameter(parameter(node.start.parameter)), relationLabel(all)(node.path)]
                          .filter(Boolean)
                          .join(' · ')
                      : node.path.length
                        ? `${typeName(node.start.objectType)} · ${relationLabel(all)(node.path)}`
                        : text.reads.whole}
                  </td>
                  <td>{node.fields.map(field => propertyLabel(type, field)).join('、')}</td>
                  <td>{filters.join('，') || '—'}</td>
                  <td>{text.reads.max(node.maxRows)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {others.map(([name, node]) => (
        <p key={name} className="declared-reads-other">
          <code>{name}</code>{' '}
          {formatExpression(
            node,
            (kind, ref) => (kind === 'parameter' ? text.ofParameter(parameter(ref)) : ref),
            relationLabel(all),
          )}
        </p>
      ))}
    </>
  );
}
