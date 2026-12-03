import { showTime } from '@/lib/text/time';
import { labelsOf } from '@/lib/text/valueLabels';
import { candidateParams } from '@/lib/api/candidateReader';
import { ApiError } from '@/lib/api/api';
import { resourceLabel } from '@/lib/text/displayLabels';
import {
  compileConditions,
  emptyFilter,
  readFilters,
  type FilterGroup,
  type FilterRelation,
  type FilterSchema,
} from './explorerConditions';
import { explorerText as text } from '@/lib/text/explorerText';
import type { ObjectIdentity, ObjectRecord } from '@/lib/api/explorerApi';
import { displayProperties } from '@/lib/text/propertyDisplay';
import { objectProperties, type PropertyShape, type Resource, type Side } from './types';
import { route } from '@/lib/state/router';

export interface SortColumn {
  property: string;
  direction: 'asc' | 'desc';
}
export interface TrailStep {
  type: string;
  pk: string;
  title: string;
}
export interface SavedFilterView {
  tree?: FilterGroup;
  filter?: unknown;
  sort?: SortColumn[];
  pageSize: number;
}
export const identityKey = (value: ObjectIdentity) => JSON.stringify([value.objectTypeRid, value.primaryKey]);
export const orderedGroups = (all: Resource[]) =>
  all
    .filter(doc => doc.kind === 'typeGroup')
    .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.apiName.localeCompare(b.apiName));
export const memberships = (name: string, all: Resource[]) =>
  orderedGroups(all).filter(group => group.members?.includes(name));
export const compareNames = (a: Resource, b: Resource) =>
  resourceLabel(a).localeCompare(resourceLabel(b), 'zh-CN') || a.apiName.localeCompare(b.apiName);
export function matchesName(
  resource: Pick<Resource, 'displayName' | 'apiName'> & { aliases?: string[] },
  query: string,
) {
  return [resource.displayName, resource.apiName, ...(resource.aliases ?? [])].some(value =>
    value.toLocaleLowerCase().includes(query),
  );
}
export const domainName = (name: string, all: Resource[]) => {
  const group = memberships(name, all)[0];
  return group ? resourceLabel(group) : text.ungrouped;
};
export const crossDomain = (a: string, b: string, all: Resource[]) => {
  const first = memberships(a, all)[0],
    second = memberships(b, all)[0];
  return !!first && !!second && first.rid !== second.rid;
};
export const cardinality = (value?: string) => (value === 'MANY' ? '多' : '1');

export function buildFilterSchema(resources: Resource[]): FilterSchema {
  const types = new Map(
    resources
      .filter(doc => doc.kind === 'objectType')
      .map(doc => [
        doc.apiName,
        {
          name: resourceLabel(doc),
          properties: new Map(displayProperties(objectProperties(doc)).map(prop => [prop.apiName, prop])),
          relations: new Map<string, FilterRelation>(),
        },
      ]),
  );
  function addSide(
    from: string | undefined,
    to: string | undefined,
    side: Side | undefined,
    direction: FilterRelation['direction'],
  ) {
    if (!from || !to || !side || !types.has(to)) return;
    types.get(from)?.relations.set(side.apiName, { name: resourceLabel(side), target: to, direction });
  }
  for (const link of resources.filter(doc => doc.kind === 'linkType')) {
    addSide(link.source, link.target, link.sourceToTarget, 'forward');
    addSide(link.target, link.source, link.targetToSource, 'reverse');
  }
  return types;
}

