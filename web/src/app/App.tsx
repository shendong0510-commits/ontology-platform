import { bindingText, copy } from '@/lib/text/uiText';
import { Button, Icon } from '@blueprintjs/core';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, listAll, prefix, request, useLoad } from '@/lib/api/api';
import { ErrorView, Heading, Loading, State, UnknownWorkspace } from '@/kit/components';
import { PlatformHeader, Sidebar } from './Shell';
import { WorkspaceContext, type PublishPolicy, type Workspace } from '@/lib/state/context';
import { registerValueLabels } from '@/lib/text/valueLabels';
import { currentNavId, navLabel } from '@/lib/state/content';
import { Login } from './Login';
import { Home } from './Home';
import type { ConsumptionScope } from '@/lib/model/scopeTypes';
import { scopeText } from '@/lib/text/uiText';
import { legacyRoute, navigate, useRoute } from '@/lib/state/router';
import {
  forgetSession,
  preference,
  readSessions,
  setPreference,
  writeSession,
  type Session,
} from '@/lib/state/storage';
import type { Binding, ChangeSet, Diagnostics, Identity, Operation, Resource } from '@/lib/model/types';
import { roles, ui } from '@/lib/text/uiText';

// 首页随入口加载，其余功能页按需加载，首次打开某页时显示加载状态。
const Catalog = lazy(() => import('@/areas/catalog/Catalog').then(m => ({ default: m.Catalog })));
const Reviews = lazy(() => import('@/areas/changes/Reviews').then(m => ({ default: m.Reviews })));
const Bindings = lazy(() => import('@/areas/data/Bindings').then(m => ({ default: m.Bindings })));
const Sync = lazy(() => import('@/areas/data/Sync').then(m => ({ default: m.Sync })));
const Objects = lazy(() => import('@/areas/objects/Objects').then(m => ({ default: m.Objects })));
const TypeGraph = lazy(() => import('@/areas/graph/TypeGraph').then(m => ({ default: m.TypeGraph })));
const Integrations = lazy(() => import('@/areas/agent/Integrations').then(m => ({ default: m.Integrations })));
const Assistant = lazy(() => import('@/areas/assistant/Assistant').then(m => ({ default: m.Assistant })));
const Actions = lazy(() => import('@/areas/kinetics/Actions').then(m => ({ default: m.Actions })));

function failure(value: unknown): ApiError {
  return value instanceof ApiError ? value : new ApiError('UNEXPECTED', copy.c001, copy.c002);
}
export function App({ bootstrap }: { bootstrap?: string }) {
  const href = useRoute();
  const url = new URL(href, location.origin);
  const segments = url.pathname.split('/').filter(Boolean);
  const profile = segments[0] === 'p' ? decodeURIComponent(segments[1] ?? '') : (url.searchParams.get('profile') ?? '');
  const [sessions, setSessions] = useState(readSessions);
  const [loginBootstrap, setLoginBootstrap] = useState(bootstrap);
  const [loginAttempt, setLoginAttempt] = useState(0);
  const [signedOut, setSignedOut] = useState(false);
  const [openedProfile, setOpenedProfile] = useState('');
  const session = loginBootstrap ? undefined : sessions[profile];
  const refreshSessions = () => setSessions(readSessions());
  useEffect(() => {
    const fragmentChanged = () => {
      const next = new URLSearchParams(location.hash.slice(1)).get('bootstrap');
      if (location.hash) history.replaceState(history.state, '', location.pathname + location.search);
      if (next) {
        setLoginBootstrap(next);
        setLoginAttempt(value => value + 1);
      }
    };
    window.addEventListener('hashchange', fragmentChanged);
    return () => window.removeEventListener('hashchange', fragmentChanged);
  }, []);
  useEffect(() => {
    const entry = new URL(href, location.origin);
    const target = profile || openedProfile;
    if (target && !entry.pathname.startsWith('/p/')) navigate(legacyRoute(entry, target), { replace: true });
  }, [href, profile, openedProfile]);
  const enterWorkspace = useCallback((value: Session) => {
    setLoginBootstrap(undefined);
    setSignedOut(false);
    setSessions(readSessions());
    setOpenedProfile(value.profile);
  }, []);
  if (!profile || !session?.grants[session.active]) {
    return (
      <Login
        key={profile + ':' + loginAttempt}
        profile={profile}
        bootstrap={loginBootstrap}
        paused={signedOut}
        onLogin={enterWorkspace}
      />
    );
  }
  return (
    <Authenticated
      key={profile + ':' + session.active + ':' + session.grants[session.active].tokenId}
      session={session}
      params={url.searchParams}
      workspace={segments[2] ?? 'home'}
      onSession={refreshSessions}
      onExit={() => {
        // 先撤销这个标签页的凭据，再清本地会话。撤销失败也要能退出。
        void request('/api/local/logout', session.grants[session.active].token, 'POST', { profileId: profile }).catch(
          () => undefined,
        );
        forgetSession(profile);
        setSignedOut(true);
        refreshSessions();
      }}
    />
  );
}

