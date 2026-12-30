// 空状态部件：遵循“一句说明加一个动作”的克制结构，避免冗余解释。
import type { ReactElement, ReactNode } from 'react';
import { cx } from './cx';
import type { IconComponent } from './icons';
import styles from './EmptyState.module.css';

export interface EmptyStateProps {
  message: string;
  icon?: IconComponent;
  action?: ReactNode;
  className?: string;
}

/** 渲染无数据时的空白占位状态。仅接受一句简洁说明与至多一个可执行动作节点。 */
export function EmptyState({ message, icon: Icon, action, className }: EmptyStateProps): ReactElement {
  return (
    <div className={cx(styles.root, className)}>
      {Icon && (
        <span className={styles.iconBox}>
          <Icon size={20} />
        </span>
      )}
      <p className={styles.message}>{message}</p>
      {action && <div className={styles.action}>{action}</div>}
    </div>
  );
}
