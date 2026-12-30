// 作用域严格隔离的内存状态存储：按成员、授权代次、域视图、发布号与改动单保存未落库草稿、未决保存计划与列表任务位置，不写持久存储。
import {
  type DefinitionDraftClearedEvent,
  type ObjectDraftSaveResult,
  subscribeDefinitionDraftCleared,
} from '../../../shared/api/definitions';
import type { ParsedProblem } from '../../../shared/api/requests';
import type { AnchoredFinding, EditableObjectDraft } from './draftModel';
import type { ObjectSavePlan, ObjectSaveStatus } from './saveEngine';

export interface ObjectTypesScopeDescriptor {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly release: number | null;
  readonly changeSetId: string | null;
}

export type ObjectTypesViewMode = 'list' | 'detail';

export interface ObjectTypesListTaskState {
  readonly searchInput: string;
  readonly appliedSearch: string;
  readonly labelFilter?: string;
  readonly cursorStack: ReadonlyArray<string | undefined>;
  readonly pageIndex: number;
  readonly selectedId: string | null;
  /** 单栏下的任务视图位置：仅在同作用域从引用返回时恢复先前详情，主动返回列表则保持列表。 */
  readonly viewMode?: ObjectTypesViewMode;
  readonly scrollTop: number;
}

export type PendingSaveOutcome =
  | { readonly kind: 'succeeded'; readonly result: ObjectDraftSaveResult }
  | { readonly kind: 'failed'; readonly error: unknown };

export interface PreservedObjectDraftEntry {
  readonly draft: EditableObjectDraft;
  readonly localVersion: number;
  readonly confirmedVersion: number;
  readonly status: ObjectSaveStatus;
  readonly activeFindings: readonly AnchoredFinding[];
  /** 请求发出前记录的未决保存计划（原幂等键、原正文、原版本、原行键顺序与条件头），在途新输入也须保留。 */
  readonly pendingSavePlan: ObjectSavePlan | null;
  /** 若编辑器卸载期间原请求已返回，暂存于同范围桶内，回到原可写作用域后才核验合入。 */
  readonly settledPendingOutcome: PendingSaveOutcome | null;
  readonly failedRetryPlan: ObjectSavePlan | null;
  readonly lastError: ParsedProblem | null;
  readonly conflictActive: boolean;
  readonly selectedPropertyRowKey: string | null;
}

interface ScopedBucket {
  readonly memberId: string;
  readonly authzGeneration: number;
  listState: ObjectTypesListTaskState | null;
  readonly drafts: Map<string, PreservedObjectDraftEntry>;
}

const buckets = new Map<string, ScopedBucket>();
const inFlightSaves = new Map<string, Promise<PendingSaveOutcome>>();

/** 构造包含完整授权与工作区维度的内存隔离键。 */
export function buildObjectTypesScopeKey(scope: ObjectTypesScopeDescriptor): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainScope ?? 'none',
    scope.release === null ? 'none' : String(scope.release),
    scope.changeSetId ?? 'published',
  ].join(':');
}

function buildInFlightKey(scope: ObjectTypesScopeDescriptor, idempotencyKey: string): string {
  return `${buildObjectTypesScopeKey(scope)}::${idempotencyKey}`;
}

function getOrCreateBucket(scope: ObjectTypesScopeDescriptor): ScopedBucket {
  const key = buildObjectTypesScopeKey(scope);
  const existing = buckets.get(key);
  if (existing) {
    return existing;
  }
  const created: ScopedBucket = {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    listState: null,
    drafts: new Map(),
  };
  buckets.set(key, created);
  return created;
}

