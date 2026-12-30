// 多对多链接分摊规则权重校验与按需分页/单条回显 Hook：复用 useInfiniteQuery 与受权详情查询，严格按作用域隔离缓存。
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { useRequestClient } from '../../app/session/SessionContext';
import type { DefinitionDetail, PropertyDraft } from '../api/definitions';
import {
  type AttributionBasis,
  type AttributionDetail,
  buildLinkAttributionCandidatesQueryKey,
  buildLinkAttributionDetailQueryKey,
  type DefinitionHit,
  getLinkAttributionRule,
  type LinkCardinality,
} from '../api/links';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
  type QueryKeyScope,
} from '../api/requests';
import { listRules } from '../api/rules';
import type { LinkSourceKind } from './linkModel';

export const UNSET_ATTRIBUTION_VALUE = '__unset__';
const ATTRIBUTION_PAGE_SIZE = 100;

export interface SelectedAttributionState {
  readonly status: 'none' | 'loading' | 'resolved' | 'unavailable' | 'error';
  readonly name: string | null;
  readonly hit: DefinitionHit | null;
  readonly detail: AttributionDetail | null;
  readonly error: ParsedProblem | null;
  readonly retry: () => void;
}

export interface LinkAttributionState {
  readonly eligibleHits: readonly DefinitionHit[];
  readonly candidatesLoading: boolean;
  readonly candidatesError: ParsedProblem | null;
  readonly retryCandidates: () => void;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly loadMore: () => void;
  readonly selected: SelectedAttributionState;
}

export interface UseLinkAttributionOptions {
  readonly open: boolean;
  readonly queryScope: QueryKeyScope;
  readonly domainScope: string | null;
  readonly changeId: string | null;
  readonly cardinality: LinkCardinality;
  readonly sourceKind: LinkSourceKind;
  readonly viaObjectId: string | null;
  readonly viaObjectDetail: DefinitionDetail | null;
  readonly selectedAttributionId: string | null;
  readonly candidatesPanelOpen: boolean;
  readonly confirmVisible: boolean;
}

function toProblem(error: unknown, fallback: string): ParsedProblem {
  if (error instanceof ApiProblemError) {
    return error.problem;
  }
  const base = parseProblem(null);
  return {
    ...base,
    title: fallback,
    detail: error instanceof Error && error.message ? error.message : fallback,
  };
}

/** 判断错误是否为无权查看或目标不存在（401 / 403 / 404）。 */
export function isUnavailableAttributionError(error: unknown): boolean {
  return (
    error instanceof ApiProblemError &&
    (error.problem.status === 401 || error.problem.status === 403 || error.problem.status === 404)
  );
}

/** 格式化分摊规则业务名称，绝不回退为稳定标识 UUID。 */
export function formatAttributionName(item: {
  readonly name?: string;
  readonly apiName?: string;
}): string {
  return item.name?.trim() || item.apiName?.trim() || '未命名分摊规则';
}

/** 格式化分摊依据文案，绝不输出属性稳定标识 UUID。 */
export function formatAttributionBasisLabel(
  basis: AttributionBasis | undefined,
  viaObjectDetail: DefinitionDetail | null,
): string | null {
  if (!basis) {
    return null;
  }
  if (basis === 'even') {
    return '均摊';
  }
  const matched = (viaObjectDetail?.document.properties ?? []).find(
    (prop) => prop.stableId === basis.property,
  );
  const propLabel = matched?.name?.trim() || matched?.apiName?.trim() || '';
  return propLabel ? `按「${propLabel}」` : '按中间对象属性';
}

/** 对齐后端 check_weight：允许省略单位，仅排除逐行单位（fromProperty）与近似浮点原生类型。 */
export function isEligibleViaBasisProperty(prop: PropertyDraft): boolean {
  if (!prop.stableId?.trim()) {
    return false;
  }
  if (prop.baseType !== 'integer' && prop.baseType !== 'decimal') {
    return false;
  }
  if (!prop.aggregatable) {
    return false;
  }
  if (prop.unit && 'fromProperty' in prop.unit && prop.unit.fromProperty !== undefined) {
    return false;
  }
  if (prop.source?.kind === 'column') {
    const native = prop.source.nativeType.trim();
    if (/(?:^|[^a-z])(?:float\d*|double)(?:$|[^a-z])/i.test(native)) {
      return false;
    }
  }
  return true;
}

