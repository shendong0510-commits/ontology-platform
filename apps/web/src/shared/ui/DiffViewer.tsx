// 差异对比部件：按定义与字段清晰展示改前与改后内容，以不同符号和文字区分新增、删除与修改。
import type { ReactElement } from 'react';
import { cx } from './cx';
import { EmptyState } from './EmptyState';
import styles from './DiffViewer.module.css';

export type DiffChangeKind = 'added' | 'removed' | 'changed';
export type DiffScalar = string | number | boolean | null | undefined;

export interface DiffFieldChange {
  field: string;
  label?: string;
  kind: DiffChangeKind;
  before?: DiffScalar;
  after?: DiffScalar;
}

export interface DiffDefinitionEntry {
  id: string;
  category?: string;
  name: string;
  kind: DiffChangeKind;
  fields: readonly DiffFieldChange[];
}

export interface DiffSummary {
  added: number;
  changed: number;
  removed: number;
}

export interface DiffViewerProps {
  entries: readonly DiffDefinitionEntry[];
  layout?: 'side-by-side' | 'inline';
  emptyMessage?: string;
  'aria-label'?: string;
  className?: string;
}

const KIND_META: Record<
  DiffChangeKind,
  { symbol: string; label: string; className: string }
> = {
  added: { symbol: '+', label: '新增', className: styles.kindAdded },
  removed: { symbol: '−', label: '删除', className: styles.kindRemoved },
  changed: { symbol: '~', label: '修改', className: styles.kindChanged },
};

/** 统计差异列表中新增、修改与删除的定义条目数量。 */
export function summarizeDiffEntries(entries: readonly DiffDefinitionEntry[]): DiffSummary {
  const summary: DiffSummary = { added: 0, changed: 0, removed: 0 };
  for (const entry of entries) {
    summary[entry.kind] += 1;
  }
  return summary;
}

/** 将改前或改后的字段值格式化为可读文本；空值统一显示为破折号。 */
export function formatDiffValue(value: DiffScalar): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  return String(value);
}

/** 渲染带专属符号与中文文案的变更标记，确保不单靠颜色区分三类改动。 */
function DiffBadge({ kind }: { kind: DiffChangeKind }): ReactElement {
  const meta = KIND_META[kind];
  return (
    <span className={cx(styles.badge, meta.className)} data-diff-kind={kind}>
      <span className={styles.badgeSymbol} aria-hidden="true">
        {meta.symbol}
      </span>
      <span>{meta.label}</span>
    </span>
  );
}

/** 渲染定义级与字段级差异对比视图，支持并排和行内两种排布。 */
export function DiffViewer({
  entries,
  layout = 'side-by-side',
  emptyMessage = '当前没有可对比的改动。',
  'aria-label': ariaLabel = '差异对比',
  className,
}: DiffViewerProps): ReactElement {
  if (entries.length === 0) {
    return <EmptyState message={emptyMessage} className={className} />;
  }

  const summary = summarizeDiffEntries(entries);

  return (
    <section aria-label={ariaLabel} className={cx(styles.root, className)}>
      <div className={styles.summaryBar} aria-label="改动统计">
        <span className={styles.summaryItem}>新增 {summary.added}</span>
        <span className={styles.summaryItem}>修改 {summary.changed}</span>
        <span className={styles.summaryItem}>删除 {summary.removed}</span>
      </div>

      {entries.map((entry) => (
        <article
          key={entry.id}
          className={styles.entry}
          data-diff-entry={entry.id}
          data-diff-kind={entry.kind}
        >
          <header className={styles.entryHeader}>
            <div className={styles.entryTitleGroup}>
              {entry.category && <span className={styles.category}>{entry.category}</span>}
              <h3 className={styles.entryName}>{entry.name}</h3>
            </div>
            <DiffBadge kind={entry.kind} />
          </header>

          {layout === 'side-by-side' ? (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col">字段</th>
                    <th scope="col">变更</th>
                    <th scope="col">改前</th>
                    <th scope="col">改后</th>
                  </tr>
                </thead>
                <tbody>
                  {entry.fields.map((field) => (
                    <tr key={field.field} data-field-diff-kind={field.kind}>
                      <td>
                        <div className={styles.fieldName}>
                          <span className={styles.fieldLabel}>{field.label ?? field.field}</span>
                          {field.label && field.label !== field.field && (
                            <span className={styles.fieldKey}>{field.field}</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <DiffBadge kind={field.kind} />
                      </td>
                      <td
                        className={cx(
                          styles.valueCell,
                          field.kind === 'removed' ? styles.valueRemoved : styles.valueBefore,
                        )}
                      >
                        {formatDiffValue(field.before)}
                      </td>
                      <td
                        className={cx(
                          styles.valueCell,
                          field.kind === 'added'
                            ? styles.valueAdded
                            : field.kind === 'changed'
                              ? styles.valueChanged
                              : styles.valueBefore,
                        )}
                      >
                        {formatDiffValue(field.after)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className={styles.inlineList}>
              {entry.fields.map((field) => (
                <div
                  key={field.field}
                  className={styles.inlineRow}
                  data-field-diff-kind={field.kind}
                >
                  <div className={styles.inlineHead}>
                    <span className={styles.fieldLabel}>{field.label ?? field.field}</span>
                    <DiffBadge kind={field.kind} />
                  </div>
                  {field.kind !== 'added' && (
                    <div className={styles.inlineLine}>
                      <span className={styles.inlineTag}>改前：</span>
                      <span
                        className={cx(
                          styles.valueCell,
                          field.kind === 'removed' ? styles.valueRemoved : styles.valueBefore,
                        )}
                      >
                        {formatDiffValue(field.before)}
                      </span>
                    </div>
                  )}
                  {field.kind !== 'removed' && (
                    <div className={styles.inlineLine}>
                      <span className={styles.inlineTag}>改后：</span>
                      <span
                        className={cx(
                          styles.valueCell,
                          field.kind === 'added' ? styles.valueAdded : styles.valueChanged,
                        )}
                      >
                        {formatDiffValue(field.after)}
                      </span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </article>
      ))}
    </section>
  );
}
