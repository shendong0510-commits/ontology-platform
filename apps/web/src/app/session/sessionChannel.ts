// 跨标签会话通知频道：仅广播会话变化事件，绝不传输令牌、CSRF 或成员敏感信息。

export const DEFAULT_SESSION_CHANNEL_NAME = 'ontology-platform.session';

export type SessionBroadcastMessage =
  | {
      type: 'session_changed';
      reason: 'session_sync';
      senderId: string;
      memberId: string;
      authzGeneration: number;
    }
  | {
      type: 'session_changed';
      reason: 'authz_generation' | 'session_refreshed';
      senderId: string;
    };

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isValidBroadcastMessage(value: unknown): value is SessionBroadcastMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  if (typeof msg.senderId !== 'string' || !msg.senderId) {
    return false;
  }
  if (msg.type !== 'session_changed') {
    return false;
  }
  if (msg.reason === 'session_sync') {
    return (
      typeof msg.memberId === 'string' &&
      msg.memberId.length > 0 &&
      isNonNegativeInt(msg.authzGeneration)
    );
  }
  return msg.reason === 'authz_generation' || msg.reason === 'session_refreshed';
}

/** 封装 BroadcastChannel，支持 StrictMode 下重复连接与断开，并自动过滤当前标签页自发消息。 */
export class SessionBroadcaster {
  private readonly channelName: string;
  private readonly senderId: string;
  private channel: BroadcastChannel | null = null;
  private listener: ((message: SessionBroadcastMessage) => void) | null = null;

  constructor(channelName: string, senderId: string) {
    this.channelName = channelName;
    this.senderId = senderId;
  }

  /** 打开频道并开始接收来自其他标签页的会话通知。 */
  connect(onMessage: (message: SessionBroadcastMessage) => void): void {
    this.listener = onMessage;
    if (this.channel || typeof BroadcastChannel === 'undefined') {
      return;
    }

    const channel = new BroadcastChannel(this.channelName);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      if (!isValidBroadcastMessage(event.data)) {
        return;
      }
      if (event.data.senderId === this.senderId) {
        return;
      }
      this.listener?.(event.data);
    };
    this.channel = channel;
  }

  /** 向其他同源标签页广播会话事件；调用前确保频道可用且不包含任何凭据字段。 */
  post(message: SessionBroadcastMessage): void {
    if (this.channel) {
      this.channel.postMessage(message);
      return;
    }
    if (typeof BroadcastChannel === 'undefined') {
      return;
    }
    const transient = new BroadcastChannel(this.channelName);
    transient.postMessage(message);
    transient.close();
  }

  /** 关闭当前频道连接，避免组件销毁后遗留监听器。 */
  disconnect(): void {
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
    this.listener = null;
  }
}
