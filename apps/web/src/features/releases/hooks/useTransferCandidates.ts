// 改动单转交候选分页查询 Hook：仅调按单 transfer-candidates，按所选域与单修订隔离缓存并由 TanStack Query 自动中止旧请求。
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useActiveChange } from '../../../app/changeContext';
import { useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { shouldIgnoreReadError } from '../../../shared/api/accessApi';
import {
  buildTransferCandidatesQueryKey,
  type Candidate,
  type CandidatePage,
  listTransferCandidates,
} from '../../../shared/api/changes';

export interface UseTransferCandidatesOptions {
  changeId: string;
  revision: number;
  enabled: boolean;
  pageSize?: number;
}

export interface UseTransferCandidatesResult {
  items: readonly Candidate[];
  searchInput: string;
  setSearchInput: (value: string) => void;
  appliedSearch: string;
  isComposing: boolean;
  onCompositionStart: () => void;
  onCompositionEnd: (finalValue: string) => void;
  commitSearchNow: () => void;
  clearSearch: () => void;
  pageIndex: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  goPrevPage: () => void;
  goNextPage: () => void;
  resetPagination: () => void;
  /** 仅在缺少可见邮箱，或同名且邮箱也重复时返回 true，需附加成员标识核对；邮箱已能区分时不暴露内部编号。 */
  needsMemberIdCheck: (candidate: Candidate) => boolean;
  isLoading: boolean;
  isFetching: boolean;
  /** 搜索词待生效或正在加载，此时应屏蔽旧候选误选与确认。 */
  isResultsStale: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
}

const CANDIDATE_SEARCH_DEBOUNCE_MS = 180;

/** 按单分页查询可接手成员；游标绑定改动单与整单修订号，输入法合成期间不发起请求。 */
export function useTransferCandidates({
  changeId,
  revision,
  enabled,
  pageSize = 10,
}: UseTransferCandidatesOptions): UseTransferCandidatesResult {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();

  const [searchInput, setSearchInputState] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [isComposing, setIsComposing] = useState(false);
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([undefined]);
  const [pageIndex, setPageIndex] = useState(0);
  const [seenById, setSeenById] = useState<Record<string, Candidate>>({});

  useEffect(() => {
    if (isComposing) {
      return;
    }
    const trimmed = searchInput.trim();
    if (trimmed === appliedSearch) {
      return;
    }
    const timer = window.setTimeout(() => {
      setAppliedSearch(trimmed);
      setCursorStack([undefined]);
      setPageIndex(0);
    }, CANDIDATE_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [searchInput, appliedSearch, isComposing]);

  const currentCursor = cursorStack[pageIndex];

  const queryParams = useMemo(
    () => ({
      q: appliedSearch || undefined,
      cursor: currentCursor,
      pageSize,
    }),
    [appliedSearch, currentCursor, pageSize],
  );

  const query = useQuery<CandidatePage>({
    queryKey: buildTransferCandidatesQueryKey(
      workspace.queryScope,
      changeId,
      revision,
      queryParams,
      activeChange.domainScope,
    ),
    enabled,
    staleTime: 0,
    queryFn: ({ signal }) =>
      listTransferCandidates(requestClient, changeId, queryParams, signal),
  });

  const { refetch } = query;

  // 记录本轮已见候选，使跨页同名且邮箱重复的候选也能准确识别歧义
  useEffect(() => {
    const pageItems = query.data?.items;
    if (!pageItems || pageItems.length === 0) {
      return;
    }
    setSeenById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const item of pageItems) {
        const existing = next[item.id];
        if (!existing || existing.name !== item.name || existing.email !== item.email) {
          next[item.id] = item;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [query.data?.items]);

  const nameEmailCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const candidate of Object.values(seenById)) {
      const key = `${candidate.name.trim()}::${(candidate.email ?? '').trim().toLowerCase()}`;
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  }, [seenById]);

  const needsMemberIdCheck = useCallback(
    (candidate: Candidate): boolean => {
      const trimmedEmail = candidate.email?.trim() ?? '';
      if (!trimmedEmail) {
        return true;
      }
      const key = `${candidate.name.trim()}::${trimmedEmail.toLowerCase()}`;
      return (nameEmailCountMap.get(key) ?? 0) > 1;
    },
    [nameEmailCountMap],
  );

  const setSearchInput = useCallback((value: string) => {
    setSearchInputState(value);
  }, []);

  const onCompositionStart = useCallback(() => {
    setIsComposing(true);
  }, []);

  const onCompositionEnd = useCallback((finalValue: string) => {
    setIsComposing(false);
    setSearchInputState(finalValue);
  }, []);

  const commitSearchNow = useCallback(() => {
    if (isComposing) {
      return;
    }
    const trimmed = searchInput.trim();
    if (trimmed === appliedSearch && pageIndex === 0) {
      void refetch();
      return;
    }
    setAppliedSearch(trimmed);
    setCursorStack([undefined]);
    setPageIndex(0);
  }, [appliedSearch, isComposing, pageIndex, refetch, searchInput]);

  const clearSearch = useCallback(() => {
    setIsComposing(false);
    setSearchInputState('');
    setAppliedSearch('');
    setCursorStack([undefined]);
    setPageIndex(0);
  }, []);

  const nextCursor = query.data?.next;

  const goNextPage = useCallback(() => {
    if (!nextCursor) {
      return;
    }
    setCursorStack((prev) => {
      const next = prev.slice(0, pageIndex + 1);
      next.push(nextCursor);
      return next;
    });
    setPageIndex((prev) => prev + 1);
  }, [nextCursor, pageIndex]);

  const goPrevPage = useCallback(() => {
    setPageIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const resetPagination = useCallback(() => {
    setCursorStack([undefined]);
    setPageIndex(0);
    setSeenById({});
  }, []);

  const visibleError = query.error && !shouldIgnoreReadError(query.error) ? query.error : null;
  const hasPendingSearch = isComposing || searchInput.trim() !== appliedSearch;
  const isFetching = enabled && query.isFetching;

  return {
    items: query.data?.items ?? [],
    searchInput,
    setSearchInput,
    appliedSearch,
    isComposing,
    onCompositionStart,
    onCompositionEnd,
    commitSearchNow,
    clearSearch,
    pageIndex,
    hasPrevPage: pageIndex > 0,
    hasNextPage: Boolean(nextCursor),
    goPrevPage,
    goNextPage,
    resetPagination,
    needsMemberIdCheck,
    isLoading: enabled && query.isPending,
    isFetching,
    isResultsStale: hasPendingSearch || isFetching,
    error: visibleError,
    refetch,
  };
}
