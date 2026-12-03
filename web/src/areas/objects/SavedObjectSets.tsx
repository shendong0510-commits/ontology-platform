import { showDay } from '@/lib/text/time';
import { Button, Callout, FormGroup, InputGroup, PopoverNext } from '@blueprintjs/core';
import { useCallback, useMemo, useRef, useState, type FormEvent } from 'react';
import { ApiError, useLoad } from '@/lib/api/api';
import { ErrorView, Loading } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { navigate, route } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';
import {
  createSavedSetReader,
  type SavedQueryDefinition,
  type SavedSetDetail,
  type SavedSetSummary,
} from './savedObjectSetsApi';
import { savedSetText as text } from './savedSetText';
import '@/areas/objects/savedObjectSets.css';

export const savedSetsTriggerId = 'saved-object-sets-trigger';

interface MenuProps {
  current?: SavedQueryDefinition;
  activeId?: string | null;
  onOpen: (id: string) => boolean;
  onDeleted: (id: string) => void;
}

type MenuPanel = { mode: 'list' } | { mode: 'save' } | { mode: 'delete'; item: SavedSetSummary };

export function SavedObjectSetsMenu(props: MenuProps) {
  const { profile, identity } = useWorkspace();
  return <PrivateSavedSetsMenu key={`${profile}:${identity.tokenId}`} {...props} />;
}

