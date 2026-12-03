import { showTime } from '@/lib/text/time';
import { Button, HTMLSelect, InputGroup, Tab, Tabs, Tag, type Intent } from '@blueprintjs/core';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, useLoad } from '@/lib/api/api';
import { ErrorView, Heading, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { route, updateParams } from '@/lib/state/router';
import { SyncExports } from './SyncExports';
import { SyncSettingsBar } from './SyncSettingsBar';
import { indexAll, indexed, needsAttention, syncApi, type SyncItem, type SyncState } from './syncApi';
import { TypeMark } from '@/kit/TypeMark';
import { typeColor } from '@/lib/model/typeColor';
import { copy, syncText as text, ui } from '@/lib/text/uiText';
import '@/areas/data/sync.css';

const intents: Partial<Record<SyncState, Intent>> = {
  ready: 'success',
  behind: 'warning',
  stale: 'warning',
  failed: 'danger',
  unavailable: 'danger',
  interrupted: 'warning',
};

/** 来源到对象库的索引情况，以及把对象库导出成文件。 */
export function Sync() {
  const { profile, token, params, identity } = useWorkspace();
  const api = useMemo(() => syncApi(profile, token), [profile, token]);
  if (!identity.operations.includes('assets:read'))
    return (
      <>
        <Heading title={text.title} />
        <State icon="lock" title={ui.noPermission} description={text.noRight} />
      </>
    );
  const canExport =
    identity.source === 'human' && identity.role === 'operator' && identity.operations.includes('instances:read');
  const tab = params.get('tab') === 'exports' && canExport ? 'exports' : 'status';
  return (
    <div className="sync-workspace">
      <Heading title={text.title} />
      {canExport && (
        <Tabs
          id="sync-tabs"
          selectedTabId={tab}
          onChange={id => updateParams(params, { tab: id === 'exports' ? 'exports' : undefined }, profile, 'sync')}
        >
          <Tab id="status" title={text.tabStatus} />
          <Tab id="exports" title={text.tabExports} />
        </Tabs>
      )}
      {tab === 'exports' ? <SyncExports api={api} /> : <SyncStatus api={api} />}
    </div>
  );
}

function SyncStatus({ api }: { api: ReturnType<typeof syncApi> }) {
  const { profile, params, resources, identity, notify, refresh } = useWorkspace();
  const [generation, setGeneration] = useState(0);
  const loader = useCallback((signal: AbortSignal) => api.status(signal), [api]);
  const load = useLoad(`sync:${profile}:${generation}`, loader, true, true);
  const [busy, setBusy] = useState('');
  const [progress, setProgress] = useState('');
  const [error, setError] = useState<ApiError>();
  // 页面开着时跟上自动索引的进度。
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !busy) setGeneration(n => n + 1);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [busy]);
  const canIndex =
    identity.source === 'human' && ['assets:read', 'models:validate'].every(op => identity.operations.includes(op));
  const all = load.data ?? [];
  const doc = (item: SyncItem) => resources?.find(value => value.kind === item.kind && value.apiName === item.target);
  const label = (item: SyncItem) => {
    const value = doc(item);
    return value ? resourceLabel(value) : item.target;
  };
  const query = (params.get('q') ?? '').toLocaleLowerCase();
  const show = params.get('show') ?? 'all';
  const rows = all.filter(
    item =>
      (!query || (item.target + label(item)).toLocaleLowerCase().includes(query)) &&
      (show === 'all' ||
        (show === 'attention' ? needsAttention(item) : show === 'indexed' ? indexed(item) : item.state === show)),
  );
  const count = (test: (item: SyncItem) => boolean) => all.filter(test).length;
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'sync');

  async function run(key: string, action: () => Promise<void>) {
    setBusy(key);
    setError(undefined);
    try {
      await action();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.failed, '—'));
    } finally {
      setBusy('');
      setProgress('');
      setGeneration(n => n + 1);
      refresh();
    }
  }
  const one = (item: SyncItem) =>
    run(item.target, async () => {
      const result = await api.index(item);
      notify(text.indexedOne(label(item), result.rowCount ?? 0));
    });
  const every = () =>
    run('*', async () => {
      const result = await indexAll(api, (done, total) => setProgress(text.progress(done, total)));
      const names = result.failed.map(item => {
        const found = all.find(row => row.target === item.target);
        return found ? label(found) : item.target;
      });
      notify(result.failed.length ? text.someFailed(names.join('、')) : text.indexedAll(result.total));
    });

  if (load.error && !load.data) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  if (!all.length)
    return (
      <State
        icon="cube"
        title={text.empty}
        description={text.emptyNext}
        action={<a href={route(profile, 'catalog', { kind: 'objectType' })}>{text.emptyLink}</a>}
      />
    );
  const ready = all.some(indexed);
  return (
    <>
      <SyncSettingsBar
        api={api}
        next={
          all
            .map(item => item.nextScheduledAt)
            .filter((value): value is string => !!value)
            .sort()[0]
        }
      />
      <div className="catalog-tools sync-tools">
        <InputGroup
          leftIcon="search"
          aria-label={text.search}
          placeholder={text.search}
          value={params.get('q') ?? ''}
          onChange={event => update({ q: event.target.value || undefined })}
        />
        <HTMLSelect
          aria-label={text.filter}
          value={show}
          onChange={event => update({ show: event.target.value === 'all' ? undefined : event.target.value })}
          options={[
            { value: 'all', label: text.showAll(all.length) },
            { value: 'attention', label: text.showAttention(count(needsAttention)) },
            { value: 'indexed', label: text.showIndexed(count(indexed)) },
            ...(['virtual', 'editOnly', 'objectBacked', 'unconfigured'] as const)
              .filter(state => count(item => item.state === state))
              .map(state => ({ value: state, label: `${text.states[state]} ${count(item => item.state === state)}` })),
          ]}
        />
        <span className="sync-progress" role="status">
          {progress}
        </span>
        <Button icon="refresh" disabled={!!busy} onClick={() => setGeneration(n => n + 1)}>
          {copy.c046}
        </Button>
        {canIndex && ready && (
          <Button intent="primary" loading={busy === '*'} disabled={!!busy} onClick={() => void every()}>
            {text.indexAll}
          </Button>
        )}
      </div>
      {error && <ErrorView error={error} retry={() => setError(undefined)} />}
      {load.error && (
        <p className="muted" role="status">
          {text.readFailed}
        </p>
      )}
      {rows.length ? (
        <div className="table-scroll">
          <table className="data-table sync-table" aria-label={text.title}>
            <thead>
              <tr>
                <th>{text.columns.name}</th>
                <th>{text.columns.state}</th>
                <th className="is-number">{text.columns.rows}</th>
                <th>{text.columns.last}</th>
                <th>{text.columns.changes}</th>
                <th>{text.columns.time}</th>
                <th aria-label={text.indexOne} />
              </tr>
            </thead>
            <tbody>
              {rows.map(item => (
                <tr key={item.target} className={item.lastError ? 'has-error' : undefined}>
                  <td>
                    <span className="sync-name">
                      <TypeMark
                        kind={item.kind}
                        icon={doc(item)?.icon}
                        color={item.kind === 'objectType' ? typeColor(item.target, resources ?? []) : undefined}
                      />
                      <a href={route(profile, 'bindings', { target: item.target, tab: 'targets' })}>{label(item)}</a>
                      <code>{item.target}</code>
                    </span>
                  </td>
                  <td>
                    <Tag minimal intent={intents[item.state] ?? 'none'}>
                      {text.states[item.state] ?? item.state}
                    </Tag>
                    {item.state === 'behind' && !!item.lagSeconds && (
                      <small className="muted"> {text.lag(item.lagSeconds)}</small>
                    )}
                    {item.lastError && (
                      <small className="sync-error" title={item.lastError.code}>
                        {item.lastError.message}
                      </small>
                    )}
                  </td>
                  <td className="is-number">
                    {item.rowCount?.toLocaleString('zh-CN') ?? <span className="muted">—</span>}
                  </td>
                  <td>
                    {item.method ? (
                      `${text.methods[item.method]}${item.durationMs != null ? ` · ${text.duration(item.durationMs)}` : ''}`
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>{item.changes ? <Changes value={item.changes} /> : <span className="muted">—</span>}</td>
                  <td>
                    {item.indexedAt ? (
                      <time dateTime={item.indexedAt}>{clock(item.indexedAt)}</time>
                    ) : (
                      <span className="muted">{text.notes[item.state] ?? '—'}</span>
                    )}
                  </td>
                  <td className="sync-action">
                    {canIndex && indexed(item) && (
                      <Button
                        small
                        variant="minimal"
                        icon="refresh"
                        loading={busy === item.target}
                        disabled={!!busy || item.state === 'refreshing'}
                        aria-label={`${text.indexOne} ${label(item)}`}
                        title={text.indexOne}
                        onClick={() => void one(item)}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <State
          title={text.noMatch}
          action={<Button onClick={() => update({ q: undefined, show: undefined })}>{text.clear}</Button>}
        />
      )}
      <p className="sync-note">{text.note}</p>
    </>
  );
}

function Changes({ value }: { value: { added: number; modified: number; deleted: number } }) {
  if (!value.added && !value.modified && !value.deleted) return <span className="muted">{text.unchanged}</span>;
  return (
    <span className="sync-changes">
      {value.added > 0 && <span className="is-added">+{value.added.toLocaleString('zh-CN')}</span>}
      {value.modified > 0 && <span className="is-modified">~{value.modified.toLocaleString('zh-CN')}</span>}
      {value.deleted > 0 && <span className="is-deleted">−{value.deleted.toLocaleString('zh-CN')}</span>}
    </span>
  );
}

function clock(value: string) {
  return showTime(value);
}