function isVisibleAttributionHit(hit: DefinitionHit): boolean {
  return (
    hit.kind === 'function' &&
    hit.model === true &&
    hit.category === 'rule' &&
    hit.implementationKind === 'attribution' &&
    Boolean(hit.version?.trim()) &&
    Boolean(hit.basis)
  );
}

/** 筛选当前多对多链接可选的分摊规则：关联表仅均摊，经中间对象支持均摊或当前中间对象合格权重属性。 */
export function isEligibleAttributionHit(
  hit: DefinitionHit,
  params: {
    readonly sourceKind: LinkSourceKind;
    readonly viaObjectId: string | null;
    readonly viaObjectDetail: DefinitionDetail | null;
  },
): boolean {
  if (!isVisibleAttributionHit(hit) || hit.status === 'deprecated' || !hit.basis) {
    return false;
  }
  if (params.sourceKind === 'joinTable') {
    return hit.basis === 'even';
  }
  if (params.sourceKind !== 'via') {
    return false;
  }
  if (hit.basis === 'even') {
    return true;
  }
  if (
    !params.viaObjectId ||
    !params.viaObjectDetail ||
    params.viaObjectDetail.document.stableId !== params.viaObjectId
  ) {
    return false;
  }
  const propertyId = hit.basis.property;
  const matched = (params.viaObjectDetail.document.properties ?? []).find(
    (prop) => prop.stableId === propertyId,
  );
  return Boolean(matched && isEligibleViaBasisProperty(matched));
}

