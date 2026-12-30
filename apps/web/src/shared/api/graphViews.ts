import type { GraphLayoutReceipt, GraphView, GraphViewList, GraphViewUpdate } from './generated/types.gen';
import type { RequestClient } from './requests';
import { formatGraphLayoutRevisionEtag, TYPE_GRAPH_API_PATH } from './typeGraph';

export type { GraphView, GraphViewUpdate };

function path(domainId: string | null, change: string | null, id?: string): string {
  const params = new URLSearchParams();
  if (domainId) params.set('domainId', domainId);
  if (change) params.set('change', change);
  return TYPE_GRAPH_API_PATH + '/views' + (id ? '/' + encodeURIComponent(id) : '') +
    (params.size ? '?' + params.toString() : '');
}

export async function listGraphViews(
  client: RequestClient, domain: string | null, change: string | null, signal: AbortSignal,
): Promise<GraphView[]> {
  return (await client.get<GraphViewList>(path(domain, change), { signal })).data.items;
}

export async function saveGraphView(
  client: RequestClient, domain: string | null, change: string | null,
  id: string, revision: number | null, body: GraphViewUpdate, key: string,
): Promise<GraphView> {
  const { data } = await client.put<GraphLayoutReceipt>(path(domain, change, id), body, {
    idempotencyKey: key,
    precondition: revision === null ? { kind: 'none' }
      : { kind: 'existing-resource', etag: formatGraphLayoutRevisionEtag(revision) },
    headers: revision === null ? { 'If-None-Match': '*' } : undefined,
  });
  return { id, ...body, revision: data.revision };
}

export async function deleteGraphView(
  client: RequestClient, domain: string | null, view: GraphView, key: string,
): Promise<void> {
  await client.delete(path(domain, null, view.id), {
    idempotencyKey: key,
    precondition: { kind: 'existing-resource', etag: formatGraphLayoutRevisionEtag(view.revision) },
  });
}
