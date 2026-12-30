// 菜单部件：基于 Base UI Menu，使用 Portal 与定位器避免被裁切，并支持键盘上下选择与 Esc 退出。
import { Menu as BaseMenu } from '@base-ui/react/menu';
import type { ReactElement, ReactNode } from 'react';
import { cx } from './cx';
import type { IconComponent } from './icons';
import styles from './Menu.module.css';

export type OverlaySide = 'top' | 'bottom' | 'left' | 'right';
export type OverlayAlign = 'start' | 'center' | 'end';

export interface MenuItemEntry {
  kind?: 'item';
  id: string;
  label: string;
  icon?: IconComponent;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface MenuSeparatorEntry {
  kind: 'separator';
  id: string;
}

export interface MenuGroupEntry {
  kind: 'group';
  id: string;
  label: string;
  items: readonly MenuItemEntry[];
}

export type MenuEntry = MenuItemEntry | MenuSeparatorEntry | MenuGroupEntry;

export interface MenuProps {
  trigger: ReactElement;
  items: readonly MenuEntry[];
  header?: ReactNode;
  side?: OverlaySide;
  align?: OverlayAlign;
  sideOffset?: number;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

/** 渲染单个菜单动作项，统一处理图标、快捷键与危险态样式。 */
function renderMenuItem(entry: MenuItemEntry): ReactElement {
  const Icon = entry.icon;
  return (
    <BaseMenu.Item
      key={entry.id}
      disabled={entry.disabled}
      onClick={entry.onSelect}
      className={cx(styles.item, entry.danger && styles.danger)}
    >
      {Icon && <Icon size={15} className={styles.icon} />}
      <span className={styles.label}>{entry.label}</span>
      {entry.shortcut && <kbd className={styles.shortcut}>{entry.shortcut}</kbd>}
    </BaseMenu.Item>
  );
}

/** 渲染上下文与操作菜单。浮层经 Portal 挂至文档根部，在收起侧栏等溢出裁切容器内仍可完整展示。 */
export function Menu({
  trigger,
  items,
  header,
  side = 'bottom',
  align = 'end',
  sideOffset = 6,
  open,
  defaultOpen,
  onOpenChange,
  className,
}: MenuProps): ReactElement {
  return (
    <BaseMenu.Root
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange ? (nextOpen) => onOpenChange(nextOpen) : undefined}
    >
      <BaseMenu.Trigger render={trigger} />
      <BaseMenu.Portal>
        <BaseMenu.Positioner
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={8}
          className={styles.positioner}
        >
          <BaseMenu.Popup className={cx(styles.popup, className)}>
            {header && <div className={styles.header}>{header}</div>}
            {items.map((entry) => {
              if (entry.kind === 'separator') {
                return <BaseMenu.Separator key={entry.id} className={styles.separator} />;
              }
              if (entry.kind === 'group') {
                return (
                  <BaseMenu.Group key={entry.id}>
                    <BaseMenu.GroupLabel className={styles.groupLabel}>
                      {entry.label}
                    </BaseMenu.GroupLabel>
                    {entry.items.map(renderMenuItem)}
                  </BaseMenu.Group>
                );
              }
              return renderMenuItem(entry);
            })}
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}