function PrivateSavedSetsMenu({ current, activeId, onOpen, onDeleted }: MenuProps) {
  const { profile, token, resources, notify } = useWorkspace();
  const reader = useMemo(() => createSavedSetReader(profile, token), [profile, token]);
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<MenuPanel>({ mode: 'list' });
  const [name, setName] = useState('');
  const [error, setError] = useState<ApiError>();
  const [busy, setBusy] = useState(false);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const attempt = useRef<{ signature: string; id: string } | undefined>(undefined);
  const cursor = cursors.at(-1) ?? null;
  const loader = useCallback(
    (signal: AbortSignal) => (open ? reader.list(cursor, signal) : Promise.resolve(undefined)),
    [reader, open, cursor],
  );
  const list = useLoad(open ? `saved-sets:${cursor ?? ''}` : 'saved-sets:closed', loader);

  function requestKey(signature: string) {
    if (attempt.current?.signature !== signature) attempt.current = { signature, id: crypto.randomUUID() };
    return attempt.current.id;
  }

  function show(next: MenuPanel) {
    setPanel(next);
    setError(undefined);
    if (next.mode === 'list') requestAnimationFrame(() => document.getElementById('saved-sets-panel-title')?.focus());
  }

  function reload() {
    setCursors([null]);
    list.retry();
  }

  async function save(event?: FormEvent) {
    event?.preventDefault();
    if (!current || busy) return;
    const normalized = name.trim();
    if (!normalized) {
      setError(new ApiError('SCHEMA_INVALID', text.needName, '—'));
      return;
    }
    const spec = { ...current, name: normalized };
    const key = requestKey(JSON.stringify(spec));
    setError(undefined);
    setBusy(true);
    try {
      const result = await reader.save(spec, key);
      attempt.current = undefined;
      setName('');
      show({ mode: 'list' });
      reload();
      notify(text.saved(result.name));
    } catch (caught) {
      setError(caught as ApiError);
    } finally {
      setBusy(false);
    }
  }

  async function remove(item: SavedSetSummary) {
    if (busy) return;
    const key = requestKey('delete:' + item.id);
    setError(undefined);
    setBusy(true);
    try {
      await reader.remove(item.id, key);
      attempt.current = undefined;
      show({ mode: 'list' });
      reload();
      notify(text.deleted(item.name));
      if (item.id === activeId) {
        setOpen(false);
        onDeleted(item.id);
      }
    } catch (caught) {
      setError(caught as ApiError);
    } finally {
      setBusy(false);
    }
  }

  const typeLabels = new Map(resources?.map(resource => [resource.apiName, resourceLabel(resource)]));
  const content = (
    <section className="saved-set-panel" role="dialog" aria-labelledby="saved-sets-panel-title">
      <header>
        <h2 id="saved-sets-panel-title" tabIndex={-1}>
          {text.listTitle}
        </h2>
        {panel.mode === 'list' && current && (
          <Button small variant="minimal" icon="add" onClick={() => show({ mode: 'save' })}>
            {text.saveApplied}
          </Button>
        )}
      </header>
      {panel.mode === 'save' ? (
        <form className="saved-set-form" onSubmit={save}>
          <FormGroup label={text.name} labelFor="saved-set-name">
            <InputGroup
              id="saved-set-name"
              value={name}
              required
              maxLength={120}
              autoComplete="off"
              disabled={busy}
              inputRef={element => {
                if (element && !busy && !element.contains(document.activeElement)) element.focus();
              }}
              onChange={event => setName(event.target.value)}
            />
          </FormGroup>
          {error && <ErrorView error={error} retry={() => void save()} />}
          <footer>
            <Button small type="button" disabled={busy} onClick={() => show({ mode: 'list' })}>
              {text.cancel}
            </Button>
            <Button small type="submit" intent="primary" loading={busy} disabled={!current || !name.trim()}>
              {text.save}
            </Button>
          </footer>
        </form>
      ) : panel.mode === 'delete' ? (
        <div className="saved-set-form">
          <p>{text.confirmRemove(panel.item.name)}</p>
          <p className="saved-set-note">{text.removeKeeps}</p>
          {error && <ErrorView error={error} retry={() => void remove(panel.item)} />}
          <footer>
            <Button small disabled={busy} onClick={() => show({ mode: 'list' })}>
              {text.cancel}
            </Button>
            <Button small intent="danger" loading={busy} onClick={() => void remove(panel.item)}>
              {text.delete}
            </Button>
          </footer>
        </div>
      ) : (
        <>
          {list.error ? (
            <ErrorView error={list.error} retry={reload} />
          ) : !list.data ? (
            <Loading />
          ) : list.data.items.length ? (
            <ul className="saved-set-list">
              {list.data.items.map(item => (
                <li key={item.id}>
                  <button
                    type="button"
                    className="saved-set-open"
                    aria-label={text.open(item.name)}
                    aria-current={item.id === activeId ? 'true' : undefined}
                    onClick={() => {
                      document.getElementById(savedSetsTriggerId)?.focus({ preventScroll: true });
                      if (onOpen(item.id)) setOpen(false);
                    }}
                  >
                    <strong>{item.name}</strong>
                    <span>
                      {item.objectType ? (typeLabels.get(item.objectType) ?? item.objectType) : text.typeUnavailable}
                      {' · '}
                      <time dateTime={item.createdAt}>{showDay(item.createdAt)}</time>
                    </span>
                  </button>
                  <Button
                    small
                    variant="minimal"
                    icon="trash"
                    aria-label={text.remove(item.name)}
                    onClick={() => show({ mode: 'delete', item })}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="saved-set-empty">{text.empty}</p>
          )}
          {list.data && (cursors.length > 1 || list.data.nextCursor) && (
            <footer className="saved-set-page">
              <span>{text.count(list.data.total)}</span>
              <div>
                <Button
                  small
                  variant="minimal"
                  disabled={cursors.length < 2}
                  onClick={() => setCursors(previous => previous.slice(0, -1))}
                >
                  {text.previous}
                </Button>
                <Button
                  small
                  variant="minimal"
                  disabled={!list.data.nextCursor}
                  onClick={() => setCursors(previous => [...previous, list.data!.nextCursor])}
                >
                  {text.next}
                </Button>
              </div>
            </footer>
          )}
        </>
      )}
    </section>
  );

  return (
    <PopoverNext
      placement="bottom-end"
      isOpen={open}
      canEscapeKeyClose
      autoFocus
      shouldReturnFocusOnClose
      onInteraction={next => {
        if (!busy) setOpen(next);
      }}
      content={content}
    >
      <Button id={savedSetsTriggerId} small icon="bookmark" variant="minimal" aria-haspopup="dialog">
        {text.menu}
      </Button>
    </PopoverNext>
  );
}

export function SavedSetContext({
  detail,
  onBack,
  retry,
}: {
  detail: SavedSetDetail;
  onBack?: () => void;
  retry: () => void;
}) {
  const { profile, identity, resources } = useWorkspace();
  // 直接打开集合链接时没有来源标记，也要给出一个回到实例浏览的出口。
  const back = onBack ?? (() => navigate(route(profile, 'objects'), { replace: true }));
  const repair =
    detail.status === 'unavailable'
      ? repairLink(detail.reason.code, detail.objectType, profile, identity.operations, resources)
      : undefined;
  return (
    <div className="saved-set-context">
      <div className="saved-set-current">
        <strong>{detail.name}</strong>
        <small>{text.current(detail.savedOntologyVersion, detail.currentOntologyVersion)}</small>
        <Button small variant="minimal" icon="arrow-left" onClick={back}>
          {onBack ? text.back : text.toObjects}
        </Button>
      </div>
      {detail.status === 'changed' && (
        <small className="saved-set-change" role="status">
          {text.changed(detail.changes)}
        </small>
      )}
      {detail.status === 'unavailable' && (
        <Callout intent="warning" title={text.unusable}>
          <p>
            {detail.reason.message} <code className="saved-set-code">{detail.reason.code}</code>
          </p>
          {repair && <p className="saved-set-note">{text.repairHint}</p>}
          <div className="saved-set-actions">
            <Button small onClick={retry}>
              {text.reload}
            </Button>
            {repair && (
              <a className="bp6-button bp6-small" href={repair.href}>
                {repair.label}
              </a>
            )}
          </div>
        </Callout>
      )}
    </div>
  );
}

/** 不可用原因对应的修复入口：挂接问题去资产挂接，类型问题去类型定义，范围问题去消费范围。只给有相应读取权限的身份。 */
function repairLink(
  code: string,
  objectType: string | undefined,
  profile: string,
  operations: string[],
  resources?: Resource[],
) {
  if (!objectType || !operations.includes('models:read')) return undefined;
  if (
    ['OBJECT_TYPE_UNBOUND', 'LINK_TYPE_UNBOUND', 'BINDING_DISABLED', 'BINDING_INVALID', 'BINDING_STALE'].includes(
      code,
    ) ||
    code.startsWith('READ_MODEL_')
  ) {
    return { label: text.repairBinding, href: route(profile, 'bindings', { target: objectType, cs: 'new' }) };
  }
  const type = resources?.find(doc => doc.kind === 'objectType' && doc.apiName === objectType);
  if (code === 'RESOURCE_NOT_FOUND' && type)
    return { label: text.repairType, href: route(profile, 'catalog', { kind: 'objectType', rid: type.rid }) };
  if (code === 'OPERATION_FORBIDDEN' || code === 'SCOPE_FORBIDDEN')
    return { label: text.repairScope, href: route(profile, 'integrations', { tab: 'scopes' }) };
  return undefined;
}
