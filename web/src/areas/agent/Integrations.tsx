import { Button, InputGroup, Tab, Tabs } from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import type { ColumnDef } from '@tanstack/react-table';
import { listAll, prefix, useLoad } from '@/lib/api/api';
import { CopyValue, ErrorView, Heading, Loading, State, Table } from '@/kit/components';
import { ConsumerAccess } from './ConsumerAccess';
import { AssistedModeling } from '@/areas/assist/AssistedModeling';
import { AgentModels } from './AgentModels';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { mutableStates } from '@/lib/model/model';
import { route, updateParams } from '@/lib/state/router';
import { ScopeEditor } from './ScopeEditor';
import { ScopeDelete } from './ScopeDelete';
import { ScopeTokens } from './ScopeTokens';
import type { ConsumptionScope } from '@/lib/model/scopeTypes';
import { scopeText as text, ui } from '@/lib/text/uiText';
import { agentModelText } from '@/lib/text/agentModelText';
import '@/areas/agent/scopes.css';

export function Integrations() {
  const { profile, params, identity } = useWorkspace();
  const tab = params.get('tab') ?? 'scopes';
  return (
    <>
      <Heading title={text.title} />
      <Tabs
        id="integrations-tabs"
        selectedTabId={tab}
        onChange={id =>
          updateParams(params, { tab: String(id), scope: undefined, new: undefined }, profile, 'integrations')
        }
      >
        <Tab id="scopes" title={text.tab} />
        <Tab id="api" title={text.api} />
        <Tab id="assist" title={text.models} />
        <Tab id="agent-models" title={agentModelText.tab} />
      </Tabs>
      {tab === 'scopes' ? (
        <ScopeAccess />
      ) : tab === 'api' ? (
        <ConsumerAccess
          key={`${profile}:${identity.tokenId}`}
          profile={profile}
          canManageScope={identity.operations.includes('models:read')}
        />
      ) : tab === 'agent-models' ? (
        <AgentModels key={`${profile}:${identity.tokenId}`} />
      ) : (
        <AssistedModeling />
      )}
    </>
  );
}

function ScopeAccess() {
  const { identity } = useWorkspace();
  return identity.operations.includes('models:read') ? (
    <ScopePage />
  ) : (
    <State title={ui.noPermission} description={text.denied} icon="lock" />
  );
}

