// 工作台总览页：保留当前工作范围、页头“切换分组”主操作与原有测试锚点，并在有权时承接“我的改动单”区块。
import { type ReactElement, type ReactNode, useEffect } from 'react';
import { useWorkspace } from '../../app/WorkspaceContext';
import { Button } from '../../shared/ui/Button';
import { ModelBrowser } from './ModelBrowser';
import { OverviewScopeSection } from './OverviewScopeSection';
import styles from './OverviewPage.module.css';

export interface OverviewPageProps {
  /** 由路由层按权限懒加载并注入的“我的改动单”区块，无资格业务人员为 null。 */
  changesSection?: ReactNode;
}

/** 渲染工作台总览页，不跨模块引用其他页面内部实现。 */
export function OverviewPage({ changesSection }: OverviewPageProps): ReactElement {
  const workspace = useWorkspace();
  const { canSwitchDomain, openDomainPicker, setHeaderSlots } = workspace;

  useEffect(() => {
    setHeaderSlots({
      primaryActionSlot: canSwitchDomain ? (
        <Button kind="secondary" onClick={openDomainPicker}>
          切换分组
        </Button>
      ) : undefined,
    });
    return () => {
      setHeaderSlots({});
    };
  }, [canSwitchDomain, openDomainPicker, setHeaderSlots]);

  return (
    <div className={styles.page}>
      <ModelBrowser />
      <OverviewScopeSection />
      {changesSection && <div className={styles.changesWrap}>{changesSection}</div>}
    </div>
  );
}
