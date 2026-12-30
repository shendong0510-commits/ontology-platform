// 可复用定义页作用域内存存储：按身份、授权代次、业务域、发布号与改动单隔离列表任务位与未决提交会话（计划+本地表单+版本），不写入浏览器持久存储。
import type { SaveObjectDraftPrecondition } from '../../shared/api/definitions';
import type {
  AllowedValues,
  DefinitionLabels,
  DefinitionStatus,
  DefinitionVisibility,
  PropertyBaseType,
  PropertyRole,
  ReusableDraft,
  ReusableKind,
  ValueRange,
} from '../../shared/api/reusable';

export interface EditableInterfacePropertyRow {
  readonly rowKey: string;
  /** 已有接口属性稳定编号，改名/换序/保存时必须原样保留；新建行留空由服务端分配。 */
  readonly stableId: string | null;
  readonly mode: 'shared' | 'custom';
  readonly sharedProperty: string | null;
  readonly name: string;
  readonly apiName: string;
  readonly baseType: PropertyBaseType;
  readonly valueType: string | null;
  readonly role: PropertyRole | '';
  readonly required: boolean;
}

export interface ReusableFormState {
  readonly kind: ReusableKind;
  readonly stableId: string | null;
  readonly domainId: string;
  /** 是否已有已发布基线（已发布的值类型与共享属性禁止更改 baseType）。 */
  readonly isPublished: boolean;
  readonly revision: number | null;
  readonly etag: string | null;
  readonly name: string;
  readonly apiName: string;
  readonly description: string;
  readonly aliasesText: string;
  readonly labels: DefinitionLabels | undefined;
  readonly visibility: DefinitionVisibility;
  readonly status: DefinitionStatus;
  // 值类型与共享属性共用
  readonly baseType: PropertyBaseType;
  // 值类型专属
  readonly namespace: string;
  readonly oneOf: AllowedValues;
  readonly range: ValueRange | undefined;
  readonly pattern: string;
  readonly scaleText: string;
  // 共享属性专属
  readonly valueType: string | null;
  readonly unitFixed: string;
  readonly role: PropertyRole | '';
  readonly displayFormat: string;
  // 接口专属
  readonly properties: readonly EditableInterfacePropertyRow[];
}

export interface ReusableScopeDescriptor {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly release: number | null;
  readonly changeSetId: string | null;
}

export interface ReusableListTaskState {
  readonly kind: ReusableKind;
  readonly searchInput: string;
  readonly appliedSearch: string;
  readonly labelFilter: string;
  readonly cursorStack: ReadonlyArray<string | undefined>;
  readonly pageIndex: number;
  readonly selectedId: string | null;
  readonly scrollTop: number;
}

export interface ReusablePendingCommitPlan {
  readonly kind: ReusableKind;
  /** 新建时为 null，更新已有定义时为稳定标识。 */
  readonly stableId: string | null;
  readonly domainId: string;
  readonly changeId: string;
  readonly precondition: SaveObjectDraftPrecondition | null;
  readonly idempotencyKey: string;
  readonly payload: ReusableDraft;
  /** 本次提交的接口属性行键顺序，供回执按位回填新建接口属性的稳定标识。 */
  readonly interfaceRowKeys: readonly string[];
  /** 提交时对应的本地编辑版本，用于判定等待回执期间是否又产生了新输入。 */
  readonly sentLocalVersion: number;
}

/** 同一作用域与编辑目标的未决提交会话：同时保留原提交计划、最新可恢复表单（含接口行键）与本地编辑版本。 */
export interface ReusablePendingSession {
  readonly plan: ReusablePendingCommitPlan;
  readonly form: ReusableFormState;
  readonly localVersion: number;
}

interface ScopedBucket {
  readonly memberId: string;
  readonly authzGeneration: number;
  listState: ReusableListTaskState | null;
  pendingSessions: Map<string, ReusablePendingSession>;
}

const scopeBuckets = new Map<string, ScopedBucket>();

/** 构造包含完整安全边界的隔离键。 */
export function buildReusableScopeKey(scope: ReusableScopeDescriptor): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainScope ?? '__none__',
    scope.release === null ? 'r:none' : `r:${scope.release}`,
    scope.changeSetId ?? 'c:published',
  ].join('|');
}

function getOrCreateBucket(scope: ReusableScopeDescriptor): ScopedBucket {
  const key = buildReusableScopeKey(scope);
  const existing = scopeBuckets.get(key);
  if (existing) {
    return existing;
  }
  const created: ScopedBucket = {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    listState: null,
    pendingSessions: new Map(),
  };
  scopeBuckets.set(key, created);
  return created;
}

/** 构造编辑目标键，包含实际归属业务域，避免全部业务域下为不同域新建时串稿。 */
export function buildReusableTargetKey(
  kind: ReusableKind,
  domainId: string,
  stableId: string | null,
): string {
  return `${kind}:${domainId}:${stableId ?? '__new__'}`;
}

export function getScopedReusableListState(
  scope: ReusableScopeDescriptor,
): ReusableListTaskState | null {
  return scopeBuckets.get(buildReusableScopeKey(scope))?.listState ?? null;
}

export function setScopedReusableListState(
  scope: ReusableScopeDescriptor,
  state: ReusableListTaskState,
): void {
  const bucket = getOrCreateBucket(scope);
  bucket.listState = state;
}

export function getScopedReusablePendingSession(
  scope: ReusableScopeDescriptor,
  targetKey: string,
): ReusablePendingSession | null {
  return scopeBuckets.get(buildReusableScopeKey(scope))?.pendingSessions.get(targetKey) ?? null;
}

export function setScopedReusablePendingSession(
  scope: ReusableScopeDescriptor,
  targetKey: string,
  session: ReusablePendingSession,
): void {
  const bucket = getOrCreateBucket(scope);
  bucket.pendingSessions.set(targetKey, session);
}

export function clearScopedReusablePendingSession(
  scope: ReusableScopeDescriptor,
  targetKey: string,
): void {
  const bucket = scopeBuckets.get(buildReusableScopeKey(scope));
  bucket?.pendingSessions.delete(targetKey);
}

/** 清理当前作用域下的全部未决提交会话（如改动单失写或不可用时调用）。 */
export function clearScopedReusablePendingSessions(scope: ReusableScopeDescriptor): void {
  const bucket = scopeBuckets.get(buildReusableScopeKey(scope));
  bucket?.pendingSessions.clear();
}

/** 切换成员或授权代次变化时清理其余身份与代次的内存记录。 */
export function pruneOtherReusableAuthScopes(memberId: string, authzGeneration: number): void {
  for (const [key, bucket] of scopeBuckets.entries()) {
    if (bucket.memberId !== memberId || bucket.authzGeneration !== authzGeneration) {
      scopeBuckets.delete(key);
    }
  }
}
