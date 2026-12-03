import { useCallback, useEffect, useRef } from 'react';
import { listAll, prefix, useLoad } from '@/lib/api/api';
import { BindingStatus } from '@/areas/data/BindingReports';
import { CopyValue, ErrorView, Loading } from '@/kit/components';
import { resourceLabel } from '@/lib/text/displayLabels';
import { useWorkspace } from '@/lib/state/context';
import { crossDomain, domainName, memberships } from '@/lib/model/explorerModel';
import { explorerText as text } from '@/lib/text/explorerText';
import { DomainBadge } from '@/areas/objects/ExplorerParts';
import { route } from '@/lib/state/router';
import { scopeText } from '@/lib/text/uiText';
import type { Binding, Resource } from '@/lib/model/types';

interface Scope extends Omit<Resource, 'properties'> {
  objectTypes: string[];
  linkTypes: string[];
  operations: string[];
  properties: Record<string, string[]>;
}
export function TypeDependents({ resource }: { resource: Resource }) {
  const { profile, token, resources, identity, version, params, diagnostics } = useWorkspace();
  const all = resources ?? [];
  const current = all.find(doc => doc.rid === resource.rid);
  const canRead = identity.operations.includes('models:read');
  const loader = useCallback(
    async (signal: AbortSignal) => {
      if (!canRead) return undefined;
      const [bindings, scopes] = await Promise.all([
        listAll<Binding>(prefix(profile) + '/bindings', token, signal),
        listAll<Scope>(prefix(profile) + '/scopes', token, signal),
      ]);
      return { bindings: bindings.data, scopes: scopes.data };
    },
    [profile, token, canRead],
  );
  const load = useLoad(resource.rid + ':' + version, loader);
  const links = all.filter(doc => doc.kind === 'linkType' && [doc.source, doc.target].includes(resource.apiName));
  const affected = [...new Set([resource.apiName, ...links.flatMap(link => [link.source!, link.target!])])];
  const domains = new Set(affected.flatMap(name => memberships(name, all).map(group => group.rid)));
  const bindings = load.data?.bindings.filter(binding => binding.target === resource.apiName) ?? [];
  const scopes = load.data?.scopes.filter(scope => scope.objectTypes.includes(resource.apiName)) ?? [];
  const selectedScope = scopes.find(scope => scope.rid === params.get('usageScope'));
  const scopePanel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (selectedScope) {
      const frame = requestAnimationFrame(() => {
        scopePanel.current?.scrollIntoView({ block: 'start' });
        scopePanel.current?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [selectedScope]);
  return (
    <section className="type-dependents" aria-label={text.dependents}>
      <header>
        <h2>{text.dependents}</h2>
        <span>{text.influence(links.length, domains.size)}</span>
      </header>
      <small>{text.mergedOnly}</small>
      {!current && (
        <p className="muted">
          {text.noDependents} · {text.mergedOnly}
        </p>
      )}
      <div className="dependents-sections">
        <section>
          <h3>
            {text.dependentLinks} <small>{links.length}</small>
          </h3>
          {!links.length ? (
            <p>{text.noDependents}</p>
          ) : (
            <ul>
              {links.map(link => {
                const other = link.source === resource.apiName ? link.target! : link.source!;
                return (
                  <li key={link.rid}>
                    <a href={route(profile, 'catalog', { rid: link.rid, cs: 'new' })}>{resourceLabel(link)}</a>
                    <span>
                      {all.find(doc => doc.kind === 'objectType' && doc.apiName === other)?.displayName ?? other}
                    </span>
                    <DomainBadge name={other} all={all} from={resource.apiName} />
                    {crossDomain(resource.apiName, other, all) && (
                      <small title={domainName(resource.apiName, all) + ' → ' + domainName(other, all)}>
                        {domainName(resource.apiName, all)} → {domainName(other, all)}
                      </small>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
        <section>
          <h3>
            {text.dependentBindings} <small>{canRead ? (load.data ? bindings.length : '—') : '—'}</small>
          </h3>
          {!canRead ? (
            <p>{text.scopesUnavailable}</p>
          ) : load.error ? (
            <ErrorView error={load.error} retry={load.retry} />
          ) : !load.data ? (
            <Loading />
          ) : !bindings.length ? (
            <p>{text.noDependents}</p>
          ) : (
            <ul>
              {bindings.map(binding => (
                <li key={binding.rid}>
                  <a href={route(profile, 'bindings', { target: binding.target, cs: 'new' })}>
                    {resourceLabel(binding)}
                  </a>
                  <BindingStatus value={diagnostics?.types.find(doc => doc.rid === resource.rid)?.state ?? 'unknown'} />
                </li>
              ))}
            </ul>
          )}
        </section>
        <section>
          <h3>
            {text.dependentScopes} <small>{canRead ? (load.data ? scopes.length : '—') : '—'}</small>
          </h3>
          {!canRead ? (
            <p>{text.scopesUnavailable}</p>
          ) : load.error ? (
            <small>
              {text.genericFailure} · {load.error.requestId}
            </small>
          ) : !load.data ? (
            <small>{text.loading}</small>
          ) : !scopes.length ? (
            <p>{text.noDependents}</p>
          ) : (
            <ul>
              {scopes.map(scope => (
                <li key={scope.rid}>
                  <a href={route(profile, 'catalog', { rid: resource.rid, cs: 'new', usageScope: scope.rid })}>
                    {resourceLabel(scope)}
                  </a>
                  <code>{scope.apiName}</code>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section>
          <h3>
            {text.dependentGroups} <small>{memberships(resource.apiName, all).length}</small>
          </h3>
          {!memberships(resource.apiName, all).length ? (
            <p>{text.noDependents}</p>
          ) : (
            <ul>
              {memberships(resource.apiName, all).map(group => (
                <li key={group.rid}>
                  <a href={route(profile, 'catalog', { kind: 'typeGroup', rid: group.rid, cs: 'new' })}>
                    {resourceLabel(group)}
                  </a>
                  <code>{group.apiName}</code>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      {selectedScope && (
        <section ref={scopePanel} tabIndex={-1} className="dependent-scope" aria-label={text.dependentScopes}>
          <h3>{resourceLabel(selectedScope)}</h3>
          <CopyValue value={selectedScope.apiName} label={text.apiName} />
          <p>
            <a href={route(profile, 'integrations', { tab: 'scopes', scope: selectedScope.rid })}>{scopeText.tab} →</a>
          </p>
          <dl>
            {selectedScope.objectTypes.map(name => (
              <div key={name}>
                <dt>
                  <a
                    href={route(profile, 'catalog', {
                      rid: all.find(doc => doc.kind === 'objectType' && doc.apiName === name)?.rid,
                      cs: 'new',
                    })}
                  >
                    {all.find(doc => doc.apiName === name)?.displayName ?? name}
                  </a>
                  <DomainBadge name={name} all={all} />
                </dt>
                <dd>
                  <code>{selectedScope.properties[name]?.join('、')}</code>
                </dd>
              </div>
            ))}
          </dl>
          <code>{selectedScope.operations.join('、')}</code>
        </section>
      )}
    </section>
  );
}
