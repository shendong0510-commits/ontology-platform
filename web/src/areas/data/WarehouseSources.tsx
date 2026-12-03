import { Button, Dialog, DialogBody, DialogFooter, FormGroup, InputGroup, Tag } from '@blueprintjs/core';
import type { ColumnDef } from '@tanstack/react-table';
import { useCallback, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, prefix, request, useLoad } from '@/lib/api/api';
import { timeLabel } from './bindingModel';
import type { WarehouseSource, WarehouseSourceList } from '@/lib/model/bindingTypes';
import { CopyValue, ErrorView, Loading, State, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { displayLabel } from '@/lib/text/displayLabels';
import { DeleteButton } from '@/kit/DeleteButton';
import { route, updateParams, useDirty } from '@/lib/state/router';
import { ui, warehouseText as text, deleteText } from '@/lib/text/uiText';

export function WarehouseSources({ canWrite, onCatalogChange }: { canWrite: boolean; onCatalogChange: () => void }) {
  const { profile, token, params, notify } = useWorkspace();
  const [registering, setRegistering] = useState(false);
  const loader = useCallback(
    (signal: AbortSignal) =>
      request<WarehouseSourceList>(prefix(profile) + '/sources', token, 'GET', undefined, signal),
    [profile, token],
  );
  const load = useLoad(profile + ':' + token, loader);
  const items = load.data?.data.items ?? [];
  const sourceId = params.get('source');
  const focusSource = (id: string) => {
    requestAnimationFrame(() => document.getElementById('warehouse-source-' + id)?.focus({ preventScroll: true }));
  };
  const selected = items.find(item => item.sourceId === sourceId);
  const update = (changes: Record<string, string | undefined>, permitDirty = false) =>
    updateParams(params, changes, profile, 'bindings', permitDirty);
  const closeRegistration = () => {
    setRegistering(false);
    requestAnimationFrame(() => document.getElementById('warehouse-register-source')?.focus({ preventScroll: true }));
  };
  const accept = (source: WarehouseSource) => {
    load.updateData(previous => {
      const existing = previous.data.items;
      const present = existing.some(entry => entry.sourceId === source.sourceId);
      const next = present
        ? existing.map(entry => (entry.sourceId === source.sourceId ? source : entry))
        : [...existing, source];
      return { ...previous, data: { items: next, total: next.length } };
    });
    onCatalogChange();
  };
  const columns: ColumnDef<WarehouseSource>[] = [
    {
      header: text.sourceName,
      accessorKey: 'displayName',
      cell: ({ row }) => {
        const label = displayLabel(row.original.displayName, row.original.fileName);
        return (
          <a
            id={'warehouse-source-' + row.original.sourceId}
            className="resource-name"
            title={label}
            aria-current={row.original.sourceId === sourceId ? 'true' : undefined}
            href={route(profile, 'bindings', { ...Object.fromEntries(params), source: row.original.sourceId })}
          >
            {label}
          </a>
        );
      },
    },
    {
      header: text.fileName,
      accessorKey: 'fileName',
      cell: ({ row }) => <code title={row.original.fileName}>{row.original.fileName}</code>,
    },
    { header: text.tableCount, accessorKey: 'tableCount' },
    {
      header: text.observedAt,
      accessorKey: 'observedAt',
      cell: ({ row }) => (
        <time title={row.original.observedAt} dateTime={row.original.observedAt}>
          {timeLabel(row.original.observedAt)}
        </time>
      ),
    },
  ];
  return (
    <section className="warehouse-workspace" aria-label={text.sources}>
      <div className="warehouse-toolbar">
        <h2>{text.registeredSources}</h2>
        {canWrite ? (
          <Button
            id="warehouse-register-source"
            icon="add"
            intent="primary"
            disabled={!load.data}
            onClick={() => setRegistering(true)}
          >
            {text.register}
          </Button>
        ) : (
          <span className="muted">{text.editPermission}</span>
        )}
      </div>
      {load.error ? (
        <ErrorView error={load.error} retry={load.retry} />
      ) : !load.data ? (
        <Loading />
      ) : (
        <div className={sourceId ? 'warehouse-source-grid has-selection' : 'warehouse-source-grid'}>
          <Table
            label={text.registeredSources}
            data={items}
            columns={columns}
            page={Number(params.get('sourcePage') ?? 0)}
            onPage={page => update({ sourcePage: String(page) })}
            empty={<State title={text.noSources} description={text.noSourcesNext} icon="folder-open" />}
          />
          {selected ? (
            <SourceDetail
              key={selected.sourceId}
              source={selected}
              canWrite={canWrite}
              onSaved={accept}
              onDeleted={() => {
                load.retry();
                onCatalogChange();
                update({ source: undefined });
              }}
              onClose={() => {
                if (update({ source: undefined })) focusSource(selected.sourceId);
              }}
            />
          ) : (
            sourceId && (
              <State
                title={text.missingSource}
                action={<Button onClick={() => update({ source: undefined })}>{text.backToSources}</Button>}
              />
            )
          )}
        </div>
      )}
      {registering && (
        <SourceRegistration
          onClose={closeRegistration}
          onSaved={source => {
            accept(source);
            closeRegistration();
            update({ source: source.sourceId }, true);
            notify(text.registered(source.tableCount));
          }}
        />
      )}
    </section>
  );
}

function SourceDetail({
  source,
  canWrite,
  onSaved,
  onDeleted,
  onClose,
}: {
  source: WarehouseSource;
  canWrite: boolean;
  onSaved: (source: WarehouseSource) => void;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const { profile, token, params, notify } = useWorkspace();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<ApiError>();
  const label = displayLabel(source.displayName, source.fileName);
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setError(undefined);
    try {
      const result = (
        await request<WarehouseSource>(
          prefix(profile) + '/sources/' + encodeURIComponent(source.sourceId) + '/refresh',
          token,
          'POST',
          {},
        )
      ).data;
      onSaved(result);
      notify(text.refreshed(displayLabel(result.displayName, result.fileName), result.tableCount));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.refreshFailed, '—'));
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <aside className="warehouse-source-detail" aria-label={label}>
      <div className="warehouse-toolbar">
        <h3 title={label}>{label}</h3>
        <Button small variant="minimal" icon="cross" aria-label={text.backToSources} onClick={onClose} />
      </div>
      <div className="warehouse-source-actions">
        <Tag minimal>{text.readOnly}</Tag>
        {canWrite && (
          <Button small icon="refresh" loading={refreshing} onClick={() => void refresh()}>
            {text.refresh}
          </Button>
        )}
        {canWrite && (
          <DeleteButton
            path={'/sources/' + encodeURIComponent(source.sourceId)}
            name={label}
            note={deleteText.source(label)}
            onDone={onDeleted}
          />
        )}
        <a
          href={route(profile, 'bindings', {
            ...Object.fromEntries(params),
            tab: 'assets',
            sourceFilter: source.sourceId,
            asset: undefined,
            assetTab: undefined,
            assetQ: undefined,
            assetPage: undefined,
            target: undefined,
          })}
        >
          {text.showAssets} →
        </a>
      </div>
      {error && <ErrorView error={error} retry={() => void refresh()} />}
      <dl className="warehouse-facts">
        <dt>{text.fileName}</dt>
        <dd>
          <code>{source.fileName}</code>
        </dd>
        <dt>{text.connection}</dt>
        <dd>
          <CopyValue value={source.connectionRef} label={text.connection} />
        </dd>
        <dt>{text.tableCount}</dt>
        <dd>{source.tableCount}</dd>
        <dt>{text.observedAt}</dt>
        <dd>
          <time title={source.observedAt} dateTime={source.observedAt}>
            {timeLabel(source.observedAt)}
          </time>
        </dd>
        <dt>{text.registeredAt}</dt>
        <dd>
          <time title={source.createdAt} dateTime={source.createdAt}>
            {timeLabel(source.createdAt)}
          </time>
        </dd>
        <dt>{text.createdBy}</dt>
        <dd>
          <CopyValue value={source.createdBy} label={text.createdBy} />
        </dd>
      </dl>
      <details className="warehouse-source-capabilities">
        <summary>{text.capabilities}</summary>
        <ul>
          <li>
            {text.localFile} · DuckDB · {text.snapshot}
          </li>
          <li>
            {text.rowBudget(source.capabilities.maxRowsPerTable)} · {text.timeout(source.capabilities.queryTimeoutMs)}
          </li>
          {source.capabilities.structuredFilterPushdown && <li>{text.pushdown}</li>}
        </ul>
      </details>
    </aside>
  );
}

