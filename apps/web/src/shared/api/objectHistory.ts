import { buildUrlWithQuery } from './accessApi';
import { DEFINITIONS_API_PREFIX } from './definitions';
import type { ObjectHistoryPage } from './generated';
import type { RequestClient } from './requests';

/** 只读取当前对象的可见历史，工作态差异由选中的改动单决定。 */
export async function listObjectHistory(
  client: RequestClient,
  objectId: string,
  changeId: string | null,
  cursor: string | undefined,
  signal: AbortSignal,
): Promise<ObjectHistoryPage> {
  const url = buildUrlWithQuery(
    DEFINITIONS_API_PREFIX + '/' + encodeURIComponent(objectId) + '/history',
    { change: changeId, pageSize: 20, cursor },
  );
  const response = await client.get<ObjectHistoryPage>(url, { signal });
  return response.data;
}
