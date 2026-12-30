// 选表器数据读取 Hook：隔离作用域、单页查询表清单与命名空间，并独立加载选中表的详情、依赖与样本统计。
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { shouldIgnoreReadError } from '../api/accessApi';
import {
  buildDataConnectionsListQueryKey,
  type ConnectionPage,
  type DataConnection,
  listDataConnections,
} from '../api/dataConnections';
import {
  buildDataNamespacesQueryKey,
  buildDataTableDetailQueryKey,
  buildDataTableMappingsQueryKey,
  buildDataTableProfileQueryKey,
  buildDataTablesListQueryKey,
  type DataMappings,
  type DataNamespaces,
  type DataProfile,
  type DataTable,
  type DataTableDetail,
  type DataTableDetailRecord,
  type DataTablePage,
  getDataTable,
  getDataTableProfile,
  listDataMappings,
  listDataNamespaces,
  listDataTables,
} from '../api/dataTables';
import type { QueryKeyScope, RequestClient } from '../api/requests';
import { canFetchTableProfile } from './tableModel';

export const TABLES_PAGE_SIZE = 50;
const CONNECTION_FILTER_PAGE_SIZE = 200;

export interface TableProfileLoaderParams {
  table: DataTable;
  detail: DataTableDetail;
  domainId: string | null;
  signal?: AbortSignal;
}

export type TableProfileLoader = (
  params: TableProfileLoaderParams,
) => Promise<DataProfile | null>;

export interface UseTablePickerDataOptions {
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
  canRead: boolean;
  connectionId: string | null;
  namespace: string | null;
  debouncedQuery: string;
  inUse?: boolean | null;
  cursor?: string;
  selectedTableId: string | null;
  isInspectingReplacedHistory?: boolean;
  /** 可选自定义统计读取器（如建模模式复用 /modeling/proposals 返回的 profile），未传时沿用默认 /profile。 */
  loadProfile?: TableProfileLoader;
}

function isSameQueryScope(candidate: unknown, target: QueryKeyScope): boolean {
  if (!candidate || typeof candidate !== 'object') {
    return false;
  }
  const scope = candidate as Partial<QueryKeyScope>;
  return (
    scope.memberId === target.memberId &&
    scope.authzGeneration === target.authzGeneration &&
    scope.domainId === target.domainId &&
    scope.release === target.release &&
    scope.changeSetId === target.changeSetId
  );
}

