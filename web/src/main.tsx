import React from 'react';
import ReactDOM from 'react-dom/client';
import '@blueprintjs/core/lib/css/blueprint.css';
import '@blueprintjs/icons/lib/css/blueprint-icons.css';
import '@blueprintjs/select/lib/css/blueprint-select.css';
import '@xyflow/react/dist/style.css';
import '@/theme/tokens.css';
import '@/theme/app.css';
import '@/theme/workspace.css';
import { App } from '@/app/App';

const fragment = new URLSearchParams(window.location.hash.slice(1));
const bootstrap = fragment.get('bootstrap') ?? undefined;
// 旧登录链接的凭据只在浏览器中兑换，随后从地址栏清除。
if (window.location.hash) history.replaceState(history.state, '', location.pathname + location.search);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App bootstrap={bootstrap} />
  </React.StrictMode>,
);
