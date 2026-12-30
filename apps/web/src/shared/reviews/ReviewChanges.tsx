import { useState } from 'react';
import { groupReviewChanges, type ReviewChangeContext, type ReviewRow } from './reviewChangeRows';
import styles from './ReviewChanges.module.css';

interface ChangeTableProps {
  title: string;
  rows: ReviewRow[];
  difference: ReviewChangeContext['item']['difference'];
  technical?: boolean;
}

function ChangeTable({ title, rows, difference, technical }: ChangeTableProps) {
  const adding = difference === 'created';
  const removing = difference === 'removed';
  return (
    <table className={styles.table} aria-label={title}>
      <thead>
        <tr>
          <th scope="col">{title}</th>
          {!adding && <th scope="col">改前</th>}
          {!removing && <th scope="col">{adding ? '值' : '改后'}</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map(({ label, before, after }, index) => (
          <tr key={index} data-testid={technical ? undefined : 'review-diff-row'}>
            <th scope="row">{label}</th>
            {!adding && (
              <td className={styles.before}>
                {before === undefined ? '—' : <del>{before}</del>}
              </td>
            )}
            {!removing && (
              <td>{after === undefined ? '—' : adding ? after : <ins>{after}</ins>}</td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ReviewChanges(context: ReviewChangeContext) {
  const { item } = context;
  const groups = groupReviewChanges(context);
  const [showDetails, setShowDetails] = useState(groups.length === 0);
  return (
    <>
      {groups.map(({ name, rows }) => (
        <ChangeTable key={name} title={name} rows={rows} difference={item.difference} />
      ))}
      <details
        className={styles.technical}
        open={showDetails}
        onToggle={(event) => setShowDetails(event.currentTarget.open)}
      >
        <summary>技术明细（{item.fields.length}）</summary>
        {showDetails && (
          <ChangeTable
            title="字段路径"
            rows={item.fields.map((field) => ({ ...field, label: field.pointer }))}
            difference={item.difference}
            technical
          />
        )}
      </details>
    </>
  );
}
