// 跨所有有权域的可复用建模候选加载 Hook 与共享属性选择弹窗（仅展示 model=true 建模可用项，不限当前域）。
import { useQueries, useQuery } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { resolveDomainName } from '../api/changes';
import { domainColor } from '../domainColor';
import {
  buildReusableDetailQueryKey,
  buildReusableListQueryKey,
  type DefinitionHit,
  type DefinitionHits,
  type DefinitionStatus,
  getReusableDefinition,
  listReusableDefinitions,
  type PropertyBaseType,
  type ReusableDetailRecord,
  type ReusableKind,
  type SharedPropertyDraft,
} from '../api/reusable';
import { ApiProblemError, isAbortOrStaleError, parseProblem } from '../api/requests';
import { Button, Dialog, EmptyState, ErrorNotice, GSearch, Input, StatusDot } from '../ui';
import {
  getModelingReusableDocument,
  isSharedPropertyDraft,
  REUSABLE_BASE_TYPE_LABELS,
} from './reusableModel';
import styles from './ReusableShared.module.css';

interface ExtraPageState {
  readonly fetchedAny: boolean;
  readonly nextCursor: string | null;
}

const INITIAL_PAGE_STATE: ExtraPageState = { fetchedAny: false, nextCursor: null };
const CATALOG_PAGE_SIZE = 100;

export interface UseModelingReusableCatalogResult {
  readonly items: readonly DefinitionHit[];
  readonly isLoading: boolean;
  readonly isFetching: boolean;
  readonly error: unknown;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly loadMore: () => Promise<void>;
  readonly refetch: () => Promise<unknown>;
}

