import { prefix, request } from '@/lib/api/api';
import { route } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';

/** 辅助建模任务、模型提供方和草稿的接口类型。 */
export type TaskType = 'draftFromTable' | 'extractFromDocument' | 'improveMetadata' | 'reviewOntology';
export type JobState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type InputRef =
  | { kind: 'table'; sourceId: string; assetId: string; sampleLimit?: number }
  | { kind: 'document' | 'question'; sourceId: string; text: string };
export interface SourceRef {
  sourceId: string;
  locator: string;
}
export interface ModelOperation {
  opId: string;
  op: 'createResource' | 'replaceResource';
  resourceKind: string;
  rationale: string;
  sourceRefs: SourceRef[];
  targetRid?: string;
  expectedResourceVersion?: number;
  value: Resource;
}
export interface ModelObservation {
  severity: 'Warning' | 'Advisory';
  resourceRid: string | null;
  message: string;
  sourceRefs: SourceRef[];
}
export interface RuleResult {
  id: string;
  description: string;
  severity: string;
  status: string;
  findings: { message?: string; path?: string; resourceRid?: string }[];
}
export interface ModelJob {
  id: string;
  taskType: TaskType;
  providerId: string;
  providerKind: string;
  model: string;
  adapterVersion: string;
  state: JobState;
  base_version: number;
  createdAt: string;
  updatedAt?: string;
  durationMs?: number | null;
  selectedResourceRids: string[];
  inputRefs: { kind: string; sourceId: string; rid?: string; assetId?: string; hash?: string; lines?: number }[];
  notice?: string;
  warnings: { code: string; message?: string; omittedCount?: number }[];
  output?: {
    base_version: number;
    summary?: string;
    operations: ModelOperation[];
    observations: ModelObservation[];
  } | null;
  parseResult?: { status: string; ruleId?: string; path?: string; message?: string } | null;
  ruleResults?: RuleResult[];
  changeSetId?: string | null;
  proposalId?: string | null;
  error?: { code: string; message: string; details?: unknown[] } | null;
  outputHash?: string | null;
  promptTemplateVersion?: string;
}
export interface Provider {
  id: string;
  kind: 'mock' | 'httpJson';
  base_url: string | null;
  model: string;
  api_key_env: string | null;
  local_secret_ref: string | null;
  timeoutSeconds: number;
  parameters: {
    temperature: number | null;
    top_p: number | null;
    max_output_tokens: number | null;
    seed: number | null;
  };
  adapterVersion: string;
  secretStatus: string;
  generationEnabled?: boolean;
  notice?: string;
}

/** 移除前的引用影响。 */
export interface RemovalImpact {
  providerId: string;
  configVersion: string;
  referencedJobCount: number;
  activeJobCount: number;
  historicalJobCount: number;
  canRemove: boolean;
  blockedReason: string | null;
}

export function createAssistApi(profile: string, token: string) {
  const base = prefix(profile);
  return {
    jobs: async (cursor: string | null, signal?: AbortSignal) =>
      (
        await request<{ items: ModelJob[]; total: number; nextCursor: string | null }>(
          `${base}/model-jobs?${new URLSearchParams({ pageSize: '30', ...(cursor ? { cursor } : {}) })}`,
          token,
          'GET',
          undefined,
          signal,
        )
      ).data,
    job: async (id: string, signal?: AbortSignal) =>
      (await request<ModelJob>(`${base}/model-jobs/${encodeURIComponent(id)}`, token, 'GET', undefined, signal)).data,
    create: async (
      body: { taskType: TaskType; inputRefs: InputRef[]; selectedResourceRids: string[]; providerId: string },
      key: string,
    ) => (await request<ModelJob>(`${base}/model-jobs`, token, 'POST', body, undefined, key)).data,
    cancel: async (id: string) =>
      (await request<ModelJob>(`${base}/model-jobs/${encodeURIComponent(id)}/cancel`, token, 'POST', {})).data,
    propose: async (id: string, key: string) =>
      (
        await request<{ proposal?: { id: string }; changeSet?: { id: string } }>(
          `${base}/model-jobs/${encodeURIComponent(id)}/proposal`,
          token,
          'POST',
          {},
          undefined,
          key,
        )
      ).data,
    providers: async (signal?: AbortSignal) =>
      (await request<{ items: Provider[] }>(`${base}/model-providers?pageSize=50`, token, 'GET', undefined, signal))
        .data,
    saveProvider: async (provider: Partial<Provider> & { id: string }) =>
      (await request<Provider>(`${base}/model-providers/${encodeURIComponent(provider.id)}`, token, 'PUT', provider))
        .data,
    removalImpact: async (id: string, signal?: AbortSignal) =>
      (
        await request<RemovalImpact>(
          `${base}/model-providers/${encodeURIComponent(id)}/removal-impact`,
          token,
          'GET',
          undefined,
          signal,
        )
      ).data,
    removeProvider: async (id: string, expectedConfigVersion?: string) =>
      (
        await request<RemovalImpact & { removed: boolean }>(
          `${base}/model-providers/${encodeURIComponent(id)}`,
          token,
          'DELETE',
          expectedConfigVersion ? { expectedConfigVersion } : {},
        )
      ).data,
    testProvider: async (id: string, allowNetwork: boolean) =>
      (
        await request<{ status?: string; ok?: boolean; message?: string; [key: string]: unknown }>(
          `${base}/model-providers/${encodeURIComponent(id)}/test`,
          token,
          'POST',
          allowNetwork ? { allowNetwork: true } : {},
        )
      ).data,
  };
}

/** 类型工作区等处的入口：带着选中的定义直接打开“新建任务”。 */
export function assistHref(profile: string, task: TaskType, rids: string[]) {
  return route(profile, 'integrations', { tab: 'assist', task, rids: rids.join(',') });
}
