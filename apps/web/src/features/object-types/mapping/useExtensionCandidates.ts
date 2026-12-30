// 扩展表候选分页检索与按需样本匹配预览 Hook：仅展开面板时查询，主表主键变化或关闭向导时自动取消过时预览请求。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import {
  buildExtensionCandidatesQueryKey,
  buildExtensionPreviewQueryKey,
  type ColumnBinding,
  type DataTableDetail,
  type ExtensionMatch,
  type ExtensionPage,
  listExtensionCandidates,
  previewExtensionMatch,
  type SourceColumn,
} from '../../../shared/api/definitions';
import {
  isAbortOrStaleError,
  type ParsedProblem,
  type QueryKeyScope,
} from '../../../shared/api/requests';
import { extractSaveProblem } from '../model/saveEngine';
import { buildColumnBindingFromSource } from './mappingModel';

export interface ExtensionPreviewEntry {
  readonly status: 'idle' | 'loading' | 'loaded' | 'error';
  readonly match: ExtensionMatch | null;
  readonly error: ParsedProblem | null;
}

export interface MainPrimaryKeyTarget {
  readonly binding: ColumnBinding;
  readonly baseType: 'string' | 'integer';
}

export interface UseExtensionCandidatesOptions {
  readonly open: boolean;
  readonly domainId: string;
  readonly queryScope: QueryKeyScope;
  readonly mainTableDetail: DataTableDetail | null;
  readonly mainPrimaryKey: MainPrimaryKeyTarget | null;
  readonly initialPanelOpen: boolean;
  readonly resetToken: string;
}

export interface UseExtensionCandidatesResult {
  readonly extensionsPanelOpen: boolean;
  readonly setExtensionsPanelOpen: (open: boolean) => void;
  readonly canQueryExtensions: boolean;
  readonly extSearchInput: string;
  readonly setExtSearchInput: (value: string) => void;
  readonly extCandidates: readonly DataTableDetail[];
  readonly extLoading: boolean;
  readonly extError: ParsedProblem | null;
  readonly extPageIndex: number;
  readonly extHasNextPage: boolean;
  readonly extHasPrevPage: boolean;
  readonly goToNextExtPage: () => void;
  readonly goToPrevExtPage: () => void;
  readonly retryExtCandidates: () => void;
  readonly extensionPreviews: Readonly<Record<string, ExtensionPreviewEntry>>;
  readonly previewExtensionKey: (extDetail: DataTableDetail, keyColumn: SourceColumn) => void;
}

const EXT_SEARCH_DEBOUNCE_MS = 260;
const EXT_PAGE_SIZE = 10;

export function buildExtensionPreviewMapKey(extensionTableId: string, columnName: string): string {
  return `${extensionTableId}::${columnName}`;
}

