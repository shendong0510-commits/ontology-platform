// 单行与多行文本输入部件：自动关联标签、辅助说明和错误提示的可访问属性。
import { type ComponentPropsWithRef, type ReactElement, useId } from 'react';
import { cx } from './cx';
import type { IconComponent } from './icons';
import styles from './Input.module.css';

export interface InputProps extends Omit<ComponentPropsWithRef<'input'>, 'size'> {
  label?: string;
  hint?: string;
  error?: string;
  size?: 'sm' | 'md';
  leadingIcon?: IconComponent;
  monospace?: boolean;
  wrapperClassName?: string;
}

export interface TextareaProps extends ComponentPropsWithRef<'textarea'> {
  label?: string;
  hint?: string;
  error?: string;
  monospace?: boolean;
  wrapperClassName?: string;
}

/** 渲染带可选标签、图标与校验提示的单行文本输入框。 */
export function Input({
  label,
  hint,
  error,
  size = 'md',
  leadingIcon: LeadingIcon,
  monospace = false,
  id,
  className,
  wrapperClassName,
  'aria-describedby': ariaDescribedBy,
  ...rest
}: InputProps): ReactElement {
  const autoId = useId();
  const inputId = id ?? autoId;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = cx(ariaDescribedBy, hintId, errorId) || undefined;

  return (
    <div className={cx(styles.field, wrapperClassName)}>
      {label && (
        <label htmlFor={inputId} className={styles.label}>
          {label}
        </label>
      )}
      <div className={styles.controlWrap}>
        {LeadingIcon && <LeadingIcon size={16} className={styles.leadingIcon} />}
        <input
          id={inputId}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
          className={cx(
            styles.input,
            size === 'sm' && styles.sm,
            Boolean(LeadingIcon) && styles.withLeadingIcon,
            monospace && styles.mono,
            Boolean(error) && styles.invalid,
            className,
          )}
          {...rest}
        />
      </div>
      {hint && !error && (
        <span id={hintId} className={styles.hint}>
          {hint}
        </span>
      )}
      {error && (
        <span id={errorId} role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </div>
  );
}

/** 渲染带可选标签与校验提示的多行文本输入框。 */
export function Textarea({
  label,
  hint,
  error,
  monospace = false,
  id,
  className,
  wrapperClassName,
  'aria-describedby': ariaDescribedBy,
  ...rest
}: TextareaProps): ReactElement {
  const autoId = useId();
  const inputId = id ?? autoId;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = cx(ariaDescribedBy, hintId, errorId) || undefined;

  return (
    <div className={cx(styles.field, wrapperClassName)}>
      {label && (
        <label htmlFor={inputId} className={styles.label}>
          {label}
        </label>
      )}
      <textarea
        id={inputId}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className={cx(
          styles.textarea,
          monospace && styles.mono,
          Boolean(error) && styles.invalid,
          className,
        )}
        {...rest}
      />
      {hint && !error && (
        <span id={hintId} className={styles.hint}>
          {hint}
        </span>
      )}
      {error && (
        <span id={errorId} role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </div>
  );
}