export function parseList<T>(raw: string | null, validate: (value: unknown) => value is T, max = 100): T[] {
  if (!raw) return [];
  const values: unknown = JSON.parse(raw);
  if (!Array.isArray(values) || values.length > max || !values.every(validate)) throw new Error(text.invalidUrl);
  return values;
}
export function readQuery(
  params: URLSearchParams,
  typeName: string,
  schema: FilterSchema,
  sortProperties: PropertyShape[],
  saved?: SavedFilterView,
) {
  let filters = saved?.tree ?? emptyFilter();
  try {
    if (!saved) {
      if (params.getAll('filter').length > 1) throw new Error(text.invalidUrl);
      filters = readFilters(params.get('filter'));
    }
    const sort = parseList<SortColumn>(
      params.get('sort'),
      (v): v is SortColumn =>
        !!v &&
        typeof v === 'object' &&
        'property' in v &&
        typeof v.property === 'string' &&
        'direction' in v &&
        ['asc', 'desc'].includes(String(v.direction)),
      3,
    );
    const previous = parseList<string | null>(
      params.get('prev'),
      (v): v is string | null => v === null || typeof v === 'string',
      100,
    );
    if (
      sort.some(
        s =>
          !sortProperties.some(p => p.apiName === s.property && !p.dataType.array) &&
          !saved?.sort?.some(p => p.property === s.property),
      ) ||
      new Set(sort.map(s => s.property)).size !== sort.length
    )
      throw new Error(text.invalidUrl);
    const size = Number(params.get('size') ?? 50);
    if (![50, 100, 200].includes(size) && size !== saved?.pageSize) throw new Error(text.invalidUrl);
    return {
      filters,
      sort,
      previous,
      size,
      filter: saved ? saved.filter : compileConditions(filters, typeName, schema),
      error: undefined,
    };
  } catch (caught) {
    return {
      filters,
      sort: [] as SortColumn[],
      previous: [] as (string | null)[],
      size: 50,
      filter: undefined,
      error: new ApiError('EXPLORER_URL_INVALID', (caught as Error).message, '—', 422),
    };
  }
}
export function formatValue(value: unknown, prop?: PropertyShape): string {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value))
    return value.length
      ? value
          .map(item => formatValue(item, prop ? { ...prop, dataType: { ...prop.dataType, array: false } } : undefined))
          .join('、')
      : '[]';
  const label = labelsOf(prop)?.[String(value)];
  if (label) return label;
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 12 }).format(value);
  if (prop?.dataType.base === 'timestamp' && typeof value === 'string') return showTime(value);
  if (prop?.dataType.base === 'date' && typeof value === 'string') return value.replaceAll('-', '/');
  if (prop?.dataType.base === 'decimal' && typeof value === 'string' && /^-?\d+\.\d+$/.test(value))
    return value.replace(/\.?0+$/, '');
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}
export function safeBack(value: string | null, profile: string, params?: URLSearchParams) {
  const path = route(profile, 'objects');
  const candidate = params?.get('candidate');
  const revision = params?.get('revision');
  const fallback = candidate
    ? route(profile, 'objects', { candidate, revision: revision ?? undefined, type: params?.get('type') ?? undefined })
    : path;
  if (!value) return fallback;
  try {
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin || url.pathname !== path || url.searchParams.get('view') === 'full')
      return fallback;
    if (candidate && (url.searchParams.get('candidate') !== candidate || url.searchParams.get('revision') !== revision))
      return fallback;
    return url.pathname + url.search;
  } catch {
    return fallback;
  }
}
export function detailHref(
  profile: string,
  object: ObjectRecord,
  params: URLSearchParams,
  scroll?: { top: number; left: number },
) {
  const full = params.get('view') === 'full';
  let trail: TrailStep[] = [];
  try {
    trail = parseList<TrailStep>(
      params.get('trail'),
      (v): v is TrailStep =>
        !!v &&
        typeof v === 'object' &&
        ['type', 'pk', 'title'].every(key => key in v && typeof (v as Record<string, unknown>)[key] === 'string'),
      5,
    );
  } catch {
    /* An invalid optional trail does not grant data access. */
  }
  const currentType = params.get('type'),
    pk = params.get('pk');
  if (full && currentType && pk !== null)
    trail = [...trail, { type: currentType, pk, title: params.get('title') ?? pk }].slice(-5);
  const results = new URL(location.href);
  if (!full && scroll) {
    results.searchParams.set('pos', String(Math.round(scroll.top)));
    if (scroll.left > 0) results.searchParams.set('hpos', String(Math.round(scroll.left)));
    else results.searchParams.delete('hpos');
  }
  return route(profile, 'objects', {
    ...candidateParams(params),
    type: object.objectType,
    pk: String(object.primaryKey),
    view: 'full',
    title: String(object.title),
    trail: trail.length ? JSON.stringify(trail) : undefined,
    back: full ? safeBack(params.get('back'), profile, params) : results.pathname + results.search,
  });
}

/**
 * 没选过列时的默认列。编号类文字（外键、单据号）和到达时间对人没有用，先放状态、数量、时间。
 * 派生属性每行都要实时计算，默认不放。
 */
export function defaultColumns(properties: PropertyShape[], skip: string[], limit = 5): string[] {
  const rank = (prop: PropertyShape) =>
    labelsOf(prop)
      ? 0
      : ['decimal', 'integer', 'double'].includes(prop.dataType.base)
        ? 1
        : ['timestamp', 'date'].includes(prop.dataType.base)
          ? 2
          : 3;
  return properties
    .filter(
      prop =>
        !prop.derived &&
        !prop.sharedPropertyType &&
        !skip.includes(prop.apiName) &&
        !(prop.dataType.base === 'string' && /(Id|Ref|Digest)$/.test(prop.apiName)),
    )
    .map((prop, index) => ({ prop, index }))
    .sort((a, b) => rank(a.prop) - rank(b.prop) || a.index - b.index)
    .slice(0, limit)
    .sort((a, b) => a.index - b.index)
    .map(item => item.prop.apiName);
}
