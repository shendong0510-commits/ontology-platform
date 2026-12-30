// 详情页关联对象发现与有限并发预取 Hook：按指定发布发现可见关系方向，并按最多 6 条分页拉取各组关联对象与真实计数。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type ObjectKey,
  type ObjectResult,
  queryObjects,
} from '../../../shared/api/objects';
import { isAbortOrStaleError, type RequestClient } from '../../../shared/api/requests';
import {
  type ClassifiedReadError,
  classifyReadError,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
} from '../model/exploreQuery';
import {
  type CatalogLinkDirection,
  discoverObjectRelationsFromCatalog,
  LINKED_PREVIEW_PAGE_SIZE,
  MAX_LINK_QUERY_CONCURRENCY,
} from '../model/exploreRelations';

export interface RelationPreviewGroup {
  readonly direction: CatalogLinkDirection;
  readonly targetMeta: ResolvedObjectTypeMeta;
  readonly status: 'loading' | 'ready' | 'error';
  readonly result: ObjectResult | null;
  readonly error: ClassifiedReadError | null;
}

export interface UseObjectRelationsOptions {
  readonly enabled: boolean;
  readonly ontology: string;
  readonly release: number | undefined;
  readonly dataSnapshot: string | undefined;
  readonly startTypeApiName: string | null;
  readonly startKey: ObjectKey | null;
  readonly scopeKey: string;
  readonly requestClient: RequestClient;
}

export interface UseObjectRelationsResult {
  readonly status: 'idle' | 'discovering' | 'ready' | 'error';
  readonly discoveryError: ClassifiedReadError | null;
  readonly groups: readonly RelationPreviewGroup[];
  readonly retryDiscovery: () => void;
  readonly retryGroup: (directionId: string, useLatest?: boolean) => void;
}

