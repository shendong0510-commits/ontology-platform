// 数据资产预选表交接统一弹窗：复用单个 Dialog 呈现延迟核对进度、阻断提示、结构更新确认与草稿/待确认提交保护。
import type { ReactElement } from 'react';
import { Button, Dialog, ErrorNotice, IconRefresh } from '../../../shared/ui';
import styles from './TableMappingWizard.module.css';

export type PreselectedTableDialogView =
  | { readonly kind: 'verifying' }
  | {
      readonly kind: 'blocked';
      readonly title: string;
      readonly message: string;
      readonly requestId?: string | null;
      readonly retryable?: boolean;
    }
  | {
      readonly kind: 'confirm-version';
      readonly tableName: string;
      readonly revisionChanged: boolean;
    }
  | {
      readonly kind: 'confirm-draft';
      readonly targetDomainName: string;
      readonly existingTableName: string;
      readonly nextTableName: string;
      readonly hasPendingCommit: boolean;
    };

export interface PreselectedTableDialogProps {
  readonly view: PreselectedTableDialogView | null;
  readonly onReturnToAssets: () => void;
  readonly onStay: () => void;
  readonly onRetry?: () => void;
  readonly onConfirmVersion?: () => void;
  readonly onReplaceDraft?: () => void;
  readonly onResumeExistingDraft?: () => void;
}

/** 渲染预选表核验与确认弹窗，保持文案短句直白，不暴露内部修订号或技术术语。 */
export function PreselectedTableDialog({
  view,
  onReturnToAssets,
  onStay,
  onRetry,
  onConfirmVersion,
  onReplaceDraft,
  onResumeExistingDraft,
}: PreselectedTableDialogProps): ReactElement | null {
  if (!view) {
    return null;
  }

  let title = '';
  let dismissReturnsToAssets = true;
  let body: ReactElement;
  let footer: ReactElement;

  if (view.kind === 'verifying') {
    title = '正在核对数据表';
    body = (
      <p className={styles.mutedText} role="status" data-testid="preselected-table-verifying">
        正在核对所选数据表的最新结构与使用状态…
      </p>
    );
    footer = (
      <div className={styles.handoffFooter}>
        <Button
          kind="secondary"
          size="sm"
          data-testid="preselected-table-return-assets"
          onClick={onReturnToAssets}
        >
          返回数据资产
        </Button>
      </div>
    );
  } else if (view.kind === 'blocked') {
    title = view.title;
    dismissReturnsToAssets = false;
    body = (
      <div data-testid="preselected-table-blocked">
        <ErrorNotice message={view.message} requestId={view.requestId ?? undefined} />
      </div>
    );
    footer = (
      <div className={styles.handoffFooter}>
        <Button kind="ghost" size="sm" onClick={onStay}>
          留在对象类型
        </Button>
        {view.retryable && onRetry && (
          <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetry}>
            重试核对
          </Button>
        )}
        <Button
          kind="primary"
          size="sm"
          data-testid="preselected-table-return-assets"
          onClick={onReturnToAssets}
        >
          返回数据资产
        </Button>
      </div>
    );
  } else if (view.kind === 'confirm-version') {
    title = view.revisionChanged ? '数据表已更新' : '发布内容已更新';
    body = (
      <div className={styles.handoffBody} data-testid="preselected-table-revision-dialog">
        <p className={styles.handoffText}>
          {view.revisionChanged
            ? `所选数据表「${view.tableName}」已更新，请按最新结构核对。`
            : `当前发布内容已更新，已确认「${view.tableName}」可用于新建对象。`}
        </p>
      </div>
    );
    footer = (
      <div className={styles.handoffFooter}>
        <Button
          kind="secondary"
          size="sm"
          data-testid="preselected-table-return-assets"
          onClick={onReturnToAssets}
        >
          返回数据资产
        </Button>
        <Button
          kind="primary"
          size="sm"
          data-testid="preselected-table-confirm-revision"
          onClick={onConfirmVersion}
        >
          {view.revisionChanged ? '按最新结构继续' : '继续配置'}
        </Button>
      </div>
    );
  } else {
    title = view.hasPendingCommit ? '当前有待确认的建表提交' : '目标分组已有未提交的映射草稿';
    body = (
      <div className={styles.handoffBody} data-testid="preselected-table-draft-conflict">
        <p className={styles.handoffText}>
          {view.hasPendingCommit
            ? `「${view.targetDomainName}」存在基于「${view.existingTableName}」的待确认提交，请先完成原提交核实。`
            : `「${view.targetDomainName}」已有基于「${view.existingTableName}」的未提交映射草稿，改用「${view.nextTableName}」将放弃原草稿。`}
        </p>
      </div>
    );
    footer = (
      <div className={styles.handoffFooter}>
        <Button
          kind="ghost"
          size="sm"
          data-testid="preselected-table-return-assets"
          onClick={onReturnToAssets}
        >
          返回数据资产
        </Button>
        {!view.hasPendingCommit && onReplaceDraft && (
          <Button
            kind="secondary"
            size="sm"
            data-testid="preselected-table-replace-draft"
            onClick={onReplaceDraft}
          >
            改用「{view.nextTableName}」
          </Button>
        )}
        <Button
          kind="primary"
          size="sm"
          data-testid="preselected-table-resume-existing"
          onClick={onResumeExistingDraft}
        >
          {view.hasPendingCommit ? '继续处理原提交' : '继续原有草稿'}
        </Button>
      </div>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          if (dismissReturnsToAssets) {
            onReturnToAssets();
          } else {
            onStay();
          }
        }
      }}
      title={title}
      size="sm"
      footer={footer}
    >
      {body}
    </Dialog>
  );
}
