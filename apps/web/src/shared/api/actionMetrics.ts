// 候选指标比较 API 适配层：封装只读 POST /api/v1/functions/metrics、响应一致性校验及按发布号读取业务目录口径定义。
import { fetchCatalogEntriesInBatches } from './actionExecution';
import type {
  ActionCandidatePage,
  ActionScalar,
  ActionValues,
  CandidateMetricsRequest,
  CandidateMetricsResult,
  CatalogDefinition,
  CatalogFunctionInput,
  CatalogFunctionOutput,
  CatalogRef,
  FunctionIdentity,
  FunctionInputValue,
  FunctionOutputValue,
  ObjectFreshness,
  ObjectKey,
  ObjectRows,
  ObjectValueIssue,
  OptionMetrics,
  PropertyBaseType,
  QueryValue,
  WithheldColumn,
} from './generated/types.gen';
import type { RequestClient } from './requests';

export type ActionCandidateOption = ActionCandidatePage['items'][number];

export type {
  ActionCandidatePage,
  ActionScalar,
  ActionValues,
  CandidateMetricsRequest,
  CandidateMetricsResult,
  CatalogDefinition,
  CatalogFunctionInput,
  CatalogFunctionOutput,
  CatalogRef,
  FunctionIdentity,
  FunctionInputValue,
  FunctionOutputValue,
  ObjectFreshness,
  ObjectKey,
  ObjectRows,
  ObjectValueIssue,
  OptionMetrics,
  PropertyBaseType,
  QueryValue,
  WithheldColumn,
};

export const FUNCTION_METRICS_ENDPOINT = '/api/v1/functions/metrics';

export interface CandidateMetricsCallInput {
  readonly ontology: string;
  readonly group: string;
  readonly release: number;
  readonly dataSnapshot: string;
  readonly optionKeys: readonly string[];
  readonly arguments?: Readonly<Record<string, QueryValue>>;
}

export interface CandidateMetricsCallResponse {
  readonly data: CandidateMetricsResult;
  readonly requestId: string | null;
}

export interface MetricsValidationResult {
  readonly valid: boolean;
  readonly reason?: string;
}

export interface ComparisonCatalogBundle {
  readonly groupDefinition: CatalogDefinition | null;
  readonly actionDefinition: CatalogDefinition | null;
  readonly definitions: readonly CatalogDefinition[];
}

/**
 * 按固定发布号与读取清单调用只读 POST /api/v1/functions/metrics：
 * - 请求体严格仅包含 ontology、group、release、dataSnapshot、optionKeys 与适用 arguments；
 * - 不携带幂等键且禁用自动重试，避免重复生成读取回执。
 */
export async function getCandidateMetrics(
  requestClient: RequestClient,
  input: CandidateMetricsCallInput,
  signal?: AbortSignal,
): Promise<CandidateMetricsCallResponse> {
  const argsEntries = input.arguments ? Object.entries(input.arguments) : [];
  const body: CandidateMetricsRequest = {
    ontology: input.ontology,
    group: input.group,
    release: input.release,
    dataSnapshot: input.dataSnapshot,
    optionKeys: [...input.optionKeys],
    ...(argsEntries.length > 0 ? { arguments: Object.fromEntries(argsEntries) } : {}),
  };

  const response = await requestClient.post<CandidateMetricsResult>(
    FUNCTION_METRICS_ENDPOINT,
    body,
    {
      idempotent: false,
      maxRetries: 0,
      signal,
    },
  );

  const raw = response.data;
  const normalized: CandidateMetricsResult = {
    ...raw,
    rowScope: Array.isArray(raw?.rowScope) ? raw.rowScope : [],
    withheld: Array.isArray(raw?.withheld) ? raw.withheld : [],
    freshness: Array.isArray(raw?.freshness) ? raw.freshness : [],
    issues: Array.isArray(raw?.issues) ? raw.issues : [],
    items: Array.isArray(raw?.items) ? raw.items : [],
  };

  return {
    data: normalized,
    requestId: response.meta.requestId,
  };
}

