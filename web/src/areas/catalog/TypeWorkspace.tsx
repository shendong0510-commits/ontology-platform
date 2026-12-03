import { Button, Icon } from '@blueprintjs/core';
import { useCallback, type ReactNode } from 'react';
import { listAll, prefix, useLoad } from '@/lib/api/api';
import { BindingStatus } from '@/areas/data/BindingReports';
import { timeLabel } from '@/areas/data/bindingModel';
import { CopyValue, ErrorView, Loading, Status } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { crossDomain, domainName, memberships } from '@/lib/model/explorerModel';
import { route } from '@/lib/state/router';
import { objectProperties, type Binding, type Property, type Resource } from '@/lib/model/types';
import { copy, typeWorkspaceText as text, derivedText, columnSourceText } from '@/lib/text/uiText';
import { typeSection, type TypeSection } from './typeSections';
import { assistHref } from '@/areas/assist/assistApi';
import { ResourceHeader } from './ResourceHeader';
import { isActionType } from '@/lib/api/actionsApi';
import { isFunction, objectParameter, returnsLabel } from '@/lib/api/functionsApi';
import '@/areas/catalog/typeWorkspace.css';

interface CheckSummary {
  bindingRid: string;
  state: string;
  rowCount?: number;
  asOf?: string;
  checkedAt?: string;
  findings?: unknown[];
  bindingVersion?: number;
  readModel?: { state: string; refreshStartedAt?: string };
}

export function TypeWorkspace({
  resource,
  all,
  links,
  editable,
  touched,
  backLabel,
  onBack,
  onEdit,
  onDelete,
  onSection,
  sections,
  drawer,
}: {
  resource: Resource;
  all: Resource[];
  links: Resource[];
  editable: boolean;
  touched: boolean;
  backLabel: string;
  onBack: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onSection: (section: TypeSection) => void;
  /** 由目录页提供、沿用原有交互的分区内容。 */
  sections: Record<'properties' | 'links' | 'interfaces' | 'dependents', ReactNode>;
  drawer?: ReactNode;
}) {
  const { profile, params, diagnostics, diagnosticsError, selectedDraft, identity } = useWorkspace();
  const canAssist = ['jobs:manage', 'models:propose'].every(op => identity.operations.includes(op));
  const section = typeSection(params);
  const properties = objectProperties(resource);
  const groups = memberships(resource.apiName, all);
  const typeCheck = diagnostics?.types.find(type => type.rid === resource.rid);
  const bindingState = diagnosticsError ? 'unknown' : diagnostics ? (typeCheck?.state ?? 'unbound') : 'unknown';
  const check = diagnostics?.bindings?.find(item => item.bindingRid === typeCheck?.bindingRid) as
    CheckSummary | undefined;
  const implemented = resource.implements?.length ?? 0;
  const nav: { id: TypeSection; label: string; count?: number; hint?: ReactNode }[] = [
    { id: 'overview', label: text.overview },
    { id: 'properties', label: text.properties, count: properties.length },
    { id: 'links', label: text.links, count: links.length },
    { id: 'interfaces', label: text.interfaces, count: implemented },
    {
      id: 'data',
      label: text.data,
      hint: <span className={`tw-nav-state state-${bindingState}`}>{text.bindingShort[bindingState] ?? ''}</span>,
    },
    { id: 'dependents', label: text.dependents },
  ];
  const bindingsHref = route(profile, 'bindings', { target: resource.apiName, cs: selectedDraft?.id ?? 'new' });
  const objectsHref = route(profile, 'objects', { type: resource.apiName });
  const sectionHref = (id: TypeSection) =>
    route(profile, 'catalog', {
      ...Object.fromEntries(params),
      tab: id,
      prop: undefined,
      field: undefined,
      mapping: undefined,
      usageScope: undefined,
    });

  return (
    <div className="type-workspace">
      <ResourceHeader
        resource={resource}
        all={all}
        status={touched ? 'draft' : resource.status}
        backLabel={backLabel}
        onBack={onBack}
        actions={
          <>
            <a className="bp6-button" href={objectsHref}>
              <Icon icon="th-list" size={14} />
              <span className="bp6-button-text">{text.viewObjects}</span>
            </a>
            {canAssist && (
              <a
                className="bp6-button bp6-minimal"
                href={assistHref(profile, 'improveMetadata', [resource.rid])}
                title={text.assistHint}
              >
                <Icon icon="predictive-analysis" size={14} />
                <span className="bp6-button-text">{text.assist}</span>
              </a>
            )}
            {editable && (
              <>
                <Button icon="edit" onClick={onEdit}>
                  {copy.c132}
                </Button>
                <Button variant="minimal" icon="trash" onClick={onDelete} aria-label={copy.c131} title={copy.c131} />
              </>
            )}
          </>
        }
      />

      <div className="tw-body">
        <nav className="tw-nav" aria-label={text.sectionsLabel}>
          {nav.map(item => (
            <a
              key={item.id}
              href={sectionHref(item.id)}
              aria-current={section === item.id ? 'page' : undefined}
              className={section === item.id ? 'is-current' : undefined}
              onClick={event => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                event.preventDefault();
                onSection(item.id);
              }}
            >
              <span>{item.label}</span>
              {item.count !== undefined && <span className="tw-count">{item.count}</span>}
              {item.hint}
            </a>
          ))}
        </nav>
        <div className={drawer ? 'tw-content with-drawer' : 'tw-content'}>
          {section === 'overview' ? (
            <Overview
              resource={resource}
              all={all}
              links={links}
              properties={properties}
              bindingState={bindingState}
              check={check}
              bindingsHref={bindingsHref}
              objectsHref={objectsHref}
              sectionHref={sectionHref}
              groups={groups}
            />
          ) : section === 'data' ? (
            <DataSection resource={resource} bindingState={bindingState} check={check} bindingsHref={bindingsHref} />
          ) : (
            <section className="tw-section" aria-label={nav.find(item => item.id === section)?.label}>
              {sections[section]}
            </section>
          )}
        </div>
      </div>
      {drawer}
    </div>
  );
}

