import { encodeFilters, type FilterGroup } from '@/lib/model/explorerConditions';
import { navigate, route } from '@/lib/state/router';
import type { AvailableSavedSet } from './savedObjectSetsApi';

function returnKey(profile: string, actor: string, marker: string) {
  return `saved-object-set-return:${profile}:${actor}:${marker}`;
}

export function openSavedObjectSet(profile: string, actor: string, id: string) {
  const origin: unknown = history.state?.opIndex;
  const marker = crypto.randomUUID();
  if (!navigate(route(profile, 'objects', { saved: id, savedFrom: marker }))) return false;
  if (Number.isSafeInteger(origin)) {
    try {
      sessionStorage.setItem(returnKey(profile, actor, marker), String(origin));
    } catch {
      /* Back still works. */
    }
  }
  return true;
}

export function previousSavedView(profile: string, actor: string, marker: string | null) {
  if (!marker || !/^[\da-f-]{36}$/i.test(marker)) return undefined;
  try {
    const stored = sessionStorage.getItem(returnKey(profile, actor, marker));
    if (stored === null || !/^\d+$/.test(stored)) return undefined;
    const origin = Number(stored);
    const current: unknown = history.state?.opIndex;
    if (typeof current !== 'number' || !Number.isSafeInteger(origin) || origin >= current) return undefined;
    return () => history.go(origin - current);
  } catch {
    return undefined;
  }
}

export function savedSetViewHref(
  profile: string,
  detail: AvailableSavedSet,
  marker: string | null,
  tree: FilterGroup | undefined,
) {
  const { query, display } = detail;
  return route(profile, 'objects', {
    saved: detail.id,
    savedFrom: marker ?? undefined,
    type: detail.objectType,
    filter: tree && encodeFilters(tree),
    cols: query.select ? query.select.join(',') || '-' : undefined,
    sort: query.sort?.length ? JSON.stringify(query.sort) : undefined,
    size: String(query.pageSize),
    hiddenColumns: display.hiddenColumns ? '1' : undefined,
    perspective: display.perspective === 'summary' ? 'summary' : undefined,
    aggregate: display.aggregate ? JSON.stringify(display.aggregate) : undefined,
  });
}
