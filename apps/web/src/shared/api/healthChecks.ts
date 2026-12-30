// 健康检查业务 API 适配与跨页定位返回契约：封装清单筛选、发起重查、提醒暂缓与取消暂缓，以及跨页只读定位参数。
import type { QueryClient } from '@tanstack/react-query';
import { buildUrlWithQuery, formatRevisionEtag } from './accessApi';
import type {
  CheckRun,
  FindingCounts,
  FindingEvidence,
  FindingSeverity,
  FindingSnooze,
  HealthFinding,
  HealthReport,
  HealthRunReceipt,
  SnoozeReceipt,
  SnoozeRequest,
} from './generated/types.gen';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';

export type {
  CheckRun,
  FindingCounts,
  FindingEvidence,
  FindingSeverity,
  FindingSnooze,
  HealthFinding,
  HealthReport,
  HealthRunReceipt,
  SnoozeReceipt,
  SnoozeRequest,
};

export const HEALTH_API_PREFIX = '/api/v1/health';

export const HEALTH_RESOURCES = {
  findings: 'health:findings',
  checkRun: 'health:check-run',
} as const;

export interface ListHealthFindingsParams {
  change?: string | null;
  domainId?: string | null;
  definitionId?: string | null;
  severity?: FindingSeverity | null;
  includeSnoozed?: boolean;
  pageSize?: number;
  cursor?: string | null;
}

export interface HealthQueryKeyOptions {
  /** 当前工作台所选域值（具体域 ID、__all__ 或 null），用于隔离全部域与具体域缓存。 */
  domainScope: string | null;
}

export interface RerunHealthChecksOptions {
  /** 仅检查草稿改动单时传入；检查已发布定义时省略且不传 If-Match。 */
  changeId?: string | null;
  /** 指定 changeId 时必填，使用整张改动单的强 ETag（"rN"）。 */
  changeEtag?: string | null;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface RerunHealthChecksResult {
  receipt: HealthRunReceipt;
  idempotencyKey: string | null;
}

export interface SnoozeFindingOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface UnsnoozeFindingOptions {
  /** 该次暂缓的 revision，用于构造 If-Match 强 ETag。 */
  snoozeRevision: number;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface UnsnoozeReceipt {
  key: string;
}

/** 从健康检查跳往具体定义页面时传递的只读字段定位信息（不含业务数据）。 */
export interface HealthFixLocator {
  readonly definitionId: string;
  readonly kind: string;
  readonly stableId: string;
  readonly pointer: string;
  readonly rule: string;
  readonly title: string;
  readonly findingKey: string;
}

/** 从定义编辑/详情页返回健康检查所需的隔离上下文（仅存路由路径与核验键，不持久化）。 */
export interface HealthReturnContext {
  readonly path: string;
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly changeSetId: string | null;
  readonly release: number | null;
  /** 目标定义页打开时对应的工作台域与改动单，用于换域、换单或换人后立即失效旧返回条。 */
  readonly targetDomainScope: string | null;
  readonly targetChangeSetId: string | null;
  readonly sourceChangeRevision: number | null;
  readonly sourceRunId: string | null;
  /** 同一用户、范围、改动单和检查运行下才能恢复审阅筛选。 */
  readonly reviewFilter?: {
    readonly key: string;
    readonly tab: 'warning' | 'blocking';
    readonly readOnly: boolean;
  };
}

export interface HealthScopeCheckSnapshot {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly changeSetId: string | null;
  readonly release: number | null;
}

export interface HealthFixNavigationState {
  readonly healthFix: HealthFixLocator;
  readonly healthReturn: HealthReturnContext;
}

export interface HealthReturnedNavigationState {
  readonly healthReturned: {
    readonly fromDefinitionId: string;
    readonly didEdit: boolean;
    readonly latestChangeRevision: number | null;
  };
}

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeHealthReport(data: HealthReport | undefined): HealthReport {
  return {
    run: data?.run,
    latest: data?.latest,
    counts: data?.counts,
    items: Array.isArray(data?.items) ? data.items : [],
    next: data?.next?.trim() || undefined,
  };
}

/** 生成当前健康检查清单分页缓存键，严格绑定成员、授权代次、工作台域视图、发布号、改动单与筛选条件。 */
export function buildHealthFindingsQueryKey(
  scope: QueryKeyScope,
  params: {
    changeId: string | null;
    domainId: string | null;
    definitionId: string | null;
    severity: FindingSeverity | null;
    includeSnoozed: boolean;
    cursor: string | null;
    pageSize: number;
  },
  options: HealthQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    HEALTH_RESOURCES.findings,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: params.changeId,
    },
    {
      changeId: params.changeId,
      domainId: params.domainId,
      definitionId: params.definitionId,
      severity: params.severity,
      includeSnoozed: params.includeSnoozed ? true : null,
      cursor: params.cursor,
      pageSize: params.pageSize,
    },
  );
}

