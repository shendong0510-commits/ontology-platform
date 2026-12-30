// 对象草稿串行自动保存与查重 Hook：发出前持久化未决计划、卸载返回自动按原键核实并续存、412 冲突对照与网络不明同键重试。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import type {
  ActiveChangeContextValue,
  ChangeSaveTarget,
  WritableChangeContext,
} from '../../../app/WorkspaceContext';
import {
  checkDefinitionName,
  createObjectDraft,
  type DefinitionDetail,
  type DefinitionSummary,
  getDefinition,
  type ObjectDraftReceipt,
  saveObjectDraft,
} from '../../../shared/api/definitions';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type ParsedProblem,
  StaleSessionResponseError,
} from '../../../shared/api/requests';
import {
  findHiddenReplacementBlockers,
  type HiddenReplacementBlocker,
} from '../model/deprecation';
import {
  anchorDraftFindings,
  type AnchoredFinding,
  buildConflictDiffEntries,
  buildSummaryFromDraft,
  type ConflictDiffEntry,
  draftFromDefinitionDetail,
  type EditableObjectDraft,
  filterActiveFindings,
  hasMeaningfulDraftContent,
  syncInheritedSharedFieldsFromDetail,
  validateObjectApiNameFormat,
} from '../model/draftModel';
import { shouldPreserveDraftInScopeStore } from '../model/editorExit';
import {
  buildSavePlan,
  extractSaveProblem,
  isUncertainSaveFailure,
  type ObjectSavePlan,
  type ObjectSaveStatus,
  rebaseDraftForConflictOverwrite,
  reconcileReceiptIntoDraft,
} from '../model/saveEngine';
import {
  buildObjectTypesScopeKey,
  clearInFlightSave,
  getInFlightSave,
  migrateScopedDraftKey,
  type ObjectTypesScopeDescriptor,
  type PendingSaveOutcome,
  type PreservedObjectDraftEntry,
  setScopedDraftEntry,
  trackInFlightSave,
} from '../model/scopeStore';

export type ApiNameCheckStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'invalid'
  | 'taken'
  | 'otherDraft'
  | 'error';

export interface ApiNameCheckFeedback {
  readonly status: ApiNameCheckStatus;
  readonly message: string | null;
}

export interface DraftConflictState {
  readonly problem: ParsedProblem;
  readonly loadingLatest: boolean;
  readonly latestError: ParsedProblem | null;
  readonly latestServerDetail: DefinitionDetail | null;
  readonly latestServerEtag: string | null;
  readonly diffEntries: readonly ConflictDiffEntry[];
}

export interface UseObjectDraftAutoSaveOptions {
  scope: ObjectTypesScopeDescriptor;
  activeChange: ActiveChangeContextValue;
  writableChange: WritableChangeContext | null;
  initialDraft: EditableObjectDraft;
  initialFindings: readonly AnchoredFinding[];
  preservedEntry: PreservedObjectDraftEntry | null;
  selectedPropertyRowKey: string | null;
  /** 映射向导打开期间暂停后台自动保存，防止确认前串入旧版本保存造成 412 或重复新建。 */
  paused?: boolean;
  /** 当在已发布预编辑模式下产生真实修改且尚未挂载可写改动单时触发，按需申请或选择工作草稿。 */
  onRequireWritableChange?: () => void;
  onDraftSaved: (payload: {
    summary: DefinitionSummary;
    receipt: ObjectDraftReceipt;
    etag: string;
    wasNew: boolean;
    editorKey: string;
  }) => void;
  onLocalDraftMutated: () => void;
}

export interface UseObjectDraftAutoSaveResult {
  draft: EditableObjectDraft;
  saveStatus: ObjectSaveStatus;
  hasUnsavedChanges: boolean;
  activeFindings: readonly AnchoredFinding[];
  lastError: ParsedProblem | null;
  failedRetryPlan: ObjectSavePlan | null;
  permissionBlocked: boolean;
  /** 对象或属性含当前无权查看的替代项时，暂停无效自动保存并仅在保存意图触发时给出处理引导。 */
  hiddenReplacementBlocker: HiddenReplacementBlocker;
  hiddenReplacementSaveAttempted: boolean;
  conflict: DraftConflictState | null;
  nameCheck: ApiNameCheckFeedback;
  updateDraft: (updater: (prev: EditableObjectDraft) => EditableObjectDraft) => void;
  saveNow: () => void;
  cancelPendingAutoSave: () => void;
  /** 仅清除本地未落库的内存草稿与待发计时器，绝不删除或撤回服务端已存草稿或改动单。 */
  discardLocalDraft: () => void;
  retryLastSave: () => void;
  reloadConflictLatest: () => void;
  acceptServerLatestOnConflict: () => void;
  overwriteWithLocalOnConflict: () => void;
}

const AUTO_SAVE_DEBOUNCE_MS = 450;
const NAME_CHECK_DEBOUNCE_MS = 320;

function areFindingsEqual(
  prev: readonly AnchoredFinding[],
  next: readonly AnchoredFinding[],
): boolean {
  if (prev.length !== next.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i]?.id !== next[i]?.id) {
      return false;
    }
  }
  return true;
}

function computeListProjectionSignature(
  draft: EditableObjectDraft,
  status: ObjectSaveStatus,
): string {
  const labelsSig = draft.labels
    ? `${draft.labels.primary ?? ''}|${(draft.labels.others ?? []).join(',')}`
    : '';
  return `${draft.stableId ?? ''}|${draft.itemRevision ?? ''}|${draft.status}|${draft.name}|${draft.apiName}|${draft.sourceKind}|${draft.tableSource?.main.tableId ?? ''}|${draft.tableSource?.extensions.length ?? 0}|${labelsSig}|${status}`;
}

