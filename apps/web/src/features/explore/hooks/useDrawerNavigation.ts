// 详情抽屉多步导航栈 Hook：管理主表对象详情、关联目标对象钻取与关联明细/统计视图的入栈、返回与在途请求中止。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type ObjectItem,
  type ObjectKey,
  type ObjectOrder,
  type ObjectQuery,
  type ObjectResult,
  queryObjects,
  type WithheldColumn,
} from '../../../shared/api/objects';
import { isAbortOrStaleError, type RequestClient } from '../../../shared/api/requests';
import type { DetailDrawerState } from '../components/ObjectDetailDrawer';
import {
  classifyReadError,
  type ExploreFilterClause,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
} from '../model/exploreQuery';
import {
  type AggregateMetricDraft,
  type CatalogLinkDirection,
  createDefaultMetricDraft,
} from '../model/exploreRelations';

export interface ObjectDrawerFrame {
  readonly id: string;
  readonly kind: 'object';
  readonly meta: ResolvedObjectTypeMeta;
  readonly state: Exclude<DetailDrawerState, { status: 'closed' }>;
  readonly isRoot: boolean;
}

export interface RelationPageEntry {
  readonly baseRequest: ObjectQuery;
  readonly cursor: string | undefined;
}

export interface SavedRelationListSnapshot {
  readonly listResult: ObjectResult;
  readonly displayTotal: number | undefined;
  readonly pageStack: readonly RelationPageEntry[];
  readonly pageIndex: number;
  readonly lastClickedKey: string | null;
}

export interface RelationDrawerFrame {
  readonly id: string;
  readonly kind: 'relation';
  readonly sourceMeta: ResolvedObjectTypeMeta;
  readonly sourceKey: ObjectKey;
  readonly sourceTitle: string;
  readonly direction: CatalogLinkDirection;
  readonly targetMeta: ResolvedObjectTypeMeta;
  readonly release: number;
  readonly dataSnapshot: string;
  /** 从预览查询透传的初始 withheld 列表，确保进入关联视图首帧即按授权裁剪候选项。 */
  readonly initialWithheld: readonly WithheldColumn[];
  readonly viewMode: 'list' | 'aggregate';
  readonly savedFilters: readonly ExploreFilterClause[];
  readonly savedOrderBy: readonly ObjectOrder[];
  readonly savedScrollTop: number;
  /** 同会话、同权限、同条件与清单下保留的原页数据、游标栈与焦点键，切身份/撤权/失败时清空。 */
  readonly savedListSnapshot: SavedRelationListSnapshot | null;
  readonly savedAggGroupBy: readonly string[];
  readonly savedAggMetrics: readonly AggregateMetricDraft[];
}

export type DrawerFrame = ObjectDrawerFrame | RelationDrawerFrame;

export type RelationFramePatch = Partial<
  Pick<
    RelationDrawerFrame,
    | 'release'
    | 'dataSnapshot'
    | 'viewMode'
    | 'savedFilters'
    | 'savedOrderBy'
    | 'savedScrollTop'
    | 'savedListSnapshot'
    | 'savedAggGroupBy'
    | 'savedAggMetrics'
  >
>;

export interface UseDrawerNavigationOptions {
  readonly ontology: string;
  readonly scopeKey: string;
  readonly requestClient: RequestClient;
}

export interface UseDrawerNavigationResult {
  readonly stack: readonly DrawerFrame[];
  readonly topFrame: DrawerFrame | null;
  readonly previousFrameLabel: string | null;
  readonly rootSelectedKey: string | null;
  readonly openRootFromTableRow: (
    meta: ResolvedObjectTypeMeta,
    item: ObjectItem,
    result: ObjectResult,
  ) => void;
  readonly openRootByKey: (
    meta: ResolvedObjectTypeMeta,
    params: {
      readonly objectKey: ObjectKey;
      readonly fallbackTitle: string;
      readonly release?: number;
      readonly dataSnapshot?: string;
    },
  ) => void;
  readonly pushLinkedObjectByKey: (
    targetMeta: ResolvedObjectTypeMeta,
    params: {
      readonly objectKey: ObjectKey;
      readonly fallbackTitle: string;
      readonly release?: number;
      readonly dataSnapshot?: string;
    },
  ) => void;
  readonly pushRelationFrame: (params: {
    readonly sourceMeta: ResolvedObjectTypeMeta;
    readonly sourceKey: ObjectKey;
    readonly sourceTitle: string;
    readonly direction: CatalogLinkDirection;
    readonly targetMeta: ResolvedObjectTypeMeta;
    readonly release: number;
    readonly dataSnapshot: string;
    readonly initialWithheld: readonly WithheldColumn[];
  }) => void;
  readonly updateRelationFrame: (frameId: string, patch: RelationFramePatch) => void;
  readonly retryObjectFrameFresh: (
    frameId: string,
    meta: ResolvedObjectTypeMeta,
    objectKey: ObjectKey,
    fallbackTitle: string,
  ) => void;
  readonly popFrame: () => void;
  readonly closeDrawer: () => void;
}

