import { copy } from '@/lib/text/uiText';
import { Button, Callout, HTMLSelect, Icon, Spinner, Tag, type IconName } from '@blueprintjs/core';
import {
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  useReactTable,
  type ColumnDef,
} from '@tanstack/react-table';
import { useState, type ReactNode } from 'react';
import { ApiError } from '@/lib/api/api';
import { fields, statuses, ui } from '@/lib/text/uiText';
import { preference, setPreference } from '@/lib/state/storage';
import { route } from '@/lib/state/router';

export function State({
  title,
  description,
  action,
  icon = 'info-sign',
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  icon?: IconName;
}) {
  return (
    <div className="state-view">
      <Icon icon={icon} size={20} />
      <h2>{title}</h2>
      {description && <p>{description}</p>}
      {action}
    </div>
  );
}
export function Loading() {
  return (
    <div className="loading" role="status">
      <Spinner size={18} />
      <span>{ui.loading}</span>
    </div>
  );
}
export function ErrorView({ error, retry }: { error: ApiError; retry: () => void }) {
  return (
    <Callout
      intent={error.status === 403 ? 'warning' : 'danger'}
      title={error.status === 403 ? ui.noPermission : copy.c357}
      className="error-view"
    >
      <p>{errorMessage(error)}</p>
      {error.details?.length ? (
        <ul className="error-details">
          {error.details.slice(0, 8).map((detail, index) => (
            <li key={index}>
              {detail.code ? <code>{String(detail.code)}</code> : null}
              {detail.apiName ? <strong>{String(detail.apiName)}</strong> : null}
              {detail.path ? <code>{String(detail.path)}</code> : null}
              {detail.releaseKey ? <code>{String(detail.releaseKey)}</code> : null}
              {detail.message ? <span>{String(detail.message)}</span> : null}
              {detail.suggestedFix ? <small>{String(detail.suggestedFix)}</small> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="error-reference">
        <code>{error.code}</code>
        <span>requestId：{error.requestId}</span>
        <Button small onClick={retry}>
          {ui.retry}
        </Button>
      </div>
    </Callout>
  );
}
function errorMessage(error: ApiError) {
  return error.code === 'UNEXPECTED' ? error.message : (uiErrors[error.code] ?? error.message);
}
import { errors as uiErrors } from '@/lib/text/uiText';
export function Status({ value }: { value: string }) {
  const intent = ['invalid', 'rejected'].includes(value)
    ? 'danger'
    : ['stale', 'partial'].includes(value)
      ? 'warning'
      : ['healthy', 'merged', 'approved'].includes(value)
        ? 'success'
        : 'none';
  return (
    <Tag minimal intent={intent}>
      {statuses[value] ?? value}
    </Tag>
  );
}
export function Heading({
  title,
  layer,
  status,
  actions,
}: {
  title: string;
  layer?: string;
  status?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div className="heading-title">
        <h1 title={title}>{title}</h1>
        {layer && <span className="layer-label">{layer}</span>}
        {status && <Status value={status} />}
      </div>
      <div className="heading-actions">{actions}</div>
    </div>
  );
}
export function UnknownWorkspace({ profile }: { profile: string }) {
  return (
    <>
      <Heading title={copy.c019} />
      <State
        title={copy.c019}
        icon="help"
        description={copy.c358}
        action={<a href={route(profile, 'catalog')}>{copy.c359}</a>}
      />
    </>
  );
}
export function CopyValue({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="copy-value">
      <code title={value}>{value}</code>
      <Button
        small
        variant="minimal"
        icon={copied ? 'tick' : 'duplicate'}
        aria-label={copy.c360(label)}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
          } catch {
            window.prompt(copy.c361, value);
          }
        }}
      />
    </span>
  );
}
export function Table<T>({
  data,
  columns,
  label,
  empty,
  preferenceKey,
  page = 0,
  onPage,
  rowClass,
}: {
  data: T[];
  columns: ColumnDef<T>[];
  label: string;
  empty?: ReactNode;
  preferenceKey?: string;
  page?: number;
  onPage?: (page: number) => void;
  rowClass?: (row: T) => string | undefined;
}) {
  const [visibility, setVisibility] = useState<Record<string, boolean>>(() =>
    preferenceKey ? preference(preferenceKey, {}) : {},
  );
  const table = useReactTable({
    data,
    columns,
    state: {
      columnVisibility: visibility,
      pagination: { pageIndex: Math.min(page, Math.max(0, Math.ceil(data.length / 50) - 1)), pageSize: 50 },
    },
    onColumnVisibilityChange: update => {
      const next = typeof update === 'function' ? update(visibility) : update;
      setVisibility(next);
      if (preferenceKey) setPreference(preferenceKey, next);
    },
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  });
  return (
    <div className="data-table-section">
      {preferenceKey && (
        <details className="column-settings">
          <summary>{copy.c362}</summary>
          <div>
            {table.getAllLeafColumns().map(column => (
              <label key={column.id}>
                <input
                  type="checkbox"
                  checked={column.getIsVisible()}
                  disabled={!column.getCanHide()}
                  onChange={column.getToggleVisibilityHandler()}
                />
                {typeof column.columnDef.header === 'string'
                  ? column.columnDef.header
                  : (fields[column.id] ?? column.id)}
              </label>
            ))}
          </div>
        </details>
      )}
      {data.length ? (
        <div className="table-scroll">
          <table className="data-table" aria-label={label}>
            <thead>
              {table.getHeaderGroups().map(group => (
                <tr key={group.id}>
                  {group.headers.map(header => (
                    <th key={header.id}>{flexRender(header.column.columnDef.header, header.getContext())}</th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody>
              {table.getRowModel().rows.map(row => (
                <tr key={row.id} className={rowClass?.(row.original)}>
                  {row.getVisibleCells().map(cell => (
                    <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        (empty ?? <State title={copy.c363} description={copy.c364} icon="search" />)
      )}
      {data.length > 0 && (
        <footer className="list-footer">
          <span>
            {data.length} {copy.c365}
            {data.length > 50 ? copy.c366 : ''}
          </span>
          {data.length > 50 && (
            <div>
              <Button small disabled={!table.getCanPreviousPage()} onClick={() => onPage?.(Math.max(0, page - 1))}>
                {copy.c367}
              </Button>
              <span>
                {page + 1} / {table.getPageCount()}
              </span>
              <Button small disabled={!table.getCanNextPage()} onClick={() => onPage?.(page + 1)}>
                {copy.c368}
              </Button>
            </div>
          )}
        </footer>
      )}
    </div>
  );
}
export function SelectField({
  label,
  value,
  options,
  onChange,
  id,
  disabled,
  helper,
}: {
  label: string;
  value: string;
  options: { label: string; value: string }[];
  onChange: (value: string) => void;
  id?: string;
  disabled?: boolean;
  helper?: string;
}) {
  return (
    <label className="select-field">
      {label}
      <HTMLSelect
        id={id}
        value={value}
        disabled={disabled}
        options={options}
        onChange={event => onChange(event.target.value)}
      />
      {helper && <small>{helper}</small>}
    </label>
  );
}
