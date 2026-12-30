// 健康检查主页面：沿用工作台页头与改动单切换，以单一计数筛选栏与紧凑问题行展示当前清单或指定报告，支持字段定位往返与提醒暂缓。
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import {
  useAuthenticatedSession,
  useSessionState,
} from '../../app/session/SessionContext';
import {
  useActiveChange,
  useWorkspace,
  useWritableChange,
} from '../../app/WorkspaceContext';
import {
  canAccessChanges,
  formatChangeTimestamp,
  formatReleaseLabel,
  resolveDomainName,
} from '../../shared/api/changes';
import { canEditDefinitionsForDomainId } from '../../shared/api/definitions';
import {
  type HealthFinding,
  type HealthFixNavigationState,
  readHealthReturnedNavigationState,
} from '../../shared/api/healthChecks';
import { domainColor } from '../../shared/domainColor';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GHealth,
  IconRefresh,
  Select,
  type SelectOption,
  StatusDot,
  Switch,
} from '../../shared/ui';
import { HealthFindingRow } from './HealthFindingRow';
import {
  CHECK_STAGE_LABELS,
  CHECK_STATE_META,
  resolveHealthFixRoute,
} from './healthModel';
import { HealthResourcePicker } from './HealthResourcePicker';
import { HealthSnoozeDialog } from './HealthSnoozeDialog';
import { getScopedHealthView, type HealthScopeDescriptor } from './healthStore';
import { useHealthChecks } from './useHealthChecks';
import styles from './HealthPage.module.css';

const ALL_VISIBLE_DOMAINS_VALUE = '__all_visible__';
const WORKBENCH_SCROLL_SELECTOR = '[data-inspector-content="true"]';

/** 定位健康检查列表的实际滚动容器：优先使用自身产生溢出的列表容器，否则向上定位工作台内容滚动容器。 */
function resolveHealthScrollContainer(listEl: HTMLElement | null): HTMLElement | null {
  if (!listEl) {
    return null;
  }
  if (listEl.scrollHeight > listEl.clientHeight + 1) {
    return listEl;
  }
  return listEl.closest<HTMLElement>(WORKBENCH_SCROLL_SELECTOR) ?? listEl;
}

/** 读取健康检查列表当前的真实纵向滚动位置。 */
function readHealthScrollTop(listEl: HTMLElement | null): number {
  if (!listEl) {
    return 0;
  }
  if (listEl.scrollTop > 0) {
    return listEl.scrollTop;
  }
  const outer = listEl.closest<HTMLElement>(WORKBENCH_SCROLL_SELECTOR);
  return outer ? outer.scrollTop : listEl.scrollTop;
}

/** 将列表与外部复用滚动容器统一归顶，避免跨路由复用或主动筛选翻页后停留在旧位置。 */
function resetHealthScrollTop(listEl: HTMLElement | null): void {
  if (!listEl) {
    return;
  }
  if (listEl.scrollTop !== 0) {
    listEl.scrollTop = 0;
  }
  const outer = listEl.closest<HTMLElement>(WORKBENCH_SCROLL_SELECTOR);
  if (outer && outer.scrollTop !== 0) {
    outer.scrollTop = 0;
  }
}

