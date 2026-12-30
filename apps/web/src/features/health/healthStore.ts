// 健康检查内存级作用域存储：按成员、授权代次、工作台域、发布号与改动单严格隔离筛选位置、滚动位与未决写计划（绝不写持久化存储）。
import type { FindingSeverity } from '../../shared/api/healthChecks';

export interface HealthScopeDescriptor {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly release: number | null;
  readonly changeSetId: string | null;
}

export interface HealthDefinitionFilter {
  readonly id: string;
  readonly name: string;
  readonly kind?: string;
}

export interface HealthViewSnapshot {
  /** 仅在工作台处于“全部业务域”时使用的显式子域筛选；具体域下始终为 null。 */
  readonly domainFilterId: string | null;
  readonly definitionFilter: HealthDefinitionFilter | null;
  readonly severity: FindingSeverity | null;
  readonly includeSnoozed: boolean;
  readonly selectedFindingKey: string | null;
  readonly scrollTop: number;
  readonly cursorStack: readonly (string | null)[];
  readonly pageIndex: number;
}

export interface PendingRerunPlan {
  readonly idempotencyKey: string;
  readonly changeId: string | null;
  readonly changeEtag: string | null;
  readonly status: 'submitting' | 'uncertain';
  readonly errorMessage: string | null;
  readonly requestId: string | null;
}

export interface PendingSnoozePlan {
  readonly kind: 'snooze' | 'unsnooze';
  readonly findingKey: string;
  readonly idempotencyKey: string;
  readonly reason?: string;
  readonly until?: string;
  readonly snoozeRevision?: number;
  readonly status: 'submitting' | 'uncertain';
  readonly errorMessage: string | null;
  readonly requestId: string | null;
}

interface ScopedHealthRecord {
  readonly memberId: string;
  readonly authzGeneration: number;
  view: HealthViewSnapshot;
  pendingRerun: PendingRerunPlan | null;
  trackingRunId: string | null;
  pendingSnoozes: Map<string, PendingSnoozePlan>;
}

const DEFAULT_VIEW: HealthViewSnapshot = {
  domainFilterId: null,
  definitionFilter: null,
  severity: null,
  includeSnoozed: false,
  selectedFindingKey: null,
  scrollTop: 0,
  cursorStack: [null],
  pageIndex: 0,
};

const recordsByScope = new Map<string, ScopedHealthRecord>();

/** 构造健康检查的完整作用域键，严格区分身份、授权代次、工作台域、发布号与改动单。 */
export function buildHealthScopeKey(scope: HealthScopeDescriptor): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainScope ?? '__none__',
    scope.release === null ? '__none__' : String(scope.release),
    scope.changeSetId ?? '__published__',
  ].join('|');
}

function getOrCreateRecord(scope: HealthScopeDescriptor): ScopedHealthRecord {
  const key = buildHealthScopeKey(scope);
  const existing = recordsByScope.get(key);
  if (existing) {
    return existing;
  }
  const created: ScopedHealthRecord = {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    view: { ...DEFAULT_VIEW },
    pendingRerun: null,
    trackingRunId: null,
    pendingSnoozes: new Map(),
  };
  recordsByScope.set(key, created);
  return created;
}

/** 身份或授权代次变化时立即清理其他成员和旧代次的全部内存快照与未决写计划。 */
export function pruneOtherHealthAuthScopes(memberId: string, authzGeneration: number): void {
  for (const [key, record] of recordsByScope.entries()) {
    if (record.memberId !== memberId || record.authzGeneration !== authzGeneration) {
      recordsByScope.delete(key);
    }
  }
}

/** 读取当前作用域保存的健康检查筛选、选中项与滚动位置。 */
export function getScopedHealthView(scope: HealthScopeDescriptor): HealthViewSnapshot {
  const record = recordsByScope.get(buildHealthScopeKey(scope));
  return record ? record.view : { ...DEFAULT_VIEW };
}

/** 更新当前作用域的健康检查视图快照（仅写入内存）。 */
export function setScopedHealthView(
  scope: HealthScopeDescriptor,
  patch: Partial<HealthViewSnapshot>,
): HealthViewSnapshot {
  const record = getOrCreateRecord(scope);
  record.view = {
    ...record.view,
    ...patch,
  };
  return record.view;
}

/** 读取当前作用域的未决检查启动计划（用于请求结果不明时沿用原幂等键重试）。 */
export function getScopedPendingRerun(scope: HealthScopeDescriptor): PendingRerunPlan | null {
  return recordsByScope.get(buildHealthScopeKey(scope))?.pendingRerun ?? null;
}

/** 保存或清理当前作用域的未决检查启动计划。 */
export function setScopedPendingRerun(
  scope: HealthScopeDescriptor,
  plan: PendingRerunPlan | null,
): void {
  const record = getOrCreateRecord(scope);
  record.pendingRerun = plan;
}

/** 读取当前作用域正在跟踪进度的检查运行号。 */
export function getScopedTrackingRunId(scope: HealthScopeDescriptor): string | null {
  return recordsByScope.get(buildHealthScopeKey(scope))?.trackingRunId ?? null;
}

/** 记录或清理当前作用域正在跟踪进度的检查运行号。 */
export function setScopedTrackingRunId(
  scope: HealthScopeDescriptor,
  runId: string | null,
): void {
  const record = getOrCreateRecord(scope);
  record.trackingRunId = runId;
}

/** 读取当前作用域某条问题的未决暂缓或取消暂缓计划。 */
export function getScopedPendingSnooze(
  scope: HealthScopeDescriptor,
  findingKey: string,
): PendingSnoozePlan | null {
  return recordsByScope.get(buildHealthScopeKey(scope))?.pendingSnoozes.get(findingKey) ?? null;
}

/** 读取当前作用域全部未决暂缓/取消暂缓计划。 */
export function listScopedPendingSnoozes(
  scope: HealthScopeDescriptor,
): ReadonlyMap<string, PendingSnoozePlan> {
  return (
    recordsByScope.get(buildHealthScopeKey(scope))?.pendingSnoozes ??
    new Map<string, PendingSnoozePlan>()
  );
}

/** 保存或清理当前作用域某条问题的未决暂缓/取消暂缓计划。 */
export function setScopedPendingSnooze(
  scope: HealthScopeDescriptor,
  findingKey: string,
  plan: PendingSnoozePlan | null,
): void {
  const record = getOrCreateRecord(scope);
  if (!plan) {
    record.pendingSnoozes.delete(findingKey);
    return;
  }
  record.pendingSnoozes.set(findingKey, plan);
}

/**
 * 页面切走、卸载或中断在途写请求时，将该作用域内仍处于 submitting 的计划转为 uncertain，
 * 完整保留原幂等键、正文与条件头，避免返回同一页面时按钮永久卡在提交中或自动重发。
 */
export function markScopedSubmittingPlansUncertain(scope: HealthScopeDescriptor): void {
  const record = recordsByScope.get(buildHealthScopeKey(scope));
  if (!record) {
    return;
  }
  if (record.pendingRerun && record.pendingRerun.status === 'submitting') {
    record.pendingRerun = {
      ...record.pendingRerun,
      status: 'uncertain',
      errorMessage: null,
      requestId: null,
    };
  }
  for (const [key, plan] of record.pendingSnoozes.entries()) {
    if (plan.status === 'submitting') {
      record.pendingSnoozes.set(key, {
        ...plan,
        status: 'uncertain',
        errorMessage: null,
        requestId: null,
      });
    }
  }
}
