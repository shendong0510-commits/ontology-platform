import { copy } from '@/lib/text/uiText';
import { useEffect, useSyncExternalStore } from 'react';
let guard: (() => boolean) | undefined;
const dirtyContexts = new Set<symbol>();
let index = Number(history.state?.opIndex ?? 0);
history.replaceState({ ...history.state, opIndex: index }, '');
let current = location.pathname + location.search;
const listeners = new Set<() => void>();
type ViewState = { scrollTop: number; focus?: string; resultScroll?: { top: number; left: number } };
const rememberedView = () => history.state?.opView as ViewState | undefined;
export function hasRememberedResultScroll() {
  return rememberedView()?.resultScroll !== undefined;
}
function resultScrollArea(main: HTMLElement | null) {
  return main?.classList.contains('objects-main') ? main.querySelector<HTMLElement>('[data-view-scroll]') : null;
}
function publish() {
  current = location.pathname + location.search;
  listeners.forEach(fn => fn());
}
function rememberView() {
  const main = document.querySelector<HTMLElement>('.workspace-main');
  const active = document.activeElement;
  const focus =
    active instanceof HTMLAnchorElement && main?.contains(active)
      ? `a[href="${CSS.escape(active.getAttribute('href') ?? '')}"]`
      : active instanceof HTMLElement && active.id && main?.contains(active)
        ? `#${CSS.escape(active.id)}`
        : undefined;
  const results = resultScrollArea(main);
  const view: ViewState = {
    scrollTop: main?.scrollTop ?? 0,
    focus,
    resultScroll: results ? { top: results.scrollTop, left: results.scrollLeft } : undefined,
  };
  history.replaceState({ ...history.state, opView: view }, '');
}
function restoreView() {
  const view = rememberedView();
  if (!view) {
    requestAnimationFrame(() => {
      const main = document.querySelector<HTMLElement>('.workspace-main');
      if (main) main.scrollTop = 0;
    });
    return;
  }
  const destination = current;
  const initialFocus = document.activeElement;
  let finished = false;
  let innerRestored = false;
  const observer = new MutationObserver(() => requestAnimationFrame(restore));
  function finish() {
    finished = true;
    observer.disconnect();
  }
  function restore() {
    if (finished) return;
    if (current !== destination) {
      finish();
      return;
    }
    const main = document.querySelector<HTMLElement>('.workspace-main');
    if (!main) return;
    if (view?.resultScroll && !innerRestored) {
      const results = resultScrollArea(main);
      if (!results || results.getAttribute('aria-busy') === 'true') return;
      if (results.scrollTop === 0 && results.scrollLeft === 0)
        results.scrollTo(view.resultScroll.left, view.resultScroll.top);
      innerRestored = true;
    }
    const focus = view?.focus ? main.querySelector<HTMLElement>(view.focus) : undefined;
    if (view?.focus && !focus) return;
    main.scrollTop = view?.scrollTop ?? 0;
    const active = document.activeElement;
    if (!view?.resultScroll || active === initialFocus || active === document.body)
      focus?.focus({ preventScroll: true });
    finish();
  }
  observer.observe(document.body, { childList: true, subtree: true });
  requestAnimationFrame(restore);
  window.setTimeout(finish, 2500);
}
if (hasRememberedResultScroll()) restoreView();
let reverting = false;
window.addEventListener('popstate', () => {
  const next = Number(history.state?.opIndex ?? 0);
  if (reverting) {
    reverting = false;
    return;
  }
  if (guard && !guard()) {
    reverting = true;
    history.go(index - next);
    return;
  }
  index = next;
  publish();
  restoreView();
});
export function navigate(href: string, options: { replace?: boolean; permitDirty?: boolean } = {}) {
  if (!options.permitDirty && guard && !guard()) return false;
  rememberView();
  if (options.replace) history.replaceState({ opIndex: index }, '', href);
  else {
    index += 1;
    history.pushState({ opIndex: index }, '', href);
  }
  publish();
  if (!new URL(href, location.origin).searchParams.get('q') && !document.querySelector('.resource-wizard'))
    restoreView();
  return true;
}
document.addEventListener('click', event => {
  const target = (event.target as Element).closest<HTMLAnchorElement>('a[href]');
  if (
    !target ||
    event.defaultPrevented ||
    event.button !== 0 ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey ||
    target.target ||
    target.download
  )
    return;
  const url = new URL(target.href);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/') || url.hash) return;
  event.preventDefault();
  navigate(url.pathname + url.search);
});
export function useRoute() {
  return useSyncExternalStore(
    fn => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => current,
  );
}
export function route(profile: string, workspace: string, params: Record<string, string | undefined> = {}) {
  const query = new URLSearchParams(
    Object.entries(params).filter((pair): pair is [string, string] => pair[1] !== undefined && pair[1] !== ''),
  );
  return `/p/${encodeURIComponent(profile)}/${workspace}${query.size ? '?' + query : ''}`;
}
export function updateParams(
  params: URLSearchParams,
  patch: Record<string, string | undefined>,
  profile: string,
  workspace: string,
  permitDirty = false,
) {
  return navigate(route(profile, workspace, { ...Object.fromEntries(params), ...patch }), { permitDirty });
}
export function legacyRoute(url: URL, profile: string) {
  const parts = url.pathname.split('/').filter(Boolean);
  const params: Record<string, string | undefined> = Object.fromEntries(url.searchParams);
  delete params.profile;
  let workspace = 'home';
  if (parts[0] === 'model') {
    workspace = parts[1] === 'graph' ? 'graph' : 'catalog';
    if (['objects', 'resources', 'actions'].includes(parts[1])) {
      params.rid = parts[2];
      if (parts[1] === 'actions') params.kind = 'actionType';
    }
    if (parts[1] === 'new') params.new = parts[2];
  } else if (parts[0] === 'assets' || parts[0] === 'bindings') {
    workspace = 'bindings';
    params.tab = parts[0] === 'assets' ? 'assets' : 'mapping';
    params.target = parts[1];
  } else if (parts[0] === 'explorer' || parts[0] === 'objects') {
    workspace = 'objects';
    params.type = parts[1] ? decodeURIComponent(parts[1]) : undefined;
    params.pk = parts[2] ? decodeURIComponent(parts.slice(2).join('/')) : undefined;
    if (parts[0] === 'objects' && params.pk !== undefined) params.view = 'full';
  } else if (parts[0] === 'action-proposals') workspace = 'actions';
  else if (parts[0] === 'proposals') {
    workspace = 'reviews';
    params.proposal = parts[1];
  } else if (parts[0] === 'history' || parts[0] === 'checks') {
    workspace = 'reviews';
    params.tab = parts[0] === 'history' ? 'history' : 'checks';
  } else if (['assist', 'integration', 'settings'].includes(parts[0])) {
    workspace = 'integrations';
    params.tab = parts[0] === 'integration' ? 'api' : 'assist';
    if (parts[0] === 'settings') params.panel = 'models';
  }
  return route(profile, workspace, params);
}
export function useDirty(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const context = Symbol();
    dirtyContexts.add(context);
    const confirm = () => window.confirm(copy.c384);
    guard = confirm;
    const unload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', unload);
    return () => {
      dirtyContexts.delete(context);
      if (!dirtyContexts.size) guard = undefined;
      window.removeEventListener('beforeunload', unload);
    };
  }, [dirty]);
}