/** 按种类读取全部有权域下可用于建模（model=true）的可复用定义候选，不误限当前域。 */
export function useModelingReusableCatalog(params: {
  kind: ReusableKind;
  changeId: string | null;
  q?: string;
  enabled: boolean;
}): UseModelingReusableCatalogResult {
  const { kind, changeId, q = '', enabled } = params;
  const requestClient = useRequestClient();
  const workspace = useWorkspace();

  const [extraItems, setExtraItems] = useState<DefinitionHit[]>([]);
  const [pageState, setPageState] = useState<ExtraPageState>(INITIAL_PAGE_STATE);
  const [loadingMore, setLoadingMore] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const resetKey = `${workspace.queryScope.memberId}|${workspace.queryScope.authzGeneration}|${workspace.queryScope.release ?? ''}|${changeId ?? 'pub'}|${kind}|${q.trim()}`;
  const activeKeyRef = useRef(resetKey);
  activeKeyRef.current = resetKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setExtraItems([]);
    setPageState(INITIAL_PAGE_STATE);
    setLoadingMore(false);
  }, [resetKey, enabled]);

  const queryKey = useMemo(
    () =>
      buildReusableListQueryKey(
        workspace.queryScope,
        {
          kind,
          changeId,
          domainId: null,
          q,
          cursor: null,
          pageSize: CATALOG_PAGE_SIZE,
        },
        // 复用候选来自全部有权域，统一以 __all__ 作为缓存域维度
        { domainScope: '__all__' },
      ),
    [workspace.queryScope, kind, changeId, q],
  );

  const query = useQuery<DefinitionHits>({
    queryKey,
    enabled,
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      listReusableDefinitions(
        requestClient,
        {
          kind,
          change: changeId,
          q: q.trim() || undefined,
          pageSize: CATALOG_PAGE_SIZE,
        },
        signal,
      ),
  });

  const nextCursor = pageState.fetchedAny
    ? pageState.nextCursor
    : (query.data?.next?.trim() || null);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore || !enabled) {
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const expectedKey = activeKeyRef.current;

    setLoadingMore(true);
    try {
      const page = await listReusableDefinitions(
        requestClient,
        {
          kind,
          change: changeId,
          q: q.trim() || undefined,
          cursor: nextCursor,
          pageSize: CATALOG_PAGE_SIZE,
        },
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        activeKeyRef.current !== expectedKey
      ) {
        return;
      }
      setExtraItems((prev) => [...prev, ...page.items]);
      setPageState({
        fetchedAny: true,
        nextCursor: page.next?.trim() || null,
      });
    } catch (error: unknown) {
      if (controller.signal.aborted || isAbortOrStaleError(error)) {
        return;
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        if (mountedRef.current) {
          setLoadingMore(false);
        }
      }
    }
  }, [changeId, enabled, kind, loadingMore, nextCursor, q, requestClient]);

  // 严格过滤仅允许 model=true 的定义作为建模候选，同时去重
  const items = useMemo<DefinitionHit[]>(() => {
    const first = query.data?.items ?? [];
    const seen = new Set<string>();
    const out: DefinitionHit[] = [];
    for (const item of [...first, ...extraItems]) {
      if (item.model && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [extraItems, query.data?.items]);

  const visibleError =
    query.error && !isAbortOrStaleError(query.error) ? query.error : null;

  return {
    items,
    isLoading: enabled && query.isPending,
    isFetching: enabled && query.isFetching,
    error: visibleError,
    hasMore: Boolean(nextCursor),
    loadingMore,
    loadMore,
    refetch: query.refetch,
  };
}

export interface ResolvedReusableEntry {
  readonly id: string;
  readonly name: string;
  readonly domainId: string;
  readonly status: DefinitionStatus;
  readonly apiName?: string;
  readonly baseType?: PropertyBaseType;
  readonly revision?: number;
  readonly labels?: DefinitionHit['labels'];
}

export interface UseSelectedReusableEntriesResult {
  readonly entries: ReadonlyMap<string, ResolvedReusableEntry>;
  readonly isLoadingAny: boolean;
}

/**
 * 为已选中但不在目录当前已加载页中的可复用定义按 ID 补查名称与元信息，
 * 确保下拉选择、选择器与详情在翻页或搜索前后不会丢失已选项或误显示为未选。
 */
export function useSelectedReusableEntries(params: {
  ids: readonly (string | null | undefined)[];
  catalogItems: readonly DefinitionHit[];
  changeId: string | null;
  enabled?: boolean;
}): UseSelectedReusableEntriesResult {
  const { ids, catalogItems, changeId, enabled = true } = params;
  const requestClient = useRequestClient();
  const workspace = useWorkspace();

  const missingIdsKey = useMemo(() => {
    if (!enabled) {
      return '';
    }
    const present = new Set<string>();
    for (const item of catalogItems) {
      present.add(item.id);
    }
    const missing = new Set<string>();
    for (const rawId of ids) {
      const trimmed = rawId?.trim();
      if (trimmed && !present.has(trimmed)) {
        missing.add(trimmed);
      }
    }
    return Array.from(missing).sort().join('\u0000');
  }, [enabled, catalogItems, ids]);

  const missingIds = useMemo(
    () => (missingIdsKey ? missingIdsKey.split('\u0000') : []),
    [missingIdsKey],
  );

  const combined = useQueries({
    queries: missingIds.map((id) => ({
      queryKey: buildReusableDetailQueryKey(workspace.queryScope, id, changeId, {
        domainScope: '__all__',
      }),
      staleTime: 15_000,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<ReusableDetailRecord | null> => {
        try {
          return await getReusableDefinition(requestClient, id, { change: changeId, signal });
        } catch (err) {
          if (
            err instanceof ApiProblemError &&
            (err.problem.status === 404 || err.problem.status === 403)
          ) {
            return null;
          }
          throw err;
        }
      },
    })),
    combine: (results) => {
      const entries: ResolvedReusableEntry[] = [];
      let isLoadingAny = false;
      results.forEach((result, idx) => {
        const id = missingIds[idx];
        if (!id) {
          return;
        }
        if (result.isPending || result.isFetching) {
          isLoadingAny = true;
        }
        const record = result.data;
        if (!record) {
          return;
        }
        const modelDoc = getModelingReusableDocument(record.data);
        const rawDoc = record.data.document;
        const baseType = modelDoc && 'baseType' in modelDoc ? modelDoc.baseType : undefined;
        entries.push({
          id,
          name: modelDoc?.name ?? rawDoc.name ?? '',
          domainId: rawDoc.domainId,
          status: rawDoc.status ?? 'trial',
          apiName: modelDoc?.apiName,
          baseType,
          revision: record.data.revision,
          labels: rawDoc.labels,
        });
      });
      return { entries, isLoadingAny };
    },
  });

  const entryMap = useMemo(() => {
    const map = new Map<string, ResolvedReusableEntry>();
    for (const entry of combined.entries) {
      map.set(entry.id, entry);
    }
    return map;
  }, [combined.entries]);

  return {
    entries: entryMap,
    isLoadingAny: combined.isLoadingAny,
  };
}

export interface SharedPropertyPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  description?: string;
  changeId: string | null;
  /** 当目标属性已映射列或已发布时，限制仅可选相同数据类型的共享属性。 */
  requiredBaseType?: PropertyBaseType | null;
  /** 当前已绑定的共享属性编号（用于标记“当前”）。 */
  currentSharedPropertyId?: string | null;
  onSelect: (id: string, shared: SharedPropertyDraft) => void;
}

/** 从所有有权域中检索并选用共享属性；确认后拉取完整共享属性定义，以便锁定继承字段并清空旧残留项。 */
export function SharedPropertyPickerDialog({
  open,
  onOpenChange,
  title = '使用共享属性',
  description = '选用后将覆盖并同步名称、说明、数据类型、值类型、固定单位、语义角色与显示格式，绑定期间不可单独修改。',
  changeId,
  requiredBaseType = null,
  currentSharedPropertyId = null,
  onSelect,
}: SharedPropertyPickerDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();

  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [selectError, setSelectError] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      setSearchInput('');
      setAppliedSearch('');
      setSelectingId(null);
      setSelectError(null);
    }
  }, [open]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  const catalog = useModelingReusableCatalog({
    kind: 'sharedProperty',
    changeId,
    q: appliedSearch,
    enabled: open,
  });

  const offPageCurrent = useSelectedReusableEntries({
    ids: currentSharedPropertyId ? [currentSharedPropertyId] : [],
    catalogItems: catalog.items,
    changeId,
    enabled: open && Boolean(currentSharedPropertyId) && !appliedSearch,
  });

  const filteredItems = useMemo(() => {
    const base = requiredBaseType
      ? catalog.items.filter((item) => item.baseType === requiredBaseType)
      : catalog.items;

    // 当前已绑定项若不在首页，保留在列表首位以便辨认与重新同步
    if (
      !appliedSearch &&
      currentSharedPropertyId &&
      !base.some((item) => item.id === currentSharedPropertyId)
    ) {
      const resolved = offPageCurrent.entries.get(currentSharedPropertyId);
      if (resolved && (!requiredBaseType || !resolved.baseType || resolved.baseType === requiredBaseType)) {
        const syntheticHit: DefinitionHit = {
          kind: 'sharedProperty',
          id: resolved.id,
          domainId: resolved.domainId,
          name: resolved.name,
          status: resolved.status,
          model: true,
          apiName: resolved.apiName,
          baseType: resolved.baseType,
          revision: resolved.revision,
          labels: resolved.labels,
        };
        return [syntheticHit, ...base];
      }
    }

    return base;
  }, [
    catalog.items,
    requiredBaseType,
    appliedSearch,
    currentSharedPropertyId,
    offPageCurrent.entries,
  ]);

  const errorProblem = useMemo(() => {
    if (!catalog.error) {
      return null;
    }
    return catalog.error instanceof ApiProblemError ? catalog.error.problem : parseProblem(null);
  }, [catalog.error]);

  function handleSearchChange(value: string): void {
    setSearchInput(value);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setAppliedSearch(value.trim());
    }, 240);
  }

  async function handleChoose(hit: DefinitionHit): Promise<void> {
    if (selectingId) {
      return;
    }
    setSelectingId(hit.id);
    setSelectError(null);
    try {
      const record = await getReusableDefinition(requestClient, hit.id, { change: changeId });
      const doc = getModelingReusableDocument(record.data);
      if (!doc || !isSharedPropertyDraft(doc)) {
        setSelectError('当前身份无权读取该共享属性的建模定义，无法选用。');
        return;
      }
      if (requiredBaseType && doc.baseType !== requiredBaseType) {
        setSelectError(
          `该共享属性数据类型为 ${REUSABLE_BASE_TYPE_LABELS[doc.baseType]}，与当前属性要求不兼容。`,
        );
        return;
      }
      onOpenChange(false);
      onSelect(hit.id, doc);
    } catch (error: unknown) {
      if (isAbortOrStaleError(error)) {
        return;
      }
      const prob = error instanceof ApiProblemError ? error.problem : parseProblem(null);
      setSelectError(prob.detail || prob.title);
    } finally {
      setSelectingId(null);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      size="md"
      closeLabel="关闭共享属性选择"
      footer={
        <Button kind="secondary" size="sm" onClick={() => onOpenChange(false)}>
          取消
        </Button>
      }
    >
      <div className={styles.pickerBody} data-testid="shared-property-picker-dialog">
        {requiredBaseType && (
          <p className={styles.note}>
            仅显示「{REUSABLE_BASE_TYPE_LABELS[requiredBaseType]}」类型的共享属性。
          </p>
        )}

        <div className={styles.row}>
          <Input
            size="sm"
            leadingIcon={GSearch}
            aria-label="搜索共享属性"
            placeholder="按名称、别名或 API 名搜索共享属性"
            value={searchInput}
            onChange={(event) => handleSearchChange(event.target.value)}
          />
          {searchInput && (
            <Button
              size="sm"
              kind="ghost"
              onClick={() => {
                setSearchInput('');
                setAppliedSearch('');
              }}
            >
              清除
            </Button>
          )}
        </div>

        {selectError && <ErrorNotice message={selectError} />}

        {errorProblem ? (
          <ErrorNotice
            message={errorProblem.detail || errorProblem.title}
            requestId={errorProblem.requestId ?? undefined}
            action={
              <Button size="sm" kind="secondary" onClick={() => void catalog.refetch()}>
                重试
              </Button>
            }
          />
        ) : catalog.isLoading ? (
          <div className={styles.loading} role="status">
            正在读取可用共享属性…
          </div>
        ) : (
          <>
            {filteredItems.length === 0 ? (
              <EmptyState
                message={
                  appliedSearch
                    ? '没有匹配的共享属性。'
                    : catalog.hasMore
                      ? requiredBaseType
                        ? `当前页暂无数据类型为「${REUSABLE_BASE_TYPE_LABELS[requiredBaseType]}」的共享属性，可加载更多或搜索。`
                        : '当前页暂无可用共享属性，可加载更多或搜索。'
                      : requiredBaseType
                        ? `暂无数据类型为「${REUSABLE_BASE_TYPE_LABELS[requiredBaseType]}」的共享属性。`
                        : '暂无可用共享属性。'
                }
              />
            ) : (
              <ul className={styles.pickerList} aria-label="可选共享属性列表">
                {filteredItems.map((item) => {
                  const domain = session.domains.find((d) => d.id === item.domainId);
                  const domainName = resolveDomainName(session.domains, item.domainId);
                  const isCurrent = currentSharedPropertyId === item.id;
                  const isBusy = selectingId === item.id;
                  return (
                    <li key={item.id} className={styles.pickerItem}>
                      <div className={styles.useMain}>
                        <div className={styles.useTitleLine}>
                          <span className={styles.useName}>{item.name || '未命名共享属性'}</span>
                          {item.baseType && (
                            <span className={styles.tag}>
                              {REUSABLE_BASE_TYPE_LABELS[item.baseType] ?? item.baseType}
                            </span>
                          )}
                          {item.apiName && <code className={styles.mono}>{item.apiName}</code>}
                          {typeof item.revision === 'number' && <StatusDot tone="info" label="草稿" />}
                          {isCurrent && <StatusDot tone="ok" label="当前已绑定" />}
                        </div>
                        <div className={styles.useMeta}>
                          <span className={styles.domainInline}>
                            <span
                              className={styles.domainSwatch}
                              style={{ backgroundColor: domainColor(domain) }}
                              aria-hidden="true"
                            />
                            <span>{domainName}</span>
                          </span>
                          {item.labels?.primary && <span>主标签：{item.labels.primary}</span>}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        kind={isCurrent ? 'secondary' : 'primary'}
                        disabled={Boolean(selectingId)}
                        data-testid={`pick-shared-prop-${item.id}`}
                        onClick={() => void handleChoose(item)}
                      >
                        {isBusy ? '加载中…' : isCurrent ? '重新同步' : '选用'}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}

            {catalog.hasMore && (
              <div className={styles.pagination}>
                <Button
                  size="sm"
                  kind="ghost"
                  disabled={catalog.loadingMore}
                  data-testid="shared-property-picker-load-more"
                  onClick={() => void catalog.loadMore()}
                >
                  {catalog.loadingMore ? '正在加载更多…' : '加载更多'}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
