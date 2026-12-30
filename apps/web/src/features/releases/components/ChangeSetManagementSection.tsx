// 可复用的改动单与待办管理区块：供总览与“发布与历史”共用，采用单一筛选层次并入计数，区分我的单、等我审批、可见的已批准与全部可见。
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { toUiError } from '../../../shared/api/accessApi';
import {
  type ChangeSet,
  type ChangeStatus,
  getEditableChangeDomains,
} from '../../../shared/api/changes';
import type { PendingReview } from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { GSearch, IconPlus } from '../../../shared/ui/icons';
import { Input } from '../../../shared/ui/Input';
import { Select } from '../../../shared/ui/Select';
import { Tabs, type TabItem } from '../../../shared/ui/Tabs';
import { useChangeList } from '../hooks/useChangeList';
import { useChangeSummary } from '../hooks/useChangeSummary';
import { usePendingReviews } from '../hooks/usePendingReviews';
import { AbandonChangeDialog } from './AbandonChangeDialog';
import { ChangeDetailEditor } from './ChangeDetailEditor';
import { ChangeSetList } from './ChangeSetList';
import { CreateChangeDialog } from './CreateChangeDialog';
import { PendingTasksList } from './PendingTasksList';
import { ReopenChangeDialog } from './ReopenChangeDialog';
import { TransferChangeDialog } from './TransferChangeDialog';
import styles from './ChangeSetManagementSection.module.css';

export type ChangeListMode = 'mine' | 'awaiting' | 'visible_approved' | 'all';
export type AwaitingSubview = 'changes' | 'tasks';

export interface ChangeSetManagementSectionProps {
  /** overview 模式展示区块标题与新建按钮；releases 模式由页头承接主操作。 */
  variant: 'overview' | 'releases';
  /** 外部受控打开新建弹窗（供发布与历史页头主按钮触发）。 */
  externalCreateOpen?: boolean;
  onExternalCreateOpenChange?: (open: boolean) => void;
  /** 供 /releases 页面用 URL 查询参数恢复并同步列表模式、待审子视图与状态筛选。 */
  controlledMode?: ChangeListMode;
  controlledAwaitingSubview?: AwaitingSubview;
  controlledStatus?: ChangeStatus;
  onNavigationStateChange?: (next: {
    mode: ChangeListMode;
    awaitingSubview: AwaitingSubview;
    status: ChangeStatus;
  }) => void;
  /** 供 /releases 页内深链打开改动单送审/审批/合并详情，不覆盖当前工作草稿 ?change=。 */
  onOpenReviewDetail?: (
    changeId: string,
    options?: { version?: number; taskId?: string; mergeBatchId?: string },
  ) => void;
  /** 供 /releases 页内深链打开正整数发布号对应的发布记录详情。 */
  onOpenReleaseDetail?: (release: number) => void;
}

interface InspectedEntry {
  change: ChangeSet;
  scopeKey: string;
}

function isManagedStatus(value: string): value is ChangeStatus {
  return (
    value === 'draft' ||
    value === 'in_review' ||
    value === 'rejected' ||
    value === 'approved' ||
    value === 'published' ||
    value === 'abandoned'
  );
}