/** 清理不属于当前成员或当前授权代次的全部缓存桶与在途登记，防止换人或撤权后残留旧状态。 */
export function pruneOtherAuthScopes(memberId: string, authzGeneration: number): void {
  const authPrefix = `${memberId}:${authzGeneration}:`;
  for (const [key, bucket] of buckets.entries()) {
    if (bucket.memberId !== memberId || bucket.authzGeneration !== authzGeneration) {
      buckets.delete(key);
    }
  }
  for (const flightKey of inFlightSaves.keys()) {
    if (!flightKey.startsWith(authPrefix)) {
      inFlightSaves.delete(flightKey);
    }
  }
}

/** 清空全部内存状态（仅供单元测试隔离重置使用）。 */
export function resetObjectTypesScopeStore(): void {
  buckets.clear();
  inFlightSaves.clear();
}

/** 读取同一作用域下保存的列表搜索、翻页、选中项与滚动位置。 */
export function getScopedListTaskState(
  scope: ObjectTypesScopeDescriptor,
): ObjectTypesListTaskState | null {
  const bucket = buckets.get(buildObjectTypesScopeKey(scope));
  return bucket?.listState ?? null;
}

/** 写入同一作用域下的列表任务位置快照。 */
export function setScopedListTaskState(
  scope: ObjectTypesScopeDescriptor,
  state: ObjectTypesListTaskState,
): void {
  const bucket = getOrCreateBucket(scope);
  bucket.listState = state;
}

/** 读取同一作用域下指定对象的未保存草稿恢复记录（支持按 stableId、editorKey 或已确认的新 ID 查找）。 */
export function getScopedDraftEntry(
  scope: ObjectTypesScopeDescriptor,
  key: string,
): PreservedObjectDraftEntry | null {
  const bucket = buckets.get(buildObjectTypesScopeKey(scope));
  if (!bucket) {
    return null;
  }
  const direct = bucket.drafts.get(key);
  if (direct) {
    return direct;
  }
  for (const entry of bucket.drafts.values()) {
    if (
      entry.draft.editorKey === key ||
      entry.draft.stableId === key ||
      (entry.settledPendingOutcome?.kind === 'succeeded' &&
        entry.settledPendingOutcome.result.receipt.id === key)
    ) {
      return entry;
    }
  }
  return null;
}

/** 列出同一作用域下全部有未落库修改、未决请求或新建未保存的草稿记录，供列表同步最新草稿视图。 */
export function listScopedDraftEntries(
  scope: ObjectTypesScopeDescriptor,
): PreservedObjectDraftEntry[] {
  const bucket = buckets.get(buildObjectTypesScopeKey(scope));
  if (!bucket) {
    return [];
  }
  return Array.from(bucket.drafts.values());
}

/** 保存或移除同一作用域下的本地未落库草稿记录。 */
export function setScopedDraftEntry(
  scope: ObjectTypesScopeDescriptor,
  key: string,
  entry: PreservedObjectDraftEntry | null,
): void {
  const scopeKey = buildObjectTypesScopeKey(scope);
  if (!entry) {
    const bucket = buckets.get(scopeKey);
    bucket?.drafts.delete(key);
    return;
  }
  const bucket = getOrCreateBucket(scope);
  bucket.drafts.set(key, entry);
}

/** 当新建草稿首次拿到服务端 stableId 时，将缓存键与列表选中项从 editorKey 平滑迁移到 stableId。 */
export function migrateScopedDraftKey(
  scope: ObjectTypesScopeDescriptor,
  oldKey: string,
  newKey: string,
): void {
  if (oldKey === newKey) {
    return;
  }
  const bucket = buckets.get(buildObjectTypesScopeKey(scope));
  if (!bucket) {
    return;
  }
  const existing = bucket.drafts.get(oldKey);
  if (existing) {
    bucket.drafts.delete(oldKey);
    bucket.drafts.set(newKey, existing);
  }
  if (bucket.listState && bucket.listState.selectedId === oldKey) {
    bucket.listState = {
      ...bucket.listState,
      selectedId: newKey,
    };
  }
}

