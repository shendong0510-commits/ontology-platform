import { Button, Tab, Tabs, Tag } from '@blueprintjs/core';
import { useCallback, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useLoad } from '@/lib/api/api';
import { BindingStatus } from '@/areas/data/BindingReports';
import { candidateParams } from '@/lib/api/candidateReader';
import { CopyValue, Loading } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import type { ExplorerReader, ObjectPage, ObjectRecord, PropertySource } from '@/lib/api/explorerApi';
import { cardinality, detailHref, formatValue, parseList, safeBack, type TrailStep } from '@/lib/model/explorerModel';
import { explorerText as text } from '@/lib/text/explorerText';
import { useAssetNames } from '@/areas/data/assetNames';
import { DerivedEvidence, DerivedFailure, DerivedMark } from '@/areas/catalog/DerivedParts';
import { DomainBadge, InstanceFailure, ReadMarker } from './ExplorerParts';
import { ObjectRelationGraph } from './ObjectRelationGraph';
import { displayProperties, objectTitle } from '@/lib/text/propertyDisplay';
import { navigate, route } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';
import { ObjectActions } from '@/areas/kinetics/Actions';
import { ObjectFunctions } from '@/areas/kinetics/FunctionRun';
import { actionText, functionText, sourceText } from '@/lib/text/uiText';
import '@/areas/kinetics/actions.css';
import '@/areas/kinetics/functions.css';

