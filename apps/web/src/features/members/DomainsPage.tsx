// 分组独立路由页面：直达管理员分组管理面板，由工作台外壳负责显示主标题。
import type { ReactElement } from 'react';
import { DomainsPanel } from './DomainsPanel';


/** 渲染 /domains 路由内容，直接呈现分组管理面板。 */
export function DomainsPage(): ReactElement {
  return <DomainsPanel />;
}

export default DomainsPage;
