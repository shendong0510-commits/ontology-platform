import type { AgentEvidence } from '@/lib/api/agentChatApi';
import type { TraceSpan } from '@/lib/api/agentTraceApi';

/** model 模型请求，tool 模型决定的工具调用，read Agent 自己做的预检索，submit 提交答复。 */
export type ReplayKind = 'model' | 'tool' | 'read' | 'submit' | 'other';

type Attributes = TraceSpan['attributes'];

/** 时间线上的一行。时间都是相对本轮开始的毫秒。 */
export interface ReplayRow {
  id: string;
  kind: ReplayKind;
  /** 工具名、模型名或原始节点名。 */
  name: string;
  callId?: string;
  start: number;
  duration: number;
  status: 'ok' | 'error';
  errorCode: string | null;
  /** 平台处理这次读取的那一段。预检索本身就是平台处理，不再单列。 */
  platform?: { start: number; duration: number; status: 'ok' | 'error'; errorCode: string | null };
  /** Agent 一侧的属性优先，平台一侧补上范围指纹等。 */
  attributes: Attributes;
}

export interface Replay {
  rows: ReplayRow[];
  total: number;
  agent?: number;
  models: number;
  tools: number;
  reads: number;
  inputTokens: number;
  outputTokens: number;
  /** Agent 根节点上的最终业务结果。 */
  result?: string;
}

const operation = (span: TraceSpan) => span.attributes['gen_ai.operation.name'];
const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
const count = (value: unknown) => (typeof value === 'number' ? value : 0);

/** 把一轮的全部节点整理成时间线。外层的接口和 invoke_agent 只算总用时，不单列成行。 */
export function buildReplay(spans: TraceSpan[]): Replay {
  if (!spans.length) return { rows: [], total: 0, models: 0, tools: 0, reads: 0, inputTokens: 0, outputTokens: 0 };
  const ids = new Set(spans.map(span => span.spanId));
  const origin = Math.min(...spans.map(span => span.startTimeMs));
  const end = Math.max(...spans.map(span => span.startTimeMs + span.durationMs));
  const at = (span: TraceSpan) => span.startTimeMs - origin;
  const wrapper = (span: TraceSpan) =>
    operation(span) === 'invoke_agent' || !span.parentSpanId || !ids.has(span.parentSpanId);
  const agentTools = new Set(
    spans.filter(span => span.source === 'agent' && operation(span) === 'execute_tool').map(span => span.spanId),
  );
  const handled = new Map<string, TraceSpan>();
  for (const span of spans)
    if (span.source === 'platform' && span.parentSpanId && agentTools.has(span.parentSpanId))
      handled.set(span.parentSpanId, span);

  const rows: ReplayRow[] = [];
  for (const span of spans) {
    if (wrapper(span)) continue;
    const kind = operation(span);
    if (span.source === 'platform' && span.parentSpanId && agentTools.has(span.parentSpanId)) continue;
    const base = {
      id: span.spanId,
      start: at(span),
      duration: span.durationMs,
      status: span.status,
      errorCode: span.errorCode,
    };
    if (kind === 'chat') {
      rows.push({
        ...base,
        kind: 'model',
        name:
          text(span.attributes['gen_ai.response.model']) ?? text(span.attributes['gen_ai.request.model']) ?? span.name,
        attributes: span.attributes,
      });
    } else if (kind === 'execute_tool') {
      const name = text(span.attributes['gen_ai.tool.name']) ?? span.name;
      const platform = handled.get(span.spanId);
      rows.push({
        ...base,
        kind: span.source === 'platform' ? 'read' : name === 'submit_answer' ? 'submit' : 'tool',
        name,
        callId: text(span.attributes['ontology.callId']) ?? text(platform?.attributes['ontology.callId']),
        platform: platform && {
          start: at(platform),
          duration: platform.durationMs,
          status: platform.status,
          errorCode: platform.errorCode,
        },
        attributes: { ...platform?.attributes, ...span.attributes },
      });
    } else {
      rows.push({ ...base, kind: 'other', name: span.name, attributes: span.attributes });
    }
  }

  const agent = spans.find(span => span.source === 'agent' && operation(span) === 'invoke_agent');
  const models = rows.filter(row => row.kind === 'model');
  return {
    rows,
    total: end - origin,
    agent: agent?.durationMs,
    models: models.length,
    tools: rows.filter(row => row.kind === 'tool').length,
    reads: rows.filter(row => row.kind === 'read').length,
    inputTokens: models.reduce((sum, row) => sum + count(row.attributes['gen_ai.usage.input_tokens']), 0),
    outputTokens: models.reduce((sum, row) => sum + count(row.attributes['gen_ai.usage.output_tokens']), 0),
    result: text(agent?.attributes['ontology.verification.result']),
  };
}

/** 回答里引用的 c4/0 属于调用 c4。 */
export const callOf = (ref: string) => ref.split('/')[0];

/** 这次调用的返回行被回答引用了哪些。 */
export const citedFrom = (evidence: AgentEvidence[], callId: string | undefined) =>
  callId ? evidence.filter(item => callOf(item.ref) === callId).map(item => item.ref) : [];
