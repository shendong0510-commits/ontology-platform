import { Classes, Icon, Overlay2, type IconName } from '@blueprintjs/core';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { memberships } from '@/lib/model/explorerModel';
import { project } from '@/lib/model/model';
import { recentResources } from '@/lib/state/recentResources';
import { navigate, route } from '@/lib/state/router';
import { objectProperties, type Resource } from '@/lib/model/types';
import { resourceSearchText as text } from '@/lib/text/uiText';
import '@/app/resourceSearch.css';

/**
 * 跨资源搜索（Ontology Manager 顶栏搜索与 Cmd/Ctrl+K 的对应物）。
 * 搜的是当前定义加所选草稿的投影，与资源目录同一来源；回车打开资源工作区，属性直接打开属性抽屉。
 */
type Hit = {
  key: string;
  kind: string;
  rid: string;
  label: string;
  apiName: string;
  context?: string;
  matched?: string;
  href: string;
};

const kindIcons: Record<string, IconName> = {
  objectType: 'cube',
  linkType: 'link',
  typeGroup: 'folder-close',
  property: 'properties',
  interfaceType: 'layers',
  sharedPropertyType: 'property',
  valueType: 'variable',
  actionType: 'flash',
};
const order = ['objectType', 'linkType', 'property', 'typeGroup', 'interfaceType', 'sharedPropertyType', 'valueType'];
const perKind = 8;

function matchField(
  resource: { displayName: string; apiName: string; aliases?: string[]; description?: string },
  query: string,
): string | undefined {
  if (resource.displayName.toLocaleLowerCase().includes(query)) return 'name';
  if (resource.apiName.toLocaleLowerCase().includes(query)) return 'apiName';
  if (resource.aliases?.some(alias => alias.toLocaleLowerCase().includes(query))) return 'alias';
  if (typeof resource.description === 'string' && resource.description.toLocaleLowerCase().includes(query))
    return 'description';
  return undefined;
}

