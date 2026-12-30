// 弹窗部件：基于 Base UI Dialog，支持焦点约束、Esc 关闭并在关闭后自动把焦点退回触发元素。
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { cx } from './cx';
import { IconClose } from './icons';
import styles from './Dialog.module.css';

export type DialogSize = 'sm' | 'md' | 'lg';

export interface DialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: ReactElement;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  size?: DialogSize;
  closeLabel?: string;
  finalFocus?: boolean | RefObject<HTMLElement | null>;
  className?: string;
}

export interface DialogCloseProps {
  render: ReactElement;
}

/** 弹窗内部关闭触发器：包装自定义按钮以在点击时关闭当前弹窗。 */
export function DialogClose({ render }: DialogCloseProps): ReactElement {
  return <BaseDialog.Close render={render} />;
}

/** 渲染模态弹窗。传入 trigger 时会直接绑定到该按钮而不产生嵌套按钮，关闭后自动还原焦点。 */
export function Dialog({
  open,
  defaultOpen,
  onOpenChange,
  trigger,
  title,
  description,
  children,
  footer,
  size = 'md',
  closeLabel = '关闭弹窗',
  finalFocus,
  className,
}: DialogProps): ReactElement {
  return (
    <BaseDialog.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange ? (nextOpen) => onOpenChange(nextOpen) : undefined}
    >
      {trigger && <BaseDialog.Trigger render={trigger} />}
      <BaseDialog.Portal className={styles.portal}>
        <BaseDialog.Backdrop className={styles.backdrop} />
        <BaseDialog.Popup
          finalFocus={finalFocus}
          className={cx(styles.popup, styles[size], className)}
        >
          <div className={styles.header}>
            <div className={styles.heading}>
              <BaseDialog.Title className={styles.title}>{title}</BaseDialog.Title>
              {description && (
                <BaseDialog.Description className={styles.description}>
                  {description}
                </BaseDialog.Description>
              )}
            </div>
            <BaseDialog.Close className={styles.closeButton} aria-label={closeLabel}>
              <IconClose size={16} />
            </BaseDialog.Close>
          </div>
          <div className={styles.body}>{children}</div>
          {footer && <div className={styles.footer}>{footer}</div>}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