/** 核对指标响应与发起请求时的发布号、读取清单、可比组 API 名及选项键顺序一一对应。 */
export function validateCandidateMetricsResult(
  result: CandidateMetricsResult,
  expected: {
    readonly group: string;
    readonly release: number;
    readonly dataSnapshot: string;
    readonly optionKeys: readonly string[];
  },
): MetricsValidationResult {
  if (result.release !== expected.release) {
    return { valid: false, reason: '返回结果所属发布版本与当前候选不一致，请重新比较。' };
  }
  if (result.dataSnapshot !== expected.dataSnapshot) {
    return { valid: false, reason: '返回结果所用读取清单与当前候选不一致，请重新比较。' };
  }
  if (result.group?.id !== expected.group) {
    return { valid: false, reason: '返回结果的口径与当前行动可比组不一致，请重新比较。' };
  }
  if (result.items.length !== expected.optionKeys.length) {
    return { valid: false, reason: '返回结果的候选项数量与所选项不匹配，请重新比较。' };
  }
  for (let i = 0; i < expected.optionKeys.length; i += 1) {
    if (result.items[i]?.optionKey !== expected.optionKeys[i]) {
      return { valid: false, reason: '返回结果的候选项顺序与所选项不匹配，请重新比较。' };
    }
  }
  return { valid: true };
}

/**
 * 仅经已发布业务目录（catalog/get）读取指定发布号下的可比口径、行动定义与涉及的对象/属性名称，
 * 不访问建模或草稿接口。
 */
export async function loadComparisonCatalog(
  requestClient: RequestClient,
  params: {
    readonly ontology: string;
    readonly release: number;
    readonly group: string;
    readonly action: string;
    readonly candidateObjectTypes: readonly string[];
  },
  signal?: AbortSignal,
): Promise<ComparisonCatalogBundle> {
  const wave1Refs: CatalogRef[] = [
    { kind: 'function', id: params.group },
    { kind: 'actionType', id: params.action },
  ];
  for (const objType of params.candidateObjectTypes) {
    if (objType.trim()) {
      wave1Refs.push({ kind: 'objectType', id: objType.trim() });
    }
  }

  const wave1 = await fetchCatalogEntriesInBatches(
    requestClient,
    params.ontology,
    wave1Refs,
    params.release,
    signal,
  );

  const allDefs = new Map<string, CatalogDefinition>();
  const seenKeys = new Set<string>(wave1Refs.map((ref) => `${ref.kind}:${ref.id}`));
  const wave2Refs: CatalogRef[] = [];

  const enqueueWave2 = (kind: CatalogRef['kind'], id: string | undefined): void => {
    const trimmed = id?.trim();
    if (!trimmed) {
      return;
    }
    const key = `${kind}:${trimmed}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      wave2Refs.push({ kind, id: trimmed });
    }
  };

  let groupDefinition: CatalogDefinition | null = null;
  let actionDefinition: CatalogDefinition | null = null;

  for (const entry of wave1) {
    const def = entry.definition;
    allDefs.set(`${def.kind}:${def.id}`, def);

    if (def.kind === 'function' && def.id === params.group) {
      groupDefinition = def;
      enqueueWave2('objectType', def.objectType);
      if (def.inputs) {
        for (const inputDef of Object.values(def.inputs)) {
          if (inputDef.source.aggregate?.objectType) {
            enqueueWave2('objectType', inputDef.source.aggregate.objectType);
          }
          if (inputDef.source.objects?.objectType) {
            enqueueWave2('objectType', inputDef.source.objects.objectType);
          }
        }
      }
    } else if (def.kind === 'actionType' && def.id === params.action) {
      actionDefinition = def;
    } else if (def.kind === 'objectType') {
      for (const rel of entry.related) {
        if (rel.kind === 'property') {
          enqueueWave2('property', rel.id);
        }
      }
    }
  }

  if (wave2Refs.length > 0) {
    const wave2 = await fetchCatalogEntriesInBatches(
      requestClient,
      params.ontology,
      wave2Refs,
      params.release,
      signal,
    );
    const wave3Refs: CatalogRef[] = [];
    for (const entry of wave2) {
      const def = entry.definition;
      allDefs.set(`${def.kind}:${def.id}`, def);
      if (def.kind === 'objectType') {
        for (const rel of entry.related) {
          if (rel.kind === 'property') {
            const key = `property:${rel.id}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              wave3Refs.push({ kind: 'property', id: rel.id });
            }
          }
        }
      }
    }
    if (wave3Refs.length > 0) {
      const wave3 = await fetchCatalogEntriesInBatches(
        requestClient,
        params.ontology,
        wave3Refs,
        params.release,
        signal,
      );
      for (const entry of wave3) {
        allDefs.set(`${entry.definition.kind}:${entry.definition.id}`, entry.definition);
      }
    }
  }

  return {
    groupDefinition,
    actionDefinition,
    definitions: Array.from(allDefs.values()),
  };
}
