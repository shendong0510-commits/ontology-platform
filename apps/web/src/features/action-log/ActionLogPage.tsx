// 行动记录页面：列表复用原型极简结构与全部/无效分段切换，附加筛选按需弹层展开；无列表权成员仅可凭单条记录链接查看获准记录。
import { useQuery } from '@tanstack/react-query';
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import {
  type ActionOperation,
  type ActionOperationPage,
  type ActionOperationStatus,
  type ActionOrigin,
  buildActionOperationsListQueryKey,
  listActionOperations,
  type ListActionOperationsParams,
} from '../../shared/api/actionHistory';
import { ApiProblemError } from '../../shared/api/requests';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GAgent,
  GLog,
  GObject,
  IconClose,
  Input,
  Popover,
  Select,
  type SelectOption,
  StatusDot,
} from '../../shared/ui';
import styles from './ActionLogPage.module.css';
import { ActionOperationDetailView } from './components/ActionOperationDetailView';
import {
  ACTION_ORIGIN_LABELS,
  formatCompactTimestamp,
  formatFullTimestamp,
  formatWallTimeToRfc3339,
  resolveSafeExternalHttpUrl,
  summarizeNotificationProgress,
} from './model/actionHistoryModel';

export interface ActionLogPageProps {
  /** 当前身份是否拥有列表查看权（action.read_records）；为 false 时绝不发起列表请求。 */
  readonly canReadList: boolean;
}

interface ActionLogFilters {
  readonly status?: ActionOperationStatus;
  readonly startLocal: string;
  readonly endLocal: string;
  readonly action: string;
  readonly object: string;
  readonly actor: string;
  readonly source?: ActionOrigin;
}

const EMPTY_FILTERS: ActionLogFilters = {
  status: undefined,
  startLocal: '',
  endLocal: '',
  action: '',
  object: '',
  actor: '',
  source: undefined,
};

const ALL_SOURCE_VALUE = '__all__';
const LIST_PAGE_SIZE = 50;
const UUID_KEY_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveObjectDisplay(
  objectKey: ActionOperation['object'],
  objectTitle?: string,
): { readonly text: string; readonly isTitle: boolean; readonly rawKey: string } {
  const rawKey = String(objectKey);
  const trimmedTitle = objectTitle?.trim() || '';
  if (trimmedTitle) {
    return { text: trimmedTitle, isTitle: true, rawKey };
  }
  if (UUID_KEY_REGEX.test(rawKey)) {
    return { text: `${rawKey.slice(0, 8)}…${rawKey.slice(-4)}`, isTitle: false, rawKey };
  }
  return { text: rawKey, isTitle: false, rawKey };
}

function formatCompactRunId(raw: string): string {
  const trimmed = raw.trim();
  if (UUID_KEY_REGEX.test(trimmed)) {
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  }
  if (trimmed.length > 12) {
    return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
  }
  return trimmed;
}

const SOURCE_OPTIONS: readonly SelectOption<string>[] = [
  { value: ALL_SOURCE_VALUE, label: '全部来源' },
  { value: 'browse', label: ACTION_ORIGIN_LABELS.browse },
  { value: 'api', label: ACTION_ORIGIN_LABELS.api },
  { value: 'agent', label: ACTION_ORIGIN_LABELS.agent },
];

interface ActionLogHeaderControlsProps {
  readonly filters: ActionLogFilters;
  readonly secondaryFilterCount: number;
  readonly businessTimezone: string | null;
  readonly onStatusToggle: (status: ActionOperationStatus | undefined) => void;
  readonly onApplySecondaryFilters: (nextSecondary: Omit<ActionLogFilters, 'status'>) => void;
  readonly onResetSecondaryFilters: () => void;
}

