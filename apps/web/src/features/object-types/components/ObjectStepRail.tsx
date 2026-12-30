// 两种对象创建方式共用步骤栏。是否可跳转由各自的流程决定。
import type { ReactElement, ReactNode } from 'react';
import { cx, IconCheck } from '../../../shared/ui';
import styles from './ObjectStepRail.module.css';

export function ObjectStepRail<T extends string>({
  label, steps, current, onSelect, isDisabled, isComplete, children,
}: {
  label: string;
  steps: readonly { id: T; label: string }[];
  current: T | null;
  onSelect: (id: T) => void;
  isDisabled?: (id: T) => boolean;
  isComplete: (id: T) => boolean;
  children?: ReactNode;
}): ReactElement {
  return (
    <nav className={styles.wizardSidebar} aria-label={label}>
      {steps.map((item, index) => {
        const active = item.id === current;
        const done = !active && isComplete(item.id);
        return (
          <button
            key={item.id}
            type="button"
            disabled={isDisabled?.(item.id)}
            aria-current={active ? 'step' : undefined}
            className={cx(
              styles.wizardStep,
              active && styles.wizardStepOn,
              done && styles.wizardStepDone,
            )}
            onClick={() => onSelect(item.id)}
          >
            <span className={styles.wizardStepNum} aria-hidden="true">
              {done ? <IconCheck size={12} /> : index + 1}
            </span>
            <span className={styles.wizardStepLabel}>{item.label}</span>
          </button>
        );
      })}
      {children}
    </nav>
  );
}
