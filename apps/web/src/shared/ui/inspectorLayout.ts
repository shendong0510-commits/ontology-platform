// 右侧信息栏/抽屉布局计算纯逻辑：约束宽度上下限、窄屏浮层切换与占位矩形计算。

export const INSPECTOR_MIN_WIDTH = 280;
export const INSPECTOR_MAX_WIDTH = 480;
export const INSPECTOR_DEFAULT_WIDTH = 360;
export const INSPECTOR_MAX_RATIO = 0.4;
export const INSPECTOR_DOCK_MIN_CONTENT_WIDTH = 700;
export const INSPECTOR_AUTO_HIDE_DELAY_MS = 400;
export const INSPECTOR_EDGE_REVEAL_DELAY_MS = 250;

export type InspectorMode = 'pinned' | 'auto-hide';
export type EffectiveInspectorMode = 'docked' | 'overlay';

export interface LayoutRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutSize {
  width: number;
  height: number;
}

export interface InspectorLayoutMetrics {
  open: boolean;
  requestedMode: InspectorMode;
  effectiveMode: EffectiveInspectorMode;
  width: number;
  /** 信息栏相对容器左上角的实际占位/遮挡矩形；关闭时宽度为 0。 */
  occludedRect: LayoutRect;
  /** 扣除信息栏宽度后，内容区剩余可视宽高。 */
  remainingSize: LayoutSize;
  /** 内容外层容器总宽高。 */
  containerSize: LayoutSize;
}

export interface InspectorWidthBounds {
  minWidth?: number;
  maxWidth?: number;
  maxRatio?: number;
}

/** 计算给定容器宽度下信息栏允许的最大宽度：固定模式下不超过 480px 且不超过容器 40%。 */
export function resolveInspectorMaxWidth(
  containerWidth: number,
  bounds: InspectorWidthBounds = {},
): number {
  const minWidth = bounds.minWidth ?? INSPECTOR_MIN_WIDTH;
  const maxWidth = bounds.maxWidth ?? INSPECTOR_MAX_WIDTH;
  const maxRatio = bounds.maxRatio ?? INSPECTOR_MAX_RATIO;

  if (containerWidth <= 0) {
    return maxWidth;
  }
  if (containerWidth < INSPECTOR_DOCK_MIN_CONTENT_WIDTH) {
    return Math.max(minWidth, Math.min(maxWidth, Math.floor(containerWidth)));
  }
  return Math.max(minWidth, Math.min(maxWidth, Math.floor(containerWidth * maxRatio)));
}

/** 将请求宽度收敛到合法范围 [minWidth, effectiveMaxWidth]，输入非法时退回默认值。 */
export function clampInspectorWidth(
  requestedWidth: number,
  containerWidth: number,
  bounds: InspectorWidthBounds = {},
): number {
  const minWidth = bounds.minWidth ?? INSPECTOR_MIN_WIDTH;
  const safeRequested = Number.isFinite(requestedWidth)
    ? requestedWidth
    : INSPECTOR_DEFAULT_WIDTH;
  const effectiveMax = resolveInspectorMaxWidth(containerWidth, bounds);

  if (containerWidth > 0 && containerWidth < minWidth) {
    return Math.max(0, Math.round(containerWidth));
  }
  return Math.round(Math.min(effectiveMax, Math.max(minWidth, safeRequested)));
}

/** 判断当前实际呈现模式：容器宽不足 700px 时强制浮层，否则固定态占列、自动隐藏态浮层。 */
export function resolveInspectorMode(
  requestedMode: InspectorMode,
  containerWidth: number,
): EffectiveInspectorMode {
  if (containerWidth > 0 && containerWidth < INSPECTOR_DOCK_MIN_CONTENT_WIDTH) {
    return 'overlay';
  }
  return requestedMode === 'pinned' ? 'docked' : 'overlay';
}

export interface ComputeInspectorLayoutInput {
  open: boolean;
  requestedMode: InspectorMode;
  width: number;
  containerSize: LayoutSize;
  /** 可选实测面板相对容器矩形；提供时直接以真实 DOM 测量为准。 */
  measuredPanelRect?: LayoutRect | null;
}

/** 汇总信息栏的占位矩形与内容区剩余尺寸，供画布平移或布局订阅使用。 */
export function computeInspectorLayout(
  input: ComputeInspectorLayoutInput,
): InspectorLayoutMetrics {
  const containerWidth = Math.max(0, Math.round(input.containerSize.width));
  const containerHeight = Math.max(0, Math.round(input.containerSize.height));
  const effectiveMode = resolveInspectorMode(input.requestedMode, containerWidth);

  if (!input.open) {
    return {
      open: false,
      requestedMode: input.requestedMode,
      effectiveMode,
      width: 0,
      occludedRect: {
        x: containerWidth,
        y: 0,
        width: 0,
        height: containerHeight,
      },
      remainingSize: {
        width: containerWidth,
        height: containerHeight,
      },
      containerSize: {
        width: containerWidth,
        height: containerHeight,
      },
    };
  }

  const measured = input.measuredPanelRect;
  const occludedRect: LayoutRect = measured
    ? {
        x: Math.max(0, Math.round(measured.x)),
        y: Math.max(0, Math.round(measured.y)),
        width: Math.max(0, Math.round(measured.width)),
        height: Math.max(0, Math.round(measured.height)),
      }
    : {
        x: Math.max(0, containerWidth - Math.round(input.width)),
        y: 0,
        width: Math.max(0, Math.round(input.width)),
        height: containerHeight,
      };

  const remainingWidth = Math.max(0, containerWidth - occludedRect.width);

  return {
    open: true,
    requestedMode: input.requestedMode,
    effectiveMode,
    width: occludedRect.width,
    occludedRect,
    remainingSize: {
      width: remainingWidth,
      height: containerHeight,
    },
    containerSize: {
      width: containerWidth,
      height: containerHeight,
    },
  };
}
