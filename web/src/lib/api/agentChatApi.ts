import { ApiError, prefix, request } from '@/lib/api/api';
import { copy } from '@/lib/text/uiText';
import { agentText } from '@/lib/text/agentText';
import { readEffort, type ReasoningEffort } from './agentModelApi';

export type AgentOutcome = 'verified' | 'clarification' | 'unverified' | 'conversation';

export interface AgentExample {
  label: string;
  question: string;
}

export async function loadAgentExamples(profile: string, token: string, signal: AbortSignal): Promise<AgentExample[]> {
  const { data } = await request<AgentExample[]>(prefix(profile) + '/agent/examples', token, 'GET', undefined, signal);
  return data;
}

export interface AgentChatRequest {
  question: string;
  /** 首问不带；之后带回服务端返回的会话 ID。 */
  conversationId?: string;
  /** 带偏移的业务时点。省略时，首问取当前时间，追问沿用会话时点。 */
  asOf?: string;
  /** IANA 时区。平台界面按北京时间填写和显示。 */
  timeZone?: string;
  /** 本轮选择的模型。省略时由服务端沿用上轮模型，首问使用档案默认值。 */
  modelRef?: string;
  reasoningEffort?: ReasoningEffort;
}

/** 一条原始凭证：来源系统、原始记录号，以及接口实际提供的时间。 */
export interface AgentSourceRecord {
  system: string;
  recordId: string;
  /** 业务发生时间，ISO 字符串。 */
  occurredAt?: string;
  /** 记录同步到平台的时间，ISO 字符串。 */
  ingestedAt?: string;
}

/** 正文里一个引用号对应的一行返回记录。ref 只在本轮回答内唯一。 */
export interface AgentEvidence {
  /** 与正文里的 [c4/0] 对应，写作 c4/0。 */
  ref: string;
  /** 这行记录来自哪次查询，例如「现场作业记录」。 */
  title: string;
  /** 这行记录是什么，例如「作业记录号 EV-20261202-01-1-01」。 */
  record: string;
  sources: AgentSourceRecord[];
  /** 其他字段，服务端已按业务时区格式化。 */
  fields?: { label: string; value: string }[];
  /** 平台里的对象，可在对象浏览中打开。 */
  object?: { type: string; primaryKey: string; href?: string };
}

/** 需要用户选定对象时的候选。选中后页面发送「第 N 个」作为追问。 */
export interface AgentCandidate {
  index: number;
  label: string;
  detail?: string;
}

/** 本轮查询过程的摘要，只给业务可读的一句话，不给整份追踪记录。 */
export interface AgentStep {
  label: string;
  summary?: string;
  failed?: boolean;
}

/** 这轮回答实际调用的模型，由服务端如实返回。 */
export interface AgentEffectiveModel {
  /** 对应模型列表里的 ref，用来比对是否与所选模型一致。 */
  ref?: string;
  modelId: string;
  label?: string;
  provider?: string;
  reasoningEffort?: ReasoningEffort;
}

export interface AgentReply {
  conversationId: string;
  outcome: AgentOutcome;
  message: string;
  /** 这次回答实际依据的业务时点。 */
  asOf: string;
  timeZone?: string;
  evidence: AgentEvidence[];
  candidates?: AgentCandidate[];
  steps?: AgentStep[];
  /** 老后端和旧会话没有这个字段，页面照原样显示。 */
  effectiveModel?: AgentEffectiveModel;
}

export interface AgentReplyEnvelope {
  reply: AgentReply;
  requestId: string;
}

const outcomes = new Set<AgentOutcome>(['verified', 'clarification', 'unverified', 'conversation']);
const text = (value: unknown): value is string => typeof value === 'string';
const optionalText = (value: unknown) => (text(value) && value ? value : undefined);
/** 只接受本站以 / 开头的路径，避免返回内容变成任意链接。 */
const sameSite = (value: unknown) =>
  text(value) && value.startsWith('/') && !value.startsWith('//') ? value : undefined;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function readSource(value: unknown): AgentSourceRecord[] {
  const item = record(value);
  if (!item || !text(item.system) || !text(item.recordId)) return [];
  return [
    {
      system: item.system,
      recordId: item.recordId,
      occurredAt: optionalText(item.occurredAt),
      ingestedAt: optionalText(item.ingestedAt),
    },
  ];
}

