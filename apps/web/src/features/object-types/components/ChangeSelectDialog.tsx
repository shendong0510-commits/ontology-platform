// 对象建模原地改动单选择弹窗：复用共享工作草稿与选单实现，保留全部分组选定后显式切入目标分组及既有测试锚点。
import type { ReactElement } from 'react';
import type { ChangeSet } from '../../../shared/api/changes';
import { LinkChangePickerDialog } from '../../../shared/links';

export interface ChangeSelectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  description?: string;
  canCreateChange: boolean;
  /** 默认为 true：未选改动单时自动准备专用工作草稿，全部分组先选目标分组再建草稿；传入 false 时固定展示手动选单列表。 */
  autoWorkingDraft?: boolean;
  onSelectChange: (change: ChangeSet) => void;
  onRequestCreateChange: () => void;
}

/** 渲染对象建模原地工作草稿与改动单选择弹窗，复用共享选单器并保持原有对外接口。 */
export function ChangeSelectDialog(props: ChangeSelectDialogProps): ReactElement {
  return (
    <LinkChangePickerDialog
      {...props}
      targetDomainAction="switch-domain"
      viewId="object-types-change-picker"
      testIdPrefix="object-types-picker"
    />
  );
}
