// 待处理改动单与审批任务摘要 Hook：仅在当前成员具备改动单资格时调用 GET /api/v1/changes/summary。
import { useQuery } from '@tanstack/react-query';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { shouldIgnoreReadError } from '../../../shared/api/accessApi';
import { canAccessChanges } from '../../../shared/api/changes';
import {
  buildChangeSummaryQueryKey,
  type ChangeSummary,
  getChangeSummary,
} from '../../../shared/api/reviews';

export interface UseChangeSummaryResult {
  summary: ChangeSummary | null;
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
}

/** 读取当前成员的草稿、审批中、已驳回、待审任务数/去重单数与可发布单数；未返回前不填充 0。 */
export function useChangeSummary(enabled = true): UseChangeSummaryResult {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();

  const eligible = canAccessChanges(session);

  const query = useQuery<ChangeSummary>({
    queryKey: buildChangeSummaryQueryKey(workspace.queryScope, activeChange.domainScope),
    enabled: enabled && eligible,
    staleTime: 0,
    queryFn: ({ signal }) => getChangeSummary(requestClient, signal),
  });

  const visibleError = query.error && !shouldIgnoreReadError(query.error) ? query.error : null;

  return {
    summary: query.data ?? null,
    isLoading: enabled && eligible && query.isPending,
    isFetching: enabled && eligible && query.isFetching,
    error: visibleError,
    refetch: query.refetch,
  };
}
