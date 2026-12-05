import { ApiError, prefix, request } from './api';
import { agentText } from '@/lib/text/agentText';
import { copy } from '@/lib/text/uiText';

/** 一轮问答在平台或 Agent 里的一段处理。时间是 Unix 毫秒。 */
export interface TraceSpan {
  spanId: string;
  /** 根节点为 null；有上游时可能指向这次返回之外的节点。 */
  parentSpanId: string | null;
  name: string;
  kind: 'SERVER' | 'CLIENT' | 'INTERNAL';
  startTimeMs: number;
  durationMs: number;
  source: 'platform' | 'agent';
  status: 'ok' | 'error';
  errorCode: string | null;
  /** 只有白名单内的运行元数据，不含问题、参数和返回行。 */
  attributes: Record<string, string | number | boolean | string[]>;
}

export interface TraceReplay {
  traceId: string;
  receiptId: string;
  spans: TraceSpan[];
}

const kinds = new Set(['SERVER', 'CLIENT', 'INTERNAL']);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function readAttributes(value: unknown): TraceSpan['attributes'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: TraceSpan['attributes'] = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' || typeof item === 'boolean' || finite(item)) result[key] = item;
    else if (Array.isArray(item) && item.every(entry => typeof entry === 'string')) result[key] = item as string[];
  }
  return result;
}

function readSpan(value: unknown): TraceSpan[] {
  const item = value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  if (
    !item ||
    typeof item.spanId !== 'string' ||
    typeof item.name !== 'string' ||
    !kinds.has(item.kind as string) ||
    !finite(item.startTimeMs) ||
    !finite(item.durationMs) ||
    (item.source !== 'platform' && item.source !== 'agent')
  )
    return [];
  return [
    {
      spanId: item.spanId,
      parentSpanId: typeof item.parentSpanId === 'string' ? item.parentSpanId : null,
      name: item.name,
      kind: item.kind as TraceSpan['kind'],
      startTimeMs: item.startTimeMs,
      durationMs: Math.max(0, item.durationMs),
      source: item.source,
      status: item.status === 'error' ? 'error' : 'ok',
      errorCode: typeof item.errorCode === 'string' ? item.errorCode : null,
      attributes: readAttributes(item.attributes),
    },
  ];
}

/** 读取一条回答的调用记录。只有原提问人能读，其他人得到 404。 */
export async function loadAgentTrace(
  profile: string,
  token: string,
  receiptId: string,
  signal: AbortSignal,
): Promise<TraceReplay> {
  const { data } = await request<unknown>(
    `${prefix(profile)}/agent/receipts/${encodeURIComponent(receiptId)}/trace`,
    token,
    'GET',
    undefined,
    signal,
  );
  const body = data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
  if (!body || typeof body.traceId !== 'string' || !Array.isArray(body.spans))
    throw new ApiError('AGENT_BAD_RESPONSE', agentText.badResponse, copy.c002);
  const spans = body.spans.flatMap(readSpan).sort((a, b) => a.startTimeMs - b.startTimeMs);
  return { traceId: body.traceId, receiptId: typeof body.receiptId === 'string' ? body.receiptId : receiptId, spans };
}
