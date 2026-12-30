// 从表映射向导异步读取 Hook：负责选表统计复用与取消、已占用本表直读 profile、主表与扩展表结构复核。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import {
  buildDataTableDetailQueryKey,
  buildDataTableProfileQueryKey,
  getDataTable,
  getDataTableProfile,
} from '../../../shared/api/dataTables';
import {
  buildModelingProposalQueryKey,
  type DataProfile,
  type ObjectProposal,
} from '../../../shared/api/definitions';
import {
  isAbortOrStaleError,
  type ParsedProblem,
  type QueryKeyScope,
} from '../../../shared/api/requests';
import { canFetchTableProfile, type TableProfileLoader } from '../../../shared/data-assets';
import { extractSaveProblem } from '../model/saveEngine';
import {
  applyExtensionDetailReview,
  applyMainTableSelection,
  applyProposalToWizardState,
  type MappingWizardState,
} from './mappingModel';
import { fetchSharedProposal } from './proposalFlight';

export interface UseMappingQueriesOptions {
  readonly open: boolean;
  readonly domainId: string;
  readonly queryScope: QueryKeyScope;
  readonly state: MappingWizardState;
  readonly commitState: (
    updater: (prev: MappingWizardState) => MappingWizardState,
    options?: { readonly bumpVersion?: boolean },
  ) => void;
  readonly retainedProposalFlightKeyRef: RefObject<string | null>;
  readonly resetToken: string;
}

export interface UseMappingQueriesResult {
  readonly proposal: ObjectProposal | null;
  readonly proposalLoading: boolean;
  readonly proposalError: ParsedProblem | null;
  readonly retryProposal: () => void;
  readonly mainProfile: DataProfile | null;
  readonly reviewLoading: boolean;
  readonly reviewError: ParsedProblem | null;
  readonly retryReview: () => void;
  readonly extensionReviewErrors: Readonly<Record<string, ParsedProblem>>;
  readonly retryExtensionReview: (extensionTableId: string) => void;
  readonly loadTablePickerProfile: TableProfileLoader;
}

