// 类型图布局写入与 412 冲突恢复 Hook：仅提交移动过的卡片、保留保存期间继续拖动、网络未明沿用原幂等键重试、撤权即清。
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
  type QueryKeyScope,
} from '../../../shared/api/requests';
import {
  formatGraphLayoutRevisionEtag,
  getTypeGraph,
  invalidateTypeGraphQueries,
  saveGraphLayout,
  type TypeGraph,
} from '../../../shared/api/typeGraph';
import type { GraphLayoutDirection } from '../layout/elkLayoutAdapter';
import type { TypeGraphViewMode } from '../model/graphModel';
import {
  applyLayoutConflictResolution,
  computeAdoptedRelayoutMoves,
  diffMovedPositions,
  type LayoutCardConflict,
  type LayoutPoint,
  type LayoutReconcileResult,
  type LayoutSavePlan,
  positionsListToMap,
  pruneConfirmedMoves,
  pruneInvisibleLayoutMoves,
  pruneVisibleCleanMoves,
  reconcileLayoutConflict,
  roundLayoutPoint,
} from '../model/layoutSaveModel';
import {
  clearScopedLayoutDrafts,
  getScopedLayoutDraft,
  setScopedLayoutDraft,
  type TypeGraphScopeDescriptor,
} from '../model/typeGraphStore';

export interface LayoutConflictPromptState {
  readonly conflicts: readonly LayoutCardConflict[];
  readonly latestRevision: number | undefined;
  readonly latestEtag: string | null;
  readonly reconcile: LayoutReconcileResult;
}

export interface RelayoutPreviewState {
  readonly direction: GraphLayoutDirection;
  readonly previousPositions: ReadonlyMap<string, LayoutPoint>;
  readonly previousDirty: ReadonlyMap<string, LayoutPoint>;
}

export interface UseLayoutSaveParams {
  readonly scope: TypeGraphScopeDescriptor;
  readonly scopeKey: string;
  readonly queryScope: QueryKeyScope;
  readonly graph: TypeGraph | null;
  readonly graphEtag: string | null;
  readonly viewMode: TypeGraphViewMode;
  readonly allowSaveLayout?: boolean;
  readonly verifiedChangeId: string | null;
  readonly visibleItemIdSet: ReadonlySet<string>;
  readonly resolveItemName: (id: string) => string;
  readonly applyPositionOverrides: (overrides: ReadonlyMap<string, LayoutPoint>) => void;
  readonly restoreFullPositions: (positions: ReadonlyMap<string, LayoutPoint>) => void;
}

export interface UseLayoutSaveResult {
  readonly canSaveLayout: boolean;
  readonly dirtyCount: number;
  readonly saving: boolean;
  readonly pendingRetry: boolean;
  readonly saveError: ParsedProblem | null;
  readonly saveNotice: string | null;
  readonly conflictState: LayoutConflictPromptState | null;
  readonly relayoutPreview: RelayoutPreviewState | null;
  readonly layoutRevision: number | undefined;
  readonly getRestoredDirtyMoves: (
    domainId: string,
    labelKey: string,
  ) => ReadonlyMap<string, LayoutPoint>;
  readonly recordCardMove: (nodeId: string, pos: LayoutPoint) => void;
  readonly beginRelayoutPreview: (
    direction: GraphLayoutDirection,
    previousPositions: ReadonlyMap<string, LayoutPoint>,
  ) => void;
  readonly adoptRelayout: (currentPositions: ReadonlyMap<string, LayoutPoint>) => void;
  readonly revertRelayout: () => void;
  readonly saveOrRetry: () => Promise<void>;
  readonly resolveConflict: (choice: 'keep-local' | 'use-latest') => Promise<void>;
  readonly dismissConflict: () => void;
  readonly discardPendingRetry: () => void;
}

function isUncertainWriteError(problem: ParsedProblem): boolean {
  return problem.status === 0 || problem.status >= 500 || problem.retryable;
}

