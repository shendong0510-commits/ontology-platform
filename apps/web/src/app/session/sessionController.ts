// 会话状态机与多标签同步控制器：衔接生成的 getSession、QueryClient、RequestClient 与 BroadcastChannel。
import type { QueryClient } from '@tanstack/react-query';
import { getSession } from '../../shared/api/generated';
import {
  createIdempotencyKey,
  extractResponseMeta,
  normalizeSessionResponse,
  type ParsedProblem,
  parseProblem,
  RequestClient,
  type SessionSnapshot,
  type WorkbenchSession,
} from '../../shared/api/requests';
import {
  DEFAULT_SESSION_CHANNEL_NAME,
  SessionBroadcaster,
  type SessionBroadcastMessage,
} from './sessionChannel';

export type SessionStatus = 'loading' | 'authenticated' | 'error';

export interface SessionState {
  status: SessionStatus;
  session: WorkbenchSession | null;
  sessionEpoch: number;
  currentRelease: number | null;
  error: ParsedProblem | null;
}

export interface SessionControllerOptions {
  queryClient: QueryClient;
  channelName?: string;
  fetchImpl?: typeof fetch;
}

/** 同步工作台身份和权限，仅在服务端确认当前会话后挂载业务页面。 */
export class SessionController {
  readonly requestClient: RequestClient;

  private readonly queryClient: QueryClient;
  private readonly tabId: string;
  private readonly broadcaster: SessionBroadcaster;
  private readonly listeners = new Set<() => void>();

  private sessionEpoch = 0;
  private bootstrapStarted = false;
  private lastRenewalAt: number | null = null;
  private sessionFetchController: AbortController | null = null;

  private state: SessionState = {
    status: 'loading',
    session: null,
    sessionEpoch: 0,
    currentRelease: null,
    error: null,
  };

  constructor(options: SessionControllerOptions) {
    this.queryClient = options.queryClient;
    this.tabId = createIdempotencyKey();
    this.broadcaster = new SessionBroadcaster(
      options.channelName ?? DEFAULT_SESSION_CHANNEL_NAME,
      this.tabId,
    );

    this.requestClient = new RequestClient({
      fetchImpl: options.fetchImpl,
      sessionAdapter: {
        getSnapshot: () => this.getSnapshot(),
        onUnauthorized: (snapshot, problem) => {
          this.handleMidSessionUnauthorized(snapshot, problem);
        },
        onAuthzGenerationChanged: (snapshot) => {
          this.handleAuthzGenerationChanged(snapshot);
        },
      },
    });
  }

  /** 返回供 useSyncExternalStore 订阅的不可变会话状态快照。 */
  getState = (): SessionState => this.state;

  /** 订阅会话状态变更，返回取消订阅函数。 */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** 返回当前激活会话的身份与版本快照；会话不可用时返回 null。 */
  getSnapshot(): SessionSnapshot | null {
    if (this.state.status !== 'authenticated' || !this.state.session) {
      return null;
    }
    return {
      memberId: this.state.session.member.id,
      authzGeneration: this.state.session.authzGeneration,
      csrfToken: this.state.session.csrfToken,
      sessionEpoch: this.sessionEpoch,
    };
  }

  /**
   * 在同一已认证会话快照（成员、授权代次与 sessionEpoch 均一致）内单调推进当前发布号。
   * 仅接受大于当前值的合法正整数；不改动 sessionEpoch 与 CSRF，不清缓存，也不广播权限切换。
   */
  syncCurrentRelease(release: number, snapshot: SessionSnapshot | null): boolean {
    if (
      !snapshot ||
      this.state.status !== 'authenticated' ||
      !this.state.session ||
      !Number.isSafeInteger(release) ||
      release < 1
    ) {
      return false;
    }
    if (
      snapshot.memberId !== this.state.session.member.id ||
      snapshot.authzGeneration !== this.state.session.authzGeneration ||
      snapshot.sessionEpoch !== this.sessionEpoch
    ) {
      return false;
    }
    if (this.state.currentRelease !== null && release <= this.state.currentRelease) {
      return false;
    }
    this.setState({
      ...this.state,
      currentRelease: release,
    });
    return true;
  }