/** 生成指定检查运行回看缓存键（GET /api/v1/checks/runs/{id} 仅按 runId 与游标分页）。 */
export function buildCheckRunQueryKey(
  scope: QueryKeyScope,
  runId: string,
  cursor: string | null,
  options: HealthQueryKeyOptions,
): ScopedQueryKey {
  return buildQueryKey(
    HEALTH_RESOURCES.checkRun,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: options.domainScope,
      release: scope.release,
      changeSetId: scope.changeSetId,
    },
    {
      runId,
      cursor,
    },
  );
}

/** 分页查询当前版本的健康检查问题清单；全部域时不传 domainId 假值。 */
export async function listHealthFindings(
  requestClient: RequestClient,
  params: ListHealthFindingsParams = {},
  signal?: AbortSignal,
): Promise<HealthReport> {
  const url = buildUrlWithQuery(`${HEALTH_API_PREFIX}/findings`, {
    change: normalizeOptionalString(params.change),
    domainId: normalizeOptionalString(params.domainId),
    definitionId: normalizeOptionalString(params.definitionId),
    severity: params.severity ?? undefined,
    includeSnoozed: params.includeSnoozed ? 'true' : undefined,
    pageSize: params.pageSize,
    cursor: normalizeOptionalString(params.cursor),
  });
  const response = await requestClient.get<HealthReport>(url, { signal });
  return normalizeHealthReport(response.data);
}

/** 启动草稿或已发布健康检查：草稿必带整单 If-Match 与幂等键，已发布不传 change 与条件头。 */
export async function rerunHealthChecks(
  requestClient: RequestClient,
  options: RerunHealthChecksOptions = {},
): Promise<RerunHealthChecksResult> {
  const changeId = normalizeOptionalString(options.changeId);
  const url = buildUrlWithQuery(`${HEALTH_API_PREFIX}/reruns`, {
    change: changeId,
  });

  if (changeId) {
    const etag = options.changeEtag?.trim();
    if (!etag) {
      throw new Error('草稿检查缺少整单修订条件（If-Match）。');
    }
    const response = await requestClient.post<HealthRunReceipt>(url, undefined, {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag },
      signal: options.signal,
    });
    return {
      receipt: response.data,
      idempotencyKey: response.idempotencyKey,
    };
  }

  const response = await requestClient.post<HealthRunReceipt>(url, undefined, {
    idempotencyKey: options.idempotencyKey,
    signal: options.signal,
  });
  return {
    receipt: response.data,
    idempotencyKey: response.idempotencyKey,
  };
}

/** 暂缓一条提醒问题（阻断项会被服务端拒绝）；默认 90 天，自定义期限须带时区。 */
export async function snoozeHealthFinding(
  requestClient: RequestClient,
  key: string,
  input: SnoozeRequest,
  options: SnoozeFindingOptions = {},
): Promise<SnoozeReceipt> {
  const payload: SnoozeRequest = {
    reason: input.reason.trim(),
    ...(input.until?.trim() ? { until: input.until.trim() } : {}),
  };
  const response = await requestClient.post<SnoozeReceipt>(
    `${HEALTH_API_PREFIX}/findings/${encodeURIComponent(key)}/snooze`,
    payload,
    {
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    },
  );
  return response.data;
}

