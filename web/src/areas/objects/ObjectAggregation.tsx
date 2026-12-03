import { Button, Callout, HTMLSelect } from '@blueprintjs/core';
import { useCallback, useMemo, useState, type FormEvent } from 'react';
import {
  aggregateError,
  canMeasure,
  defaultAggregate,
  maxGroupFields,
  maxMetrics,
  metricOperators,
  readAggregateOptions,
  type AggregateOptions,
  type MetricOperator,
} from '@/lib/model/aggregateModel';
import { useLoad } from '@/lib/api/api';
import { showTime } from '@/lib/text/time';
import { resourceLabel } from '@/lib/text/displayLabels';
import type { AggregateData, AggregateGroup, AggregateScalar, ExplorerReader } from '@/lib/api/explorerApi';
import { compareDecimal } from '@/lib/model/explorerConditions';
import { formatValue } from '@/lib/model/explorerModel';
import { ReadMarker } from './ExplorerParts';
import { aggregateText as text, explorerText } from '@/lib/text/explorerText';
import { useDirty } from '@/lib/state/router';
import type { Property } from '@/lib/model/types';

interface AggregationProps {
  active: boolean;
  type: string;
  properties: Property[];
  reader: ExplorerReader;
  filter: unknown;
  configuration: string | null;
  generation: number;
  onApply: (configuration: string) => void;
  filterPending: boolean;
  invalidFilter: boolean;
}

function fieldOptions(fields: Property[], value: string, emptyLabel: string) {
  const missing = value && !fields.some(property => property.apiName === value);
  return [
    { value: '', label: emptyLabel },
    ...(missing ? [{ value, label: text.missingChoice, disabled: true }] : []),
    ...fields.map(property => ({ value: property.apiName, label: `${resourceLabel(property)} · ${property.apiName}` })),
  ];
}

