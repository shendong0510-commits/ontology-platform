// 类型图布局写入与 412 冲突合并纯逻辑：仅提交实际移动过的可见卡片、保存期间持续拖动防丢与同卡冲突识别。
import type {
  GraphPosition,
  SaveGraphLayoutPrecondition,
} from '../../../shared/api/typeGraph';

export interface LayoutPoint {
  readonly x: number;
  readonly y: number;
}

export interface LayoutSavePlan {
  readonly domainId: string;
  readonly labelKey: string;
  readonly changeId: string | null;
  readonly precondition: SaveGraphLayoutPrecondition;
  readonly idempotencyKey: string;
  readonly positions: readonly GraphPosition[];
  /** 本次提交发出的坐标映射，用于回执确认后仅清理未再改动的卡片。 */
  readonly submittedMap: ReadonlyMap<string, LayoutPoint>;
}

export interface LayoutCardConflict {
  readonly id: string;
  readonly name: string;
  readonly localPos: LayoutPoint;
  readonly serverPos: LayoutPoint;
}

export interface LayoutReconcileResult {
  readonly latestServerMap: ReadonlyMap<string, LayoutPoint>;
  /** 仍可见、无同卡冲突且与最新服务端不同的本地移动项。 */
  readonly mergedLocalMoves: ReadonlyMap<string, LayoutPoint>;
  /** 同一张卡片在本地与服务端都被改到不同位置的冲突列表。 */
  readonly conflicts: readonly LayoutCardConflict[];
  /** 立即反映到画布的合并坐标（最新他人坐标 + 无冲突本地移动，冲突项暂留本地待确认）。 */
  readonly displayOverrides: ReadonlyMap<string, LayoutPoint>;
}

export function roundLayoutPoint(pos: LayoutPoint): LayoutPoint {
  return { x: Math.round(pos.x), y: Math.round(pos.y) };
}

export function sameLayoutPoint(
  a: LayoutPoint | undefined,
  b: LayoutPoint | undefined,
): boolean {
  if (!a || !b) {
    return false;
  }
  return Math.round(a.x) === Math.round(b.x) && Math.round(a.y) === Math.round(b.y);
}

export function positionsListToMap(
  list: readonly GraphPosition[],
): Map<string, LayoutPoint> {
  const map = new Map<string, LayoutPoint>();
  for (const item of list) {
    if (Number.isFinite(item.x) && Number.isFinite(item.y)) {
      map.set(item.id, roundLayoutPoint(item));
    }
  }
  return map;
}

/** 清理已删除、折叠隐藏或失去可见权限的卡片移动记录，避免不可见坐标残留在内存中。 */
export function pruneInvisibleLayoutMoves(
  dirtyMoves: ReadonlyMap<string, LayoutPoint>,
  authorizedIds: ReadonlySet<string>,
): Map<string, LayoutPoint> {
  const next = new Map<string, LayoutPoint>();
  for (const [id, pos] of dirtyMoves.entries()) {
    if (authorizedIds.has(id)) {
      next.set(id, roundLayoutPoint(pos));
    }
  }
  return next;
}

/**
 * 筛选需要提交到服务端的坐标列表：仅包含当前仍可见且与服务端基线确实发生移动的卡片。
 * 返回结果按 id 排序，保证幂等重放时正文稳定一致。
 */
export function diffMovedPositions(
  dirtyMoves: ReadonlyMap<string, LayoutPoint>,
  visibleIds: ReadonlySet<string>,
  serverBaseline: ReadonlyMap<string, LayoutPoint>,
): GraphPosition[] {
  const moved: GraphPosition[] = [];
  for (const [id, rawPos] of dirtyMoves.entries()) {
    if (!visibleIds.has(id)) {
      continue;
    }
    const pos = roundLayoutPoint(rawPos);
    const baseline = serverBaseline.get(id);
    if (baseline && sameLayoutPoint(pos, baseline)) {
      continue;
    }
    moved.push({ id, x: pos.x, y: pos.y });
  }
  moved.sort((a, b) => a.id.localeCompare(b.id));
  return moved;
}

/**
 * 保存成功后收敛本地脏集：仅清除与已确认提交坐标一致的项，完整保留保存期间继续拖动的卡片。
 */
export function pruneConfirmedMoves(
  currentDirty: ReadonlyMap<string, LayoutPoint>,
  submittedMap: ReadonlyMap<string, LayoutPoint>,
): Map<string, LayoutPoint> {
  const remaining = new Map<string, LayoutPoint>();
  for (const [id, pos] of currentDirty.entries()) {
    const submitted = submittedMap.get(id);
    if (!submitted || !sameLayoutPoint(pos, submitted)) {
      remaining.set(id, roundLayoutPoint(pos));
    }
  }
  return remaining;
}

/**
 * 收到 412 并重读最新布局后执行安全合并：
 * - 他人修改的其他卡片采用最新服务端坐标，不回写、不覆盖；
 * - 已不在当前可见范围内的本地记录自动丢弃；
 * - 双方修改了同一张卡片且位置不同时列出冲突供用户确认取舍。
 */
