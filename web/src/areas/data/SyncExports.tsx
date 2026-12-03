import { showTime } from '@/lib/text/time';
import { Button, Checkbox, Dialog, DialogBody, DialogFooter } from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import { ApiError, useLoad } from '@/lib/api/api';
import { CopyValue, ErrorView, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { DeleteButton } from '@/kit/DeleteButton';
import { resourceLabel } from '@/lib/text/displayLabels';
import { indexed, type syncApi, type SyncItem } from './syncApi';
import { syncText as text, ui } from '@/lib/text/uiText';

/** 把对象库里的对象（含平台里改过的）导出成 DuckDB 文件，供分析或回流数仓。 */
export function SyncExports({ api }: { api: ReturnType<typeof syncApi> }) {
  const { profile, resources } = useWorkspace();
  const [generation, setGeneration] = useState(0);
  const [open, setOpen] = useState(false);
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const [items, status] = await Promise.all([api.exports(signal), api.status(signal)]);
      return {
        items,
        types: status.filter(
          item => item.kind === 'objectType' && (item.state === 'editOnly' || (indexed(item) && !!item.indexVersion)),
        ),
      };
    },
    [api],
  );
  const load = useLoad(`sync-exports:${profile}:${generation}`, loader, true);
  const label = (apiName: string) => {
    const doc = resources?.find(value => value.kind === 'objectType' && value.apiName === apiName);
    return doc ? resourceLabel(doc) : apiName;
  };
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  const { items, types } = load.data;
  const start = (
    <Button intent="primary" icon="export" disabled={!types.length} onClick={() => setOpen(true)}>
      {text.newExport}
    </Button>
  );
  return (
    <>
      {items.length > 0 && (
        <div className="sync-tools sync-export-tools">
          <p className="muted">{text.exportNote}</p>
          {start}
        </div>
      )}
      {items.length ? (
        <div className="table-scroll">
          <table className="data-table sync-table" aria-label={text.tabExports}>
            <thead>
              <tr>
                <th>{text.exportColumns.file}</th>
                <th>{text.exportColumns.types}</th>
                <th className="is-number">{text.exportColumns.rows}</th>
                <th className="is-number">{text.exportColumns.size}</th>
                <th>{text.exportColumns.time}</th>
                <th aria-label={text.deleteExport} />
              </tr>
            </thead>
            <tbody>
              {items.map(item => (
                <tr key={item.id}>
                  <td>
                    <CopyValue value={`exports/${item.fileName}`} label={text.exportColumns.file} />
                  </td>
                  <td title={item.tables.map(table => `${label(table.objectType)} ${table.rowCount}`).join('，')}>
                    {item.tables
                      .slice(0, 3)
                      .map(table => label(table.objectType))
                      .join('、')}
                    {item.tables.length > 3 ? text.more(item.tables.length) : ''}
                  </td>
                  <td className="is-number">{item.rowCount.toLocaleString('zh-CN')}</td>
                  <td className="is-number">{size(item.bytes)}</td>
                  <td>{when(item.exportedAt)}</td>
                  <td className="sync-action">
                    <DeleteButton
                      icon
                      path={`/sync/exports/${encodeURIComponent(item.id)}`}
                      name={item.fileName}
                      note={text.deleteNote}
                      onDone={() => setGeneration(n => n + 1)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <State
          icon="export"
          title={text.noExports}
          description={types.length ? text.exportNote : text.nothingIndexed}
          action={start}
        />
      )}
      {open && (
        <ExportDialog
          api={api}
          types={types}
          label={label}
          onClose={() => setOpen(false)}
          onDone={() => {
            setOpen(false);
            setGeneration(n => n + 1);
          }}
        />
      )}
    </>
  );
}

function ExportDialog({
  api,
  types,
  label,
  onClose,
  onDone,
}: {
  api: ReturnType<typeof syncApi>;
  types: SyncItem[];
  label: (apiName: string) => string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { notify } = useWorkspace();
  const [chosen, setChosen] = useState(() => new Set(types.map(item => item.target)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  // 选择不变时重试用同一把键，不会多出一份文件。
  const [key, setKey] = useState(() => crypto.randomUUID());
  const choose = (next: Set<string>) => {
    setChosen(next);
    setKey(crypto.randomUUID());
  };
  const toggle = (name: string) => {
    const next = new Set(chosen);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    choose(next);
  };
  async function run() {
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.export([...chosen], key);
      notify(text.exported(result.rowCount, result.fileName));
      onDone();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.failed, '—'));
      if (caught instanceof ApiError && caught.status) setKey(crypto.randomUUID());
    } finally {
      setBusy(false);
    }
  }
  const all = chosen.size === types.length;
  return (
    <Dialog
      isOpen
      title={text.newExport}
      className="sync-export-dialog"
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <DialogBody>
        <Checkbox
          checked={all}
          indeterminate={chosen.size > 0 && !all}
          onChange={() => choose(new Set(all ? [] : types.map(item => item.target)))}
        >
          {text.chooseAll(types.length)}
        </Checkbox>
        <ul className="sync-export-types">
          {types.map(item => (
            <li key={item.target}>
              <Checkbox checked={chosen.has(item.target)} onChange={() => toggle(item.target)}>
                {label(item.target)}
                <code>{item.target}</code>
              </Checkbox>
              <span className="muted">
                {item.rowCount == null ? text.states[item.state] : text.rows(item.rowCount)}
              </span>
            </li>
          ))}
        </ul>
        <p className="muted">{text.exportWhere}</p>
        {error && <ErrorView error={error} retry={() => void run()} />}
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button disabled={busy} onClick={onClose}>
              {ui.cancel}
            </Button>
            <Button intent="primary" loading={busy} disabled={!chosen.size} onClick={() => void run()}>
              {text.doExport(chosen.size)}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}

function size(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
function when(value: string) {
  return showTime(value);
}