function describeFrameShort(frame: DrawerFrame): string {
  if (frame.kind === 'relation') {
    return frame.direction.endName;
  }
  if (frame.state.status === 'ready') {
    return frame.state.item.title || frame.state.key;
  }
  return frame.state.title || frame.state.key;
}

/** 管理右侧抽屉栈，保证钻取关联对象、查看全部与按需统计时底层主表上下文不受破坏。 */
export function useDrawerNavigation({
  ontology,
  scopeKey,
  requestClient,
}: UseDrawerNavigationOptions): UseDrawerNavigationResult {
  const [stackState, setStackState] = useState<{
    readonly scopeKey: string;
    readonly frames: DrawerFrame[];
  }>({ scopeKey, frames: [] });

  const fetchAbortRef = useRef<AbortController | null>(null);
  const fetchSeqRef = useRef(0);
  const frameCounterRef = useRef(0);

  const abortObjectFetch = useCallback(() => {
    fetchAbortRef.current?.abort();
    fetchAbortRef.current = null;
    fetchSeqRef.current += 1;
  }, []);

  useEffect(() => abortObjectFetch, [abortObjectFetch]);

  useEffect(() => {
    abortObjectFetch();
    setStackState({ scopeKey, frames: [] });
  }, [abortObjectFetch, scopeKey]);

  const stack = stackState.scopeKey === scopeKey ? stackState.frames : [];

  const nextFrameId = useCallback((prefix: string): string => {
    frameCounterRef.current += 1;
    return `${prefix}-${frameCounterRef.current}`;
  }, []);

  const executeObjectFetch = useCallback(
    async (
      frameId: string,
      meta: ResolvedObjectTypeMeta,
      params: {
        readonly objectKey: ObjectKey;
        readonly fallbackTitle: string;
        readonly release?: number;
        readonly dataSnapshot?: string;
      },
    ) => {
      if (!ontology) {
        return;
      }
      abortObjectFetch();
      const controller = new AbortController();
      fetchAbortRef.current = controller;
      const mySeq = ++fetchSeqRef.current;

      const keyStr = objectKeyToString(params.objectKey);
      const displayTitle = params.fallbackTitle || keyStr;

      const patchFrameState = (
        nextState: Exclude<DetailDrawerState, { status: 'closed' }>,
      ): void => {
        setStackState((prev) => {
          if (prev.scopeKey !== scopeKey) {
            return prev;
          }
          return {
            scopeKey,
            frames: prev.frames.map((frame) =>
              frame.id === frameId && frame.kind === 'object'
                ? { ...frame, state: nextState }
                : frame,
            ),
          };
        });
      };

      try {
        const res = await queryObjects(
          requestClient,
          {
            ontology,
            ...(params.release !== undefined ? { release: params.release } : {}),
            ...(params.dataSnapshot ? { dataSnapshot: params.dataSnapshot } : {}),
            objectSet: {
              objectType: meta.apiName,
              keys: [params.objectKey],
            },
            pageSize: 1,
          },
          controller.signal,
        );
        if (controller.signal.aborted || mySeq !== fetchSeqRef.current) {
          return;
        }
        const matchedItem = res.items[0];
        if (matchedItem) {
          patchFrameState({
            status: 'ready',
            key: objectKeyToString(matchedItem.key),
            originalKey: matchedItem.key,
            item: matchedItem,
            result: res,
          });
          return;
        }
        const missing = res.missingKeys[0] ?? {
          key: params.objectKey,
          reason: 'unresolved' as const,
        };
        patchFrameState({
          status: 'missing',
          key: keyStr,
          originalKey: params.objectKey,
          title: displayTitle,
          missing,
          result: res,
        });
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          mySeq !== fetchSeqRef.current ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        const classified = classifyReadError(err);
        const shouldInvalidateCachedLists =
          classified.kind === 'forbidden' ||
          classified.kind === 'not_found' ||
          classified.kind === 'snapshot_expired' ||
          classified.kind === 'data_unavailable';
        if (shouldInvalidateCachedLists) {
          setStackState((prev) => {
            if (prev.scopeKey !== scopeKey) {
              return prev;
            }
            return {
              scopeKey,
              frames: prev.frames.map((frame) => {
                if (frame.id === frameId && frame.kind === 'object') {
                  return {
                    ...frame,
                    state: {
                      status: 'error',
                      key: keyStr,
                      originalKey: params.objectKey,
                      title: displayTitle,
                      error: classified,
                      canFreshRequery:
                        classified.retryable ||
                        classified.kind === 'snapshot_expired' ||
                        classified.kind === 'data_unavailable' ||
                        classified.kind === 'data_not_ready',
                    },
                  };
                }
                if (frame.kind === 'relation' && frame.savedListSnapshot !== null) {
                  return { ...frame, savedListSnapshot: null };
                }
                return frame;
              }),
            };
          });
          return;
        }
        patchFrameState({
          status: 'error',
          key: keyStr,
          originalKey: params.objectKey,
          title: displayTitle,
          error: classified,
          canFreshRequery:
            classified.retryable ||
            classified.kind === 'data_not_ready',
        });
      }
    },
    [abortObjectFetch, ontology, requestClient, scopeKey],
  );

  const openRootFromTableRow = useCallback(
    (meta: ResolvedObjectTypeMeta, item: ObjectItem, result: ObjectResult) => {
      abortObjectFetch();
      const frame: ObjectDrawerFrame = {
        id: nextFrameId('obj'),
        kind: 'object',
        meta,
        isRoot: true,
        state: {
          status: 'ready',
          key: objectKeyToString(item.key),
          originalKey: item.key,
          item,
          result,
        },
      };
      setStackState({ scopeKey, frames: [frame] });
    },
    [abortObjectFetch, nextFrameId, scopeKey],
  );

  const openRootByKey = useCallback(
    (
      meta: ResolvedObjectTypeMeta,
      params: {
        readonly objectKey: ObjectKey;
        readonly fallbackTitle: string;
        readonly release?: number;
        readonly dataSnapshot?: string;
      },
    ) => {
      const frameId = nextFrameId('obj');
      const keyStr = objectKeyToString(params.objectKey);
      const loadingFrame: ObjectDrawerFrame = {
        id: frameId,
        kind: 'object',
        meta,
        isRoot: true,
        state: {
          status: 'loading',
          key: keyStr,
          originalKey: params.objectKey,
          title: params.fallbackTitle || keyStr,
        },
      };
      setStackState({ scopeKey, frames: [loadingFrame] });
      void executeObjectFetch(frameId, meta, params);
    },
    [executeObjectFetch, nextFrameId, scopeKey],
  );

  const pushLinkedObjectByKey = useCallback(
    (
      targetMeta: ResolvedObjectTypeMeta,
      params: {
        readonly objectKey: ObjectKey;
        readonly fallbackTitle: string;
        readonly release?: number;
        readonly dataSnapshot?: string;
      },
    ) => {
      const frameId = nextFrameId('obj');
      const keyStr = objectKeyToString(params.objectKey);
      const loadingFrame: ObjectDrawerFrame = {
        id: frameId,
        kind: 'object',
        meta: targetMeta,
        isRoot: false,
        state: {
          status: 'loading',
          key: keyStr,
          originalKey: params.objectKey,
          title: params.fallbackTitle || keyStr,
        },
      };
      setStackState((prev) => ({
        scopeKey,
        frames: [...(prev.scopeKey === scopeKey ? prev.frames : []), loadingFrame],
      }));
      void executeObjectFetch(frameId, targetMeta, params);
    },
    [executeObjectFetch, nextFrameId, scopeKey],
  );

  const pushRelationFrame = useCallback(
    (params: {
      readonly sourceMeta: ResolvedObjectTypeMeta;
      readonly sourceKey: ObjectKey;
      readonly sourceTitle: string;
      readonly direction: CatalogLinkDirection;
      readonly targetMeta: ResolvedObjectTypeMeta;
      readonly release: number;
      readonly dataSnapshot: string;
      readonly initialWithheld: readonly WithheldColumn[];
    }) => {
      abortObjectFetch();
      const frame: RelationDrawerFrame = {
        id: nextFrameId('rel'),
        kind: 'relation',
        sourceMeta: params.sourceMeta,
        sourceKey: params.sourceKey,
        sourceTitle: params.sourceTitle,
        direction: params.direction,
        targetMeta: params.targetMeta,
        release: params.release,
        dataSnapshot: params.dataSnapshot,
        initialWithheld: params.initialWithheld,
        viewMode: 'list',
        savedFilters: [],
        savedOrderBy: [],
        savedScrollTop: 0,
        savedListSnapshot: null,
        savedAggGroupBy: [],
        savedAggMetrics: [createDefaultMetricDraft('m-1')],
      };
      setStackState((prev) => ({
        scopeKey,
        frames: [...(prev.scopeKey === scopeKey ? prev.frames : []), frame],
      }));
    },
    [abortObjectFetch, nextFrameId, scopeKey],
  );

  const updateRelationFrame = useCallback(
    (frameId: string, patch: RelationFramePatch) => {
      setStackState((prev) => {
        if (prev.scopeKey !== scopeKey) {
          return prev;
        }
        return {
          scopeKey,
          frames: prev.frames.map((frame) =>
            frame.id === frameId && frame.kind === 'relation'
              ? { ...frame, ...patch }
              : frame,
          ),
        };
      });
    },
    [scopeKey],
  );

  const retryObjectFrameFresh = useCallback(
    (
      frameId: string,
      meta: ResolvedObjectTypeMeta,
      objectKey: ObjectKey,
      fallbackTitle: string,
    ) => {
      const keyStr = objectKeyToString(objectKey);
      setStackState((prev) => {
        if (prev.scopeKey !== scopeKey) {
          return prev;
        }
        return {
          scopeKey,
          frames: prev.frames.map((frame) =>
            frame.id === frameId && frame.kind === 'object'
              ? {
                  ...frame,
                  state: {
                    status: 'loading',
                    key: keyStr,
                    originalKey: objectKey,
                    title: fallbackTitle || keyStr,
                  },
                }
              : frame,
          ),
        };
      });
      void executeObjectFetch(frameId, meta, {
        objectKey,
        fallbackTitle,
      });
    },
    [executeObjectFetch, scopeKey],
  );

  const popFrame = useCallback(() => {
    abortObjectFetch();
    setStackState((prev) => {
      if (prev.scopeKey !== scopeKey || prev.frames.length <= 1) {
        return { scopeKey, frames: [] };
      }
      return {
        scopeKey,
        frames: prev.frames.slice(0, prev.frames.length - 1),
      };
    });
  }, [abortObjectFetch, scopeKey]);

  const closeDrawer = useCallback(() => {
    abortObjectFetch();
    setStackState({ scopeKey, frames: [] });
  }, [abortObjectFetch, scopeKey]);

  const topFrame = stack.length > 0 ? stack[stack.length - 1] : null;
  const previousFrameLabel =
    stack.length >= 2 ? describeFrameShort(stack[stack.length - 2]) : null;
  const rootFrame = stack[0];
  const rootSelectedKey =
    rootFrame && rootFrame.kind === 'object' ? rootFrame.state.key : null;

  return {
    stack,
    topFrame,
    previousFrameLabel,
    rootSelectedKey,
    openRootFromTableRow,
    openRootByKey,
    pushLinkedObjectByKey,
    pushRelationFrame,
    updateRelationFrame,
    retryObjectFrameFresh,
    popFrame,
    closeDrawer,
  };
}
