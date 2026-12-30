// 合并批次冲突处理编排 Hook：按批次强 ETag 顺序保存冲突选择与完成合并，隔离旧回执与失权原文，保留同键重试。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import { useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  useIdempotentKey,
} from '../../../shared/api/accessApi';
import {
  buildMergeBatchQueryKey,
  completeMergeBatch,
  getMergeBatch,
  invalidateMergeQueries,
  type MergeBatch,
  type MergeBatchRecord,
  type MergeChoice,
  type MergeConflict,
  type MergeReceipt,
  removeMergeBatchCache,
  resolveMergeConflict,
} from '../../../shared/api/merges';
import {
  ApiProblemError,
  createIdempotencyKey,
  type QueryKeyScope,
} from '../../../shared/api/requests';

export type ConflictSaveStatus = 'idle' | 'saving' | 'saved' | 'uncertain' | 'error';

export interface ConflictWriteState {
  status: ConflictSaveStatus;
  /** 本次成功落库的递增序号与实际保存选择，供卡片比对本地输入决定是否收起编辑器。 */
  savedSeq?: number;
  savedChoice?: MergeChoice;
  /** 是否正在沿用原幂等键确认上次未知结果的保存。 */
  isConfirmingPrevious?: boolean;
  error?: {
    message: string;
    requestId: string | null;
    fieldReason?: string | null;
  };
  pendingChoice?: MergeChoice;
}

interface UncertainConflictWrite {
  etag: string;
  idempotencyKey: string;
  choice: MergeChoice;
}

export interface MergeBatchNotice {
  kind: 'precondition_failed' | 'incomplete' | 'stale' | 'complete_retryable' | 'error';
  message: string;
  requestId: string | null;
}

export interface UseMergeBatchFlowOptions {
  changeId: string;
  batchId: string;
  onCompleted?: (receipt: MergeReceipt) => void;
  onBatchStaleDetected?: () => void;
}

export interface UseMergeBatchFlowResult {
  batch: MergeBatch | null;
  isLoading: boolean;
  isRefetching: boolean;
  loadError: { message: string; requestId: string | null } | null;
  /** 授权失效或单据无权读取时立即置位，并清除所有冲突原文展示。 */
  accessRevoked: { message: string; requestId: string | null } | null;
  /** 每个冲突当前已由服务端确认的选择（含载入时恢复的本人原选择）。 */
  decisionsByConflictId: Readonly<Record<string, MergeChoice>>;
  /** 每个冲突的保存状态与行内错误。 */
  writeStateByConflictId: Readonly<Record<string, ConflictWriteState>>;
  /** 尚存在本地未确认手动修改的冲突集合。 */
  dirtyManualIds: ReadonlySet<string>;
  /** 已由服务端确认且当前无待确认、无失败、无未保存编辑的冲突数。 */
  resolvedCount: number;
  totalCount: number;
  /** 结果待确认（回执不明）的冲突数。 */
  uncertainCount: number;
  /** 明确保存失败（如 422 校验不通过）的冲突数。 */
  errorCount: number;
  /** 仅处于本地未保存编辑（不含待确认与保存失败）的冲突数。 */
  unsavedOnlyCount: number;
  isAnySaving: boolean;
  isCompleting: boolean;
  canComplete: boolean;
  batchNotice: MergeBatchNotice | null;
  saveConflictChoice: (conflict: MergeConflict, choice: MergeChoice) => void;
  retryConflictChoice: (conflict: MergeConflict) => void;
  clearConflictError: (conflictId: string) => void;
  setManualDirty: (conflictId: string, dirty: boolean) => void;
  completeMerge: () => Promise<void>;
  refetchBatch: () => Promise<unknown>;
  clearNotice: () => void;
}

function buildChoiceFingerprint(
  batchId: string,
  etag: string,
  conflictId: string,
  choice: MergeChoice,
): string {
  const serializedValue =
    choice.choice === 'manual' ? JSON.stringify(choice.value) ?? 'undefined' : '';
  return `${batchId}|${etag}|${conflictId}|${choice.pointer}|${choice.choice}|${serializedValue}`;
}

