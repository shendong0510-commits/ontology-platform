// 危险操作确认弹窗：统一处理停用、取消管理员、解绑身份、移出分组和删除成员组等二次确认与错误反馈。
import type { ReactElement } from 'react';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconRefresh } from '../../shared/ui/icons';
import type { UiErrorInfo } from '../../shared/api/accessApi';
import styles from './MembersCommon.module.css';

export interface ConfirmActionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  confirmKind?: 'danger' | 'primary';
  loading?: boolean;
  error?: UiErrorInfo | null;
  onReload?: () => void;
  onConfirm: () => void;
}

/** 渲染带忙碌保护与 412 冲突重载按钮的危险操作确认弹窗。 */
export function ConfirmActionDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  confirmKind = 'danger',
  loading = false,
  error = null,
  onReload,
  onConfirm,
}: ConfirmActionDialogProps): ReactElement {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!loading) {
          onOpenChange(nextOpen);
        }
      }}
      title={title}
      size="sm"
      footer={
        <div className={styles.dialogFooter}>
          <Button
            kind="secondary"
            disabled={loading}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            kind={confirmKind}
            loading={loading}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </div>
      }
    >
      <div className={styles.formStack}>
        <p className={styles.sectionDescription}>{description}</p>
        {error && (
          <ErrorNotice
            message={error.message}
            requestId={error.requestId ?? undefined}
            action={
              error.isConflict && onReload ? (
                <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onReload}>
                  重新载入
                </Button>
              ) : undefined
            }
          />
        )}
      </div>
    </Dialog>
  );
}
