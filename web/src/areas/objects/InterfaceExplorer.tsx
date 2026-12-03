import { BindingStatus } from '@/areas/data/BindingReports';
import { Button, Checkbox, HTMLSelect } from '@blueprintjs/core';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useLoad } from '@/lib/api/api';
import { Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { ExplorerFilters } from './ExplorerFilters';
import { InstanceFailure, ReadMarker } from './ExplorerParts';
import { encodeFilters, type FilterGroup, type FilterSchema } from '@/lib/model/explorerConditions';
import { formatValue, identityKey, readQuery } from '@/lib/model/explorerModel';
import { explorerText } from '@/lib/text/explorerText';
import { interfaceMetadata, searchInterface, type InterfaceMetadata } from './interfaceApi';
import { interfaceDefinitions } from '@/areas/catalog/interfaceModel';
import { displayProperties } from '@/lib/text/propertyDisplay';
import { route, updateParams } from '@/lib/state/router';
import { interfaceText as text } from '@/lib/text/uiText';
import '@/areas/catalog/interfaces.css';

export function InterfaceExplorer({ name }: { name: string }) {
  const { profile, token, identity, version, resources, params } = useWorkspace();
  const choices = interfaceDefinitions(resources ?? []);
  const selected = choices.find(item => item.apiName === name);
  const loader = useCallback(
    (signal: AbortSignal) => interfaceMetadata(profile, token, name, signal),
    [name, profile, token],
  );
  const metadata = useLoad(`${profile}:${identity.tokenId}:${name}:${version}`, loader);
  return (
    <div className="objects-workspace interface-explorer">
      <header className="objects-heading">
        <div>
          <h1>{explorerText.title}</h1>
          <span className="layer-label">{explorerText.layer}</span>
        </div>
        <a href={route(profile, 'objects')}>{text.backToTypes}</a>
      </header>
      <div className="interface-explorer-main">
        <div className="interface-explorer-toolbar">
          <label htmlFor="interface-search-type">{text.kind}</label>
          <HTMLSelect
            id="interface-search-type"
            value={name}
            options={[
              ...(!selected ? [{ value: name, label: name }] : []),
              ...choices.map(doc => ({ value: doc.apiName, label: resourceLabel(doc) })),
            ]}
            onChange={event =>
              updateParams(
                params,
                {
                  ifc: event.target.value,
                  filter: undefined,
                  sort: undefined,
                  size: undefined,
                  cols: undefined,
                  cursor: undefined,
                  prev: undefined,
                  ifcRow: undefined,
                },
                profile,
                'objects',
              )
            }
          />
          <Button small icon="refresh" variant="minimal" onClick={metadata.retry}>
            {explorerText.refreshAll}
          </Button>
        </div>
        {metadata.loading ? (
          <Loading />
        ) : metadata.error ? (
          <InstanceFailure error={metadata.error} retry={metadata.retry} profile={profile} repair={false} />
        ) : (
          metadata.data && <InterfaceResults key={name} metadata={metadata.data} />
        )}
      </div>
    </div>
  );
}

function InterfaceResults({ metadata }: { metadata: InterfaceMetadata }) {
  const { profile, token, params, identity, resources } = useWorkspace();
  const { definition } = metadata;
  const name = definition.apiName;
  const properties = useMemo(() => displayProperties(metadata.properties), [metadata.properties]);
  const schema = useMemo<FilterSchema>(
    () =>
      new Map([
        [
          name,
          {
            name: resourceLabel(definition),
            properties: new Map(properties.map(prop => [prop.apiName, prop])),
            relations: new Map(),
          },
        ],
      ]),
    [definition, name, properties],
  );
  const paramsKey = params.toString();
  const query = useMemo(
    () => readQuery(new URLSearchParams(paramsKey), name, schema, properties),
    [paramsKey, name, schema, properties],
  );
  const colsParam = params.get('cols');
  // 列选择只由 URL 的 cols 和接口属性决定；整体记忆化，下面的请求体与 loader 才能保持稳定。
  const { shown, columns, selected } = useMemo(() => {
    const visible = new Set((colsParam ?? properties.map(prop => prop.apiName).join(',')).split(','));
    const chosen = properties.filter(prop => visible.has(prop.apiName));
    return { shown: visible, columns: chosen, selected: chosen.map(prop => prop.apiName).join(',') };
  }, [colsParam, properties]);
  const cursor = params.get('cursor') ?? undefined;
  const payload = useMemo(
    () =>
      JSON.stringify({
        filter: query.filter,
        sort: query.sort,
        select: selected ? selected.split(',') : [],
        pageSize: query.size,
        cursor,
      }),
    [query, selected, cursor],
  );
  const available = metadata.implementations.length > 0;
  const queryInvalid = !!query.error;
  const loader = useCallback(
    (signal: AbortSignal) =>
      available && !queryInvalid
        ? searchInterface(profile, token, name, JSON.parse(payload), signal)
        : Promise.resolve(undefined),
    [available, queryInvalid, profile, token, name, payload],
  );
  const load = useLoad(`${name}:${definition.version}:${identity.tokenId}:${payload}`, loader);
  const data = load.data;
  const pending = useRef<HTMLDetailsElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const selection = params.get('ifcRow');
  useEffect(() => {
    if (!selection || !data) return;
    const frame = requestAnimationFrame(() => {
      const anchor = scroller.current?.querySelector<HTMLElement>(`[data-ifc-row="${CSS.escape(selection)}"]`);
      if (document.activeElement === document.body || document.activeElement?.classList.contains('skip-link'))
        anchor?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [data, selection]);
  const update = (patch: Record<string, string | undefined>, permitDirty = false) =>
    updateParams(params, { ifcRow: undefined, ...patch }, profile, 'objects', permitDirty);
  const changeQuery = (patch: Record<string, string | undefined>, permitDirty = false) =>
    update({ cursor: undefined, prev: undefined, ...patch }, permitDirty);
  const first = () => changeQuery(query.error ? { filter: undefined, sort: undefined, size: undefined } : {});
  const setSort = (field: string) => {
    const prior = query.sort.find(item => item.property === field);
    const next = prior?.direction === 'desc' ? [] : [{ property: field, direction: prior ? 'desc' : 'asc' }];
    changeQuery({ sort: next.length ? JSON.stringify(next) : undefined });
  };
  const apply = (tree: FilterGroup) => changeQuery({ filter: encodeFilters(tree) }, true);
  const typeLabels = new Map((resources ?? []).map(doc => [doc.apiName, resourceLabel(doc)]));
  const offset = query.previous.length * query.size;
  const status = query.error ?? load.error;
  return (
    <section className="object-results interface-results">
      <div className="results-heading">
        <div>
          <h2>{resourceLabel(definition)}</h2>
          <code>{definition.apiName}</code>
          <span className="muted"> · v{definition.version}</span>
        </div>
        <a href={route(profile, 'catalog', { kind: 'interfaceType', rid: definition.rid })}>{text.definition}</a>
      </div>
      {available && (
        <ExplorerFilters
          typeName={name}
          schema={schema}
          applied={query.filters}
          onApply={apply}
          editorRef={pending}
          shareHref={route(profile, 'objects', {
            ifc: name,
            filter: params.get('filter') ?? undefined,
            sort: params.get('sort') ?? undefined,
            cols: params.get('cols') ?? undefined,
            size: String(query.size),
          })}
        />
      )}
      <div className="interface-result-options">
        <span role="status">{data ? text.resultCount(data.total) : ''}</span>
        {!!properties.length && (
          <details className="explorer-column-settings">
            <summary>{text.columns}</summary>
            <div>
              {properties.map(prop => (
                <Checkbox
                  key={prop.apiName}
                  checked={shown.has(prop.apiName)}
                  onChange={event => {
                    const next = new Set(shown);
                    if (event.currentTarget.checked) next.add(prop.apiName);
                    else next.delete(prop.apiName);
                    changeQuery({ cols: next.size ? [...next].join(',') : '-' }, true);
                  }}
                >
                  {resourceLabel(prop)}
                </Checkbox>
              ))}
            </div>
          </details>
        )}
      </div>
      <div className="interface-result-scroll" data-view-scroll ref={scroller} aria-busy={load.loading}>
        {!available ? (
          <State title={text.noReadableImplementations} icon="cube" />
        ) : status ? (
          <InstanceFailure
            error={status}
            retry={load.retry}
            reset={first}
            profile={profile}
            repair={identity.operations.includes('models:read')}
            target={failingImplementation(status)}
          />
        ) : load.loading ? (
          <Loading />
        ) : data?.items.length ? (
          <table
            className="bp6-html-table bp6-html-table-condensed bp6-html-table-striped interface-results-table"
            aria-label={text.resultTable}
          >
            <thead>
              <tr>
                <th scope="col">{text.object}</th>
                <th scope="col">{text.objectType}</th>
                <th scope="col" className="interface-source-col">
                  {text.source}
                </th>
                {columns.map(prop => {
                  const direction = query.sort.find(item => item.property === prop.apiName)?.direction;
                  return (
                    <th
                      scope="col"
                      aria-sort={direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : 'none'}
                      key={prop.apiName}
                    >
                      {!prop.dataType.array ? (
                        <Button
                          small
                          variant="minimal"
                          icon={direction === 'desc' ? 'sort-desc' : 'sort-asc'}
                          aria-label={text.sortBy(resourceLabel(prop))}
                          onClick={() => setSort(prop.apiName)}
                        >
                          {resourceLabel(prop)}
                        </Button>
                      ) : (
                        resourceLabel(prop)
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {data.items.map(item => {
                const key = identityKey(item);
                return (
                  <tr key={key}>
                    <td>
                      <a
                        data-ifc-row={key}
                        href={route(profile, 'objects', {
                          type: item.objectRef.objectType,
                          pk: String(item.objectRef.primaryKey),
                          view: 'full',
                          back: route(profile, 'objects', { ...Object.fromEntries(params), ifcRow: key }),
                        })}
                      >
                        {String(item.title)}
                      </a>
                    </td>
                    <td>{typeLabels.get(item.objectType) ?? item.objectType}</td>
                    <td>{item.sourceState ? <BindingStatus value={item.sourceState.state} /> : '—'}</td>
                    {columns.map(prop => (
                      <td key={prop.apiName}>{formatValue(item.properties[prop.apiName], prop)}</td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          data && (
            <State
              title={explorerText.noMatch}
              icon="search"
              action={
                <Button
                  onClick={() => {
                    if (pending.current) {
                      pending.current.open = true;
                      pending.current.querySelector('summary')?.focus();
                    }
                  }}
                >
                  {text.adjustFilters}
                </Button>
              }
            />
          )
        )}
      </div>
      {data && (
        <div className="interface-page">
          <span>
            {data.total ? text.pageRange(offset + 1, offset + data.items.length, data.total) : text.resultCount(0)}
          </span>
          <HTMLSelect
            aria-label={text.pageSize}
            options={[50, 100, 200].map(size => ({ value: String(size), label: String(size) }))}
            value={String(query.size)}
            onChange={event => changeQuery({ size: event.target.value })}
          />
          <Button
            small
            icon="chevron-left"
            aria-label={text.previousPage}
            disabled={!query.previous.length}
            onClick={() =>
              update({
                cursor: query.previous.at(-1) ?? undefined,
                prev: query.previous.length > 1 ? JSON.stringify(query.previous.slice(0, -1)) : undefined,
              })
            }
          />
          <Button
            small
            icon="chevron-right"
            aria-label={text.nextPage}
            disabled={!data.nextCursor}
            onClick={() =>
              update({
                cursor: data.nextCursor ?? undefined,
                prev: JSON.stringify([...query.previous, cursor ?? null]),
              })
            }
          />
        </div>
      )}
      <ReadMarker context={data?.readContext} />
    </section>
  );
}

/** 接口查询失败时，服务端在 details 里标出出问题的实施类型；有它才给挂接修复入口。 */
function failingImplementation(error: { details: Record<string, unknown>[] }) {
  for (const detail of error.details) {
    for (const key of ['objectType', 'target', 'implementation'])
      if (typeof detail[key] === 'string') return detail[key] as string;
  }
  return undefined;
}
