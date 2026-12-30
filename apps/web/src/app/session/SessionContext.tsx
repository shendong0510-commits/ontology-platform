// 会话 React 上下文：向工作台外壳与业务页面暴露当前会话状态、控制器与统一请求客户端。
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type ReactElement,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import type { RequestClient, WorkbenchSession } from '../../shared/api/requests';
import {
  SessionController,
  type SessionControllerOptions,
  type SessionState,
} from './sessionController';

const SessionControllerContext = createContext<SessionController | null>(null);

export interface SessionProviderProps {
  children: ReactNode;
  /** 可选注入控制器配置，供测试环境覆盖请求实现或频道名。 */
  controllerOptions?: Omit<SessionControllerOptions, 'queryClient'>;
}

/** 挂载会话控制器并建立 BroadcastChannel 监听，向下层提供响应式会话状态。 */
export function SessionProvider({
  children,
  controllerOptions,
}: SessionProviderProps): ReactElement {
  const queryClient = useQueryClient();
  const [controller] = useState(
    () =>
      new SessionController({
        queryClient,
        ...controllerOptions,
      }),
  );

  useEffect(() => {
    controller.connect();
    return () => {
      controller.disconnect();
    };
  }, [controller]);

  return (
    <SessionControllerContext.Provider value={controller}>
      {children}
    </SessionControllerContext.Provider>
  );
}

/** 获取当前会话控制器实例；必须在 SessionProvider 内部调用。 */
export function useSessionController(): SessionController {
  const controller = useContext(SessionControllerContext);
  if (!controller) {
    throw new Error('useSessionController 必须在 SessionProvider 内使用。');
  }
  return controller;
}

/** 订阅当前会话状态机快照（loading / authenticated / error）。 */
export function useSessionState(): SessionState {
  const controller = useSessionController();
  return useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
}

/** 读取已认证的工作台会话；仅在受会话门控保护的工作台子树中调用。 */
export function useAuthenticatedSession(): WorkbenchSession {
  const state = useSessionState();
  if (state.status !== 'authenticated' || !state.session) {
    throw new Error('useAuthenticatedSession 只能在会话就绪的工作台页面中调用。');
  }
  return state.session;
}

/** 获取绑定当前会话与缓存清理机制的统一请求客户端。 */
export function useRequestClient(): RequestClient {
  return useSessionController().requestClient;
}
