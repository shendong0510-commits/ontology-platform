import { Button, Checkbox, HTMLSelect, InputGroup, Tab, Tabs, Tag } from '@blueprintjs/core';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLoad } from '@/lib/api/api';
import { CandidateWorkspace } from '@/areas/changes/CandidateWorkspace';
import { candidateParams, createCandidateReader } from '@/lib/api/candidateReader';
import { readAggregateOptions } from '@/lib/model/aggregateModel';
import { ErrorView, Heading, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { InterfaceExplorer } from './InterfaceExplorer';
import { resourceLabel } from '@/lib/text/displayLabels';
import { createExplorerReader, type ObjectRecord } from '@/lib/api/explorerApi';
import { encodeFilters, hasRelationConditions, type FilterGroup } from '@/lib/model/explorerConditions';
import {
  buildFilterSchema,
  defaultColumns,
  formatValue,
  matchesName,
  readQuery,
  type SavedFilterView,
} from '@/lib/model/explorerModel';
import { aggregateText, explorerText as text, exportText, propertyVisibilityText } from '@/lib/text/explorerText';
import { ExplorerFilters } from './ExplorerFilters';
import { ExplorerLanding } from './ExplorerLanding';
import { ExportDialog } from '@/areas/exchange/ExportDialog';
import { DerivedFailure, DerivedMark } from '@/areas/catalog/DerivedParts';
import { DomainBadge, InstanceFailure, ReadMarker, TypeMark } from './ExplorerParts';
import { ObjectDetail } from './ObjectDetail';
import { ObjectAggregation } from './ObjectAggregation';
import { displayProperties } from '@/lib/text/propertyDisplay';
import { hasRememberedResultScroll, navigate, route, updateParams } from '@/lib/state/router';
import { SavedObjectSetsMenu, SavedSetContext } from './SavedObjectSets';
import { useSavedObjectSet, type AvailableSavedSet, type SavedQueryDefinition } from './savedObjectSetsApi';
import { restoreSavedFilter } from './savedSetFilter';
import { openSavedObjectSet, previousSavedView, savedSetViewHref } from './savedSetNavigation';
import { savedSetText } from './savedSetText';
import { rememberResource } from '@/lib/state/recentResources';
import { preference, setPreference } from '@/lib/state/storage';
import { TypeDiscovery } from '@/areas/catalog/TypeDiscovery';
import { objectProperties, type Property, type Resource } from '@/lib/model/types';
import { scopeText } from '@/lib/text/uiText';
import '@/areas/objects/explorer.css';
import '@/areas/objects/aggregation.css';

export function Objects() {
  const { params } = useWorkspace();
  const ifc = params.get('ifc');
  if (ifc) return <InterfaceExplorer name={ifc} />;
  return params.has('candidate') ? (
    <CandidateWorkspace>
      <ObjectsWorkspace />
    </CandidateWorkspace>
  ) : (
    <ObjectsWorkspace />
  );
}
function ObjectsWorkspace() {
  const { profile, token, identity, resources, catalogError, params, refresh } = useWorkspace();
  const candidate = params.get('candidate'),
    revision = Number(params.get('revision'));
  const reader = useMemo(
    () =>
      candidate
        ? createCandidateReader(profile, token, identity.operations, { changeSetId: candidate, revision })
        : createExplorerReader(profile, token, identity.operations),
    [profile, token, identity.operations, candidate, revision],
  );
  const all = resources ?? [];
  const typeName = params.get('type') ?? '';
  const type = all.find(doc => doc.kind === 'objectType' && [doc.apiName, doc.rid].includes(typeName));
  const [generation, setGeneration] = useState(0);
  // 在实例浏览里打开的类型也记入“最近查看”，起点页与全局搜索共用这份记录。
  const typeRid = type?.rid;
  useEffect(() => {
    if (typeRid) rememberResource(profile, typeRid);
  }, [profile, typeRid]);
  const canUseSaved = !params.has('candidate') && reader.canRead && identity.operations.includes('metadata:read');
  const savedId = canUseSaved ? params.get('saved') : null;
  const savedLoad = useSavedObjectSet(profile, token, savedId, generation);
  const saved = savedLoad.data;
  const availableSaved = saved && saved.status !== 'unavailable' ? saved : undefined;
  const schema = useMemo(() => buildFilterSchema(resources ?? []), [resources]);
  const savedFilter = useMemo<SavedFilterView | undefined>(
    () =>
      availableSaved && {
        ...availableSaved.query,
        tree: restoreSavedFilter(availableSaved.query.filter, availableSaved.objectType, schema),
      },
    [availableSaved, schema],
  );
  const restoreHref =
    availableSaved && typeName !== availableSaved.objectType
      ? savedSetViewHref(profile, availableSaved, params.get('savedFrom'), savedFilter?.tree)
      : undefined;
  useEffect(() => {
    if (restoreHref) navigate(restoreHref, { replace: true, permitDirty: true });
  }, [restoreHref]);
  const savedBlocked = !!savedId && (!availableSaved || !!restoreHref);
  const backToPreviousView = canUseSaved
    ? previousSavedView(profile, identity.actorId, params.get('savedFrom'))
    : undefined;
  const exitSaved = () => {
    if (backToPreviousView) backToPreviousView();
    else navigate(route(profile, 'objects'), { replace: true });
  };
  const showHidden = params.get('hiddenColumns') === '1';
  const visible = useMemo(() => displayProperties(type ? objectProperties(type) : []), [type]);
  const columnCandidates = useMemo(
    () => (showHidden && type ? displayProperties(objectProperties(type), true) : visible),
    [showHidden, type, visible],
  );
  const query = useMemo(
    () => type && readQuery(params, type.apiName, schema, columnCandidates, savedFilter),
    [params, type, schema, columnCandidates, savedFilter],
  );
  const previousColumns = availableSaved?.query.select;
  const currentColumns = params.get('cols');
  const preservesSelection =
    !!availableSaved && currentColumns === (previousColumns ? previousColumns.join(',') || '-' : null);
  const aggregation = readAggregateOptions(params.get('aggregate'));
  const current: SavedQueryDefinition | undefined =
    canUseSaved &&
    !savedBlocked &&
    type &&
    query &&
    !query.error &&
    !aggregation.error &&
    (preservesSelection || currentColumns !== null)
      ? {
          objectType: type.apiName,
          query: {
            filter: query.filter,
            sort: query.sort,
            pageSize: query.size,
            select: preservesSelection ? previousColumns : currentColumns === '-' ? [] : currentColumns?.split(','),
          },
          display: {
            hiddenColumns: showHidden,
            perspective: params.get('perspective') === 'summary' ? 'summary' : 'objects',
            aggregate: aggregation.options,
          },
        }
      : undefined;
  const [readState, setReadState] = useState<{ type: string; state: string }>();
  const recordReadState = useCallback(
    (name: string, state: string) =>
      setReadState(previous =>
        previous?.type === name && previous.state === state ? previous : { type: name, state },
      ),
    [],
  );
  const [discovery, setDiscovery] = useState(() => preference(`objects.discover.${profile}`, true));
  const [narrow, setNarrow] = useState(() => innerWidth <= 1350);
  useEffect(() => {
    const resize = () => setNarrow(innerWidth <= 1350);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const showPanel = !savedBlocked && params.has('pk') && params.get('perspective') !== 'summary';
  const shownDiscovery = discovery && !(narrow && showPanel);
  const full = !savedBlocked && params.get('view') === 'full' && params.has('pk');
  const reload = () => {
    if (!navigate(location.pathname + location.search, { replace: true })) return;
    setGeneration(n => n + 1);
    refresh();
  };
  if (!reader.canRead)
    return (
      <div className="objects-no-access">
        <Heading title={text.title} layer={text.layer} />
        <State title={text.noPermission} description={text.permissionNext} icon="lock" />
        <ReadMarker />
      </div>
    );
  if (!identity.operations.includes('metadata:read') && !full)
    return (
      <div className="objects-no-access">
        <Heading title={text.title} layer={text.layer} />
        <State title={text.noPermission} description={scopeText.noMetadata} icon="lock" />
        <ReadMarker />
      </div>
    );
  if (catalogError)
    return (
      <div className="objects-no-access">
        <Heading title={text.title} layer={text.layer} />
        <InstanceFailure error={catalogError} retry={refresh} profile={profile} repair={reader.canRepair} />
      </div>
    );
  if (full)
    return (
      <ObjectDetail
        key={typeName + ':' + params.get('pk')}
        reader={reader}
        type={type?.apiName ?? typeName}
        pk={params.get('pk')!}
        full
        all={all}
        generation={generation}
        onClose={() => navigate(route(profile, 'objects', { type: type?.apiName, ...candidateParams(params) }))}
      />
    );
  return (
    <div
      className={`objects-workspace${!shownDiscovery ? ' discovery-closed' : ''}${showPanel ? ' has-object-panel' : ''}`}
    >
      <header className="objects-heading">
        <div>
          <h1>{text.title}</h1>
          <span className="layer-label">{text.layer}</span>
        </div>
        <div>
          {canUseSaved && (
            <SavedObjectSetsMenu
              current={current}
              activeId={savedId}
              onOpen={id => openSavedObjectSet(profile, identity.actorId, id)}
              onDeleted={exitSaved}
            />
          )}
          {!saved && backToPreviousView && (
            <Button small icon="arrow-left" variant="minimal" onClick={backToPreviousView}>
              {savedSetText.back}
            </Button>
          )}
          <Button
            small
            icon={shownDiscovery ? 'panel-stats' : 'menu'}
            variant="minimal"
            aria-label={shownDiscovery ? text.hideDiscover : text.showDiscover}
            onClick={() => {
              if (narrow && showPanel) {
                updateParams(params, { pk: undefined }, profile, 'objects', true);
                setDiscovery(true);
                setPreference(`objects.discover.${profile}`, true);
              } else {
                setDiscovery(!discovery);
                setPreference(`objects.discover.${profile}`, !discovery);
              }
            }}
          >
            {text.discover}
          </Button>
          <Button small icon="refresh" variant="minimal" onClick={reload}>
            {text.refreshAll}
          </Button>
        </div>
      </header>
      {saved && <SavedSetContext detail={saved} onBack={backToPreviousView} retry={savedLoad.retry} />}
      <div className="objects-columns">
        <TypeDiscovery all={all} type={type} visible={shownDiscovery} readState={readState} />
        {savedBlocked ? (
          <section className="object-results">
            {savedLoad.error ? (
              <ErrorView error={savedLoad.error} retry={savedLoad.retry} />
            ) : saved?.status === 'unavailable' ? null : (
              <Loading />
            )}
          </section>
        ) : type && query ? (
          <ObjectResults
            key={type.apiName + ':' + (savedId ?? '')}
            type={type}
            all={all}
            reader={reader}
            generation={generation}
            onReadState={recordReadState}
            query={query}
            schema={schema}
            visibleProperties={visible}
            columnCandidates={columnCandidates}
            saved={availableSaved}
            savedFilter={savedFilter}
            preservesSelection={preservesSelection}
          />
        ) : typeName ? (
          <section className="object-results">
            <State title={text.unknownType} description={text.unknownTypeNext} icon="search" />
            <ReadMarker />
          </section>
        ) : (
          <ExplorerLanding all={all} canUseSaved={canUseSaved} />
        )}
      </div>
    </div>
  );
}
interface ObjectResultsProps {
  type: Resource;
  all: Resource[];
  reader: ReturnType<typeof createExplorerReader>;
  generation: number;
  onReadState: (name: string, state: string) => void;
  query: ReturnType<typeof readQuery>;
  schema: ReturnType<typeof buildFilterSchema>;
  visibleProperties: Property[];
  columnCandidates: Property[];
  saved?: AvailableSavedSet;
  savedFilter?: SavedFilterView;
  preservesSelection: boolean;
}

function ObjectResults({
  type,
  all,
  reader,
  generation,
  onReadState,
  query,
  schema: filterSchema,
  visibleProperties,
  columnCandidates,
  saved,
  savedFilter,
  preservesSelection,
}: ObjectResultsProps) {
  const { profile, identity, params } = useWorkspace();
  const summarizing = params.get('perspective') === 'summary';
  const configuration = params.get('aggregate');
  const [filterPending, setFilterPending] = useState(false);
  const definitionHref =
    identity.role !== 'consumer'
      ? route(profile, 'catalog', { rid: type.rid, cs: params.get('candidate') ?? 'new' })
      : undefined;
  const showHidden = params.get('hiddenColumns') === '1';
  const readOnlyFilter = !!savedFilter && !savedFilter.tree;
  const relatedFilter = readOnlyFilter || hasRelationConditions(query.filters);
  const mandatory = saved
    ? []
    : [type.titleProperty, type.primaryKey].filter((p): p is string =>
        visibleProperties.some(prop => prop.apiName === p),
      );
  const prefKey = `objects.columns.${profile}.${type.rid}`;
  const stored: unknown = preference(prefKey, null);
  const preferred = params.has('cols')
    ? (params.get('cols') ?? '').split(',')
    : // 派生属性每行都要实时计算，默认不放进表格；需要时从列设置加。
      Array.isArray(stored) && stored.every(name => typeof name === 'string')
      ? stored
      : defaultColumns(visibleProperties, mandatory);
  const byName = new Map(columnCandidates.map(prop => [prop.apiName, prop]));
  const columns = displayProperties(
    [...new Set([...mandatory, ...preferred])].flatMap(name => {
      const prop = byName.get(name);
      return prop ? [prop] : [];
    }),
    showHidden,
  );
  const columnKey = columns.map(prop => prop.apiName).join(',');
  const linkColumn = columns.some(prop => prop.apiName === type.titleProperty)
    ? type.titleProperty
    : columns.some(prop => prop.apiName === type.primaryKey)
      ? type.primaryKey
      : '$object';
  const encodedColumns = columnKey || '-';
  const recanonicalize = !preservesSelection && params.has('cols') && params.get('cols') !== encodedColumns;
  const pendingUrlUpdate =
    !query.error && (recanonicalize || (!preservesSelection && !params.has('cols')) || !params.has('size'));
  useEffect(() => {
    if (pendingUrlUpdate)
      navigate(
        route(profile, 'objects', {
          ...Object.fromEntries(params),
          cols: encodedColumns,
          size: params.get('size') ?? String(query.size),
          ...(recanonicalize ? { cursor: undefined, prev: undefined } : {}),
        }),
        { replace: true, permitDirty: true },
      );
  }, [params, profile, encodedColumns, query.size, pendingUrlUpdate, recanonicalize]);
  const select = preservesSelection ? saved?.query.select : columnKey ? columnKey.split(',') : [];
  const queryKey = JSON.stringify({
    filter: query.filter,
    sort: query.sort,
    pageSize: query.size,
    select,
    cursor: recanonicalize ? undefined : (params.get('cursor') ?? undefined),
  });
  const loader = useCallback(
    (signal: AbortSignal) =>
      query.error || summarizing
        ? Promise.resolve(undefined)
        : reader.search(type.apiName, JSON.parse(queryKey), signal),
    [reader, type.apiName, queryKey, query.error, summarizing],
  );
  const load = useLoad((summarizing ? 'summary' : queryKey) + ':' + generation, loader);
  const data = load.data;
  const [exporting, setExporting] = useState(false);
  useEffect(() => {
    // A related query may fail on a linked type or source. Its error cannot diagnose this type.
    if (summarizing || load.loading || (load.error && relatedFilter)) return;
    const code = load.error?.code;
    const unavailable = code?.startsWith('SOURCE_') || code === 'ASSET_CATALOG_UNINITIALIZED';
    const states: Record<string, string> = {
      OBJECT_TYPE_UNBOUND: 'unbound',
      BINDING_INVALID: 'invalid',
      BINDING_STALE: 'stale',
      BINDING_DISABLED: 'disabled',
    };
    const state = unavailable ? 'unavailable' : code ? states[code] : data?.sourceState.state;
    if (state) onReadState(type.apiName, state);
  }, [load.loading, load.error, data, relatedFilter, summarizing, type.apiName, onReadState]);
  const results = useRef<HTMLDivElement>(null);
  const filterEditor = useRef<HTMLDetailsElement>(null);
  const focused = useRef('');
  const restoredPosition = useRef(false);
  const [sortError, setSortError] = useState('');
  // Changes within this results view keep the same editor unless the filter is explicitly applied.
  const update = useCallback(
    (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'objects', true),
    [params, profile],
  );
  const first = () => {
    update({ cursor: undefined, prev: undefined, pk: undefined });
    load.retry();
  };
  const close = useCallback(() => {
    const pk = params.get('pk');
    updateParams(
      params,
      { pk: undefined, panel: undefined, pos: undefined, hpos: undefined },
      profile,
      'objects',
      true,
    );
    requestAnimationFrame(() =>
      results.current
        ?.querySelector<HTMLElement>(`[data-pk="${CSS.escape(pk ?? '')}"]`)
        ?.focus({ preventScroll: true }),
    );
  }, [params, profile]);
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const opened = document.querySelector<HTMLDetailsElement>(
        '.explorer-column-settings[open], .filter-builder[open]',
      );
      if (opened) {
        opened.open = false;
        opened.querySelector('summary')?.focus();
        event.preventDefault();
        return;
      }
      if (!summarizing && params.has('pk')) {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [params, close, summarizing]);
  const returnRow = params.get('row') ?? params.get('pk');
  const returnTop = params.get('pos');
  const returnLeft = params.get('hpos');
  useEffect(() => {
    if ((!returnRow && returnTop === null) || !data || hasRememberedResultScroll()) return;
    const timer = requestAnimationFrame(() => {
      const scroller = results.current;
      if (!scroller) return;
      const row = returnRow ? scroller.querySelector<HTMLElement>(`[data-pk="${CSS.escape(returnRow)}"]`) : undefined;
      const top = Number(returnTop),
        left = Number(returnLeft);
      if (returnTop === null || !Number.isFinite(top) || top < 0) {
        row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return;
      }
      // An explicit return or shared link carries the original result position.
      if (restoredPosition.current) return;
      restoredPosition.current = true;
      if (scroller.scrollTop === 0 && scroller.scrollLeft === 0)
        scroller.scrollTo(Number.isFinite(left) && left >= 0 ? left : 0, top);
      if (document.activeElement === document.body) {
        const bounds = row?.getBoundingClientRect();
        const header = scroller.querySelector('th')?.getBoundingClientRect().bottom ?? 0;
        const visible = bounds && bounds.bottom > header && bounds.top < scroller.getBoundingClientRect().bottom;
        (visible ? row : scroller)?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(timer);
  }, [data, returnRow, returnTop, returnLeft]);
  const setSort = useCallback(
    (name: string) => {
      const prior = query.sort.find(s => s.property === name);
      if (!prior && query.sort.length >= 3) {
        setSortError(text.sortLimit);
        return;
      }
      const sort =
        prior?.direction === 'desc'
          ? query.sort.filter(s => s !== prior)
          : prior
            ? query.sort.map(s => (s === prior ? { ...s, direction: 'desc' } : s))
            : [...query.sort, { property: name, direction: 'asc' }];
      setSortError('');
      update({
        sort: sort.length ? JSON.stringify(sort) : undefined,
        cursor: undefined,
        prev: undefined,
        pk: undefined,
        row: undefined,
      });
    },
    [query.sort, update],
  );
  const definitions = useMemo<ColumnDef<ObjectRecord>[]>(() => {
    const names = columnKey ? columnKey.split(',') : [];
    const titleName = names.includes(type.titleProperty ?? '') ? type.titleProperty : undefined;
    const objectLink = (item: ObjectRecord, label: string) => {
      const pk = String(item.primaryKey);
      const href = route(profile, 'objects', {
        ...Object.fromEntries(params),
        pk,
        row: pk,
        panel: undefined,
        pos: undefined,
        hpos: undefined,
      });
      return (
        <a
          tabIndex={-1}
          title={label}
          href={href}
          onClick={event => {
            if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            navigate(href, { permitDirty: true });
          }}
        >
          <TypeMark name={resourceLabel(type)} icon={type.icon} color={type.color} />
          <span>{label}</span>
        </a>
      );
    };
    const result: ColumnDef<ObjectRecord>[] = names.map(name => {
      const prop = objectProperties(type).find(p => p.apiName === name)!;
      return {
        id: name,
        header: () => {
          const sort = query.sort.find(s => s.property === name);
          return (
            <button
              className={['integer', 'double', 'decimal'].includes(prop.dataType.base) ? 'numeric-value' : undefined}
              disabled={prop.dataType.array}
              title={prop.dataType.array ? text.arrayNoSort : text.sortHelp}
              aria-label={text.sort + ' ' + resourceLabel(prop)}
              onClick={() => setSort(name)}
            >
              {resourceLabel(prop)}
              {prop.derived && <DerivedMark />}
              <small>
                {prop.dataType.array
                  ? text.arrayNoSort
                  : sort
                    ? `${query.sort.indexOf(sort) + 1}${sort.direction === 'asc' ? ' ↑' : ' ↓'}`
                    : ''}
              </small>
            </button>
          );
        },
        cell: ({ row }) => {
          const item = row.original;
          if (prop.derived && item.derived?.[name]?.status === 'error')
            return (
              <span className={['integer', 'double', 'decimal'].includes(prop.dataType.base) ? 'numeric-value' : ''}>
                <DerivedFailure value={item.derived[name]} />
              </span>
            );
          const value = name === titleName ? String(item.title) : formatValue(item.properties[name], prop);
          if (name === linkColumn) return objectLink(item, value);
          return (
            <span
              className={
                ['integer', 'double', 'decimal'].includes(prop.dataType.base)
                  ? 'numeric-value'
                  : name === type.primaryKey
                    ? 'key-value'
                    : ''
              }
              title={value}
            >
              {value}
            </span>
          );
        },
      };
    });
    if (linkColumn === '$object')
      result.unshift({
        id: linkColumn,
        header: text.objectColumn,
        cell: ({ row }) => objectLink(row.original, String(row.original.primaryKey)),
      });
    return result;
  }, [columnKey, linkColumn, type, query.sort, params, profile, setSort]);
  const table = useReactTable({ data: data?.items ?? [], columns: definitions, getCoreRowModel: getCoreRowModel() });
  const focusKey = data?.items.some(item => String(item.primaryKey) === focused.current)
    ? focused.current
    : String(data?.items[0]?.primaryKey ?? '');
  const ordinarySize = [50, 100, 200].includes(query.size);
  const ordinarySort = query.sort.filter(item =>
    columnCandidates.some(prop => prop.apiName === item.property && !prop.dataType.array),
  );
  const apply = (tree: FilterGroup) =>
    update({
      saved: undefined,
      filter: encodeFilters(tree),
      cursor: undefined,
      prev: undefined,
      pk: undefined,
      row: undefined,
      panel: undefined,
      pos: undefined,
      hpos: undefined,
      ...(saved
        ? {
            size: ordinarySize ? String(query.size) : '50',
            sort: ordinarySort.length ? JSON.stringify(ordinarySort) : undefined,
          }
        : {}),
    });
  const resetQuery = () => {
    if (saved) {
      navigate(savedSetViewHref(profile, saved, params.get('savedFrom'), savedFilter?.tree), {
        replace: true,
        permitDirty: true,
      });
      return;
    }
    update({
      filter: undefined,
      sort: undefined,
      size: undefined,
      cols: undefined,
      hiddenColumns: undefined,
      cursor: undefined,
      prev: undefined,
      pk: undefined,
      row: undefined,
    });
  };
  const editFilters = () => {
    const editor = filterEditor.current;
    if (!editor) return;
    editor.open = true;
    editor.querySelector('summary')?.focus();
  };
  const sharedSummary =
    summarizing && configuration && !readAggregateOptions(configuration).error ? configuration : undefined;
  const shareHref =
    !query.error &&
    !readOnlyFilter &&
    ordinarySize &&
    ordinarySort.length === query.sort.length &&
    (query.filters.children.length || sharedSummary)
      ? route(profile, 'objects', {
          ...candidateParams(params),
          type: type.apiName,
          filter: encodeFilters(query.filters),
          sort: params.get('sort') ?? undefined,
          size: String(query.size),
          cols: encodedColumns,
          hiddenColumns: showHidden ? '1' : undefined,
          perspective: summarizing ? 'summary' : undefined,
          aggregate: sharedSummary,
        })
      : undefined;
  const switchPerspective = (value: string) => {
    restoredPosition.current = false;
    const scroller = results.current;
    update(
      value === 'summary' && scroller
        ? {
            perspective: 'summary',
            pos: String(Math.round(scroller.scrollTop)),
            hpos: String(Math.round(scroller.scrollLeft)),
          }
        : { perspective: value === 'summary' ? 'summary' : undefined },
    );
  };
  const selectColumns = (next: Property[]) => {
    const ordered = displayProperties(next, showHidden);
    if (!saved)
      setPreference(
        prefKey,
        displayProperties(ordered).map(prop => prop.apiName),
      );
    update({
      cols: ordered.map(prop => prop.apiName).join(',') || '-',
      cursor: undefined,
      prev: undefined,
      row: undefined,
    });
  };
  const toggleHidden = (enabled: boolean) => {
    if (enabled) {
      update({ hiddenColumns: '1' });
      return;
    }
    const sort = query.sort.filter(item => visibleProperties.some(prop => prop.apiName === item.property));
    update({
      hiddenColumns: undefined,
      cols:
        displayProperties(columns)
          .map(prop => prop.apiName)
          .join(',') || '-',
      sort: sort.length ? JSON.stringify(sort) : undefined,
      cursor: undefined,
      prev: undefined,
    });
  };
  return (
    <>
      <section className="object-results" aria-label={summarizing ? undefined : text.result(data?.total ?? 0)}>
        <header className="results-heading">
          <div>
            <h2 title={resourceLabel(type)}>
              <TypeMark icon={type.icon} color={type.color} />
              {resourceLabel(type)}
            </h2>
            <DomainBadge name={type.apiName} all={all} />
          </div>
          {definitionHref && (
            <a title={text.definition} href={definitionHref}>
              {text.definition}
            </a>
          )}
        </header>
        {readOnlyFilter ? (
          <p className="saved-set-filter-note">{savedSetText.readOnlyFilter}</p>
        ) : (
          <ExplorerFilters
            key={generation}
            typeName={type.apiName}
            schema={filterSchema}
            applied={query.filters}
            onApply={apply}
            shareHref={shareHref}
            editorRef={filterEditor}
            onDirtyChange={setFilterPending}
          />
        )}
        <div className="results-view-tools object-perspectives">
          <Tabs
            id="object-perspectives"
            selectedTabId={summarizing ? 'summary' : 'objects'}
            onChange={value => switchPerspective(String(value))}
          >
            <Tab id="objects" title={aggregateText.objects} />
            <Tab id="summary" title={aggregateText.summary} />
          </Tabs>
          {!summarizing && (
            <>
              <strong>{data ? text.result(data.total) : '—'}</strong>
              <span title={text.sortHelp}>{text.noSort}</span>
              <ResultColumnPicker
                type={type}
                candidates={columnCandidates}
                selected={columns}
                mandatory={mandatory}
                showHidden={showHidden}
                onToggleHidden={toggleHidden}
                onSelect={selectColumns}
              />
              <Button
                small
                variant="minimal"
                icon="download"
                disabled={!data || !!load.error || !!query.error}
                onClick={() => setExporting(true)}
              >
                {exportText.button}
              </Button>
            </>
          )}
          {exporting && data && (
            <ExportDialog
              type={type}
              columns={columns}
              query={JSON.parse(queryKey)}
              total={data.total}
              pageRows={data.items.length}
              fingerprint={data.readContext?.dependencyFingerprint}
              onClose={() => setExporting(false)}
            />
          )}
        </div>
        {summarizing && query.error && (
          <InstanceFailure
            error={query.error}
            retry={first}
            profile={profile}
            type={type.apiName}
            repair={false}
            reset={resetQuery}
          />
        )}
        <ObjectAggregation
          active={summarizing}
          type={type.apiName}
          properties={columnCandidates}
          reader={reader}
          filter={query.filter}
          configuration={configuration}
          generation={generation}
          onApply={aggregate => update({ aggregate })}
          filterPending={filterPending}
          invalidFilter={!!query.error}
        />
        {!summarizing && (
          <>
            {sortError && (
              <p className="object-inline-error" role="alert">
                {sortError}
              </p>
            )}
            <div
              className="object-table-scroll"
              ref={results}
              data-view-scroll=""
              aria-busy={load.loading}
              tabIndex={-1}
            >
              {query.error || load.error ? (
                <InstanceFailure
                  error={query.error ?? load.error!}
                  retry={load.retry}
                  reset={query.error ? resetQuery : first}
                  profile={profile}
                  type={type.apiName}
                  repair={reader.canRepair}
                />
              ) : !data ? (
                <Loading />
              ) : !data.items.length ? (
                <State
                  title={text.zero}
                  description={query.filter ? text.noMatch : text.emptyTable}
                  action={
                    query.filter ? (
                      !readOnlyFilter && <Button onClick={editFilters}>{text.adjustFilters}</Button>
                    ) : definitionHref ? (
                      <a href={definitionHref}>{text.definition}</a>
                    ) : undefined
                  }
                />
              ) : (
                <table className="object-result-table" aria-label={text.title}>
                  <thead>
                    {table.getHeaderGroups().map(group => (
                      <tr key={group.id}>
                        {group.headers.map(header => (
                          <th
                            key={header.id}
                            className={header.id === linkColumn ? 'object-title-column' : undefined}
                            aria-sort={
                              query.sort.find(s => s.property === header.id)?.direction === 'asc'
                                ? 'ascending'
                                : query.sort.find(s => s.property === header.id)?.direction === 'desc'
                                  ? 'descending'
                                  : 'none'
                            }
                          >
                            {flexRender(header.column.columnDef.header, header.getContext())}
                          </th>
                        ))}
                      </tr>
                    ))}
                  </thead>
                  <tbody>
                    {table.getRowModel().rows.map((row, index) => (
                      <tr
                        id={'object-row-' + encodeURIComponent(String(row.original.primaryKey))}
                        key={String(row.original.primaryKey)}
                        data-pk={String(row.original.primaryKey)}
                        aria-selected={params.get('pk') === String(row.original.primaryKey)}
                        tabIndex={focusKey === String(row.original.primaryKey) ? 0 : -1}
                        onFocus={event => {
                          focused.current = String(row.original.primaryKey);
                          results.current?.querySelectorAll<HTMLElement>('tbody tr[tabindex="0"]').forEach(element => {
                            element.tabIndex = -1;
                          });
                          event.currentTarget.tabIndex = 0;
                        }}
                        onKeyDown={e => {
                          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                            e.preventDefault();
                            const items = results.current?.querySelectorAll<HTMLElement>('tbody tr');
                            items?.[
                              Math.max(0, Math.min((items?.length ?? 1) - 1, index + (e.key === 'ArrowDown' ? 1 : -1)))
                            ]?.focus();
                          } else if (e.key === 'Enter') {
                            e.preventDefault();
                            update({
                              pk: String(row.original.primaryKey),
                              row: String(row.original.primaryKey),
                              panel: undefined,
                              pos: undefined,
                              hpos: undefined,
                            });
                          }
                        }}
                        onClick={e => {
                          if (!(e.target as Element).closest('a'))
                            update({
                              pk: String(row.original.primaryKey),
                              row: String(row.original.primaryKey),
                              panel: undefined,
                              pos: undefined,
                              hpos: undefined,
                            });
                        }}
                      >
                        {row.getVisibleCells().map(cell => (
                          <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <footer className="object-pagination">
              <label>
                {text.pageSize}
                <HTMLSelect
                  aria-label={text.pageSize}
                  value={query.size}
                  options={ordinarySize ? [50, 100, 200] : [query.size, 50, 100, 200]}
                  onChange={e =>
                    update({ size: e.target.value, cursor: undefined, prev: undefined, pk: undefined, row: undefined })
                  }
                />
              </label>
              <span>
                {data && !load.error && !query.error
                  ? text.page(query.previous.length + 1, Math.ceil(data.total / query.size))
                  : ''}
              </span>
              <div>
                <Button
                  small
                  disabled={!query.previous.length || load.loading}
                  onClick={() =>
                    update({
                      cursor: query.previous.at(-1) ?? undefined,
                      prev: query.previous.length > 1 ? JSON.stringify(query.previous.slice(0, -1)) : undefined,
                      pk: undefined,
                      row: undefined,
                    })
                  }
                >
                  {text.prev}
                </Button>
                <Button
                  small
                  disabled={!data?.nextCursor || load.loading}
                  onClick={() =>
                    update({
                      cursor: data?.nextCursor ?? undefined,
                      prev: JSON.stringify([...query.previous, params.get('cursor') ?? null]),
                      pk: undefined,
                      row: undefined,
                    })
                  }
                >
                  {text.next}
                </Button>
              </div>
            </footer>
            <div className="results-context">
              <ReadMarker context={data?.readContext} />
              <small>{text.keys}</small>
            </div>
          </>
        )}
      </section>
      {!summarizing && params.has('pk') && (
        <ObjectDetail
          key={type.apiName + ':' + params.get('pk') + ':' + generation}
          reader={reader}
          type={type.apiName}
          pk={params.get('pk')!}
          full={false}
          all={all}
          generation={generation}
          onClose={close}
        />
      )}
    </>
  );
}

function ResultColumnPicker({
  type,
  candidates,
  selected,
  mandatory,
  showHidden,
  onToggleHidden,
  onSelect,
}: {
  type: Resource;
  candidates: Property[];
  selected: Property[];
  mandatory: string[];
  showHidden: boolean;
  onToggleHidden: (enabled: boolean) => void;
  onSelect: (next: Property[]) => void;
}) {
  const [search, setSearch] = useState('');
  const settings = useRef<HTMLDetailsElement>(null);
  const hasHiddenColumns = type.properties?.some(prop => prop.visibility === 'hidden');
  const matches = candidates.filter(prop => matchesName(prop, search.trim().toLocaleLowerCase()));
  return (
    <details
      ref={settings}
      className="explorer-column-settings"
      onToggle={event => {
        if (event.currentTarget.open) {
          const builder = document.querySelector<HTMLDetailsElement>('.filter-builder[open]');
          if (builder) builder.open = false;
        }
      }}
    >
      <summary>
        {text.columns}
        {showHidden && hasHiddenColumns && (
          <Tag minimal className="column-mode">
            {text.hiddenColumnsShown}
          </Tag>
        )}
      </summary>
      <div>
        {mandatory.length > 0 && <small>{text.columnsHelp}</small>}
        <div className="column-picker-tools">
          <InputGroup
            aria-label={text.searchColumns}
            placeholder={text.searchColumns}
            leftIcon="search"
            autoComplete="off"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          {hasHiddenColumns && (
            <Checkbox checked={showHidden} onChange={event => onToggleHidden(event.currentTarget.checked)}>
              {text.showHiddenColumns}
            </Checkbox>
          )}
        </div>
        {matches.map(prop => (
          <Checkbox
            key={prop.rid}
            disabled={mandatory.includes(prop.apiName)}
            checked={selected.some(column => column.apiName === prop.apiName)}
            onChange={e =>
              onSelect(
                e.currentTarget.checked
                  ? [...selected, prop]
                  : selected.filter(column => column.apiName !== prop.apiName),
              )
            }
          >
            {resourceLabel(prop)}
            <code>{prop.apiName}</code>
            {mandatory.includes(prop.apiName) && (
              <small>{prop.apiName === type.primaryKey ? text.primaryKey : text.titleProperty}</small>
            )}
            {prop.visibility !== 'normal' && <small>{propertyVisibilityText[prop.visibility]}</small>}
          </Checkbox>
        ))}
        {!matches.length && <small role="status">{search ? text.noPropertyMatches : text.noProperties}</small>}
        <Button
          small
          onClick={() => {
            if (settings.current) {
              settings.current.open = false;
              settings.current.querySelector('summary')?.focus();
            }
          }}
        >
          {text.closeSettings}
        </Button>
      </div>
    </details>
  );
}