/** 渲染健康检查工作区：单处主动作、合并计数筛选栏与无冗余提示。 */
export function HealthPage(): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const {
    activeDomain,
    buildPathWithDomain,
    isAllDomainsSelected,
    selectedDomainValue,
    setHeaderSlots,
    setInspector,
  } = workspace;

  const activeChangeId = activeChange.id;
  const activeChangeState = activeChange.status;
  const activeChangeRequestedId = activeChange.requestedChangeId;
  const activeChangeRevision = activeChange.revision;
  const activeChangeTitle = activeChange.change?.title ?? null;
  const activeChangeStatusValue = activeChange.changeStatus;
  const selectChange = activeChange.selectChange;
  const refreshActiveChange = activeChange.refresh;
  const hasWritableChange = Boolean(writableChange);

  const specificRunId = searchParams.get('run')?.trim() || null;
  const businessTimezone = session.settings.businessTimezone;

  useEffect(() => {
    setInspector(null);
  }, [setInspector]);

  const returnedInfo = useMemo(
    () => readHealthReturnedNavigationState(location.state),
    [location.state],
  );

  // 查看 ?run= 期间主动切换业务域或改动单时退出旧报告，避免跨范围混用
  const interactiveScopeSig = `${selectedDomainValue ?? ''}|${activeChangeRequestedId ?? ''}`;
  const prevInteractiveScopeRef = useRef(interactiveScopeSig);
  useEffect(() => {
    if (prevInteractiveScopeRef.current === interactiveScopeSig) {
      return;
    }
    prevInteractiveScopeRef.current = interactiveScopeSig;
    if (specificRunId) {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete('run');
          return next;
        },
        { replace: true },
      );
    }
  }, [interactiveScopeSig, specificRunId, setSearchParams]);

  const scope = useMemo<HealthScopeDescriptor>(
    () => ({
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainScope: selectedDomainValue,
      release: sessionState.currentRelease,
      changeSetId: activeChangeRequestedId,
    }),
    [
      session.member.id,
      session.authzGeneration,
      selectedDomainValue,
      sessionState.currentRelease,
      activeChangeRequestedId,
    ],
  );

  const health = useHealthChecks({ scope, specificRunId });

  const markReturnedAfterEdit = health.markReturnedAfterEdit;
  useEffect(() => {
    if (!returnedInfo) {
      return;
    }
    if (returnedInfo.didEdit) {
      markReturnedAfterEdit();
      if (activeChangeRequestedId) {
        void refreshActiveChange();
      }
    }
    void navigate(`${location.pathname}${location.search}`, {
      replace: true,
      state: null,
    });
  }, [
    returnedInfo,
    markReturnedAfterEdit,
    activeChangeRequestedId,
    refreshActiveChange,
    navigate,
    location.pathname,
    location.search,
  ]);

  const [snoozeTarget, setSnoozeTarget] = useState<HealthFinding | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const restoredScrollKeyRef = useRef<string | null>(null);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const selectFindingKey = health.selectFindingKey;
  const recordScrollTop = health.recordScrollTop;
  const isSpecificRunMode = health.isSpecificRun;
  const currentRun = health.report?.run ?? null;
  const currentRunId = currentRun?.runId ?? null;
  const currentRunChangeId = currentRun?.changeId ?? null;
  const findings = health.report?.items ?? [];
  const hasFindings = findings.length > 0;
  const isBlocked = Boolean(health.blockedState);
  const hasReadError = Boolean(health.readError);

  // 仅在当前清单已退出加载/阻断且列表项挂载就绪后恢复真实容器滚动位，避免提前消耗恢复标记或抢占用户手动滚动
  useEffect(() => {
    if (isSpecificRunMode) {
      restoredScrollKeyRef.current = null;
      return;
    }
    if (isBlocked || health.isLoading || hasReadError || !hasFindings) {
      return;
    }
    const restoreKey = `${health.scopeKey}:${health.pageIndex}`;
    if (restoredScrollKeyRef.current === restoreKey) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      const listEl = listScrollRef.current;
      if (!listEl || !listEl.isConnected) {
        return;
      }
      const targetScrollTop = getScopedHealthView(scopeRef.current).scrollTop;
      if (targetScrollTop > 0) {
        const container = resolveHealthScrollContainer(listEl);
        if (container) {
          container.scrollTop = targetScrollTop;
        }
      } else {
        resetHealthScrollTop(listEl);
      }
      restoredScrollKeyRef.current = restoreKey;
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [
    isSpecificRunMode,
    isBlocked,
    health.isLoading,
    hasReadError,
    hasFindings,
    health.scopeKey,
    health.pageIndex,
  ]);

  // 切换到指定运行报告或在其内部翻页时归顶，避免沿用先前滚动位置
  const specificRunScrollKey = isSpecificRunMode
    ? `${specificRunId ?? ''}:${health.pageIndex}`
    : null;
  useEffect(() => {
    if (!specificRunScrollKey) {
      return;
    }
    resetHealthScrollTop(listScrollRef.current);
  }, [specificRunScrollKey]);

  // 从 ?run= 退出时，若当前地址栏挂着非草稿改动单则同步清理 ?change=，避免向 /health/findings 发出无效请求
  const exitSpecificRun = useCallback(() => {
    const hasNonDraftChange = Boolean(
      activeChangeRequestedId &&
        activeChangeStatusValue &&
        activeChangeStatusValue !== 'draft',
    );
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('run');
        if (hasNonDraftChange) {
          next.delete('change');
        }
        return next;
      },
      { replace: false },
    );
  }, [activeChangeRequestedId, activeChangeStatusValue, setSearchParams]);

  const openRunReport = useCallback(
    (runId: string) => {
      if (!isSpecificRunMode) {
        recordScrollTop(readHealthScrollTop(listScrollRef.current));
      }
      resetHealthScrollTop(listScrollRef.current);
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set('run', runId);
        return next;
      });
    },
    [isSpecificRunMode, recordScrollTop, setSearchParams],
  );

  const triggerRerunRef = useRef(health.triggerRerun);
  triggerRerunRef.current = health.triggerRerun;
  const exitSpecificRunRef = useRef(exitSpecificRun);
  exitSpecificRunRef.current = exitSpecificRun;
  const recordScrollTopRef = useRef(recordScrollTop);
  recordScrollTopRef.current = recordScrollTop;

  const isRerunSubmitting = health.rerunPlan?.status === 'submitting';
  const isRerunUncertain = health.rerunPlan?.status === 'uncertain';
  const isCheckBusy = isRerunSubmitting || Boolean(health.evaluated.activeProgressRun);

  const isPublishedCurrentList =
    !health.isSpecificRun &&
    !activeChangeRequestedId &&
    activeChangeState === 'none' &&
    !isBlocked;
  const headerTitle = isPublishedCurrentList ? '健康检查 · 已发布' : '健康检查';

  // 页头按钮保持稳定动作名并禁用，运行进度仅在正文单处展示，避免与排队状态文案冲突或重复
  const headerPrimaryLabel = health.isSpecificRun
    ? '返回当前清单'
    : health.evaluated.isStale ||
        health.evaluated.latestFailedRun ||
        health.evaluated.hasCompleteCounts
      ? '重新检查'
      : '开始检查';

  // 启动结果待确认时由正文确认条提供唯一主重试入口；其余场景由页头提供唯一主入口
  const showHeaderAction = health.isSpecificRun || (health.canTriggerRerun && !isRerunUncertain);

  useEffect(() => {
    setHeaderSlots({
      title: headerTitle,
      primaryActionSlot: showHeaderAction ? (
        <Button
          size="sm"
          kind={health.isSpecificRun ? 'secondary' : 'primary'}
          icon={health.isSpecificRun ? undefined : IconRefresh}
          disabled={!health.isSpecificRun && isCheckBusy}
          data-testid={health.isSpecificRun ? 'health-back-to-current' : 'health-start-check-btn'}
          onClick={() => {
            if (health.isSpecificRun) {
              exitSpecificRunRef.current();
            } else {
              recordScrollTopRef.current(0);
              void triggerRerunRef.current();
            }
          }}
        >
          {headerPrimaryLabel}
        </Button>
      ) : undefined,
    });
    return () => {
      setHeaderSlots({});
    };
  }, [
    setHeaderSlots,
    headerTitle,
    showHeaderAction,
    health.isSpecificRun,
    isCheckBusy,
    headerPrimaryLabel,
  ]);

  const canSwitchChanges = useMemo(() => canAccessChanges(session), [session]);

  const domainFilterOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: ALL_VISIBLE_DOMAINS_VALUE, label: '全部分组' },
      ...session.domains.map((d) => ({ value: d.id, label: d.name })),
    ],
    [session.domains],
  );

  const setDefinitionFilter = health.setDefinitionFilter;
  const handleDefinitionFilterChange = useCallback(
    (definition: Parameters<typeof setDefinitionFilter>[0]) => {
      resetHealthScrollTop(listScrollRef.current);
      setDefinitionFilter(definition);
    },
    [setDefinitionFilter],
  );

  const handleFixFinding = useCallback(
    (finding: HealthFinding) => {
      const target = resolveHealthFixRoute(finding);
      if (!target.supported || !target.pathname) {
        return;
      }

      selectFindingKey(finding.key);
      if (!isSpecificRunMode) {
        recordScrollTop(readHealthScrollTop(listScrollRef.current));
      }

      const params = new URLSearchParams(target.query);
      let targetPath: string;
      let targetChangeSetId = activeChangeRequestedId;
      if (isSpecificRunMode) {
        if (selectedDomainValue) {
          params.set('domain', selectedDomainValue);
        }
        if (currentRunChangeId) {
          params.set('change', currentRunChangeId);
        }
        targetChangeSetId = currentRunChangeId;
        targetPath = `${target.pathname}?${params.toString()}`;
      } else {
        targetPath = buildPathWithDomain(`${target.pathname}?${params.toString()}`);
      }
      const currentHealthPath = `${location.pathname}${location.search}`;

      const navState: HealthFixNavigationState = {
        healthFix: {
          definitionId: finding.definitionId,
          kind: finding.kind,
          stableId: finding.stableId,
          pointer: finding.pointer,
          rule: finding.rule,
          title: finding.title,
          findingKey: finding.key,
        },
        healthReturn: {
          path: currentHealthPath,
          memberId: session.member.id,
          authzGeneration: session.authzGeneration,
          domainScope: selectedDomainValue,
          changeSetId: activeChangeRequestedId,
          release: sessionState.currentRelease,
          targetDomainScope: selectedDomainValue,
          targetChangeSetId,
          sourceChangeRevision: activeChangeRevision,
          sourceRunId: currentRunId,
        },
      };

      void navigate(targetPath, { state: navState });
    },
    [
      selectFindingKey,
      recordScrollTop,
      isSpecificRunMode,
      currentRunChangeId,
      currentRunId,
      buildPathWithDomain,
      location.pathname,
      location.search,
      session.member.id,
      session.authzGeneration,
      selectedDomainValue,
      activeChangeRequestedId,
      sessionState.currentRelease,
      activeChangeRevision,
      navigate,
    ],
  );

  const hasActiveFilters = Boolean(
    (!activeDomain && health.viewState.domainFilterId) ||
      health.viewState.definitionFilter ||
      health.viewState.severity ||
      health.viewState.includeSnoozed,
  );
  const hasScopeFilters = Boolean(
    (!activeDomain && health.viewState.domainFilterId) || health.viewState.definitionFilter,
  );

  const counts = health.evaluated.counts;
  const showDomainOnRows = isAllDomainsSelected && !health.effectiveDomainId;
  const showToolbar = Boolean(
    !health.isSpecificRun &&
      !health.blockedState &&
      (counts || (hasScopeFilters && !health.evaluated.activeProgressRun)),
  );

  const specificRunScopeLabel = useMemo(() => {
    if (!currentRun) {
      return null;
    }
    if (!currentRun.changeId) {
      return `已发布（${formatReleaseLabel(currentRun.release)}）`;
    }
    if (currentRun.changeId === activeChangeId && activeChangeTitle) {
      return `改动单：${activeChangeTitle}`;
    }
    return `指定改动单（基线 ${formatReleaseLabel(currentRun.release)}）`;
  }, [currentRun, activeChangeId, activeChangeTitle]);

  const canSwitchToRunChange = Boolean(
    health.isSpecificRun &&
      currentRun?.changeId &&
      currentRun.changeId !== activeChangeRequestedId &&
      canSwitchChanges,
  );

  const snoozeDialogPending = snoozeTarget
    ? (health.pendingSnoozes.get(snoozeTarget.key) ?? null)
    : null;
  const snoozeDialogError =
    snoozeTarget && health.snoozeRowError?.findingKey === snoozeTarget.key
      ? health.snoozeRowError.error
      : null;

  const renderEmptyBody = (): ReactElement => {
    if (health.evaluated.activeProgressRun) {
      const progressState = health.evaluated.activeProgressRun.state;
      return (
        <div className={styles.centerState} data-testid="health-progress-strip">
          <div className={styles.centerStatusBlock}>
            <StatusDot
              tone="info"
              label={progressState === 'queued' ? '检查排队中' : '正在检查'}
            />
            {health.pollError && (
              <div className={styles.noticeActions}>
                <span className={styles.inlineWarnText}>{health.pollError}</span>
                <Button size="sm" kind="secondary" onClick={() => void health.refetch()}>
                  刷新进度
                </Button>
              </div>
            )}
          </div>
        </div>
      );
    }

    if (health.evaluated.needsInitialCheck) {
      return (
        <div className={styles.centerState}>
          <EmptyState icon={GHealth} message="尚未运行健康检查。" />
        </div>
      );
    }

    if (health.evaluated.isStale && !counts) {
      return (
        <div className={styles.centerState} data-testid="health-stale-strip">
          <EmptyState
            icon={GHealth}
            message="定义已修改，请重新检查。"
            action={
              health.evaluated.latestStaleRunId ? (
                <Button
                  size="sm"
                  kind="secondary"
                  data-testid="health-view-last-report-btn"
                  onClick={() => {
                    if (health.evaluated.latestStaleRunId) {
                      openRunReport(health.evaluated.latestStaleRunId);
                    }
                  }}
                >
                  查看上次报告
                </Button>
              ) : undefined
            }
          />
        </div>
      );
    }

    if (!counts) {
      return (
        <div className={styles.centerState}>
          <EmptyState
            icon={GHealth}
            message={
              health.isSpecificRun ? '该次检查未生成完整结果。' : '尚无当前版本的完整检查结果。'
            }
          />
        </div>
      );
    }

    if (hasActiveFilters && !health.isSpecificRun) {
      let message = '当前筛选下无匹配问题。';
      if (
        health.viewState.severity === 'blocking' &&
        counts.blocking === 0 &&
        counts.warning > 0
      ) {
        message = `无阻断项，另有 ${counts.warning} 条提醒。`;
      } else if (
        health.viewState.severity === 'warning' &&
        counts.warning === 0 &&
        counts.blocking > 0
      ) {
        message = `无提醒项，另有 ${counts.blocking} 条阻断。`;
      } else if (
        counts.blocking === 0 &&
        counts.warning === 0 &&
        counts.snoozed > 0 &&
        !health.viewState.includeSnoozed
      ) {
        message = `无待处理项，另有 ${counts.snoozed} 条已暂缓提醒。`;
      }
      return (
        <div className={styles.centerState}>
          <EmptyState
            icon={GHealth}
            message={message}
            action={
              <Button
                size="sm"
                kind="secondary"
                data-testid="health-empty-clear-filters"
                onClick={() => {
                  resetHealthScrollTop(listScrollRef.current);
                  health.resetFilters();
                }}
              >
                清除筛选
              </Button>
            }
          />
        </div>
      );
    }

    return (
      <div className={styles.centerState}>
        <EmptyState
          icon={GHealth}
          message={
            counts.snoozed > 0 && !health.viewState.includeSnoozed
              ? `无待处理问题，另有 ${counts.snoozed} 条已暂缓提醒。`
              : '未发现问题。'
          }
          action={
            counts.snoozed > 0 && !health.viewState.includeSnoozed && !health.isSpecificRun ? (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  resetHealthScrollTop(listScrollRef.current);
                  health.setIncludeSnoozed(true);
                }}
              >
                显示已暂缓
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  };

  return (
    <div className={styles.page} data-testid="health-page">
      {/* 指定运行报告信息栏：展示阶段、范围、时间与只读计数，不重复放返回按钮 */}
      {health.isSpecificRun && currentRun && (
        <div className={styles.runMetaBar} data-testid="health-specific-run-bar">
          <div className={styles.runMetaInfo}>
            <span className={styles.scopeTitle}>{CHECK_STAGE_LABELS[currentRun.stage]}</span>
            <StatusDot
              tone={CHECK_STATE_META[currentRun.state].tone}
              label={CHECK_STATE_META[currentRun.state].label}
            />
            {!currentRun.current && <StatusDot tone="warn" label="历史报告" />}
            {specificRunScopeLabel && <span className={styles.scopeMeta}>{specificRunScopeLabel}</span>}
            <span className={styles.scopeMeta}>
              {formatChangeTimestamp(currentRun.finishedAt ?? currentRun.createdAt, businessTimezone)}
            </span>
          </div>
          <div className={styles.runMetaRight}>
            {counts && (
              <span className={styles.runCounts} data-testid="health-counts-strip">
                阻断 {counts.blocking} · 提醒 {counts.warning} · 已暂缓 {counts.snoozed}
              </span>
            )}
            {canSwitchToRunChange && currentRun.changeId && (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  if (currentRun.changeId) {
                    selectChange(currentRun.changeId);
                  }
                }}
              >
                切到该改动单
              </Button>
            )}
          </div>
        </div>
      )}

      {/* 启动检查结果待确认：唯一重试确认入口 */}
      {isRerunUncertain && (
        <div className={styles.noticeStrip} role="status" data-testid="health-rerun-uncertain">
          <span>启动检查结果待确认，重试不会重复发起。</span>
          <div className={styles.noticeActions}>
            <Button
              size="sm"
              kind="primary"
              data-testid="health-rerun-retry-uncertain"
              onClick={() => {
                recordScrollTopRef.current(0);
                void health.triggerRerun({ reuseUncertain: true });
              }}
            >
              重试确认
            </Button>
            <Button size="sm" kind="ghost" onClick={health.discardUncertainRerun}>
              放弃
            </Button>
          </div>
        </div>
      )}

      {health.rerunError && (
        <ErrorNotice
          message={health.rerunError.message}
          requestId={health.rerunError.requestId ?? undefined}
        />
      )}

      {/* 仅当已有上次完整结果时在顶部展示单条进度或过时提示，避免与空态重复 */}
      {health.evaluated.activeProgressRun && counts && (
        <div className={styles.progressStrip} role="status" data-testid="health-progress-strip">
          <div className={styles.progressLeft}>
            <StatusDot
              tone={CHECK_STATE_META[health.evaluated.activeProgressRun.state].tone}
              label={
                health.evaluated.activeProgressRun.state === 'queued'
                  ? '检查排队中'
                  : '正在检查'
              }
            />
            <span>当前展示上次检查结果。</span>
          </div>
          {health.pollError && (
            <div className={styles.noticeActions}>
              <span className={styles.inlineWarnText}>{health.pollError}</span>
              <Button size="sm" kind="secondary" onClick={() => void health.refetch()}>
                刷新进度
              </Button>
            </div>
          )}
        </div>
      )}

      {health.evaluated.latestFailedRun && (
        <ErrorNotice
          message={
            health.evaluated.latestFailedRun.message ||
            (health.evaluated.latestFailedRun.state === 'timeout'
              ? '检查超时，未生成当前版本的完整结果。'
              : '检查失败，未生成当前版本的完整结果。')
          }
          action={
            !health.isSpecificRun && health.evaluated.latestFailedRun.runId ? (
              <Button
                size="sm"
                kind="ghost"
                onClick={() => {
                  const failedRunId = health.evaluated.latestFailedRun?.runId;
                  if (failedRunId) {
                    openRunReport(failedRunId);
                  }
                }}
              >
                查看失败运行
              </Button>
            ) : undefined
          }
        />
      )}

      {health.evaluated.isStale && !health.evaluated.activeProgressRun && counts && (
        <div className={styles.staleStrip} role="status" data-testid="health-stale-strip">
          <StatusDot tone="warn" label="定义已修改，请重新检查。" />
        </div>
      )}

      {/* 统一计数筛选栏：仅在有完整计数或保留了范围筛选时渲染，避免空页出现无效控件 */}
      {showToolbar && (
        <div className={styles.toolbar} data-testid="health-filters-bar">
          <div className={styles.toolbarLeft}>
            {counts && (
              <div
                className={styles.severityGroup}
                role="group"
                aria-label="按严重程度筛选"
                data-testid="health-counts-strip"
              >
                <button
                  type="button"
                  aria-pressed={health.viewState.severity === null}
                  className={cx(
                    styles.segmentBtn,
                    health.viewState.severity === null && styles.segmentBtnActive,
                  )}
                  data-testid="health-severity-all"
                  onClick={() => {
                    resetHealthScrollTop(listScrollRef.current);
                    health.setSeverityFilter(null);
                  }}
                >
                  全部
                </button>
                <button
                  type="button"
                  aria-pressed={health.viewState.severity === 'blocking'}
                  className={cx(
                    styles.segmentBtn,
                    health.viewState.severity === 'blocking' && styles.segmentBtnActive,
                  )}
                  data-testid="health-severity-blocking"
                  onClick={() => {
                    resetHealthScrollTop(listScrollRef.current);
                    health.setSeverityFilter(
                      health.viewState.severity === 'blocking' ? null : 'blocking',
                    );
                  }}
                >
                  <StatusDot tone="bad" label="阻断" />
                  <span className={styles.segmentCount} data-testid="health-count-blocking">
                    {counts.blocking}
                  </span>
                </button>
                <button
                  type="button"
                  aria-pressed={health.viewState.severity === 'warning'}
                  className={cx(
                    styles.segmentBtn,
                    health.viewState.severity === 'warning' && styles.segmentBtnActive,
                  )}
                  data-testid="health-severity-warning"
                  onClick={() => {
                    resetHealthScrollTop(listScrollRef.current);
                    health.setSeverityFilter(
                      health.viewState.severity === 'warning' ? null : 'warning',
                    );
                  }}
                >
                  <StatusDot tone="warn" label="提醒" />
                  <span className={styles.segmentCount} data-testid="health-count-warning">
                    {counts.warning}
                  </span>
                </button>
              </div>
            )}

            {isAllDomainsSelected && session.domains.length > 0 && (
              <div className={styles.domainSelectWrap}>
                <Select
                  aria-label="按分组筛选问题"
                  size="sm"
                  options={domainFilterOptions}
                  value={health.viewState.domainFilterId ?? ALL_VISIBLE_DOMAINS_VALUE}
                  onValueChange={(nextValue) => {
                    resetHealthScrollTop(listScrollRef.current);
                    health.setDomainFilter(
                      !nextValue || nextValue === ALL_VISIBLE_DOMAINS_VALUE ? null : nextValue,
                    );
                  }}
                />
              </div>
            )}

            <HealthResourcePicker
              changeId={health.listMode === 'change' ? health.verifiedChangeId : null}
              domainId={health.effectiveDomainId}
              value={health.viewState.definitionFilter}
              onChange={handleDefinitionFilterChange}
            />

            {counts && (
              <span className={styles.snoozeToggleWrap} data-testid="health-count-snoozed">
                <Switch
                  label={`显示已暂缓 (${counts.snoozed})`}
                  checked={health.viewState.includeSnoozed}
                  onCheckedChange={(checked) => {
                    resetHealthScrollTop(listScrollRef.current);
                    health.setIncludeSnoozed(checked);
                  }}
                />
              </span>
            )}

            {hasActiveFilters && (findings.length > 0 || !counts) && (
              <Button
                size="sm"
                kind="ghost"
                onClick={() => {
                  resetHealthScrollTop(listScrollRef.current);
                  health.resetFilters();
                }}
              >
                清除筛选
              </Button>
            )}
          </div>

          {counts && currentRun?.runId && (
            <div className={styles.toolbarMeta}>
              {currentRun.finishedAt && (
                <span className={styles.scopeMeta}>
                  {formatChangeTimestamp(currentRun.finishedAt, businessTimezone)}
                </span>
              )}
              <Button
                size="sm"
                kind="ghost"
                data-testid="health-open-run-report"
                onClick={() => openRunReport(currentRun.runId)}
              >
                完整报告
              </Button>
            </div>
          )}
        </div>
      )}

      {/* 主内容列表区 */}
      <div
        ref={listScrollRef}
        className={cx(styles.listScroll, health.isFetching && !health.isLoading && styles.staleList)}
      >
        {health.blockedState ? (
          <div className={styles.centerState}>
            <EmptyState
              icon={GHealth}
              message={health.blockedState.message}
              action={
                <div className={styles.noticeActions}>
                  {health.blockedState.actionLabel && health.blockedState.onAction && (
                    <Button size="sm" kind="primary" onClick={health.blockedState.onAction}>
                      {health.blockedState.actionLabel}
                    </Button>
                  )}
                  {health.blockedState.isNonDraftChange && canSwitchChanges && (
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => {
                        void navigate(buildPathWithDomain('/releases'));
                      }}
                    >
                      查看改动单
                    </Button>
                  )}
                </div>
              }
            />
          </div>
        ) : health.readError ? (
          <div className={styles.centerState}>
            <ErrorNotice
              message={
                health.isInvalidCursor
                  ? '当前页码已失效，请返回第一页重新读取。'
                  : health.readError.detail || health.readError.title
              }
              requestId={health.readError.requestId ?? undefined}
              action={
                health.isInvalidCursor ? (
                  <Button
                    size="sm"
                    kind="primary"
                    data-testid="health-reset-first-page-btn"
                    onClick={() => {
                      resetHealthScrollTop(listScrollRef.current);
                      health.resetToFirstPage();
                    }}
                  >
                    返回第一页
                  </Button>
                ) : (
                  <Button size="sm" kind="secondary" onClick={() => void health.refetch()}>
                    重试
                  </Button>
                )
              }
            />
          </div>
        ) : health.isLoading ? (
          <div className={styles.centerState} role="status">
            正在读取检查结果…
          </div>
        ) : findings.length === 0 ? (
          renderEmptyBody()
        ) : (
          <div className={styles.findingsList} data-testid="health-findings-list">
            {findings.map((finding) => {
              const findingDomain = session.domains.find((d) => d.id === finding.domainId);
              const domainName = resolveDomainName(session.domains, finding.domainId);
              const canEditTarget = Boolean(
                !health.isSpecificRun &&
                  hasWritableChange &&
                  canEditDefinitionsForDomainId(session, finding.domainId),
              );
              return (
                <HealthFindingRow
                  key={finding.key}
                  finding={finding}
                  domainName={domainName}
                  domainSwatchColor={domainColor(findingDomain)}
                  showDomainName={
                    showDomainOnRows || health.isSpecificRun || Boolean(findingDomain?.isPublic)
                  }
                  run={currentRun}
                  businessTimezone={businessTimezone}
                  isSelected={health.viewState.selectedFindingKey === finding.key}
                  canEditTarget={canEditTarget}
                  canSnooze={health.canSnoozeFinding(finding)}
                  pendingSnooze={health.pendingSnoozes.get(finding.key) ?? null}
                  rowError={
                    health.snoozeRowError?.findingKey === finding.key
                      ? health.snoozeRowError.error
                      : null
                  }
                  onSelect={() => health.selectFindingKey(finding.key)}
                  onFix={handleFixFinding}
                  onOpenSnooze={(target) => setSnoozeTarget(target)}
                  onUnsnooze={(target, opts) => {
                    void health.submitUnsnooze(target, opts);
                  }}
                  onDiscardPendingSnooze={health.discardPendingSnooze}
                />
              );
            })}
          </div>
        )}
      </div>

      {/* 服务端游标分页栏 */}
      {(health.hasPrevPage || health.hasNextPage) && !health.blockedState && !health.readError && (
        <div className={styles.pagination} data-testid="health-pagination">
          <Button
            size="sm"
            kind="secondary"
            disabled={!health.hasPrevPage || health.isFetching}
            onClick={() => {
              resetHealthScrollTop(listScrollRef.current);
              health.goPrevPage();
            }}
          >
            上一页
          </Button>
          <span className={styles.pageNum}>第 {health.pageIndex + 1} 页</span>
          <Button
            size="sm"
            kind="secondary"
            disabled={!health.hasNextPage || health.isFetching}
            onClick={() => {
              resetHealthScrollTop(listScrollRef.current);
              health.goNextPage();
            }}
          >
            下一页
          </Button>
        </div>
      )}

      <HealthSnoozeDialog
        open={Boolean(snoozeTarget)}
        finding={snoozeTarget}
        pendingPlan={snoozeDialogPending}
        error={snoozeDialogError}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setSnoozeTarget(null);
          }
        }}
        onSubmit={health.submitSnooze}
        onDiscardPending={health.discardPendingSnooze}
      />
    </div>
  );
}
