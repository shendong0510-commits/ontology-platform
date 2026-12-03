import { useWorkspace } from '@/lib/state/context';
import { useRefTitles } from './useRefTitles';
import { resourceLabel } from '@/lib/text/displayLabels';
import { formatValue } from '@/lib/model/explorerModel';
import { route } from '@/lib/state/router';
import type { ObjectRef } from '@/lib/api/actionsApi';
import type { ResultField, ValueType } from '@/lib/api/functionsApi';
import type { PropertyShape, Resource } from '@/lib/model/types';
import { actionText, functionText as text } from '@/lib/text/uiText';

const isRef = (value: unknown): value is ObjectRef =>
  !!value && typeof value === 'object' && 'objectType' in value && 'primaryKey' in value;
const cellClass = (field: ResultField) =>
  numeric(field)
    ? 'is-number'
    : field.dataType.base === 'string' && !field.valueLabels && !field.dataType.array
      ? 'is-text'
      : undefined;
const numeric = (field: ResultField) =>
  ['integer', 'double', 'decimal'].includes(field.dataType.base) && !field.dataType.array;

/** 清单或一组值：按定义的列顺序显示，对象引用可以点开。 */
export function StructTable({ returns, value }: { returns: ValueType; value: unknown }) {
  const { profile, resources } = useWorkspace();
  const fields = returns.fields ?? [];
  const typeName = (apiName: string) => {
    const type = resources?.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
    return type ? resourceLabel(type) : apiName;
  };
  const refs = (returns.array ? (Array.isArray(value) ? value : []) : [value]).flatMap(row =>
    fields.map(field => (row as Record<string, unknown> | null)?.[field.apiName]).filter(isRef),
  );
  const titleOf = useRefTitles(refs);
  const cell = (field: ResultField, raw: unknown) => {
    if (!isRef(raw))
      return formatValue(raw, { dataType: field.dataType, valueLabels: field.valueLabels } as PropertyShape);
    return (
      <a
        title={`${typeName(raw.objectType)} ${raw.primaryKey}`}
        href={route(profile, 'objects', { type: raw.objectType, pk: String(raw.primaryKey), view: 'full' })}
      >
        {titleOf(raw) ?? String(raw.primaryKey)}
      </a>
    );
  };
  const read = (row: unknown, field: ResultField) => (row as Record<string, unknown> | null)?.[field.apiName];
  if (!returns.array)
    return (
      <dl className="struct-record">
        {fields.map(field => (
          <div key={field.apiName}>
            <dt title={field.description}>{field.displayName}</dt>
            <dd>{cell(field, read(value, field))}</dd>
          </div>
        ))}
      </dl>
    );
  const rows = Array.isArray(value) ? value : [];
  if (!rows.length) return <p className="muted">{text.emptyTable}</p>;
  return (
    <div className="struct-scroll" tabIndex={0} role="region" aria-label={text.result}>
      <table className="data-table struct-table">
        <thead>
          <tr>
            {fields.map(field => (
              <th key={field.apiName} title={field.description} className={numeric(field) ? 'is-number' : undefined}>
                {field.displayName}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {fields.map(field => (
                <td key={field.apiName} className={cellClass(field)}>
                  {cell(field, read(row, field))}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 定义里的返回列。 */
export function ReturnFields({ fields, all }: { fields: ResultField[]; all: Resource[] }) {
  const typeOf = (field: ResultField) => {
    const type = field.dataType.objectType
      ? all.find(doc => doc.kind === 'objectType' && doc.apiName === field.dataType.objectType)
      : undefined;
    return type
      ? resourceLabel(type)
      : (actionText.parameterTypes[field.dataType.base] ?? field.dataType.base) + (field.dataType.array ? '[]' : '');
  };
  return (
    <table className="tw-mini-table">
      <thead>
        <tr>
          <th>{text.columns.name}</th>
          <th>{text.columns.api}</th>
          <th>{text.columns.type}</th>
          <th>{text.columns.note}</th>
        </tr>
      </thead>
      <tbody>
        {fields.map(field => (
          <tr key={field.apiName}>
            <td>
              {field.displayName}
              {!field.required && <small className="muted"> {text.mayBeEmpty}</small>}
            </td>
            <td>
              <code>{field.apiName}</code>
            </td>
            <td>{typeOf(field)}</td>
            <td className="kinetic-constraints">{field.description}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
