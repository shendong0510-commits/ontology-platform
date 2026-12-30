// 全局定义搜索弹窗（Ctrl K）：跨对象类型、链接类型与可复用定义检索，支持按分组、种类、标签筛选并按稳定标识跳转定位。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { hasAnyModelingAccess } from '../../shared/api/definitions';
import {
  ApiProblemError,
  isAbortOrStaleError,
  parseProblem,
  type SessionDomain,
} from '../../shared/api/requests';
import {
  buildDefinitionSearchQueryKey,
  type DefinitionHit,
  type DefinitionHits,
  REUSABLE_RESOURCES,
  type SearchableDefinitionKind,
  searchDefinitions,
} from '../../shared/api/reusable';
import { GroupMark, VisualMark } from '../../shared/visuals';
import {
  ALL_LABELS_FILTER,
  buildDefinitionTargetPath,
  collectDistinctLabels,
  DEFINITION_KIND_LABELS,
  labelFilterValueToApiParam,
  UNGROUPED_FILTER,
  UNGROUPED_LABEL,
} from '../../shared/reusable';
import {
  Button,
  Dialog,
  EmptyState,
  ErrorNotice,
  GSearch,
  Input,
  Select,
  type SelectOption,
  StatusDot,
} from '../../shared/ui';
import { useAuthenticatedSession, useRequestClient } from '../session/SessionContext';
import { useActiveChange, useWorkspace } from '../WorkspaceContext';
import styles from './GlobalSearchDialog.module.css';

export interface GlobalSearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scopeLabel: string;
}

const ALL_KINDS_VALUE = '__all_kinds__';
const ALL_VISIBLE_DOMAINS_VALUE = '__all_domains__';
const CUSTOM_LABEL_MODE = '__custom_label__';
const SEARCH_DEBOUNCE_MS = 200;
const SEARCH_PAGE_SIZE = 20;

const KIND_OPTIONS: SelectOption<string>[] = [
  { value: ALL_KINDS_VALUE, label: '全部种类' },
  ...(Object.entries(DEFINITION_KIND_LABELS) as [SearchableDefinitionKind, string][]).map(
    ([value, label]) => ({ value, label }),
  ),
];

