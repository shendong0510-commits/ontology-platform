import { Fragment, type ReactElement, useState } from 'react';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import type { ObjectDraft, ReviewFieldChange } from '../../../shared/api/generated';
import {
  buildDomainNameMap,
  classifyFieldChange,
  formatFieldPointerLabel,
  formatReviewFieldValue,
  getFieldDiffBadgeMeta,
} from '../../../shared/reviews/reviewFormatters';
import { IconChevronDown, IconChevronRight } from '../../../shared/ui/icons';
import styles from './ObjectHistoryTab.module.css';

interface ObjectHistoryDiffProps {
  document: ObjectDraft;
  fields: ReviewFieldChange[];
  restoring?: boolean;
  created?: boolean;
}

/** 与发布审阅共用字段名和值的翻译。恢复时方向固定为当前内容到目标版。 */
export function ObjectHistoryDiff({
  document,
  fields,
  restoring = false,
  created = false,
}: ObjectHistoryDiffProps): ReactElement {
  const session = useAuthenticatedSession();
  const [openProperty, setOpenProperty] = useState<number | null>(null);
  const domains = buildDomainNameMap(session.domains);
  const beforeProperties = new Map<string, string>();
  const afterProperties = new Map<string, string>();
  for (const property of document.properties ?? []) {
    if (property.stableId && property.name) {
      beforeProperties.set(property.stableId, property.name);
      afterProperties.set(property.stableId, property.name);
    }
  }
  const propertyNames = new Map<number, string>();
  const beforePropNames = new Map<number, string>();
  const afterPropNames = new Map<number, string>();
  const beforePropIds = new Map<number, string>();
  const afterPropIds = new Map<number, string>();
  const groups = new Map<number, ReviewFieldChange[]>();
  const creationValues = new Map<string, string>();
  const scopedLeaves = new Map<'code' | 'businessDate' | 'separator', ReviewFieldChange>();
  const main: ReviewFieldChange[] = [];
  for (const field of fields) {
    const { pointer, before, after } = field;
    const position = pointer.match(/^\/properties\/(\d+)\//)?.[1];
    if (created && after) creationValues.set(pointer, after);
    const name = after || before;
    if (position) {
      const propIndex = Number(position);
      if (pointer === '/properties/' + position + '/name') {
        if (name) propertyNames.set(propIndex, name);
        if (before) beforePropNames.set(propIndex, before);
        if (after) afterPropNames.set(propIndex, after);
      } else if (pointer === '/properties/' + position + '/stableId') {
        if (before) beforePropIds.set(propIndex, before);
        if (after) afterPropIds.set(propIndex, after);
      }
    }
    if (pointer === '/kind' || /\/(stableId|fieldId|schemaId|tableId)$/.test(pointer)) continue;
    // 已有接口改名会影响下游调用。创建时自动分配的名称无需逐个列出。
    if (pointer.endsWith('/apiName') && (!before || !after)) continue;
    if (created && (after === '[]' || after === '{}')) continue;
    const scopedMatch = pointer.match(/^\/scopedIdentifier\/(code|businessDate|separator)$/);
    if (scopedMatch) {
      scopedLeaves.set(scopedMatch[1] as 'code' | 'businessDate' | 'separator', field);
      continue;
    }
    if (created && position) {
      const index = Number(position);
      if (!groups.has(index)) groups.set(index, []);
      groups.get(index)?.push(field);
    } else {
      main.push(field);
    }
  }
  for (const [index, id] of beforePropIds) {
    const resolvedName = beforePropNames.get(index) ?? propertyNames.get(index);
    if (resolvedName) beforeProperties.set(id, resolvedName);
  }
  for (const [index, id] of afterPropIds) {
    const resolvedName = afterPropNames.get(index) ?? propertyNames.get(index);
    if (resolvedName) afterProperties.set(id, resolvedName);
  }
  const orderedScopedKeys = ['code', 'businessDate', 'separator'] as const;
  const hasCompleteScopedBundle =
    scopedLeaves.size === 3 && orderedScopedKeys.every((key) => scopedLeaves.has(key));
  if (!hasCompleteScopedBundle && scopedLeaves.size > 0) {
    for (const key of orderedScopedKeys) {
      const leaf = scopedLeaves.get(key);
      if (leaf) main.push(leaf);
    }
  }
  if (!main.length && !groups.size && !hasCompleteScopedBundle) {
    return <span className={styles.muted}>没有业务字段变化</span>;
  }
  const scopedBundleRow = hasCompleteScopedBundle
    ? (() => {
        const formatSide = (
          side: 'before' | 'after',
          propMap: ReadonlyMap<string, string>,
        ): string | undefined => {
          const parts: string[] = [];
          for (const key of orderedScopedKeys) {
            const leaf = scopedLeaves.get(key)!;
            const raw = leaf[side];
            if (raw !== undefined) {
              parts.push(
                `${formatFieldPointerLabel('/' + key)}：${formatReviewFieldValue(raw, leaf.pointer, domains, propMap)}`,
              );
            }
          }
          return parts.length > 0 ? parts.join('；') : undefined;
        };
        const beforeText = formatSide('before', beforeProperties);
        const afterText = formatSide('after', afterProperties);
        const rawChanged = orderedScopedKeys.some((key) => {
          const leaf = scopedLeaves.get(key)!;
          return leaf.before !== leaf.after;
        });
        const kind = classifyFieldChange({
          pointer: '/scopedIdentifier',
          before: beforeText,
          after: afterText,
        });
        const badge = getFieldDiffBadgeMeta(kind);
        const sameText = beforeText !== undefined && beforeText === afterText && rawChanged;
        return {
          kind,
          badge,
          before: beforeText ?? '—',
          after: sameText ? `${afterText}（已更改）` : (afterText ?? '—'),
        };
      })()
    : null;
  return (
    <table className={styles.diff} aria-label={restoring ? '恢复前后对比' : '字段变化'}>
      <thead>
        <tr>
          <th scope="col">字段</th>
          {!created && <th scope="col">变更</th>}
          {!created && <th scope="col">{restoring ? '当前值' : '改前'}</th>}
          <th scope="col">{created ? '值' : restoring ? '恢复后' : '改后'}</th>
        </tr>
      </thead>
      <tbody>
        {main.map((field, index) => {
          const kind = classifyFieldChange(field);
          const badge = getFieldDiffBadgeMeta(kind);
          const label = formatFieldPointerLabel(field.pointer);
          const position = field.pointer.match(/^\/properties\/(\d+)\//)?.[1];
          const name = position && (
            propertyNames.get(Number(position)) ??
            (restoring ? document.properties?.[Number(position)]?.name : undefined)
          );
          const before = formatReviewFieldValue(field.before, field.pointer, domains, beforeProperties);
          const afterRaw = formatReviewFieldValue(field.after, field.pointer, domains, afterProperties);
          const after =
            kind === 'changed' && before === afterRaw && field.before !== field.after
              ? `${afterRaw}（已更改）`
              : afterRaw;
          return (
            <tr key={field.pointer + index}>
              <td>{name ? label.replace(/^属性 · 第 \d+ 项/, `属性「${name}」`) : label}</td>
              {!created && (
                <>
                  <td className={styles.kind} data-kind={kind}>
                    <span aria-hidden="true">{badge.symbol} </span>{badge.label}
                  </td>
                  <td className={styles.muted}>{kind === 'changed' ? <del>{before}</del> : before}</td>
                </>
              )}
              <td>{after}</td>
            </tr>
          );
        })}
        {scopedBundleRow && (
          <tr key="/scopedIdentifier">
            <td>{formatFieldPointerLabel('/scopedIdentifier')}</td>
            {!created && (
              <>
                <td className={styles.kind} data-kind={scopedBundleRow.kind}>
                  <span aria-hidden="true">{scopedBundleRow.badge.symbol} </span>
                  {scopedBundleRow.badge.label}
                </td>
                <td className={styles.muted}>
                  {scopedBundleRow.kind === 'changed' ? (
                    <del>{scopedBundleRow.before}</del>
                  ) : (
                    scopedBundleRow.before
                  )}
                </td>
              </>
            )}
            <td>{scopedBundleRow.after}</td>
          </tr>
        )}
        {[...groups].sort(([left], [right]) => left - right).map(([index, entries]) => {
          const prefix = `/properties/${index}`;
          const name = propertyNames.get(index) ?? `第 ${index + 1} 项`;
          const id = creationValues.get(prefix + '/stableId');
          const type = creationValues.get(prefix + '/baseType');
          const summary = [
            type && formatReviewFieldValue(type, prefix + '/baseType'),
            id && id === creationValues.get('/primaryKey') && '主键',
            id && id === creationValues.get('/title') && '标题',
            creationValues.get(prefix + '/source/required') === 'true' && '必填',
          ].filter(Boolean).join(' · ');
          const open = openProperty === index;
          const Toggle = open ? IconChevronDown : IconChevronRight;
          return (
            <Fragment key={prefix}>
              <tr className={styles.property}>
                <td>
                  <button type="button" className={styles.toggle} aria-expanded={open}
                    onClick={() => setOpenProperty(open ? null : index)}>
                    <Toggle size={15} /> 属性 · {name}
                  </button>
                </td>
                <td>{summary || '—'}</td>
              </tr>
              {open && entries.map((entry) => (
                <tr className={styles.subrow} key={entry.pointer}>
                  <td>{formatFieldPointerLabel(entry.pointer.slice(prefix.length))}</td>
                  <td>{formatReviewFieldValue(entry.after, entry.pointer, domains, afterProperties)}</td>
                </tr>
              ))}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
