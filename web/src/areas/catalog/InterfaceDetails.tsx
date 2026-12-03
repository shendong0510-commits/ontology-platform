import { Tab, Tabs } from '@blueprintjs/core';
import { useCallback, useMemo } from 'react';
import { useLoad } from '@/lib/api/api';
import { ErrorView, Loading, State, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { interfaceMetadata, type InterfaceMember } from '@/areas/objects/interfaceApi';
import { effectiveInterface, implementsInterface } from './interfaceModel';
import { route, updateParams } from '@/lib/state/router';
import type { InterfaceDefinition, Resource } from '@/lib/model/types';
import { copy, interfaceText as text } from '@/lib/text/uiText';
import { ValueTypeLink } from './ValueTypes';

export function InterfaceDetails({ definition, all }: { definition: InterfaceDefinition; all: Resource[] }) {
  const { profile, token, params, identity, selectedDraft, resources, version } = useWorkspace();
  const tab = params.get('tab') ?? 'properties';
  const committed = resources?.find(doc => doc.rid === definition.rid);
  const usesDraft = identity.role !== 'consumer' && !!selectedDraft?.operations.length;
  const loader = useCallback(
    (signal: AbortSignal) =>
      committed && !usesDraft
        ? interfaceMetadata(profile, token, definition.apiName, signal)
        : Promise.resolve(undefined),
    [profile, token, definition.apiName, committed, usesDraft],
  );
  const load = useLoad(`${profile}:${definition.rid}:${version}:${identity.tokenId}`, loader);
  const projected = useMemo(() => effectiveInterface(definition, all), [definition, all]);
  const pendingMembers = useMemo(
    () =>
      usesDraft
        ? all.filter(doc => doc.kind === 'objectType' && implementsInterface(doc, definition.apiName, all))
        : [],
    [all, definition.apiName, usesDraft],
  );
  const items: InterfaceMember[] = load.data?.implementations ?? pendingMembers;
  const properties = load.data?.properties ?? projected.properties;
  const links = load.data?.linkConstraints ?? projected.linkConstraints;
  const modeler = identity.operations.includes('models:read');
  const browse = !!committed && identity.operations.includes('instances:read');
  const draft = selectedDraft?.id ?? 'new';
  const open = (rid: string, kind: string, tab?: string) => route(profile, 'catalog', { rid, kind, tab, cs: draft });
  const names = new Map(all.map(doc => [doc.apiName, doc]));
  const parents = definition.extends.map(name => names.get(name)).filter((doc): doc is Resource => !!doc);
  if (load.error && !usesDraft) return <ErrorView error={load.error} retry={load.retry} />;
  return (
    <section className="interface-details">
      {!!parents.length && (
        <div className="interface-parent-links">
          <span>{text.parents}</span>
          {parents.map(parent => (
            <a key={parent.rid} href={open(parent.rid, 'interfaceType')}>
              {resourceLabel(parent)}
            </a>
          ))}
        </div>
      )}
      <div className="detail-tabs">
        <Tabs
          id="interface-definition-tabs"
          selectedTabId={tab}
          onChange={selected => updateParams(params, { tab: String(selected) }, profile, 'catalog')}
        >
          <Tab id="properties" title={text.propertyCount(properties.length)} />
          <Tab id="links" title={text.linkCount(links.length)} />
          <Tab id="implementations" title={text.implementations} />
        </Tabs>
        {browse && (
          <a
            href={route(profile, 'objects', { ifc: definition.apiName })}
            title={usesDraft ? text.browseMergedHint : undefined}
          >
            {usesDraft ? text.browseMerged : text.browse} →
          </a>
        )}
      </div>
      {tab === 'properties' && (
        <Table
          label={text.properties}
          data={properties}
          columns={[
            { id: 'name', header: text.slotName, cell: ({ row }) => resourceLabel(row.original) },
            { accessorKey: 'apiName', header: copy.c079, cell: info => <code>{String(info.getValue())}</code> },
            {
              id: 'type',
              header: text.dataType,
              cell: ({ row }) => (
                <code>
                  {row.original.dataType.base}
                  {row.original.dataType.array && '[]'}
                </code>
              ),
            },
            {
              id: 'required',
              header: text.mapping,
              cell: ({ row }) => (row.original.required ? text.requiredMapping : text.optionalMapping),
            },
            ...(modeler
              ? [
                  {
                    id: 'source',
                    header: text.contractSource,
                    cell: ({ row }: { row: { original: (typeof properties)[number] } }) => {
                      const slot = row.original,
                        source = names.get(slot.sharedPropertyType ?? '');
                      return (
                        <span className="interface-source">
                          {source ? (
                            <a href={open(source.rid, 'sharedPropertyType')}>{resourceLabel(source)}</a>
                          ) : (
                            text.localProperty
                          )}
                          {slot.valueType && <ValueTypeLink reference={slot.valueType} resources={all} />}
                        </span>
                      );
                    },
                  },
                ]
              : []),
          ]}
          empty={<State icon="properties" title={text.noProperties} />}
        />
      )}
      {tab === 'links' && (
        <Table
          label={text.links}
          data={links}
          columns={[
            { id: 'name', header: text.slotName, cell: ({ row }) => resourceLabel(row.original) },
            { accessorKey: 'apiName', header: copy.c079, cell: info => <code>{String(info.getValue())}</code> },
            {
              id: 'target',
              header: text.target,
              cell: ({ row }) => {
                const target = names.get(row.original.target);
                return target ? (
                  <a href={open(target.rid, target.kind)}>{resourceLabel(target)}</a>
                ) : (
                  <code>{row.original.target}</code>
                );
              },
            },
            {
              id: 'cardinality',
              header: text.cardinality,
              cell: ({ row }) => (row.original.cardinality === 'ONE' ? text.one : text.many),
            },
            {
              id: 'required',
              header: text.mapping,
              cell: ({ row }) => (row.original.required ? text.requiredMapping : text.optionalMapping),
            },
          ]}
          empty={<State icon="link" title={text.noLinks} />}
        />
      )}
      {tab === 'implementations' &&
        (load.loading && !usesDraft ? (
          <Loading />
        ) : (
          <>
            {usesDraft && <p className="interface-draft-note">{text.draftMembers}</p>}
            <Table
              label={text.implementations}
              data={items}
              columns={[
                {
                  id: 'name',
                  header: text.objectType,
                  cell: ({ row }) => (
                    <a href={open(row.original.rid, 'objectType', 'interfaces')}>{resourceLabel(row.original)}</a>
                  ),
                },
                { accessorKey: 'apiName', header: copy.c079, cell: info => <code>{String(info.getValue())}</code> },
                { accessorKey: 'version', header: copy.c134 },
              ]}
              empty={<State icon="cube" title={text.noImplementations} />}
            />
          </>
        ))}
    </section>
  );
}