function readEvidence(value: unknown): AgentEvidence[] {
  const item = record(value);
  if (!item || !text(item.ref) || !text(item.title) || !text(item.record)) return [];
  const object = record(item.object);
  const fields = Array.isArray(item.fields)
    ? item.fields.flatMap(field => {
        const pair = record(field);
        return pair && text(pair.label) && text(pair.value) ? [{ label: pair.label, value: pair.value }] : [];
      })
    : undefined;
  return [
    {
      ref: item.ref,
      title: item.title,
      record: item.record,
      sources: Array.isArray(item.sources) ? item.sources.flatMap(readSource) : [],
      fields,
      object:
        object && text(object.type) && (text(object.primaryKey) || typeof object.primaryKey === 'number')
          ? { type: object.type, primaryKey: String(object.primaryKey), href: sameSite(object.href) }
          : undefined,
    },
  ];
}

/** 检查服务端响应的形状。缺了必需字段就按接口错误处理，不显示半份答案。 */
export function readReply(value: unknown): AgentReply {
  const data = record(value);
  if (
    !data ||
    !text(data.conversationId) ||
    !data.conversationId ||
    !outcomes.has(data.outcome as AgentOutcome) ||
    !text(data.message) ||
    !text(data.asOf)
  )
    throw new ApiError('AGENT_BAD_RESPONSE', agentText.badResponse, copy.c002);
  const candidates = Array.isArray(data.candidates)
    ? data.candidates.flatMap(value => {
        const item = record(value);
        return item && Number.isInteger(item.index) && text(item.label)
          ? [{ index: item.index as number, label: item.label, detail: optionalText(item.detail) }]
          : [];
      })
    : undefined;
  const steps = Array.isArray(data.steps)
    ? data.steps.flatMap(value => {
        const item = record(value);
        return item && text(item.label)
          ? [{ label: item.label, summary: optionalText(item.summary), failed: item.failed === true }]
          : [];
      })
    : undefined;
  const model = record(data.effectiveModel);
  const effectiveModel =
    model && text(model.modelId) && model.modelId
      ? {
          ref: optionalText(model.ref),
          modelId: model.modelId,
          label: optionalText(model.label),
          provider: optionalText(model.provider),
          reasoningEffort: readEffort(model.reasoningEffort),
        }
      : undefined;
  return {
    conversationId: data.conversationId,
    outcome: data.outcome as AgentOutcome,
    message: data.message,
    asOf: data.asOf,
    timeZone: optionalText(data.timeZone),
    evidence: Array.isArray(data.evidence) ? data.evidence.flatMap(readEvidence) : [],
    candidates,
    steps,
    effectiveModel,
  };
}

/** POST /api/v1/profiles/{profile}/agent/chat，沿用平台的同源请求和登录令牌。 */
export async function sendAgentChat(
  profile: string,
  token: string,
  body: AgentChatRequest,
  signal: AbortSignal,
): Promise<AgentReplyEnvelope> {
  try {
    const envelope = await request<unknown>(
      prefix(profile) + '/agent/chat',
      token,
      'POST',
      body,
      signal,
      crypto.randomUUID(),
    );
    return { reply: readReply(envelope.data), requestId: envelope.requestId };
  } catch (error) {
    if (signal.aborted || error instanceof ApiError) throw error;
    // 非 JSON 的网关错误页之类，统一按接口不可用处理。
    throw new ApiError('AGENT_UNAVAILABLE', agentText.unavailable.description, copy.c002, 502);
  }
}

export type FailureKind = 'permission' | 'expired' | 'model' | 'unavailable' | 'failed';

/** 所选模型调用失败、已停用或尚未配置。页面如实报错，不替用户换模型。 */
export const modelErrors = ['AGENT_MODEL_FAILED', 'AGENT_MODEL_UNAVAILABLE', 'AGENT_MODEL_NOT_CONFIGURED'] as const;

/** 把请求错误归成页面上的几种状态。 */
export function failureKind(error: Pick<ApiError, 'code' | 'status'>): FailureKind {
  if (error.status === 401) return 'expired';
  if ((modelErrors as readonly string[]).includes(error.code)) return 'model';
  if (error.status === 403) return 'permission';
  if (error.code === 'NETWORK_ERROR' || [404, 405, 501, 502, 503, 504].includes(error.status)) return 'unavailable';
  return 'failed';
}