export function ObjectDetail({
  reader,
  type,
  pk,
  full,
  all,
  generation,
  onClose,
}: {
  reader: ExplorerReader;
  type: string;
  pk: string;
  full: boolean;
  all: Resource[];
  generation: number;
  onClose: () => void;
}) {
  const { profile, identity, params } = useWorkspace();
  const loader = useCallback((signal: AbortSignal) => reader.one(type, pk, signal), [reader, type, pk]);
  const load = useLoad(type + ':' + pk + ':' + generation, loader);
  const object = load.data;
  const meta = all.find(doc => doc.kind === 'objectType' && doc.apiName === type);
  const labelByType = new Map(all.map(doc => [doc.apiName, resourceLabel(doc)]));
  const presented = object && { ...object, title: objectTitle(object, meta) };
  const canReadMetadata = identity.operations.includes('metadata:read');
  const [graphOpen, setGraphOpen] = useState(false);
  const panelScroll = useRef<HTMLElement>(null);
  // 候选试读只读候选定义，不能在候选上运行函数或发起行动；这一页签只在正式视图出现。
  const kineticsAllowed =
    !params.has('candidate') &&
    (identity.operations.includes('functions:run') || identity.operations.some(op => op.startsWith('actions:')));
  const requestedPanel = params.get('panel');
  const panel =
    requestedPanel === 'relations'
      ? 'relations'
      : requestedPanel === 'kinetics' && kineticsAllowed
        ? 'kinetics'
        : 'properties';
  let trail: TrailStep[] = [];
  try {
    trail = parseList<TrailStep>(
      params.get('trail'),
      (v): v is TrailStep =>
        !!v &&
        typeof v === 'object' &&
        ['type', 'pk', 'title'].every(key => key in v && typeof (v as Record<string, unknown>)[key] === 'string'),
      5,
    );
  } catch {
    /* Optional navigation context never controls authorization. */
  }
  trail = trail.map(step => {
    const stepType = all.find(doc => doc.kind === 'objectType' && doc.apiName === step.type);
    return stepType && !displayProperties(stepType.properties).some(prop => prop.apiName === stepType.titleProperty)
      ? { ...step, title: step.pk }
      : step;
  });
  const properties = presented && <ObjectProperties object={presented} meta={meta} canReadMetadata={canReadMetadata} />;
  const relations = presented && (
    <section className="object-relations">
      <h2>
        {text.related} <small>{presented.links.length}</small>
      </h2>
      {!presented.links.length && <p className="muted">{text.noLinks}</p>}
      {presented.links.map(side => (
        <RelationSide
          key={side.linkTypeRid + ':' + side.apiName}
          side={side}
          object={presented}
          reader={reader}
          all={all}
          generation={generation}
        />
      ))}
    </section>
  );
  const kinetics = presented && kineticsAllowed && (
    <section className="object-kinetics">
      <h2>{functionText.forObject}</h2>
      <ObjectFunctions type={type} primaryKey={presented.primaryKey} />
      {identity.operations.some(op => op.startsWith('actions:')) && (
        <>
          <h2>{actionText.forObject}</h2>
          <ObjectActions type={type} primaryKey={presented.primaryKey} />
        </>
      )}
    </section>
  );
  const source = presented && reader.canSeeSources && (
    <section className="object-source">
      <h2>{text.source}</h2>
      <dl>
        <dt>{text.sourceState}</dt>
        <dd>
          <BindingStatus value={presented.sourceState.state} />
        </dd>
        <dt>{text.bindingVersion}</dt>
        <dd>{presented.sourceState.bindingVersion ?? '—'}</dd>
        <dt>{text.asset}</dt>
        <dd>
          <code>{presented.provenance?.assetId ?? '—'}</code>
        </dd>
        {presented.readContext?.assets
          ?.filter(asset => asset.assetId === presented.provenance?.assetId)
          .map(asset => (
            <div key={asset.assetId}>
              <dt>{text.assetVersion}</dt>
              <dd>
                {text.schemaVersion} {asset.schemaVersion} · {text.dataVersion} {asset.dataVersion}
              </dd>
            </div>
          ))}
      </dl>
      <a href={route(profile, 'bindings', { target: type, cs: params.get('candidate') ?? 'new' })}>
        {text.sourceBinding} →
      </a>
    </section>
  );
  return (
    <section
      className={full ? 'object-full' : 'object-panel'}
      aria-label={text.detail}
      data-object-key={pk}
      ref={panelScroll}
    >
      <div className="object-detail-bar">
        {full ? (
          <a href={safeBack(params.get('back'), profile, params)}>← {text.backResults}</a>
        ) : (
          <strong>{text.detail}</strong>
        )}
        <Button
          small
          variant="minimal"
          icon={full ? 'refresh' : 'cross'}
          aria-label={full ? text.refresh : text.close}
          onClick={full ? load.retry : onClose}
        />
      </div>
      {full && trail.length > 0 && (
        <nav className="object-trail" aria-label={text.trail} title={text.trailHelp}>
          <span>{text.trail}</span>
          {trail.map((step, index) => (
            <a
              key={index}
              title={step.title}
              href={route(profile, 'objects', {
                ...candidateParams(params),
                type: step.type,
                pk: step.pk,
                title: step.title,
                view: 'full',
                back: safeBack(params.get('back'), profile, params),
                trail: index ? JSON.stringify(trail.slice(0, index)) : undefined,
              })}
            >
              {step.title}
              <small>{labelByType.get(step.type) ?? step.type}</small>
            </a>
          ))}
        </nav>
      )}
      {load.error ? (
        <InstanceFailure
          error={load.error}
          retry={load.retry}
          profile={profile}
          type={type}
          repair={reader.canRepair}
        />
      ) : !presented ? (
        <Loading />
      ) : (
        <>
          <header className="object-detail-heading">
            <h1 title={presented.title}>{presented.title}</h1>
            <div>
              <Tag minimal>{meta ? resourceLabel(meta) : type}</Tag>
              <DomainBadge name={type} all={all} />
            </div>
            <div className="object-key">
              <span>{text.primaryKey}</span>
              <CopyValue value={String(presented.primaryKey)} label={text.primaryKey} />
            </div>
            <ReadMarker context={presented.readContext} />
            <div className="object-detail-links">
              {!full && <ObjectLink object={presented}>{text.openFull} →</ObjectLink>}
              {meta && identity.role !== 'consumer' && canReadMetadata && (
                <a href={route(profile, 'catalog', { rid: meta.rid, cs: params.get('candidate') ?? 'new' })}>
                  {text.definition}
                </a>
              )}
            </div>
          </header>
          {full ? (
            <div className="object-detail-sections">
              {properties}
              {relations}
              {kinetics}
            </div>
          ) : (
            <Tabs
              className="object-panel-tabs"
              id="object-panel-tabs"
              selectedTabId={panel}
              renderActiveTabPanelOnly
              onChange={next => {
                if (
                  navigate(
                    route(profile, 'objects', {
                      ...Object.fromEntries(params),
                      panel: next === 'properties' ? undefined : String(next),
                    }),
                    { replace: true, permitDirty: true },
                  )
                )
                  panelScroll.current?.scrollTo(0, 0);
              }}
            >
              <Tab
                id="properties"
                title={text.properties}
                panel={
                  <>
                    {properties}
                    {source}
                  </>
                }
              />
              <Tab id="relations" title={text.related} panel={relations} />
              {kineticsAllowed && <Tab id="kinetics" title={functionText.tab} panel={kinetics || undefined} />}
            </Tabs>
          )}
          {full && (
            <details className="object-graph-section" onToggle={event => setGraphOpen(event.currentTarget.open)}>
              <summary>{text.graph}</summary>
              {graphOpen && (
                <ObjectRelationGraph reader={reader} object={presented} all={all} generation={generation} />
              )}
            </details>
          )}
          {full && source}
        </>
      )}
    </section>
  );
}