export function reconcileLayoutConflict(params: {
  readonly baseServerMap: ReadonlyMap<string, LayoutPoint>;
  readonly latestServerPositions: readonly GraphPosition[];
  readonly localDirtyMoves: ReadonlyMap<string, LayoutPoint>;
  readonly visibleIds: ReadonlySet<string>;
  readonly resolveName: (id: string) => string;
}): LayoutReconcileResult {
  const {
    baseServerMap,
    latestServerPositions,
    localDirtyMoves,
    visibleIds,
    resolveName,
  } = params;

  const latestServerMap = positionsListToMap(latestServerPositions);
  const mergedLocalMoves = new Map<string, LayoutPoint>();
  const conflicts: LayoutCardConflict[] = [];
  const displayOverrides = new Map<string, LayoutPoint>(latestServerMap);

  for (const [id, rawLocal] of localDirtyMoves.entries()) {
    if (!visibleIds.has(id)) {
      continue;
    }
    const localPos = roundLayoutPoint(rawLocal);
    const basePos = baseServerMap.get(id);
    const latestPos = latestServerMap.get(id);

    if (latestPos && sameLayoutPoint(localPos, latestPos)) {
      continue;
    }

    const serverChangedThisCard = Boolean(latestPos && !sameLayoutPoint(basePos, latestPos));
    if (serverChangedThisCard && latestPos) {
      conflicts.push({
        id,
        name: resolveName(id),
        localPos,
        serverPos: latestPos,
      });
      displayOverrides.set(id, localPos);
      continue;
    }

    mergedLocalMoves.set(id, localPos);
    displayOverrides.set(id, localPos);
  }

  conflicts.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

  return {
    latestServerMap,
    mergedLocalMoves,
    conflicts,
    displayOverrides,
  };
}

/** 按用户确认结果收口同卡冲突：保留本地移动或采用最新服务端位置，其余他人卡片始终保留最新坐标。 */
export function applyLayoutConflictResolution(
  choice: 'keep-local' | 'use-latest',
  reconcile: LayoutReconcileResult,
): {
  readonly nextDirtyMoves: Map<string, LayoutPoint>;
  readonly nextDisplayOverrides: Map<string, LayoutPoint>;
} {
  const nextDirtyMoves = new Map<string, LayoutPoint>(reconcile.mergedLocalMoves);
  const nextDisplayOverrides = new Map<string, LayoutPoint>(reconcile.latestServerMap);

  for (const [id, pos] of reconcile.mergedLocalMoves.entries()) {
    nextDisplayOverrides.set(id, pos);
  }

  for (const conflict of reconcile.conflicts) {
    if (choice === 'keep-local') {
      nextDirtyMoves.set(conflict.id, conflict.localPos);
      nextDisplayOverrides.set(conflict.id, conflict.localPos);
    } else {
      nextDisplayOverrides.set(conflict.id, conflict.serverPos);
    }
  }

  return { nextDirtyMoves, nextDisplayOverrides };
}

/**
 * 采用自动整理布局时生成新的本地脏集：
 * - 完整保留当前已隐藏（但仍在授权图中）卡片的未保存位移，避免整理可见卡片时吞掉隐藏节点位置；
 * - 仅对当前可见卡片与服务端基线比对并记录变化。
 */
export function computeAdoptedRelayoutMoves(params: {
  readonly previousDirty: ReadonlyMap<string, LayoutPoint>;
  readonly currentVisiblePositions: ReadonlyMap<string, LayoutPoint>;
  readonly visibleIds: ReadonlySet<string>;
  readonly authorizedIds: ReadonlySet<string>;
  readonly serverBaseline: ReadonlyMap<string, LayoutPoint>;
}): Map<string, LayoutPoint> {
  const { previousDirty, currentVisiblePositions, visibleIds, authorizedIds, serverBaseline } =
    params;
  const next = new Map<string, LayoutPoint>();

  for (const [id, pos] of previousDirty.entries()) {
    if (!visibleIds.has(id) && authorizedIds.has(id)) {
      next.set(id, roundLayoutPoint(pos));
    }
  }

  for (const [id, raw] of currentVisiblePositions.entries()) {
    if (!visibleIds.has(id)) {
      continue;
    }
    const rounded = roundLayoutPoint(raw);
    const base = serverBaseline.get(id);
    if (!base || !sameLayoutPoint(rounded, base)) {
      next.set(id, rounded);
    }
  }

  return next;
}

/**
 * 当可见卡片已全部回到基线位置、本次无需提交时，仅清理可见项并保留隐藏授权卡片的未保存位移。
 */
export function pruneVisibleCleanMoves(
  previousDirty: ReadonlyMap<string, LayoutPoint>,
  visibleIds: ReadonlySet<string>,
  authorizedIds: ReadonlySet<string>,
): Map<string, LayoutPoint> {
  const remaining = new Map<string, LayoutPoint>();
  for (const [id, pos] of previousDirty.entries()) {
    if (!visibleIds.has(id) && authorizedIds.has(id)) {
      remaining.set(id, roundLayoutPoint(pos));
    }
  }
  return remaining;
}
