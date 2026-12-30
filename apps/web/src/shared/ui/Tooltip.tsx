// 文字提示部件：基于 Base UI Tooltip，悬停或键盘聚焦触发元素时呈现简短说明。
import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import type { ReactElement, ReactNode } from 'react';
import { cx } from './cx';
import type { OverlayAlign, OverlaySide } from './Menu';
import styles from './Tooltip.module.css';

export interface TooltipProviderProps {
  children: ReactNode;
  delay?: number;
  closeDelay?: number;
}

export interface TooltipProps {
  content: ReactNode;
  children: ReactElement;
  side?: OverlaySide;
  align?: OverlayAlign;
  sideOffset?: number;
  delay?: number;
  disabled?: boolean;
  className?: string;
}

/** 共享一组提示的延迟时机，建议包裹在应用或页面外层。 */
export function TooltipProvider({
  children,
  delay = 250,
  closeDelay = 0,
}: TooltipProviderProps): ReactElement {
  return (
    <BaseTooltip.Provider delay={delay} closeDelay={closeDelay}>
      {children}
    </BaseTooltip.Provider>
  );
}

/** 渲染锚定提示浮层。children 需为可接受 ref 与事件属性的可聚焦元素（如 Button）。 */
export function Tooltip({
  content,
  children,
  side = 'top',
  align = 'center',
  sideOffset = 6,
  delay,
  disabled = false,
  className,
}: TooltipProps): ReactElement {
  const tooltipNode = (
    <BaseTooltip.Root disabled={disabled}>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={8}
          className={styles.positioner}
        >
          <BaseTooltip.Popup role="tooltip" className={cx(styles.popup, className)}>
            {content}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );

  if (delay !== undefined) {
    return <BaseTooltip.Provider delay={delay}>{tooltipNode}</BaseTooltip.Provider>;
  }

  return tooltipNode;
}
