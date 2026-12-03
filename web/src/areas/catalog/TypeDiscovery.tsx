import { Button, Checkbox, Icon, InputGroup } from '@blueprintjs/core';
import { useMemo, useState } from 'react';
import { BindingStatus } from '@/areas/data/BindingReports';
import { candidateParams } from '@/lib/api/candidateReader';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { compareNames, matchesName, orderedGroups } from '@/lib/model/explorerModel';
import { explorerText as text } from '@/lib/text/explorerText';
import { route } from '@/lib/state/router';
import { preference, setPreference } from '@/lib/state/storage';
import { readModelCanRead } from '@/lib/text/readModelText';
import type { ReadModelStatus } from '@/lib/model/bindingTypes';
import type { Resource } from '@/lib/model/types';

const usable = ['healthy', 'empty', 'unknown'];
// 本次索引失败沿用挂接页的说法；旧版能不能读另看服务端的 readable。
const indexFailures = ['readModelFailed', 'readModelRefreshFailed'];

export function TypeDiscovery({
  all,
  type,
  visible,
  readState,
}: {
  all: Resource[];
  type?: Resource;
  visible: boolean;
  readState?: { type: string; state: string };
}) {
  const { profile, identity, diagnostics, diagnosticsError, params } = useWorkspace();
  const [query, setQuery] = useState('');
  const [onlyReadable, setOnlyReadable] = useState(true);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() =>
    preference(`objects.groups.${profile}`, {}),
  );
  const groups = useMemo(() => {
    const types = all.filter(doc => doc.kind === 'objectType').sort(compareNames);
    const groups = orderedGroups(all).map(group => {
      const memberNames = new Set(group.members);
      return { ...group, displayName: resourceLabel(group), types: types.filter(doc => memberNames.has(doc.apiName)) };
    });
    const assigned = new Set(groups.flatMap(group => group.types.map(doc => doc.rid)));
    return [
      ...groups,
      {
        rid: '__none__',
        displayName: identity.role === 'consumer' ? text.allTypes : text.ungrouped,
        types: types.filter(doc => !assigned.has(doc.rid)),
      },
    ];
  }, [all, identity.role]);
  const relatedGroups = useMemo(() => {
    const index = new Map<string, { rid: string; displayName: string }[]>();
    for (const group of groups) {
      for (const doc of group.types) {
        const memberships = index.get(doc.rid) ?? [];
        memberships.push(group);
        index.set(doc.rid, memberships);
      }
    }
    return index;
  }, [groups]);
  const canDiagnose = identity.operations.includes('rules:read');
  const known = diagnostics && !diagnosticsError ? diagnostics : undefined;
  const knownStates = known ? new Map(known.types.map(type => [type.rid, type])) : undefined;
  const readModels = new Map<string, ReadModelStatus>(
    known?.bindings?.flatMap(check => (check.readModel ? [[check.bindingRid, check.readModel]] : [])),
  );
  const readModel = (doc: Resource) => {
    const binding = knownStates?.get(doc.rid)?.bindingRid;
    return binding ? readModels.get(binding) : undefined;
  };
  const diagnosed = (doc: Resource) => knownStates?.get(doc.rid)?.state ?? (knownStates ? 'unbound' : 'unknown');
  const state = (doc: Resource) => {
    if (readState?.type !== doc.apiName) return diagnosed(doc);
    // 查询成功只说明已发布的索引能读；诊断记着本次索引失败时保留失败标签。
    const failure = diagnosed(doc);
    return indexFailures.includes(failure) && ['healthy', 'empty'].includes(readState.state)
      ? failure
      : readState.state;
  };
  const readable = (doc: Resource) => {
    const model = readModel(doc);
    // 来源可能在页面打开期间被替换。上一次查询成功的记录不能证明当前索引仍可读。
    if (model) return readModelCanRead(model);
    return usable.includes(readState?.type === doc.apiName ? readState.state : diagnosed(doc));
  };
  const search = query.trim().toLocaleLowerCase();
  // 一个可读的类型都没有时不筛选，直接列出各自的挂接状态，避免首次进入看到空列表。
  const filtering = canDiagnose && onlyReadable && all.some(doc => doc.kind === 'objectType' && readable(doc));
  const matchingGroups = groups
    .map(group => ({
      ...group,
      shown: group.types.filter(
        doc => (!filtering || readable(doc) || doc.rid === type?.rid) && matchesName(doc, search),
      ),
    }))
    .filter(group => group.shown.length);
  const hidden =
    filtering && knownStates
      ? all.filter(doc => doc.kind === 'objectType' && doc.rid !== type?.rid && !readable(doc)).length
      : 0;
  return (
    <aside className="object-discovery" aria-label={text.discover} hidden={!visible}>
      <div className="discovery-tools">
        <InputGroup
          aria-label={text.searchTypes}
          placeholder={text.searchTypes}
          value={query}
          autoComplete="off"
          leftIcon="search"
          onChange={event => setQuery(event.target.value)}
          rightElement={
            query ? (
              <Button small variant="minimal" icon="cross" aria-label={text.clearSearch} onClick={() => setQuery('')} />
            ) : undefined
          }
        />
        {canDiagnose && (
          <Checkbox checked={onlyReadable} onChange={event => setOnlyReadable(event.currentTarget.checked)}>
            {text.readable}
          </Checkbox>
        )}
      </div>
      <div className="discovery-scroll">
        {matchingGroups.map(group => {
          const open = !!search || !collapsed[group.rid];
          const attached = knownStates
            ? group.types.filter(doc => !['unbound', 'unknown'].includes(state(doc))).length
            : undefined;
          return (
            <section className="discovery-group" key={group.rid}>
              <button
                type="button"
                className="discovery-group-heading"
                aria-expanded={open}
                aria-controls={`discovery-${group.rid}`}
                aria-disabled={!!search}
                onClick={() => {
                  if (search) return;
                  const next = { ...collapsed, [group.rid]: open };
                  setCollapsed(next);
                  setPreference(`objects.groups.${profile}`, next);
                }}
              >
                <Icon icon={open ? 'chevron-down' : 'chevron-right'} size={12} aria-hidden />
                <span title={group.displayName}>{group.displayName}</span>
                <small>
                  {attached === undefined
                    ? text.typeCount(group.types.length)
                    : text.attached(attached, group.types.length)}
                </small>
              </button>
              <ul id={`discovery-${group.rid}`} hidden={!open}>
                {group.shown.map(doc => {
                  const otherGroups = relatedGroups.get(doc.rid)!.filter(other => other.rid !== group.rid);
                  const also = otherGroups.length
                    ? text.also(otherGroups.map(other => other.displayName).join('、'))
                    : '';
                  const current = type?.rid === doc.rid;
                  return (
                    <li key={doc.rid}>
                      <a
                        className={current ? 'is-current' : ''}
                        aria-current={current ? 'true' : undefined}
                        title={resourceLabel(doc)}
                        href={route(profile, 'objects', {
                          type: doc.apiName,
                          size: params.get('size') ?? undefined,
                          ...candidateParams(params),
                        })}
                      >
                        <span className="discovery-type-name">{resourceLabel(doc)}</span>
                        {canDiagnose && (
                          <small className="discovery-type-state">
                            {state(doc) === 'unknown' ? text.unknown : <BindingStatus value={state(doc)} />}
                          </small>
                        )}
                        <span className="discovery-type-meta">
                          <code>{doc.apiName}</code>
                          {also && (
                            <span className="also-groups" title={also}>
                              {also}
                            </span>
                          )}
                        </span>
                        {canDiagnose && current && filtering && !readable(doc) ? (
                          <small className="discovery-type-note">保留当前选择 · 暂不可读</small>
                        ) : (
                          canDiagnose &&
                          indexFailures.includes(state(doc)) && (
                            <small className="discovery-type-note">
                              {readable(doc) ? text.previousReadable : text.notReadable}
                            </small>
                          )
                        )}
                      </a>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {!matchingGroups.length && (
          <div className="discovery-empty" role="status">
            <strong>{!canDiagnose && !search ? text.noScopedTypes : text.noTypes}</strong>
            {(canDiagnose || search) && (
              <>
                <p>{canDiagnose ? text.noTypesNext : text.noScopedTypeMatch}</p>
                <Button
                  small
                  onClick={() => {
                    setQuery('');
                    setOnlyReadable(false);
                  }}
                >
                  {text.clearSearch}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {hidden > 0 && <p className="discovery-hidden">{text.hidden(hidden)}</p>}
    </aside>
  );
}