function ObjectLink({ object, children }: { object: ObjectRecord; children: ReactNode }) {
  const { profile, params } = useWorkspace();
  const href = detailHref(profile, object, params);
  function open(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const table = document.querySelector('.object-table-scroll');
    navigate(detailHref(profile, object, params, table ? { top: table.scrollTop, left: table.scrollLeft } : undefined));
  }
  return (
    <a title={String(object.title)} href={href} onClick={open}>
      {children}
    </a>
  );
}

function ObjectProperties({
  object,
  meta,
  canReadMetadata,
}: {
  object: ObjectRecord;
  meta?: Resource;
  canReadMetadata: boolean;
}) {
  // 多来源合成时每个属性写明出处；只有一个来源时不加这一列，免得重复。
  const sources =
    object.provenance?.propertySources &&
    new Set(
      Object.values(object.provenance.propertySources).flatMap(item =>
        item.kind === 'source' && item.assetId ? [item.assetId] : [],
      ),
    ).size > 1
      ? object.provenance.propertySources
      : undefined;
  const assetNames = useAssetNames(!!sources);
  const rows = canReadMetadata
    ? displayProperties(meta?.properties)
        .filter(prop => Object.hasOwn(object.properties, prop.apiName) || object.derived?.[prop.apiName])
        .map(prop => ({
          apiName: prop.apiName,
          label: resourceLabel(prop),
          prominent: prop.visibility === 'prominent',
          value: formatValue(object.properties[prop.apiName], prop),
          derived: !!prop.derived || !!object.derived?.[prop.apiName],
          failed: object.derived?.[prop.apiName]?.status === 'error',
        }))
    : Object.entries(object.properties).map(([apiName, value]) => ({
        apiName,
        label: apiName,
        prominent: false,
        value: formatValue(value),
        derived: !!object.derived?.[apiName],
        failed: false,
      }));
  return (
    <section className="object-properties">
      <h2>
        {text.properties} <small>{rows.length}</small>
      </h2>
      {!canReadMetadata && <p className="muted">{text.noDisplaySettings}</p>}
      {rows.length ? (
        <table className="object-property-table" aria-label={text.properties}>
          <thead>
            <tr>
              <th>
                {text.property} / {text.apiName}
              </th>
              <th>{text.value}</th>
              {sources && <th>{sourceText.column}</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.apiName} className={row.prominent ? 'prominent-property' : undefined}>
                <td>
                  {row.label !== row.apiName && <span>{row.label}</span>}
                  <code>{row.apiName}</code>
                </td>
                <td title={row.failed ? undefined : row.value}>
                  {row.failed ? <DerivedFailure value={object.derived?.[row.apiName]} /> : row.value}
                  {row.derived && <DerivedMark />}
                </td>
                {sources && (
                  <td className="property-source">
                    <SourceCell source={sources[row.apiName]} names={assetNames} />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted">{text.noProperties}</p>
      )}
      <DerivedEvidence object={object} meta={meta} />
    </section>
  );
}

function RelationSide({
  side,
  object,
  reader,
  all,
  generation,
}: {
  side: ObjectRecord['links'][number];
  object: ObjectRecord;
  reader: ExplorerReader;
  all: Resource[];
  generation: number;
}) {
  const { profile } = useWorkspace();
  const [cursor, setCursor] = useState<string>();
  const [pages, setPages] = useState<ObjectPage[]>([]);
  const loader = useCallback(
    (signal: AbortSignal) => reader.links(object.objectType, object.primaryKey, side.apiName, cursor, signal),
    [reader, object.objectType, object.primaryKey, side.apiName, cursor],
  );
  const load = useLoad(
    object.objectType + ':' + object.primaryKey + ':' + side.apiName + ':' + (cursor ?? '') + ':' + generation,
    loader,
  );
  const link = all.find(doc => doc.rid === side.linkTypeRid);
  const forward = link?.source === object.objectType && link.sourceToTarget?.apiName === side.apiName;
  const definition = forward ? link?.sourceToTarget : link?.targetToSource;
  const target = all.find(doc => doc.apiName === side.target);
  const targetLabel = target ? resourceLabel(target) : side.target;
  const items = [...pages.flatMap(page => page.items), ...(load.data?.items ?? [])].map(item => ({
    ...item,
    title: objectTitle(
      item,
      all.find(doc => doc.rid === item.objectTypeRid),
    ),
  }));
  return (
    <section className="object-relation-side" data-side={side.apiName}>
      <h3>
        {definition ? resourceLabel(definition) : side.apiName}
        <small>{load.data ? text.count(load.data.total) : '—'}</small>
      </h3>
      <div className="relation-side-meta">
        <code>{side.apiName}</code>
        <span>
          {forward ? text.forward : text.reverse} · {text.cardinality} {cardinality(definition?.cardinality)}
        </span>
      </div>
      {load.error ? (
        <InstanceFailure
          error={load.error}
          retry={load.retry}
          profile={profile}
          type={object.objectType}
          target={load.error.code === 'OBJECT_TYPE_UNBOUND' ? side.target : side.linkType}
          title={load.error.code === 'OBJECT_TYPE_UNBOUND' ? text.relatedUnbound(targetLabel) : undefined}
          repair={reader.canRepair}
          reset={() => {
            setCursor(undefined);
            setPages([]);
            load.retry();
          }}
        />
      ) : !load.data ? (
        <div className="object-small-loading" role="status">
          {text.loading}
        </div>
      ) : (
        <>
          {!items.length ? (
            <p className="muted">{text.noRelated}</p>
          ) : (
            <ul>
              {items.map(item => (
                <li key={item.objectTypeRid + ':' + item.primaryKey}>
                  <ObjectLink object={item}>{item.title}</ObjectLink>
                  <code title={String(item.primaryKey)}>{String(item.primaryKey)}</code>
                  {!!item.backingObjectRefs?.length && (
                    <div className="relation-via">
                      {text.via}
                      {item.backingObjectRefs.map(ref => (
                        <a
                          key={String(ref.primaryKey)}
                          href={route(profile, 'objects', {
                            type: ref.objectType,
                            pk: String(ref.primaryKey),
                            view: 'full',
                          })}
                        >
                          {(type => (type ? resourceLabel(type) : ref.objectType))(
                            all.find(doc => doc.kind === 'objectType' && doc.apiName === ref.objectType),
                          )}{' '}
                          {String(ref.primaryKey)}
                        </a>
                      ))}
                    </div>
                  )}
                  <div>
                    <span>{targetLabel}</span>
                    <DomainBadge name={item.objectType} all={all} from={object.objectType} />
                  </div>
                </li>
              ))}
            </ul>
          )}
          {load.data.nextCursor && (
            <Button
              small
              variant="minimal"
              onClick={() => {
                setPages([...pages, load.data!]);
                setCursor(load.data!.nextCursor!);
              }}
            >
              {text.moreRelated}
            </Button>
          )}
          {pages.length > 0 && (
            <Button
              small
              variant="minimal"
              onClick={() => {
                setPages([]);
                setCursor(undefined);
              }}
            >
              {text.collapse}
            </Button>
          )}
        </>
      )}
    </section>
  );
}

function SourceCell({ source, names }: { source?: PropertySource; names: Map<string, string> }) {
  if (!source) return <span className="muted">—</span>;
  if (source.kind === 'source')
    return (
      <span title={`来源 · ${source.assetId ?? source.sourceRef}`}>
        {source.assetId && names.get(source.assetId) ? <>{names.get(source.assetId)} · </> : null}
        <code>
          {names.get(source.assetId ?? '')
            ? (source.column ?? '—')
            : [source.assetId ?? source.sourceRef, source.column].filter(Boolean).join('.')}
        </code>
      </span>
    );
  return <span className="muted">{sourceText.kinds[source.kind] ?? source.kind}</span>;
}