/**
 * 登记一次已发出的保存请求：
 * 组件若在请求返回前卸载，暂存同作用域的返回结果，待用户返回同一授权与可写单时再核验合入；
 * 若身份或授权代次变更导致桶被清理，则返回结果自动丢弃。
 */
export function trackInFlightSave(
  scope: ObjectTypesScopeDescriptor,
  plan: ObjectSavePlan,
  rawPromise: Promise<ObjectDraftSaveResult>,
): Promise<PendingSaveOutcome> {
  const scopeKey = buildObjectTypesScopeKey(scope);
  const flightKey = buildInFlightKey(scope, plan.idempotencyKey);

  const tracked: Promise<PendingSaveOutcome> = rawPromise.then(
    (result): PendingSaveOutcome => ({ kind: 'succeeded', result }),
    (error: unknown): PendingSaveOutcome => ({ kind: 'failed', error }),
  );

  inFlightSaves.set(flightKey, tracked);

  void tracked.then((outcome) => {
    if (inFlightSaves.get(flightKey) === tracked) {
      inFlightSaves.delete(flightKey);
    }
    const bucket = buckets.get(scopeKey);
    if (!bucket) {
      return;
    }
    for (const [entryKey, entry] of bucket.drafts.entries()) {
      if (entry.pendingSavePlan?.idempotencyKey === plan.idempotencyKey) {
        bucket.drafts.set(entryKey, {
          ...entry,
          settledPendingOutcome: outcome,
        });
        break;
      }
    }
  });

  return tracked;
}

/** 查找同一作用域下仍在途的同幂等键保存请求，供卸载后快速返回时可靠接续等待原请求。 */
export function getInFlightSave(
  scope: ObjectTypesScopeDescriptor,
  idempotencyKey: string,
): Promise<PendingSaveOutcome> | null {
  return inFlightSaves.get(buildInFlightKey(scope, idempotencyKey)) ?? null;
}

/** 取消暂存某个已完成消费的在途登记。 */
export function clearInFlightSave(
  scope: ObjectTypesScopeDescriptor,
  idempotencyKey: string,
): void {
  inFlightSaves.delete(buildInFlightKey(scope, idempotencyKey));
}

/** 同一改动单在全部分组、指定分组及不同发布号下可能各有尚未落库的内容。 */
function* matchingDrafts(event: DefinitionDraftClearedEvent) {
  const changeSuffix = `:${event.changeId}`;
  for (const [scopeKey, bucket] of buckets.entries()) {
    if (
      bucket.memberId !== event.memberId ||
      bucket.authzGeneration !== event.authzGeneration ||
      !scopeKey.endsWith(changeSuffix)
    ) {
      continue;
    }
    for (const [entryKey, entry] of bucket.drafts.entries()) {
      const settledId =
        entry.settledPendingOutcome?.kind === 'succeeded'
          ? entry.settledPendingOutcome.result.receipt.id
          : null;
      if (
        entryKey === event.stableId ||
        entry.draft.stableId === event.stableId ||
        settledId === event.stableId
      ) {
        yield { scopeKey, bucket, entryKey, entry };
      }
    }
  }
}

export function hasLocalObjectDraft(target: DefinitionDraftClearedEvent): boolean {
  return !matchingDrafts(target).next().done;
}

/**
 * 在当前或跨页撤回/移除某个单项草稿后，立即清理同成员、同授权代次、同改动单下所有域桶中的本地未保存缓存，
 * 避免回到对象页时把已撤回或已移除的旧草稿自动重新写回服务端。
 */
export function clearScopedDraftByChangeAndStableId(event: DefinitionDraftClearedEvent): void {
  for (const { scopeKey, bucket, entryKey, entry } of matchingDrafts(event)) {
    bucket.drafts.delete(entryKey);
    if (entry.pendingSavePlan) {
      inFlightSaves.delete(`${scopeKey}::${entry.pendingSavePlan.idempotencyKey}`);
    }
  }
}

subscribeDefinitionDraftCleared(clearScopedDraftByChangeAndStableId);
