import type { ApiError } from '@/lib/api/api';
import type { AgentReply, AgentStep } from '@/lib/api/agentChatApi';
import type { SavedConversation } from '@/lib/api/agentHistoryApi';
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
  /** 从对话栏打开的旧对话记下提问时间，不再显示当时选的时点方式。 */
  askedAt?: string;
  /** 追问没有另选时点：平台沿用这段对话开始时定下的查询时点。 */
  inherited?: boolean;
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

/**
 * 从对话栏打开一段旧对话。时点方式回到「当前时间」：追问不带时点，平台沿用这段对话原来的业务时点。
 * 模型取答复里实际用的那个，接着问时由平台沿用。
 */
export function chatFromHistory(saved: SavedConversation): Chat {
  return {
    ...emptyChat(),
    conversationId: saved.conversationId,
    turns: saved.turns.map((turn, index) => {
      const used = turn.reply?.effectiveModel;
      return {
        id: turn.receiptId ?? turn.requestId ?? `${saved.conversationId}:${index}`,
        question: turn.question,
        state: turn.status,
        startedAt: Date.parse(turn.startedAt) || 0,
        askedAt: turn.startedAt,
        seconds: turn.durationMs === undefined ? undefined : Math.round(turn.durationMs / 1000),
        reply: turn.reply,
        requestId: turn.requestId,
        error:
          turn.status === 'failed' && turn.error
            ? { ...turn.error, status: turn.error.status ?? 0, requestId: turn.requestId ?? '' }
            : undefined,
        restored: false,
        model: used?.ref ? { ref: used.ref, label: used.label ?? used.modelId } : undefined,
      };
    }),
  };
}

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
