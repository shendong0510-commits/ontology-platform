import { Button, Callout, HTMLSelect, InputGroup, Menu, MenuDivider, MenuItem, PopoverNext } from '@blueprintjs/core';
import type { ColumnDef } from '@tanstack/react-table';
import { useMemo, useState } from 'react';
import { isActionType } from '@/lib/api/actionsApi';
import { ApiError } from '@/lib/api/api';
import { BindingStatus } from '@/areas/data/BindingReports';
import { ErrorView, State, Status, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { ExchangeActions } from '@/areas/exchange/Exchange';
import { compareNames, matchesName, memberships, orderedGroups } from '@/lib/model/explorerModel';
import { explorerText } from '@/lib/text/explorerText';
import { isFunction, returnsLabel } from '@/lib/api/functionsApi';
import { mutableStates, project } from '@/lib/model/model';
import { RelationGlyph } from '@/kit/RelationDiagram';
import { relationForm } from '@/lib/model/relationForm';
import { navigate, route, updateParams } from '@/lib/state/router';
import { sharedPropertyUsage } from '@/lib/model/sharedPropertyModel';
import { TypeMark } from '@/kit/TypeMark';
import { typeColor } from '@/lib/model/typeColor';
import { isInterfaceDefinition, type Resource } from '@/lib/model/types';
import {
  backingText,
  catalogText as text,
  copy,
  interfaceText,
  kinds,
  kineticCatalogText as kineticText,
  relationText,
  sharedPropertyText as shared,
  statuses,
  valueTypeText,
} from '@/lib/text/uiText';

type Change = 'added' | 'modified' | 'deleted';
const groupable = new Set(['objectType', 'linkType', 'typeGroup']);

/** 一种资源一张列表。未发布的改动直接标在行上，单行操作收进行尾菜单。 */
export function CatalogList({ kind, onDelete }: { kind: string; onDelete: (resource: Resource) => void }) {
  const workspace = useWorkspace();
  const {
    profile,
    resources,
    workError,
    diagnosticsError,
    diagnostics,
    refresh,
    identity,
    params,
    selectedDraft,
    changesets,
    selectDraft,
    discardChange,
    notify,
  } = workspace;
  const [error, setError] = useState<ApiError>();
  const label = kinds.find(item => item.id === kind)?.label ?? '';
  const projected = useMemo(() => project(resources ?? [], selectedDraft), [resources, selectedDraft]);
  const changes = useMemo(() => {
    const found = new Map<string, Change>();
    for (const op of selectedDraft?.operations ?? []) {
      const rid = op.objectTypeRid ?? op.targetRid ?? op.value?.rid;
      if (rid)
        found.set(
          rid,
          op.op === 'deleteResource' ? 'deleted' : resources?.some(doc => doc.rid === rid) ? 'modified' : 'added',
        );
    }
    return found;
  }, [resources, selectedDraft]);
  // 待删除的资源已不在候选里，仍要留在列表中，发布前可以放弃这次删除。
  const removed = (resources ?? []).filter(
    doc => changes.get(doc.rid) === 'deleted' && !projected.some(item => item.rid === doc.rid),
  );
  const all = [...projected, ...removed].filter(doc => doc.kind === kind);
  const groups = useMemo(() => orderedGroups(projected), [projected]);
  // 由中间对象承载的关系不单独挂接，状态看中间对象的两条链接。
  const bindingState = (doc: Resource) =>
    doc.objectBacking
      ? 'carried'
      : diagnostics
        ? (diagnostics.types.find(type => type.rid === doc.rid)?.state ?? 'unbound')
        : 'unknown';
  const bindable = kind === 'objectType' || kind === 'linkType';
  const view = params.get('view') ?? '',
    query = (params.get('q') ?? '').trim().toLocaleLowerCase();
  const group = groupable.has(kind) ? groups.find(doc => doc.apiName === params.get('group')) : undefined;
  const changed = all.filter(doc => changes.has(doc.rid)).length;
  const unbound = bindable && diagnostics ? all.filter(doc => bindingState(doc) === 'unbound').length : 0;
  const items = all
    .filter(
      doc =>
        (matchesName(doc, query) ||
          [doc.rid, doc.description].some(
            value => typeof value === 'string' && value.toLocaleLowerCase().includes(query),
          )) &&
        (!params.get('status') || doc.status === params.get('status')) &&
        (!group || group.members?.includes(doc.apiName)) &&
        (view !== 'changed' || changes.has(doc.rid)) &&
        (view !== 'unbound' || bindingState(doc) === 'unbound'),
    )
    .sort(compareNames);
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'catalog');
  const editable =
    identity.operations.includes('models:propose') && (!selectedDraft || mutableStates.has(selectedDraft.state));
  const open = (changesets ?? []).filter(cs => !['merged', 'closed'].includes(cs.state));
  const filtered = !!(query || params.get('status') || group || view);
  const clear = () => update({ q: undefined, status: undefined, group: undefined, view: undefined, page: undefined });
  const typeName = (apiName?: string) => {
    const type = projected.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
    return type ? resourceLabel(type) : (apiName ?? '—');
  };

  async function discard(resource: Resource) {
    setError(undefined);
    try {
      await discardChange(resource.rid);
      notify(text.discarded);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.discard, '—'));
    }
  }

  const name: ColumnDef<Resource> = {
    id: 'displayName',
    header: copy.c078,
    enableHiding: false,
    cell: ({ row }) => {
      const title = resourceLabel(row.original);
      return (
        <span className="resource-cell">
          <TypeMark
            kind={kind}
            icon={row.original.icon}
            color={
              kind === 'objectType'
                ? typeColor(row.original.apiName, projected)
                : kind === 'typeGroup'
                  ? row.original.color
                  : undefined
            }
          />
          <a
            id={`catalog-entry-${row.original.rid}`}
            className="resource-name"
            title={title}
            href={route(profile, 'catalog', { ...Object.fromEntries(params), kind, rid: row.original.rid })}
          >
            {title}
          </a>
        </span>
      );
    },
  };
  const apiName: ColumnDef<Resource> = {
    accessorKey: 'apiName',
    header: copy.c079,
    enableHiding: false,
    cell: ({ row }) => (
      <code className="ellipsis" title={row.original.apiName}>
        {row.original.apiName}
      </code>
    ),
  };
  const status: ColumnDef<Resource> = {
    id: 'status',
    header: copy.c080,
    cell: ({ row }) => {
      const change = changes.get(row.original.rid);
      return (
        <>
          <Status value={row.original.status} />
          {change && <span className={`change-tag${change === 'deleted' ? ' is-deleted' : ''}`}>{text[change]}</span>}
        </>
      );
    },
  };
  const data: ColumnDef<Resource> = {
    id: 'binding',
    header: text.data,
    cell: ({ row }) =>
      diagnosticsError ? (
        <span className="muted">{copy.c084}</span>
      ) : row.original.objectBacking ? (
        <span className="muted">{backingText.state}</span>
      ) : (
        <a href={route(profile, 'bindings', { target: row.original.apiName, cs: selectedDraft?.id ?? 'new' })}>
          <BindingStatus value={bindingState(row.original)} />
        </a>
      ),
  };
  const groupNames: ColumnDef<Resource> = {
    id: 'groups',
    header: copy.c082,
    cell: ({ row }) =>
      memberships(row.original.apiName, projected).map(resourceLabel).join('、') || <span className="muted">—</span>,
  };
  const specific: ColumnDef<Resource>[] =
    kind === 'objectType'
      ? [
          groupNames,
          { id: 'properties', header: text.properties, cell: ({ row }) => row.original.properties?.length ?? 0 },
          {
            id: 'links',
            header: text.links,
            cell: ({ row }) =>
              projected.filter(
                doc => doc.kind === 'linkType' && [doc.source, doc.target].includes(row.original.apiName),
              ).length,
          },
          data,
        ]
      : kind === 'linkType'
        ? [
            {
              id: 'form',
              header: text.relation,
              cell: ({ row }) => (
                <span className="relation-cell">
                  <RelationGlyph form={relationForm(row.original)} />
                  {relationText.forms[relationForm(row.original)].name}
                </span>
              ),
            },
            {
              id: 'ends',
              header: text.ends,
              cell: ({ row }) => `${typeName(row.original.source)} → ${typeName(row.original.target)}`,
            },
            data,
          ]
        : kind === 'typeGroup'
          ? [{ id: 'members', header: copy.c156, cell: ({ row }) => row.original.members?.length ?? 0 }]
          : kind === 'sharedPropertyType'
            ? [
                {
                  id: 'type',
                  header: shared.baseType,
                  cell: ({ row }) => (
                    <code>
                      {row.original.dataType?.base}
                      {row.original.dataType?.array ? '[]' : ''}
                    </code>
                  ),
                },
                {
                  id: 'uses',
                  header: shared.useList,
                  cell: ({ row }) => sharedPropertyUsage(row.original.apiName, projected).length,
                },
              ]
            : kind === 'valueType'
              ? [
                  { id: 'baseType', header: shared.baseType, cell: ({ row }) => <code>{row.original.baseType}</code> },
                  {
                    id: 'valueVersion',
                    header: valueTypeText.exactVersion,
                    cell: ({ row }) => <code>{row.original.valueVersion}</code>,
                  },
                ]
              : kind === 'interfaceType'
                ? [
                    {
                      id: 'properties',
                      header: interfaceText.properties,
                      cell: ({ row }) => row.original.properties?.length ?? 0,
                    },
                    {
                      id: 'links',
                      header: interfaceText.links,
                      cell: ({ row }) =>
                        isInterfaceDefinition(row.original) ? row.original.linkConstraints.length : 0,
                    },
                  ]
                : kind === 'actionType'
                  ? [
                      {
                        id: 'target',
                        header: kineticText.target,
                        cell: ({ row }) =>
                          isActionType(row.original)
                            ? typeName(
                                row.original.parameters.find(param => param.dataType.base === 'objectRef')?.dataType
                                  .objectType,
                              )
                            : '—',
                      },
                      {
                        id: 'shape',
                        header: kineticText.shape,
                        cell: ({ row }) =>
                          isActionType(row.original)
                            ? kineticText.actionShape(
                                row.original.parameters.length,
                                row.original.rules.length,
                                row.original.submissionCriteria.all.length,
                              )
                            : '—',
                      },
                    ]
                  : [
                      {
                        id: 'returns',
                        header: kineticText.returns,
                        cell: ({ row }) => (isFunction(row.original) ? returnsLabel(row.original.returns) : '—'),
                      },
                      {
                        id: 'version',
                        header: kineticText.version,
                        cell: ({ row }) =>
                          isFunction(row.original) ? (
                            <code>
                              {row.original.signatureVersion} / {row.original.implementationVersion ?? '—'}
                            </code>
                          ) : (
                            '—'
                          ),
                      },
                    ];
  const actions: ColumnDef<Resource> = {
    id: 'actions',
    header: '',
    enableHiding: false,
    cell: ({ row }) => {
      const resource = row.original,
        change = changes.get(resource.rid);
      return (
        <PopoverNext
          placement="bottom-end"
          content={
            <Menu>
              <MenuItem
                icon="document-open"
                text={text.open}
                onClick={() => navigate(route(profile, 'catalog', { kind, rid: resource.rid }))}
              />
              {groupable.has(kind) && (
                <MenuItem
                  icon="graph"
                  text={text.inGraph}
                  onClick={() =>
                    navigate(
                      route(
                        profile,
                        'graph',
                        kind === 'linkType'
                          ? { edgeRid: resource.rid }
                          : kind === 'typeGroup'
                            ? { group: resource.apiName }
                            : { centerRid: resource.rid },
                      ),
                    )
                  }
                />
              )}
              {kind === 'objectType' && resources?.some(doc => doc.rid === resource.rid) && (
                <MenuItem
                  icon="search"
                  text={text.viewObjects}
                  onClick={() => navigate(route(profile, 'objects', { type: resource.apiName }))}
                />
              )}
              {editable && kind === 'objectType' && (
                <MenuItem
                  icon="duplicate"
                  text={text.duplicate}
                  onClick={() => update({ new: kind, copy: resource.rid, step: '0' })}
                />
              )}
              {editable && <MenuDivider />}
              {editable && change && (
                <MenuItem icon="undo" text={text.discard} onClick={() => void discard(resource)} />
              )}
              {editable && change !== 'deleted' && (
                <MenuItem icon="trash" intent="danger" text={text.remove} onClick={() => onDelete(resource)} />
              )}
            </Menu>
          }
        >
          <Button
            className="row-menu"
            variant="minimal"
            small
            icon="more"
            aria-label={text.rowMenu(resourceLabel(resource))}
          />
        </PopoverNext>
      );
    },
  };

  const chip = (id: string, caption: string) => (
    <Button
      small
      variant="minimal"
      active={view === id}
      onClick={() => update({ view: id || undefined, page: undefined })}
    >
      {caption}
    </Button>
  );
  return (
    <>
      <div className="catalog-bar">
        <h1>{label}</h1>
        <span className="heading-count">{all.length}</span>
        <InputGroup
          aria-label={copy.c110}
          name="resource-search"
          autoComplete="off"
          leftIcon="search"
          placeholder={text.filter}
          value={params.get('q') ?? ''}
          onChange={event => update({ q: event.target.value || undefined, page: undefined })}
          rightElement={
            query ? (
              <Button
                small
                variant="minimal"
                icon="cross"
                aria-label={copy.c112}
                onClick={() => update({ q: undefined, page: undefined })}
              />
            ) : undefined
          }
        />
        {(changed > 0 || unbound > 0) && (
          <>
            {chip('', text.all)}
            {changed > 0 && chip('changed', text.changed(changed))}
            {unbound > 0 && chip('unbound', text.unbound(unbound))}
          </>
        )}
        {all.length > 8 && (
          <HTMLSelect
            minimal
            aria-label={copy.c113}
            value={params.get('status') ?? ''}
            onChange={event => update({ status: event.target.value || undefined, page: undefined })}
            options={[
              { value: '', label: copy.c114 },
              ...['experimental', 'active', 'deprecated'].map(value => ({ value, label: statuses[value] })),
            ]}
          />
        )}
        {groupable.has(kind) && kind !== 'typeGroup' && groups.length > 0 && (
          <HTMLSelect
            minimal
            aria-label={copy.c115}
            value={params.get('group') ?? ''}
            onChange={event => update({ group: event.target.value || undefined, page: undefined })}
            options={[
              { value: '', label: copy.c116 },
              ...groups.map(doc => ({ value: doc.apiName, label: resourceLabel(doc) })),
            ]}
          />
        )}
        <div className="heading-actions">
          {open.length > 1 && (
            <HTMLSelect
              minimal
              aria-label={text.draft}
              value={selectedDraft?.id ?? 'new'}
              onChange={event => {
                selectDraft(event.target.value);
                update({ cs: event.target.value });
              }}
              options={[
                { value: 'new', label: text.newDraft },
                ...open.map(cs => ({ value: cs.id, label: `${cs.summary} · ${statuses[cs.state]}` })),
              ]}
            />
          )}
          <ExchangeActions />
          {editable && (
            <Button
              intent={changed || selectedDraft?.operations.length ? 'none' : 'primary'}
              icon="add"
              onClick={() => update({ new: kind, step: '0' })}
            >
              {text.create(label)}
            </Button>
          )}
        </div>
      </div>
      <div className="catalog-list">
        {workError && <ErrorView error={workError} retry={refresh} />}
        {error && <ErrorView error={error} retry={() => setError(undefined)} />}
        {diagnosticsError && (
          <Callout intent="warning" className="partial-notice" title={copy.c104}>
            {copy.c105}
            <code>requestId：{diagnosticsError.requestId}</code>
            <Button small onClick={refresh}>
              {copy.c106}
            </Button>
          </Callout>
        )}
        {selectedDraft && !mutableStates.has(selectedDraft.state) && (
          <Callout>
            {copy.c107}
            {statuses[selectedDraft.state]}
            {copy.c108}
            <a href={route(profile, 'reviews', { id: selectedDraft.id })}>{copy.c109}</a>
          </Callout>
        )}
        <Table
          key={kind}
          data={items}
          columns={[name, apiName, ...specific, status, actions]}
          label={label + copy.c119}
          rowClass={row => (changes.get(row.rid) === 'deleted' ? 'is-deleted' : undefined)}
          page={Number(params.get('page') ?? 0)}
          onPage={page => update({ page: String(page) })}
          empty={
            <State
              title={filtered ? copy.c120 : copy.c121(label)}
              icon="folder-open"
              description={
                filtered ? copy.c122 : kind === 'sharedPropertyType' ? shared.emptyHelp : explorerText.emptyCatalog
              }
              action={
                filtered ? (
                  <Button onClick={clear}>{copy.c118}</Button>
                ) : editable ? (
                  <Button icon="add" onClick={() => update({ new: kind, step: '0' })}>
                    {text.create(label)}
                  </Button>
                ) : undefined
              }
            />
          }
        />
      </div>
    </>
  );
}
