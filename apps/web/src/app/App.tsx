// 工作台应用根装配：串联 QueryClient、Toast/Tooltip、会话门控、错误边界与按需加载路由，并独立注册数据连接与授权定义目录来源。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { lazy, type ReactElement, type ReactNode, Suspense, useEffect, useState } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router';
import {
  getAccessSourcesSnapshot,
  registerAccessSources,
} from '../shared/api/accessSources';
import { listEnabledConnectionsForAccess } from '../shared/api/dataConnections';
import { listAccessDefinitionsForAccess } from '../shared/api/definitions';
import '../shared/ui/tokens.css';
import { ToastProvider } from '../shared/ui/Toast';
import { TooltipProvider } from '../shared/ui/Tooltip';
import {
  SessionLoadingScreen,
  WorkbenchErrorBoundary,
  WorkbenchErrorPage,
} from './layout/WorkbenchErrorBoundary';
import { NAV_ITEMS } from './router/navigation';
import {
  SessionProvider,
  useSessionController,
  useSessionState,
} from './session/SessionContext';
import type { SessionControllerOptions } from './session/sessionController';
import { WorkspaceProvider } from './WorkspaceContext';

const LazyWorkbenchShell = lazy(() =>
  import('./layout/WorkbenchShell').then((mod) => ({ default: mod.WorkbenchShell })),
);
const LazySectionPage = lazy(() => import('./router/SectionPage'));
const LazyNotFoundPage = lazy(() => import('./router/NotFoundPage'));

/** 确保数据连接存在性来源已向初始化进度注册，不触碰定义目录注册项且不覆盖外部显式注入。 */
function ensureDataConnectionsSourceRegistered(): void {
  if (!getAccessSourcesSnapshot().hasConnections) {
    registerAccessSources({
      listConnections: listEnabledConnectionsForAccess,
    });
  }
}

/** 独立确保授权定义目录来源已注册，不覆盖数据连接注册项及外部显式注入。 */
function ensureDefinitionsSourceRegistered(): void {
  if (!getAccessSourcesSnapshot().hasDefinitions) {
    registerAccessSources({
      listDefinitions: listAccessDefinitionsForAccess,
    });
  }
}

// 启动阶段分别注册数据连接与授权定义目录来源，使初始化进度与数据范围页签无需等待其他模块挂载
ensureDataConnectionsSourceRegistered();
ensureDefinitionsSourceRegistered();

/** 创建默认 TanStack Query 客户端：关闭无差别重试与切窗重拉，由统一请求层受控处理。 */
export function createWorkbenchQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        staleTime: 30_000,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

export interface WorkbenchRouterProps {
  /** 可选扩展路由元素，仅供隔离测试装配注入，生产入口不传入。 */
  extraRoutes?: ReactNode;
}

/** 按会话状态渲染加载态、全局错误页或受成员与会话周期隔离的工作台路由树。 */
export function AuthenticatedWorkbench({ extraRoutes }: WorkbenchRouterProps): ReactElement {
  const sessionState = useSessionState();
  const controller = useSessionController();

  useEffect(() => {
    ensureDataConnectionsSourceRegistered();
    ensureDefinitionsSourceRegistered();
  }, []);

  if (sessionState.status === 'loading') {
    return <SessionLoadingScreen label="正在加载工作台…" />;
  }

  if (sessionState.status === 'error' || !sessionState.session) {
    const problem = sessionState.error;
    return (
      <WorkbenchErrorPage
        message={
          problem?.status === 401
            ? '无法建立工作台会话，请重试。'
            : problem?.detail || problem?.title || '无法读取当前会话，请稍后重试。'
        }
        requestId={problem?.requestId ?? null}
        actionLabel="重试"
        onAction={() => controller.retryBootstrap()}
      />
    );
  }

  // 以成员 ID 与会话周期作为子树 key，确保换人或刷新后彻底销毁前一位成员的动态组件状态
  const sessionKey = `${sessionState.session.member.id}:${sessionState.sessionEpoch}`;

  return (
    <WorkbenchErrorBoundary resetKey={sessionKey}>
      <WorkspaceProvider key={sessionKey}>
        <Suspense fallback={<SessionLoadingScreen label="正在加载工作台…" />}>
          <Routes>
            <Route element={<LazyWorkbenchShell />}>
              {NAV_ITEMS.map((item) => (
                <Route
                  key={item.id}
                  path={item.path}
                  element={<LazySectionPage itemId={item.id} />}
                />
              ))}
              {extraRoutes}
              <Route path="*" element={<LazyNotFoundPage />} />
            </Route>
          </Routes>
        </Suspense>
      </WorkspaceProvider>
    </WorkbenchErrorBoundary>
  );
}

export interface AppProps {
  controllerOptions?: Omit<SessionControllerOptions, 'queryClient'>;
  extraRoutes?: ReactNode;
}

/** 平台前端根组件：默认使用 BrowserRouter 挂载正式工作台外壳。 */
export function App({ controllerOptions, extraRoutes }: AppProps = {}): ReactElement {
  const [queryClient] = useState(() => createWorkbenchQueryClient());

  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <TooltipProvider>
          <SessionProvider controllerOptions={controllerOptions}>
            <BrowserRouter>
              <AuthenticatedWorkbench extraRoutes={extraRoutes} />
            </BrowserRouter>
          </SessionProvider>
        </TooltipProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}