/** 为单个对象草稿提供输入即反馈、短暂停顿合并、单项串行保存、跨路由未决计划恢复、412 对照与同键重试。 */
export function useObjectDraftAutoSave({
  scope,
  activeChange,
  writableChange,
  initialDraft,
  initialFindings,
  preservedEntry,
  selectedPropertyRowKey,
  paused = false,
  onRequireWritableChange,
  onDraftSaved,
  onLocalDraftMutated,
}: UseObjectDraftAutoSaveOptions): UseObjectDraftAutoSaveResult {
  const requestClient = useRequestClient();
  const scopeKey = buildObjectTypesScopeKey(scope);
  const writableChangeId = writableChange?.id ?? null;
  const writableChangeRevision = writableChange?.revision ?? null;
  const activeChangeId = activeChange.id;

  const startingDraft = preservedEntry?.draft ?? initialDraft;
  const startingFindings = preservedEntry
    ? [...preservedEntry.activeFindings]
    : [...initialFindings];

  const [draft, setDraft] = useState<EditableObjectDraft>(startingDraft);
  const [localVersion, setLocalVersion] = useState<number>(preservedEntry?.localVersion ?? 0);
  const [confirmedVersion, setConfirmedVersion] = useState<number>(
    preservedEntry?.confirmedVersion ?? 0,
  );
  const [saveStatus, setSaveStatus] = useState<ObjectSaveStatus>(
    preservedEntry?.status ?? (startingDraft.itemRevision !== null ? 'saved' : 'idle'),
  );
  const [activeFindings, setActiveFindings] = useState<AnchoredFinding[]>(() =>
    filterActiveFindings(startingFindings, startingDraft),
  );
  const [failedRetryPlan, setFailedRetryPlan] = useState<ObjectSavePlan | null>(
    preservedEntry?.failedRetryPlan ?? null,
  );
  const [lastError, setLastError] = useState<ParsedProblem | null>(
    preservedEntry?.lastError ?? null,
  );
  const [permissionBlocked, setPermissionBlocked] = useState(false);
  const [hiddenReplacementSaveAttempted, setHiddenReplacementSaveAttempted] = useState(false);
  const [conflict, setConflict] = useState<DraftConflictState | null>(
    preservedEntry?.conflictActive
      ? {
          problem: {
            status: 412,
            code: 'precondition_failed',
            title: '草稿版本已更新',
            detail: '其他位置已保存了更新版本，请对照后再决定如何处理。',
            requestId: null,
            retryable: false,
            fieldErrors: [],
          },
          loadingLatest: false,
          latestError: null,
          latestServerDetail: null,
          latestServerEtag: null,
          diffEntries: [],
        }
      : null,
  );
  const [followUpTick, setFollowUpTick] = useState(0);

  const draftRef = useRef<EditableObjectDraft>(startingDraft);
  const localVersionRef = useRef<number>(preservedEntry?.localVersion ?? 0);
  const confirmedVersionRef = useRef<number>(preservedEntry?.confirmedVersion ?? 0);
  const rawAnchoredFindingsRef = useRef<AnchoredFinding[]>(startingFindings);
  const activeFindingsRef = useRef<AnchoredFinding[]>(activeFindings);
  const listProjectionSigRef = useRef<string>(
    computeListProjectionSignature(startingDraft, saveStatus),
  );
  const pendingSavePlanRef = useRef<ObjectSavePlan | null>(
    preservedEntry?.pendingSavePlan ?? null,
  );
  const initialSettledOutcomeRef = useRef<PendingSaveOutcome | null>(
    preservedEntry?.settledPendingOutcome ?? null,
  );
  const failedRetryPlanRef = useRef<ObjectSavePlan | null>(preservedEntry?.failedRetryPlan ?? null);
  const conflictRef = useRef<DraftConflictState | null>(conflict);
  const saveStatusRef = useRef<ObjectSaveStatus>(saveStatus);
  const lastErrorRef = useRef<ParsedProblem | null>(lastError);
  const permissionBlockedRef = useRef<boolean>(false);
  const inFlightRef = useRef<boolean>(false);
  const pendingFollowUpRef = useRef<boolean>(false);
  const resumedOnMountRef = useRef<boolean>(false);
  const lastAppliedChangeRevRef = useRef<number>(writableChangeRevision ?? 0);
  // 记录已完成共享继承同步的改动单修订：仅在重开缓存草稿或外部推进整单修订时拉取，避免自身每次自动保存回执重读整份详情
  const lastSyncedChangeRevRef = useRef<number | null>(
    preservedEntry ? null : (writableChangeRevision ?? null),
  );
  const debounceTimerRef = useRef<number | null>(null);
  const mountedRef = useRef<boolean>(true);
  const scopeKeyRef = useRef<string>(scopeKey);
  const scopeRef = useRef<ObjectTypesScopeDescriptor>(scope);
  const activeChangeRef = useRef<ActiveChangeContextValue>(activeChange);
  const writableChangeRef = useRef<WritableChangeContext | null>(writableChange);
  const onDraftSavedRef = useRef(onDraftSaved);
  const onLocalDraftMutatedRef = useRef(onLocalDraftMutated);
  const onRequireWritableChangeRef = useRef(onRequireWritableChange);
  const selectedPropKeyRef = useRef<string | null>(selectedPropertyRowKey);
  const pausedRef = useRef<boolean>(paused);

  // 仅同步最新 ref，不触发任何状态更新或副作用循环
  activeChangeRef.current = activeChange;
  writableChangeRef.current = writableChange;
  onDraftSavedRef.current = onDraftSaved;
  onLocalDraftMutatedRef.current = onLocalDraftMutated;
  onRequireWritableChangeRef.current = onRequireWritableChange;
  selectedPropKeyRef.current = selectedPropertyRowKey;
  pausedRef.current = paused;
  scopeKeyRef.current = scopeKey;
  scopeRef.current = scope;
  conflictRef.current = conflict;
  saveStatusRef.current = saveStatus;
  lastErrorRef.current = lastError;
  failedRetryPlanRef.current = failedRetryPlan;
  permissionBlockedRef.current = permissionBlocked;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  const persistEntryToScopeStore = useCallback(
    (next: {
      draft: EditableObjectDraft;
      localVersion: number;
      confirmedVersion: number;
      status: ObjectSaveStatus;
      findings: readonly AnchoredFinding[];
      pendingPlan: ObjectSavePlan | null;
      retryPlan: ObjectSavePlan | null;
      error: ParsedProblem | null;
      conflictActive: boolean;
    }) => {
      const storageKey = next.draft.stableId ?? next.draft.editorKey;
      // 未绑定可写改动单（已发布预编辑态）绝不写入同范围内存草稿桶，避免离开或切单残留空条目
      if (!writableChangeRef.current) {
        setScopedDraftEntry(scopeRef.current, storageKey, null);
        return;
      }
      const shouldPreserve = shouldPreserveDraftInScopeStore({
        stableId: next.draft.stableId,
        hasMeaningfulContent: hasMeaningfulDraftContent(next.draft),
        localVersion: next.localVersion,
        confirmedVersion: next.confirmedVersion,
        hasPendingPlan: Boolean(next.pendingPlan),
        hasRetryPlan: Boolean(next.retryPlan),
        conflictActive: next.conflictActive,
        status: next.status,
      });

      if (!shouldPreserve) {
        setScopedDraftEntry(scopeRef.current, storageKey, null);
        return;
      }

      setScopedDraftEntry(scopeRef.current, storageKey, {
        draft: next.draft,
        localVersion: next.localVersion,
        confirmedVersion: next.confirmedVersion,
        status: next.status,
        activeFindings: next.findings,
        pendingSavePlan: next.pendingPlan,
        settledPendingOutcome: null,
        failedRetryPlan: next.retryPlan,
        lastError: next.error,
        conflictActive: next.conflictActive,
        selectedPropertyRowKey: selectedPropKeyRef.current,
      });
    },
    [],
  );

  const loadLatestForConflict = useCallback(
    async (stableId: string, changeId: string) => {
      const capturedScopeKey = scopeKeyRef.current;
      setConflict((prev) =>
        prev
          ? {
              ...prev,
              loadingLatest: true,
              latestError: null,
            }
          : prev,
      );

      try {
        const latest = await getDefinition(requestClient, stableId, { change: changeId });
        if (!mountedRef.current || scopeKeyRef.current !== capturedScopeKey) {
          return;
        }
        setConflict((prev) => {
          if (!prev) {
            return prev;
          }
          return {
            ...prev,
            loadingLatest: false,
            latestError: null,
            latestServerDetail: latest.data,
            latestServerEtag: latest.etag,
            diffEntries: buildConflictDiffEntries(latest.data.document, draftRef.current),
          };
        });
      } catch (caught: unknown) {
        if (isAbortOrStaleError(caught)) {
          return;
        }
        if (!mountedRef.current || scopeKeyRef.current !== capturedScopeKey) {
          return;
        }
        setConflict((prev) =>
          prev
            ? {
                ...prev,
                loadingLatest: false,
                latestError: extractSaveProblem(caught, '读取最新版本失败，请重试。'),
              }
            : prev,
        );
      }
    },
    [requestClient],
  );

  const applySaveOutcome = useCallback(
    (
      plan: ObjectSavePlan,
      outcome: PendingSaveOutcome,
      target: ChangeSaveTarget,
      capturedScopeKey: string,
      capturedActiveScopeKey: string,
    ) => {
      inFlightRef.current = false;

      if (!mountedRef.current || scopeKeyRef.current !== capturedScopeKey) {
        return;
      }
      if (
        !activeChangeRef.current.isScopeCurrent(capturedActiveScopeKey) ||
        activeChangeRef.current.id !== target.changeId
      ) {
        return;
      }

      const writable = writableChangeRef.current;
      if (!writable) {
        return;
      }

      clearInFlightSave(scopeRef.current, plan.idempotencyKey);
      pendingSavePlanRef.current = null;

      if (outcome.kind === 'succeeded') {
        const { result } = outcome;
        // 仅经 applyChangeReceipt 推进整单修订号，绝不直接改写改动单上下文或回填输入
        const applied = writable.applyChangeReceipt(
          { id: result.receipt.changeId, revision: result.receipt.changeRevision },
          target,
        );
        if (applied) {
          lastAppliedChangeRevRef.current = Math.max(
            lastAppliedChangeRevRef.current,
            result.receipt.changeRevision,
          );
        }
        // 本对象自身自动保存回执已推进整单修订，不触发额外重读整份详情
        lastSyncedChangeRevRef.current = Math.max(
          lastSyncedChangeRevRef.current ?? 0,
          result.receipt.changeRevision,
        );

        const wasNew = draftRef.current.stableId === null;
        const reconciled = reconcileReceiptIntoDraft({
          currentDraft: draftRef.current,
          currentLocalVersion: localVersionRef.current,
          previousConfirmedVersion: confirmedVersionRef.current,
          plan,
          receipt: result.receipt,
          itemEtag: result.etag,
        });

        draftRef.current = reconciled.nextDraft;
        confirmedVersionRef.current = reconciled.nextConfirmedVersion;
        rawAnchoredFindingsRef.current = anchorDraftFindings(
          result.receipt.findings,
          plan.snapshotDraft,
          plan.propertyRowKeys,
          result.receipt.document.properties,
        );
        failedRetryPlanRef.current = null;

        setDraft(reconciled.nextDraft);
        setConfirmedVersion(reconciled.nextConfirmedVersion);
        activeFindingsRef.current = reconciled.activeFindings;
        setActiveFindings(reconciled.activeFindings);
        setFailedRetryPlan(null);
        setLastError(null);

        if (wasNew && reconciled.nextDraft.stableId) {
          migrateScopedDraftKey(
            scopeRef.current,
            reconciled.nextDraft.editorKey,
            reconciled.nextDraft.stableId,
          );
        }

        const nextStatus: ObjectSaveStatus = reconciled.confirmedLatest ? 'saved' : 'saving';
        listProjectionSigRef.current = computeListProjectionSignature(
          reconciled.nextDraft,
          nextStatus,
        );
        setSaveStatus(nextStatus);

        persistEntryToScopeStore({
          draft: reconciled.nextDraft,
          localVersion: localVersionRef.current,
          confirmedVersion: reconciled.nextConfirmedVersion,
          status: nextStatus,
          findings: reconciled.activeFindings,
          pendingPlan: null,
          retryPlan: null,
          error: null,
          conflictActive: false,
        });

        onDraftSavedRef.current({
          summary: buildSummaryFromDraft(reconciled.nextDraft),
          receipt: result.receipt,
          etag: result.etag,
          wasNew,
          editorKey: reconciled.nextDraft.editorKey,
        });

        // 在途期间若有新输入或延迟引用刚拿到 ID，绝不显示已保存并立即续存
        if (reconciled.needsFollowUpSave) {
          pendingFollowUpRef.current = true;
          setFollowUpTick((tick) => tick + 1);
        }
        return;
      }

      const caught = outcome.error;
      if (isAbortOrStaleError(caught)) {
        if (caught instanceof StaleSessionResponseError && caught.versionConflict) {
          setLastError({
            status: 412,
            code: 'precondition_failed',
            title: '草稿版本已更新',
            detail: caught.message,
            requestId: caught.requestId,
            retryable: false,
            fieldErrors: [],
          });
          setSaveStatus('error');
        }
        return;
      }

      // HTTP 412 版本冲突：完整保留本地输入并拉取最新草稿供用户对照决策
      if (caught instanceof ApiProblemError && caught.problem.status === 412) {
        failedRetryPlanRef.current = null;
        setFailedRetryPlan(null);
        setLastError(null);
        setSaveStatus('conflict');
        const nextConflict: DraftConflictState = {
          problem: caught.problem,
          loadingLatest: false,
          latestError: null,
          latestServerDetail: null,
          latestServerEtag: caught.meta.etag,
          diffEntries: [],
        };
        conflictRef.current = nextConflict;
        setConflict(nextConflict);
        persistEntryToScopeStore({
          draft: draftRef.current,
          localVersion: localVersionRef.current,
          confirmedVersion: confirmedVersionRef.current,
          status: 'conflict',
          findings: filterActiveFindings(rawAnchoredFindingsRef.current, draftRef.current),
          pendingPlan: null,
          retryPlan: null,
          error: null,
          conflictActive: true,
        });
        const conflictId = plan.stableId ?? draftRef.current.stableId;
        if (conflictId) {
          void loadLatestForConflict(conflictId, plan.changeId);
        }
        return;
      }

      // HTTP 403 / 404 权限撤销或改动单不可写：停止自动保存，保留本地文本供复制
      if (
        caught instanceof ApiProblemError &&
        (caught.problem.status === 403 || caught.problem.status === 404)
      ) {
        permissionBlockedRef.current = true;
        failedRetryPlanRef.current = null;
        setPermissionBlocked(true);
        setFailedRetryPlan(null);
        setLastError(caught.problem);
        setSaveStatus('error');
        persistEntryToScopeStore({
          draft: draftRef.current,
          localVersion: localVersionRef.current,
          confirmedVersion: confirmedVersionRef.current,
          status: 'error',
          findings: filterActiveFindings(rawAnchoredFindingsRef.current, draftRef.current),
          pendingPlan: null,
          retryPlan: null,
          error: caught.problem,
          conflictActive: false,
        });
        return;
      }

      // 网络未知是否成功：锁定原请求与原幂等键，供同键重试核实
      if (isUncertainSaveFailure(caught)) {
        const problem = extractSaveProblem(
          caught,
          '连接中断，尚不能确认上次保存是否已生效。请使用原请求重试以核实结果。',
        );
        failedRetryPlanRef.current = plan;
        setFailedRetryPlan(plan);
        setLastError(problem);
        setSaveStatus('error');
        persistEntryToScopeStore({
          draft: draftRef.current,
          localVersion: localVersionRef.current,
          confirmedVersion: confirmedVersionRef.current,
          status: 'error',
          findings: filterActiveFindings(rawAnchoredFindingsRef.current, draftRef.current),
          pendingPlan: null,
          retryPlan: plan,
          error: problem,
          conflictActive: false,
        });
        return;
      }

      const problem = extractSaveProblem(caught, '保存失败，请检查输入后重试。');
      failedRetryPlanRef.current = null;
      setFailedRetryPlan(null);
      setLastError(problem);
      setSaveStatus('error');
      persistEntryToScopeStore({
        draft: draftRef.current,
        localVersion: localVersionRef.current,
        confirmedVersion: confirmedVersionRef.current,
        status: 'error',
        findings: filterActiveFindings(rawAnchoredFindingsRef.current, draftRef.current),
        pendingPlan: null,
        retryPlan: null,
        error: problem,
        conflictActive: false,
      });
    },
    [loadLatestForConflict, persistEntryToScopeStore],
  );

  const executeSave = useCallback(
    async (overridePlan?: ObjectSavePlan) => {
      if (!mountedRef.current || inFlightRef.current) {
        return;
      }
      if (pausedRef.current && !overridePlan) {
        return;
      }
      if (permissionBlockedRef.current || conflictRef.current) {
        return;
      }
      if (!overridePlan && failedRetryPlanRef.current) {
        return;
      }

      const writable = writableChangeRef.current;
      if (!writable) {
        if (!overridePlan) {
          const current = draftRef.current;
          const hasRealChanges =
            localVersionRef.current > confirmedVersionRef.current &&
            (current.stableId !== null || hasMeaningfulDraftContent(current));
          if (hasRealChanges) {
            onRequireWritableChangeRef.current?.();
          }
        }
        return;
      }
      if (writable.revision < lastAppliedChangeRevRef.current) {
        return;
      }

      const currentDraft = draftRef.current;
      const hiddenBlocker = findHiddenReplacementBlockers(currentDraft);
      if (hiddenBlocker.hasHiddenReplacement) {
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        pendingFollowUpRef.current = false;
        setHiddenReplacementSaveAttempted(true);
        setLastError(null);
        setSaveStatus('dirty');
        return;
      }

      if (!overridePlan) {
        if (currentDraft.stableId === null && !hasMeaningfulDraftContent(currentDraft)) {
          return;
        }
        if (
          localVersionRef.current <= confirmedVersionRef.current &&
          !pendingFollowUpRef.current
        ) {
          return;
        }
      }

      const target = writable.captureSaveTarget();
      if (overridePlan && overridePlan.changeId !== target.changeId) {
        return;
      }

      const plan =
        overridePlan ??
        buildSavePlan(currentDraft, target.changeId, localVersionRef.current, undefined, {
          usePropertyRefs: true,
        });
      const capturedScopeKey = scopeKeyRef.current;
      const capturedActiveScopeKey = activeChangeRef.current.scopeKey;

      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }

      // 发出请求前先将未决计划存入同范围内存，确保导航卸载与返回后可按原键核实而不重复建单
      inFlightRef.current = true;
      pendingFollowUpRef.current = false;
      pendingSavePlanRef.current = plan;
      setSaveStatus('saving');
      setLastError(null);

      persistEntryToScopeStore({
        draft: draftRef.current,
        localVersion: localVersionRef.current,
        confirmedVersion: confirmedVersionRef.current,
        status: 'saving',
        findings: filterActiveFindings(rawAnchoredFindingsRef.current, draftRef.current),
        pendingPlan: plan,
        retryPlan: null,
        error: null,
        conflictActive: false,
      });

      const rawPromise =
        plan.kind === 'create'
          ? createObjectDraft(requestClient, plan.changeId, plan.payload, {
              idempotencyKey: plan.idempotencyKey,
            })
          : saveObjectDraft(
              requestClient,
              plan.changeId,
              plan.stableId as string,
              plan.payload,
              {
                precondition: plan.precondition ?? { kind: 'first-draft' },
                idempotencyKey: plan.idempotencyKey,
              },
            );

      const outcome = await trackInFlightSave(scopeRef.current, plan, rawPromise);
      applySaveOutcome(plan, outcome, target, capturedScopeKey, capturedActiveScopeKey);
    },
    [applySaveOutcome, persistEntryToScopeStore, requestClient],
  );

  // 返回同一授权+域+发布+可写单+原编辑对象时：优先接续或合入未决计划，未发的 dirty 编辑自动续存
  useEffect(() => {
    if (resumedOnMountRef.current || !writableChangeId) {
      return;
    }
    const writable = writableChangeRef.current;
    if (!writable || permissionBlockedRef.current || conflictRef.current) {
      return;
    }
    resumedOnMountRef.current = true;

    const pendingPlan = pendingSavePlanRef.current;
    if (pendingPlan) {
      if (pendingPlan.changeId !== writable.id) {
        pendingSavePlanRef.current = null;
        return;
      }
      const target = writable.captureSaveTarget();
      const capturedScopeKey = scopeKeyRef.current;
      const capturedActiveScopeKey = activeChangeRef.current.scopeKey;

      // 1. 卸载期间原请求已返回：直接校验当前可写作用域后合入 ID 并追存后续输入
      const settled = initialSettledOutcomeRef.current;
      if (settled) {
        initialSettledOutcomeRef.current = null;
        applySaveOutcome(pendingPlan, settled, target, capturedScopeKey, capturedActiveScopeKey);
        return;
      }

      // 2. 原请求仍在途：直接等待同一个 Promise，绝不重复 POST 也不卡在“正在保存”
      const liveFlight = getInFlightSave(scopeRef.current, pendingPlan.idempotencyKey);
      if (liveFlight) {
        inFlightRef.current = true;
        setSaveStatus('saving');
        void liveFlight.then((outcome) => {
          applySaveOutcome(pendingPlan, outcome, target, capturedScopeKey, capturedActiveScopeKey);
        });
        return;
      }

      // 3. 原请求已不可追踪：按原幂等键、原正文和原条件核实重放，再按行键合入 ID 并追存更新输入
      void executeSave(pendingPlan);
      return;
    }

    // 4. 离开前有尚未发出的本地修改（dirty），返回原可写范围后自动续存（含隐藏替代项时不发无效写）
    if (
      !failedRetryPlanRef.current &&
      !findHiddenReplacementBlockers(draftRef.current).hasHiddenReplacement &&
      localVersionRef.current > confirmedVersionRef.current &&
      (draftRef.current.stableId !== null || hasMeaningfulDraftContent(draftRef.current))
    ) {
      void executeSave();
    }
  }, [applySaveOutcome, executeSave, writableChangeId]);

  // 在途保存返回后若存在未确认的新输入或刚绑定 ID 的引用，待整单修订同步后立即串行续存
  useEffect(() => {
    void followUpTick;
    if (
      pendingFollowUpRef.current &&
      !inFlightRef.current &&
      !conflictRef.current &&
      !failedRetryPlanRef.current &&
      !permissionBlockedRef.current &&
      !findHiddenReplacementBlockers(draftRef.current).hasHiddenReplacement &&
      writableChangeId !== null &&
      writableChangeRevision !== null &&
      writableChangeRevision >= lastAppliedChangeRevRef.current
    ) {
      void executeSave();
    }
  }, [executeSave, followUpTick, writableChangeId, writableChangeRevision]);

  // 若恢复自同作用域缓存且此前处于 412 冲突状态，自动拉取服务端最新草稿供用户对照
  useEffect(() => {
    const currentConflict = conflictRef.current;
    const stableId = draftRef.current.stableId;
    const changeId = writableChangeId ?? activeChangeId;
    if (
      currentConflict &&
      !currentConflict.loadingLatest &&
      !currentConflict.latestServerDetail &&
      !currentConflict.latestError &&
      stableId &&
      changeId
    ) {
      void loadLatestForConflict(stableId, changeId);
    }
  }, [activeChangeId, loadLatestForConflict, writableChangeId]);

  const scheduleDebouncedSave = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (pausedRef.current) {
      return;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void executeSave();
    }, AUTO_SAVE_DEBOUNCE_MS);
  }, [executeSave]);

  // 仅在重开已缓存草稿或外部推进改动单修订时，静默刷新绑定共享属性的 7 项继承字段，避免每次自身自动保存回执重读详情
  const hasSharedBoundProp = draft.properties.some((p) => Boolean(p.sharedProperty && p.stableId));
  useEffect(() => {
    const stableId = draftRef.current.stableId;
    const changeId = writableChangeId ?? activeChangeId;
    if (!stableId || !changeId || !hasSharedBoundProp) {
      return;
    }
    const needsSync =
      lastSyncedChangeRevRef.current === null ||
      (writableChangeRevision !== null && writableChangeRevision > lastSyncedChangeRevRef.current);
    if (!needsSync) {
      return;
    }

    const controller = new AbortController();
    const capturedScopeKey = scopeKeyRef.current;
    const expectedStableId = stableId;
    const expectedChangeId = changeId;

    void getDefinition(requestClient, expectedStableId, {
      change: expectedChangeId,
      signal: controller.signal,
    })
      .then((latest) => {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          scopeKeyRef.current !== capturedScopeKey
        ) {
          return;
        }
        // 严格核对同对象、同改动单且单项/整单修订不落后，绝不应用错位或过期响应，也不覆盖手填项和本地基线
        if (
          draftRef.current.stableId !== expectedStableId ||
          latest.data.document.stableId !== expectedStableId
        ) {
          return;
        }
        if (latest.data.changeId !== expectedChangeId) {
          return;
        }
        const currentItemRev = draftRef.current.itemRevision;
        if (currentItemRev !== null) {
          if (typeof latest.data.revision !== 'number' || latest.data.revision < currentItemRev) {
            return;
          }
        }
        const minChangeRev = Math.max(
          lastAppliedChangeRevRef.current,
          lastSyncedChangeRevRef.current ?? 0,
        );
        if (
          typeof latest.data.changeRevision === 'number' &&
          latest.data.changeRevision < minChangeRev
        ) {
          return;
        }

        const observedChangeRev =
          typeof latest.data.changeRevision === 'number'
            ? latest.data.changeRevision
            : (writableChangeRevision ?? minChangeRev);
        lastSyncedChangeRevRef.current = Math.max(
          lastSyncedChangeRevRef.current ?? 0,
          observedChangeRev,
        );

        const synced = syncInheritedSharedFieldsFromDetail(draftRef.current, latest.data);
        if (synced === draftRef.current) {
          return;
        }
        draftRef.current = synced;
        setDraft(synced);
        if (
          localVersionRef.current > confirmedVersionRef.current ||
          pendingSavePlanRef.current ||
          failedRetryPlanRef.current ||
          conflictRef.current
        ) {
          persistEntryToScopeStore({
            draft: synced,
            localVersion: localVersionRef.current,
            confirmedVersion: confirmedVersionRef.current,
            status: saveStatusRef.current,
            findings: activeFindingsRef.current,
            pendingPlan: pendingSavePlanRef.current,
            retryPlan: failedRetryPlanRef.current,
            error: lastErrorRef.current,
            conflictActive: Boolean(conflictRef.current),
          });
        }
      })
      .catch(() => {
        // 静默忽略中止或瞬时网络异常，不影响当前正在进行的编辑
      });
    return () => {
      controller.abort();
    };
  }, [
    hasSharedBoundProp,
    writableChangeId,
    activeChangeId,
    writableChangeRevision,
    requestClient,
    persistEntryToScopeStore,
  ]);

  // 映射向导打开时立即取消待触发的防抖自动保存；向导取消关闭后若仍有未落库输入则恢复自动保存
  useEffect(() => {
    if (paused) {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      return;
    }
    if (
      localVersionRef.current > confirmedVersionRef.current &&
      !inFlightRef.current &&
      !pendingSavePlanRef.current &&
      !permissionBlockedRef.current &&
      !conflictRef.current &&
      !failedRetryPlanRef.current &&
      !findHiddenReplacementBlockers(draftRef.current).hasHiddenReplacement
    ) {
      scheduleDebouncedSave();
    }
  }, [paused, scheduleDebouncedSave]);

  const updateDraft = useCallback(
    (updater: (prev: EditableObjectDraft) => EditableObjectDraft) => {
      const nextDraft = updater(draftRef.current);
      if (nextDraft === draftRef.current) {
        return;
      }

      const nextVersion = localVersionRef.current + 1;
      draftRef.current = nextDraft;
      localVersionRef.current = nextVersion;

      const filteredFindings = filterActiveFindings(rawAnchoredFindingsRef.current, nextDraft);
      const nextActiveFindings = areFindingsEqual(activeFindingsRef.current, filteredFindings)
        ? activeFindingsRef.current
        : filteredFindings;
      setDraft(nextDraft);
      setLocalVersion(nextVersion);
      if (nextActiveFindings !== activeFindingsRef.current) {
        activeFindingsRef.current = nextActiveFindings;
        setActiveFindings(nextActiveFindings);
      }

      if (conflictRef.current?.latestServerDetail) {
        const latestDoc = conflictRef.current.latestServerDetail.document;
        setConflict((prev) =>
          prev
            ? {
                ...prev,
                diffEntries: buildConflictDiffEntries(latestDoc, nextDraft),
              }
            : prev,
        );
      }

      let nextStatus: ObjectSaveStatus = 'idle';
      let nextError = lastError;

      const hiddenBlocked = findHiddenReplacementBlockers(nextDraft).hasHiddenReplacement;
      if (!hiddenBlocked) {
        setHiddenReplacementSaveAttempted(false);
      }

      if (conflictRef.current) {
        nextStatus = 'conflict';
      } else if (permissionBlockedRef.current || failedRetryPlanRef.current) {
        nextStatus = 'error';
      } else if (hiddenBlocked) {
        // 原替代项不可见时保留本地编辑，绝不发出必然 422 的自动保存，待用户显式保存时给出引导
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        nextStatus = 'dirty';
        nextError = null;
        setLastError(null);
      } else if (inFlightRef.current || pendingSavePlanRef.current) {
        // 在途新输入继续保留未决计划，待原请求核实合入后再串行续存
        nextStatus = 'saving';
      } else if (nextDraft.stableId !== null || hasMeaningfulDraftContent(nextDraft)) {
        nextStatus = 'dirty';
        nextError = null;
        setLastError(null);
        scheduleDebouncedSave();
      } else {
        nextStatus = 'idle';
      }

      setSaveStatus(nextStatus);
      persistEntryToScopeStore({
        draft: nextDraft,
        localVersion: nextVersion,
        confirmedVersion: confirmedVersionRef.current,
        status: nextStatus,
        findings: nextActiveFindings,
        pendingPlan: pendingSavePlanRef.current,
        retryPlan: failedRetryPlanRef.current,
        error: nextError,
        conflictActive: Boolean(conflictRef.current),
      });

      // 仅当列表可见字段或保存态变化时通知外层，避免连续编辑说明等正文时连带重绘列表页
      const nextProjectionSig = computeListProjectionSignature(nextDraft, nextStatus);
      if (nextProjectionSig !== listProjectionSigRef.current) {
        listProjectionSigRef.current = nextProjectionSig;
        onLocalDraftMutatedRef.current();
      }
    },
    [lastError, persistEntryToScopeStore, scheduleDebouncedSave],
  );

  const saveNow = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (failedRetryPlanRef.current) {
      void executeSave(failedRetryPlanRef.current);
      return;
    }
    if (pendingSavePlanRef.current && !inFlightRef.current) {
      void executeSave(pendingSavePlanRef.current);
      return;
    }
    // 未作任何改动时不强行发起空写，避免为未修改对象产生冗余草稿
    if (
      localVersionRef.current <= confirmedVersionRef.current &&
      !pendingFollowUpRef.current
    ) {
      return;
    }
    pendingFollowUpRef.current = true;
    void executeSave();
  }, [executeSave]);

  const cancelPendingAutoSave = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    pendingFollowUpRef.current = false;
  }, []);

  const discardLocalDraft = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    pendingFollowUpRef.current = false;
    failedRetryPlanRef.current = null;
    const current = draftRef.current;
    if (current.stableId) {
      setScopedDraftEntry(scopeRef.current, current.stableId, null);
    }
    setScopedDraftEntry(scopeRef.current, current.editorKey, null);
  }, []);

  const retryLastSave = useCallback(() => {
    if (failedRetryPlanRef.current) {
      void executeSave(failedRetryPlanRef.current);
      return;
    }
    if (pendingSavePlanRef.current && !inFlightRef.current) {
      void executeSave(pendingSavePlanRef.current);
      return;
    }
    pendingFollowUpRef.current = true;
    void executeSave();
  }, [executeSave]);

  const reloadConflictLatest = useCallback(() => {
    const stableId = draftRef.current.stableId;
    const changeId = writableChangeRef.current?.id ?? activeChangeRef.current.id;
    if (stableId && changeId) {
      void loadLatestForConflict(stableId, changeId);
    }
  }, [loadLatestForConflict]);

  const acceptServerLatestOnConflict = useCallback(() => {
    const currentConflict = conflictRef.current;
    if (!currentConflict?.latestServerDetail) {
      return;
    }
    const existingRowKeyByStableId = new Map<string, string>();
    for (const prop of draftRef.current.properties) {
      if (prop.stableId) {
        existingRowKeyByStableId.set(prop.stableId, prop.rowKey);
      }
    }
    const accepted = draftFromDefinitionDetail(
      currentConflict.latestServerDetail,
      currentConflict.latestServerEtag,
      {
        editorKey: draftRef.current.editorKey,
        existingRowKeyByStableId,
      },
    );
    const nextVersion = localVersionRef.current + 1;
    const anchored = anchorDraftFindings(
      currentConflict.latestServerDetail.findings,
      accepted,
      accepted.properties.map((p) => p.rowKey),
    );
    const active = filterActiveFindings(anchored, accepted);

    draftRef.current = accepted;
    localVersionRef.current = nextVersion;
    confirmedVersionRef.current = nextVersion;
    if (typeof currentConflict.latestServerDetail.changeRevision === 'number') {
      lastSyncedChangeRevRef.current = Math.max(
        lastSyncedChangeRevRef.current ?? 0,
        currentConflict.latestServerDetail.changeRevision,
      );
    }
    rawAnchoredFindingsRef.current = anchored;
    pendingSavePlanRef.current = null;
    conflictRef.current = null;
    failedRetryPlanRef.current = null;

    setDraft(accepted);
    setLocalVersion(nextVersion);
    setConfirmedVersion(nextVersion);
    activeFindingsRef.current = active;
    setActiveFindings(active);
    setConflict(null);
    setFailedRetryPlan(null);
    setLastError(null);
    listProjectionSigRef.current = computeListProjectionSignature(accepted, 'saved');
    setSaveStatus('saved');

    persistEntryToScopeStore({
      draft: accepted,
      localVersion: nextVersion,
      confirmedVersion: nextVersion,
      status: 'saved',
      findings: active,
      pendingPlan: null,
      retryPlan: null,
      error: null,
      conflictActive: false,
    });
    onLocalDraftMutatedRef.current();
  }, [persistEntryToScopeStore]);

  const overwriteWithLocalOnConflict = useCallback(() => {
    const currentConflict = conflictRef.current;
    if (!currentConflict?.latestServerDetail) {
      return;
    }
    const rebased = rebaseDraftForConflictOverwrite(
      draftRef.current,
      currentConflict.latestServerDetail,
      currentConflict.latestServerEtag,
    );
    const nextVersion = localVersionRef.current + 1;
    draftRef.current = rebased;
    localVersionRef.current = nextVersion;
    pendingSavePlanRef.current = null;
    conflictRef.current = null;
    failedRetryPlanRef.current = null;
    pendingFollowUpRef.current = true;

    setDraft(rebased);
    setLocalVersion(nextVersion);
    setConflict(null);
    setFailedRetryPlan(null);
    setLastError(null);
    setSaveStatus('saving');

    void executeSave();
  }, [executeSave]);

  // 实时对象 API 名格式检查与服务端查重（取消过时请求、忽略迟到结果）
  const [nameCheck, setNameCheck] = useState<ApiNameCheckFeedback>({
    status: 'idle',
    message: null,
  });

  useEffect(() => {
    const trimmed = draft.apiName.trim();
    if (!trimmed) {
      setNameCheck({ status: 'idle', message: null });
      return;
    }

    const formatError = validateObjectApiNameFormat(trimmed);
    if (formatError) {
      setNameCheck({ status: 'invalid', message: formatError });
      return;
    }

    if (!writableChangeId) {
      setNameCheck({ status: 'idle', message: null });
      return;
    }

    const controller = new AbortController();
    let active = true;
    setNameCheck({ status: 'checking', message: '正在检查是否重名…' });

    const timer = window.setTimeout(() => {
      void checkDefinitionName(
        requestClient,
        {
          change: writableChangeId,
          apiName: trimmed,
          stableId: draft.stableId,
        },
        controller.signal,
      )
        .then((res) => {
          if (!active || controller.signal.aborted) {
            return;
          }
          if (res.result === 'available') {
            setNameCheck({ status: 'available', message: null });
          } else if (res.result === 'invalid') {
            setNameCheck({
              status: 'invalid',
              message: '须以大写英文字母开头，仅含英文字母和数字，不超过 64 位。',
            });
          } else if (res.result === 'taken') {
            setNameCheck({
              status: 'taken',
              message: '当前发布或本改动单中已有同名定义，请更换。',
            });
          } else {
            setNameCheck({
              status: 'otherDraft',
              message: '其他改动单也使用了该名称。',
            });
          }
        })
        .catch((caught: unknown) => {
          if (!active || isAbortOrStaleError(caught)) {
            return;
          }
          setNameCheck({
            status: 'error',
            message: '暂无法核对重名，保存时将校验。',
          });
        });
    }, NAME_CHECK_DEBOUNCE_MS);

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [draft.apiName, draft.stableId, requestClient, writableChangeId]);

  const hiddenReplacementBlocker = useMemo(
    () => findHiddenReplacementBlockers(draft),
    [draft],
  );

  const hasUnsavedChanges = useMemo(
    () =>
      localVersion > confirmedVersion ||
      Boolean(failedRetryPlan) ||
      Boolean(conflict) ||
      saveStatus === 'dirty' ||
      saveStatus === 'saving',
    [localVersion, confirmedVersion, failedRetryPlan, conflict, saveStatus],
  );

  return {
    draft,
    saveStatus,
    hasUnsavedChanges,
    activeFindings,
    lastError,
    failedRetryPlan,
    permissionBlocked,
    hiddenReplacementBlocker,
    hiddenReplacementSaveAttempted:
      hiddenReplacementSaveAttempted && hiddenReplacementBlocker.hasHiddenReplacement,
    conflict,
    nameCheck,
    updateDraft,
    saveNow,
    cancelPendingAutoSave,
    discardLocalDraft,
    retryLastSave,
    reloadConflictLatest,
    acceptServerLatestOnConflict,
    overwriteWithLocalOnConflict,
  };
}
