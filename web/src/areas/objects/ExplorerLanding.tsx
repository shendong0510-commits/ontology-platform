import { showDay } from '@/lib/text/time';
import { Icon } from '@blueprintjs/core';
import { useCallback, useMemo } from 'react';
import { useLoad } from '@/lib/api/api';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { domainName } from '@/lib/model/explorerModel';
import { explorerText as text } from '@/lib/text/explorerText';
import { recentResources } from '@/lib/state/recentResources';
import { route } from '@/lib/state/router';
import { createSavedSetReader } from './savedObjectSetsApi';
import { openSavedObjectSet } from './savedSetNavigation';
import type { Resource } from '@/lib/model/types';
import '@/areas/objects/explorerLanding.css';

/**
 * 实例浏览还没选类型时的起点：最近查看的对象类型、自己保存的对象集合。
 * 两者都只是捷径；左侧类型发现仍是完整入口。
 */
export function ExplorerLanding({ all, canUseSaved }: { all: Resource[]; canUseSaved: boolean }) {
  const { profile, token, identity } = useWorkspace();
  const recent = recentResources(profile)
    .flatMap(entry => all.filter(doc => doc.kind === 'objectType' && doc.rid === entry.rid))
    .slice(0, 6);
  const reader = useMemo(() => createSavedSetReader(profile, token), [profile, token]);
  const loader = useCallback(
    (signal: AbortSignal) => (canUseSaved ? reader.list(null, signal) : Promise.resolve(undefined)),
    [reader, canUseSaved],
  );
  const sets = useLoad(`explorer-landing-sets:${profile}:${identity.tokenId}:${canUseSaved}`, loader);
  const typeOf = (apiName?: string) => all.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
  const savedItems = sets.data?.items.slice(0, 6) ?? [];
  return (
    <section className="object-results explorer-landing" aria-labelledby="explorer-landing-title">
      <header>
        <h2 id="explorer-landing-title">{text.landing.title}</h2>
        <p>{text.chooseNext}</p>
      </header>
      <div className="explorer-landing-columns">
        <section aria-labelledby="explorer-recent-title">
          <h3 id="explorer-recent-title">{text.landing.recent}</h3>
          {recent.length ? (
            <ul>
              {recent.map(type => (
                <li key={type.rid}>
                  <a href={route(profile, 'objects', { type: type.apiName })}>
                    <Icon icon="cube" size={14} />
                    <span className="explorer-landing-name">{resourceLabel(type)}</span>
                    <code>{type.apiName}</code>
                    <small>{domainName(type.apiName, all)}</small>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{text.landing.noRecent}</p>
          )}
        </section>
        {canUseSaved && (
          <section aria-labelledby="explorer-saved-title">
            <h3 id="explorer-saved-title">
              {text.landing.saved}
              {sets.data && sets.data.total > savedItems.length && <small>{text.landing.more(sets.data.total)}</small>}
            </h3>
            {sets.error ? (
              <p className="muted">{text.landing.savedUnavailable}</p>
            ) : !sets.data ? (
              <p className="muted">…</p>
            ) : savedItems.length ? (
              <ul>
                {savedItems.map(item => {
                  const type = typeOf(item.objectType);
                  return (
                    <li key={item.id}>
                      <button type="button" onClick={() => openSavedObjectSet(profile, identity.actorId, item.id)}>
                        <Icon icon="bookmark" size={14} />
                        <span className="explorer-landing-name">{item.name}</span>
                        <small>
                          {type ? resourceLabel(type) : (item.objectType ?? '—')} · {showDay(item.createdAt)}
                        </small>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="muted">{text.landing.noSaved}</p>
            )}
          </section>
        )}
      </div>
    </section>
  );
}