/** 按需分页加载多对多链接候选分摊规则，并在缺项时按稳定标识读取受权详情。 */
export function useLinkAttribution({
  open,
  queryScope,
  domainScope,
  changeId,
  cardinality,
  sourceKind,
  viaObjectId,
  viaObjectDetail,
  selectedAttributionId,
  candidatesPanelOpen,
  confirmVisible,
}: UseLinkAttributionOptions): LinkAttributionState {
  const requestClient = useRequestClient();
  const isManyToMany = cardinality === 'manyToMany';
  const candidatesEnabled = open && isManyToMany && candidatesPanelOpen;
  const selectedId = isManyToMany ? selectedAttributionId?.trim() || null : null;

  const candidatesQuery = useInfiniteQuery({
    queryKey: buildLinkAttributionCandidatesQueryKey(queryScope, changeId, { domainScope }),
    initialPageParam: undefined as string | undefined,
    enabled: candidatesEnabled,
    staleTime: 10_000,
    queryFn: ({ pageParam, signal }) =>
      listRules(
        requestClient,
        {
          change: changeId,
          cursor: pageParam,
          pageSize: ATTRIBUTION_PAGE_SIZE,
        },
        signal,
      ),
    getNextPageParam: (lastPage, allPages) => {
      const next = lastPage.next?.trim();
      if (!next) {
        return undefined;
      }
      return allPages.slice(0, -1).some((page) => page.next?.trim() === next) ? undefined : next;
    },
  });

  const allHits = useMemo<readonly DefinitionHit[]>(() => {
    const pages = candidatesQuery.data?.pages ?? [];
    const seen = new Set<string>();
    const combined: DefinitionHit[] = [];
    for (const page of pages) {
      for (const hit of page.items) {
        if (!seen.has(hit.id)) {
          seen.add(hit.id);
          combined.push(hit);
        }
      }
    }
    return combined;
  }, [candidatesQuery.data?.pages]);

  const eligibleHits = useMemo<readonly DefinitionHit[]>(
    () =>
      allHits.filter((hit) =>
        isEligibleAttributionHit(hit, {
          sourceKind,
          viaObjectId,
          viaObjectDetail,
        }),
      ),
    [allHits, sourceKind, viaObjectDetail, viaObjectId],
  );

  const selectedHit = useMemo<DefinitionHit | null>(() => {
    if (!selectedId) {
      return null;
    }
    const matched = allHits.find((hit) => hit.id === selectedId);
    return matched && isVisibleAttributionHit(matched) ? matched : null;
  }, [allHits, selectedId]);

  const candidatesLoading = candidatesEnabled && candidatesQuery.isPending;
  const needSelectedDetail = Boolean(
    open &&
      isManyToMany &&
      selectedId &&
      !selectedHit &&
      (confirmVisible || (candidatesPanelOpen && !candidatesLoading)),
  );

  const selectedDetailQuery = useQuery({
    queryKey: buildLinkAttributionDetailQueryKey(queryScope, selectedId ?? '__none__', changeId, {
      domainScope,
    }),
    enabled: needSelectedDetail,
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      getLinkAttributionRule(requestClient, selectedId ?? '', {
        change: changeId,
        signal,
      }),
  });

  const {
    refetch: refetchCandidates,
    fetchNextPage,
    isFetchNextPageError,
    isFetchingNextPage,
    hasNextPage,
  } = candidatesQuery;
  const { refetch: refetchSelected } = selectedDetailQuery;

  const loadMore = useCallback(() => {
    if (!candidatesEnabled || !hasNextPage || isFetchingNextPage) {
      return;
    }
    void fetchNextPage();
  }, [candidatesEnabled, fetchNextPage, hasNextPage, isFetchingNextPage]);

  const retryCandidates = useCallback(() => {
    if (isFetchNextPageError) {
      void fetchNextPage();
    } else {
      void refetchCandidates();
    }
  }, [fetchNextPage, isFetchNextPageError, refetchCandidates]);

  const retrySelected = useCallback(() => {
    void refetchSelected();
  }, [refetchSelected]);

  const selected = useMemo<SelectedAttributionState>(() => {
    if (!selectedId) {
      return {
        status: 'none',
        name: null,
        hit: null,
        detail: null,
        error: null,
        retry: retrySelected,
      };
    }
    if (selectedHit) {
      return {
        status: 'resolved',
        name: formatAttributionName(selectedHit),
        hit: selectedHit,
        detail: null,
        error: null,
        retry: retrySelected,
      };
    }
    const detail =
      selectedDetailQuery.data && selectedDetailQuery.data.document.stableId === selectedId
        ? selectedDetailQuery.data
        : null;
    if (detail) {
      return {
        status: 'resolved',
        name: formatAttributionName(detail.document),
        hit: null,
        detail,
        error: null,
        retry: retrySelected,
      };
    }
    if (
      (candidatesPanelOpen && candidatesLoading) ||
      (needSelectedDetail && selectedDetailQuery.isPending)
    ) {
      return {
        status: 'loading',
        name: null,
        hit: null,
        detail: null,
        error: null,
        retry: retrySelected,
      };
    }
    if (selectedDetailQuery.isError && !isAbortOrStaleError(selectedDetailQuery.error)) {
      if (isUnavailableAttributionError(selectedDetailQuery.error)) {
        return {
          status: 'unavailable',
          name: null,
          hit: null,
          detail: null,
          error: null,
          retry: retrySelected,
        };
      }
      return {
        status: 'error',
        name: null,
        hit: null,
        detail: null,
        error: toProblem(selectedDetailQuery.error, '读取已选分摊规则失败'),
        retry: retrySelected,
      };
    }
    if (selectedDetailQuery.isSuccess) {
      return {
        status: 'unavailable',
        name: null,
        hit: null,
        detail: null,
        error: null,
        retry: retrySelected,
      };
    }
    return {
      status: 'loading',
      name: null,
      hit: null,
      detail: null,
      error: null,
      retry: retrySelected,
    };
  }, [
    candidatesLoading,
    candidatesPanelOpen,
    needSelectedDetail,
    retrySelected,
    selectedDetailQuery.data,
    selectedDetailQuery.error,
    selectedDetailQuery.isError,
    selectedDetailQuery.isPending,
    selectedDetailQuery.isSuccess,
    selectedHit,
    selectedId,
  ]);

  const candidatesError =
    candidatesEnabled &&
    (candidatesQuery.isError || isFetchNextPageError) &&
    !isAbortOrStaleError(candidatesQuery.error)
      ? toProblem(
          candidatesQuery.error,
          isFetchNextPageError ? '加载更多分摊规则失败' : '读取分摊规则列表失败',
        )
      : null;

  return {
    eligibleHits,
    candidatesLoading,
    candidatesError,
    retryCandidates,
    hasMore: Boolean(hasNextPage),
    loadingMore: isFetchingNextPage,
    loadMore,
    selected,
  };
}
