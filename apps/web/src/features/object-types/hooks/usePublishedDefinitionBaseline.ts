// 已发布基线查询 Hook：精确区分已发布对象/属性与本单新建草稿，避免将刚落库的新草稿误判为已发布项。
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { useRequestClient, useSessionState } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  buildPublishedDefinitionQueryKey,
  type DefinitionStatus,
  type Deprecation,
  getDefinition,
  type ObjectDraft,
  type PropertyDraft,
} from '../../../shared/api/definitions';
import { ApiProblemError, isAbortOrStaleError } from '../../../shared/api/requests';
import type { EditableObjectDraft } from '../model/draftModel';

export interface PublishedPropertyBaseline {
  readonly stableId: string;
  readonly status: DefinitionStatus;
  readonly deprecation?: Deprecation;
}

export interface PublishedDefinitionBaselineState {
  readonly status: 'ready' | 'loading' | 'error';
  readonly isPublished: boolean;
  readonly publishedStatus: DefinitionStatus | null;
  readonly publishedDeprecation?: Deprecation;
  readonly publishedPropsById: ReadonlyMap<string, PublishedPropertyBaseline>;
  readonly refetch: () => void;
}

interface PublishedBaselineQueryData {
  readonly published: boolean;
  readonly document: ObjectDraft | null;
}

const EMPTY_PUBLISHED_PROPS: ReadonlyMap<string, PublishedPropertyBaseline> = new Map();
const NOOP_REFETCH = (): void => {};

/**
 * 确定当前编辑对象及其各属性在当前已发布版本中的真实状态：
 * - 发布号为 0 或当前会话刚新建（initialDraft.stableId === null）：直接判定未发布，不发请求；
 * - 直接从已发布版打开且尚未产生草稿（initialDraft.itemRevision === null）：直接复用已载入基线，不发请求；
 * - 从已存在草稿打开且当前发布号 >= 1：发一次可中止的 GET /definitions/{id}（不带 change），404 视为未发布新项。
 */
export function usePublishedDefinitionBaseline(
  initialDraft: EditableObjectDraft,
): PublishedDefinitionBaselineState {
  const requestClient = useRequestClient();
  const { currentRelease } = useSessionState();
  const { queryScope } = useWorkspace();

  const stableId = initialDraft.stableId;
  const loadedDirectlyFromPublished = Boolean(stableId && initialDraft.itemRevision === null);
  const needsBaselineFetch = Boolean(
    stableId &&
      initialDraft.itemRevision !== null &&
      currentRelease !== null &&
      currentRelease > 0,
  );

  const queryKey = useMemo(
    () =>
      stableId
        ? buildPublishedDefinitionQueryKey(queryScope, stableId)
        : (['definitions:published-baseline:idle'] as const),
    [queryScope, stableId],
  );

  const query = useQuery<PublishedBaselineQueryData>({
    queryKey,
    enabled: needsBaselineFetch,
    staleTime: 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!stableId) {
        return { published: false, document: null };
      }
      try {
        const record = await getDefinition(requestClient, stableId, { signal });
        return { published: true, document: record.data.document };
      } catch (caught: unknown) {
        if (caught instanceof ApiProblemError && caught.problem.status === 404) {
          return { published: false, document: null };
        }
        throw caught;
      }
    },
  });

  const queryIsPending = query.isPending;
  const queryIsError = query.isError;
  const queryError = query.error;
  const queryData = query.data;
  const queryRefetch = query.refetch;
  const refetch = useCallback(() => {
    void queryRefetch();
  }, [queryRefetch]);

  return useMemo<PublishedDefinitionBaselineState>(() => {
    if (!stableId || currentRelease === 0) {
      return {
        status: 'ready',
        isPublished: false,
        publishedStatus: null,
        publishedDeprecation: undefined,
        publishedPropsById: EMPTY_PUBLISHED_PROPS,
        refetch: NOOP_REFETCH,
      };
    }

    if (loadedDirectlyFromPublished) {
      const propMap = new Map<string, PublishedPropertyBaseline>();
      for (const prop of initialDraft.properties) {
        if (prop.stableId) {
          propMap.set(prop.stableId, {
            stableId: prop.stableId,
            status: prop.status ?? 'trial',
            deprecation: prop.deprecation,
          });
        }
      }
      return {
        status: 'ready',
        isPublished: true,
        publishedStatus: initialDraft.status,
        publishedDeprecation: initialDraft.deprecation,
        publishedPropsById: propMap,
        refetch: NOOP_REFETCH,
      };
    }

    if (!needsBaselineFetch) {
      return {
        status: 'ready',
        isPublished: false,
        publishedStatus: null,
        publishedDeprecation: undefined,
        publishedPropsById: EMPTY_PUBLISHED_PROPS,
        refetch: NOOP_REFETCH,
      };
    }

    if (queryIsPending || (queryError && isAbortOrStaleError(queryError))) {
      return {
        status: 'loading',
        isPublished: false,
        publishedStatus: null,
        publishedDeprecation: undefined,
        publishedPropsById: EMPTY_PUBLISHED_PROPS,
        refetch,
      };
    }

    if (queryIsError) {
      return {
        status: 'error',
        isPublished: false,
        publishedStatus: null,
        publishedDeprecation: undefined,
        publishedPropsById: EMPTY_PUBLISHED_PROPS,
        refetch,
      };
    }

    const doc = queryData?.document ?? null;
    if (!queryData?.published || !doc) {
      return {
        status: 'ready',
        isPublished: false,
        publishedStatus: null,
        publishedDeprecation: undefined,
        publishedPropsById: EMPTY_PUBLISHED_PROPS,
        refetch,
      };
    }

    const propMap = new Map<string, PublishedPropertyBaseline>();
    const rawProps: readonly PropertyDraft[] = doc.properties ?? [];
    for (const prop of rawProps) {
      if (prop.stableId) {
        propMap.set(prop.stableId, {
          stableId: prop.stableId,
          status: prop.status ?? 'trial',
          deprecation: prop.deprecation,
        });
      }
    }

    return {
      status: 'ready',
      isPublished: true,
      publishedStatus: doc.status ?? 'trial',
      publishedDeprecation: doc.deprecation,
      publishedPropsById: propMap,
      refetch,
    };
  }, [
    stableId,
    currentRelease,
    loadedDirectlyFromPublished,
    initialDraft.properties,
    initialDraft.status,
    initialDraft.deprecation,
    needsBaselineFetch,
    queryIsPending,
    queryIsError,
    queryError,
    queryData,
    refetch,
  ]);
}
