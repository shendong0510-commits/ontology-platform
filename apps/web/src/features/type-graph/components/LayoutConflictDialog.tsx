// 类型图布局 412 同卡冲突确认弹窗：并列对比最新位置与我的位置，以采用最新为主操作，覆盖需显式确认。
import type { ReactElement } from 'react';
import { Button, Dialog } from '../../../shared/ui';
import type { LayoutConflictPromptState } from '../hooks/useLayoutSave';
import styles from '../TypeGraphPage.module.css';

export interface LayoutConflictDialogProps {
  readonly conflictState: LayoutConflictPromptState | null;
  readonly saving: boolean;
  readonly onKeepLocal: () => void;
  readonly onUseLatest: () => void;
  readonly onClose: () => void;
}

/** 同卡位置冲突时列出受影响卡片，对比最新与我的坐标；关闭弹窗不推进版本基线。 */
export function LayoutConflictDialog({
  conflictState,
  saving,
  onKeepLocal,
  onUseLatest,
  onClose,
}: LayoutConflictDialogProps): ReactElement {
  const conflicts = conflictState?.conflicts ?? [];

  return (
    <Dialog
      open={Boolean(conflictState)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) {
          onClose();
        }
      }}
      title="有人也移动了这些卡片"
      description="以下卡片同时有他人更新。覆盖会替换这些卡片的最新位置。"
      size="sm"
      closeLabel="关闭冲突确认"
      footer={
        <div className={styles.conflictFooter}>
          <Button
            size="sm"
            kind="secondary"
            disabled={saving}
            data-testid="type-graph-conflict-keep-local"
            onClick={onKeepLocal}
          >
            {saving ? '保存中…' : '用我的位置覆盖并保存'}
          </Button>
          <Button
            size="sm"
            kind="primary"
            disabled={saving}
            data-testid="type-graph-conflict-use-latest"
            onClick={onUseLatest}
          >
            采用最新位置
          </Button>
        </div>
      }
    >
      <ul className={styles.conflictList} data-testid="type-graph-conflict-list">
        {conflicts.map((item) => (
          <li key={item.id} className={styles.conflictItem}>
            <span className={styles.conflictCardName}>{item.name}</span>
            <div className={styles.conflictCompareGrid}>
              <div className={styles.conflictSideBox}>
                <span className={styles.conflictSideLabel}>最新位置</span>
                <span className={styles.conflictCoords}>
                  ({item.serverPos.x}, {item.serverPos.y})
                </span>
              </div>
              <div className={styles.conflictSideBox}>
                <span className={styles.conflictSideLabel}>我的位置</span>
                <span className={styles.conflictCoords}>
                  ({item.localPos.x}, {item.localPos.y})
                </span>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