/** 独立持有筛选弹层草稿态，避免输入过程中反复更新外壳页头槽位引起整页重渲染。 */
function ActionLogHeaderControls({
  filters,
  secondaryFilterCount,
  businessTimezone,
  onStatusToggle,
  onApplySecondaryFilters,
  onResetSecondaryFilters,
}: ActionLogHeaderControlsProps): ReactElement {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [draft, setDraft] = useState<Omit<ActionLogFilters, 'status'>>({
    startLocal: filters.startLocal,
    endLocal: filters.endLocal,
    action: filters.action,
    object: filters.object,
    actor: filters.actor,
    source: filters.source,
  });
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        setDraft({
          startLocal: filters.startLocal,
          endLocal: filters.endLocal,
          action: filters.action,
          object: filters.object,
          actor: filters.actor,
          source: filters.source,
        });
        setValidationError(null);
      }
      setPopoverOpen(nextOpen);
    },
    [filters],
  );

  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (draft.startLocal && draft.endLocal) {
        const startIso = formatWallTimeToRfc3339(draft.startLocal, businessTimezone);
        const endIso = formatWallTimeToRfc3339(draft.endLocal, businessTimezone);
        if (startIso && endIso && Date.parse(startIso) >= Date.parse(endIso)) {
          setValidationError('截止时刻须晚于起始时刻。');
          return;
        }
      }
      setValidationError(null);
      onApplySecondaryFilters(draft);
      setPopoverOpen(false);
    },
    [businessTimezone, draft, onApplySecondaryFilters],
  );

  const handleReset = useCallback(() => {
    setDraft({
      startLocal: '',
      endLocal: '',
      action: '',
      object: '',
      actor: '',
      source: undefined,
    });
    setValidationError(null);
    onResetSecondaryFilters();
    setPopoverOpen(false);
  }, [onResetSecondaryFilters]);

  return (
    <div className={styles.headerControls}>
      <Popover
        open={popoverOpen}
        onOpenChange={handleOpenChange}
        align="end"
        title="筛选行动记录"
        showClose
        className={styles.filterPopover}
        trigger={
          <Button kind="secondary" size="sm" data-testid="action-log-filter-trigger">
            筛选
            {secondaryFilterCount > 0 && (
              <span className={styles.filterTriggerBadge}>{secondaryFilterCount}</span>
            )}
          </Button>
        }
      >
        <form className={styles.filterForm} onSubmit={handleSubmit}>
          <div className={styles.filterRow}>
            <Input
              label="起始时刻（含）"
              type="datetime-local"
              size="sm"
              value={draft.startLocal}
              onChange={(event) => {
                setValidationError(null);
                setDraft((prev) => ({ ...prev, startLocal: event.target.value }));
              }}
            />
            <Input
              label="截止时刻（不含）"
              type="datetime-local"
              size="sm"
              value={draft.endLocal}
              onChange={(event) => {
                setValidationError(null);
                setDraft((prev) => ({ ...prev, endLocal: event.target.value }));
              }}
            />
            <Input
              label="行动"
              size="sm"
              placeholder="名称或 API 名"
              value={draft.action}
              onChange={(event) => {
                setDraft((prev) => ({ ...prev, action: event.target.value }));
              }}
            />
            <Input
              label="主对象键"
              size="sm"
              monospace
              placeholder="精确主键"
              value={draft.object}
              onChange={(event) => {
                setDraft((prev) => ({ ...prev, object: event.target.value }));
              }}
            />
            <Input
              label="发起人"
              size="sm"
              placeholder="发起人姓名"
              value={draft.actor}
              onChange={(event) => {
                setDraft((prev) => ({ ...prev, actor: event.target.value }));
              }}
            />
            <Select
              label="来源"
              size="sm"
              options={SOURCE_OPTIONS}
              value={draft.source ?? ALL_SOURCE_VALUE}
              onValueChange={(nextValue) => {
                const nextSource: ActionOrigin | undefined =
                  nextValue === 'browse' || nextValue === 'api' || nextValue === 'agent'
                    ? nextValue
                    : undefined;
                setDraft((prev) => ({ ...prev, source: nextSource }));
              }}
            />
          </div>

          {validationError && <ErrorNotice message={validationError} />}

          <div className={styles.filterFooter}>
            <Button kind="ghost" size="sm" onClick={handleReset}>
              重置
            </Button>
            <Button kind="primary" size="sm" type="submit">
              应用
            </Button>
          </div>
        </form>
      </Popover>

      <div
        role="group"
        aria-label="执行结果筛选"
        className={styles.segmented}
        data-testid="action-log-status-segmented"
      >
        <button
          type="button"
          aria-pressed={filters.status === undefined}
          className={cx(
            styles.segmentedBtn,
            filters.status === undefined && styles.segmentedBtnActive,
          )}
          onClick={() => onStatusToggle(undefined)}
        >
          全部
        </button>
        <button
          type="button"
          aria-pressed={filters.status === 'invalid'}
          className={cx(
            styles.segmentedBtn,
            filters.status === 'invalid' && styles.segmentedBtnActive,
          )}
          onClick={() => onStatusToggle('invalid')}
        >
          无效
        </button>
      </div>
    </div>
  );
}