export function ObjectAggregation({
  active,
  type,
  properties,
  reader,
  filter,
  configuration,
  generation,
  onApply,
  filterPending,
  invalidFilter,
}: AggregationProps) {
  const parsed = useMemo(() => readAggregateOptions(configuration), [configuration]);
  const allowed = useMemo(() => new Map(properties.map(property => [property.apiName, property])), [properties]);
  const [previous, setPrevious] = useState(configuration);
  const [draft, setDraft] = useState(() => parsed.options ?? defaultAggregate());
  const [feedback, setFeedback] = useState<string>();
  if (previous !== configuration) {
    setPrevious(configuration);
    setDraft(parsed.options ?? defaultAggregate());
    setFeedback(undefined);
  }
  const draftKey = JSON.stringify(draft);
  const dirty = draftKey !== JSON.stringify(parsed.options ?? defaultAggregate());
  useDirty(active && dirty);
  const configurationError = parsed.error ?? (parsed.options && aggregateError(parsed.options, allowed));
  const requestKey =
    active && !invalidFilter && parsed.options && !configurationError
      ? JSON.stringify({ ...parsed.options, filter })
      : '';
  const loader = useCallback(
    (signal: AbortSignal) =>
      requestKey ? reader.aggregate(type, JSON.parse(requestKey), signal) : Promise.resolve(undefined),
    [reader, type, requestKey],
  );
  const load = useLoad(`${requestKey}:${generation}`, loader);

  if (!active) return null;
  const scalarProperties = properties.filter(property => !property.dataType.array);
  const selectedGroups = draft.groupBy.length ? draft.groupBy : [''];

  function change(next: AggregateOptions) {
    setFeedback(undefined);
    setDraft(next);
  }

  function updateGroup(index: number, property: string) {
    const fields = [...selectedGroups];
    if (property) fields[index] = property;
    else fields.splice(index, 1);
    change({ ...draft, groupBy: fields.filter(Boolean) });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (invalidFilter) return;
    const error = aggregateError(draft, allowed);
    setFeedback(error);
    if (error) return;
    if (draftKey === configuration) load.retry();
    else onApply(draftKey);
  }

  return (
    <section className="object-aggregation" aria-label={text.summary}>
      <form className="aggregate-tools" onSubmit={submit}>
        <div className="aggregate-controls">
          <div className="aggregate-choices">
            <span>{text.group}</span>
            {selectedGroups.map((field, index) => (
              <HTMLSelect
                key={index}
                aria-label={`${text.group} ${index + 1}`}
                value={field}
                options={fieldOptions(
                  scalarProperties.filter(
                    property =>
                      !selectedGroups.some((current, position) => position !== index && current === property.apiName),
                  ),
                  field,
                  index === 0 ? text.noGrouping : text.chooseGroup,
                )}
                onChange={event => updateGroup(index, event.target.value)}
              />
            ))}
            {draft.groupBy.length < maxGroupFields &&
              draft.groupBy.every(Boolean) &&
              draft.groupBy.length > 0 &&
              scalarProperties.length > draft.groupBy.length && (
                <Button
                  small
                  type="button"
                  variant="minimal"
                  icon="add"
                  onClick={() => change({ ...draft, groupBy: [...draft.groupBy, ''] })}
                >
                  {text.addGroup}
                </Button>
              )}
          </div>
          <div className="aggregate-metrics">
            <span>{text.metric}</span>
            <div>
              {draft.metrics.map((metric, index) => (
                <div key={index} className="aggregate-choices">
                  <HTMLSelect
                    aria-label={`${text.metric} ${index + 1}`}
                    value={metric.op}
                    options={metricOperators.map(op => ({
                      value: op,
                      label: text.operators[op],
                      disabled: op !== 'count' && !scalarProperties.some(property => canMeasure(property, op)),
                    }))}
                    onChange={event => {
                      const op = event.target.value as MetricOperator;
                      const field = metric.property && allowed.get(metric.property);
                      const next = field && canMeasure(field, op) ? { op, property: field.apiName } : { op };
                      change({
                        ...draft,
                        metrics: draft.metrics.map((prior, position) => (position === index ? next : prior)),
                      });
                    }}
                  />
                  {metric.op !== 'count' && (
                    <HTMLSelect
                      aria-label={`${text.metricField} ${index + 1}`}
                      value={metric.property ?? ''}
                      options={fieldOptions(
                        scalarProperties.filter(property => canMeasure(property, metric.op)),
                        metric.property ?? '',
                        text.chooseMetricField,
                      )}
                      onChange={event =>
                        change({
                          ...draft,
                          metrics: draft.metrics.map((prior, position) =>
                            position === index ? { ...prior, property: event.target.value || undefined } : prior,
                          ),
                        })
                      }
                    />
                  )}
                  {draft.metrics.length > 1 && (
                    <Button
                      small
                      type="button"
                      variant="minimal"
                      icon="cross"
                      aria-label={`${text.removeMetric} ${index + 1}`}
                      onClick={() =>
                        change({ ...draft, metrics: draft.metrics.filter((_, position) => position !== index) })
                      }
                    />
                  )}
                </div>
              ))}
            </div>
            {draft.metrics.length < maxMetrics && scalarProperties.length > 0 && (
              <Button
                small
                type="button"
                variant="minimal"
                icon="add"
                onClick={() => change({ ...draft, metrics: [...draft.metrics, { op: 'countValues' }] })}
              >
                {text.addMetric}
              </Button>
            )}
          </div>
        </div>
        <div className="aggregate-actions">
          {dirty && parsed.options && (
            <Button small type="button" variant="minimal" onClick={() => change(parsed.options!)}>
              {text.reset}
            </Button>
          )}
          <Button
            small
            type="submit"
            intent={filterPending ? 'none' : 'primary'}
            disabled={invalidFilter}
            loading={!!requestKey && load.loading}
          >
            {parsed.options && !dirty ? text.rerun : text.run}
          </Button>
        </div>
      </form>
      <div className="aggregate-summary-line" aria-live="polite">
        <strong>{load.data ? text.matched(load.data.matchedCount) : text.allMatched}</strong>
        {load.data?.groupBy.length ? <span>{text.groups(load.data.groups.length)}</span> : null}
        {load.data?.excludedNullCount ? <span>{text.skipped(load.data.excludedNullCount)}</span> : null}
        {dirty && <small>{text.pending}</small>}
      </div>
      {(feedback || configurationError) && (
        <Callout intent="warning" role="alert">
          {feedback ?? configurationError}
        </Callout>
      )}
      {load.error ? (
        <Callout intent="danger" role="alert" title={text.failed}>
          <p>{load.error.message}</p>
          <small>
            <code>{load.error.code}</code> · {explorerText.reference} {load.error.requestId}
          </small>
        </Callout>
      ) : load.data ? (
        <AggregateTable key={requestKey} data={load.data} properties={allowed} />
      ) : (
        <p className="aggregate-empty" role="status">
          {requestKey && load.loading ? text.loading : text.ready}
        </p>
      )}
      <div className="results-context">
        <ReadMarker context={load.data?.readContext} />
      </div>
    </section>
  );
}