  /** 同一标签仅首次挂载时启动，StrictMode 重连时沿用现有请求。 */
  connect(): void {
    this.broadcaster.connect((message) => this.handleBroadcast(message));
    if (!this.bootstrapStarted) {
      this.bootstrapStarted = true;
      void this.loadSession('bootstrap');
    }
  }

  disconnect(): void {
    this.broadcaster.disconnect();
  }

  /** 由用户重试，或在工作台配置保存后主动刷新。 */
  retryBootstrap(): void {
    this.lastRenewalAt = null;
    void this.loadSession('bootstrap');
  }

  private setState(next: SessionState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private clearClientState(): void {
    this.requestClient.cancelAllInFlight();
    void this.queryClient.cancelQueries();
    this.queryClient.clear();
  }

  private showError(error: ParsedProblem): void {
    this.clearClientState();
    this.setState({
      status: 'error',
      session: null,
      sessionEpoch: this.sessionEpoch,
      currentRelease: null,
      error,
    });
  }

  /** 只通过工作台会话接口读取身份，始终留在当前站内路径。 */
  private async loadSession(source: 'bootstrap' | 'renew' | 'sync'): Promise<void> {
    this.sessionFetchController?.abort();
    const controller = new AbortController();
    this.sessionFetchController = controller;
    const previous = this.state.session;
    this.sessionEpoch += 1;
    this.setState({
      status: 'loading',
      session: null,
      sessionEpoch: this.sessionEpoch,
      currentRelease: null,
      error: null,
    });

    try {
      const { data, error, response } = await getSession({
        signal: controller.signal,
        mode: 'same-origin',
        credentials: 'same-origin',
      });
      if (controller.signal.aborted) {
        return;
      }
      if (error !== undefined || !response?.ok || !data) {
        this.showError(parseProblem(error, response));
        return;
      }

      const session = normalizeSessionResponse(data);
      if (
        previous &&
        (previous.member.id !== session.member.id ||
          previous.authzGeneration !== session.authzGeneration)
      ) {
        this.clearClientState();
      }
      this.setState({
        status: 'authenticated',
        session,
        sessionEpoch: this.sessionEpoch,
        currentRelease: extractResponseMeta(response).release,
        error: null,
      });

      if (source === 'bootstrap') {
        this.broadcaster.post({
          type: 'session_changed',
          reason: 'session_sync',
          senderId: this.tabId,
          memberId: session.member.id,
          authzGeneration: session.authzGeneration,
        });
      } else if (source === 'renew') {
        // 新会话的 Cookie 已写入，再通知其他标签同步各自的防跨站令牌。
        this.broadcaster.post({
          type: 'session_changed',
          reason: 'session_refreshed',
          senderId: this.tabId,
        });
      }
    } catch {
      if (!controller.signal.aborted) {
        this.showError(parseProblem(null));
      }
    } finally {
      if (this.sessionFetchController === controller) {
        this.sessionFetchController = null;
      }
    }
  }

  private handleMidSessionUnauthorized(snapshot: SessionSnapshot, problem: ParsedProblem): void {
    if (this.state.status !== 'authenticated' || snapshot.sessionEpoch !== this.sessionEpoch) {
      return;
    }
    // 只重取一次会话，不重放原操作。若新会话仍被拒绝，等用户主动重试。
    const now = Date.now();
    if (this.lastRenewalAt !== null && now - this.lastRenewalAt < 30_000) {
      this.showError(problem);
      return;
    }
    this.lastRenewalAt = now;
    this.clearClientState();
    void this.loadSession('renew');
  }

  private handleAuthzGenerationChanged(snapshot: SessionSnapshot): void {
    if (this.state.status !== 'authenticated' || snapshot.sessionEpoch !== this.sessionEpoch) {
      return;
    }
    this.clearClientState();
    this.broadcaster.post({
      type: 'session_changed',
      reason: 'authz_generation',
      senderId: this.tabId,
    });
    void this.loadSession('sync');
  }

  private handleBroadcast(message: SessionBroadcastMessage): void {
    // 新标签与本页成员、授权代次一致时，保留在途请求和未保存的输入。
    if (
      message.reason === 'session_sync' &&
      this.state.session?.member.id === message.memberId &&
      this.state.session.authzGeneration === message.authzGeneration
    ) {
      return;
    }

    this.clearClientState();
    void this.loadSession('sync');
  }
}
