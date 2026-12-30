// 通用按钮部件：提供主操作、次操作、幽灵与危险四种样式及纯图标尺寸。
import type { ComponentPropsWithRef, ReactElement } from 'react';
import { cx } from './cx';
import type { IconComponent } from './icons';
import styles from './Button.module.css';

export type ButtonKind = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends ComponentPropsWithRef<'button'> {
  kind?: ButtonKind;
  size?: ButtonSize;
  icon?: IconComponent;
  iconPosition?: 'start' | 'end';
  loading?: boolean;
}

/** 渲染单色克制风格的按钮。默认 type 为 button，避免表单内误触发提交；透传 ref 供浮层触发器复用。 */
export function Button({
  kind = 'secondary',
  size = 'md',
  icon: Icon,
  iconPosition = 'start',
  loading = false,
  type = 'button',
  disabled,
  className,
  children,
  ...rest
}: ButtonProps): ReactElement {
  const iconSize = size === 'sm' ? 15 : 16;
  const iconOnly = !children && Boolean(Icon);
  const iconNode = Icon ? <Icon size={iconSize} className={styles.icon} /> : null;

  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        styles.button,
        styles[kind],
        size === 'sm' && styles.sm,
        iconOnly && styles.iconOnly,
        className,
      )}
      {...rest}
    >
      {iconPosition === 'start' && iconNode}
      {children}
      {iconPosition === 'end' && iconNode}
    </button>
  );
}