/** 渲染单一筛选层次的改动单与待审批工作区，计数并入对应可点击筛选项，可按权限打开已批准列表。 */
export function ChangeSetManagementSection({
  variant,
  externalCreateOpen,
  onExternalCreateOpenChange,
  controlledMode,
  controlledAwaitingSubview,
  controlledStatus,
  onNavigationStateChange,
  onOpenReviewDetail,
  onOpenReleaseDetail,
}: ChangeSetManagementSectionProps): ReactElement {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const navigate = useNavigate();
  const { setInspector } = workspace;

  const editableDomains = useMemo(() => getEditableChangeDomains(session), [session]);
  const canCreate = editableDomains.length > 0;
  const canToggleAllScope = session.member.isAdmin;
  const isAnyDomainOwner = useMemo(
    () => session.domains.some((domain) => domain.isOwner),
    [session.domains],
  );

  const summaryQuery = useChangeSummary(true);
  const summary = summaryQuery.summary;

  // 非管理员的域负责人（或存在主域可发布单时）支持查看服务端裁剪的可见已批准单，不与本人 mine 已批准混同
  const canViewVisibleApproved =
    !canToggleAllScope &&
    (isAnyDomainOwner || Boolean(summary && summary.approvedForRelease > 0));

  const [internalMode, setInternalMode] = useState<ChangeListMode>('mine');
  const [internalAwaitingSubview, setInternalAwaitingSubview] =
    useState<AwaitingSubview>('changes');

  const rawMode = controlledMode ?? internalMode;
  const activeMode: ChangeListMode =
    rawMode === 'all' && !canToggleAllScope
      ? 'mine'
      : rawMode === 'visible_approved' && !canViewVisibleApproved
        ? 'mine'
        : rawMode;
  const awaitingSubview: AwaitingSubview =
    controlledAwaitingSubview ?? internalAwaitingSubview;

  const pageSize = variant === 'overview' ? 10 : 20;

  const mainList = useChangeList({
    viewId: variant === 'overview' ? 'overview-changes' : 'releases-changes',
    pageSize,
    defaultScope: activeMode === 'all' ? 'all' : 'mine',
    defaultStatus: controlledStatus ?? 'draft',
    awaitingMe: false,
    enabled: activeMode === 'mine' || activeMode === 'all',
  });

  const awaitingList = useChangeList({
    viewId: variant === 'overview' ? 'overview-awaiting-changes' : 'releases-awaiting-changes',
    pageSize,
    defaultScope: 'mine',
    defaultStatus: 'in_review',
    awaitingMe: true,
    enabled: activeMode === 'awaiting' && awaitingSubview === 'changes',
  });

  const visibleApprovedList = useChangeList({
    viewId: variant === 'overview' ? 'overview-visible-approved' : 'releases-visible-approved',
    pageSize,
    defaultScope: 'all',
    defaultStatus: 'approved',
    visibleApproved: true,
    enabled: activeMode === 'visible_approved',
  });

  const pendingTasks = usePendingReviews({
    pageSize,
    enabled: activeMode === 'awaiting' && awaitingSubview === 'tasks',
  });

  const { setScope: setMainScope, setStatus: setMainStatus } = mainList;

  // 当 /releases 通过 URL 参数切换模式或状态（如后退、刷新）时同步内部列表查询条件
  useEffect(() => {
    if (activeMode !== 'mine' && activeMode !== 'all') {
      return;
    }
    const targetScope = activeMode === 'all' ? 'all' : 'mine';
    if (mainList.scope !== targetScope) {
      setMainScope(targetScope);
    }
  }, [activeMode, mainList.scope, setMainScope]);

  useEffect(() => {
    if ((activeMode !== 'mine' && activeMode !== 'all') || !controlledStatus) {
      return;
    }
    if (mainList.status !== controlledStatus) {
      setMainStatus(controlledStatus);
    }
  }, [activeMode, controlledStatus, mainList.status, setMainStatus]);

  const [internalCreateOpen, setInternalCreateOpen] = useState(false);
  const [inspectedEntry, setInspectedEntry] = useState<InspectedEntry | null>(null);
  const [reopenTarget, setReopenTarget] = useState<ChangeSet | null>(null);
  const [transferTarget, setTransferTarget] = useState<ChangeSet | null>(null);
  const [abandonTarget, setAbandonTarget] = useState<ChangeSet | null>(null);

  const isCreateControlled = externalCreateOpen !== undefined;
  const createOpen = isCreateControlled ? externalCreateOpen : internalCreateOpen;
  const setCreateOpen = useCallback(
    (nextOpen: boolean) => {
      if (isCreateControlled) {
        onExternalCreateOpenChange?.(nextOpen);
      } else {
        setInternalCreateOpen(nextOpen);
      }
    },
    [isCreateControlled, onExternalCreateOpenChange],
  );

  const updateNavigationState = useCallback(
    (next: {
      mode: ChangeListMode;
      awaitingSubview: AwaitingSubview;
      status: ChangeStatus;
    }) => {
      const safeMode: ChangeListMode =
        next.mode === 'all' && !canToggleAllScope
          ? 'mine'
          : next.mode === 'visible_approved' && !canViewVisibleApproved
            ? 'mine'
            : next.mode;
      if (controlledMode === undefined) {
        setInternalMode(safeMode);
      }
      if (controlledAwaitingSubview === undefined) {
        setInternalAwaitingSubview(next.awaitingSubview);
      }
      if (safeMode === 'mine' || safeMode === 'all') {
        const nextScope = safeMode === 'all' ? 'all' : 'mine';
        if (mainList.scope !== nextScope) {
          setMainScope(nextScope);
        }
        if (mainList.status !== next.status) {
          setMainStatus(next.status);
        }
      }
      onNavigationStateChange?.({
        mode: safeMode,
        awaitingSubview: next.awaitingSubview,
        status: next.status,
      });
    },
    [
      canToggleAllScope,
      canViewVisibleApproved,
      controlledAwaitingSubview,
      controlledMode,
      mainList.scope,
      mainList.status,
      onNavigationStateChange,
      setMainScope,
      setMainStatus,
    ],
  );

  const openReviewDetail = useCallback(
    (changeId: string, options?: { version?: number; taskId?: string; mergeBatchId?: string }) => {
      setInspectedEntry(null);
      if (onOpenReviewDetail) {
        onOpenReviewDetail(changeId, options);
        return;
      }
      const query = new URLSearchParams();
      query.set('review', changeId);
      if (options?.version !== undefined) {
        query.set('version', String(options.version));
      }
      if (options?.taskId) {
        query.set('task', options.taskId);
      }
      if (options?.mergeBatchId) {
        query.set('merge', options.mergeBatchId);
      }
      void navigate(workspace.buildPathWithDomain(`/releases?${query.toString()}`));
    },
    [navigate, onOpenReviewDetail, workspace],
  );

  const openReleaseDetail = useCallback(
    (release: number) => {
      setInspectedEntry(null);
      if (onOpenReleaseDetail) {
        onOpenReleaseDetail(release);
        return;
      }
      void navigate(workspace.buildPathWithDomain(`/releases?tab=history&release=${release}`));
    },
    [navigate, onOpenReleaseDetail, workspace],
  );

  // 页头切到另一张单、主动离开或切换域/作用域时，及时关闭原检查栏与操作弹框，防止旧目标误导用户
  const prevRequestedChangeRef = useRef<string | null>(activeChange.requestedChangeId);
  const prevScopeKeyRef = useRef<string>(activeChange.scopeKey);

  useEffect(() => {
    const scopeChanged = prevScopeKeyRef.current !== activeChange.scopeKey;
    const requestedChanged = prevRequestedChangeRef.current !== activeChange.requestedChangeId;
    prevScopeKeyRef.current = activeChange.scopeKey;
    prevRequestedChangeRef.current = activeChange.requestedChangeId;

    if (scopeChanged) {
      setInspectedEntry(null);
      setReopenTarget(null);
      setTransferTarget(null);
      setAbandonTarget(null);
      return;
    }
    if (requestedChanged) {
      setInspectedEntry(null);
    }
  }, [activeChange.requestedChangeId, activeChange.scopeKey]);

  const activeChangeList =
    activeMode === 'awaiting'
      ? awaitingList
      : activeMode === 'visible_approved'
        ? visibleApprovedList
        : mainList;

  // 仅当服务端已确认当前单或列表刷新命中同一张单时更新检查栏展示快照，不混入其他单标题
  const syncedInspected = useMemo<InspectedEntry | null>(() => {
    if (!inspectedEntry) {
      return null;
    }
    const target = inspectedEntry.change;
    if (
      (activeChange.status === 'ready' || activeChange.status === 'readonly') &&
      activeChange.change &&
      activeChange.change.id === target.id &&
      activeChange.scopeKey === inspectedEntry.scopeKey &&
      activeChange.change.revision >= target.revision
    ) {
      return { change: activeChange.change, scopeKey: inspectedEntry.scopeKey };
    }
    const fromList = activeChangeList.items.find((item) => item.id === target.id);
    if (fromList && fromList.revision >= target.revision) {
      return { change: fromList, scopeKey: inspectedEntry.scopeKey };
    }
    return inspectedEntry;
  }, [
    inspectedEntry,
    activeChangeList.items,
    activeChange.status,
    activeChange.change,
    activeChange.scopeKey,
  ]);

  // 挂载非模态右侧检查栏用于编辑标题说明或查看详情，保存期间仍可继续输入或切换列表中的其他单
  useEffect(() => {
    if (!syncedInspected) {
      setInspector(null);
      return;
    }
    const current = syncedInspected.change;
    const isEditable = current.status === 'draft' && current.operations.includes('edit');
    setInspector({
      open: true,
      title: isEditable ? '编辑改动单' : '改动单详情',
      description: current.title,
      mode: 'pinned',
      modal: false,
      onOpenChange: (nextOpen) => {
        if (!nextOpen) {
          setInspectedEntry(null);
        }
      },
      content: (
        <ChangeDetailEditor
          key={`${syncedInspected.scopeKey}:${current.id}`}
          change={current}
          capturedScopeKey={syncedInspected.scopeKey}
          onClose={() => setInspectedEntry(null)}
          onRequestTransfer={(target) => setTransferTarget(target)}
          onRequestAbandon={(target) => setAbandonTarget(target)}
        />
      ),
    });
  }, [syncedInspected, setInspector]);

  useEffect(() => {
    return () => {
      setInspector(null);
    };
  }, [setInspector]);

  const listError = activeChangeList.error
    ? toUiError(activeChangeList.error, '读取改动单列表失败，请重试。')
    : null;
  const tasksError = pendingTasks.error
    ? toUiError(pendingTasks.error, '读取待审批任务失败，请重试。')
    : null;

  let headingText = '我的改动单';
  if (activeMode === 'awaiting') {
    headingText = '等我审批';
  } else if (activeMode === 'visible_approved') {
    headingText = '可见的已批准改动单';
  } else if (activeMode === 'all') {
    headingText = '全部可见改动单';
  }

  // 仅使用服务端已核验通过的当前激活单 ID 标识列表“当前”行，不用 URL 参数或缓存代替
  const verifiedActiveChangeId =
    activeChange.status === 'ready' || activeChange.status === 'readonly'
      ? activeChange.id
      : null;

  // 首次无单与初次加载草稿时避免出现两个新建入口（总览留在空状态内，发布页留在页头主按钮处）
  const hideOverviewHeaderCreate =
    variant === 'overview' &&
    (activeMode === 'mine' || activeMode === 'all') &&
    !listError &&
    !mainList.appliedSearch &&
    mainList.status === 'draft' &&
    (mainList.isLoading || mainList.items.length === 0);
  const showOverviewHeaderCreate = variant === 'overview' && canCreate && !hideOverviewHeaderCreate;
  const showEmptyCreateAction =
    variant === 'overview' && canCreate && (activeMode === 'mine' || activeMode === 'all');

  // 计数严格按来源并入对应筛选项：“我的”仅绑定本人草稿/审批中/已驳回，绝不将主域可发布数冒充为本人已批准数
  const statusTabs = useMemo<TabItem[]>(() => {
    const showMineCounts = activeMode === 'mine' && summary !== null;
    return [
      { id: 'draft', label: '草稿', count: showMineCounts ? summary.drafts : undefined },
      { id: 'in_review', label: '审批中', count: showMineCounts ? summary.inReview : undefined },
      { id: 'rejected', label: '已驳回', count: showMineCounts ? summary.rejected : undefined },
      { id: 'approved', label: '已批准' },
      { id: 'published', label: '已发布' },
      { id: 'abandoned', label: '已放弃' },
    ];
  }, [activeMode, summary]);

  const awaitingTabs = useMemo<TabItem[]>(
    () => [
      {
        id: 'changes',
        label: '待审改动单',
        count: summary ? summary.pendingChanges : undefined,
      },
      {
        id: 'tasks',
        label: '待审任务',
        count: summary ? summary.pendingTasks : undefined,
      },
    ],
    [summary],
  );

  function handleOpenPendingTask(task: PendingReview): void {
    openReviewDetail(task.changeId, { version: task.version, taskId: task.id });
  }

  const awaitingAriaLabel = summary
    ? `等我审批，${summary.pendingTasks} 项任务，涉及 ${summary.pendingChanges} 张改动单`
    : '等我审批';

  return (
    <section
      aria-label={headingText}
      data-testid={variant === 'overview' ? 'overview-changes-section' : 'releases-changes-section'}
      className={styles.section}
    >
      {variant === 'overview' && (
        <div className={styles.headerRow}>
          <h2 className={styles.heading}>{headingText}</h2>
          {showOverviewHeaderCreate && (
            <div className={styles.headerActions}>
              <Button
                kind="primary"
                size="sm"
                icon={IconPlus}
                data-testid="overview-create-change"
                onClick={() => setCreateOpen(true)}
              >
                新建改动单
              </Button>
            </div>
          )}
        </div>
      )}

      <div className={styles.toolbar}>
        <div className={styles.scopeCluster}>
          <div role="group" aria-label="视图范围" className={styles.scopeSwitch}>
            <button
              type="button"
              aria-pressed={activeMode === 'mine'}
              data-testid="change-scope-mine"
              className={cx(
                styles.scopeButton,
                activeMode === 'mine' && styles.scopeButtonActive,
              )}
              onClick={() =>
                updateNavigationState({
                  mode: 'mine',
                  awaitingSubview,
                  status: mainList.status,
                })
              }
            >
              我的
            </button>
            <button
              type="button"
              aria-pressed={activeMode === 'awaiting'}
              aria-label={awaitingAriaLabel}
              data-testid="change-scope-awaiting"
              className={cx(
                styles.scopeButton,
                activeMode === 'awaiting' && styles.scopeButtonActive,
              )}
              onClick={() =>
                updateNavigationState({
                  mode: 'awaiting',
                  awaitingSubview: variant === 'releases' && activeMode !== 'awaiting' && summary?.pendingTasks
                    ? 'tasks'
                    : awaitingSubview,
                  status: mainList.status,
                })
              }
            >
              <span>等我审批</span>
              {summary !== null && (
                <span
                  data-testid="summary-awaiting-value"
                  className={cx(
                    styles.scopeCount,
                    summary.pendingTasks > 0 && styles.scopeCountAccent,
                  )}
                >
                  {summary.pendingTasks > 0
                    ? `${summary.pendingTasks} 项 / ${summary.pendingChanges} 单`
                    : '0'}
                </span>
              )}
            </button>
            {canViewVisibleApproved && (
              <button
                type="button"
                aria-pressed={activeMode === 'visible_approved'}
                data-testid="change-scope-visible-approved"
                className={cx(
                  styles.scopeButton,
                  activeMode === 'visible_approved' && styles.scopeButtonActive,
                )}
                onClick={() =>
                  updateNavigationState({
                    mode: 'visible_approved',
                    awaitingSubview,
                    status: 'approved',
                  })
                }
              >
                已批准
              </button>
            )}
            {canToggleAllScope && (
              <button
                type="button"
                aria-pressed={activeMode === 'all'}
                data-testid="change-scope-all"
                className={cx(
                  styles.scopeButton,
                  activeMode === 'all' && styles.scopeButtonActive,
                )}
                onClick={() =>
                  updateNavigationState({
                    mode: 'all',
                    awaitingSubview,
                    status: mainList.status,
                  })
                }
              >
                全部可见
              </button>
            )}
          </div>

          {variant === 'releases' && activeMode !== 'visible_approved' && (
            <Select
              className={styles.filterSelect}
              size="sm"
              aria-label={activeMode === 'awaiting' ? '等我审批视图切换' : '改动单状态筛选'}
              value={activeMode === 'awaiting' ? awaitingSubview : mainList.status}
              options={(activeMode === 'awaiting' ? awaitingTabs : statusTabs).map(({ id, label, count }) => ({
                value: id,
                label: count === undefined ? label : `${label}（${count}）`,
              }))}
              onValueChange={(next) => {
                if (!next) return;
                if (next === 'changes' || next === 'tasks') {
                  updateNavigationState({ mode: 'awaiting', awaitingSubview: next, status: mainList.status });
                } else if (isManagedStatus(next)) {
                  updateNavigationState({ mode: activeMode, awaitingSubview, status: next });
                }
              }}
            />
          )}

          {summary && summary.approvedForRelease > 0 && (
            <button
              type="button"
              className={styles.publishableFact}
              data-testid="summary-publishable-fact"
              aria-label={`待我发布 ${summary.approvedForRelease} 单，查看已批准的改动单`}
              onClick={() => {
                if (canToggleAllScope) mainList.clearSearch();
                else visibleApprovedList.clearSearch();
                updateNavigationState({
                  mode: canToggleAllScope ? 'all' : 'visible_approved',
                  awaitingSubview,
                  status: 'approved',
                });
              }}
            >
              待我发布 <span className={styles.publishableCount}>{summary.approvedForRelease}</span>
            </button>
          )}

          {Boolean(summaryQuery.error) && !summary && (
            <span className={styles.summaryRetry}>
              <span>待办计数加载失败</span>
              <button
                type="button"
                className={styles.inlineRetryButton}
                onClick={() => {
                  void summaryQuery.refetch();
                }}
              >
                重试
              </button>
            </span>
          )}
        </div>

        {!(activeMode === 'awaiting' && awaitingSubview === 'tasks') && (
          <div className={styles.searchGroup}>
            <div className={styles.searchInputWrap}>
              <Input
                size="sm"
                leadingIcon={GSearch}
                aria-label="按标题搜索改动单"
                placeholder="按标题搜索改动单"
                value={activeChangeList.searchInput}
                onChange={(event) => activeChangeList.setSearchInput(event.target.value)}
                onCompositionStart={activeChangeList.onCompositionStart}
                onCompositionEnd={(event) =>
                  activeChangeList.onCompositionEnd(event.currentTarget.value)
                }
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    activeChangeList.commitSearchNow();
                  }
                }}
              />
            </div>
            {activeChangeList.searchInput && (
              <Button size="sm" kind="ghost" onClick={activeChangeList.clearSearch}>
                清除
              </Button>
            )}
          </div>
        )}
      </div>

      {variant === 'overview' && activeMode !== 'visible_approved' && (
        <div className={styles.subTabsRow}>
          {activeMode === 'awaiting' ? (
            <Tabs
              aria-label="等我审批视图切换"
              items={awaitingTabs}
              value={awaitingSubview}
              onValueChange={(next) => {
                if (next === 'changes' || next === 'tasks') {
                  updateNavigationState({
                    mode: 'awaiting',
                    awaitingSubview: next,
                    status: mainList.status,
                  });
                }
              }}
            />
          ) : (
            <Tabs
              aria-label="改动单状态筛选"
              items={statusTabs}
              value={mainList.status}
              onValueChange={(next) => {
                if (isManagedStatus(next)) {
                  updateNavigationState({
                    mode: activeMode,
                    awaitingSubview,
                    status: next,
                  });
                }
              }}
            />
          )}
        </div>
      )}

      {activeMode === 'awaiting' && awaitingSubview === 'tasks' ? (
        tasksError ? (
          <ErrorNotice
            message={tasksError.message}
            requestId={tasksError.requestId ?? undefined}
            action={
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  void pendingTasks.refetch();
                }}
              >
                重试
              </Button>
            }
          />
        ) : (
          <PendingTasksList
            items={pendingTasks.items}
            isLoading={pendingTasks.isLoading}
            isFetching={pendingTasks.isFetching}
            isResultsStale={pendingTasks.isResultsStale}
            pageIndex={pendingTasks.pageIndex}
            hasPrevPage={pendingTasks.hasPrevPage}
            hasNextPage={pendingTasks.hasNextPage}
            onOpenTask={handleOpenPendingTask}
            onPrevPage={pendingTasks.goPrevPage}
            onNextPage={pendingTasks.goNextPage}
          />
        )
      ) : listError ? (
        <ErrorNotice
          message={listError.message}
          requestId={listError.requestId ?? undefined}
          action={
            <Button
              size="sm"
              kind="secondary"
              onClick={() => {
                void activeChangeList.refetch();
              }}
            >
              重试
            </Button>
          }
        />
      ) : (
        <ChangeSetList
          reviewOnTitle={variant === 'releases'}
          items={activeChangeList.items}
          statusFilter={
            activeMode === 'awaiting'
              ? 'in_review'
              : activeMode === 'visible_approved'
                ? 'approved'
                : mainList.status
          }
          awaitingMe={activeMode === 'awaiting'}
          visibleApproved={activeMode === 'visible_approved'}
          showAuthor={activeMode !== 'mine'}
          activeChangeId={verifiedActiveChangeId}
          inspectedChangeId={syncedInspected?.change.id ?? null}
          appliedSearch={activeChangeList.appliedSearch}
          isLoading={activeChangeList.isLoading}
          isFetching={activeChangeList.isFetching}
          isResultsStale={activeChangeList.isResultsStale}
          pageIndex={activeChangeList.pageIndex}
          hasPrevPage={activeChangeList.hasPrevPage}
          hasNextPage={activeChangeList.hasNextPage}
          showEmptyCreateAction={showEmptyCreateAction}
          onSelectChange={(target) => {
            activeChange.selectChange(target.id);
          }}
          onLeaveChange={activeChange.leaveChange}
          onInspectChange={(target) => {
            setInspectedEntry({ change: target, scopeKey: activeChange.scopeKey });
          }}
          onOpenReview={(target) => {
            openReviewDetail(target.id);
          }}
          onOpenMergeBatch={(target, batchId) => {
            openReviewDetail(target.id, { mergeBatchId: batchId });
          }}
          onOpenReleaseDetail={openReleaseDetail}
          onReopenChange={(target) => {
            setReopenTarget(target);
          }}
          onTransferChange={(target) => {
            setTransferTarget(target);
          }}
          onAbandonChange={(target) => {
            setAbandonTarget(target);
          }}
          onPrevPage={activeChangeList.goPrevPage}
          onNextPage={activeChangeList.goNextPage}
          onClearSearch={activeChangeList.clearSearch}
          onCreateChange={() => setCreateOpen(true)}
        />
      )}

      <CreateChangeDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={() => {
          mainList.clearSearch();
          updateNavigationState({
            mode: 'mine',
            awaitingSubview,
            status: 'draft',
          });
        }}
      />

      <ReopenChangeDialog
        change={reopenTarget}
        onClose={() => setReopenTarget(null)}
        onReopened={(receipt) => {
          if (inspectedEntry?.change.id === receipt.id) {
            setInspectedEntry(null);
          }
        }}
      />

      <TransferChangeDialog
        change={transferTarget}
        onClose={() => setTransferTarget(null)}
        onTransferred={(transferredId) => {
          if (inspectedEntry?.change.id === transferredId) {
            setInspectedEntry(null);
          }
        }}
      />

      <AbandonChangeDialog
        change={abandonTarget}
        onClose={() => setAbandonTarget(null)}
        onAbandoned={(abandonedId) => {
          if (inspectedEntry?.change.id === abandonedId) {
            setInspectedEntry(null);
          }
        }}
      />
    </section>
  );
}
