// 页签部件：基于 Base UI Tabs，提供方向键切换、可选计数徽标与对应内容面板。
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import type { ReactElement, ReactNode } from 'react';
import { cx } from './cx';
import styles from './Tabs.module.css';

export interface TabItem {
  id: string;
  label: string;
  count?: number;
  disabled?: boolean;
  content?: ReactNode;
}

export interface TabsProps {
  items: readonly TabItem[];
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  'aria-label'?: string;
  className?: string;
}

/** 渲染水平页签组。若各项均未提供 content，可仅作筛选切换栏使用。 */
export function Tabs({
  items,
  value,
  defaultValue,
  onValueChange,
  'aria-label': ariaLabel,
  className,
}: TabsProps): ReactElement {
  const initialValue = value === undefined ? (defaultValue ?? items[0]?.id) : undefined;

  function handleValueChange(nextValue: unknown): void {
    if (typeof nextValue === 'string') {
      onValueChange?.(nextValue);
    }
  }

  return (
    <BaseTabs.Root
      value={value}
      defaultValue={initialValue}
      onValueChange={onValueChange ? handleValueChange : undefined}
      className={cx(styles.root, className)}
    >
      <BaseTabs.List activateOnFocus aria-label={ariaLabel} className={styles.list}>
        {items.map((item) => (
          <BaseTabs.Tab
            key={item.id}
            value={item.id}
            disabled={item.disabled}
            className={styles.tab}
          >
            <span>{item.label}</span>
            {item.count !== undefined && <span className={styles.count}>{item.count}</span>}
          </BaseTabs.Tab>
        ))}
      </BaseTabs.List>

      {items.map((item) =>
        item.content !== undefined ? (
          <BaseTabs.Panel key={item.id} value={item.id} className={styles.panel}>
            {item.content}
          </BaseTabs.Panel>
        ) : null,
      )}
    </BaseTabs.Root>
  );
}
