// 健康检查资源（定义）异步查找选择器：按需分页调用 /api/v1/definitions/search，绝不全量拉取定义。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { resolveDomainName } from '../../shared/api/changes';
import {
  buildDefinitionSearchQueryKey,
  type DefinitionHit,
  type DefinitionHits,
  searchDefinitions,
} from '../../shared/api/reusable';
import { isAbortOrStaleError } from '../../shared/api/requests';
import { Button, GSearch, IconChevronDown, IconClose, Input, Popover } from '../../shared/ui';
import { getDefinitionKindLabel } from './healthModel';
import type { HealthDefinitionFilter } from './healthStore';
import styles from './HealthPage.module.css';

const PICKER_PAGE_SIZE = 20;

export interface HealthResourcePickerProps {
  changeId: string | null;
  domainId: string | null;
  value: HealthDefinitionFilter | null;
  disabled?: boolean;
  onChange: (next: HealthDefinitionFilter | null) => void;
}

/** 按真实定义名称异步查找并筛选资源，仅拉取当前页结果，切换范围或输入时自动中止旧查询。 */
export function HealthResourcePicker({
  changeId,
  domainId,
  value,
  disabled = false,
  onChange,
}: HealthResourcePickerProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const { isAllDomainsSelected, queryScope, selectedDomainValue } = useWorkspace();

  const [open, setOpen] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [extraItems, setExtraItems] = useState<DefinitionHit[]>([]);
  const [extraNextCursor, setExtraNextCursor] = useState<string | null>(null);
  const [fetchedMore, setFetchedMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const debounceRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  const loadMoreAbortRef = useRef<AbortController | null>(null);

  const resetKey = `${queryScope.memberId}|${queryScope.authzGeneration}|${queryScope.release ?? ''}|${changeId ?? 'pub'}|${domainId ?? 'all'}|${appliedQuery}`;
  const activeResetKeyRef = useRef(resetKey);
  activeResetKeyRef.current = resetKey;

  useEffect(() => {
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setExtraItems([]);
    setExtraNextCursor(null);
    setFetchedMore(false);
    setLoadingMore(false);
  }, [resetKey, open]);

  useEffect(() => {
    if (!open) {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      setSearchInput('');
      setAppliedQuery('');
    }
  }, [open]);

  useEffect(
    () => () => {
      if (debounceRef.current !== null) {
        window.clearTimeout(debounceRef.current);
      }
      loadMoreAbortRef.current?.abort();
    },
    [],
  );

  const queryKey = useMemo(
    () =>
      buildDefinitionSearchQueryKey(
        queryScope,
        {
          changeId,
          kind: null,
          domainId,
          label: null,
          q: appliedQuery,
          cursor: null,
          pageSize: PICKER_PAGE_SIZE,
        },
        { domainScope: selectedDomainValue },
      ),
    [queryScope, changeId, domainId, appliedQuery, selectedDomainValue],
  );

  const searchQuery = useQuery<DefinitionHits>({
    queryKey,
    enabled: open && !disabled,
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      searchDefinitions(
        requestClient,
        {
          change: changeId,
          domainId,
          q: appliedQuery || undefined,
          pageSize: PICKER_PAGE_SIZE,
        },
        signal,
      ),
  });

  const items = useMemo(() => {
    const first = searchQuery.data?.items ?? [];
    const seen = new Set<string>();
    const out: DefinitionHit[] = [];
    for (const item of [...first, ...extraItems]) {
      if (item.model && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [searchQuery.data?.items, extraItems]);

  const nextCursor = fetchedMore ? extraNextCursor : (searchQuery.data?.next ?? null);

  const handleSearchChange = useCallback((raw: string) => {
    setSearchInput(raw);
    if (composingRef.current) {
      return;
    }
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      setAppliedQuery(raw.trim());
    }, 240);
  }, []);

  const handleLoadMore = useCallback(async () => {
    if (!nextCursor || loadingMore || !open) {
      return;
    }
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    const expectedKey = activeResetKeyRef.current;

    setLoadingMore(true);
    try {
      const page = await searchDefinitions(
        requestClient,
        {
          change: changeId,
          domainId,
          q: appliedQuery || undefined,
          cursor: nextCursor,
          pageSize: PICKER_PAGE_SIZE,
        },
        controller.signal,
      );
      if (controller.signal.aborted || activeResetKeyRef.current !== expectedKey) {
        return;
      }
      setExtraItems((prev) => [...prev, ...page.items]);
      setExtraNextCursor(page.next ?? null);
      setFetchedMore(true);
    } catch (error: unknown) {
      if (controller.signal.aborted || isAbortOrStaleError(error)) {
        return;
      }
    } finally {
      if (loadMoreAbortRef.current === controller) {
        loadMoreAbortRef.current = null;
        setLoadingMore(false);
      }
    }
  }, [nextCursor, loadingMore, open, requestClient, changeId, domainId, appliedQuery]);

  const showError = Boolean(searchQuery.error && !isAbortOrStaleError(searchQuery.error));

  return (
    <div className={styles.resourcePickerWrap}>
      <Popover
        open={open}
        onOpenChange={(nextOpen) => {
          if (!disabled) {
            setOpen(nextOpen);
          }
        }}
        align="start"
        side="bottom"
        sideOffset={6}
        className={styles.resourcePopover}
        trigger={
          <button
            type="button"
            disabled={disabled}
            className={styles.resourceTrigger}
            data-testid="health-resource-filter-trigger"
          >
            <span className={styles.resourceTriggerText}>
              {value ? `资源：${value.name}` : '资源：全部定义'}
            </span>
            <IconChevronDown size={14} />
          </button>
        }
      >
        <div className={styles.resourcePanel} data-testid="health-resource-picker">
          <Input
            size="sm"
            leadingIcon={GSearch}
            aria-label="按名称查找定义"
            placeholder="按名称、别名或 API 名查找定义"
            value={searchInput}
            onChange={(event) => handleSearchChange(event.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              const trimmed = event.currentTarget.value.trim();
              if (debounceRef.current !== null) {
                window.clearTimeout(debounceRef.current);
                debounceRef.current = null;
              }
              setAppliedQuery(trimmed);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                if (debounceRef.current !== null) {
                  window.clearTimeout(debounceRef.current);
                  debounceRef.current = null;
                }
                setAppliedQuery(searchInput.trim());
              }
            }}
          />

          <div className={styles.resourceList}>
            <button
              type="button"
              className={styles.resourceOption}
              data-selected={value === null ? 'true' : undefined}
              onClick={() => {
                onChange(null);
                setOpen(false);
              }}
            >
              <span>全部定义</span>
            </button>

            {showError ? (
              <div className={styles.resourceEmpty}>
                <span>查找定义失败。</span>
                <Button size="sm" kind="ghost" onClick={() => void searchQuery.refetch()}>
                  重试
                </Button>
              </div>
            ) : searchQuery.isPending ? (
              <div className={styles.resourceEmpty} role="status">
                正在查找定义…
              </div>
            ) : items.length === 0 ? (
              <div className={styles.resourceEmpty}>
                {appliedQuery ? '没有匹配的定义。' : '当前范围暂无可选定义。'}
              </div>
            ) : (
              <>
                {items.map((item) => {
                  const selected = value?.id === item.id;
                  const meta = [
                    getDefinitionKindLabel(item.kind),
                    isAllDomainsSelected && !domainId
                      ? resolveDomainName(session.domains, item.domainId)
                      : null,
                    item.apiName || null,
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={styles.resourceOption}
                      data-selected={selected ? 'true' : undefined}
                      data-testid={`health-resource-option-${item.id}`}
                      onClick={() => {
                        onChange({ id: item.id, name: item.name || item.apiName || '未命名定义', kind: item.kind });
                        setOpen(false);
                      }}
                    >
                      <span className={styles.resourceOptionName}>
                        {item.name || item.apiName || '未命名定义'}
                      </span>
                      {meta && <span className={styles.resourceOptionMeta}>{meta}</span>}
                    </button>
                  );
                })}
                {nextCursor && (
                  <div className={styles.resourceLoadMore}>
                    <Button
                      size="sm"
                      kind="ghost"
                      disabled={loadingMore}
                      onClick={() => {
                        void handleLoadMore();
                      }}
                    >
                      {loadingMore ? '加载中…' : '加载更多'}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </Popover>

      {value && !disabled && (
        <button
          type="button"
          className={styles.resourceClearBtn}
          aria-label="清除资源筛选"
          onClick={() => onChange(null)}
        >
          <IconClose size={13} />
        </button>
      )}
    </div>
  );
}
