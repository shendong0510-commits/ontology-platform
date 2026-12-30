import { useInfiniteQuery } from '@tanstack/react-query';
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useActiveChange, useWorkspace } from '../../../app/WorkspaceContext';
import { canEditDefinitionsInDomain, canReadModelingInDomain } from '../../../shared/api/definitions';
import { buildDefinitionSearchQueryKey, searchDefinitions } from '../../../shared/api/reusable';
import type { DefinitionHit, GraphGroup } from '../../../shared/api/typeGraph';
import { VisualMark } from '../../../shared/visuals';
import { cx, GSearch } from '../../../shared/ui';
import { filterGraphSearchCandidates, type GraphSearchCandidate } from '../model/graphModel';
import { findReferenceNodes } from '../model/graphReferences';
import styles from '../TypeGraphPage.module.css';
import search from './GraphObjectSearch.module.css';

interface GraphObjectSearchProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value: string;
  onValueChange: (value: string) => void;
  visibleNodes: readonly DefinitionHit[];
  allNodes?: readonly DefinitionHit[];
  visibleGroups: readonly GraphGroup[];
  domainNames: ReadonlyMap<string, string>;
  changeId: string | null;
  allowReferences: boolean;
  onReferenceNode: (node: DefinitionHit) => void;
  onLocateNode: (id: string) => void;
  onExpandGroup: (key: string) => void;
}

const PAGE_SIZE = 50;

type SearchItem =
  | (GraphSearchCandidate & { foldedDomain?: string })
  | { kind: 'reference'; id: string; name: string; subtitle: string; node: DefinitionHit }
  | { kind: 'more' | 'retry'; id: string; name: string; subtitle?: undefined };