export function ResourceSearch() {
  const { profile, resources, selectedDraft, identity } = useWorkspace();
  const [open, setOpen] = useState(false);
  const available = identity.operations.includes('metadata:read') && !!resources;
  useEffect(() => {
    if (!available) return;
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen(value => !value);
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [available]);
  if (!available) return null;
  return (
    <>
      <button
        type="button"
        className="resource-search-trigger"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+K"
      >
        <Icon icon="search" size={14} />
        <span className="resource-search-label">{text.trigger}</span>
        <kbd>Ctrl K</kbd>
      </button>
      {open && (
        <Palette profile={profile} all={project(resources ?? [], selectedDraft)} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

function Palette({ profile, all, onClose }: { profile: string; all: Resource[]; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const q = query.trim().toLocaleLowerCase();
  const hits = useMemo<Hit[]>(() => {
    const typeHref = (doc: Resource) => route(profile, 'catalog', { kind: doc.kind, rid: doc.rid });
    const context = (doc: Resource) =>
      doc.kind === 'objectType'
        ? memberships(doc.apiName, all).map(resourceLabel).join('、') || undefined
        : doc.kind === 'linkType'
          ? `${endpoint(doc.source)} → ${endpoint(doc.target)}`
          : undefined;
    const endpoint = (apiName?: string) => {
      const type = all.find(item => item.kind === 'objectType' && item.apiName === apiName);
      return type ? resourceLabel(type) : (apiName ?? '—');
    };
    if (!q) {
      return recentResources(profile)
        .flatMap(entry => {
          const doc = all.find(item => item.rid === entry.rid);
          return doc
            ? [
                {
                  key: doc.rid,
                  kind: doc.kind,
                  rid: doc.rid,
                  label: resourceLabel(doc),
                  apiName: doc.apiName,
                  context: context(doc),
                  href: typeHref(doc),
                },
              ]
            : [];
        })
        .slice(0, perKind);
    }
    const found: Hit[] = [];
    for (const kind of order) {
      const bucket: Hit[] = [];
      if (kind === 'property') {
        for (const type of all.filter(doc => doc.kind === 'objectType'))
          for (const prop of objectProperties(type)) {
            const matched = matchField(prop, q);
            if (matched)
              bucket.push({
                key: prop.rid,
                kind,
                rid: prop.rid,
                label: resourceLabel(prop),
                apiName: prop.apiName,
                context: text.of(resourceLabel(type)),
                matched,
                href: route(profile, 'catalog', {
                  kind: 'objectType',
                  rid: type.rid,
                  tab: 'properties',
                  prop: prop.rid,
                }),
              });
          }
      } else {
        for (const doc of all.filter(item => item.kind === kind)) {
          const matched = matchField(doc, q);
          if (matched)
            bucket.push({
              key: doc.rid,
              kind,
              rid: doc.rid,
              label: resourceLabel(doc),
              apiName: doc.apiName,
              context: context(doc),
              matched,
              href: typeHref(doc),
            });
        }
      }
      // 名称命中排在 API 名、别名、描述命中之前，便于先看到最可能要找的。
      const rank = (hit: Hit) => ['name', 'apiName', 'alias', 'description'].indexOf(hit.matched ?? 'name');
      found.push(
        ...bucket.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label, 'zh-CN')).slice(0, perKind),
      );
    }
    return found;
  }, [all, profile, q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  const openHit = (hit: Hit | undefined) => {
    if (!hit) return;
    onClose();
    navigate(hit.href);
  };
  const onKey = (event: ReactKeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive(index => Math.min(hits.length - 1, index + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(index => Math.max(0, index - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      openHit(hits[active]);
    }
  };
  return (
    <Overlay2
      isOpen
      onClose={onClose}
      className={Classes.OVERLAY_SCROLL_CONTAINER}
      hasBackdrop
      backdropClassName="resource-search-backdrop"
      autoFocus
      enforceFocus
      canEscapeKeyClose
    >
      <div className="resource-search" role="dialog" aria-label={text.dialog}>
        <div className="resource-search-input">
          <Icon icon="search" size={16} />
          <input
            autoFocus
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKey}
            placeholder={text.placeholder}
            aria-label={text.placeholder}
            aria-controls="resource-search-results"
            aria-activedescendant={hits[active] ? `resource-hit-${active}` : undefined}
            role="combobox"
            aria-expanded="true"
            autoComplete="off"
            spellCheck={false}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="resource-search-results" id="resource-search-results" role="listbox" ref={list}>
          {!q && !hits.length && <p className="resource-search-empty">{text.noRecent}</p>}
          {q && !hits.length && <p className="resource-search-empty">{text.noMatch(query.trim())}</p>}
          {!q && hits.length > 0 && <h3>{text.recent}</h3>}
          {hits.map((hit, index) => {
            const heading =
              q && (index === 0 || hits[index - 1].kind !== hit.kind) ? (
                <h3 key={`h-${hit.kind}`}>{text.kinds[hit.kind] ?? hit.kind}</h3>
              ) : null;
            return [
              heading,
              <a
                key={hit.key}
                id={`resource-hit-${index}`}
                data-index={index}
                role="option"
                aria-selected={index === active}
                href={hit.href}
                className={index === active ? 'resource-hit is-active' : 'resource-hit'}
                onMouseMove={() => setActive(index)}
                onClick={event => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
                  event.preventDefault();
                  openHit(hit);
                }}
              >
                <Icon icon={kindIcons[hit.kind] ?? 'dot'} size={14} className="resource-hit-icon" />
                <span className="resource-hit-name">
                  <Highlight value={hit.label} query={q} />
                </span>
                <code className="resource-hit-api">
                  <Highlight value={hit.apiName} query={q} />
                </code>
                <span className="resource-hit-context">
                  {hit.matched && hit.matched !== 'name' && hit.matched !== 'apiName'
                    ? text.matched[hit.matched]
                    : hit.context}
                </span>
              </a>,
            ];
          })}
        </div>
        <footer className="resource-search-footer">
          <span>{text.hintMove}</span>
          <span>{text.hintOpen}</span>
          <span>{text.hintClose}</span>
          <span className="resource-search-scope">{text.scope}</span>
        </footer>
      </div>
    </Overlay2>
  );
}

function Highlight({ value, query }: { value: string; query: string }) {
  if (!query) return <>{value}</>;
  const index = value.toLocaleLowerCase().indexOf(query);
  if (index < 0) return <>{value}</>;
  return (
    <>
      {value.slice(0, index)}
      <mark>{value.slice(index, index + query.length)}</mark>
      {value.slice(index + query.length)}
    </>
  );
}
