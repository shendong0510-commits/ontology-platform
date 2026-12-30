// 检查清单部件：列出阻断、警告与提示项及其位置，支持筛选、键盘浏览与跳转定位到对应步骤或抽屉字段。
import { type KeyboardEvent, type ReactElement, useRef, useState } from 'react';
import { cx } from './cx';
import { EmptyState } from './EmptyState';
import type { FieldLocator } from './focusTarget';
import { IconChevronRight } from './icons';
import { StatusDot, type StatusTone } from './StatusDot';
import styles from './Checklist.module.css';

export type ChecklistSeverity = 'blocking' | 'warning' | 'info';
export type ChecklistFilter = 'all' | ChecklistSeverity;

export interface ChecklistItem {
  id: string;
  severity: ChecklistSeverity;
  message: string;
  location: string;
  target?: FieldLocator;
  resolved?: boolean;
}

export interface ChecklistProps {
  items: readonly ChecklistItem[];
  onSelectItem?: (item: ChecklistItem) => void;
  activeItemId?: string | null;
  filterable?: boolean;
  defaultFilter?: ChecklistFilter;
  emptyMessage?: string;
  'aria-label'?: string;
  className?: string;
}

const SEVERITY_META: Record<ChecklistSeverity, { tone: StatusTone; label: string }> = {
  blocking: { tone: 'bad', label: '阻断' },
  warning: { tone: 'warn', label: '警告' },
  info: { tone: 'info', label: '提示' },
};

const FILTER_OPTIONS: ReadonlyArray<{ id: ChecklistFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'blocking', label: '阻断' },
  { id: 'warning', label: '警告' },
  { id: 'info', label: '提示' },
];

/** 按严重级别过滤检查项；filter 为 all 时原样返回。 */
export function filterChecklistItems(
  items: readonly ChecklistItem[],
  filter: ChecklistFilter,
): ChecklistItem[] {
  if (filter === 'all') {
    return [...items];
  }
  return items.filter((item) => item.severity === filter);
}

/** 渲染可筛选、可键盘浏览的检查清单；点击或回车定位项时交由调用方打开对应步骤或抽屉。 */
export function Checklist({
  items,
  onSelectItem,
  activeItemId = null,
  filterable = true,
  defaultFilter = 'all',
  emptyMessage = '当前没有待处理项。',
  'aria-label': ariaLabel = '检查清单',
  className,
}: ChecklistProps): ReactElement {
  const [filter, setFilter] = useState<ChecklistFilter>(defaultFilter);
  const listRef = useRef<HTMLUListElement | null>(null);
  const visibleItems = filterChecklistItems(items, filter);

  function countForFilter(targetFilter: ChecklistFilter): number {
    if (targetFilter === 'all') {
      return items.length;
    }
    return items.filter((item) => item.severity === targetFilter).length;
  }

  /** 支持使用上下方向键、Home 与 End 在清单项之间移动焦点。 */
  function handleListKeyDown(event: KeyboardEvent<HTMLUListElement>): void {
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-checklist-item]');
    if (!buttons || buttons.length === 0) {
      return;
    }

    const currentIndex = Array.from(buttons).findIndex((btn) => btn === document.activeElement);
    if (currentIndex < 0) {
      return;
    }

    let nextIndex = -1;
    if (event.key === 'ArrowDown') {
      nextIndex = Math.min(buttons.length - 1, currentIndex + 1);
    } else if (event.key === 'ArrowUp') {
      nextIndex = Math.max(0, currentIndex - 1);
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = buttons.length - 1;
    }

    if (nextIndex >= 0 && nextIndex !== currentIndex) {
      event.preventDefault();
      buttons[nextIndex]?.focus();
    }
  }

  return (
    <section aria-label={ariaLabel} className={cx(styles.root, className)}>
      {filterable && (
        <div className={styles.toolbar}>
          <div className={styles.filters} role="group" aria-label="按级别筛选检查项">
            {FILTER_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                aria-pressed={filter === option.id}
                className={styles.filterButton}
                onClick={() => setFilter(option.id)}
              >
                <span>{option.label}</span>
                <span className={styles.count}>{countForFilter(option.id)}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {visibleItems.length === 0 ? (
        <EmptyState message={emptyMessage} />
      ) : (
        <ul ref={listRef} className={styles.list} onKeyDown={handleListKeyDown}>
          {visibleItems.map((item) => {
            const meta = item.resolved
              ? { tone: 'ok' as const, label: '已处理' }
              : SEVERITY_META[item.severity];
            const interactive = Boolean(onSelectItem);
            const isActive = activeItemId === item.id;

            const inner = (
              <>
                <span className={styles.main}>
                  <span className={styles.statusCell}>
                    <StatusDot tone={meta.tone} label={meta.label} />
                  </span>
                  <span className={styles.content}>
                    <span className={styles.message}>{item.message}</span>
                    <span className={styles.location}>{item.location}</span>
                  </span>
                </span>
                {interactive && <IconChevronRight size={15} className={styles.arrow} />}
              </>
            );

            return (
              <li key={item.id} className={styles.row}>
                {interactive ? (
                  <button
                    type="button"
                    data-checklist-item={item.id}
                    aria-current={isActive ? 'true' : undefined}
                    className={cx(styles.itemButton, isActive && styles.active)}
                    onClick={() => onSelectItem?.(item)}
                  >
                    {inner}
                  </button>
                ) : (
                  <div className={cx(styles.itemStatic, isActive && styles.active)}>{inner}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
