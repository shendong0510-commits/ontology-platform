import { Tag } from '@blueprintjs/core';
import { useWorkspace } from '@/lib/state/context';
import { propertyLabel, resourceLabel } from '@/lib/text/displayLabels';
import {
  isRowsRead,
  metricLabels,
  showValue,
  type AggregateRead,
  type RelationRead,
  type RowsRead,
} from '@/lib/api/functionsApi';
import { relationLabel } from '@/lib/text/relationLabel';
import { route } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';
import { functionText as text } from '@/lib/text/uiText';

/** 关系计算的依据：聚合逐个对象列出是否计入，取行列出从哪里取、取了多少。 */
export function RelationReads({ reads }: { reads: RelationRead[] }) {
  const { profile, resources } = useWorkspace();
  const all = resources ?? [];
  return (
    <div className="function-relations">
      <h5>{text.relationEvidence}</h5>
      {reads.map((read, index) =>
        isRowsRead(read) ? (
          <Rows key={index} read={read} all={all} />
        ) : (
          <Aggregate key={index} read={read} all={all} profile={profile} />
        ),
      )}
    </div>
  );
}

function Rows({ read, all }: { read: RowsRead; all: Resource[] }) {
  const type = typeOf(all, read.path.at(-1)?.targetType ?? read.start.objectType ?? read.objectTypes[0]);
  const start = typeOf(all, read.start.objectType ?? '');
  const path = read.path.length ? relationLabel(all)(read.path) : '';
  const filters = read.filters.map(filter => {
    const name = propertyLabel(type, String(filter.property));
    return filter.op === 'between'
      ? `${name} ${showValue(filter.lower)} ～ ${showValue(filter.upper)}`
      : filter.op === 'isNull'
        ? `${name} ${text.isEmpty}`
        : `${name} ${symbol(String(filter.op))} ${showValue(filter.value)}`;
  });
  return (
    <section>
      <header>
        <span>
          {[start && resourceLabel(start), path].filter(Boolean).join(' · ') ||
            (type && resourceLabel(type)) ||
            read.input}
        </span>
        <small>{text.rowsLimit(read.maxRows)}</small>
        <strong>{text.rowsRead(read.rowCount)}</strong>
      </header>
      {filters.length > 0 && <p className="function-rows-filter">{filters.join('，')}</p>}
    </section>
  );
}

function Aggregate({ read, all, profile }: { read: AggregateRead; all: Resource[]; profile: string }) {
  const terminal = read.path.at(-1)?.targetType ?? '';
  return (
    <section>
      <header>
        <span>
          {metricLabels[read.metric.op] ?? read.metric.op}（{relationLabel(all)(read.path, read.metric.property)}
          {read.filter
            ? `，${propertyLabel(typeOf(all, terminal), read.filter.property)} ${symbol(read.filter.op)} ${showValue(read.filter.value)}`
            : ''}
          ）
        </span>
        <small>{text.matched(read.matchedCount, read.relatedCount)}</small>
        <strong>{showValue(read.result)}</strong>
      </header>
      <ul>
        {read.objects.map(item => (
          <li
            key={`${item.objectRef.objectType}:${String(item.objectRef.primaryKey)}`}
            className={item.matched ? undefined : 'is-excluded'}
          >
            <Tag minimal intent={item.matched ? 'success' : 'none'}>
              {item.matched ? text.counted : text.excluded}
            </Tag>
            <a
              href={route(profile, 'objects', {
                type: item.objectRef.objectType,
                pk: String(item.objectRef.primaryKey),
                view: 'full',
              })}
            >
              {String(item.objectRef.primaryKey)}
            </a>
            <span>
              {Object.entries(item.properties)
                .map(
                  ([name, value]) =>
                    `${propertyLabel(typeOf(all, item.objectRef.objectType), name)} ${showValue(value)}`,
                )
                .join('，')}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const typeOf = (all: Resource[], apiName: string) =>
  all.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
const symbol = (op: string) =>
  (({ eq: '=', ne: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥' }) as Record<string, string>)[op] ?? op;
