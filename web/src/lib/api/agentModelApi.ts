import { ApiError, prefix, request } from '@/lib/api/api';
import { copy } from '@/lib/text/uiText';
import { agentModelText } from '@/lib/text/agentModelText';

/**
 * 业务问答模型的接口类型。对话页读可选模型，管理员读写和测试配置。
 * API Key 只出现在测试和保存的请求体里；读取结果只说明是否已配置。
 */

/** 对话页能选的模型，只带业务人员需要的字段。 */
export interface AgentModelOption {
  /** 服务端给的稳定引用，首问时作为 modelRef 发回。 */
  ref: string;
  /** 管理员设置的显示名，例如「DeepSeek Pro」。 */
  label: string;
  /** 提供方显示名，例如「DeepSeek 官方」。 */
  provider?: string;
  reasoning?: ReasoningOptions;
}

const efforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof efforts)[number];
export interface ReasoningOptions {
  levels: ReasoningEffort[];
  defaultLevel?: ReasoningEffort;
}

export function readEffort(value: unknown): ReasoningEffort | undefined {
  return efforts.find(level => level === value);
}

function readReasoning(value: unknown): ReasoningOptions | undefined {
  const data = record(value);
  if (!data || !Array.isArray(data.levels)) return undefined;
  const levels = [...new Set(data.levels.map(readEffort).filter((level): level is ReasoningEffort => !!level))];
  const dflt = readEffort(data.defaultLevel);
  return { levels, defaultLevel: dflt && levels.includes(dflt) ? dflt : undefined };
}

export interface AgentModelList {
  models: AgentModelOption[];
  /** 新对话默认用的模型；还没配置时为 null。 */
  defaultModelRef: string | null;
}

export type ModelProviderKind = 'deepseek' | 'openaiCompatible';

/** 后端提供的服务预设。DeepSeek 带官方地址和候选模型；兼容接口由管理员手填。 */
export interface ModelPreset {
  kind: ModelProviderKind;
  label: string;
  baseUrl?: string;
  models: { modelId: string; label: string }[];
}

export interface SavedModel {
  ref: string;
  modelId: string;
  label: string;
  enabled: boolean;
  reasoning?: ReasoningOptions;
}

export interface ModelSettings {
  /** 首次部署、还没保存过时为 null。 */
  provider: { kind: ModelProviderKind; baseUrl: string; apiKeyConfigured: boolean } | null;
  models: SavedModel[];
  defaultModelRef: string | null;
  /** 保存时带回，用来发现别人已经改过。从未保存时为 0。 */
  revision: number;
  updatedAt?: string;
  updatedBy?: string;
  presets: ModelPreset[];
}

export interface ModelProviderInput {
  kind: ModelProviderKind;
  baseUrl: string;
  /** 只在新填或更换时带上；省略表示沿用已保存的密钥，前提是服务地址没变。 */
  apiKey?: string;
}

export interface ModelSettingsInput {
  revision: number;
  provider: ModelProviderInput;
  models: { modelId: string; label: string; enabled: boolean; reasoning?: ReasoningOptions }[];
  defaultModelId: string;
}

export interface ModelTestInput {
  provider: ModelProviderInput;
  models: { modelId: string }[];
}

export type ConnectionStatus = 'ok' | 'authFailed' | 'unreachable' | 'failed';
export type ModelCheckStatus = 'ok' | 'notFound' | 'toolsUnsupported' | 'failed' | 'skipped';

export interface ModelTestResult {
  testedAt: string;
  connection: { status: ConnectionStatus; message?: string; latencyMs?: number };
  models: {
    modelId: string;
    status: ModelCheckStatus;
    message?: string;
    latencyMs?: number;
    reasoning?: ReasoningOptions;
  }[];
}

/** 新接口可能还没上线。只有后端明确说路由不存在时才算未接通，其他错误照常报出。 */
export type Availability<T> = { available: true; data: T; requestId: string } | { available: false };

export function routeMissing(error: unknown) {
  return (
    error instanceof ApiError &&
    ((error.status === 404 && error.code === 'ROUTE_NOT_FOUND') || error.status === 405 || error.status === 501)
  );
}

const kinds = new Set<ModelProviderKind>(['deepseek', 'openaiCompatible']);
const connectionStates = new Set<ConnectionStatus>(['ok', 'authFailed', 'unreachable', 'failed']);
const modelStates = new Set<ModelCheckStatus>(['ok', 'notFound', 'toolsUnsupported', 'failed', 'skipped']);
const text = (value: unknown): value is string => typeof value === 'string';
const filled = (value: unknown): value is string => text(value) && value.trim() !== '';
const optional = (value: unknown) => (filled(value) ? value : undefined);
const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const list = (value: unknown) => (Array.isArray(value) ? value : []);
const bad = () => new ApiError('AGENT_MODEL_BAD_RESPONSE', agentModelText.badResponse, copy.c002);

