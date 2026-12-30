// 弹层部件：基于 Base UI Popover，提供锚定浮层、视口避让与 Esc 关闭回焦。
import { Popover as BasePopover } from '@base-ui/react/popover';
import type { ReactElement, ReactNode } from 'react';
import { cx } from './cx';
import { IconClose } from './icons';
import type { OverlayAlign, OverlaySide } from './Menu';
import styles from './Popover.module.css';

export interface PopoverProps {
  trigger: ReactElement;
  title?: string;
  description?: string;
  children: ReactNode;
  side?: OverlaySide;
  align?: OverlayAlign;
  sideOffset?: number;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  showClose?: boolean;
  closeLabel?: string;
  className?: string;
}

/** 渲染附着在触发元素旁的非模态弹层，支持外部点击与 Esc 关闭并恢复焦点。 */
export function Popover({
  trigger,
  title,
  description,
  children,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  open,
  defaultOpen,
  onOpenChange,
  showClose = false,
  closeLabel = '关闭弹层',
  className,
}: PopoverProps): ReactElement {
  const hasHeader = Boolean(title || description || showClose);

  return (
    <BasePopover.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange ? (nextOpen) => onOpenChange(nextOpen) : undefined}
    >
      <BasePopover.Trigger render={trigger} />
      <BasePopover.Portal>
        <BasePopover.Positioner
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={8}
          className={styles.positioner}
        >
          <BasePopover.Popup className={cx(styles.popup, className)}>
            {hasHeader && (
              <div className={styles.header}>
                <div className={styles.heading}>
                  {title && <BasePopover.Title className={styles.title}>{title}</BasePopover.Title>}
                  {description && (
                    <BasePopover.Description className={styles.description}>
                      {description}
                    </BasePopover.Description>
                  )}
                </div>
                {showClose && (
                  <BasePopover.Close className={styles.closeButton} aria-label={closeLabel}>
                    <IconClose size={14} />
                  </BasePopover.Close>
                )}
              </div>
            )}
            <div className={styles.body}>{children}</div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