/** 渲染跨定义 Ctrl K 搜索弹窗：保持快捷键与焦点管理，支持按分组、种类、标签检索并保留范围与改动单跳转。 */
export function GlobalSearchDialog({
  open,
  onOpenChange,
  scopeLabel,
}: GlobalSearchDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const navigate = useNavigate();

  const cancelPendingSearches = useCallback(() => {
    void queryClient.cancelQueries({ queryKey: [REUSABLE_RESOURCES.search] });
  }, [queryClient]);

  const defaultDomainFilter = workspace.activeDomain?.id ?? ALL_VISIBLE_DOMAINS_VALUE;

  const [keyword, setKeyword] = useState('');
  const [appliedKeyword, setAppliedKeyword] = useState('');
  const [kindFilter, setKindFilter] = useState<string>(ALL_KINDS_VALUE);
  const [domainFilter, setDomainFilter] = useState<string>(defaultDomainFilter);
  const [labelSelect, setLabelSelect] = useState<string>(ALL_LABELS_FILTER);
  const [customLabelInput, setCustomLabelInput] = useState('');
  const [appliedCustomLabel, setAppliedCustomLabel] = useState('');
  const [cursorStack, setCursorStack] = useState<ReadonlyArray<string | undefined>>([undefined]);
  const [pageIndex, setPageIndex] = useState(0);
  const [knownLabels, setKnownLabels] = useState<string[]>([]);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const customLabelTimerRef = useRef<number | null>(null);

  // 打开时同步当前工作域作为默认筛选并自动聚焦输入框；关闭时清空临时筛选
  useEffect(() => {
    if (!open) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (customLabelTimerRef.current !== null) {
        window.clearTimeout(customLabelTimerRef.current);
        customLabelTimerRef.current = null;
      }
      return;
    }

    setDomainFilter(workspace.activeDomain?.id ?? ALL_VISIBLE_DOMAINS_VALUE);
    setCursorStack([undefined]);
    setPageIndex(0);

    let secondFrame = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      if (document.activeElement !== inputRef.current) {
        secondFrame = window.requestAnimationFrame(() => {
          inputRef.current?.focus();
        });
      }
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame) {
        window.cancelAnimationFrame(secondFrame);
      }
    };
  }, [open, workspace.activeDomain?.id]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      if (customLabelTimerRef.current !== null) {
        window.clearTimeout(customLabelTimerRef.current);
      }
    },
    [],
  );

  const effectiveChangeId = activeChange.changeStatus === 'draft' ? activeChange.id : null;

  const effectiveKind: SearchableDefinitionKind | null =
    kindFilter === ALL_KINDS_VALUE ? null : (kindFilter as SearchableDefinitionKind);
  const effectiveDomainId: string | null =
    domainFilter === ALL_VISIBLE_DOMAINS_VALUE ? null : domainFilter;

  const effectiveLabelParam: string | null = useMemo(() => {
    if (labelSelect === CUSTOM_LABEL_MODE) {
      const trimmed = appliedCustomLabel.trim();
      return trimmed || null;
    }
    return labelFilterValueToApiParam(labelSelect);
  }, [labelSelect, appliedCustomLabel]);

  const currentCursor = cursorStack[pageIndex] ?? null;

  const queryKey = useMemo(
    () =>
      buildDefinitionSearchQueryKey(
        workspace.queryScope,
        {
          changeId: effectiveChangeId,
          kind: effectiveKind,
          domainId: effectiveDomainId,
          label: effectiveLabelParam,
          q: appliedKeyword,
          cursor: currentCursor,
          pageSize: SEARCH_PAGE_SIZE,
        },
        { domainScope: workspace.selectedDomainValue },
      ),
    [
      workspace.queryScope,
      workspace.selectedDomainValue,
      effectiveChangeId,
      effectiveKind,
      effectiveDomainId,
      effectiveLabelParam,
      appliedKeyword,
      currentCursor,
    ],
  );

  const normalizedKeyword = keyword.trim();
  const normalizedCustomLabel =
    labelSelect === CUSTOM_LABEL_MODE ? customLabelInput.trim() : '';
  const isKeywordPending = normalizedKeyword !== appliedKeyword;
  const isCustomLabelPending =
    labelSelect === CUSTOM_LABEL_MODE && normalizedCustomLabel !== appliedCustomLabel;
  const isInputPending = isKeywordPending || isCustomLabelPending;

  const searchQuery = useQuery<DefinitionHits>({
    queryKey,
    enabled: open && !isInputPending,
    staleTime: 0,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) =>
      searchDefinitions(
        requestClient,
        {
          change: effectiveChangeId,
          kind: effectiveKind,
          domainId: effectiveDomainId,
          label: effectiveLabelParam,
          q: appliedKeyword || undefined,
          cursor: currentCursor,
          pageSize: SEARCH_PAGE_SIZE,
        },
        signal,
      ),
  });

  const showSearching = isInputPending || searchQuery.isPending || searchQuery.isFetching;

  const items = useMemo<readonly DefinitionHit[]>(
    () => (showSearching ? [] : (searchQuery.data?.items ?? [])),
    [showSearching, searchQuery.data?.items],
  );
  const nextCursor = showSearching ? null : (searchQuery.data?.next?.trim() || null);

  // 累积本次搜索会话见过的标签，便于快速点选筛选
  useEffect(() => {
    if (showSearching || items.length === 0) {
      return;
    }
    const discovered = collectDistinctLabels(items, (item) => item.labels);
    if (discovered.length === 0) {
      return;
    }
    setKnownLabels((prev) => {
      const merged = new Set(prev);
      let changed = false;
      for (const label of discovered) {
        if (!merged.has(label)) {
          merged.add(label);
          changed = true;
        }
      }
      return changed ? Array.from(merged).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')) : prev;
    });
  }, [showSearching, items]);

  const domainOptions = useMemo<SelectOption<string>[]>(
    () => [
      {
        value: ALL_VISIBLE_DOMAINS_VALUE,
        label: '全部分组',
        leading: <GroupMark domain={null} />,
      },
      ...session.domains.map((domain) => ({
        value: domain.id,
        label: domain.name,
        leading: <GroupMark domain={domain} />,
      })),
    ],
    [session.domains],
  );

  const domainsById = useMemo(() => {
    const map = new Map<string, SessionDomain>();
    for (const domain of session.domains) {
      map.set(domain.id, domain);
    }
    return map;
  }, [session.domains]);

  const labelOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: ALL_LABELS_FILTER, label: '全部标签' },
      { value: UNGROUPED_FILTER, label: UNGROUPED_LABEL },
      ...knownLabels.map((label) => ({ value: label, label })),
      { value: CUSTOM_LABEL_MODE, label: '按标签名输入…' },
    ],
    [knownLabels],
  );

  const errorProblem = useMemo(() => {
    if (!searchQuery.error || isAbortOrStaleError(searchQuery.error)) {
      return null;
    }
    return searchQuery.error instanceof ApiProblemError
      ? searchQuery.error.problem
      : parseProblem(null);
  }, [searchQuery.error]);

  function resetPagination(): void {
    setCursorStack([undefined]);
    setPageIndex(0);
  }

  function scheduleKeyword(raw: string): void {
    cancelPendingSearches();
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setAppliedKeyword(raw.trim());
      resetPagination();
    }, SEARCH_DEBOUNCE_MS);
  }

  function commitKeywordImmediately(raw: string): void {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    cancelPendingSearches();
    setAppliedKeyword(raw.trim());
    resetPagination();
  }

  function commitCustomLabelImmediately(raw: string): void {
    if (customLabelTimerRef.current !== null) {
      window.clearTimeout(customLabelTimerRef.current);
      customLabelTimerRef.current = null;
    }
    cancelPendingSearches();
    setAppliedCustomLabel(raw.trim());
    resetPagination();
  }

  function handleSelectHit(hit: DefinitionHit): void {
    if (showSearching) {
      return;
    }
    const targetPath = workspace.buildPathWithDomain(buildDefinitionTargetPath(hit));
    onOpenChange(false);
    void navigate(targetPath);
  }

  function handleClose(nextOpen: boolean): void {
    if (!nextOpen) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (customLabelTimerRef.current !== null) {
        window.clearTimeout(customLabelTimerRef.current);
        customLabelTimerRef.current = null;
      }
      cancelPendingSearches();
      setKeyword('');
      setAppliedKeyword('');
      setKindFilter(ALL_KINDS_VALUE);
      setLabelSelect(ALL_LABELS_FILTER);
      setCustomLabelInput('');
      setAppliedCustomLabel('');
      setCursorStack([undefined]);
      setPageIndex(0);
    }
    onOpenChange(nextOpen);
  }

  const hasActiveFilter = Boolean(
    appliedKeyword ||
      effectiveKind ||
      effectiveLabelParam !== null ||
      domainFilter !== defaultDomainFilter,
  );

  return (
    <Dialog
      open={open}
      onOpenChange={handleClose}
      title="搜索定义"
      size="lg"
      closeLabel="关闭搜索弹窗"
    >
      <div className={styles.content} data-testid="global-search-dialog">
        <Input
          ref={inputRef}
          leadingIcon={GSearch}
          placeholder={
            hasAnyModelingAccess(session)
              ? '输入定义名称、别名或 API 名'
              : '输入定义名称或别名'
          }
          aria-label="搜索定义关键词"
          value={keyword}
          onChange={(event) => {
            const value = event.target.value;
            setKeyword(value);
            if (!composingRef.current) {
              scheduleKeyword(value);
            } else {
              cancelPendingSearches();
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !composingRef.current) {
              event.preventDefault();
              commitKeywordImmediately(event.currentTarget.value);
            }
          }}
          onCompositionStart={() => {
            composingRef.current = true;
            cancelPendingSearches();
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const value = event.currentTarget.value;
            setKeyword(value);
            scheduleKeyword(value);
          }}
        />

        <div className={styles.filterRow}>
          <Select
            aria-label="按定义种类筛选"
            size="sm"
            options={KIND_OPTIONS}
            value={kindFilter}
            onValueChange={(next) => {
              if (next) {
                cancelPendingSearches();
                setKindFilter(next);
                resetPagination();
              }
            }}
          />
          <Select
            aria-label="按分组筛选"
            size="sm"
            options={domainOptions}
            value={domainFilter}
            onValueChange={(next) => {
              if (next) {
                cancelPendingSearches();
                setDomainFilter(next);
                resetPagination();
              }
            }}
          />
          <Select
            aria-label="按标签筛选"
            size="sm"
            options={labelOptions}
            value={labelSelect}
            onValueChange={(next) => {
              if (next) {
                cancelPendingSearches();
                setLabelSelect(next);
                if (next !== CUSTOM_LABEL_MODE) {
                  if (customLabelTimerRef.current !== null) {
                    window.clearTimeout(customLabelTimerRef.current);
                    customLabelTimerRef.current = null;
                  }
                  setCustomLabelInput('');
                  setAppliedCustomLabel('');
                }
                resetPagination();
              }
            }}
          />
        </div>

        {labelSelect === CUSTOM_LABEL_MODE && (
          <Input
            size="sm"
            aria-label="输入主标签或辅助标签名"
            placeholder="输入要筛选的主标签或辅助标签名称"
            value={customLabelInput}
            onChange={(event) => {
              const value = event.target.value;
              setCustomLabelInput(value);
              cancelPendingSearches();
              if (customLabelTimerRef.current !== null) {
                window.clearTimeout(customLabelTimerRef.current);
              }
              customLabelTimerRef.current = window.setTimeout(() => {
                customLabelTimerRef.current = null;
                setAppliedCustomLabel(value.trim());
                resetPagination();
              }, SEARCH_DEBOUNCE_MS);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                commitCustomLabelImmediately(event.currentTarget.value);
              }
            }}
          />
        )}

        <div className={styles.scopeLine}>
          <span>当前工作范围：{scopeLabel}</span>
          {effectiveChangeId && activeChange.change?.title && (
            <span>含改动单草稿：{activeChange.change.title}</span>
          )}
        </div>

        <div className={styles.resultArea}>
          {showSearching ? (
            <div className={styles.loading} role="status">
              正在搜索定义…
            </div>
          ) : errorProblem ? (
            <ErrorNotice
              message={errorProblem.detail || errorProblem.title}
              requestId={errorProblem.requestId ?? undefined}
              action={
                <Button
                  size="sm"
                  kind="secondary"
                  onClick={() => {
                    void searchQuery.refetch();
                  }}
                >
                  重试
                </Button>
              }
            />
          ) : items.length === 0 ? (
            <EmptyState
              icon={GSearch}
              message={hasActiveFilter ? '没有符合条件的定义。' : '当前可见范围内暂无定义。'}
              action={
                hasActiveFilter ? (
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      if (timerRef.current !== null) {
                        window.clearTimeout(timerRef.current);
                        timerRef.current = null;
                      }
                      if (customLabelTimerRef.current !== null) {
                        window.clearTimeout(customLabelTimerRef.current);
                        customLabelTimerRef.current = null;
                      }
                      cancelPendingSearches();
                      setKeyword('');
                      setAppliedKeyword('');
                      setKindFilter(ALL_KINDS_VALUE);
                      setDomainFilter(defaultDomainFilter);
                      setLabelSelect(ALL_LABELS_FILTER);
                      setCustomLabelInput('');
                      setAppliedCustomLabel('');
                      resetPagination();
                    }}
                  >
                    重置筛选
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul className={styles.hitList} aria-label="搜索结果">
              {items.map((hit) => {
                const matchedDomain = domainsById.get(hit.domainId);
                const domainName = matchedDomain ? matchedDomain.name : '其他分组';
                const primaryLabel = hit.labels?.primary?.trim() || UNGROUPED_LABEL;
                return (
                  <li key={`${hit.kind}:${hit.id}`}>
                    <button
                      type="button"
                      className={styles.hitButton}
                      data-search-hit-id={hit.id}
                      onClick={() => handleSelectHit(hit)}
                    >
                      <div className={styles.hitTop}>
                        {hit.kind === 'objectType' && <VisualMark icon={hit.icon} colorHue={hit.colorHue} domain={matchedDomain} size={22}/>}
                        <span className={styles.hitName}>{hit.name}</span>
                        <span className={styles.kindTag}>
                          {DEFINITION_KIND_LABELS[hit.kind]}
                        </span>
                        {hit.model && typeof hit.revision === 'number' && (
                          <StatusDot tone="info" label="草稿" />
                        )}
                      </div>
                      <div className={styles.hitMeta}>
                        <span className={styles.hitDomain}>
                          <GroupMark domain={matchedDomain ?? { id: hit.domainId, isPublic: false }} />
                          <span>{domainName}</span>
                        </span>
                        <span>{primaryLabel}</span>
                        {hit.model && hit.apiName && (
                          <code className={styles.apiCode}>{hit.apiName}</code>
                        )}
                      </div>
                      {hit.grain && <p className={styles.hitGrain}>{hit.grain}</p>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {!showSearching && (pageIndex > 0 || nextCursor) && (
          <div className={styles.pagination}>
            <Button
              size="sm"
              kind="secondary"
              disabled={pageIndex === 0 || showSearching}
              onClick={() => {
                cancelPendingSearches();
                setPageIndex((prev) => Math.max(0, prev - 1));
              }}
            >
              上一页
            </Button>
            <span className={styles.pageInfo}>第 {pageIndex + 1} 页</span>
            <Button
              size="sm"
              kind="secondary"
              disabled={!nextCursor || showSearching}
              onClick={() => {
                if (!nextCursor) {
                  return;
                }
                cancelPendingSearches();
                setCursorStack((prev) => {
                  const next = prev.slice(0, pageIndex + 1);
                  next[pageIndex + 1] = nextCursor;
                  return next;
                });
                setPageIndex((prev) => prev + 1);
              }}
            >
              下一页
            </Button>
          </div>
        )}
      </div>
    </Dialog>
  );
}