export function readModelList(value: unknown): AgentModelList {
  const data = record(value);
  if (!data || !Array.isArray(data.models)) throw bad();
  const models = data.models.flatMap(item => {
    const model = record(item);
    return model && filled(model.ref) && filled(model.label)
      ? [
          {
            ref: model.ref,
            label: model.label,
            provider: optional(model.provider),
            reasoning: readReasoning(model.reasoning),
          },
        ]
      : [];
  });
  const fallback = models[0]?.ref ?? null;
  const preferred = optional(data.defaultModelRef);
  return {
    models,
    // 默认模型不在列表里时取第一个，页面总能显示一个可发送的选择。
    defaultModelRef: preferred && models.some(model => model.ref === preferred) ? preferred : fallback,
  };
}

function readPresets(value: unknown): ModelPreset[] {
  return list(value).flatMap(item => {
    const preset = record(item);
    if (!preset || !kinds.has(preset.kind as ModelProviderKind) || !filled(preset.label)) return [];
    return [
      {
        kind: preset.kind as ModelProviderKind,
        label: preset.label,
        baseUrl: optional(preset.baseUrl),
        models: list(preset.models).flatMap(entry => {
          const model = record(entry);
          return model && filled(model.modelId)
            ? [{ modelId: model.modelId, label: optional(model.label) ?? model.modelId }]
            : [];
        }),
      },
    ];
  });
}

export function readModelSettings(value: unknown): ModelSettings {
  const data = record(value);
  if (!data || typeof data.revision !== 'number') throw bad();
  const provider = record(data.provider);
  return {
    provider:
      provider && kinds.has(provider.kind as ModelProviderKind) && text(provider.baseUrl)
        ? {
            kind: provider.kind as ModelProviderKind,
            baseUrl: provider.baseUrl,
            apiKeyConfigured: provider.apiKeyConfigured === true,
          }
        : null,
    models: list(data.models).flatMap(item => {
      const model = record(item);
      return model && filled(model.ref) && filled(model.modelId)
        ? [
            {
              ref: model.ref,
              modelId: model.modelId,
              label: optional(model.label) ?? model.modelId,
              enabled: model.enabled !== false,
              reasoning: readReasoning(model.reasoning),
            },
          ]
        : [];
    }),
    defaultModelRef: optional(data.defaultModelRef) ?? null,
    revision: data.revision,
    updatedAt: optional(data.updatedAt),
    updatedBy: optional(data.updatedBy),
    presets: readPresets(data.presets),
  };
}

export function readTestResult(value: unknown): ModelTestResult {
  const data = record(value);
  const connection = record(data?.connection);
  if (!data || !connection || !connectionStates.has(connection.status as ConnectionStatus)) throw bad();
  return {
    testedAt: optional(data.testedAt) ?? new Date().toISOString(),
    connection: {
      status: connection.status as ConnectionStatus,
      message: optional(connection.message),
      latencyMs: number(connection.latencyMs),
    },
    models: list(data.models).flatMap(item => {
      const model = record(item);
      return model && filled(model.modelId) && modelStates.has(model.status as ModelCheckStatus)
        ? [
            {
              modelId: model.modelId,
              status: model.status as ModelCheckStatus,
              reasoning: readReasoning(model.reasoning),
              message: optional(model.message),
              latencyMs: number(model.latencyMs),
            },
          ]
        : [];
    }),
  };
}

async function optionalRoute<T>(
  load: () => Promise<{ data: unknown; requestId: string }>,
  read: (value: unknown) => T,
) {
  try {
    const envelope = await load();
    return { available: true as const, data: read(envelope.data), requestId: envelope.requestId };
  } catch (error) {
    if (routeMissing(error)) return { available: false as const };
    throw error;
  }
}

const base = (profile: string) => prefix(profile) + '/agent';

/** GET /agent/models：对话页可选的模型和默认模型。 */
export function loadAgentModels(
  profile: string,
  token: string,
  signal: AbortSignal,
): Promise<Availability<AgentModelList>> {
  return optionalRoute(
    () => request<unknown>(base(profile) + '/models', token, 'GET', undefined, signal),
    readModelList,
  );
}

/** GET /agent/model-settings：管理员读配置。密钥只返回是否已配置。 */
export function loadModelSettings(
  profile: string,
  token: string,
  signal: AbortSignal,
): Promise<Availability<ModelSettings>> {
  return optionalRoute(
    () => request<unknown>(base(profile) + '/model-settings', token, 'GET', undefined, signal),
    readModelSettings,
  );
}

/** PUT /agent/model-settings：保存配置，revision 不一致时服务端返回 409。 */
export async function saveModelSettings(profile: string, token: string, body: ModelSettingsInput) {
  const envelope = await request<unknown>(
    base(profile) + '/model-settings',
    token,
    'PUT',
    body,
    undefined,
    crypto.randomUUID(),
  );
  return { settings: readModelSettings(envelope.data), requestId: envelope.requestId };
}

/** POST /agent/model-settings/test：测试表单当前的配置，可以还没保存。请求里没有业务问题或业务记录。 */
export async function testModelSettings(profile: string, token: string, body: ModelTestInput, signal: AbortSignal) {
  const envelope = await request<unknown>(base(profile) + '/model-settings/test', token, 'POST', body, signal);
  return { result: readTestResult(envelope.data), requestId: envelope.requestId };
}