/** 渲染行动记录列表或单条记录详情；进入详情后返回列表时保留筛选条件、分页与滚动位置。 */
export function ActionLogPage({ canReadList }: ActionLogPageProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const businessTimezone = session.settings.businessTimezone;
  const operationId = searchParams.get('operation')?.trim() || null;
  const isDetailMode = Boolean(operationId);

  const scopeResetKey = `${session.member.id}:${session.authzGeneration}:${workspace.selectedDomainValue ?? ''}`;

  const [filters, setFilters] = useState<ActionLogFilters>(EMPTY_FILTERS);
  const [cursorStack, setCursorStack] = useState<readonly (string | undefined)[]>([undefined]);
  const [pageIndex, setPageIndex] = useState(0);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef(0);
  const prevScopeKeyRef = useRef(scopeResetKey);

  // 切换身份、授权代次或工作域时重置分页与滚动位置，避免沿用旧身份分页游标
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeResetKey) {
      return;
    }
    prevScopeKeyRef.current = scopeResetKey;
    setCursorStack([undefined]);
    setPageIndex(0);
    savedScrollTopRef.current = 0;
  }, [scopeResetKey]);

  const currentCursor = cursorStack[pageIndex];

  const queryParams = useMemo<ListActionOperationsParams>(() => {
    const startIso = filters.startLocal
      ? formatWallTimeToRfc3339(filters.startLocal, businessTimezone) ?? undefined
      : undefined;
    const endIso = filters.endLocal
      ? formatWallTimeToRfc3339(filters.endLocal, businessTimezone) ?? undefined
      : undefined;
    return {
      start: startIso,
      end: endIso,
      action: filters.action.trim() || undefined,
      object: filters.object.trim() || undefined,
      actor: filters.actor.trim() || undefined,
      source: filters.source,
      status: filters.status,
      pageSize: LIST_PAGE_SIZE,
      cursor: currentCursor,
    };
  }, [businessTimezone, currentCursor, filters]);

  const listQueryKey = useMemo(
    () => buildActionOperationsListQueryKey(workspace.queryScope, queryParams),
    [queryParams, workspace.queryScope],
  );

  const listQuery = useQuery<ActionOperationPage>({
    queryKey: listQueryKey,
    queryFn: ({ signal }) => listActionOperations(requestClient, queryParams, signal),
    enabled: canReadList && !isDetailMode,
    retry: false,
  });

  // 从详情返回列表时恢复先前的列表滚动位置
  useEffect(() => {
    if (isDetailMode || !canReadList) {
      return;
    }
    const targetScrollTop = savedScrollTopRef.current;
    if (targetScrollTop <= 0) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      if (listScrollRef.current) {
        listScrollRef.current.scrollTop = targetScrollTop;
      }
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [canReadList, isDetailMode]);

  const secondaryFilterCount = useMemo(() => {
    let count = 0;
    if (filters.startLocal) count += 1;
    if (filters.endLocal) count += 1;
    if (filters.action.trim()) count += 1;
    if (filters.object.trim()) count += 1;
    if (filters.actor.trim()) count += 1;
    if (filters.source) count += 1;
    return count;
  }, [filters]);

  const hasAnyFilter = secondaryFilterCount > 0 || filters.status !== undefined;

  const resetPagination = useCallback(() => {
    setCursorStack([undefined]);
    setPageIndex(0);
    savedScrollTopRef.current = 0;
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0;
    }
  }, []);

  const handleStatusToggle = useCallback(
    (nextStatus: ActionOperationStatus | undefined) => {
      setFilters((prev) => {
        if (prev.status === nextStatus) {
          return prev;
        }
        return { ...prev, status: nextStatus };
      });
      resetPagination();
    },
    [resetPagination],
  );

  const handleApplySecondaryFilters = useCallback(
    (nextSecondary: Omit<ActionLogFilters, 'status'>) => {
      setFilters((prev) => ({
        ...nextSecondary,
        status: prev.status,
      }));
      resetPagination();
    },
    [resetPagination],
  );

  const handleResetSecondaryFilters = useCallback(() => {
    setFilters((prev) => ({ ...EMPTY_FILTERS, status: prev.status }));
    resetPagination();
  }, [resetPagination]);

  const handleClearAllFilters = useCallback(() => {
    setFilters(EMPTY_FILTERS);
    resetPagination();
  }, [resetPagination]);

  const handleOpenOperation = useCallback(
    (op: ActionOperation) => {
      savedScrollTopRef.current = listScrollRef.current?.scrollTop ?? 0;
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('operation', op.operationId);
          return next;
        },
        { replace: false },
      );
    },
    [setSearchParams],
  );

  const handleBackToList = useCallback(() => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('operation');
        return next;
      },
      { replace: false },
    );
  }, [setSearchParams]);

  const handleBackToOverview = useCallback(() => {
    void navigate(workspace.buildPathWithDomain('/'));
  }, [navigate, workspace]);

  const handleRowKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTableRowElement>, op: ActionOperation) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        handleOpenOperation(op);
      }
    },
    [handleOpenOperation],
  );

  const { setHeaderSlots } = workspace;

  // 在外壳页头槽位放置筛选与全部/无效切换，避免在内容区重复出现页面标题
  useEffect(() => {
    if (isDetailMode) {
      setHeaderSlots({ title: '行动记录' });
      return;
    }
    if (!canReadList) {
      setHeaderSlots({ title: '行动记录' });
      return;
    }

    setHeaderSlots({
      title: '行动记录',
      primaryActionSlot: (
        <ActionLogHeaderControls
          filters={filters}
          secondaryFilterCount={secondaryFilterCount}
          businessTimezone={businessTimezone}
          onStatusToggle={handleStatusToggle}
          onApplySecondaryFilters={handleApplySecondaryFilters}
          onResetSecondaryFilters={handleResetSecondaryFilters}
        />
      ),
    });
  }, [
    businessTimezone,
    canReadList,
    filters,
    handleApplySecondaryFilters,
    handleResetSecondaryFilters,
    handleStatusToggle,
    isDetailMode,
    secondaryFilterCount,
    setHeaderSlots,
  ]);

  useEffect(() => {
    return () => {
      setHeaderSlots({});
    };
  }, [setHeaderSlots]);

  if (operationId) {
    return (
      <div className={styles.pageRoot}>
        <ActionOperationDetailView
          operationId={operationId}
          canReadList={canReadList}
          onBack={canReadList ? handleBackToList : undefined}
          onBackToOverview={handleBackToOverview}
        />
      </div>
    );
  }

  if (!canReadList) {
    return (
      <div className={styles.pageRoot}>
        <div className={styles.listScroll}>
          <EmptyState
            icon={GLog}
            message="无权访问此页面。"
            action={
              <Button kind="primary" onClick={handleBackToOverview}>
                返回总览
              </Button>
            }
          />
        </div>
      </div>
    );
  }

  const items = listQuery.data?.items ?? [];
  const nextCursor = listQuery.data?.next;
  const hasPrevPage = pageIndex > 0;
  const hasNextPage = Boolean(nextCursor);

  const activeChips: Array<{ readonly key: string; readonly label: string; readonly onRemove: () => void }> = [];
  if (filters.startLocal) {
    activeChips.push({
      key: 'start',
      label: `起：${filters.startLocal.replace('T', ' ')}`,
      onRemove: () => {
        setFilters((prev) => ({ ...prev, startLocal: '' }));
        resetPagination();
      },
    });
  }
  if (filters.endLocal) {
    activeChips.push({
      key: 'end',
      label: `止：${filters.endLocal.replace('T', ' ')}`,
      onRemove: () => {
        setFilters((prev) => ({ ...prev, endLocal: '' }));
        resetPagination();
      },
    });
  }
  if (filters.action.trim()) {
    activeChips.push({
      key: 'action',
      label: `行动：${filters.action.trim()}`,
      onRemove: () => {
        setFilters((prev) => ({ ...prev, action: '' }));
        resetPagination();
      },
    });
  }
  if (filters.object.trim()) {
    activeChips.push({
      key: 'object',
      label: `对象：${filters.object.trim()}`,
      onRemove: () => {
        setFilters((prev) => ({ ...prev, object: '' }));
        resetPagination();
      },
    });
  }
  if (filters.actor.trim()) {
    activeChips.push({
      key: 'actor',
      label: `发起人：${filters.actor.trim()}`,
      onRemove: () => {
        setFilters((prev) => ({ ...prev, actor: '' }));
        resetPagination();
      },
    });
  }
  if (filters.source) {
    activeChips.push({
      key: 'source',
      label: `来源：${ACTION_ORIGIN_LABELS[filters.source]}`,
      onRemove: () => {
        setFilters((prev) => ({ ...prev, source: undefined }));
        resetPagination();
      },
    });
  }

  return (
    <div className={styles.pageRoot} data-testid="action-log-page">
      {activeChips.length > 0 && (
        <div className={styles.activeFiltersBar} aria-label="已启用的筛选条件">
          {activeChips.map((chip) => (
            <span key={chip.key} className={styles.filterChip}>
              <span className={styles.filterChipText}>{chip.label}</span>
              <button
                type="button"
                className={styles.filterChipRemove}
                aria-label={`移除${chip.label}`}
                onClick={chip.onRemove}
              >
                <IconClose size={11} />
              </button>
            </span>
          ))}
          <Button kind="ghost" size="sm" onClick={handleResetSecondaryFilters}>
            清空筛选
          </Button>
        </div>
      )}

      <div ref={listScrollRef} className={styles.listScroll}>
        <div className={styles.listInner}>
        {listQuery.isPending ? (
          <div role="status" className={styles.loadingText}>
            正在加载行动记录…
          </div>
        ) : listQuery.isError ? (
          <div className={styles.stateBox}>
            <ErrorNotice
              message={
                listQuery.error instanceof ApiProblemError
                  ? listQuery.error.problem.detail ||
                    listQuery.error.problem.title ||
                    '加载行动记录失败，请重试。'
                  : '加载行动记录失败，请重试。'
              }
              requestId={
                listQuery.error instanceof ApiProblemError
                  ? (listQuery.error.problem.requestId ?? undefined)
                  : undefined
              }
              action={
                <Button
                  kind="secondary"
                  size="sm"
                  onClick={() => {
                    void listQuery.refetch();
                  }}
                >
                  重试
                </Button>
              }
            />
          </div>
        ) : items.length === 0 ? (
          <div className={styles.stateBox}>
            <EmptyState
              icon={GLog}
              message={hasAnyFilter ? '当前筛选条件下没有行动记录。' : '暂无行动记录。'}
              action={
                hasAnyFilter ? (
                  <Button kind="secondary" size="sm" onClick={handleClearAllFilters}>
                    清空筛选
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <>
            <div className={styles.tableScroll}>
              <table className={styles.table} data-testid="action-log-table">
                <thead>
                  <tr>
                    <th className={styles.colTime}>时间</th>
                    <th className={styles.colAction}>行动</th>
                    <th className={styles.colObject}>对象</th>
                    <th className={styles.colActor}>发起人</th>
                    <th className={styles.colStatus}>结果</th>
                    <th className={styles.colNotify}>通知</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((op) => {
                    const isApplied = op.status === 'applied';
                    const safeRunUrl = resolveSafeExternalHttpUrl(op.runUrl);
                    const progressSummary = summarizeNotificationProgress(op.progress);
                    const fullTime = formatFullTimestamp(op.createdAt, businessTimezone);
                    const objectDisplay = resolveObjectDisplay(op.object, op.objectTitle);
                    const compactRun = op.run ? formatCompactRunId(op.run) : '';
                    const renderRunChip = (withAgentIcon: boolean): ReactElement => {
                      const label = compactRun || (withAgentIcon ? 'Agent' : '');
                      if (compactRun && safeRunUrl) {
                        return (
                          <a
                            href={safeRunUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={styles.runChipLink}
                            onClick={(event) => event.stopPropagation()}
                          >
                            {withAgentIcon && <GAgent size={13} />}
                            <span className={styles.chipText}>{label}</span>
                          </a>
                        );
                      }
                      return (
                        <span className={styles.runChip}>
                          {withAgentIcon && <GAgent size={13} />}
                          <span className={styles.chipText}>{label}</span>
                        </span>
                      );
                    };

                    const renderActorBadge = (): ReactElement | null => {
                      if (op.source === 'agent') {
                        return <span className={styles.actorBadges}>{renderRunChip(true)}</span>;
                      }
                      if (op.source === 'api') {
                        return (
                          <span className={styles.actorBadges}>
                            <span className={styles.originBadge}>
                              <span className={styles.chipText}>
                                {op.application || ACTION_ORIGIN_LABELS.api}
                              </span>
                            </span>
                            {compactRun ? renderRunChip(false) : null}
                          </span>
                        );
                      }
                      if (compactRun) {
                        return <span className={styles.actorBadges}>{renderRunChip(false)}</span>;
                      }
                      return null;
                    };

                    return (
                      <tr
                        key={op.operationId}
                        tabIndex={0}
                        className={styles.tableRow}
                        data-operation-id={op.operationId}
                        onClick={() => handleOpenOperation(op)}
                        onKeyDown={(event) => handleRowKeyDown(event, op)}
                      >
                        <td className={styles.timeCell} title={fullTime}>
                          <div className={styles.timeStack}>
                            <span>{formatCompactTimestamp(op.createdAt, businessTimezone)}</span>
                            <span className={styles.compactActorSub}>
                              <span className={styles.compactActorName} title={op.actor}>
                                {op.actor}
                              </span>
                              {renderActorBadge()}
                            </span>
                          </div>
                        </td>
                        <td className={styles.actionCell} title={op.action}>
                          <span className={styles.actionTitle}>
                            {op.actionName || op.action}
                          </span>
                        </td>
                        <td className={styles.objectCell}>
                          <span
                            className={styles.objectInline}
                            title={
                              objectDisplay.isTitle
                                ? `${objectDisplay.text} · ${objectDisplay.rawKey}`
                                : `${op.objectType} · ${objectDisplay.rawKey}`
                            }
                            data-object-key={objectDisplay.rawKey}
                          >
                            <GObject size={14} className={styles.objectIcon} />
                            <span
                              className={objectDisplay.isTitle ? styles.actorName : styles.mono}
                            >
                              {objectDisplay.text}
                            </span>
                          </span>
                        </td>
                        <td className={styles.actorCell}>
                          <span className={styles.actorInline}>
                            <span className={styles.actorName} title={op.actor}>
                              {op.actor}
                            </span>
                            {renderActorBadge()}
                          </span>
                        </td>
                        <td className={styles.statusCell}>
                          <StatusDot
                            tone={isApplied ? 'ok' : 'bad'}
                            label={isApplied ? '已生效' : '无效'}
                          />
                        </td>
                        <td className={styles.notifyCell} title={progressSummary.detail}>
                          <StatusDot
                            tone={progressSummary.tone}
                            label={progressSummary.label}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {(hasPrevPage || hasNextPage) && (
              <div className={styles.paginationBar} data-testid="action-log-pagination">
                <span>
                  第 {pageIndex + 1} 页 · 本页 {items.length} 条
                </span>
                <div className={styles.paginationActions}>
                  <Button
                    kind="secondary"
                    size="sm"
                    disabled={!hasPrevPage || listQuery.isFetching}
                    onClick={() => {
                      if (pageIndex <= 0) {
                        return;
                      }
                      setPageIndex((prev) => Math.max(0, prev - 1));
                      if (listScrollRef.current) {
                        listScrollRef.current.scrollTop = 0;
                      }
                    }}
                  >
                    上一页
                  </Button>
                  <Button
                    kind="secondary"
                    size="sm"
                    disabled={!hasNextPage || listQuery.isFetching}
                    onClick={() => {
                      if (!nextCursor) {
                        return;
                      }
                      setCursorStack((prev) => {
                        const prefix = prev.slice(0, pageIndex + 1);
                        return [...prefix, nextCursor];
                      });
                      setPageIndex((prev) => prev + 1);
                      if (listScrollRef.current) {
                        listScrollRef.current.scrollTop = 0;
                      }
                    }}
                  >
                    下一页
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
        </div>
      </div>
    </div>
  );
}