/** 对当前选中对象异步发现可见关系并有限并发预取最多 6 条关联对象，切对象或切域立即中止并丢弃过时响应。 */
export function useObjectRelations({
  enabled,
  ontology,
  release,
  dataSnapshot,
  startTypeApiName,
  startKey,
  scopeKey,
  requestClient,
}: UseObjectRelationsOptions): UseObjectRelationsResult {
  const [status, setStatus] = useState<'idle' | 'discovering' | 'ready' | 'error'>('idle');
  const [discoveryError, setDiscoveryError] = useState<ClassifiedReadError | null>(null);
  const [groups, setGroups] = useState<RelationPreviewGroup[]>([]);
  const [reloadTick, setReloadTick] = useState(0);

  const mainAbortRef = useRef<AbortController | null>(null);
  const mainSeqRef = useRef(0);
  const groupAbortMapRef = useRef<Map<string, AbortController>>(new Map<string, AbortController>());
  const groupsRef = useRef<RelationPreviewGroup[]>([]);
  groupsRef.current = groups;

  const abortAll = useCallback(() => {
    mainAbortRef.current?.abort();
    mainAbortRef.current = null;
    for (const controller of groupAbortMapRef.current.values()) {
      controller.abort();
    }
    groupAbortMapRef.current.clear();
  }, []);

  useEffect(() => abortAll, [abortAll]);

  const startKeyString = startKey !== null ? objectKeyToString(startKey) : '';

  useEffect(() => {
    abortAll();
    const mySeq = ++mainSeqRef.current;

    if (!enabled || !ontology || !startTypeApiName || startKey === null) {
      setStatus('idle');
      setDiscoveryError(null);
      setGroups([]);
      return;
    }

    const controller = new AbortController();
    mainAbortRef.current = controller;

    setStatus('discovering');
    setDiscoveryError(null);
    setGroups([]);

    const run = async (): Promise<void> => {
      try {
        const discovered = await discoverObjectRelationsFromCatalog(
          requestClient,
          ontology,
          release,
          startTypeApiName,
          controller.signal,
        );
        if (controller.signal.aborted || mySeq !== mainSeqRef.current) {
          return;
        }
        if (discovered.length === 0) {
          setGroups([]);
          setStatus('ready');
          return;
        }

        setGroups(
          discovered.map((item) => ({
            direction: item.direction,
            targetMeta: item.targetMeta,
            status: 'loading',
            result: null,
            error: null,
          })),
        );
        setStatus('ready');

        let cursorIndex = 0;
        const workerCount = Math.min(MAX_LINK_QUERY_CONCURRENCY, discovered.length);

        const worker = async (): Promise<void> => {
          while (!controller.signal.aborted && mySeq === mainSeqRef.current) {
            const idx = cursorIndex;
            cursorIndex += 1;
            if (idx >= discovered.length) {
              return;
            }
            const item = discovered[idx];
            try {
              const res = await queryObjects(
                requestClient,
                {
                  ontology,
                  ...(release !== undefined ? { release } : {}),
                  ...(dataSnapshot ? { dataSnapshot } : {}),
                  objectSet: {
                    objectType: startTypeApiName,
                    keys: [startKey],
                    searchAround: { link: item.direction.endApiName },
                  },
                  count: true,
                  pageSize: LINKED_PREVIEW_PAGE_SIZE,
                },
                controller.signal,
              );
              if (controller.signal.aborted || mySeq !== mainSeqRef.current) {
                return;
              }
              setGroups((prev) =>
                prev.map((group) =>
                  group.direction.id === item.direction.id
                    ? { ...group, status: 'ready', result: res, error: null }
                    : group,
                ),
              );
            } catch (err: unknown) {
              if (
                controller.signal.aborted ||
                mySeq !== mainSeqRef.current ||
                isAbortOrStaleError(err)
              ) {
                return;
              }
              const classified = classifyReadError(err);
              setGroups((prev) =>
                prev.map((group) =>
                  group.direction.id === item.direction.id
                    ? { ...group, status: 'error', result: null, error: classified }
                    : group,
                ),
              );
            }
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          mySeq !== mainSeqRef.current ||
          isAbortOrStaleError(err)
        ) {
          return;
        }
        setGroups([]);
        setDiscoveryError(classifyReadError(err));
        setStatus('error');
      }
    };

    void run();
  }, [
    abortAll,
    dataSnapshot,
    enabled,
    ontology,
    release,
    reloadTick,
    requestClient,
    scopeKey,
    startKey,
    startKeyString,
    startTypeApiName,
  ]);

  const retryDiscovery = useCallback(() => {
    setReloadTick((tick) => tick + 1);
  }, []);

  const retryGroup = useCallback(
    (directionId: string, useLatest = false) => {
      if (!ontology || !startTypeApiName || startKey === null) {
        return;
      }
      const targetGroup = groupsRef.current.find((group) => group.direction.id === directionId);
      if (!targetGroup) {
        return;
      }

      groupAbortMapRef.current.get(directionId)?.abort();
      const controller = new AbortController();
      groupAbortMapRef.current.set(directionId, controller);
      const activeSeq = mainSeqRef.current;

      setGroups((prev) =>
        prev.map((group) =>
          group.direction.id === directionId
            ? { ...group, status: 'loading', error: null }
            : group,
        ),
      );

      void (async () => {
        try {
          const res = await queryObjects(
            requestClient,
            {
              ontology,
              ...(!useLatest && release !== undefined ? { release } : {}),
              ...(!useLatest && dataSnapshot ? { dataSnapshot } : {}),
              objectSet: {
                objectType: startTypeApiName,
                keys: [startKey],
                searchAround: { link: targetGroup.direction.endApiName },
              },
              count: true,
              pageSize: LINKED_PREVIEW_PAGE_SIZE,
            },
            controller.signal,
          );
          if (controller.signal.aborted || activeSeq !== mainSeqRef.current) {
            return;
          }
          setGroups((prev) =>
            prev.map((group) =>
              group.direction.id === directionId
                ? { ...group, status: 'ready', result: res, error: null }
                : group,
            ),
          );
        } catch (err: unknown) {
          if (
            controller.signal.aborted ||
            activeSeq !== mainSeqRef.current ||
            isAbortOrStaleError(err)
          ) {
            return;
          }
          const classified = classifyReadError(err);
          setGroups((prev) =>
            prev.map((group) =>
              group.direction.id === directionId
                ? { ...group, status: 'error', result: null, error: classified }
                : group,
            ),
          );
        } finally {
          if (groupAbortMapRef.current.get(directionId) === controller) {
            groupAbortMapRef.current.delete(directionId);
          }
        }
      })();
    },
    [dataSnapshot, ontology, release, requestClient, startKey, startTypeApiName],
  );

  return {
    status,
    discoveryError,
    groups,
    retryDiscovery,
    retryGroup,
  };
}
