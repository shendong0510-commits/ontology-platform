import { useCallback } from 'react';
import type { AggregateOptions } from '@/lib/model/aggregateModel';
import { prefix, request, useLoad } from '@/lib/api/api';
import type { SearchQuery } from '@/lib/api/explorerApi';

export interface SavedSetDisplay {
  hiddenColumns: boolean;
  perspective: 'objects' | 'summary';
  aggregate?: AggregateOptions;
}

export interface SavedQueryDefinition {
  objectType: string;
  query: Omit<SearchQuery, 'cursor'>;
  display: SavedSetDisplay;
}

export interface SavedSetSummary {
  id: string;
  name: string;
  createdAt: string;
  objectType?: string;
  savedOntologyVersion: number;
}

export type SavedSetChange = 'objects' | 'links' | 'bindings' | 'scope';
export type SavedSetDetail = (SavedSetSummary & { currentOntologyVersion: number; changes: SavedSetChange[] }) &
  (
    | (SavedQueryDefinition & { status: 'ready' | 'changed' })
    | { status: 'unavailable'; reason: { code: string; message: string } }
  );
export type AvailableSavedSet = Extract<SavedSetDetail, { status: 'ready' | 'changed' }>;

interface SavedSetPage {
  items: SavedSetSummary[];
  total: number;
  pageSize: number;
  nextCursor: string | null;
}

export function createSavedSetReader(profile: string, token: string) {
  const base = prefix(profile) + '/saved-object-sets';
  const path = (id: string) => `${base}/${encodeURIComponent(id)}`;
  return {
    list: async (cursor: string | null, signal?: AbortSignal) => {
      const params = new URLSearchParams({ pageSize: '20', ...(cursor ? { cursor } : {}) });
      return (await request<SavedSetPage>(base + '?' + params, token, 'GET', undefined, signal)).data;
    },
    read: async (id: string, signal?: AbortSignal) =>
      (await request<SavedSetDetail>(path(id), token, 'GET', undefined, signal)).data,
    save: async (spec: SavedQueryDefinition & { name: string }, requestKey: string) =>
      (await request<SavedSetSummary>(base, token, 'POST', spec, undefined, requestKey)).data,
    remove: async (id: string, requestKey: string) =>
      (await request<{ id: string; deleted: true }>(path(id), token, 'DELETE', undefined, undefined, requestKey)).data,
  };
}

export function useSavedObjectSet(profile: string, token: string, id: string | null, generation: number) {
  const loader = useCallback(
    (signal: AbortSignal) => (id ? createSavedSetReader(profile, token).read(id, signal) : Promise.resolve(undefined)),
    [profile, token, id],
  );
  return useLoad(`${profile}:${token}:${id}:${generation}`, loader);
}
