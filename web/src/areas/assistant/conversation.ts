import type { ApiError } from '@/lib/api/api';
import type { AgentReply, AgentStep } from '@/lib/api/agentChatApi';
import { readEffort, type ReasoningEffort } from '@/lib/api/agentModelApi';

export type TurnState = 'pending' | 'answered' | 'failed' | 'stopped';
/** 请求使用的模型。每轮实际回答的模型记录在该轮的 effectiveModel 中。 */
export interface ChatModel {
  ref: string;
  label: string;
}
export type TurnError = Pick<ApiError, 'code' | 'message' | 'requestId' | 'status'>;

/** 一问一答。asOf 是这一问请求的业务时点，没有就是按当前时间问的。 */
export interface Turn {
  id: string;
  question: string;
  asOf?: string;
  state: TurnState;
  startedAt: number;
  seconds?: number;
  reply?: AgentReply;
  /** 查询进行中已完成的读取步骤；有了答复就以答复里的 steps 为准。 */
  progress?: AgentStep[];
  requestId?: string;
  error?: TurnError;
  /** 失败或停止时，问题是否放回了输入框。 */
  restored?: boolean;
  /** 发送这一问时对话所用的模型；老会话没有。 */
  model?: ChatModel;
  reasoningEffort?: ReasoningEffort;
}

export interface Chat {
  conversationId?: string;
  /** 输入框里为下一问选择的模型。 */
  model?: ChatModel;
  reasoningEffort?: ReasoningEffort;
  turns: Turn[];
  timeMode: 'now' | 'history';
  timeInput: string;
}

export const emptyChat = (): Chat => ({ turns: [], timeMode: 'now', timeInput: '' });

/** 标签页内只有同一档案、同一登录凭据能恢复问答。 */
const key = (profile: string) => 'ontology.agent.chat.' + profile;

export function readChat(profile: string, owner: string): Chat {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key(profile)) ?? 'null') as { owner?: string; chat?: Chat } | null;
    const stored = saved?.owner === owner ? saved.chat : undefined;
    if (!stored || !Array.isArray(stored.turns)) return emptyChat();
    // 离开页面时还在查询的那一问已经取消，按停止处理。
    const turns = stored.turns.map(turn =>
      turn.state === 'pending' ? { ...turn, state: 'stopped' as const, restored: false, progress: undefined } : turn,
    );
    const model = stored.model;
    return {
      conversationId: stored.conversationId,
      model: typeof model?.ref === 'string' && typeof model.label === 'string' ? model : undefined,
      reasoningEffort: readEffort(stored.reasoningEffort),
      turns,
      timeMode: stored.timeMode === 'history' ? 'history' : 'now',
      timeInput: typeof stored.timeInput === 'string' ? stored.timeInput : '',
    };
  } catch {
    return emptyChat();
  }
}

export function writeChat(profile: string, owner: string, chat: Chat) {
  try {
    if (!chat.turns.length && chat.timeMode === 'now' && !chat.model && !chat.reasoningEffort)
      sessionStorage.removeItem(key(profile));
    else sessionStorage.setItem(key(profile), JSON.stringify({ owner, chat }));
  } catch {
    /* 存不下时只是回到页面后看不到旧对话。 */
  }
}