function Overview({
  resource,
  all,
  links,
  properties,
  bindingState,
  check,
  bindingsHref,
  objectsHref,
  sectionHref,
  groups,
}: {
  resource: Resource;
  all: Resource[];
  links: Resource[];
  properties: Property[];
  bindingState: string;
  check?: CheckSummary;
  bindingsHref: string;
  objectsHref: string;
  sectionHref: (id: TypeSection) => string;
  groups: Resource[];
}) {
  const { profile } = useWorkspace();
  const shown = properties.slice(0, 8);
  const crossLinks = links.filter(link => crossDomain(link.source!, link.target!, all)).length;
  const bound = !['unbound', 'unknown'].includes(bindingState);
  return (
    <div className="tw-overview">
      <div className="tw-overview-main">
        <section className="tw-panel" aria-labelledby="tw-props-heading">
          <header>
            <h2 id="tw-props-heading">{text.properties}</h2>
            <span className="tw-count">{properties.length}</span>
            <a href={sectionHref('properties')}>{text.allProperties}</a>
          </header>
          {shown.length ? (
            <table className="tw-mini-table">
              <thead>
                <tr>
                  <th>{copy.c125}</th>
                  <th>{copy.c079}</th>
                  <th>{copy.c126}</th>
                  <th>{text.role}</th>
                </tr>
              </thead>
              <tbody>
                {shown.map(prop => (
                  <tr key={prop.rid}>
                    <td>
                      <a
                        href={route(profile, 'catalog', { rid: resource.rid, tab: 'properties', prop: prop.rid })}
                        title={resourceLabel(prop)}
                      >
                        {resourceLabel(prop)}
                      </a>
                    </td>
                    <td>
                      <code title={prop.apiName}>{prop.apiName}</code>
                    </td>
                    <td>
                      <code>
                        {prop.dataType.base}
                        {prop.dataType.array ? '[]' : ''}
                      </code>
                    </td>
                    <td className="tw-roles">
                      {resource.primaryKey === prop.apiName && <span>{copy.c128}</span>}
                      {resource.titleProperty === prop.apiName && <span>{copy.c129}</span>}
                      {prop.required && <span>{copy.c130}</span>}
                      {prop.derived && <span title={derivedText.markTitle}>{derivedText.mark}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="tw-empty">{text.noProperties}</p>
          )}
          {properties.length > shown.length && (
            <a className="tw-more" href={sectionHref('properties')}>
              {text.moreProperties(properties.length - shown.length)}
            </a>
          )}
        </section>

        <KineticsPanel resource={resource} all={all} />

        <section className="tw-panel" aria-labelledby="tw-links-heading">
          <header>
            <h2 id="tw-links-heading">{text.links}</h2>
            <span className="tw-count">{links.length}</span>
            {crossLinks > 0 && <span className="tw-note">{text.crossLinks(crossLinks)}</span>}
            <a href={sectionHref('links')}>{text.allLinks}</a>
          </header>
          {links.length ? (
            <ul className="tw-link-list">
              {links.map(link => {
                const outgoing = link.source === resource.apiName;
                const otherName = outgoing ? link.target! : link.source!;
                const other = all.find(doc => doc.kind === 'objectType' && doc.apiName === otherName);
                const side = outgoing ? link.sourceToTarget : link.targetToSource;
                return (
                  <li key={link.rid}>
                    <a
                      className="tw-link-name"
                      href={route(profile, 'catalog', { rid: link.rid })}
                      title={resourceLabel(link)}
                    >
                      {side ? resourceLabel(side) : resourceLabel(link)}
                    </a>
                    <Icon
                      icon={outgoing ? 'arrow-right' : 'arrow-left'}
                      size={12}
                      className="tw-link-dir"
                      title={outgoing ? text.outgoing : text.incoming}
                    />
                    {other ? (
                      <a href={route(profile, 'catalog', { rid: other.rid })}>{resourceLabel(other)}</a>
                    ) : (
                      <code>{otherName}</code>
                    )}
                    <span className="tw-cardinality" title={side?.cardinality}>
                      {side ? text.cardinality[side.cardinality] : '—'}
                    </span>
                    {crossDomain(resource.apiName, otherName, all) && (
                      <span
                        className="tw-cross"
                        title={`${domainName(resource.apiName, all)} → ${domainName(otherName, all)}`}
                      >
                        {text.cross} · {domainName(otherName, all)}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="tw-empty">{text.noLinks}</p>
          )}
        </section>
      </div>

      <aside className="tw-overview-side">
        <section className="tw-panel" aria-labelledby="tw-meta-heading">
          <header>
            <h2 id="tw-meta-heading">{text.metadata}</h2>
          </header>
          <dl className="tw-facts">
            <dt>{copy.c128}</dt>
            <dd>
              <code>{resource.primaryKey ?? '—'}</code>
            </dd>
            <dt>{text.titleProperty}</dt>
            <dd>
              <code>{resource.titleProperty ?? '—'}</code>
            </dd>
            <dt>{copy.c080}</dt>
            <dd>
              <Status value={resource.status} />
            </dd>
            <dt>{text.domains}</dt>
            <dd>
              {groups.length ? (
                groups.map(group => (
                  <a key={group.rid} href={route(profile, 'catalog', { kind: 'typeGroup', rid: group.rid })}>
                    {resourceLabel(group)}
                  </a>
                ))
              ) : (
                <span className="muted">{text.ungrouped}</span>
              )}
            </dd>
            <dt>rid</dt>
            <dd>
              <CopyValue value={resource.rid} label="rid" />
            </dd>
          </dl>
        </section>

        <section className="tw-panel" aria-labelledby="tw-data-heading">
          <header>
            <h2 id="tw-data-heading">{text.data}</h2>
            <a href={sectionHref('data')}>{text.details}</a>
          </header>
          <div className="tw-data-line">
            <BindingStatus value={bindingState} />
            {bound && check?.rowCount !== undefined && <span>{text.rows(check.rowCount)}</span>}
            {check?.readModel?.state === 'refreshing' && <span className="tw-refreshing">{text.refreshing}</span>}
          </div>
          {bound ? (
            <dl className="tw-facts">
              <dt>{text.sourceAsOf}</dt>
              <dd>{check?.asOf ? timeLabel(check.asOf) : <a href={sectionHref('data')}>{text.seeSources}</a>}</dd>
              <dt>{text.checkedAt}</dt>
              <dd>{timeLabel(check?.checkedAt)}</dd>
            </dl>
          ) : (
            <p className="tw-empty">{bindingState === 'unknown' ? text.checkUnavailable : text.unboundHint}</p>
          )}
          <div className="tw-panel-actions">
            <a href={bindingsHref}>{bound ? text.openBinding : text.bindData}</a>
            {bound && <a href={objectsHref}>{text.viewObjects}</a>}
          </div>
        </section>

        <section className="tw-panel" aria-labelledby="tw-deps-heading">
          <header>
            <h2 id="tw-deps-heading">{text.dependents}</h2>
            <a href={sectionHref('dependents')}>{text.details}</a>
          </header>
          <dl className="tw-facts">
            <dt>{text.links}</dt>
            <dd>{links.length}</dd>
            <dt>{text.crossDomain}</dt>
            <dd>{crossLinks}</dd>
            <dt>{text.groups}</dt>
            <dd>{groups.length}</dd>
          </dl>
          <p className="tw-footnote">{text.dependentsHint}</p>
        </section>
      </aside>
    </div>
  );
}

function DataSection({
  resource,
  bindingState,
  check,
  bindingsHref,
}: {
  resource: Resource;
  bindingState: string;
  check?: CheckSummary;
  bindingsHref: string;
}) {
  const { profile, token, identity, version } = useWorkspace();
  const canRead = identity.operations.includes('models:read');
  const loader = useCallback(
    async (signal: AbortSignal) =>
      canRead ? (await listAll<Binding>(prefix(profile) + '/bindings', token, signal)).data : [],
    [profile, token, canRead],
  );
  const load = useLoad(`type-data:${resource.rid}:${version}`, loader);
  const binding = load.data?.find(item => item.bindingKind === 'object' && item.target === resource.apiName);
  const properties = objectProperties(resource);
  if (bindingState === 'unbound' && !binding)
    return (
      <section className="tw-section tw-unbound" aria-label={text.data}>
        <h2>{text.unboundTitle}</h2>
        <p>{text.unboundExplain}</p>
        <a className="bp6-button bp6-intent-primary" href={bindingsHref}>
          {text.bindData}
        </a>
      </section>
    );
  return (
    <section className="tw-section" aria-label={text.data}>
      <div className="tw-section-head">
        <h2>{text.data}</h2>
        <div>
          <a className="bp6-button" href={bindingsHref}>
            {text.openBinding}
          </a>
        </div>
      </div>
      <dl className="tw-facts tw-facts-wide">
        <dt>{text.bindingState}</dt>
        <dd>
          <BindingStatus value={bindingState} />
        </dd>
        <dt>{text.asset}</dt>
        <dd>{binding?.assetId ? <code>{binding.assetId}</code> : '—'}</dd>
        <dt>{text.readMode}</dt>
        <dd>{binding ? (text.readModes[binding.readMode] ?? binding.readMode) : '—'}</dd>
        <dt>{text.rowsLabel}</dt>
        <dd>{check?.rowCount !== undefined ? check.rowCount.toLocaleString('zh-CN') : '—'}</dd>
        <dt>{text.sourceAsOf}</dt>
        <dd>{!check?.asOf && binding?.columnSources?.length ? text.perSource : timeLabel(check?.asOf)}</dd>
        <dt>{text.checkedAt}</dt>
        <dd>{timeLabel(check?.checkedAt)}</dd>
        <dt>{text.findings}</dt>
        <dd>{check?.findings ? check.findings.length : '—'}</dd>
        <dt>{text.bindingRevision}</dt>
        <dd>{check?.bindingVersion !== undefined ? <code>{check.bindingVersion}</code> : '—'}</dd>
      </dl>
      {load.error ? (
        <ErrorView error={load.error} retry={load.retry} />
      ) : !load.data ? (
        <Loading />
      ) : binding ? (
        <>
          <h3 className="tw-subhead">{text.mappingTitle}</h3>
          <table className="tw-mini-table tw-mapping-table">
            <thead>
              <tr>
                <th>{copy.c125}</th>
                <th>{copy.c079}</th>
                <th aria-hidden="true" />
                <th>{text.sourceColumn}</th>
              </tr>
            </thead>
            <tbody>
              {properties.map(prop => {
                const supplements = (name: string) =>
                  (binding.columnSources ?? [])
                    .filter(
                      source => source.propertyMappings[name] || (binding.sourceMode && name === resource.primaryKey),
                    )
                    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
                const column = binding.propertyMappings?.[prop.apiName];
                return (
                  <tr key={prop.rid}>
                    <td>
                      {resourceLabel(prop)}
                      {resource.primaryKey === prop.apiName && <span className="tw-inline-role">{copy.c128}</span>}
                      {resource.titleProperty === prop.apiName && <span className="tw-inline-role">{copy.c129}</span>}
                    </td>
                    <td>
                      <code>{prop.apiName}</code>
                    </td>
                    <td className="tw-arrow" aria-hidden="true">
                      →
                    </td>
                    <td>
                      {column ? (
                        <code>{column}</code>
                      ) : prop.derived ? (
                        <span className="muted" title={derivedText.markTitle}>
                          {derivedText.notMapped}
                        </span>
                      ) : !supplements(prop.apiName).length ? (
                        <span className="muted">{text.notMapped}</span>
                      ) : null}
                      {supplements(prop.apiName).map(source => (
                        <span
                          key={source.assetId}
                          className="tw-supplement"
                          title={binding.sourceMode ? columnSourceText.sharedNote : columnSourceText.note}
                        >
                          <code>
                            {source.assetId}.
                            {prop.apiName === resource.primaryKey
                              ? source.keyColumn
                              : source.propertyMappings[prop.apiName]}
                          </code>
                          {source.priority !== undefined && (
                            <small>
                              {columnSourceText.priority} {source.priority}
                            </small>
                          )}
                        </span>
                      ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      ) : !canRead ? (
        <p className="tw-empty">{text.bindingsUnavailable}</p>
      ) : null}
    </section>
  );
}

/** 与这个类型相关的行动类型和函数（对照 Ontology Manager 对象类型概览里的 Action types 区）。 */
function KineticsPanel({ resource, all }: { resource: Resource; all: Resource[] }) {
  const { profile } = useWorkspace();
  const actions = all
    .filter(isActionType)
    .filter(action =>
      action.parameters.some(
        param => param.dataType.base === 'objectRef' && param.dataType.objectType === resource.apiName,
      ),
    );
  const functions = all.filter(isFunction).filter(fn => objectParameter(fn)?.dataType.objectType === resource.apiName);
  return (
    <section className="tw-panel" aria-labelledby="tw-kinetics-heading">
      <header>
        <h2 id="tw-kinetics-heading">{text.kinetics}</h2>
        <span className="tw-count">{actions.length + functions.length}</span>
        <a href={route(profile, 'actions')}>{text.actionsPage}</a>
      </header>
      {actions.length + functions.length === 0 ? (
        <p className="tw-empty">{text.noKinetics}</p>
      ) : (
        <ul className="tw-link-list tw-kinetic-list">
          {actions.map(action => (
            <li key={action.rid}>
              <Icon icon="flash" size={12} className="tw-link-dir" />
              <a className="tw-link-name" href={route(profile, 'catalog', { kind: 'actionType', rid: action.rid })}>
                {resourceLabel(action)}
              </a>
              <span className="tw-cardinality">{text.actionKind}</span>
              <a href={route(profile, 'actions', { action: action.apiName })}>{text.startAction}</a>
            </li>
          ))}
          {functions.map(fn => (
            <li key={fn.rid}>
              <Icon icon="function" size={12} className="tw-link-dir" />
              <a className="tw-link-name" href={route(profile, 'catalog', { kind: 'functionSignature', rid: fn.rid })}>
                {resourceLabel(fn)}
              </a>
              <span className="tw-cardinality">{text.functionKind}</span>
              <span className="tw-cardinality">→ {returnsLabel(fn.returns)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
