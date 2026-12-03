import { ApiError } from '@/lib/api/api';
import { consumerAccessText as text } from '@/lib/text/uiText';

const endpoint = '/mcp/consume';
const clientInfo = { name: 'ontology-platform-connection-check', version: '1.0' };
const handshakeVersion = '2025-11-25';
export const consumptionTools = ['describe_ontology', 'get_type', 'search_objects', 'get_object', 'traverse_link'];

export function consumerConfiguration(origin: string, profile: string) {
  return JSON.stringify(
    {
      transport: 'streamable-http',
      url: origin + endpoint,
      headers: { 'X-Profile-Id': profile, Authorization: 'Bearer <消费令牌>' },
    },
    null,
    2,
  );
}

type Rpc<T> = { jsonrpc?: string; id?: number; result?: T; requestId?: string; error?: { code?: number | string } };
type Handshake = { protocolVersion?: string; capabilities?: { tools?: object } };
type ToolPage = { tools?: { name?: string }[]; nextCursor?: string };
export interface DiagnosticResult {
  version: string;
  tools: string[];
}

function safeLabel(value: unknown, fallback: string) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,48}$/.test(value) ? value : fallback;
}

export async function diagnoseConsumer(
  profile: string,
  secret: string,
  signal: AbortSignal,
): Promise<DiagnosticResult> {
  const timeout = AbortSignal.timeout(10_000);
  const requestSignal = AbortSignal.any([signal, timeout]);
  const headers = new Headers({
    Authorization: `Bearer ${secret}`,
    'X-Profile-Id': profile,
    Accept: 'application/json, text/event-stream',
  });
  let id = 0;

  async function send(method: string, body?: unknown, active = requestSignal) {
    const requestHeaders = new Headers(headers);
    if (body !== undefined) requestHeaders.set('Content-Type', 'application/json');
    try {
      return await fetch(endpoint, {
        method,
        signal: active,
        headers: requestHeaders,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      if (timeout.aborted) throw new ApiError('CLIENT_TIMEOUT', text.timeout, '—');
      throw new ApiError('NETWORK_ERROR', text.networkError, '—');
    }
  }

  async function post<T>(method: string, params: object, notification = false) {
    const requestId = notification ? undefined : ++id;
    const response = await send('POST', { jsonrpc: '2.0', id: requestId, method, params });
    if (notification && response.status === 202) return { result: undefined, response };
    const payload = (await response.json().catch(() => undefined)) as Rpc<T> | undefined;
    if (timeout.aborted) throw new ApiError('CLIENT_TIMEOUT', text.timeout, '—');
    if (!response.ok) {
      const code = safeLabel(payload?.error?.code, `HTTP_${response.status}`);
      const message =
        code === 'TOKEN_INVALID'
          ? text.invalidToken
          : code === 'MCP_ROLE_FORBIDDEN'
            ? text.wrongRole
            : text.responseError;
      throw new ApiError(code, message, safeLabel(payload?.requestId, '—'), response.status);
    }
    if (payload?.jsonrpc !== '2.0' || payload.id !== requestId || !payload.result || notification) {
      const code = typeof payload?.error?.code === 'number' ? String(payload.error.code) : 'MCP_RESULT_INVALID';
      throw new ApiError(code, text.protocolError, '—');
    }
    return { result: payload.result, response };
  }

  try {
    const { result, response } = await post<Handshake>('initialize', {
      protocolVersion: handshakeVersion,
      clientInfo,
      capabilities: {},
    });
    const session = response.headers.get('Mcp-Session-Id');
    if (session) headers.set('Mcp-Session-Id', session);
    if (result?.protocolVersion !== handshakeVersion || !session) {
      throw new ApiError('MCP_HANDSHAKE_INVALID', text.protocolError, '—');
    }
    headers.set('Mcp-Protocol-Version', result.protocolVersion);
    await post('notifications/initialized', {}, true);
    const tools = new Set<string>();
    if (result.capabilities?.tools) {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = (await post<ToolPage>('tools/list', cursor ? { cursor } : {})).result;
        if (!Array.isArray(page?.tools) || page.tools.some(tool => !safeLabel(tool?.name, ''))) {
          throw new ApiError('MCP_RESULT_INVALID', text.protocolError, '—');
        }
        page.tools.forEach(tool => {
          if (tool.name) tools.add(tool.name);
        });
        cursor = page.nextCursor;
        if (cursor) {
          if (seen.has(cursor) || seen.size >= 19) {
            throw new ApiError('MCP_TOOLS_LIST_INCOMPLETE', text.incompleteTools, '—');
          }
          seen.add(cursor);
        }
      } while (cursor);
    }
    return { version: result.protocolVersion, tools: [...tools].sort() };
  } finally {
    if (headers.has('Mcp-Session-Id')) {
      // A cancelled view still releases a successfully opened session. This
      // is bounded cleanup, independent from the cancelled diagnostic read.
      void send('DELETE', undefined, AbortSignal.timeout(2_000)).catch(() => {});
    }
  }
}
