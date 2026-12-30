// 抽屉与右侧信息栏统一部件：基于 Base UI Dialog，支持固定占列、自动隐藏、拖宽记忆、字段聚焦与占位矩形通知。
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import {
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { cx } from './cx';
import { focusFieldInContainer } from './focusTarget';
import { IconClose } from './icons';
import {
  clampInspectorWidth,
  computeInspectorLayout,
  INSPECTOR_AUTO_HIDE_DELAY_MS,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_DOCK_MIN_CONTENT_WIDTH,
  INSPECTOR_EDGE_REVEAL_DELAY_MS,
  INSPECTOR_MAX_RATIO,
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
  type InspectorLayoutMetrics,
  type InspectorMode,
  type LayoutRect,
  type LayoutSize,
  resolveInspectorMaxWidth,
  resolveInspectorMode,
} from './inspectorLayout';
import styles from './InspectorDrawer.module.css';

export interface InspectorFocusField {
  fieldName: string;
  requestKey?: number;
}

export interface InspectorDrawerProps {
  /** 左侧主内容区；固定模式下信息栏与主内容区并列占列，浮层模式下信息栏浮于主内容区右侧。 */
  children: ReactNode;
  /** 信息栏/抽屉标题。 */
  title: string;
  description?: string;
  /** 信息栏/抽屉正文。 */
  panelContent: ReactNode;
  panelFooter?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode?: InspectorMode;
  defaultMode?: InspectorMode;
  onModeChange?: (mode: InspectorMode) => void;
  /** 为 true 时以模态编辑抽屉呈现（显示遮罩并限制焦点）；默认 false 以允许固定时切换选中对象。 */
  modal?: boolean;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  maxWidthRatio?: number;
  /** 宽度记忆用的 localStorage 键；传 null 可关闭持久化。 */
  storageKey?: string | null;
  autoHideDelayMs?: number;
  edgeRevealDelayMs?: number;
  edgeRevealEnabled?: boolean;
  /** 只读检查栏暂时收起时保留选中对象，显式关闭才通知页面取消选择。 */
  autoHideTarget?: object;
  focusField?: InspectorFocusField | null;
  onLayoutChange?: (metrics: InspectorLayoutMetrics) => void;
  closeLabel?: string;
  finalFocus?: boolean | RefObject<HTMLElement | null>;
  className?: string;
  panelClassName?: string;
}

/** 从本机存储读取上次记住的宽度，读取失败或非法时回退默认值。 */
function readStoredWidth(storageKey: string | null, fallback: number): number {
  if (!storageKey || typeof window === 'undefined') {
    return fallback;
  }
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) {
      return fallback;
    }
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/** 将最新宽度写入本机存储，忽略受限环境下的存储异常。 */
function writeStoredWidth(storageKey: string | null, width: number): void {
  if (!storageKey || typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(storageKey, String(Math.round(width)));
  } catch {
    // 隐私模式或配额受限时静默忽略
  }
}

/** 渲染右侧信息栏/抽屉与主内容区组合容器，并在展开、收起、改宽时汇报真实布局占位。 */
export function InspectorDrawer({
  children,
  title,
  description,
  panelContent,
  panelFooter,
  open: requestedOpen,
  onOpenChange,
  mode,
  defaultMode = 'pinned',
  onModeChange,
  modal = false,
  defaultWidth = INSPECTOR_DEFAULT_WIDTH,
  minWidth = INSPECTOR_MIN_WIDTH,
  maxWidth = INSPECTOR_MAX_WIDTH,
  maxWidthRatio = INSPECTOR_MAX_RATIO,
  storageKey = 'op.inspector.width',
  autoHideDelayMs = INSPECTOR_AUTO_HIDE_DELAY_MS,
  edgeRevealDelayMs = INSPECTOR_EDGE_REVEAL_DELAY_MS,
  edgeRevealEnabled = true,
  autoHideTarget,
  focusField = null,
  onLayoutChange,
  closeLabel = '关闭信息栏',
  finalFocus,
  className,
  panelClassName,
}: InspectorDrawerProps): ReactElement {
  const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
  const [panelEl, setPanelEl] = useState<HTMLDivElement | null>(null);
  const [containerSize, setContainerSize] = useState<LayoutSize>({ width: 0, height: 0 });
  const [internalMode, setInternalMode] = useState<InspectorMode>(defaultMode);
  const [preferredWidth, setPreferredWidth] = useState<number>(() =>
    readStoredWidth(storageKey, defaultWidth),
  );
  const [isResizing, setIsResizing] = useState(false);

  const isResizingRef = useRef(false);
  const isPointerInsideRef = useRef(false);
  const hideTimerRef = useRef<number | null>(null);
  const revealTimerRef = useRef<number | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const prevOpenRef = useRef(requestedOpen);
  const lastLayoutSignatureRef = useRef<string>('');
  const handledFocusSignatureRef = useRef<string | null>(null);

  const isControlledMode = mode !== undefined;
  const narrowLocked =
    containerSize.width > 0 && containerSize.width < INSPECTOR_DOCK_MIN_CONTENT_WIDTH;
  const requestedMode: InspectorMode =
    autoHideTarget && narrowLocked ? 'auto-hide' : (isControlledMode ? mode : internalMode);
  const [hiddenTarget, setHiddenTarget] = useState<object | null>(null);
  const open = requestedOpen && (requestedMode !== 'auto-hide' || hiddenTarget !== autoHideTarget);
  const effectiveMode = modal
    ? 'overlay'
    : resolveInspectorMode(requestedMode, containerSize.width);
  const widthBounds = { minWidth, maxWidth, maxRatio: maxWidthRatio };
  const clampedWidth = clampInspectorWidth(preferredWidth, containerSize.width, widthBounds);
  const effectiveMaxWidth = resolveInspectorMaxWidth(containerSize.width, widthBounds);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const clearRevealTimer = useCallback(() => {
    if (revealTimerRef.current !== null) {
      window.clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearHideTimer();
      clearRevealTimer();
    };
  }, [clearHideTimer, clearRevealTimer, autoHideTarget, requestedMode]);

  // 每次即将打开时记录打开前的焦点元素，便于非模态关闭时回焦
  useLayoutEffect(() => {
    if (open && !prevOpenRef.current) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !panelEl?.contains(active)) {
        previousFocusRef.current = active;
      }
    }
    prevOpenRef.current = open;
  }, [open, panelEl]);

  // 监测内容容器尺寸，并在面板渲染后依据真实 DOM 矩形计算并通知占位变化
  const emitLayout = useCallback(() => {
    if (!containerEl) {
      return;
    }
    const containerBox = containerEl.getBoundingClientRect();
    const nextContainerSize: LayoutSize = {
      width: Math.round(containerBox.width),
      height: Math.round(containerBox.height),
    };

    setContainerSize((prev) =>
      prev.width === nextContainerSize.width && prev.height === nextContainerSize.height
        ? prev
        : nextContainerSize,
    );

    if (!onLayoutChange) {
      return;
    }

    let measuredPanelRect: LayoutRect | null = null;
    if (open && panelEl) {
      const panelBox = panelEl.getBoundingClientRect();
      measuredPanelRect = {
        x: panelBox.left - containerBox.left,
        y: panelBox.top - containerBox.top,
        width: panelBox.width,
        height: panelBox.height,
      };
    }

    const nextWidth = clampInspectorWidth(preferredWidth, nextContainerSize.width, {
      minWidth,
      maxWidth,
      maxRatio: maxWidthRatio,
    });
    const metrics = computeInspectorLayout({
      open,
      requestedMode: modal ? 'auto-hide' : requestedMode,
      width: nextWidth,
      containerSize: nextContainerSize,
      measuredPanelRect,
    });

    const signature = [
      metrics.open,
      metrics.effectiveMode,
      metrics.width,
      metrics.occludedRect.x,
      metrics.occludedRect.y,
      metrics.occludedRect.width,
      metrics.occludedRect.height,
      metrics.remainingSize.width,
      metrics.remainingSize.height,
      metrics.containerSize.width,
      metrics.containerSize.height,
    ].join('|');

    if (lastLayoutSignatureRef.current !== signature) {
      lastLayoutSignatureRef.current = signature;
      onLayoutChange(metrics);
    }
  }, [
    containerEl,
    panelEl,
    open,
    modal,
    requestedMode,
    preferredWidth,
    minWidth,
    maxWidth,
    maxWidthRatio,
    onLayoutChange,
  ]);

  useEffect(() => {
    if (!containerEl) {
      return;
    }
    const observer = new ResizeObserver(() => {
      emitLayout();
    });
    observer.observe(containerEl);
    if (panelEl) {
      observer.observe(panelEl);
    }

    const frameId = window.requestAnimationFrame(() => {
      emitLayout();
    });

    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(frameId);
    };
  }, [containerEl, panelEl, emitLayout]);

  // 响应检查清单传入的字段聚焦定位
  useEffect(() => {
    if (!open) {
      handledFocusSignatureRef.current = null;
      return;
    }
    if (!focusField?.fieldName || !panelEl) {
      return;
    }

    const signature = `${focusField.fieldName}|${focusField.requestKey ?? 0}`;
    if (handledFocusSignatureRef.current === signature) {
      return;
    }

    let secondFrameId = 0;
    const firstFrameId = window.requestAnimationFrame(() => {
      if (focusFieldInContainer(panelEl, focusField.fieldName)) {
        handledFocusSignatureRef.current = signature;
        return;
      }
      secondFrameId = window.requestAnimationFrame(() => {
        if (focusFieldInContainer(panelEl, focusField.fieldName)) {
          handledFocusSignatureRef.current = signature;
        }
      });
    });

    return () => {
      window.cancelAnimationFrame(firstFrameId);
      if (secondFrameId) {
        window.cancelAnimationFrame(secondFrameId);
      }
    };
  }, [open, panelEl, focusField]);

  function updateMode(nextMode: InspectorMode): void {
    clearHideTimer();
    clearRevealTimer();
    if (!isControlledMode) {
      setInternalMode(nextMode);
    }
    onModeChange?.(nextMode);
  }

  function commitWidth(nextWidth: number): void {
    const clamped = clampInspectorWidth(nextWidth, containerSize.width, widthBounds);
    setPreferredWidth(clamped);
    writeStoredWidth(storageKey, clamped);
  }

  /** 处理分隔线鼠标拖拽调宽：向左拖加宽，向右拖收窄，松开后记忆宽度。 */
  function handleResizerMouseDown(event: ReactMouseEvent<HTMLDivElement>): void {
    event.preventDefault();
    clearHideTimer();
    const startX = event.clientX;
    const startWidth = clampedWidth;
    let latestWidth = startWidth;

    isResizingRef.current = true;
    setIsResizing(true);

    const handleMouseMove = (moveEvent: MouseEvent): void => {
      const delta = startX - moveEvent.clientX;
      latestWidth = clampInspectorWidth(startWidth + delta, containerSize.width, widthBounds);
      setPreferredWidth(latestWidth);
    };

    const handleMouseUp = (): void => {
      isResizingRef.current = false;
      setIsResizing(false);
      writeStoredWidth(storageKey, latestWidth);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  }

  /** 处理分隔线键盘调宽：左右方向键按 16px 增减，Home/End 取边界，Enter 复原默认宽度。 */
  function handleResizerKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const step = event.shiftKey ? 32 : 16;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      commitWidth(clampedWidth + step);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      commitWidth(clampedWidth - step);
    } else if (event.key === 'Home') {
      event.preventDefault();
      commitWidth(minWidth);
    } else if (event.key === 'End') {
      event.preventDefault();
      commitWidth(effectiveMaxWidth);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      commitWidth(defaultWidth);
    }
  }

  /** 自动隐藏模式下按延时计划收起面板；若焦点仍在面板内或正在拖拽，则不触发收起。 */
  function scheduleAutoHide(): void {
    if (modal || requestedMode !== 'auto-hide' || !open || isResizingRef.current) {
      return;
    }
    if (panelEl?.contains(document.activeElement)) {
      return;
    }
    clearHideTimer();
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      if (isResizingRef.current || isPointerInsideRef.current) {
        return;
      }
      if (panelEl?.contains(document.activeElement)) {
        return;
      }
      if (autoHideTarget) {
        setHiddenTarget(autoHideTarget);
      } else {
        onOpenChange(false);
      }
    }, autoHideDelayMs);
  }

  /** 自动隐藏模式下鼠标移出面板：标记指针已离开并检查是否应延时收起。 */
  function handlePanelMouseLeave(): void {
    isPointerInsideRef.current = false;
    scheduleAutoHide();
  }

  function handlePanelMouseEnter(): void {
    isPointerInsideRef.current = true;
    clearHideTimer();
  }

  function handleEdgeMouseEnter(): void {
    if (modal || requestedMode !== 'auto-hide' || open || !edgeRevealEnabled) {
      return;
    }
    clearRevealTimer();
    revealTimerRef.current = window.setTimeout(() => {
      revealTimerRef.current = null;
      revealPanel();
    }, edgeRevealDelayMs);
  }

  function revealPanel(): void {
    clearRevealTimer();
    if (autoHideTarget) {
      setHiddenTarget(null);
    } else {
      onOpenChange(true);
    }
  }

  function handleDialogOpenChange(nextOpen: boolean): void {
    clearHideTimer();
    clearRevealTimer();
    if (!nextOpen) {
      isPointerInsideRef.current = false;
    }
    const shouldRestoreFocus =
      !nextOpen && Boolean(panelEl && panelEl.contains(document.activeElement));
    onOpenChange(nextOpen);

    if (shouldRestoreFocus) {
      window.requestAnimationFrame(() => {
        const active = document.activeElement;
        if (
          (!active || active === document.body) &&
          previousFocusRef.current &&
          previousFocusRef.current.isConnected
        ) {
          previousFocusRef.current.focus();
        }
      });
    }
  }

  const resolvedFinalFocus = finalFocus ?? previousFocusRef;

  return (
    <div
      ref={setContainerEl}
      data-inspector-shell="true"
      data-inspector-mode={effectiveMode}
      className={cx(styles.shell, className)}
    >
      <div data-inspector-content="true" className={styles.content}>
        {children}
      </div>

      {!modal && requestedMode === 'auto-hide' && !open && edgeRevealEnabled && (
        <button
          type="button"
          data-inspector-edge="true"
          aria-label={`展开${title}信息栏`}
          onClick={revealPanel}
          className={styles.edgeTrigger}
          onMouseEnter={handleEdgeMouseEnter}
          onMouseLeave={clearRevealTimer}
        />
      )}

      <BaseDialog.Root
        open={open}
        onOpenChange={(nextOpen) => handleDialogOpenChange(nextOpen)}
        modal={modal}
        disablePointerDismissal={isResizing || (!modal && effectiveMode === 'docked')}
      >
        {containerEl && (
          <BaseDialog.Portal container={containerEl}>
            {modal && <BaseDialog.Backdrop className={styles.backdrop} />}
            <BaseDialog.Popup
              ref={setPanelEl}
              initialFocus={modal ? undefined : false}
              finalFocus={resolvedFinalFocus}
              data-inspector-panel="true"
              data-inspector-effective-mode={effectiveMode}
              style={{ width: `${clampedWidth}px` }}
              className={cx(
                styles.panel,
                effectiveMode === 'docked' ? styles.docked : styles.overlay,
                panelClassName,
              )}
              onMouseEnter={handlePanelMouseEnter}
              onMouseLeave={handlePanelMouseLeave}
              onFocusCapture={clearHideTimer}
            >
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="调整信息栏宽度"
                aria-valuemin={minWidth}
                aria-valuemax={effectiveMaxWidth}
                aria-valuenow={clampedWidth}
                tabIndex={0}
                className={cx(styles.resizer, isResizing && styles.resizerActive)}
                onMouseDown={handleResizerMouseDown}
                onDoubleClick={() => commitWidth(defaultWidth)}
                onKeyDown={handleResizerKeyDown}
              />

              <div className={styles.header}>
                <div className={styles.heading}>
                  <BaseDialog.Title className={styles.title}>{title}</BaseDialog.Title>
                  {description && (
                    <BaseDialog.Description className={styles.description}>
                      {description}
                    </BaseDialog.Description>
                  )}
                </div>

                <div className={styles.headerActions}>
                  {!modal && (
                    <button
                      type="button"
                      className={styles.pinButton}
                      disabled={narrowLocked}
                      aria-pressed={!narrowLocked && requestedMode === 'pinned'}
                      title={
                        narrowLocked
                          ? '内容区不足 700px 时仅以浮层显示'
                          : requestedMode === 'pinned'
                            ? '切换为自动隐藏'
                            : '固定到内容右侧'
                      }
                      onClick={(event) => {
                        // 鼠标点击图钉不应锁住焦点，键盘操作仍保留焦点。
                        if (event.detail > 0) event.currentTarget.blur();
                        updateMode(requestedMode === 'pinned' ? 'auto-hide' : 'pinned');
                      }}
                    >
                      {narrowLocked
                        ? (autoHideTarget ? '自动隐藏' : '仅浮层')
                        : requestedMode === 'pinned'
                          ? '已固定'
                          : '固定'}
                    </button>
                  )}
                  <BaseDialog.Close className={styles.closeButton} aria-label={closeLabel}>
                    <IconClose size={16} />
                  </BaseDialog.Close>
                </div>
              </div>

              <div className={styles.body}>{panelContent}</div>
              {panelFooter && <div className={styles.footer}>{panelFooter}</div>}
            </BaseDialog.Popup>
          </BaseDialog.Portal>
        )}
      </BaseDialog.Root>
    </div>
  );
}
