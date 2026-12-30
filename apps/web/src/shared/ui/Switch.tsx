// 开关部件：基于 Base UI Switch，提供键盘切换与标签绑定。
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { type ReactElement, useId } from 'react';
import { cx } from './cx';
import styles from './Switch.module.css';

export interface SwitchProps {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  name?: string;
  value?: string;
  id?: string;
  label?: string;
  description?: string;
  'aria-label'?: string;
  className?: string;
}

/** 渲染二态开关。提供 label 时整行可点击并自动关联可访问名称；无 label 时需传 aria-label。 */
export function Switch({
  checked,
  defaultChecked,
  onCheckedChange,
  disabled = false,
  readOnly,
  required,
  name,
  value,
  id,
  label,
  description,
  'aria-label': ariaLabel,
  className,
}: SwitchProps): ReactElement {
  const autoId = useId();
  const switchId = id ?? autoId;
  const labelId = label ? `${switchId}-label` : undefined;
  const descriptionId = label && description ? `${switchId}-desc` : undefined;

  const control = (
    <BaseSwitch.Root
      id={switchId}
      checked={checked}
      defaultChecked={defaultChecked}
      onCheckedChange={onCheckedChange ? (next) => onCheckedChange(next) : undefined}
      disabled={disabled}
      readOnly={readOnly}
      required={required}
      name={name}
      value={value}
      aria-label={label ? undefined : ariaLabel}
      aria-labelledby={labelId}
      aria-describedby={descriptionId}
      className={cx(styles.root, !label && className)}
    >
      <BaseSwitch.Thumb className={styles.thumb} />
    </BaseSwitch.Root>
  );

  if (!label) {
    return control;
  }

  return (
    <label className={cx(styles.wrapper, disabled && styles.wrapperDisabled, className)}>
      {control}
      <span className={styles.text}>
        <span id={labelId} className={styles.label}>
          {label}
        </span>
        {description && (
          <span id={descriptionId} className={styles.description}>
            {description}
          </span>
        )}
      </span>
    </label>
  );
}