/** 管理高级扩展表候选表的防抖搜索、游标分页与按需样本内匹配预览。 */
export function useExtensionCandidates({
  open,
  domainId,
  queryScope,
  mainTableDetail,
  mainPrimaryKey,
  initialPanelOpen,
  resetToken,
}: UseExtensionCandidatesOptions): UseExtensionCandidatesResult {
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();

  const [extensionsPanelOpen, setExtensionsPanelOpen] = useState(initialPanelOpen);
  const [extSearchInput, setExtSearchInput] = useState('');
  const [extAppliedSearch, setExtAppliedSearch] = useState('');
  const [extCursorStack, setExtCursorStack] = useState<Array<string | undefined>>([undefined]);
  const [extPageIndex, setExtPageIndex] = useState(0);
  const [extensionPreviews, setExtensionPreviews] = useState<Record<string, ExtensionPreviewEntry>>(
    {},
  );
  const previewControllersRef = useRef<Map<string, AbortController>>(new Map());
  const prevResetTokenRef = useRef(resetToken);

  // 向导身份或目标重置时清空筛选与缓存预览
  useEffect(() => {
    if (prevResetTokenRef.current === resetToken) {
      return;
    }
    prevResetTokenRef.current = resetToken;
    setExtensionsPanelOpen(initialPanelOpen);
    setExtSearchInput('');
    setExtAppliedSearch('');
    setExtCursorStack([undefined]);
    setExtPageIndex(0);
    setExtensionPreviews({});
  }, [initialPanelOpen, resetToken]);

  // 卸载或关闭向导时中止全部在途样本匹配预览请求
  useEffect(() => {
    const controllers = previewControllersRef.current;
    if (!open) {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
    }
    return () => {
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
    };
  }, [open]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const normalized = extSearchInput.trim();
      setExtAppliedSearch((prev) => {
        if (prev !== normalized) {
          setExtCursorStack([undefined]);
          setExtPageIndex(0);
        }
        return normalized;
      });
    }, EXT_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [extSearchInput]);

  const mainKeySignature = mainPrimaryKey
    ? `${mainTableDetail?.table.id ?? ''}:${mainTableDetail?.table.revision ?? 0}:${mainPrimaryKey.binding.fieldId ?? ''}:${mainPrimaryKey.binding.name}:${mainPrimaryKey.binding.nativeType}`
    : '';
  const mainKeySignatureRef = useRef(mainKeySignature);
  mainKeySignatureRef.current = mainKeySignature;

  useEffect(() => {
    const controllers = previewControllersRef.current;
    for (const controller of controllers.values()) {
      controller.abort();
    }
    controllers.clear();
    setExtCursorStack([undefined]);
    setExtPageIndex(0);
    setExtensionPreviews({});
  }, [mainKeySignature]);

  const activeExtCursor = extCursorStack[extPageIndex];
  const canQueryExtensions = Boolean(open && domainId && mainTableDetail && mainPrimaryKey);

  const extensionCandidatesQuery = useQuery<ExtensionPage>({
    queryKey: buildExtensionCandidatesQueryKey(queryScope, {
      domainId: domainId || '__none__',
      main: mainPrimaryKey?.binding ?? {
        kind: 'column',
        tableId: '__none__',
        name: '__none__',
        nativeType: '',
      },
      revision: mainTableDetail?.table.revision ?? 0,
      q: extAppliedSearch || undefined,
      cursor: activeExtCursor,
      pageSize: EXT_PAGE_SIZE,
    }),
    queryFn: ({ signal }) => {
      if (!mainPrimaryKey || !mainTableDetail) {
        return Promise.resolve({ items: [] });
      }
      return listExtensionCandidates(
        requestClient,
        {
          domainId,
          main: mainPrimaryKey.binding,
          revision: mainTableDetail.table.revision,
          q: extAppliedSearch || undefined,
          cursor: activeExtCursor,
          pageSize: EXT_PAGE_SIZE,
        },
        signal,
      );
    },
    enabled: Boolean(canQueryExtensions && extensionsPanelOpen),
    staleTime: 15_000,
  });

  const previewExtensionKey = useCallback(
    (extDetail: DataTableDetail, keyColumn: SourceColumn) => {
      if (!mainTableDetail || !mainPrimaryKey || !domainId) {
        return;
      }
      const mapKey = buildExtensionPreviewMapKey(extDetail.table.id, keyColumn.name);
      previewControllersRef.current.get(mapKey)?.abort();

      const controller = new AbortController();
      previewControllersRef.current.set(mapKey, controller);

      const extensionBinding = buildColumnBindingFromSource(extDetail.table.id, keyColumn);
      const matchReq = {
        domainId,
        main: mainPrimaryKey.binding,
        revision: mainTableDetail.table.revision,
        extension: extensionBinding,
        extensionRevision: extDetail.table.revision,
      };
      const cacheKey = buildExtensionPreviewQueryKey(queryScope, matchReq);
      const cached = queryClient.getQueryData<ExtensionMatch>(cacheKey);
      if (cached) {
        setExtensionPreviews((prev) => ({
          ...prev,
          [mapKey]: { status: 'loaded', match: cached, error: null },
        }));
        return;
      }

      const expectedSignature = mainKeySignatureRef.current;

      setExtensionPreviews((prev) => ({
        ...prev,
        [mapKey]: {
          status: 'loading',
          match: prev[mapKey]?.match ?? null,
          error: null,
        },
      }));

      void previewExtensionMatch(requestClient, matchReq, controller.signal)
        .then((match) => {
          if (controller.signal.aborted || expectedSignature !== mainKeySignatureRef.current) {
            return;
          }
          queryClient.setQueryData(cacheKey, match);
          setExtensionPreviews((prev) => ({
            ...prev,
            [mapKey]: { status: 'loaded', match, error: null },
          }));
        })
        .catch((error: unknown) => {
          if (
            controller.signal.aborted ||
            isAbortOrStaleError(error) ||
            expectedSignature !== mainKeySignatureRef.current
          ) {
            return;
          }
          setExtensionPreviews((prev) => ({
            ...prev,
            [mapKey]: {
              status: 'error',
              match: prev[mapKey]?.match ?? null,
              error: extractSaveProblem(error, '抽样匹配预览失败'),
            },
          }));
        })
        .finally(() => {
          if (previewControllersRef.current.get(mapKey) === controller) {
            previewControllersRef.current.delete(mapKey);
          }
        });
    },
    [domainId, mainPrimaryKey, mainTableDetail, queryClient, queryScope, requestClient],
  );

  const goToNextExtPage = useCallback(() => {
    const nextCursor = extensionCandidatesQuery.data?.next;
    if (!nextCursor) {
      return;
    }
    setExtCursorStack((prev) => {
      const copy = prev.slice(0, extPageIndex + 1);
      copy.push(nextCursor);
      return copy;
    });
    setExtPageIndex((prev) => prev + 1);
  }, [extPageIndex, extensionCandidatesQuery.data?.next]);

  const goToPrevExtPage = useCallback(() => {
    setExtPageIndex((prev) => Math.max(0, prev - 1));
  }, []);

  const extError = useMemo(
    () =>
      extensionCandidatesQuery.isError && !isAbortOrStaleError(extensionCandidatesQuery.error)
        ? extractSaveProblem(extensionCandidatesQuery.error, '查询扩展表候选失败')
        : null,
    [extensionCandidatesQuery.error, extensionCandidatesQuery.isError],
  );

  const retryExtCandidates = useCallback(() => {
    void extensionCandidatesQuery.refetch();
  }, [extensionCandidatesQuery]);

  return {
    extensionsPanelOpen,
    setExtensionsPanelOpen,
    canQueryExtensions,
    extSearchInput,
    setExtSearchInput,
    extCandidates: extensionCandidatesQuery.data?.items ?? [],
    extLoading: extensionCandidatesQuery.isFetching,
    extError,
    extPageIndex,
    extHasNextPage: Boolean(extensionCandidatesQuery.data?.next),
    extHasPrevPage: extPageIndex > 0,
    goToNextExtPage,
    goToPrevExtPage,
    retryExtCandidates,
    extensionPreviews,
    previewExtensionKey,
  };
}
