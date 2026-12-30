// 类型图空白画布右键新建菜单与交互 Hook：供有图画布与空图画布共用，统一文案、权限门控、边界裁剪与键盘可达性。
import {
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { GData, GObject } from '../../../shared/ui';
import type { PositionedGraphItem } from '../hooks/useTypeGraph';
import type { CanvasBoundsRect } from '../model/graphModel';
import { clampContextMenuPosition } from '../model/nodePlacement';
import styles from '../TypeGraphPage.module.css';

export type CanvasCreateObjectMode = 'from-table' | 'manual';

/** 顶栏菜单与画布空白区右键菜单共用文案，与对象类型页保持一致。 */
export const TYPE_GRAPH_CREATE_MENU_LABELS = {
  fromTable: '从数据表创建',
  manual: '先定义对象',
} as const;

const CONTEXT_MENU_WIDTH = 172;
const CONTEXT_MENU_HEIGHT = 82;
const CONTEXT_MENU_BLOCKED_SELECTOR =
  '.react-flow__node, .react-flow__edge, .react-flow__edge-textwrapper, .react-flow__edgelabel-renderer, button, input, textarea, select, a, [role="menu"], [role="listbox"], [role="dialog"]';

export interface CanvasCreateMenuState {
  readonly left: number;
  readonly top: number;
  readonly worldPos: PositionedGraphItem;
  readonly viewportBounds: CanvasBoundsRect | null;
}

export interface UseCanvasCreateMenuOptions {
  readonly enabled: boolean;
  readonly scopeKey: string;
  readonly dismissKey?: unknown;
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly rightOccludedWidth?: number;
  readonly resolveWorldPoint: (
    clientX: number,
    clientY: number,
    containerRect: DOMRect,
  ) => PositionedGraphItem;
  readonly resolveViewportBounds: (containerRect: DOMRect) => CanvasBoundsRect | null;
  readonly onSelect: (
    mode: CanvasCreateObjectMode,
    worldPos: PositionedGraphItem,
    viewportBounds: CanvasBoundsRect | null,
  ) => void;
  readonly onBeforeOpen?: () => void;
}

export interface UseCanvasCreateMenuResult {
  readonly menuState: CanvasCreateMenuState | null;
  readonly openFromContextMenuEvent: (event: globalThis.MouseEvent | ReactMouseEvent) => void;
  readonly closeMenu: () => void;
  readonly selectMode: (mode: CanvasCreateObjectMode) => void;
}

/** 统一管理空白画布右键菜单的开关、不劫持非空白控件、边界避让以及作用域/失权自动清理。 */
export function useCanvasCreateMenu({
  enabled,
  scopeKey,
  dismissKey,
  containerRef,
  rightOccludedWidth = 0,
  resolveWorldPoint,
  resolveViewportBounds,
  onSelect,
  onBeforeOpen,
}: UseCanvasCreateMenuOptions): UseCanvasCreateMenuResult {
  const [menuState, setMenuState] = useState<CanvasCreateMenuState | null>(null);

  const closeMenu = useCallback(() => {
    setMenuState(null);
  }, []);

  // 作用域变化、失权或关联浮层状态变化时立即清除残留菜单
  useEffect(() => {
    setMenuState(null);
  }, [enabled, scopeKey, dismissKey]);

  const openFromContextMenuEvent = useCallback(
    (event: globalThis.MouseEvent | ReactMouseEvent) => {
      if (!enabled) {
        return;
      }
      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      if (targetEl && targetEl.closest(CONTEXT_MENU_BLOCKED_SELECTOR)) {
        return;
      }
      const containerRect = containerRef.current?.getBoundingClientRect();
      if (!containerRect) {
        return;
      }

      event.preventDefault();
      onBeforeOpen?.();

      const worldPos = resolveWorldPoint(event.clientX, event.clientY, containerRect);
      const clamped = clampContextMenuPosition({
        pointerX: event.clientX - containerRect.left,
        pointerY: event.clientY - containerRect.top,
        containerWidth: containerRect.width,
        containerHeight: containerRect.height,
        menuWidth: CONTEXT_MENU_WIDTH,
        menuHeight: CONTEXT_MENU_HEIGHT,
        rightOccludedWidth,
      });

      setMenuState({
        left: clamped.x,
        top: clamped.y,
        worldPos,
        viewportBounds: resolveViewportBounds(containerRect),
      });
    },
    [
      enabled,
      containerRef,
      onBeforeOpen,
      resolveWorldPoint,
      rightOccludedWidth,
      resolveViewportBounds,
    ],
  );

  const selectMode = useCallback(
    (mode: CanvasCreateObjectMode) => {
      if (!menuState || !enabled) {
        return;
      }
      const target = menuState;
      setMenuState(null);
      onSelect(mode, target.worldPos, target.viewportBounds);
    },
    [enabled, menuState, onSelect],
  );

  return {
    menuState,
    openFromContextMenuEvent,
    closeMenu,
    selectMode,
  };
}

export interface CanvasCreateMenuProps {
  readonly menuState: CanvasCreateMenuState | null;
  readonly visible: boolean;
  readonly onSelect: (mode: CanvasCreateObjectMode) => void;
  readonly onClose: () => void;
}

/** 渲染空白画布右键紧凑两项菜单，支持键盘方向键/Home/End/Esc 与外部点击/窗口变化自动关闭。 */
export function CanvasCreateMenu({
  menuState,
  visible,
  onSelect,
  onClose,
}: CanvasCreateMenuProps): ReactElement | null {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isOpen = Boolean(menuState && visible);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      itemRefs.current[0]?.focus();
    });
    const handlePointerDown = (event: PointerEvent): void => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        menuRef.current.contains(event.target)
      ) {
        return;
      }
      onClose();
    };
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    const handleDismiss = (): void => {
      onClose();
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleWindowKeyDown);
    window.addEventListener('resize', handleDismiss);
    window.addEventListener('blur', handleDismiss);
    return () => {
      window.cancelAnimationFrame(frameId);
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleWindowKeyDown);
      window.removeEventListener('resize', handleDismiss);
      window.removeEventListener('blur', handleDismiss);
    };
  }, [isOpen, onClose]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const items = itemRefs.current.filter(
        (item): item is HTMLButtonElement => item !== null,
      );
      if (items.length === 0) {
        return;
      }
      const activeIndex = items.findIndex((item) => item === document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        items[(activeIndex + 1 + items.length) % items.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        items[(activeIndex - 1 + items.length) % items.length]?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        items[items.length - 1]?.focus();
      } else if (event.key === 'Tab') {
        onClose();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    },
    [onClose],
  );

  if (!menuState || !visible) {
    return null;
  }

  return (
    <div
      ref={menuRef}
      className={styles.canvasContextMenu}
      style={{ left: `${menuState.left}px`, top: `${menuState.top}px` }}
      role="menu"
      aria-label="新建对象类型"
      data-testid="type-graph-canvas-context-menu"
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        ref={(el) => {
          itemRefs.current[0] = el;
        }}
        type="button"
        role="menuitem"
        className={styles.canvasContextMenuItem}
        data-testid="type-graph-context-create-table"
        onClick={() => onSelect('from-table')}
      >
        <GData size={15} className={styles.canvasContextMenuIcon} />
        <span>{TYPE_GRAPH_CREATE_MENU_LABELS.fromTable}</span>
      </button>
      <button
        ref={(el) => {
          itemRefs.current[1] = el;
        }}
        type="button"
        role="menuitem"
        className={styles.canvasContextMenuItem}
        data-testid="type-graph-context-create-manual"
        onClick={() => onSelect('manual')}
      >
        <GObject size={15} className={styles.canvasContextMenuIcon} />
        <span>{TYPE_GRAPH_CREATE_MENU_LABELS.manual}</span>
      </button>
    </div>
  );
}
