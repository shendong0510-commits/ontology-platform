import { prefix, request } from './api';
import type { AggregateOptions } from '@/lib/model/aggregateModel';
import type { AggregateData, ExplorerReader, NeighborPage, ObjectPage, ObjectRecord, SearchQuery } from './explorerApi';

export interface CandidateIdentity {
  changeSetId: string;
  revision: number;
}
export function candidateParams(params: URLSearchParams) {
  return params.has('candidate')
    ? { candidate: params.get('candidate')!, revision: params.get('revision') ?? undefined }
    : {};
}
export function createCandidateReader(
  profile: string,
  token: string,
  operations: string[],
  candidate: CandidateIdentity,
): ExplorerReader {
  const base = prefix(profile) + '/changesets/' + encodeURIComponent(candidate.changeSetId) + '/preview/objects/';
  const path = (type: string, suffix: string) => base + encodeURIComponent(type) + '/' + suffix;
  const read = async <T>(type: string, suffix: string, body: object, signal?: AbortSignal) =>
    (await request<T>(path(type, suffix), token, 'POST', { revision: candidate.revision, ...body }, signal)).data;
  return {
    canRead: ['models:read', 'models:validate', 'assets:read', 'instances:read'].every(cap => operations.includes(cap)),
    canSeeSources: true,
    canRepair: false,
    search: (type: string, query: SearchQuery, signal?: AbortSignal) =>
      read<ObjectPage>(type, 'search', { query }, signal),
    aggregate: (type: string, query: AggregateOptions & { filter?: unknown }, signal?: AbortSignal) =>
      read<AggregateData>(type, 'aggregate', { query }, signal),
    one: (type: string, key: string | number, signal?: AbortSignal) =>
      read<ObjectRecord>(type, 'read', { key: String(key) }, signal),
    links: (type: string, key: string | number, side: string, cursor?: string, signal?: AbortSignal) =>
      read<ObjectPage>(
        type,
        'links/' + encodeURIComponent(side),
        { key: String(key), query: { pageSize: 5, ...(cursor ? { cursor } : {}) } },
        signal,
      ),
    neighbors: (type: string, key: string | number, depth: number, signal?: AbortSignal) =>
      read<NeighborPage>(type, 'neighbors', { key: String(key), depth }, signal),
  };
}
