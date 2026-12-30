// 对象详情抽屉中的行动入口按钮行：位于属性区块之前，仅展示当前成员可提交的已发布行动。
import type { ReactElement } from 'react';
import type { ActionDescription } from '../api/actionExecution';
import { Button } from '../ui';
import styles from './ActionExecuteDialog.module.css';

export interface ActionTriggerBarProps {
  readonly actions: readonly ActionDescription[];
  readonly onTrigger: (action: ActionDescription) => void;
}

/** 渲染对象详情抽屉顶部的紧凑行动触发按钮行；无可用行动时不占空间。 */
export function ActionTriggerBar({
  actions,
  onTrigger,
}: ActionTriggerBarProps): ReactElement | null {
  if (actions.length === 0) {
    return null;
  }

  return (
    <div className={styles.actionBar} role="group" aria-label="可执行行动" data-testid="object-action-bar">
      {actions.map((item) => (
        <Button
          key={item.definition.id}
          kind="secondary"
          size="sm"
          data-testid={`object-action-trigger-${item.definition.id}`}
          onClick={() => onTrigger(item)}
        >
          {item.definition.name}
        </Button>
      ))}
    </div>
  );
}