function Authenticated({
  session,
  params,
  workspace,
  onSession,
  onExit,
}: {
  session: Session;
  params: URLSearchParams;
  workspace: string;
  onSession: () => void;
  onExit: () => void;
}) {
  const { profile } = session;
  const grant = session.grants[session.active];
  const token = grant.token;
  const [generation, setGeneration] = useState(0);
  const [message, setMessage] = useState('');
  const [saveDialog, setSaveDialog] = useState<'save' | 'discard' | null>(null);
  const lastRead = useRef<{ changesets?: ChangeSet[]; resources?: Resource[] }>({});
  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(''), 4500);
    return () => window.clearTimeout(timer);
  }, [message]);
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const who = await request<Identity>(prefix(profile) + '/whoami', token, 'GET', undefined, signal);
      const caps = who.data.operations;
      const results = await Promise.allSettled([
        caps.includes('models:read')
          ? listAll<ChangeSet>(prefix(profile) + '/changesets', token, signal)
          : Promise.resolve(undefined),
        caps.includes('metadata:read')
          ? listAll<Resource>(prefix(profile) + '/metadata/resources', token, signal)
          : Promise.resolve(undefined),
        caps.includes('rules:read')
          ? request<Diagnostics>(prefix(profile) + '/diagnostics', token, 'GET', undefined, signal)
          : Promise.resolve(undefined),
        caps.includes('models:read')
          ? request<{ publishPolicy: PublishPolicy }>(prefix(profile) + '/settings', token, 'GET', undefined, signal)
          : Promise.resolve(undefined),
      ]);
      for (const result of results)
        if (result.status === 'rejected' && result.reason instanceof ApiError && result.reason.status === 401)
          throw result.reason;
      const [work, catalog, diagnostic, settings] = results;
      // A failed refresh must not destroy a local mapping. Cached reads never grant
      // new capabilities; identity is still authenticated and writes remain gated.
      if (work.status === 'fulfilled') lastRead.current.changesets = work.value?.data;
      if (catalog.status === 'fulfilled') lastRead.current.resources = catalog.value?.data;
      return {
        identity: who.data,
        version: who.readContext.ontologyVersion,
        readAt: new Date().toISOString(),
        changesets: lastRead.current.changesets,
        workError: work.status === 'rejected' ? failure(work.reason) : undefined,
        resources: lastRead.current.resources,
        catalogError: catalog.status === 'rejected' ? failure(catalog.reason) : undefined,
        publishPolicy:
          settings.status === 'fulfilled' && settings.value
            ? settings.value.data.publishPolicy
            : ('reviewed' as PublishPolicy),
        diagnostics: diagnostic.status === 'fulfilled' ? diagnostic.value?.data : undefined,
        diagnosticsError: diagnostic.status === 'rejected' ? failure(diagnostic.reason) : undefined,
      };
    },
    [profile, token],
  );
  const load = useLoad(profile + ':' + token + ':' + generation, loader, true, workspace === 'bindings');
  const refresh = () => setGeneration(n => n + 1);
  const updateDiagnostics: Workspace['updateDiagnostics'] = (update, freshlyRead) =>
    load.updateData(previous => ({
      ...previous,
      diagnostics: update(previous.diagnostics),
      diagnosticsError: freshlyRead ? undefined : previous.diagnosticsError,
    }));
  useEffect(() => {
    if (workspace !== 'home') setPreference(`last.${profile}`, location.pathname + location.search);
  }, [profile, workspace, params.toString()]); // eslint-disable-line react-hooks/exhaustive-deps
  if (load.error && (!load.data || workspace !== 'bindings' || load.error.status === 401)) {
    const fallback =
      load.error.status === 401
        ? ['operator', 'reviewer', ...Object.keys(session.grants)].find(
            key => key !== session.active && session.grants[key],
          )
        : undefined;
    return (
      <>
        <header className="platform-header">
          <span className="wordmark">{ui.product}</span>
          <span>{profile}</span>
          {fallback && (
            <Button
              intent="primary"
              onClick={() => {
                const grants = { ...session.grants };
                delete grants[session.active];
                writeSession({ ...session, grants, active: fallback });
                onSession();
              }}
            >
              {scopeText.switchBack(
                fallback === 'consumer'
                  ? scopeText.consumer(session.grants[fallback].scopeName ?? scopeText.scope)
                  : (roles[fallback] ?? fallback),
              )}
            </Button>
          )}
          <Button
            onClick={() => {
              forgetSession(profile);
              onSession();
            }}
          >
            {copy.c003}
          </Button>
        </header>
        <main>
          <ErrorView error={load.error} retry={load.retry} />
        </main>
      </>
    );
  }
  if (!load.data)
    return (
      <>
        <header className="platform-header">
          <span className="wordmark">{ui.product}</span>
          <span>{profile}</span>
        </header>
        <Loading />
      </>
    );
  const data = load.data;
  const editable = (cs: ChangeSet) => ['draft', 'invalid', 'validated', 'rejected'].includes(cs.state);
  const requestedId = params.get('cs') ?? preference(`draft.${profile}`, '');
  const openDrafts = (data.changesets ?? []).filter(cs => !['merged', 'closed'].includes(cs.state));
  // 明确选了“新的改动”就不自动选；没有选过或所选已结束时，唯一的草稿就是正在编辑的那份。
  const selectedId =
    requestedId === 'new' || openDrafts.some(cs => cs.id === requestedId)
      ? requestedId
      : openDrafts.length === 1
        ? openDrafts[0].id
        : '';
  const selectedDraft = data.changesets?.find(cs => cs.id === selectedId && !['merged', 'closed'].includes(cs.state));
  const selectDraft = (id: string) => {
    setPreference(`draft.${profile}`, id);
    refresh();
  };
  const stageOperations = async (
    values: (Resource | Binding | ConsumptionScope)[],
    deleting: boolean,
    rationale: string,
    expected?: { version: number; revision?: number; csId?: string },
  ) => {
    const resource = values[0];
    const currentId = selectedId;
    let cs =
      currentId && currentId !== 'new'
        ? (await request<ChangeSet>(prefix(profile) + '/changesets/' + currentId, token)).data
        : undefined;
    if (cs && ['merged', 'closed'].includes(cs.state)) cs = undefined;
    if (cs && (!editable(cs) || cs.base_version !== data.version))
      throw new ApiError('CHANGESET_STALE', copy.c004, copy.c005);
    if (
      expected &&
      (expected.version !== data.version ||
        (expected.csId ?? '') !== (cs?.id ?? '') ||
        expected.revision !== cs?.revision)
    )
      throw new ApiError('RESOURCE_CONFLICT', copy.c006, copy.c005);
    const seen = data.changesets?.find(item => item.id === cs?.id);
    if (cs && seen && seen.revision !== cs.revision) throw new ApiError('RESOURCE_CONFLICT', copy.c006, copy.c005);
    const rids = new Set(values.map(value => value.rid));
    const operations =
      cs?.operations.filter(op => !rids.has(op.objectTypeRid ?? op.targetRid ?? op.value?.rid ?? '')) ?? [];
    for (const value of values) {
      const current = data.resources?.find(item => item.rid === value.rid);
      if (!deleting || current) {
        const revision = current?.version ?? 1;
        const versioned =
          'versionPolicy' in value
            ? { ...value, version: revision }
            : {
                ...value,
                version: revision,
                ...(value.kind === 'objectType' && 'properties' in value && Array.isArray(value.properties)
                  ? { properties: value.properties.map(p => ({ ...p, version: revision })) }
                  : {}),
              };
        const op: Operation = {
          opId: crypto.randomUUID(),
          op: deleting ? 'deleteResource' : current ? 'replaceResource' : 'createResource',
          resourceKind: value.kind,
          rationale,
          sourceRefs: [{ sourceId: 'manual', locator: 'UI' }],
          ...(current ? { targetRid: value.rid, expectedResourceVersion: current.version } : {}),
          ...(!deleting ? { value: versioned } : {}),
        };
        operations.push(op);
      }
    }
    if (!cs && !operations.length) throw new ApiError('NO_CHANGES', copy.c007, copy.c005);
    const body = {
      summary:
        cs?.summary ??
        (resource.kind === 'binding'
          ? bindingText.draftSummary(resource.displayName)
          : copy.draftSummary(resource.displayName)),
      base_version: cs?.base_version ?? data.version,
      operations,
      observations: cs?.observations ?? [],
    };
    cs = (
      await request<ChangeSet>(
        prefix(profile) + '/changesets' + (cs ? '/' + cs.id : ''),
        token,
        cs ? 'PUT' : 'POST',
        { ...body, ...(cs ? { revision: cs.revision } : {}) },
        undefined,
        cs ? undefined : crypto.randomUUID(),
      )
    ).data;
    const staged = cs;
    load.updateData(previous => ({
      ...previous,
      changesets: [staged, ...(previous.changesets ?? []).filter(item => item.id !== staged.id)],
    }));
    setPreference(`draft.${profile}`, cs.id);
    setMessage(ui.staged);
    refresh();
    return cs;
  };
  const adoptDraft = (cs: ChangeSet) => {
    setPreference(`draft.${profile}`, cs.id);
    load.updateData(previous => ({
      ...previous,
      changesets: [cs, ...(previous.changesets ?? []).filter(item => item.id !== cs.id)],
    }));
    refresh();
  };
  const finishDraft = (id: string) => {
    setPreference(`draft.${profile}`, '');
    load.updateData(previous => ({ ...previous, changesets: previous.changesets?.filter(cs => cs.id !== id) }));
    refresh();
  };
  const discardAll = async () => {
    if (!selectedDraft) return;
    const path = prefix(profile) + '/changesets/' + selectedDraft.id;
    if (data.identity.operations.includes('work:delete'))
      await request(path, token, 'DELETE', undefined, undefined, crypto.randomUUID());
    else await request(path + '/close', token, 'POST', {});
    finishDraft(selectedDraft.id);
  };
  const discardChange: Workspace['discardChange'] = async (rid, deletion) => {
    const cs =
      selectedDraft && (await request<ChangeSet>(prefix(profile) + '/changesets/' + selectedDraft.id, token)).data;
    if (!cs || !editable(cs)) throw new ApiError('CHANGESET_STALE', copy.c004, copy.c005);
    if (deletion && (cs.id !== deletion.after.id || cs.revision !== deletion.after.revision))
      throw new ApiError('RESOURCE_CONFLICT', copy.c006, copy.c005);
    const operations =
      deletion?.before?.operations ??
      cs.operations.filter(op => (op.objectTypeRid ?? op.targetRid ?? op.value?.rid) !== rid);
    if (!operations.length) {
      await discardAll();
      return;
    }
    const saved = (
      await request<ChangeSet>(prefix(profile) + '/changesets/' + cs.id, token, 'PUT', {
        summary: cs.summary,
        base_version: cs.base_version,
        operations,
        observations: cs.observations ?? [],
        revision: cs.revision,
      })
    ).data;
    load.updateData(previous => ({
      ...previous,
      changesets: previous.changesets?.map(item => (item.id === saved.id ? saved : item)),
    }));
    refresh();
  };
  const context: Workspace = {
    readError: load.error,
    stageScope: value => stageOperations([value], false, scopeText.rationale),
    activateConsumer: value => {
      writeSession({ ...session, grants: { ...session.grants, consumer: value }, active: 'consumer' });
      onSession();
    },
    stageBindings: (values, expected, remove = false) =>
      stageOperations(values, remove, remove ? '移除挂接及依赖链接挂接，保留本体定义' : '挂接映射变更', expected),
    profile,
    token,
    params,
    ...data,
    selectedDraft,
    refresh,
    updateDiagnostics,
    selectDraft,
    discardChange,
    discardAll,
    finishDraft,
    adoptDraft,
    saveDialog,
    openSave: setSaveDialog,
    notify: setMessage,
    stageAll: (values, rationale) => stageOperations(values, false, rationale),
    stage: (value, rationale) => stageOperations([value], false, rationale),
    stageDelete: value => stageOperations([value], true, copy.c009),
  };
  registerValueLabels(context.resources);
  return (
    <WorkspaceContext.Provider value={context}>
      <a className="skip-link" href="#main">
        {ui.skip}
      </a>
      <PlatformHeader session={session} onSession={onSession} onExit={onExit} />
      <div className="shell app-shell">
        <Sidebar workspace={workspace} />
        <main
          id="main"
          tabIndex={-1}
          className={`workspace-main${workspace === 'graph' ? ' graph-main' : workspace === 'objects' ? ' objects-main' : workspace === 'assistant' ? ' assistant-main' : ''}`}
        >
          {workspace === 'objects' && message && (
            <div className="objects-notification" role="status">
              {message}
              <Button small variant="minimal" icon="cross" aria-label={copy.c025} onClick={() => setMessage('')} />
            </div>
          )}
          <Suspense fallback={<Loading />}>
            {['catalog', 'graph'].includes(workspace) && data.identity.role === 'consumer' ? (
              <>
                <Heading title={navLabel(currentNavId(workspace, params))} />
                <State title={ui.noPermission} icon="lock" description={scopeText.modelingDenied} />
              </>
            ) : workspace === 'home' ? (
              <Home />
            ) : workspace === 'catalog' ? (
              <Catalog />
            ) : workspace === 'reviews' ? (
              <Reviews />
            ) : workspace === 'graph' ? (
              <TypeGraph />
            ) : workspace === 'bindings' ? (
              <Bindings />
            ) : workspace === 'sync' ? (
              <Sync />
            ) : workspace === 'objects' ? (
              <Objects />
            ) : workspace === 'integrations' ? (
              <Integrations />
            ) : workspace === 'assistant' ? (
              <Assistant />
            ) : workspace === 'actions' ? (
              <Actions />
            ) : (
              <UnknownWorkspace profile={profile} />
            )}
          </Suspense>
        </main>
      </div>
      {message && workspace !== 'objects' && (
        <div className="feedback" role="status" aria-live="polite">
          <Icon icon="tick" size={14} />
          <span>{message}</span>
          <Button variant="minimal" small icon="cross" aria-label={copy.c025} onClick={() => setMessage('')} />
        </div>
      )}
    </WorkspaceContext.Provider>
  );
}
