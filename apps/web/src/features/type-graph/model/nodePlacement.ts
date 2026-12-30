// 类型图原地新增卡片的放卡与右键菜单边界纯逻辑：优先落点附近或当前可视空位、避让既有卡片与检查栏遮挡，且保留已有位置不触发整图重排。
import type { LayoutNodeInput } from '../layout/elkLayoutAdapter';
import {
  type CanvasBoundsRect,
  OBJECT_NODE_HEIGHT,
  OBJECT_NODE_WIDTH,
} from './graphModel';
import type { LayoutPoint } from './layoutSaveModel';

export interface PlacedNodeRect {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ComputeNewNodePlacementInput {
  readonly existingRects: readonly PlacedNodeRect[];
  readonly nodeWidth?: number;
  readonly nodeHeight?: number;
  /** 空白画布右键对应的世界坐标（期望新卡片中心尽量贴近此点）。 */
  readonly preferredPoint?: LayoutPoint | null;
  /** 当前画布可用可视区世界坐标（已扣除顶栏控制条、底栏胶囊与遮挡型右侧检查栏）。 */
  readonly usableViewportBounds?: CanvasBoundsRect | null;
  readonly gapX?: number;
  readonly gapY?: number;
}

export interface TargetNodePlacementHint {
  readonly targetId: string;
  readonly preferredPoint?: LayoutPoint | null;
  readonly usableViewportBounds?: CanvasBoundsRect | null;
}

export interface IncrementalPositionsInput {
  readonly items: readonly LayoutNodeInput[];
  readonly existingPositions: ReadonlyMap<string, LayoutPoint>;
  readonly targetHint?: TargetNodePlacementHint | null;
}

export interface IncrementalPositionsResult {
  readonly canApplyIncrementally: boolean;
  readonly nextPositions: Map<string, LayoutPoint>;
  readonly placedNewIds: readonly string[];
}

export interface ExplicitPlacementRecordInput {
  readonly targetHint: TargetNodePlacementHint | null;
  readonly placedNewIds: readonly string[];
  readonly nextPositions: ReadonlyMap<string, LayoutPoint>;
  readonly canSaveLayout: boolean;
}

export interface ExplicitPlacementRecord {
  readonly id: string;
  readonly pos: LayoutPoint;
}

export interface ClampContextMenuInput {
  readonly pointerX: number;
  readonly pointerY: number;
  readonly containerWidth: number;
  readonly containerHeight: number;
  readonly menuWidth: number;
  readonly menuHeight: number;
  readonly margin?: number;
  readonly rightOccludedWidth?: number;
}

const DEFAULT_GAP_X = 36;
const DEFAULT_GAP_Y = 28;
const DEFAULT_EMPTY_ORIGIN: LayoutPoint = { x: 60, y: 60 };

function collidesWithRects(
  x: number,
  y: number,
  width: number,
  height: number,
  existingRects: readonly PlacedNodeRect[],
  gapX: number,
  gapY: number,
): boolean {
  for (const rect of existingRects) {
    if (
      x < rect.x + rect.width + gapX &&
      x + width + gapX > rect.x &&
      y < rect.y + rect.height + gapY &&
      y + height + gapY > rect.y
    ) {
      return true;
    }
  }
  return false;
}

function fitsInsideViewport(
  x: number,
  y: number,
  width: number,
  height: number,
  viewport: CanvasBoundsRect | null | undefined,
): boolean {
  if (!viewport) {
    return false;
  }
  return (
    x >= viewport.minX &&
    y >= viewport.minY &&
    x + width <= viewport.maxX &&
    y + height <= viewport.maxY
  );
}

function clampToViewport(
  x: number,
  y: number,
  width: number,
  height: number,
  viewport: CanvasBoundsRect | null | undefined,
): LayoutPoint {
  if (!viewport) {
    return { x: Math.round(x), y: Math.round(y) };
  }
  const availWidth = viewport.maxX - viewport.minX;
  const availHeight = viewport.maxY - viewport.minY;
  const nextX =
    availWidth >= width
      ? Math.min(Math.max(x, viewport.minX), viewport.maxX - width)
      : (viewport.minX + viewport.maxX - width) / 2;
  const nextY =
    availHeight >= height
      ? Math.min(Math.max(y, viewport.minY), viewport.maxY - height)
      : (viewport.minY + viewport.maxY - height) / 2;
  return { x: Math.round(nextX), y: Math.round(nextY) };
}

function computeExistingBounds(rects: readonly PlacedNodeRect[]): CanvasBoundsRect | null {
  if (rects.length === 0) {
    return null;
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const rect of rects) {
    if (rect.x < minX) minX = rect.x;
    if (rect.y < minY) minY = rect.y;
    if (rect.x + rect.width > maxX) maxX = rect.x + rect.width;
    if (rect.y + rect.height > maxY) maxY = rect.y + rect.height;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * 计算新增卡片的无碰撞世界坐标：
 * - 空白右键：以右键世界坐标为卡片中心，先裁剪入当前可用可视区避免遮挡，若碰撞则就近微调；
 * - 顶栏新建：优先在当前可用可视区内寻找离视口中心最近的空位，可视区已满时向外扩圈贴近放置。
 */
export function computeNewNodePlacement({
  existingRects,
  nodeWidth = OBJECT_NODE_WIDTH,
  nodeHeight = OBJECT_NODE_HEIGHT,
  preferredPoint = null,
  usableViewportBounds = null,
  gapX = DEFAULT_GAP_X,
  gapY = DEFAULT_GAP_Y,
}: ComputeNewNodePlacementInput): LayoutPoint {
  const viewportFitsCard = Boolean(
    usableViewportBounds &&
      usableViewportBounds.maxX - usableViewportBounds.minX >= nodeWidth &&
      usableViewportBounds.maxY - usableViewportBounds.minY >= nodeHeight,
  );

  let anchor: LayoutPoint;
  if (preferredPoint && Number.isFinite(preferredPoint.x) && Number.isFinite(preferredPoint.y)) {
    const centeredX = preferredPoint.x - nodeWidth / 2;
    const centeredY = preferredPoint.y - nodeHeight / 2;
    anchor = viewportFitsCard
      ? clampToViewport(centeredX, centeredY, nodeWidth, nodeHeight, usableViewportBounds)
      : { x: Math.round(centeredX), y: Math.round(centeredY) };
  } else if (usableViewportBounds) {
    anchor = clampToViewport(
      (usableViewportBounds.minX + usableViewportBounds.maxX - nodeWidth) / 2,
      (usableViewportBounds.minY + usableViewportBounds.maxY - nodeHeight) / 2,
      nodeWidth,
      nodeHeight,
      usableViewportBounds,
    );
  } else {
    const existingBounds = computeExistingBounds(existingRects);
    anchor = existingBounds
      ? { x: Math.round(existingBounds.maxX + gapX + 40), y: Math.round(existingBounds.minY) }
      : DEFAULT_EMPTY_ORIGIN;
  }

  if (!collidesWithRects(anchor.x, anchor.y, nodeWidth, nodeHeight, existingRects, gapX, gapY)) {
    return anchor;
  }

  // 第一阶段：在当前可用可视区内按均匀步长扫描空位，优先落在用户眼前且离目标点最近的位置
  if (viewportFitsCard && usableViewportBounds) {
    const scanStepX = Math.max(48, Math.round((nodeWidth + gapX) / 2));
    const scanStepY = Math.max(40, Math.round((nodeHeight + gapY) / 2));
    const maxStartX = usableViewportBounds.maxX - nodeWidth;
    const maxStartY = usableViewportBounds.maxY - nodeHeight;
    let bestInViewport: LayoutPoint | null = null;
    let bestInViewportDist = Number.POSITIVE_INFINITY;

    const xSamples: number[] = [];
    for (let x = usableViewportBounds.minX; x <= maxStartX; x += scanStepX) {
      xSamples.push(Math.round(x));
    }
    if (xSamples.length === 0 || xSamples[xSamples.length - 1] !== Math.round(maxStartX)) {
      xSamples.push(Math.round(maxStartX));
    }

    const ySamples: number[] = [];
    for (let y = usableViewportBounds.minY; y <= maxStartY; y += scanStepY) {
      ySamples.push(Math.round(y));
    }
    if (ySamples.length === 0 || ySamples[ySamples.length - 1] !== Math.round(maxStartY)) {
      ySamples.push(Math.round(maxStartY));
    }

    for (const cx of xSamples) {
      for (const cy of ySamples) {
        if (collidesWithRects(cx, cy, nodeWidth, nodeHeight, existingRects, gapX, gapY)) {
          continue;
        }
        const dist2 = (cx - anchor.x) ** 2 + (cy - anchor.y) ** 2;
        if (dist2 < bestInViewportDist) {
          bestInViewportDist = dist2;
          bestInViewport = { x: cx, y: cy };
        }
      }
    }

    if (bestInViewport) {
      return bestInViewport;
    }
  }

  // 第二阶段：向外扩圈寻找离目标点最近的无重叠位置（若仍在可视区内则优先）
  const stepX = Math.round(nodeWidth * 0.65 + gapX);
  const stepY = Math.round(nodeHeight + gapY);

  for (let ring = 1; ring <= 14; ring += 1) {
    const candidates: LayoutPoint[] = [
      { x: anchor.x + ring * stepX, y: anchor.y },
      { x: anchor.x, y: anchor.y + ring * stepY },
      { x: anchor.x - ring * stepX, y: anchor.y },
      { x: anchor.x, y: anchor.y - ring * stepY },
    ];
    for (let offset = 1; offset <= ring; offset += 1) {
      candidates.push(
        { x: anchor.x + ring * stepX, y: anchor.y + offset * stepY },
        { x: anchor.x + ring * stepX, y: anchor.y - offset * stepY },
        { x: anchor.x - ring * stepX, y: anchor.y + offset * stepY },
        { x: anchor.x - ring * stepX, y: anchor.y - offset * stepY },
      );
      if (offset < ring) {
        candidates.push(
          { x: anchor.x + offset * stepX, y: anchor.y + ring * stepY },
          { x: anchor.x - offset * stepX, y: anchor.y + ring * stepY },
          { x: anchor.x + offset * stepX, y: anchor.y - ring * stepY },
          { x: anchor.x - offset * stepX, y: anchor.y - ring * stepY },
        );
      }
    }

    let bestInView: LayoutPoint | null = null;
    let bestInViewDist = Number.POSITIVE_INFINITY;
    let bestAny: LayoutPoint | null = null;
    let bestAnyDist = Number.POSITIVE_INFINITY;

    for (const cand of candidates) {
      const rx = Math.round(cand.x);
      const ry = Math.round(cand.y);
      if (collidesWithRects(rx, ry, nodeWidth, nodeHeight, existingRects, gapX, gapY)) {
        continue;
      }
      const dist2 = (rx - anchor.x) ** 2 + (ry - anchor.y) ** 2;
      if (viewportFitsCard && fitsInsideViewport(rx, ry, nodeWidth, nodeHeight, usableViewportBounds)) {
        if (dist2 < bestInViewDist) {
          bestInViewDist = dist2;
          bestInView = { x: rx, y: ry };
        }
      }
      if (dist2 < bestAnyDist) {
        bestAnyDist = dist2;
        bestAny = { x: rx, y: ry };
      }
    }

    if (bestInView) {
      return bestInView;
    }
    if (bestAny) {
      return bestAny;
    }
  }

  const existingBounds = computeExistingBounds(existingRects);
  if (existingBounds) {
    return {
      x: Math.round(existingBounds.maxX + gapX + 40),
      y: Math.round(existingBounds.minY),
    };
  }
  return anchor;
}

/**
 * 同视图下增量放置新卡片：
 * 完整保留所有已有节点与折叠组的当前坐标（包括未保存的本地拖动与新增连线后的原位置），
 * 仅对新出现的卡片计算无碰撞位置，绝不触发整图重排。
 */
export function resolveIncrementalPositions({
  items,
  existingPositions,
  targetHint = null,
}: IncrementalPositionsInput): IncrementalPositionsResult {
  if (items.length === 0 || existingPositions.size === 0) {
    return {
      canApplyIncrementally: false,
      nextPositions: new Map(),
      placedNewIds: [],
    };
  }

  const nextPositions = new Map<string, LayoutPoint>();
  const occupied: PlacedNodeRect[] = [];
  const missingItems: LayoutNodeInput[] = [];

  for (const item of items) {
    const existing = existingPositions.get(item.id);
    if (existing && Number.isFinite(existing.x) && Number.isFinite(existing.y)) {
      const point: LayoutPoint = { x: existing.x, y: existing.y };
      nextPositions.set(item.id, point);
      occupied.push({
        id: item.id,
        x: point.x,
        y: point.y,
        width: item.width,
        height: item.height,
      });
    } else {
      missingItems.push(item);
    }
  }

  // 若当前视图中没有任何既有卡片沿用原坐标，交回完整布局计算
  if (nextPositions.size === 0) {
    return {
      canApplyIncrementally: false,
      nextPositions: new Map(),
      placedNewIds: [],
    };
  }

  // 优先放置用户刚刚新建的目标卡片，使其拿到最贴近落点/可视空位的位置
  if (targetHint) {
    missingItems.sort((a, b) => {
      if (a.id === targetHint.targetId) return -1;
      if (b.id === targetHint.targetId) return 1;
      return a.id.localeCompare(b.id);
    });
  }

  const placedNewIds: string[] = [];
  for (const item of missingItems) {
    const isTarget = Boolean(targetHint && item.id === targetHint.targetId);
    const pos = computeNewNodePlacement({
      existingRects: occupied,
      nodeWidth: item.width,
      nodeHeight: item.height,
      preferredPoint: isTarget ? (targetHint?.preferredPoint ?? null) : null,
      usableViewportBounds: targetHint?.usableViewportBounds ?? null,
    });
    nextPositions.set(item.id, pos);
    occupied.push({
      id: item.id,
      x: pos.x,
      y: pos.y,
      width: item.width,
      height: item.height,
    });
    placedNewIds.push(item.id);
  }

  return {
    canApplyIncrementally: true,
    nextPositions,
    placedNewIds,
  };
}

/**
 * 仅当用户通过空白画布右键明确指定新建落点、该新建卡片刚完成无重叠落位且当前视图允许保存布局时，
 * 返回需合并进本地布局待存集的唯一卡片与取整坐标；顶栏自动排布与他人并发新建卡片绝不误标。
 */
export function resolveExplicitPlacementToRecord({
  targetHint,
  placedNewIds,
  nextPositions,
  canSaveLayout,
}: ExplicitPlacementRecordInput): ExplicitPlacementRecord | null {
  if (!canSaveLayout || !targetHint || !targetHint.preferredPoint) {
    return null;
  }
  if (!placedNewIds.includes(targetHint.targetId)) {
    return null;
  }
  const placed = nextPositions.get(targetHint.targetId);
  if (!placed || !Number.isFinite(placed.x) || !Number.isFinite(placed.y)) {
    return null;
  }
  return {
    id: targetHint.targetId,
    pos: { x: Math.round(placed.x), y: Math.round(placed.y) },
  };
}

/** 空图尚无画布视口变换时，按容器尺寸扣除有图浮层安全边距生成首卡可用落点区域。 */
export function computeEmptyCanvasViewportBounds(
  containerWidth: number,
  containerHeight: number,
): CanvasBoundsRect | null {
  const leftPad = 24;
  const topPad = 68;
  const rightPad = 24;
  const bottomPad = 64;
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    containerWidth <= leftPad + rightPad + 40 ||
    containerHeight <= topPad + bottomPad + 40
  ) {
    return null;
  }
  return {
    minX: leftPad,
    minY: topPad,
    maxX: Math.round(containerWidth - rightPad),
    maxY: Math.round(containerHeight - bottomPad),
  };
}

/** 将空白画布右键菜单裁剪在画布容器可视范围内，防止靠近右/下边界、窄屏或遮挡检查栏时被裁切。 */
export function clampContextMenuPosition({
  pointerX,
  pointerY,
  containerWidth,
  containerHeight,
  menuWidth,
  menuHeight,
  margin = 8,
  rightOccludedWidth = 0,
}: ClampContextMenuInput): LayoutPoint {
  const effectiveWidth = Math.max(0, containerWidth - rightOccludedWidth);
  const maxLeft = Math.max(margin, effectiveWidth - menuWidth - margin);
  const maxTop = Math.max(margin, containerHeight - menuHeight - margin);
  const left = Math.min(Math.max(margin, pointerX), maxLeft);
  const top = Math.min(Math.max(margin, pointerY), maxTop);
  return { x: Math.round(left), y: Math.round(top) };
}