function isStaleMergeCode(code: string): boolean {
  const normalized = code.toLowerCase();
  return (
    normalized.includes('stale') ||
    normalized.includes('outdated') ||
    normalized.includes('superseded') ||
    normalized.includes('expired')
  );
}

function isIncompleteMergeCode(code: string): boolean {
  const normalized = code.toLowerCase();
  return (
    normalized.includes('incomplete') ||
    normalized.includes('unresolved') ||
    normalized.includes('missing') ||
    normalized.includes('pending')
  );
}

/** 串行化冲突选择保存、推进批次 ETag、隔离切单/切域/换人，并在 403/404 时立即抹除受限原文。 */
export function useMergeBatchFlow({
  changeId,
  batchId,
  onCompleted,
  onBatchStaleDetected,
}: UseMergeBatchFlowOptions): UseMergeBatchFlowResult {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const location = useLocation();
  const completeIdem = useIdempotentKey();

  const { scopeKey, domainScope, isScopeCurrent, requestedChangeId } = activeChange;
  const flowBoundary = [scopeKey, changeId, batchId, location.key].join('|');

  const queryKey = useMemo(
    () => buildMergeBatchQueryKey(workspace.queryScope, changeId, batchId, domainScope),
    [workspace.queryScope, changeId, batchId, domainScope],
  );

  const [accessRevoked, setAccessRevoked] = useState<{
    message: string;
    requestId: string | null;
  } | null>(null);
  const [decisionsByConflictId, setDecisionsByConflictId] = useState<
    Record<string, MergeChoice>
  >({});
  const [writeStateByConflictId, setWriteStateByConflictId] = useState<
    Record<string, ConflictWriteState>
  >({});
  const [dirtyManualIds, setDirtyManualIds] = useState<Set<string>>(() => new Set());
  const [isCompleting, setIsCompleting] = useState(false);
  const [batchNotice, setBatchNotice] = useState<MergeBatchNotice | null>(null);

  const isMountedRef = useRef(true);
  const boundarySeqRef = useRef(0);
  const queueEpochRef = useRef(0);
  const savedSeqRef = useRef(0);
  const conflictOpSeqRef = useRef<Map<string, number>>(new Map());
  const uncertainWritesRef = useRef<Map<string, UncertainConflictWrite>>(new Map());
  const liveBoundaryRef = useRef(flowBoundary);
  const prevBoundaryRef = useRef(flowBoundary);
  const liveRequestedChangeIdRef = useRef(requestedChangeId);
  const liveBatchRevisionRef = useRef<number | null>(null);
  const liveBatchEtagRef = useRef<string | null>(null);
  const liveBatchStatusRef = useRef<MergeBatch['status'] | null>(null);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const conflictIdemMapRef = useRef<Map<string, { fingerprint: string; key: string }>>(
    new Map(),
  );
  const liveQueryKeyRef = useRef(queryKey);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      boundarySeqRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    liveBoundaryRef.current = flowBoundary;
    liveRequestedChangeIdRef.current = requestedChangeId;
    liveQueryKeyRef.current = queryKey;

    if (prevBoundaryRef.current === flowBoundary) {
      return;
    }
    prevBoundaryRef.current = flowBoundary;
    boundarySeqRef.current += 1;
    queueEpochRef.current += 1;
    savedSeqRef.current = 0;
    conflictOpSeqRef.current.clear();
    uncertainWritesRef.current.clear();
    liveBatchRevisionRef.current = null;
    liveBatchEtagRef.current = null;
    liveBatchStatusRef.current = null;
    writeQueueRef.current = Promise.resolve();
    conflictIdemMapRef.current.clear();
    completeIdem.resetKey();
    setAccessRevoked(null);
    setDecisionsByConflictId({});
    setWriteStateByConflictId({});
    setDirtyManualIds(new Set());
    setIsCompleting(false);
    setBatchNotice(null);
  }, [completeIdem, flowBoundary, queryKey, requestedChangeId]);

  const batchQuery = useQuery<MergeBatchRecord>({
    queryKey,
    enabled: Boolean(changeId && batchId) && !accessRevoked,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) => getMergeBatch(requestClient, changeId, batchId, signal),
  });

  // 监测读取时的 403/404：立即清除缓存与旧原文，防止授权收回后残留受限定义内容
  useEffect(() => {
    if (!batchQuery.error || shouldIgnoreReadError(batchQuery.error)) {
      return;
    }
    if (
      batchQuery.error instanceof ApiProblemError &&
      (batchQuery.error.problem.status === 403 || batchQuery.error.problem.status === 404)
    ) {
      removeMergeBatchCache(queryClient, workspace.queryScope, changeId, batchId);
      uncertainWritesRef.current.clear();
      conflictIdemMapRef.current.clear();
      liveBatchRevisionRef.current = null;
      liveBatchEtagRef.current = null;
      liveBatchStatusRef.current = null;
      setDecisionsByConflictId({});
      setWriteStateByConflictId({});
      setAccessRevoked({
        message:
          batchQuery.error.problem.detail ||
          (batchQuery.error.problem.status === 403
            ? '你已无权处理这批合并冲突，已清除页面中缓存的原内容。'
            : '未找到该合并批次，或你当前无权查看。'),
        requestId: batchQuery.error.problem.requestId,
      });
    }
  }, [batchId, batchQuery.error, changeId, queryClient, workspace.queryScope]);

  // 同步服务端返回的批次修订与已保存选择，不覆盖比服务端更新的本地刚确认选择
  useEffect(() => {
    const record = batchQuery.data;
    if (!record || accessRevoked) {
      return;
    }
    const serverBatch = record.data;
    const prevRev = liveBatchRevisionRef.current;
    if (prevRev === null || serverBatch.revision >= prevRev) {
      const advancedToNewerRevision = prevRev !== null && serverBatch.revision > prevRev;
      liveBatchRevisionRef.current = serverBatch.revision;
      liveBatchEtagRef.current = record.etag;
      liveBatchStatusRef.current = serverBatch.status;

      setDecisionsByConflictId(() => {
        const next: Record<string, MergeChoice> = {};
        for (const conflict of serverBatch.conflicts) {
          if (conflict.decision) {
            next[conflict.id] = conflict.decision;
          }
        }
        return next;
      });

      // 当服务端权威批次已推进到更高修订或进入非 pending 状态时，解除旧修订的待确认锁定（本地未保存输入仍由卡片保留）
      if (advancedToNewerRevision || serverBatch.status !== 'pending') {
        uncertainWritesRef.current.clear();
        conflictIdemMapRef.current.clear();
        setWriteStateByConflictId((prev) => {
          let changed = false;
          const next: Record<string, ConflictWriteState> = {};
          for (const [id, entry] of Object.entries(prev)) {
            if (entry.status === 'uncertain') {
              next[id] = { status: 'idle' };
              changed = true;
            } else {
              next[id] = entry;
            }
          }
          return changed ? next : prev;
        });
      }

      // 当服务端权威批次已进入终态或过时态时，清理先前的 409 提示避免双层重复提示
      if (serverBatch.status !== 'pending') {
        setBatchNotice(null);
      }
    }
  }, [accessRevoked, batchQuery.data, batchQuery.dataUpdatedAt]);

  const revokeAccessNow = useCallback(
    (
      capturedQueryScope: QueryKeyScope,
      message: string,
      requestId: string | null,
    ) => {
      queueEpochRef.current += 1;
      conflictOpSeqRef.current.clear();
      uncertainWritesRef.current.clear();
      removeMergeBatchCache(queryClient, capturedQueryScope, changeId, batchId);
      conflictIdemMapRef.current.clear();
      completeIdem.resetKey();
      liveBatchRevisionRef.current = null;
      liveBatchEtagRef.current = null;
      liveBatchStatusRef.current = null;
      setDecisionsByConflictId({});
      setWriteStateByConflictId({});
      setDirtyManualIds(new Set());
      setBatchNotice(null);
      setAccessRevoked({ message, requestId });
    },
    [batchId, changeId, completeIdem, queryClient],
  );

  const enqueueConflictSave = useCallback(
    (
      conflict: MergeConflict,
      choice: MergeChoice,
      options?: { confirmUncertain?: UncertainConflictWrite },
    ) => {
      // 该冲突存在尚未确认结果的上次保存时，阻止用新值和旧修订重复发起写入；仅允许原键原值确认
      if (!options?.confirmUncertain && uncertainWritesRef.current.has(conflict.id)) {
        return;
      }

      const capturedBoundary = flowBoundary;
      const capturedSeq = boundarySeqRef.current;
      const capturedQueueEpoch = queueEpochRef.current;
      const capturedScopeKey = scopeKey;
      const capturedQueryScope = workspace.queryScope;
      const capturedQueryKey = liveQueryKeyRef.current;
      const opSeq = (conflictOpSeqRef.current.get(conflict.id) ?? 0) + 1;
      conflictOpSeqRef.current.set(conflict.id, opSeq);
      const isConfirmingPrevious = Boolean(options?.confirmUncertain);

      const isStillCurrent = (): boolean =>
        isMountedRef.current &&
        boundarySeqRef.current === capturedSeq &&
        liveBoundaryRef.current === capturedBoundary &&
        isScopeCurrent(capturedScopeKey);

      const isLatestOpForConflict = (): boolean =>
        conflictOpSeqRef.current.get(conflict.id) === opSeq;

      setBatchNotice(null);
      setWriteStateByConflictId((prev) => ({
        ...prev,
        [conflict.id]: {
          status: 'saving',
          pendingChoice: choice,
          isConfirmingPrevious,
        },
      }));

      writeQueueRef.current = writeQueueRef.current
        .catch(() => {
          // 保持串行队列可继续消费后续独立冲突保存
        })
        .then(async () => {
          const etagToSend = options?.confirmUncertain?.etag ?? liveBatchEtagRef.current;
          if (
            !isStillCurrent() ||
            queueEpochRef.current !== capturedQueueEpoch ||
            liveBatchStatusRef.current !== 'pending' ||
            !etagToSend
          ) {
            if (isStillCurrent() && isLatestOpForConflict()) {
              setWriteStateByConflictId((prev) => {
                if (prev[conflict.id]?.status !== 'saving') {
                  return prev;
                }
                return {
                  ...prev,
                  [conflict.id]: { status: 'idle' },
                };
              });
            }
            return;
          }

          let idemKey: string;
          if (options?.confirmUncertain) {
            idemKey = options.confirmUncertain.idempotencyKey;
          } else {
            const fingerprint = buildChoiceFingerprint(
              batchId,
              etagToSend,
              conflict.id,
              choice,
            );
            const existingKey = conflictIdemMapRef.current.get(conflict.id);
            idemKey =
              existingKey && existingKey.fingerprint === fingerprint
                ? existingKey.key
                : createIdempotencyKey();
            conflictIdemMapRef.current.set(conflict.id, { fingerprint, key: idemKey });
          }

          try {
            const receipt = await resolveMergeConflict(
              requestClient,
              changeId,
              batchId,
              conflict.id,
              choice,
              {
                etag: etagToSend,
                idempotencyKey: idemKey,
              },
            );

            if (
              !isStillCurrent() ||
              queueEpochRef.current !== capturedQueueEpoch ||
              liveBatchStatusRef.current !== 'pending' ||
              receipt.id !== batchId
            ) {
              return;
            }

            const currentLocalRevision = liveBatchRevisionRef.current;
            if (currentLocalRevision !== null && receipt.revision < currentLocalRevision) {
              // 忽略早于本地最新批次修订的旧回执，防止旧选择覆盖新批次数据，同时解除保存中态避免卡死
              uncertainWritesRef.current.delete(conflict.id);
              conflictIdemMapRef.current.delete(conflict.id);
              if (isLatestOpForConflict()) {
                setWriteStateByConflictId((prev) =>
                  prev[conflict.id]?.status === 'saving'
                    ? { ...prev, [conflict.id]: { status: 'idle' } }
                    : prev,
                );
              }
              return;
            }

            uncertainWritesRef.current.delete(conflict.id);
            conflictIdemMapRef.current.delete(conflict.id);
            completeIdem.resetKey();

            const nextRevision = receipt.revision;
            const nextEtag = formatRevisionEtag(nextRevision);
            liveBatchRevisionRef.current = nextRevision;
            liveBatchEtagRef.current = nextEtag;

            setDecisionsByConflictId((prev) => ({
              ...prev,
              [conflict.id]: choice,
            }));
            // 不在此处无条件清除 dirtyManualIds，由卡片根据当前本地输入与已保存值实时判定，避免续编新内容被提前放开完成
            if (isLatestOpForConflict()) {
              savedSeqRef.current += 1;
              const savedSeq = savedSeqRef.current;
              setWriteStateByConflictId((prev) => ({
                ...prev,
                [conflict.id]: {
                  status: 'saved',
                  savedSeq,
                  savedChoice: choice,
                },
              }));
            }

            queryClient.setQueryData<MergeBatchRecord>(capturedQueryKey, (prev) => {
              if (
                !prev ||
                prev.data.id !== batchId ||
                prev.data.status !== 'pending' ||
                nextRevision < prev.data.revision
              ) {
                return prev;
              }
              return {
                etag: nextEtag,
                data: {
                  ...prev.data,
                  revision: nextRevision,
                  conflicts: prev.data.conflicts.map((item) =>
                    item.id === conflict.id ? { ...item, decision: choice } : item,
                  ),
                },
              };
            });
          } catch (caught: unknown) {
            if (shouldIgnoreWriteError(caught) || !isStillCurrent()) {
              return;
            }

            const versionConflict = getVersionConflictInfo(caught);
            if (versionConflict) {
              queueEpochRef.current += 1;
              liveBatchRevisionRef.current = null;
              liveBatchEtagRef.current = null;
              uncertainWritesRef.current.clear();
              conflictIdemMapRef.current.clear();
              setWriteStateByConflictId((prev) => {
                const next: Record<string, ConflictWriteState> = {};
                for (const [id, entry] of Object.entries(prev)) {
                  next[id] =
                    entry.status === 'saving' || entry.status === 'uncertain'
                      ? { status: 'idle' }
                      : entry;
                }
                next[conflict.id] = { status: 'idle' };
                return next;
              });
              setBatchNotice({
                kind: 'precondition_failed',
                message: '合并批次刚被更新，已重新载入最新选择，请核对后再保存。',
                requestId: versionConflict.requestId,
              });
              void batchQuery.refetch();
              return;
            }

            if (caught instanceof ApiProblemError) {
              const { status, code, detail, title, requestId, fieldErrors } = caught.problem;
              const message = detail || title;

              if (status === 403 || status === 404) {
                revokeAccessNow(
                  capturedQueryScope,
                  message ||
                    (status === 403
                      ? '你已无权修改这批合并冲突，已清除页面中缓存的原内容。'
                      : '未找到该合并批次，或你已无权查看。'),
                  requestId,
                );
                return;
              }

              if (status === 409) {
                queueEpochRef.current += 1;
                liveBatchRevisionRef.current = null;
                liveBatchEtagRef.current = null;
                uncertainWritesRef.current.clear();
                conflictIdemMapRef.current.clear();
                setWriteStateByConflictId((prev) => {
                  const next: Record<string, ConflictWriteState> = {};
                  for (const [id, entry] of Object.entries(prev)) {
                    next[id] =
                      entry.status === 'saving' || entry.status === 'uncertain'
                        ? { status: 'idle' }
                        : entry;
                  }
                  next[conflict.id] = { status: 'idle' };
                  return next;
                });
                if (isStaleMergeCode(code)) {
                  liveBatchStatusRef.current = 'stale';
                  setBatchNotice({
                    kind: 'stale',
                    message: '发布或草稿已变化，请重新计算。',
                    requestId,
                  });
                  onBatchStaleDetected?.();
                } else {
                  setBatchNotice({
                    kind: 'error',
                    message: message || '合并批次状态已变化，请核对后重试。',
                    requestId,
                  });
                }
                void batchQuery.refetch();
                return;
              }

              if (status === 400 || status === 422) {
                uncertainWritesRef.current.delete(conflict.id);
                conflictIdemMapRef.current.delete(conflict.id);
                const firstFieldReason = fieldErrors[0]?.reason ?? null;
                setWriteStateByConflictId((prev) => ({
                  ...prev,
                  [conflict.id]: {
                    status: 'error',
                    pendingChoice: choice,
                    error: {
                      message: message || '填写的值不符合字段约束，请修正后再保存。',
                      requestId,
                      fieldReason: firstFieldReason,
                    },
                  },
                }));
                return;
              }

              // 网络断连、5xx 或 429 属于结果待确认：严格锁存原 ETag、原幂等键与原提交值，等待用户确认上次保存
              uncertainWritesRef.current.set(conflict.id, {
                etag: etagToSend,
                idempotencyKey: idemKey,
                choice,
              });
              setWriteStateByConflictId((prev) => ({
                ...prev,
                [conflict.id]: {
                  status: 'uncertain',
                  pendingChoice: choice,
                  error: {
                    message: '上次保存结果待确认',
                    requestId,
                  },
                },
              }));
              return;
            }

            const uiError = toUiError(caught, '上次保存结果待确认');
            uncertainWritesRef.current.set(conflict.id, {
              etag: etagToSend,
              idempotencyKey: idemKey,
              choice,
            });
            setWriteStateByConflictId((prev) => ({
              ...prev,
              [conflict.id]: {
                status: 'uncertain',
                pendingChoice: choice,
                error: {
                  message: '上次保存结果待确认',
                  requestId: uiError.requestId,
                },
              },
            }));
          }
        });
    },
    [
      batchId,
      batchQuery,
      changeId,
      completeIdem,
      flowBoundary,
      isScopeCurrent,
      onBatchStaleDetected,
      queryClient,
      requestClient,
      revokeAccessNow,
      scopeKey,
      workspace.queryScope,
    ],
  );

  const saveConflictChoice = useCallback(
    (conflict: MergeConflict, choice: MergeChoice) => {
      enqueueConflictSave(conflict, choice);
    },
    [enqueueConflictSave],
  );

  const retryConflictChoice = useCallback(
    (conflict: MergeConflict) => {
      const uncertain = uncertainWritesRef.current.get(conflict.id);
      if (!uncertain) {
        return;
      }
      enqueueConflictSave(conflict, uncertain.choice, { confirmUncertain: uncertain });
    },
    [enqueueConflictSave],
  );

  // 仅允许清理明确失败（如 422）的行内错误，绝不清理结果待确认（uncertain）的在途/未知写入
  const clearConflictError = useCallback((conflictId: string) => {
    if (uncertainWritesRef.current.has(conflictId)) {
      return;
    }
    conflictIdemMapRef.current.delete(conflictId);
    setWriteStateByConflictId((prev) => {
      if (prev[conflictId]?.status !== 'error') {
        return prev;
      }
      return {
        ...prev,
        [conflictId]: { status: 'idle' },
      };
    });
  }, []);

  const setManualDirty = useCallback((conflictId: string, dirty: boolean) => {
    setDirtyManualIds((prev) => {
      const has = prev.has(conflictId);
      if (has === dirty) {
        return prev;
      }
      const next = new Set(prev);
      if (dirty) {
        next.add(conflictId);
      } else {
        next.delete(conflictId);
      }
      return next;
    });
  }, []);

  const visibleBatch = accessRevoked ? null : (batchQuery.data?.data ?? null);
  const conflicts = visibleBatch?.conflicts ?? [];
  const totalCount = conflicts.length;
  // 互斥分桶统计，避免同一字段在顶栏同时计入“已选”“未保存”“待确认”和“保存失败”
  const { resolvedCount, uncertainCount, errorCount, unsavedOnlyCount } = useMemo(() => {
    let resolved = 0;
    let uncertain = 0;
    let errors = 0;
    let unsavedOnly = 0;
    for (const conflict of conflicts) {
      const status = writeStateByConflictId[conflict.id]?.status;
      if (status === 'uncertain') {
        uncertain += 1;
      } else if (status === 'error') {
        errors += 1;
      } else if (status === 'saving') {
        // 正在保存时暂不计入已确认，也不重复计入未保存或待确认
      } else if (dirtyManualIds.has(conflict.id)) {
        unsavedOnly += 1;
      } else if (decisionsByConflictId[conflict.id]) {
        resolved += 1;
      }
    }
    return {
      resolvedCount: resolved,
      uncertainCount: uncertain,
      errorCount: errors,
      unsavedOnlyCount: unsavedOnly,
    };
  }, [conflicts, decisionsByConflictId, dirtyManualIds, writeStateByConflictId]);

  const isAnySaving = useMemo(
    () => Object.values(writeStateByConflictId).some((entry) => entry.status === 'saving'),
    [writeStateByConflictId],
  );

  const canComplete =
    Boolean(visibleBatch) &&
    visibleBatch?.status === 'pending' &&
    totalCount > 0 &&
    resolvedCount === totalCount &&
    dirtyManualIds.size === 0 &&
    uncertainCount === 0 &&
    errorCount === 0 &&
    !isAnySaving &&
    !isCompleting;

  const completeMerge = useCallback(async (): Promise<void> => {
    if (!canComplete || !liveBatchEtagRef.current || liveBatchRevisionRef.current === null) {
      return;
    }

    const capturedBoundary = flowBoundary;
    const capturedSeq = boundarySeqRef.current;
    const capturedScopeKey = scopeKey;
    const capturedQueryScope = workspace.queryScope;
    const capturedRevision = liveBatchRevisionRef.current;
    const capturedEtag = liveBatchEtagRef.current;

    const isStillCurrent = (): boolean =>
      isMountedRef.current &&
      boundarySeqRef.current === capturedSeq &&
      liveBoundaryRef.current === capturedBoundary &&
      isScopeCurrent(capturedScopeKey);

    const idemKey = completeIdem.resolveKey(
      `complete|${changeId}|${batchId}|${capturedRevision}`,
    );

    setBatchNotice(null);
    setIsCompleting(true);

    try {
      const receipt = await completeMergeBatch(requestClient, changeId, batchId, {
        etag: capturedEtag,
        idempotencyKey: idemKey,
      });

      void invalidateMergeQueries(queryClient, capturedQueryScope, {
        changeId,
        batchId,
      });

      // 若工作区恰好打开这张草稿，同步刷新其整单与修订，不干扰其他工作草稿
      if (
        liveRequestedChangeIdRef.current === changeId &&
        isScopeCurrent(capturedScopeKey)
      ) {
        void activeChange.refresh();
      }

      if (!isStillCurrent()) {
        return;
      }

      completeIdem.resetKey();
      liveBatchStatusRef.current = 'completed';
      onCompleted?.(receipt);
    } catch (caught: unknown) {
      if (shouldIgnoreWriteError(caught) || !isStillCurrent()) {
        return;
      }

      const versionConflict = getVersionConflictInfo(caught);
      if (versionConflict) {
        queueEpochRef.current += 1;
        liveBatchRevisionRef.current = null;
        liveBatchEtagRef.current = null;
        completeIdem.resetKey();
        setBatchNotice({
          kind: 'precondition_failed',
          message: '合并批次刚被更新，已重新载入最新选择，请核对后再完成合并。',
          requestId: versionConflict.requestId,
        });
        void batchQuery.refetch();
        return;
      }

      if (caught instanceof ApiProblemError) {
        const { status, code, detail, title, requestId } = caught.problem;
        const message = detail || title;

        if (status === 403 || status === 404) {
          revokeAccessNow(
            capturedQueryScope,
            message ||
              (status === 403
                ? '你已无权完成这批合并，已清除页面中缓存的原内容。'
                : '未找到该合并批次，或你已无权查看。'),
            requestId,
          );
          return;
        }

        if (status === 409) {
          queueEpochRef.current += 1;
          liveBatchRevisionRef.current = null;
          liveBatchEtagRef.current = null;
          completeIdem.resetKey();
          if (isStaleMergeCode(code)) {
            liveBatchStatusRef.current = 'stale';
            setBatchNotice({
              kind: 'stale',
              message: '发布或草稿已变化，请重新计算。',
              requestId,
            });
            onBatchStaleDetected?.();
          } else if (isIncompleteMergeCode(code)) {
            setBatchNotice({
              kind: 'incomplete',
              message: message || '仍有冲突未确认选择，请全部保存后再完成合并。',
              requestId,
            });
          } else {
            setBatchNotice({
              kind: 'error',
              message: message || '当前无法完成合并，请核对最新状态。',
              requestId,
            });
          }
          void batchQuery.refetch();
          return;
        }

        if (status === 400 || status === 422) {
          completeIdem.resetKey();
          setBatchNotice({
            kind: 'error',
            message: message || '合并结果校验未通过，请检查对应冲突项后重试。',
            requestId,
          });
          void batchQuery.refetch();
          return;
        }

        // 网络或 5xx 未知结果：保留原幂等键支持安全重试
        setBatchNotice({
          kind: 'complete_retryable',
          message: '未收到合并结果，请点击重试确认。',
          requestId,
        });
        return;
      }

      const uiError = toUiError(caught, '未收到合并结果，请点击重试确认。');
      setBatchNotice({
        kind: 'complete_retryable',
        message: '未收到合并结果，请点击重试确认。',
        requestId: uiError.requestId,
      });
    } finally {
      if (isStillCurrent()) {
        setIsCompleting(false);
      }
    }
  }, [
    activeChange,
    batchId,
    batchQuery,
    canComplete,
    changeId,
    completeIdem,
    flowBoundary,
    isScopeCurrent,
    onBatchStaleDetected,
    onCompleted,
    queryClient,
    requestClient,
    revokeAccessNow,
    scopeKey,
    workspace.queryScope,
  ]);

  const loadError =
    !accessRevoked && batchQuery.error && !shouldIgnoreReadError(batchQuery.error)
      ? toUiError(batchQuery.error, '读取合并冲突失败，请重试。')
      : null;

  const clearNotice = useCallback(() => {
    setBatchNotice(null);
  }, []);

  return {
    batch: visibleBatch,
    isLoading: !accessRevoked && batchQuery.isPending,
    isRefetching: !accessRevoked && batchQuery.isFetching && !batchQuery.isPending,
    loadError,
    accessRevoked,
    decisionsByConflictId,
    writeStateByConflictId,
    dirtyManualIds,
    resolvedCount,
    totalCount,
    uncertainCount,
    errorCount,
    unsavedOnlyCount,
    isAnySaving,
    isCompleting,
    canComplete,
    batchNotice,
    saveConflictChoice,
    retryConflictChoice,
    clearConflictError,
    setManualDirty,
    completeMerge,
    refetchBatch: batchQuery.refetch,
    clearNotice,
  };
}