interface SummaryColumn {
  label: string;
  valueType: string;
  read: (row: AggregateGroup) => AggregateScalar | null;
  property?: Property;
  note?: string;
}

function formatAggregateValue(value: AggregateScalar | null, column: SummaryColumn): string {
  if (value === null) return '—';
  if (value === '') return text.emptyString;
  if (column.valueType === 'double') return String(value);
  if (column.valueType === 'timestamp') return showTime(String(value));
  return formatValue(value, column.property);
}

function AggregateTable({ data, properties }: { data: AggregateData; properties: ReadonlyMap<string, Property> }) {
  const [sort, setSort] = useState<{ index: number; direction: 'ascending' | 'descending' }>();
  const fieldLabel = (name: string) => {
    const property = properties.get(name);
    return property ? resourceLabel(property) : name;
  };
  const dimensions: SummaryColumn[] = data.groupBy.length
    ? data.groupBy.map((field, index) => ({
        label: fieldLabel(field.property),
        valueType: field.valueType,
        property: properties.get(field.property),
        read: row => row.key[index],
      }))
    : [{ label: text.bucket, valueType: 'string', read: () => text.total }];
  const columns = [
    ...dimensions,
    ...data.metrics.map((metric, index): SummaryColumn => ({
      label: metric.property
        ? `${text.operators[metric.op]} · ${fieldLabel(metric.property)}`
        : text.operators[metric.op],
      valueType: metric.valueType,
      read: row => row.values[index],
      note: metric.precision ? text.precision(metric.precision) : undefined,
    })),
  ];
  const sorted = sort
    ? [...data.groups].sort((a, b) => {
        const column = columns[sort.index];
        const first = column.read(a),
          second = column.read(b);
        if (first === null || second === null) return Number(first === null) - Number(second === null);
        const comparison =
          column.valueType === 'decimal'
            ? compareDecimal(String(first), String(second))
            : typeof first === 'string' && typeof second === 'string'
              ? first.localeCompare(second, 'zh-CN')
              : Number(first) - Number(second);
        return sort.direction === 'ascending' ? comparison : -comparison;
      })
    : data.groups;

  if (!sorted.length)
    return (
      <p className="aggregate-empty" role="status">
        {data.matchedCount ? text.noGroups : text.noMatches}
      </p>
    );
  return (
    <div className="aggregate-table-scroll" data-view-scroll="">
      <table className="object-result-table aggregate-table" aria-label={text.summary}>
        <thead>
          <tr>
            {columns.map((column, index) => (
              <th
                key={index}
                aria-sort={sort?.index === index ? sort.direction : 'none'}
                className={index >= dimensions.length ? 'numeric-value' : undefined}
              >
                <button
                  type="button"
                  title={column.note ?? column.label}
                  aria-label={`${explorerText.sort} ${column.label}`}
                  onClick={() =>
                    setSort({
                      index,
                      direction: sort?.index === index && sort.direction === 'descending' ? 'ascending' : 'descending',
                    })
                  }
                >
                  {column.label}
                  {sort?.index === index && <small aria-hidden>{sort.direction === 'ascending' ? ' ↑' : ' ↓'}</small>}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map(row => (
            <tr key={JSON.stringify(row.key)}>
              {columns.map((column, index) => {
                const value = column.read(row);
                return (
                  <td key={index} className={index >= dimensions.length ? 'numeric-value' : undefined}>
                    <span
                      title={value === null ? text.noValue : String(value)}
                      aria-label={value === null ? text.noValue : undefined}
                    >
                      {formatAggregateValue(value, column)}
                    </span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