/** 编排数据表列表、来源/命名空间筛选与选中表详情、依赖、样本统计的独立读取。 */
export function useTablePickerData({
  requestClient,
  queryScope,
  domainId,
  canRead,
  connectionId,
  namespace,
  debouncedQuery,
  inUse,
  cursor,
  selectedTableId,
  isInspectingReplacedHistory = false,
  loadProfile,
}: UseTablePickerDataOptions) {
  const connectionsQuery = useQuery<ConnectionPage>({
    queryKey: buildDataConnectionsListQueryKey(queryScope, {
      domain: domainId,
      status: null,
      cursor: null,
      pageSize: CONNECTION_FILTER_PAGE_SIZE,
    }),
    enabled: canRead,
    queryFn: ({ signal }) =>
      listDataConnections(
        requestClient,
        {
          domain: domainId,
          pageSize: CONNECTION_FILTER_PAGE_SIZE,
        },
        signal,
      ),
  });

  const namespacesQuery = useQuery<DataNamespaces>({
    queryKey: buildDataNamespacesQueryKey(queryScope, connectionId ?? '', domainId),
    enabled: canRead && Boolean(connectionId),
    queryFn: ({ signal }) =>
      listDataNamespaces(
        requestClient,
        {
          domain: domainId,
          connection: connectionId ?? '',
        },
        signal,
      ),
  });

  const listQueryKey = useMemo(
    () =>
      buildDataTablesListQueryKey(queryScope, {
        domain: domainId,
        connection: connectionId,
        namespace,
        q: debouncedQuery || null,
        inUse: inUse ?? null,
        cursor: cursor ?? null,
        pageSize: TABLES_PAGE_SIZE,
      }),
    [connectionId, cursor, debouncedQuery, domainId, inUse, namespace, queryScope],
  );

  const tablesQuery = useQuery<DataTablePage>({
    queryKey: listQueryKey,
    enabled: canRead,
    placeholderData: (previousData, previousQuery) =>
      previousQuery && isSameQueryScope(previousQuery.queryKey[1], queryScope)
        ? previousData
        : undefined,
    queryFn: ({ signal }) =>
      listDataTables(
        requestClient,
        {
          domain: domainId,
          connection: connectionId,
          namespace,
          q: debouncedQuery || undefined,
          inUse: inUse ?? undefined,
          cursor,
          pageSize: TABLES_PAGE_SIZE,
        },
        signal,
      ),
  });

  const detailQuery = useQuery<DataTableDetailRecord>({
    queryKey: buildDataTableDetailQueryKey(queryScope, selectedTableId ?? '', domainId),
    enabled: canRead && Boolean(selectedTableId),
    queryFn: ({ signal }) =>
      getDataTable(requestClient, selectedTableId ?? '', {
        domain: domainId,
        signal,
      }),
  });

  const rawDetailRecord: DataTableDetailRecord | null =
    detailQuery.data && detailQuery.data.data.table.id === selectedTableId
      ? detailQuery.data
      : null;

  // 重读失败不展示过时缓存；单读被替换旧表时若旧缓存仍为非 replaced 且在重读中，也不吐出旧态
  const hasDetailError =
    Boolean(detailQuery.error) && !shouldIgnoreReadError(detailQuery.error);
  const isWaitingForReplacedDetail =
    isInspectingReplacedHistory &&
    Boolean(rawDetailRecord && rawDetailRecord.data.table.status !== 'replaced') &&
    detailQuery.isFetching;

  const activeDetailRecord: DataTableDetailRecord | null =
    rawDetailRecord && !hasDetailError && !isWaitingForReplacedDetail
      ? rawDetailRecord
      : null;

  const detailLoading = detailQuery.isPending || isWaitingForReplacedDetail;

  const activeTable: DataTable | null = activeDetailRecord?.data.table ?? null;
  const profileEligible = !isInspectingReplacedHistory && canFetchTableProfile(activeTable);
  const profileRevision = activeTable?.revision ?? 0;
  // 详情处于重读或出错状态时，禁止基于旧详情发起新的样本统计请求（避免旧修订 409 或对已替换表误发 /profile）
  const profileFetchEnabled =
    canRead &&
    Boolean(activeTable) &&
    profileEligible &&
    !detailQuery.isFetching &&
    !hasDetailError;

  const profileQueryKey = useMemo(() => {
    const baseKey = buildDataTableProfileQueryKey(
      queryScope,
      activeTable?.id ?? '',
      profileRevision,
      domainId,
    );
    return loadProfile ? (['data:tables:profile:injected', ...baseKey] as const) : baseKey;
  }, [activeTable?.id, domainId, loadProfile, profileRevision, queryScope]);

  const profileQuery = useQuery<DataProfile | null>({
    queryKey: profileQueryKey,
    enabled: profileFetchEnabled,
    queryFn: ({ signal }) => {
      if (loadProfile && activeTable && activeDetailRecord) {
        return loadProfile({
          table: activeTable,
          detail: activeDetailRecord.data,
          domainId,
          signal,
        });
      }
      return getDataTableProfile(
        requestClient,
        activeTable?.id ?? '',
        {
          domain: domainId,
          revision: profileRevision,
        },
        signal,
      );
    },
  });

  const mappingsQuery = useQuery<DataMappings>({
    queryKey: buildDataTableMappingsQueryKey(queryScope, selectedTableId ?? '', domainId),
    enabled: canRead && Boolean(selectedTableId),
    queryFn: ({ signal }) =>
      listDataMappings(
        requestClient,
        {
          domain: domainId,
          table: selectedTableId ?? '',
        },
        signal,
      ),
  });

  const tableSnapshotId = activeTable?.snapshotId?.trim() ?? '';
  const profileSnapshotId = profileQuery.data?.snapshotId?.trim() ?? '';
  const profileSnapshotMatches = Boolean(
    tableSnapshotId && profileSnapshotId && profileSnapshotId === tableSnapshotId,
  );
  const hasProfileError =
    Boolean(profileQuery.error) && !shouldIgnoreReadError(profileQuery.error);

  // 仅当详情确认有效、未在重读且统计结果成功且快照号精确匹配当前主分支快照时，才展示样本统计
  const activeProfile: DataProfile | null =
    profileEligible &&
    Boolean(activeTable) &&
    !detailQuery.isFetching &&
    !hasDetailError &&
    !profileQuery.isFetching &&
    !hasProfileError &&
    profileQuery.isSuccess &&
    Boolean(profileQuery.data) &&
    profileSnapshotMatches
      ? (profileQuery.data ?? null)
      : null;

  const profileSnapshotMismatch = Boolean(
    profileEligible &&
      activeTable &&
      !detailQuery.isFetching &&
      !hasDetailError &&
      !profileQuery.isFetching &&
      !hasProfileError &&
      profileQuery.isSuccess &&
      profileQuery.data &&
      !profileSnapshotMatches,
  );

  const profileLoading =
    profileEligible &&
    !hasDetailError &&
    (detailQuery.isFetching || profileQuery.isPending || profileQuery.isFetching);

  const hasMappingsError =
    Boolean(mappingsQuery.error) && !shouldIgnoreReadError(mappingsQuery.error);
  const activeMappings: DataMappings | null =
    selectedTableId &&
    !hasMappingsError &&
    mappingsQuery.data &&
    mappingsQuery.isSuccess
      ? mappingsQuery.data
      : null;

  const connectionOptions: readonly DataConnection[] = connectionsQuery.data?.items ?? [];
  const namespaceOptions: readonly string[] = connectionId
    ? (namespacesQuery.data?.items ?? [])
    : [];

  return {
    connectionsQuery,
    connectionOptions,
    namespacesQuery,
    namespaceOptions,
    tablesQuery,
    detailQuery,
    detailLoading,
    activeDetailRecord,
    profileEligible,
    profileQuery,
    profileLoading,
    profileSnapshotMismatch,
    activeProfile,
    mappingsQuery,
    activeMappings,
  };
}
