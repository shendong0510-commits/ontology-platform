import { prefix, request } from './api';
import { readReply, type AgentReply } from './agentChatApi';

/** 对话栏里的一段对话。时间是带时区的 ISO 字符串。 */
export interface ConversationSummary {
  conversationId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
}

/** 保存下来的一轮：答出来的带完整答复，失败或停止的带错误。 */
export interface SavedTurn {
  question: string;
  status: 'answered' | 'failed' | 'stopped';
  startedAt: string;
  durationMs?: number;
  receiptId?: string;
  requestId?: string;
  reply?: AgentReply;
  error?: { code: string; message: string; status?: number };
}

export interface SavedConversation extends ConversationSummary {
  turns: SavedTurn[];
}

/** 对话栏一次只列最近这些段，更早的过保留期会被平台清除。 */
export const conversationPage = 100;

const text = (value: unknown): value is string => typeof value === 'string';
const record = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function readSummary(value: unknown): ConversationSummary[] {
  const item = record(value);
  if (!item || !text(item.conversationId) || !text(item.updatedAt)) return [];
  return [
    {
      conversationId: item.conversationId,
      title: text(item.title) ? item.title : '',
      createdAt: text(item.createdAt) ? item.createdAt : item.updatedAt,
      updatedAt: item.updatedAt,
      turnCount: typeof item.turnCount === 'number' ? item.turnCount : 0,
    },
  ];
}

function readTurn(value: unknown): SavedTurn[] {
  const item = record(value);
  if (!item || !text(item.question) || !text(item.startedAt)) return [];
  const error = record(item.error);
  let reply: AgentReply | undefined;
  try {
    reply = item.reply ? readReply(item.reply) : undefined;
  } catch {
    reply = undefined;
  }
  const status = item.status === 'answered' && reply ? 'answered' : item.status === 'stopped' ? 'stopped' : 'failed';
  return [
    {
      question: item.question,
      status,
      startedAt: item.startedAt,
      durationMs: typeof item.durationMs === 'number' ? item.durationMs : undefined,
      receiptId: text(item.receiptId) ? item.receiptId : undefined,
      requestId: text(item.requestId) ? item.requestId : undefined,
      reply,
      error:
        error && text(error.code)
          ? {
              code: error.code,
              message: text(error.message) ? error.message : '',
              status: typeof error.status === 'number' ? error.status : undefined,
            }
          : undefined,
    },
  ];
}

/** 自己在这个档案里的对话，最近更新的在前。 */
export async function listConversations(profile: string, token: string, signal: AbortSignal) {
  const { data } = await request<{ items?: unknown[]; nextCursor?: string | null }>(
    `${prefix(profile)}/agent/conversations?pageSize=${conversationPage}`,
    token,
    'GET',
    undefined,
    signal,
  );
  return { items: (data.items ?? []).flatMap(readSummary), more: !!data.nextCursor };
}

export async function loadConversation(
  profile: string,
  token: string,
  conversationId: string,
  signal?: AbortSignal,
): Promise<SavedConversation> {
  const { data } = await request<Record<string, unknown>>(
    `${prefix(profile)}/agent/conversations/${encodeURIComponent(conversationId)}`,
    token,
    'GET',
    undefined,
    signal,
  );
  const [summary] = readSummary(data);
  return {
    ...(summary ?? { conversationId, title: '', createdAt: '', updatedAt: '', turnCount: 0 }),
    turns: Array.isArray(data.turns) ? data.turns.flatMap(readTurn) : [],
  };
}

export async function deleteConversation(profile: string, token: string, conversationId: string) {
  await request(
    `${prefix(profile)}/agent/conversations/${encodeURIComponent(conversationId)}`,
    token,
    'DELETE',
    undefined,
    undefined,
    crypto.randomUUID(),
  );
}