function ScopePage() {
  const { profile, token, params, identity, version, resources, catalogError, workError, selectedDraft, refresh } =
    useWorkspace();
  const [generation, setGeneration] = useState(0);
  const [deleting, setDeleting] = useState<ConsumptionScope>();
  const loader = useCallback(
    (signal: AbortSignal) => listAll<ConsumptionScope>(prefix(profile) + '/scopes', token, signal),
    [profile, token],
  );
  const load = useLoad(profile + ':' + token + ':' + version + ':' + generation, loader);
  const reload = () => {
    setGeneration(n => n + 1);
    refresh();
  };
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'integrations');
  const editable =
    identity.operations.includes('models:propose') &&
    !workError &&
    (!selectedDraft || (mutableStates.has(selectedDraft.state) && selectedDraft.base_version === version));
  const q = (params.get('q') ?? '').toLocaleLowerCase();
  const scopes = load.data?.data ?? [];
  const selected = scopes.find(scope => scope.rid === params.get('scope'));
  const returnToList = () => {
    const rid = params.get('scope');
    if (update({ scope: undefined })) requestAnimationFrame(() => document.getElementById('scope-row-' + rid)?.focus());
  };
  const closeDelete = () => {
    const rid = deleting?.rid;
    setDeleting(undefined);
    requestAnimationFrame(() => document.getElementById('scope-delete-' + rid)?.focus());
  };
  const candidate = selectedDraft?.operations.find(
    op => op.value?.kind === 'scope' && op.value.rid === params.get('scope'),
  )?.value as ConsumptionScope | undefined;
  const editing = params.get('edit') === '1' ? (candidate ?? selected) : undefined;
  const items = scopes.filter(scope =>
    [scope.displayName, scope.apiName].some(value => value.toLocaleLowerCase().includes(q)),
  );
  const columns: ColumnDef<ConsumptionScope>[] = [
    {
      id: 'name',
      header: text.name,
      cell: ({ row }) => (
        <a
          id={'scope-row-' + row.original.rid}
          className="resource-name"
          title={resourceLabel(row.original)}
          href={route(profile, 'integrations', { ...Object.fromEntries(params), scope: row.original.rid })}
        >
          {resourceLabel(row.original)}
        </a>
      ),
    },
    { id: 'api', header: text.apiName, cell: ({ row }) => <code>{row.original.apiName}</code> },
    {
      id: 'resources',
      header: text.objects,
      cell: ({ row }) => <span>{text.counts(row.original.objectTypes.length, row.original.linkTypes.length)}</span>,
    },
    { id: 'operations', header: text.operations, cell: ({ row }) => operationNames(row.original.operations) },
  ];
  return (
    <div className="scope-workspace">
      <p className="scope-limit">{text.limit}</p>
      <div className="scope-toolbar">
        <h2>{text.merged}</h2>
        <InputGroup
          type="search"
          aria-label={text.search}
          placeholder={text.searchPlaceholder}
          value={params.get('q') ?? ''}
          onChange={event => update({ q: event.target.value, page: undefined })}
          leftIcon="search"
        />
        <Button icon="refresh" variant="minimal" onClick={reload}>
          {text.refresh}
        </Button>
        <span title={!editable ? text.locked : undefined}>
          <Button
            intent="primary"
            icon="add"
            disabled={!editable || !resources}
            onClick={() => update({ new: 'scope' })}
          >
            {text.create}
          </Button>
        </span>
      </div>
      {!editable && identity.operations.includes('models:propose') && (
        <p className="scope-limit">
          {text.locked} <a href={route(profile, 'reviews')}>{text.viewChanges}</a>
        </p>
      )}
      {catalogError && <ErrorView error={catalogError} retry={refresh} />}
      {workError && <ErrorView error={workError} retry={refresh} />}
      {load.error ? (
        <ErrorView error={load.error} retry={load.retry} />
      ) : !load.data ? (
        <Loading />
      ) : (
        <div className={`scope-columns${params.has('scope') ? ' has-detail' : ''}`}>
          <section className="scope-list">
            <Table
              label={text.merged}
              data={items}
              columns={selected ? columns.slice(0, 2) : columns}
              page={Number(params.get('page') ?? 0)}
              onPage={page => update({ page: String(page) })}
              empty={
                <State
                  title={q ? text.noMatch : text.noScopes}
                  description={q ? undefined : text.noScopesNext}
                  action={
                    q ? (
                      <Button onClick={() => update({ q: undefined })}>{text.clear}</Button>
                    ) : (
                      editable && <Button onClick={() => update({ new: 'scope' })}>{text.create}</Button>
                    )
                  }
                />
              }
            />
          </section>
          {params.has('scope') && (
            <aside className="scope-detail" aria-label={text.scope}>
              {selected ? (
                <>
                  <div className="scope-detail-heading">
                    <h2 title={resourceLabel(selected)}>{resourceLabel(selected)}</h2>
                    <Button small variant="minimal" icon="cross" aria-label={text.back} onClick={returnToList} />
                  </div>
                  <CopyValue value={selected.apiName} label={text.apiName} />
                  <div className="scope-detail-actions">
                    <Button
                      small
                      icon="edit"
                      variant="minimal"
                      disabled={!editable}
                      onClick={() => update({ edit: '1' })}
                    >
                      {text.edit}
                    </Button>
                    <span title={!identity.operations.includes('tokens:manage') ? text.impactRequired : undefined}>
                      <Button
                        id={'scope-delete-' + selected.rid}
                        small
                        icon="trash"
                        intent="danger"
                        variant="minimal"
                        disabled={!editable || !identity.operations.includes('tokens:manage')}
                        onClick={() => setDeleting(selected)}
                      >
                        {text.deleteScope}
                      </Button>
                    </span>
                  </div>
                  <Tabs
                    id="scope-detail-tabs"
                    selectedTabId={params.get('scopeView') ?? 'tokens'}
                    onChange={id => update({ scopeView: String(id) })}
                  >
                    <Tab id="tokens" title={text.receiptTab} />
                    <Tab id="definition" title={text.scopeDetails} />
                  </Tabs>
                  {params.get('scopeView') === 'definition' ? (
                    <>
                      <ScopeDefinition value={selected} />
                      <details>
                        <summary>rid</summary>
                        <CopyValue value={selected.rid} label="rid" />
                      </details>
                    </>
                  ) : (
                    <ScopeTokens key={selected.rid} scope={selected} />
                  )}
                </>
              ) : (
                <>
                  <State
                    title={text.missing}
                    action={<Button onClick={() => update({ scope: undefined })}>{text.back}</Button>}
                  />
                  <ScopeTokens key={params.get('scope')} scopeRid={params.get('scope')!} />
                </>
              )}
            </aside>
          )}
        </div>
      )}
      {!params.has('scope') && <ScopeTokens key={profile + ':' + identity.tokenId} />}
      {(params.get('new') === 'scope' || editing) && editable && resources && (
        <ScopeEditor
          key={editing?.rid ?? 'new'}
          initial={editing}
          others={resources}
          onClose={() => update({ new: undefined, edit: undefined, field: undefined })}
        />
      )}
      {deleting && <ScopeDelete scope={deleting} onClose={closeDelete} />}
    </div>
  );
}

// 范围里的操作一律显示中文名，原始操作码留在悬停提示里，避免中英混排。
const operationLabels: Record<string, string> = {
  'metadata:read': text.metadata,
  'instances:read': text.instances,
  'actions:read': '读行动',
  'actions:validate': '校验行动',
  'actions:preview': '预览行动',
  'actions:propose': '提出行动',
  'functions:read': '读函数',
  'functions:run': '运行函数',
};
function operationNames(operations: string[]) {
  return <span title={operations.join(', ')}>{operations.map(op => operationLabels[op] ?? op).join('、')}</span>;
}
function ScopeDefinition({ value }: { value: ConsumptionScope }) {
  const { resources } = useWorkspace();
  const names = new Map(resources?.map(resource => [resource.apiName, resourceLabel(resource)]));
  const name = (api: string) => names.get(api) ?? api;
  return (
    <div className="scope-definition">
      <dl className="definition-list">
        <dt>{text.operations}</dt>
        <dd>{operationNames(value.operations)}</dd>
        <dt>{text.owner}</dt>
        <dd>{value.owner}</dd>
      </dl>
      <h3>{text.guidance}</h3>
      {value.description?.trim() ? (
        <p className="scope-guidance-text">{value.description.trim()}</p>
      ) : (
        <p className="muted">{text.guidanceNone}</p>
      )}
      <h3>
        {text.objects} · {value.objectTypes.length}
      </h3>
      {value.objectTypes.map(api => (
        <details key={api}>
          <summary>
            {name(api)} <code>{api}</code>
          </summary>
          <div className="scope-field-summary">
            <small>{text.properties}</small>
            <code>{value.properties[api]?.join('、') || '—'}</code>
          </div>
        </details>
      ))}
      <h3>
        {text.links} · {value.linkTypes.length}
      </h3>
      <ul>
        {value.linkTypes.map(api => (
          <li key={api}>
            {name(api)} <code>{api}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}