function SourceRegistration({ onClose, onSaved }: { onClose: () => void; onSaved: (source: WarehouseSource) => void }) {
  const { profile, token } = useWorkspace();
  const [displayName, setDisplayName] = useState('');
  const [path, setPath] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [invalidPath, setInvalidPath] = useState(false);
  const submission = useRef<{ name: string; file: string; key: string }>();
  const dirty = !!(displayName || path);
  useDirty(dirty || saving);
  const close = () => {
    if (!saving && (!dirty || window.confirm(text.discard))) onClose();
  };
  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving) return;
    const file = path.trim();
    const name = displayName.trim();
    if (!name) {
      document.getElementById('warehouse-source-name')?.focus();
      return;
    }
    if (!/^(?:[a-z]:[\\/]|\/(?!\/)).+\.duckdb$/i.test(file)) {
      setInvalidPath(true);
      document.getElementById('warehouse-source-path')?.focus();
      return;
    }
    if (submission.current?.name !== name || submission.current.file !== file) {
      submission.current = { name, file, key: crypto.randomUUID() };
    }
    setSaving(true);
    setError(undefined);
    setInvalidPath(false);
    try {
      const result = (
        await request<WarehouseSource>(
          prefix(profile) + '/sources',
          token,
          'POST',
          {
            displayName: name,
            path: file,
          },
          undefined,
          submission.current.key,
        )
      ).data;
      onSaved(result);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.registerFailed, '—'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      isOpen
      title={text.register}
      onClose={close}
      canOutsideClickClose={false}
      canEscapeKeyClose={!saving}
      isCloseButtonShown={!saving}
      className="warehouse-dialog"
    >
      <DialogBody>
        <form id="warehouse-register-form" onSubmit={event => void save(event)}>
          <FormGroup label={text.sourceName} labelFor="warehouse-source-name">
            <InputGroup
              id="warehouse-source-name"
              name="displayName"
              required
              maxLength={200}
              value={displayName}
              disabled={saving}
              onChange={event => setDisplayName(event.target.value)}
            />
          </FormGroup>
          <FormGroup
            label={text.path}
            labelFor="warehouse-source-path"
            intent={invalidPath ? 'danger' : 'none'}
            helperText={invalidPath ? text.invalidPath : text.pathHelp}
          >
            <InputGroup
              id="warehouse-source-path"
              name="path"
              required
              maxLength={4096}
              autoComplete="off"
              spellCheck={false}
              value={path}
              disabled={saving}
              intent={invalidPath ? 'danger' : 'none'}
              aria-invalid={invalidPath}
              onChange={event => {
                setPath(event.target.value);
                setInvalidPath(false);
              }}
            />
          </FormGroup>
          <p className="muted">{text.registerNote}</p>
          {error && <ErrorView error={error} retry={() => void save()} />}
        </form>
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button disabled={saving} onClick={close}>
              {ui.cancel}
            </Button>
            <Button type="submit" form="warehouse-register-form" intent="primary" loading={saving}>
              {text.discover}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