/** 协调选表器统计加载、空闲表建议查询、已占本表直读 profile 与主/扩展表结构复核。 */
export function useMappingQueries({
  open,
  domainId,
  queryScope,
  state,
  commitState,
  retainedProposalFlightKeyRef,
  resetToken,
}: UseMappingQueriesOptions): UseMappingQueriesResult {
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();

  const [extensionReviewErrors, setExtensionReviewErrors] = useState<
    Record<string, ParsedProblem>
  >({});
  const [extensionReviewRetryTick, setExtensionReviewRetryTick] = useState(0);
  const prevResetTokenRef = useRef(resetToken);

  useEffect(() => {
    if (prevResetTokenRef.current === resetToken) {
      return;
    }
    prevResetTokenRef.current = resetToken;
    setExtensionReviewErrors({});
  }, [resetToken]);

  // 注入共享选表器的统计读取器：空闲表复用可取消的 /modeling/proposals；已占用本表直读 /profile（避免 409）
  const loadTablePickerProfile = useCallback<TableProfileLoader>(
    async ({ table, domainId: pickerDomainId, signal }) => {
      const effectiveDomain = pickerDomainId || domainId;
      if (!effectiveDomain) {
        return null;
      }
      if (table.inUse) {
        return getDataTableProfile(
          requestClient,
          table.id,
          { domain: effectiveDomain, revision: table.revision },
          signal,
        );
      }
      const proposal = await fetchSharedProposal({
        queryClient,
        requestClient,
        queryScope,
        params: {
          domainId: effectiveDomain,
          tableId: table.id,
          revision: table.revision,
        },
        signal,
        isRetained: (flightKey) => retainedProposalFlightKeyRef.current === flightKey,
      });
      return proposal.profile ?? null;
    },
    [domainId, queryClient, queryScope, requestClient, retainedProposalFlightKeyRef],
  );

  // 已映射对象重开时直接通过 getDataTable 复核主表结构与最近变更
  const reviewMainTableId =
    open && state.mainTableBinding && !state.mainTableDetail
      ? state.mainTableBinding.tableId
      : null;

  const mainTableReviewQuery = useQuery({
    queryKey: buildDataTableDetailQueryKey(
      queryScope,
      reviewMainTableId ?? '__none__',
      domainId || null,
    ),
    queryFn: ({ signal }) =>
      getDataTable(requestClient, reviewMainTableId ?? '', {
        domain: domainId || null,
        signal,
      }),
    enabled: Boolean(open && reviewMainTableId),
    staleTime: 10_000,
  });

  useEffect(() => {
    const record = mainTableReviewQuery.data;
    if (!open || !record) {
      return;
    }
    commitState(
      (prev) => {
        if (prev.mainTableBinding?.tableId !== record.data.table.id || prev.mainTableDetail) {
          return prev;
        }
        return applyMainTableSelection(prev, record.data, record.etag);
      },
      { bumpVersion: false },
    );
  }, [commitState, mainTableReviewQuery.data, open]);

  // 复核已挂接但尚未读取结构的扩展表
  const pendingExtensionIds = useMemo(
    () =>
      open
        ? state.extensions
            .filter((ext) => !ext.detail)
            .map((ext) => ext.table.tableId)
            .join(',')
        : '',
    [open, state.extensions],
  );

  useEffect(() => {
    if (!open || !pendingExtensionIds) {
      return;
    }
    const ids = pendingExtensionIds.split(',').filter(Boolean);
    const controller = new AbortController();

    for (const extTableId of ids) {
      void queryClient
        .fetchQuery({
          queryKey: buildDataTableDetailQueryKey(queryScope, extTableId, domainId || null),
          queryFn: ({ signal }) =>
            getDataTable(requestClient, extTableId, {
              domain: domainId || null,
              signal,
            }),
          staleTime: 10_000,
        })
        .then((record) => {
          if (controller.signal.aborted) {
            return;
          }
          setExtensionReviewErrors((prev) => {
            if (!prev[extTableId]) {
              return prev;
            }
            const next = { ...prev };
            delete next[extTableId];
            return next;
          });
          commitState((prev) => applyExtensionDetailReview(prev, record.data), {
            bumpVersion: false,
          });
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || isAbortOrStaleError(error)) {
            return;
          }
          setExtensionReviewErrors((prev) => ({
            ...prev,
            [extTableId]: extractSaveProblem(error, '读取扩展表结构失败'),
          }));
        });
    }

    return () => {
      controller.abort();
    };
  }, [
    commitState,
    domainId,
    extensionReviewRetryTick,
    open,
    pendingExtensionIds,
    queryClient,
    queryScope,
    requestClient,
  ]);

  // 主表建议或已占用本表统计：空闲表走共享 /modeling/proposals，已占用本表按需走 /profile（绝不触发 409）
  const activeMainTable = state.mainTableDetail?.table ?? null;
  const activeMainTableId = activeMainTable?.id ?? null;
  const activeMainRevision = activeMainTable?.revision ?? 0;
  const isOccupiedOwnTable = Boolean(activeMainTable?.inUse);

  const shouldFetchProposal = Boolean(open && domainId && activeMainTableId && !isOccupiedOwnTable);
  const shouldFetchDirectProfile = Boolean(
    open &&
      domainId &&
      activeMainTableId &&
      isOccupiedOwnTable &&
      canFetchTableProfile(activeMainTable),
  );

  const proposalQuery = useQuery<ObjectProposal>({
    queryKey: buildModelingProposalQueryKey(queryScope, {
      domainId: domainId || '__none__',
      tableId: activeMainTableId ?? '__none__',
      revision: activeMainRevision,
    }),
    queryFn: ({ signal }) =>
      fetchSharedProposal({
        queryClient,
        requestClient,
        queryScope,
        params: {
          domainId,
          tableId: activeMainTableId ?? '',
          revision: activeMainRevision,
        },
        signal,
        isRetained: (flightKey) => retainedProposalFlightKeyRef.current === flightKey,
      }),
    enabled: shouldFetchProposal,
    staleTime: 30_000,
  });

  const directProfileQuery = useQuery<DataProfile>({
    queryKey: buildDataTableProfileQueryKey(
      queryScope,
      activeMainTableId ?? '__none__',
      activeMainRevision,
      domainId || null,
    ),
    queryFn: ({ signal }) =>
      getDataTableProfile(
        requestClient,
        activeMainTableId ?? '',
        { domain: domainId || null, revision: activeMainRevision },
        signal,
      ),
    enabled: shouldFetchDirectProfile,
    staleTime: 30_000,
  });

  useEffect(() => {
    const data = proposalQuery.data;
    if (!open || !shouldFetchProposal || !data || !activeMainTableId) {
      return;
    }
    commitState(
      (prev) => applyProposalToWizardState(prev, data, activeMainTableId, activeMainRevision),
      { bumpVersion: false },
    );
  }, [
    activeMainRevision,
    activeMainTableId,
    commitState,
    open,
    proposalQuery.data,
    shouldFetchProposal,
  ]);

  const activeStatsQuery = isOccupiedOwnTable ? directProfileQuery : proposalQuery;

  const proposalError = useMemo(
    () =>
      activeStatsQuery.isError && !isAbortOrStaleError(activeStatsQuery.error)
        ? extractSaveProblem(
            activeStatsQuery.error,
            isOccupiedOwnTable ? '读取本表样本统计失败' : '生成表映射建议与样本统计失败',
          )
        : null,
    [activeStatsQuery.error, activeStatsQuery.isError, isOccupiedOwnTable],
  );

  const reviewError = useMemo(
    () =>
      mainTableReviewQuery.isError && !isAbortOrStaleError(mainTableReviewQuery.error)
        ? extractSaveProblem(mainTableReviewQuery.error, '读取已映射主表结构失败')
        : null,
    [mainTableReviewQuery.error, mainTableReviewQuery.isError],
  );

  const retryProposal = useCallback(() => {
    if (isOccupiedOwnTable) {
      void directProfileQuery.refetch();
    } else {
      void proposalQuery.refetch();
    }
  }, [directProfileQuery, isOccupiedOwnTable, proposalQuery]);

  const retryReview = useCallback(() => {
    void mainTableReviewQuery.refetch();
  }, [mainTableReviewQuery]);

  const retryExtensionReview = useCallback((extensionTableId: string) => {
    setExtensionReviewErrors((prev) => {
      if (!prev[extensionTableId]) {
        return prev;
      }
      const next = { ...prev };
      delete next[extensionTableId];
      return next;
    });
    setExtensionReviewRetryTick((tick) => tick + 1);
  }, []);

  const mainProfile: DataProfile | null = isOccupiedOwnTable
    ? (directProfileQuery.data ?? null)
    : (proposalQuery.data?.profile ?? null);

  return {
    proposal: isOccupiedOwnTable ? null : (proposalQuery.data ?? null),
    proposalLoading: activeStatsQuery.isFetching,
    proposalError,
    retryProposal,
    mainProfile,
    reviewLoading: mainTableReviewQuery.isFetching,
    reviewError,
    retryReview,
    extensionReviewErrors,
    retryExtensionReview,
    loadTablePickerProfile,
  };
}
