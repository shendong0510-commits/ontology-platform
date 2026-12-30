import { type ReactElement, useEffect, useRef, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import type { TableMapping } from '../../shared/api/dataTables';
import { canReadModelingForDomainId, getDefinition } from '../../shared/api/definitions';
import { type ObjectResult, queryObjects } from '../../shared/api/objects';
import { ApiProblemError, isAbortOrStaleError } from '../../shared/api/requests';
import type { TablePreviewSlotContext } from '../../shared/data-assets';
import { Button } from '../../shared/ui/Button';
import { Select } from '../../shared/ui/Select';
import styles from './TableObjectPreview.module.css';

interface PreviewColumn {
  apiName: string;
  property: string;
  sourceName: string;
  nativeType: string;
}

type PreviewState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'unavailable'; message: string }
  | { kind: 'ready'; result: ObjectResult; columns: PreviewColumn[] };

function formatPreviewValue(value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  return String(value);
}

function ResultTable({
  result,
  columns,
}: {
  result: ObjectResult;
  columns: readonly PreviewColumn[];
}): ReactElement {
  const visible = columns.filter((column) =>
    !result.withheld.some((entry) => entry.property === column.apiName) &&
    result.items.some((row) => Object.hasOwn(row.properties, column.apiName)),
  );
  if (!result.items.length || !visible.length) {
    return <p role="status" className={styles.message}>当前没有可预览的数据。</p>;
  }
  return (
    <>
      <div className={styles.caption}>
        发布 {result.release} · {result.items.length} 行
        {result.rowScope.some((scope) => scope.rows === 'plants') && ' · 仅限授权范围'}
        {result.freshness.some((entry) => entry.stale) && ' · 数据陈旧'}
        {result.issues.length > 0 && ' · 部分值存在质量问题'}
      </div>
      <div className={styles.viewport} tabIndex={0} role="region" aria-label="对象数据预览">
        <table className={styles.previewTable}>
          <thead>
            <tr>
              <th scope="col">行</th>
              {visible.map((column) => (
                <th scope="col" key={column.apiName}>
                  {column.sourceName}
                  <span>{column.nativeType} · {column.property}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.items.map((row, index) => (
              <tr key={index}>
                <th scope="row">{index + 1}</th>
                {visible.map((column) => {
                  const text = formatPreviewValue(row.properties[column.apiName]);
                  return <td key={column.apiName} title={text}>{text}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** 浏览表的权限只覆盖目录和统计。用户主动展开时按发布版对象的访问范围读取映射列。 */
export function TableObjectPreview({
  table,
  columns,
  mappings,
}: TablePreviewSlotContext): ReactElement | null {
  const session = useAuthenticatedSession();
  const client = useRequestClient();
  const { queryScope } = useWorkspace();
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState>({ kind: 'idle' });
  const pending = useRef<AbortController | null>(null);
  const ontology = session.settings.ontology?.trim();
  const choices = mappings.filter((mapping) => mapping.columns.length > 0);
  const choice = choices.find((entry) => entry.definitionId === selected) ?? choices[0];

  useEffect(() => () => pending.current?.abort(), []);

  function close(): void {
    pending.current?.abort();
    pending.current = null;
    setPreview({ kind: 'idle' });
  }

  async function read(mapping: TableMapping): Promise<void> {
    if (!ontology) {
      return;
    }
    pending.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    setPreview({ kind: 'loading' });
    try {
      const record = await getDefinition(client, mapping.definitionId, { signal });
      if (signal.aborted) {
        return;
      }
      const doc = record.data.document;
      if (
        !doc || doc.kind !== 'objectType' || doc.stableId !== mapping.definitionId ||
        record.data.revision !== undefined || !doc.apiName ||
        !canReadModelingForDomainId(session, doc.domainId)
      ) {
        setPreview({ kind: 'unavailable', message: '请选择可见的已发布对象映射。' });
        return;
      }
      const mappedColumns: PreviewColumn[] = [];
      const allowed = new Set(mapping.columns);
      for (const property of doc.properties ?? []) {
        const source = property.source;
        if (!property.apiName || source?.kind !== 'column' || source.tableId !== table.id) {
          continue;
        }
        const column = columns.find((item) =>
          item.name === source.name && (source.fieldId == null || item.fieldId === source.fieldId),
        );
        if (!column || !allowed.has(column.name)) {
          continue;
        }
        mappedColumns.push({
          apiName: property.apiName,
          property: property.name || property.apiName,
          sourceName: column.name,
          nativeType: column.nativeType,
        });
      }
      if (!mappedColumns.length) {
        setPreview({ kind: 'unavailable', message: '当前表没有可预览的已发布映射列。' });
        return;
      }
      const result = await queryObjects(client, {
        ontology,
        release: queryScope.release ?? undefined,
        objectSet: { objectType: doc.apiName },
        select: mappedColumns.map((column) => column.apiName),
        pageSize: 20,
      }, signal);
      if (!signal.aborted) {
        setPreview({ kind: 'ready', result, columns: mappedColumns });
      }
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      if (isAbortOrStaleError(error)) {
        setPreview({ kind: 'idle' });
        return;
      }
      const problem = error instanceof ApiProblemError ? error.problem : null;
      setPreview({
        kind: 'unavailable',
        message: problem?.status === 403 ? '无权预览该对象的数据。'
          : problem?.detail || '未能读取对象数据，请重试。',
      });
    }
  }

  if (!ontology || !choice) {
    return null;
  }
  const open = preview.kind !== 'idle';
  return (
    <section className={styles.preview} aria-label="已发布映射样本">
      <div className={styles.bar}>
        <span>已发布对象</span>
        {choices.length > 1 ? (
          <Select
            aria-label="选择预览映射"
            size="sm"
            value={choice.definitionId}
            options={choices.map((entry) => ({ value: entry.definitionId, label: entry.name }))}
            onValueChange={(next) => {
              close();
              setSelected(next);
            }}
          />
        ) : (
          <strong>{choice.name}</strong>
        )}
        <Button
          kind="secondary"
          size="sm"
          aria-expanded={open}
          onClick={() => open ? close() : void read(choice)}
        >
          {open ? '收起预览' : '预览数据'}
        </Button>
      </div>
      {preview.kind === 'loading' && <p role="status" className={styles.message}>正在读取…</p>}
      {preview.kind === 'unavailable' && <p role="status" className={styles.message}>{preview.message}</p>}
      {preview.kind === 'ready' && <ResultTable result={preview.result} columns={preview.columns} />}
    </section>
  );
}
