// 下拉选择部件：基于 Base UI Select，提供键盘导航、视口边界避让与受控/非受控值管理。
import { Select as BaseSelect } from '@base-ui/react/select';
import { type ReactElement, type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
import { cx } from './cx';
import { IconCheck, IconChevronDown } from './icons';
import styles from './Select.module.css';

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  leading?: ReactNode;
  disabled?: boolean;
}

export interface SelectProps<T extends string = string> {
  options: readonly SelectOption<T>[];
  value?: T | null;
  defaultValue?: T | null;
  onValueChange?: (value: T | null) => void;
  placeholder?: string;
  label?: string;
  error?: string;
  disabled?: boolean;
  required?: boolean;
  size?: 'sm' | 'md';
  id?: string;
  name?: string;
  'aria-label'?: string;
  className?: string;
}

/** 渲染单选下拉列表。未传 value 时使用内部状态维护选中项，保证触发器文案与弹层同步。 */
export function Select<T extends string = string>({
  options,
  value,
  defaultValue = null,
  onValueChange,
  placeholder = '请选择',
  label,
  error,
  disabled = false,
  required,
  size = 'md',
  id,
  name,
  'aria-label': ariaLabel,
  className,
}: SelectProps<T>): ReactElement {
  const autoId = useId();
  const triggerId = id ?? autoId;
  const labelId = label ? `${triggerId}-label` : undefined;
  const errorId = error ? `${triggerId}-error` : undefined;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [internalValue, setInternalValue] = useState<T | null>(defaultValue);
  const [inDialog, setInDialog] = useState(false);

  useLayoutEffect(() => {
    const insideDialog = Boolean(
      triggerRef.current?.closest('[role="dialog"], [role="alertdialog"]'),
    );
    setInDialog((prev) => (prev === insideDialog ? prev : insideDialog));
  }, []);

  const isControlled = value !== undefined;
  const currentValue = isControlled ? value : internalValue;
  const selectedOption = options.find((option) => option.value === currentValue) ?? null;

  function handleValueChange(nextValue: T | null): void {
    if (!isControlled) {
      setInternalValue(nextValue);
    }
    onValueChange?.(nextValue);
  }

  return (
    <div className={cx(styles.field, className)}>
      {label && (
        <span
          id={labelId}
          className={styles.label}
          onClick={() => {
            triggerRef.current?.focus();
          }}
        >
          {label}
        </span>
      )}

      <BaseSelect.Root
        value={currentValue}
        onValueChange={handleValueChange}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            const insideDialog = Boolean(
              triggerRef.current?.closest('[role="dialog"], [role="alertdialog"]'),
            );
            setInDialog((prev) => (prev === insideDialog ? prev : insideDialog));
          }
        }}
        disabled={disabled}
        name={name}
        required={required}
      >
        <BaseSelect.Trigger
          ref={triggerRef}
          id={triggerId}
          aria-label={label ? undefined : ariaLabel}
          aria-labelledby={labelId}
          aria-invalid={error ? true : undefined}
          aria-describedby={errorId}
          className={cx(
            styles.trigger,
            size === 'sm' && styles.sm,
            Boolean(error) && styles.invalid,
          )}
        >
          {selectedOption?.leading ? (
            <span
              data-select-value-group=""
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 'var(--select-leading-gap, var(--ui-space-2))',
                minWidth: 0,
              }}
            >
              {selectedOption.leading}
              <BaseSelect.Value data-select-value="" className={styles.value}>
                {selectedOption.label}
              </BaseSelect.Value>
            </span>
          ) : (
            <BaseSelect.Value className={cx(styles.value, !selectedOption && styles.placeholder)}>
              {selectedOption ? selectedOption.label : placeholder}
            </BaseSelect.Value>
          )}
          <BaseSelect.Icon className={styles.icon}>
            <IconChevronDown size={15} />
          </BaseSelect.Icon>
        </BaseSelect.Trigger>

        <BaseSelect.Portal>
          <BaseSelect.Positioner
            side="bottom"
            align="start"
            sideOffset={4}
            alignItemWithTrigger={false}
            collisionPadding={8}
            className={cx(styles.positioner, inDialog && styles.positionerInDialog)}
          >
            <BaseSelect.Popup className={styles.popup}>
              <BaseSelect.List className={styles.list}>
                {options.map((option) => (
                  <BaseSelect.Item
                    key={option.value}
                    value={option.value}
                    label={option.label}
                    disabled={option.disabled}
                    className={styles.item}
                  >
                    <span className={styles.indicatorSlot}>
                      <BaseSelect.ItemIndicator>
                        <IconCheck size={14} />
                      </BaseSelect.ItemIndicator>
                    </span>
                    {option.leading && (
                      <span
                        data-select-leading=""
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          minHeight: 18,
                          flexShrink: 0,
                        }}
                      >
                        {option.leading}
                      </span>
                    )}
                    <span className={styles.itemBody}>
                      <BaseSelect.ItemText className={styles.itemText}>
                        {option.label}
                      </BaseSelect.ItemText>
                      {option.description && (
                        <span className={styles.itemDesc}>{option.description}</span>
                      )}
                    </span>
                  </BaseSelect.Item>
                ))}
              </BaseSelect.List>
            </BaseSelect.Popup>
          </BaseSelect.Positioner>
        </BaseSelect.Portal>
      </BaseSelect.Root>

      {error && (
        <span id={errorId} role="alert" className={styles.error}>
          {error}
        </span>
      )}
    </div>
  );
}
