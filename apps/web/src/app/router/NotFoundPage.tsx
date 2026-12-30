// 兜底缺页视图：仅呈现一句明确提示与返回总览按钮。
import type { ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { Button, EmptyState } from '../../shared/ui';
import { useWorkspace } from '../WorkspaceContext';

/** 渲染未匹配路径的 404 空状态页面。 */
export default function NotFoundPage(): ReactElement {
  const navigate = useNavigate();
  const workspace = useWorkspace();

  return (
    <EmptyState
      message="未找到对应的页面，请确认访问地址。"
      action={
        <Button
          kind="primary"
          onClick={() => {
            void navigate(workspace.buildPathWithDomain('/'));
          }}
        >
          返回总览
        </Button>
      }
    />
  );
}