/** 取消暂缓：使用该次暂缓的 revision 作为 If-Match，并携带幂等键。 */
export async function unsnoozeHealthFinding(
  requestClient: RequestClient,
  key: string,
  options: UnsnoozeFindingOptions,
): Promise<UnsnoozeReceipt> {
  const response = await requestClient.delete<UnsnoozeReceipt>(
    `${HEALTH_API_PREFIX}/findings/${encodeURIComponent(key)}/snooze`,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: {
        kind: 'existing-resource',
        etag: formatRevisionEtag(options.snoozeRevision),
      },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 按当前成员与授权代次刷新健康检查相关查询缓存，避免跨身份误刷或重复 GET。 */
export async function invalidateHealthQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  options?: { readonly refetchType?: 'active' | 'inactive' | 'all' | 'none' },
): Promise<void> {
  await queryClient.invalidateQueries({
    refetchType: options?.refetchType ?? 'active',
    predicate: (query) => {
      const [resource, keyScope] = query.queryKey;
      if (
        resource !== HEALTH_RESOURCES.findings &&
        resource !== HEALTH_RESOURCES.checkRun
      ) {
        return false;
      }
      if (!keyScope || typeof keyScope !== 'object') {
        return false;
      }
      const candidate = keyScope as Partial<QueryKeyScope>;
      return (
        candidate.memberId === scope.memberId &&
        candidate.authzGeneration === scope.authzGeneration
      );
    },
  });
}

/** 核验健康检查返回条是否仍与当前成员、授权代次、发布号、业务域与改动单一致。 */
export function isHealthReturnInScope(
  ret: HealthReturnContext,
  current: HealthScopeCheckSnapshot,
): boolean {
  const expectedDomain = ret.targetDomainScope !== undefined ? ret.targetDomainScope : ret.domainScope;
  const expectedChange = ret.targetChangeSetId !== undefined ? ret.targetChangeSetId : ret.changeSetId;
  return (
    ret.memberId === current.memberId &&
    ret.authzGeneration === current.authzGeneration &&
    ret.release === current.release &&
    expectedDomain === current.domainScope &&
    expectedChange === current.changeSetId
  );
}

/** 从 React Router location.state 安全读取“去处理”定位与返回健康检查上下文，并核验成员与范围。 */
export function readHealthFixNavigationState(
  rawState: unknown,
  currentScope: {
    readonly memberId: string;
    readonly authzGeneration: number;
    readonly domainScope?: string | null;
    readonly changeSetId?: string | null;
    readonly release?: number | null;
  },
): HealthFixNavigationState | null {
  if (!rawState || typeof rawState !== 'object') {
    return null;
  }
  const record = rawState as Partial<HealthFixNavigationState>;
  const fix = record.healthFix;
  const ret = record.healthReturn;
  if (!fix || !ret || typeof fix !== 'object' || typeof ret !== 'object') {
    return null;
  }
  if (
    typeof fix.definitionId !== 'string' ||
    !fix.definitionId ||
    typeof fix.stableId !== 'string' ||
    typeof fix.pointer !== 'string' ||
    typeof fix.title !== 'string' ||
    typeof ret.path !== 'string'
  ) {
    return null;
  }
  if (ret.path.startsWith('/releases?')) {
    const { reviewFilter, targetChangeSetId } = ret;
    const params = new URLSearchParams(ret.path.slice('/releases?'.length));
    if (
      fix.kind !== 'objectType' ||
      !targetChangeSetId ||
      params.get('review') !== targetChangeSetId ||
      typeof reviewFilter?.key !== 'string' ||
      typeof reviewFilter.readOnly !== 'boolean' ||
      (reviewFilter.tab !== 'warning' && reviewFilter.tab !== 'blocking')
    ) return null;
  } else if (ret.path.split('?')[0] !== '/health' || ret.reviewFilter) {
    return null;
  }
  if (
    ret.memberId !== currentScope.memberId ||
    ret.authzGeneration !== currentScope.authzGeneration
  ) {
    return null;
  }
  if (
    currentScope.domainScope !== undefined &&
    currentScope.changeSetId !== undefined &&
    currentScope.release !== undefined &&
    !isHealthReturnInScope(ret, {
      memberId: currentScope.memberId,
      authzGeneration: currentScope.authzGeneration,
      domainScope: currentScope.domainScope,
      changeSetId: currentScope.changeSetId,
      release: currentScope.release,
    })
  ) {
    return null;
  }
  return {
    healthFix: fix,
    healthReturn: ret,
  };
}

/** 从 React Router location.state 安全读取从定义页返回健康检查时的编辑标记。 */
export function readHealthReturnedNavigationState(
  rawState: unknown,
): HealthReturnedNavigationState['healthReturned'] | null {
  if (!rawState || typeof rawState !== 'object') {
    return null;
  }
  const returned = (rawState as Partial<HealthReturnedNavigationState>).healthReturned;
  if (!returned || typeof returned !== 'object' || typeof returned.fromDefinitionId !== 'string') {
    return null;
  }
  return {
    fromDefinitionId: returned.fromDefinitionId,
    didEdit: Boolean(returned.didEdit),
    latestChangeRevision:
      typeof returned.latestChangeRevision === 'number' ? returned.latestChangeRevision : null,
  };
}

/** 解析 RFC 6901 JSON Pointer 为段数组，供各定义页面定位具体字段（绝不把旧序号套给换序后的子项）。 */
export function parseHealthPointerSegments(pointer: string): string[] {
  const trimmed = pointer.trim();
  if (!trimmed || trimmed === '/') {
    return [];
  }
  return trimmed
    .replace(/^\/+/, '')
    .split('/')
    .map((segment) => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
    .filter((segment) => segment.length > 0);
}

/** 从 JSON Pointer 提取要聚焦的字段名：若指向内嵌列表项（如 /properties/2/unit），只取字段名（unit），项定位必须另凭 stableId。 */
export function extractHealthPointerFieldName(pointer: string): string {
  const segments = parseHealthPointerSegments(pointer);
  if (segments.length === 0) {
    return '';
  }
  if (segments[0] === 'properties') {
    if (segments.length >= 3 && /^\d+$/.test(segments[1] ?? '')) {
      return segments[2] ?? '';
    }
    if (segments.length === 2 && /^\d+$/.test(segments[1] ?? '')) {
      return 'name';
    }
    return 'properties';
  }
  return segments[0] ?? '';
}