/** 本图即时定位。只有用户输入检索词后才查询其他分组，不预取其他组的图。 */
export function GraphObjectSearch({
  open,
  onOpenChange,
  value,
  onValueChange,
  visibleNodes,
  allNodes,
  visibleGroups,
  domainNames,
  changeId,
  allowReferences,
  onReferenceNode,
  onLocateNode,
  onExpandGroup,
}: GraphObjectSearchProps) {
  const session = useAuthenticatedSession();
  const client = useRequestClient();
  const { activeDomain, queryScope } = useWorkspace();
  const change = useActiveChange();
  const listId = useId();
  const [index, setIndex] = useState(0);
  const [composing, setComposing] = useState(false);
  const [keyword, setKeyword] = useState('');
  const shell = useRef<HTMLDivElement>(null);
  const keyboard = useRef(false);

  const referenceDomains = useMemo(() => {
    const ids = new Set<string>();
    if (!allowReferences || !activeDomain || !canEditDefinitionsInDomain(activeDomain)) return ids;
    for (const domain of session.domains) {
      if (domain.id !== activeDomain.id && canReadModelingInDomain(session, domain)) {
        ids.add(domain.id);
      }
    }
    return ids;
  }, [activeDomain, allowReferences, session]);

  const usableChange = changeId
    ? change.status === 'ready' && change.id === changeId
    : change.status === 'none';
  const term = open && !composing && usableChange && referenceDomains.size ? value.trim() : '';
  useEffect(() => {
    if (!term) {
      setKeyword('');
      return;
    }
    const timer = window.setTimeout(() => setKeyword(term), 200);
    return () => window.clearTimeout(timer);
  }, [term]);

  const enabled = !!term && keyword === term;
  const query = useInfiniteQuery({
    // 与全局搜索共用授权隔离，单独标识连续翻页的数据结构。
    queryKey: [
      ...buildDefinitionSearchQueryKey(
        queryScope,
        {
          changeId, kind: 'objectType', domainId: null, label: null, q: keyword,
          cursor: null, pageSize: PAGE_SIZE,
        },
        { domainScope: activeDomain?.id ?? null },
      ),
      'graph-references',
    ],
    enabled,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) =>
      searchDefinitions(
        client,
        { change: changeId, kind: 'objectType', q: keyword, pageSize: PAGE_SIZE, cursor: pageParam },
        signal,
      ),
    getNextPageParam: (page) => page.next,
  });

  const local = useMemo<SearchItem[]>(() => {
    const current = filterGraphSearchCandidates(value, visibleNodes, visibleGroups, domainNames);
    if (!allNodes || !value.trim() || !visibleGroups.length) return current;
    const folded = new Map(visibleGroups.filter((group) => group.id.startsWith('domain:'))
      .map((group) => [group.domainId, group.id]));
    const hidden = allNodes.filter((node) => folded.has(node.domainId));
    const hiddenById = new Map(hidden.map((node) => [node.id, folded.get(node.domainId)]));
    const matches = filterGraphSearchCandidates(value, hidden, [], domainNames);
    return [...current, ...matches.map((item) => ({ ...item, foldedDomain: hiddenById.get(item.id) }))];
  }, [value, allNodes, visibleNodes, visibleGroups, domainNames]);
  const waiting = !!term && (!enabled || query.isFetching);
  const items = useMemo<SearchItem[]>(() => {
    if (!enabled || (query.isFetching && !query.isFetchingNextPage)) return local;
    const results: SearchItem[] = [...local];
    if (query.isError) {
      results.push({ kind: 'retry', id: 'retry', name: '重试搜索其他分组' });
      return results;
    }
    const hits = findReferenceNodes(
      query.data?.pages.flatMap((page) => page.items) ?? [],
      visibleNodes,
      referenceDomains,
    );
    for (const node of hits) {
      const subtitle = [domainNames.get(node.domainId), node.apiName].filter(Boolean).join(' · ');
      results.push({ kind: 'reference', id: node.id, name: node.name, node, subtitle });
    }
    if (query.hasNextPage && !query.isFetchingNextPage) {
      results.push({ kind: 'more', id: 'more', name: '查看更多匹配对象' });
    }
    return results;
  }, [enabled, query.isFetching, query.isFetchingNextPage, query.isError, query.data,
    query.hasNextPage, local, visibleNodes, referenceDomains, domainNames]);

  const selectedIndex = Math.min(index, Math.max(0, items.length - 1));
  const activeId = open && items.length ? `${listId}-${selectedIndex}` : undefined;
  useEffect(() => {
    if (keyboard.current && activeId) {
      document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
      keyboard.current = false;
    }
  }, [activeId]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!shell.current?.contains(event.target as Node)) onOpenChange(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [open, onOpenChange]);

  function choose(item: SearchItem) {
    if (item.kind === 'retry') {
      void query.refetch();
      return;
    }
    if (item.kind === 'more') {
      void query.fetchNextPage();
      return;
    }
    onOpenChange(false);
    onValueChange('');
    if (item.kind === 'group') {
      onExpandGroup(item.id.startsWith('domain:') ? item.id : item.groupLabel ?? '');
      return;
    }
    if (item.kind === 'reference') onReferenceNode(item.node);
    if (item.kind === 'node' && item.foldedDomain) onExpandGroup(item.foldedDomain);
    onLocateNode(item.id);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (composing || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(false);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      keyboard.current = true;
      onOpenChange(true);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = open ? selectedIndex + step : step === 1 ? 0 : -1;
      setIndex(items.length ? (next + items.length) % items.length : 0);
    } else if (event.key === 'Enter' && open && items[selectedIndex]) {
      event.preventDefault();
      choose(items[selectedIndex]);
    }
  }

  return (
    <div className={cx(styles.searchBox, search.box)} ref={shell}>
      <span className={styles.searchIcon} aria-hidden="true"><GSearch size={14} /></span>
      <input
        type="search"
        role="combobox"
        aria-autocomplete="list"
        aria-controls={open ? listId : undefined}
        aria-expanded={open}
        aria-activedescendant={activeId}
        aria-label={activeDomain ? '在类型图中定位对象或标签' : '在类型图中定位对象或分组'}
        className={styles.searchInput}
        value={value}
        placeholder="定位对象…"
        data-testid="type-graph-search-input"
        onFocus={() => { onOpenChange(true); setIndex(0); }}
        onBlur={() => onOpenChange(false)}
        onClick={() => onOpenChange(true)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onChange={(event) => {
          onValueChange(event.target.value);
          onOpenChange(true);
          setIndex(0);
        }}
        onKeyDown={onKeyDown}
      />
      {open && (
        <div
          id={listId}
          className={cx(styles.searchMenu, search.menu)}
          role="listbox"
          aria-label="匹配结果"
          aria-busy={waiting}
          data-testid="type-graph-search-menu"
          onMouseDown={(event) => event.preventDefault()}
        >
          {items.map((item, i) => (
            <button
              key={`${item.kind}:${item.id}`}
              id={`${listId}-${i}`}
              type="button"
              tabIndex={-1}
              role="option"
              aria-selected={i === selectedIndex}
              data-first-reference={item.kind === 'reference' && i === local.length && i > 0 || undefined}
              className={cx(styles.searchOption, search.row, i === selectedIndex && styles.searchOptionActive)}
              onMouseMove={() => setIndex(i)}
              onClick={() => choose(item)}
            >
              <span className={search.title}>
                {item.kind === 'reference' && (
                  <VisualMark icon={item.node.icon} colorHue={item.node.colorHue} size={18}
                    domain={session.domains.find((d) => d.id === item.node.domainId)} />
                )}
                <span className={styles.searchOptionName}>{item.name}</span>
                {item.kind === 'reference' && <span className={search.action}>引用到图中</span>}
                {item.kind === 'node' && item.foldedDomain && <span className={search.action}>展开定位</span>}
              </span>
              {item.subtitle && <span className={styles.searchOptionSub}>{item.subtitle}</span>}
            </button>
          ))}
          {(waiting || !items.length) && (
            <div className={styles.searchEmpty} role="status">
              {waiting ? '正在搜索其他分组…' : '无匹配对象'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