function isAccessOrMissingError(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

function collectAuthorizedItemIds(graph: TypeGraph | null): Set<string> {
  const ids = new Set<string>();
  if (!graph) {
    return ids;
  }
  for (const node of graph.nodes) {
    ids.add(node.id);
  }
  for (const group of graph.groups) {
    if (group.collapsed) {
      ids.add(group.id);
    }
  }
  return ids;
}

function resolveGraphEtag(graph: TypeGraph | null, graphEtag: string | null): string | null {
  if (graphEtag) {
    return graphEtag;
  }
  return typeof graph?.revision === 'number' ? formatGraphLayoutRevisionEtag(graph.revision) : null;
}

/** 独立管理类型图布局脏集、原始基线保留、在途计划核实、412 安全合并/同卡确认及撤权清理。 */
export function useLayoutSave({
  scope,
  scopeKey,
  queryScope,
  graph,
  graphEtag,
  viewMode,
  allowSaveLayout = true,
  verifiedChangeId,
  visibleItemIdSet,
  resolveItemName,
  applyPositionOverrides,
  restoreFullPositions,
}: UseLayoutSaveParams): UseLayoutSaveResult {
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();

  const layoutDomainId = graph?.domainId ?? null;
  const layoutLabelKey = graph?.labelKey ?? '';
  const canSaveLayout = Boolean(
    allowSaveLayout &&
      graph &&
      graph.canSave &&
      layoutDomainId &&
      viewMode.kind !== 'focus' &&
      layoutLabelKey.length > 0,
  );

  const layoutIdentity =
    canSaveLayout && layoutDomainId ? `${scopeKey}::${layoutDomainId}::${layoutLabelKey}` : '';

  const [dirtyMoves, setDirtyMoves] = useState<ReadonlyMap<string, LayoutPoint>>(() => new Map());
  const [pendingPlan, setPendingPlan] = useState<LayoutSavePlan | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<ParsedProblem | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [conflictState, setConflictState] = useState<LayoutConflictPromptState | null>(null);
  const [relayoutPreview, setRelayoutPreview] = useState<RelayoutPreviewState | null>(null);
  const [serverRevision, setServerRevision] = useState<number | undefined>(graph?.revision);

  const dirtyMovesRef = useRef<Map<string, LayoutPoint>>(new Map());
  const serverBaselineRef = useRef<Map<string, LayoutPoint>>(new Map());
  const serverRevisionRef = useRef<number | undefined>(undefined);
  const serverEtagRef = useRef<string | null>(null);
  const pendingPlanRef = useRef<LayoutSavePlan | null>(null);
  const inFlightPlanRef = useRef<LayoutSavePlan | null>(null);
  const latestGraphSnapshotRef = useRef<{
    readonly positions: Map<string, LayoutPoint>;
    readonly revision: number | undefined;
    readonly etag: string | null;
  }>({
    positions: new Map(),
    revision: undefined,
    etag: null,
  });
  const activeIdentityRef = useRef(layoutIdentity);
  activeIdentityRef.current = layoutIdentity;
  const abortControllerRef = useRef<AbortController | null>(null);
  const prevIdentityRef = useRef<string>('');
  const noticeTimerRef = useRef<number | null>(null);

  latestGraphSnapshotRef.current = {
    positions: positionsListToMap(graph?.positions ?? []),
    revision: graph?.revision,
    etag: resolveGraphEtag(graph, graphEtag),
  };

  const scheduleNoticeClear = useCallback((message: string) => {
    setSaveNotice(message);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setSaveNotice(null);
    }, 3200);
  }, []);

  useEffect(
    () => () => {
      abortControllerRef.current?.abort();
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    },
    [],
  );

  const syncBaselineToLatestGraph = useCallback(() => {
    const snap = latestGraphSnapshotRef.current;
    serverBaselineRef.current = new Map(snap.positions);
    serverRevisionRef.current = snap.revision;
    serverEtagRef.current = snap.etag;
    setServerRevision(snap.revision);
  }, []);

  const persistDraft = useCallback(
    (
      nextDirty: ReadonlyMap<string, LayoutPoint>,
      nextPlan: LayoutSavePlan | null,
      nextError: ParsedProblem | null,
    ) => {
      if (!canSaveLayout || !layoutDomainId || !layoutLabelKey) {
        return;
      }
      setScopedLayoutDraft(scope, layoutDomainId, layoutLabelKey, {
        dirtyMoves: nextDirty,
        baseServerMap: serverBaselineRef.current,
        baseRevision: serverRevisionRef.current,
        baseEtag: serverEtagRef.current,
        pendingPlan: nextPlan,
        pendingError: nextError,
      });
    },
    [canSaveLayout, layoutDomainId, layoutLabelKey, scope],
  );

  // 切换作用域/域/标签键或重返画布时：严格隔离，并完整保留未存草稿最初的服务端基线与条件版本，绝不用最新 ETag 顶替旧移动
  useEffect(() => {
    if (prevIdentityRef.current === layoutIdentity) {
      return;
    }
    prevIdentityRef.current = layoutIdentity;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightPlanRef.current = null;
    setSaving(false);
    setConflictState(null);
    setRelayoutPreview(null);
    setSaveNotice(null);

    if (!layoutIdentity || !layoutDomainId || !layoutLabelKey) {
      if (graph && !graph.canSave) {
        clearScopedLayoutDrafts(scope);
      }
      dirtyMovesRef.current = new Map();
      serverBaselineRef.current = new Map();
      serverRevisionRef.current = undefined;
      serverEtagRef.current = null;
      pendingPlanRef.current = null;
      setDirtyMoves(new Map());
      setPendingPlan(null);
      setSaveError(null);
      setServerRevision(undefined);
      return;
    }

    const authorizedIds = collectAuthorizedItemIds(graph);
    const restored = getScopedLayoutDraft(scope, layoutDomainId, layoutLabelKey);
    if (restored) {
      const prunedDirty = pruneInvisibleLayoutMoves(restored.dirtyMoves, authorizedIds);
      const validPendingPlan =
        restored.pendingPlan &&
        restored.pendingPlan.domainId === layoutDomainId &&
        restored.pendingPlan.labelKey === layoutLabelKey &&
        restored.pendingPlan.changeId === verifiedChangeId
          ? restored.pendingPlan
          : null;

      if (prunedDirty.size > 0 || validPendingPlan) {
        serverBaselineRef.current = new Map(restored.baseServerMap);
        serverRevisionRef.current = restored.baseRevision;
        serverEtagRef.current = restored.baseEtag;
        setServerRevision(restored.baseRevision);

        dirtyMovesRef.current = prunedDirty;
        pendingPlanRef.current = validPendingPlan;
        setDirtyMoves(prunedDirty);
        setPendingPlan(validPendingPlan);
        setSaveError(validPendingPlan ? restored.pendingError : null);

        if (
          prunedDirty.size !== restored.dirtyMoves.size ||
          validPendingPlan !== restored.pendingPlan
        ) {
          setScopedLayoutDraft(scope, layoutDomainId, layoutLabelKey, {
            dirtyMoves: prunedDirty,
            baseServerMap: restored.baseServerMap,
            baseRevision: restored.baseRevision,
            baseEtag: restored.baseEtag,
            pendingPlan: validPendingPlan,
            pendingError: validPendingPlan ? restored.pendingError : null,
          });
        }
        return;
      }

      setScopedLayoutDraft(scope, layoutDomainId, layoutLabelKey, null);
    }

    const latestBaseMap = positionsListToMap(graph?.positions ?? []);
    const latestEtag = resolveGraphEtag(graph, graphEtag);
    serverBaselineRef.current = latestBaseMap;
    serverRevisionRef.current = graph?.revision;
    serverEtagRef.current = latestEtag;
    setServerRevision(graph?.revision);

    dirtyMovesRef.current = new Map();
    pendingPlanRef.current = null;
    setDirtyMoves(new Map());
    setPendingPlan(null);
    setSaveError(null);
  }, [graph, graphEtag, layoutDomainId, layoutIdentity, layoutLabelKey, scope, verifiedChangeId]);

  // 同视图刷新图数据：无未保存改动时同步最新基线；有改动时仅裁剪不可见卡片，绝不覆写原始条件基线
  useEffect(() => {
    if (!graph || !canSaveLayout || !layoutDomainId || !layoutLabelKey) {
      return;
    }
    const authorizedIds = collectAuthorizedItemIds(graph);
    if (dirtyMovesRef.current.size > 0) {
      const pruned = pruneInvisibleLayoutMoves(dirtyMovesRef.current, authorizedIds);
      if (pruned.size !== dirtyMovesRef.current.size) {
        dirtyMovesRef.current = pruned;
        setDirtyMoves(pruned);
        const keepPlan = pendingPlanRef.current ?? inFlightPlanRef.current;
        if (pruned.size === 0 && !keepPlan && !conflictState) {
          setScopedLayoutDraft(scope, layoutDomainId, layoutLabelKey, null);
          syncBaselineToLatestGraph();
          return;
        }
        persistDraft(pruned, keepPlan, pendingPlanRef.current ? saveError : null);
      }
      return;
    }

    if (!pendingPlanRef.current && !inFlightPlanRef.current && !conflictState) {
      serverBaselineRef.current = positionsListToMap(graph.positions);
      serverRevisionRef.current = graph.revision;
      serverEtagRef.current = resolveGraphEtag(graph, graphEtag);
      setServerRevision(graph.revision);
    }
  }, [
    canSaveLayout,
    conflictState,
    graph,
    graphEtag,
    layoutDomainId,
    layoutLabelKey,
    persistDraft,
    saveError,
    scope,
    syncBaselineToLatestGraph,
  ]);

  const getRestoredDirtyMoves = useCallback(
    (domainId: string, labelKey: string): ReadonlyMap<string, LayoutPoint> => {
      const restored = getScopedLayoutDraft(scope, domainId, labelKey);
      return restored ? restored.dirtyMoves : new Map();
    },
    [scope],
  );

  const recordCardMove = useCallback(
    (nodeId: string, pos: LayoutPoint) => {
      if (!canSaveLayout) {
        return;
      }
      const rounded = roundLayoutPoint(pos);
      const next = new Map(dirtyMovesRef.current);
      const base = serverBaselineRef.current.get(nodeId);
      if (base && base.x === rounded.x && base.y === rounded.y) {
        next.delete(nodeId);
      } else {
        next.set(nodeId, rounded);
      }
      dirtyMovesRef.current = next;
      setDirtyMoves(next);
      setSaveNotice(null);
      if (!pendingPlanRef.current) {
        setSaveError(null);
      }

      const activePlan = pendingPlanRef.current ?? inFlightPlanRef.current;
      if (next.size === 0 && !activePlan && !conflictState) {
        persistDraft(next, null, null);
        syncBaselineToLatestGraph();
        return;
      }
      persistDraft(next, activePlan, pendingPlanRef.current ? saveError : null);
    },
    [canSaveLayout, conflictState, persistDraft, saveError, syncBaselineToLatestGraph],
  );

  const beginRelayoutPreview = useCallback(
    (direction: GraphLayoutDirection, previousPositions: ReadonlyMap<string, LayoutPoint>) => {
      if (!canSaveLayout) {
        return;
      }
      setRelayoutPreview((prev) => ({
        direction,
        previousPositions: prev ? prev.previousPositions : new Map(previousPositions),
        previousDirty: prev ? prev.previousDirty : new Map(dirtyMovesRef.current),
      }));
      setSaveNotice(null);
    },
    [canSaveLayout],
  );

  const adoptRelayout = useCallback(
    (currentPositions: ReadonlyMap<string, LayoutPoint>) => {
      if (!canSaveLayout) {
        setRelayoutPreview(null);
        return;
      }
      const authorizedIds = collectAuthorizedItemIds(graph);
      const next = computeAdoptedRelayoutMoves({
        previousDirty: dirtyMovesRef.current,
        currentVisiblePositions: currentPositions,
        visibleIds: visibleItemIdSet,
        authorizedIds,
        serverBaseline: serverBaselineRef.current,
      });
      dirtyMovesRef.current = next;
      setDirtyMoves(next);
      setRelayoutPreview(null);
      setSaveNotice(null);
      const activePlan = pendingPlanRef.current ?? inFlightPlanRef.current;
      persistDraft(next, activePlan, pendingPlanRef.current ? saveError : null);
    },
    [canSaveLayout, graph, persistDraft, saveError, visibleItemIdSet],
  );

  const revertRelayout = useCallback(() => {
    if (!relayoutPreview) {
      return;
    }
    const prevPos = relayoutPreview.previousPositions;
    const prevDirty = new Map(relayoutPreview.previousDirty);
    dirtyMovesRef.current = prevDirty;
    setDirtyMoves(prevDirty);
    setRelayoutPreview(null);
    restoreFullPositions(prevPos);
    const activePlan = pendingPlanRef.current ?? inFlightPlanRef.current;
    if (prevDirty.size === 0 && !activePlan && !conflictState) {
      persistDraft(prevDirty, null, null);
      syncBaselineToLatestGraph();
      return;
    }
    persistDraft(prevDirty, activePlan, pendingPlanRef.current ? saveError : null);
  }, [
    conflictState,
    persistDraft,
    relayoutPreview,
    restoreFullPositions,
    saveError,
    syncBaselineToLatestGraph,
  ]);

  const dirtyList = useMemo(
    () => diffMovedPositions(dirtyMoves, visibleItemIdSet, serverBaselineRef.current),
    [dirtyMoves, visibleItemIdSet],
  );

  const wipeScopeDraftsOnRevocation = useCallback(
    (problem: ParsedProblem) => {
      clearScopedLayoutDrafts(scope);
      inFlightPlanRef.current = null;
      pendingPlanRef.current = null;
      dirtyMovesRef.current = new Map();
      setDirtyMoves(new Map());
      setPendingPlan(null);
      setConflictState(null);
      setRelayoutPreview(null);
      setSaveError(problem);
    },
    [scope],
  );

  const executePlan = useCallback(
    async (plan: LayoutSavePlan) => {
      const expectedIdentity = activeIdentityRef.current;
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      // 发出请求前先登记在途计划：若未收到回执就切走，返回同范围仍可用原幂等键与原正文核实
      inFlightPlanRef.current = plan;
      persistDraft(dirtyMovesRef.current, plan, null);

      setSaving(true);
      setSaveError(null);
      setSaveNotice(null);
      setConflictState(null);

      try {
        const result = await saveGraphLayout(requestClient, {
          domainId: plan.domainId,
          labelKey: plan.labelKey,
          change: plan.changeId,
          positions: plan.positions,
          precondition: plan.precondition,
          idempotencyKey: plan.idempotencyKey,
          signal: controller.signal,
        });

        if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) {
          return;
        }

        inFlightPlanRef.current = null;

        // 仅推进已确认提交的卡片坐标，并保留保存期间继续拖动的位移
        const nextBaseline = new Map(serverBaselineRef.current);
        for (const [id, pos] of plan.submittedMap.entries()) {
          nextBaseline.set(id, pos);
        }
        serverBaselineRef.current = nextBaseline;
        serverRevisionRef.current = result.receipt.revision;
        serverEtagRef.current = result.etag;
        setServerRevision(result.receipt.revision);

        const remainingDirty = pruneConfirmedMoves(dirtyMovesRef.current, plan.submittedMap);
        dirtyMovesRef.current = remainingDirty;
        pendingPlanRef.current = null;
        setDirtyMoves(remainingDirty);
        setPendingPlan(null);
        setSaveError(null);
        setRelayoutPreview(null);
        persistDraft(remainingDirty, null, null);

        if (remainingDirty.size === 0) {
          scheduleNoticeClear('布局已保存');
        } else {
          scheduleNoticeClear('已保存上一批位置，仍有新移动待保存');
        }
        void invalidateTypeGraphQueries(queryClient, queryScope, plan.changeId);
      } catch (error: unknown) {
        if (controller.signal.aborted || isAbortOrStaleError(error)) {
          return;
        }
        if (activeIdentityRef.current !== expectedIdentity) {
          return;
        }

        inFlightPlanRef.current = null;
        const problem =
          error instanceof ApiProblemError ? error.problem : parseProblem(null);

        // 撤权或目标不可访问（401 / 403 / 404）：立即清除当前作用域全部暂存与计划
        if (isAccessOrMissingError(problem.status)) {
          wipeScopeDraftsOnRevocation(problem);
          return;
        }

        // 412 版本冲突：保留原基线重读最新布局；同卡冲突未获显式决定前绝不推进基线或 ETag
        if (problem.status === 412) {
          pendingPlanRef.current = null;
          setPendingPlan(null);
          try {
            const latest = await getTypeGraph(
              requestClient,
              {
                domainId: plan.domainId,
                change: plan.changeId,
                label: viewMode.kind === 'label' ? viewMode.label : null,
              },
              controller.signal,
            );
            if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) {
              return;
            }
            if (!latest.data.canSave) {
              wipeScopeDraftsOnRevocation({
                ...problem,
                detail: '当前已无权保存布局，已清空未保存改动。',
              });
              return;
            }

            const latestAuthorizedIds = collectAuthorizedItemIds(latest.data);
            const latestNameMap = new Map<string, string>();
            for (const n of latest.data.nodes) latestNameMap.set(n.id, n.name);
            for (const g of latest.data.groups) {
              latestNameMap.set(g.id, g.label.trim() || '未标记');
            }

            const visibleLocalDirty = pruneInvisibleLayoutMoves(
              dirtyMovesRef.current,
              latestAuthorizedIds,
            );
            const reconcile = reconcileLayoutConflict({
              baseServerMap: serverBaselineRef.current,
              latestServerPositions: latest.data.positions,
              localDirtyMoves: visibleLocalDirty,
              visibleIds: latestAuthorizedIds,
              resolveName: (id) => latestNameMap.get(id) ?? resolveItemName(id),
            });

            const latestEtag = resolveGraphEtag(latest.data, latest.etag);

            // 立即将他人未冲突的最新位置反映到画布，冲突卡片保留本地位置供对比
            applyPositionOverrides(reconcile.displayOverrides);

            if (reconcile.conflicts.length > 0) {
              dirtyMovesRef.current = visibleLocalDirty;
              setDirtyMoves(visibleLocalDirty);
              // 仅在用户显式选择后才推进 serverBaselineRef / serverEtagRef，关闭弹窗或切走返回均无法绕过
              persistDraft(visibleLocalDirty, null, null);
              setConflictState({
                conflicts: reconcile.conflicts,
                latestRevision: latest.data.revision,
                latestEtag,
                reconcile,
              });
              return;
            }

            // 异卡无冲突：安全推进基线至最新修订，保留本地未冲突移动供用户再点保存
            serverBaselineRef.current = new Map(reconcile.latestServerMap);
            serverRevisionRef.current = latest.data.revision;
            serverEtagRef.current = latestEtag;
            setServerRevision(latest.data.revision);

            const mergedDirty = new Map(reconcile.mergedLocalMoves);
            dirtyMovesRef.current = mergedDirty;
            setDirtyMoves(mergedDirty);
            persistDraft(mergedDirty, null, null);

            if (mergedDirty.size === 0) {
              scheduleNoticeClear('已同步最新布局');
            } else {
              scheduleNoticeClear('已合并他人更新，可重新保存你的移动');
            }
          } catch (reloadError: unknown) {
            if (isAbortOrStaleError(reloadError)) {
              return;
            }
            const reloadProblem =
              reloadError instanceof ApiProblemError ? reloadError.problem : parseProblem(null);
            if (isAccessOrMissingError(reloadProblem.status)) {
              wipeScopeDraftsOnRevocation(reloadProblem);
              return;
            }
            persistDraft(dirtyMovesRef.current, null, null);
            setSaveError(reloadProblem);
          }
          return;
        }

        // 网络中断或 5xx：保留原幂等键与原正文，等待用户重试确认，绝不丢本地移动
        if (isUncertainWriteError(problem)) {
          pendingPlanRef.current = plan;
          setPendingPlan(plan);
          setSaveError(problem);
          persistDraft(dirtyMovesRef.current, plan, problem);
          return;
        }

        pendingPlanRef.current = null;
        setPendingPlan(null);
        setSaveError(problem);
        persistDraft(dirtyMovesRef.current, null, null);
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          setSaving(false);
        }
      }
    },
    [
      applyPositionOverrides,
      persistDraft,
      queryClient,
      queryScope,
      requestClient,
      resolveItemName,
      scheduleNoticeClear,
      viewMode,
      wipeScopeDraftsOnRevocation,
    ],
  );

  const saveOrRetry = useCallback(async () => {
    if (saving || !canSaveLayout || !layoutDomainId || !layoutLabelKey) {
      return;
    }
    if (pendingPlanRef.current) {
      await executePlan(pendingPlanRef.current);
      return;
    }
    const positions = diffMovedPositions(
      dirtyMovesRef.current,
      visibleItemIdSet,
      serverBaselineRef.current,
    );
    if (positions.length === 0) {
      const authorizedIds = collectAuthorizedItemIds(graph);
      const remaining = pruneVisibleCleanMoves(
        dirtyMovesRef.current,
        visibleItemIdSet,
        authorizedIds,
      );
      dirtyMovesRef.current = remaining;
      setDirtyMoves(remaining);
      persistDraft(remaining, null, null);
      if (remaining.size === 0) {
        syncBaselineToLatestGraph();
      }
      return;
    }
    const submittedMap = new Map<string, LayoutPoint>(
      positions.map((item) => [item.id, { x: item.x, y: item.y }]),
    );
    const currentEtag = serverEtagRef.current;
    const precondition = currentEtag
      ? ({ kind: 'existing-layout', etag: currentEtag } as const)
      : ({ kind: 'first-layout' } as const);

    const plan: LayoutSavePlan = {
      domainId: layoutDomainId,
      labelKey: layoutLabelKey,
      changeId: verifiedChangeId,
      precondition,
      idempotencyKey: createIdempotencyKey(),
      positions,
      submittedMap,
    };
    await executePlan(plan);
  }, [
    canSaveLayout,
    executePlan,
    graph,
    layoutDomainId,
    layoutLabelKey,
    persistDraft,
    saving,
    syncBaselineToLatestGraph,
    verifiedChangeId,
    visibleItemIdSet,
  ]);

  const resolveConflict = useCallback(
    async (choice: 'keep-local' | 'use-latest') => {
      if (!conflictState || !layoutDomainId || !layoutLabelKey) {
        return;
      }

      // 用户显式作出取舍后才将基线推进到已核对的最新版本
      serverBaselineRef.current = new Map(conflictState.reconcile.latestServerMap);
      serverRevisionRef.current = conflictState.latestRevision;
      serverEtagRef.current = conflictState.latestEtag;
      setServerRevision(conflictState.latestRevision);

      const { nextDirtyMoves, nextDisplayOverrides } = applyLayoutConflictResolution(
        choice,
        conflictState.reconcile,
      );
      dirtyMovesRef.current = nextDirtyMoves;
      setDirtyMoves(nextDirtyMoves);
      setConflictState(null);
      applyPositionOverrides(nextDisplayOverrides);
      persistDraft(nextDirtyMoves, null, null);

      if (nextDirtyMoves.size === 0) {
        scheduleNoticeClear('已采用最新位置');
        return;
      }

      if (choice === 'keep-local') {
        const positions = diffMovedPositions(
          nextDirtyMoves,
          visibleItemIdSet,
          serverBaselineRef.current,
        );
        if (positions.length > 0) {
          const submittedMap = new Map<string, LayoutPoint>(
            positions.map((item) => [item.id, { x: item.x, y: item.y }]),
          );
          const currentEtag = serverEtagRef.current;
          const plan: LayoutSavePlan = {
            domainId: layoutDomainId,
            labelKey: layoutLabelKey,
            changeId: verifiedChangeId,
            precondition: currentEtag
              ? { kind: 'existing-layout', etag: currentEtag }
              : { kind: 'first-layout' },
            idempotencyKey: createIdempotencyKey(),
            positions,
            submittedMap,
          };
          await executePlan(plan);
        }
      } else {
        scheduleNoticeClear('已采用冲突卡片最新位置，其余移动可继续保存');
      }
    },
    [
      applyPositionOverrides,
      conflictState,
      executePlan,
      layoutDomainId,
      layoutLabelKey,
      persistDraft,
      scheduleNoticeClear,
      verifiedChangeId,
      visibleItemIdSet,
    ],
  );

  const dismissConflict = useCallback(() => {
    // 仅关闭弹窗，不推进基线与 ETag，防止绕过冲突校验
    setConflictState(null);
  }, []);

  const discardPendingRetry = useCallback(() => {
    pendingPlanRef.current = null;
    inFlightPlanRef.current = null;
    setPendingPlan(null);
    setSaveError(null);
    persistDraft(dirtyMovesRef.current, null, null);
  }, [persistDraft]);

  return {
    canSaveLayout,
    dirtyCount: dirtyList.length,
    saving,
    pendingRetry: Boolean(pendingPlan),
    saveError,
    saveNotice,
    conflictState,
    relayoutPreview,
    layoutRevision: serverRevision,
    getRestoredDirtyMoves,
    recordCardMove,
    beginRelayoutPreview,
    adoptRelayout,
    revertRelayout,
    saveOrRetry,
    resolveConflict,
    dismissConflict,
    discardPendingRetry,
  };
}
