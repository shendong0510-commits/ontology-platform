// 已发布行动执行 API 适配层：封装说明、候选列表、批量预检、单项预检、带幂等键提交、按意图查证及对象入口行动发现。
import type {
  ActionApplied,
  ActionBatchValidation,
  ActionBatchValidationInput,
  ActionCandidatePage,
  ActionCandidatePageInput,
  ActionChange,
  ActionChecked,
  ActionCheckInput,
  ActionChecks,
  ActionDescription,
  ActionDescriptionInput,
  ActionEffect,
  ActionInvalid,
  ActionOutcome,
  ActionParameterErrors,
  ActionScalar,
  ActionSubmissionInput,
  ActionSubmissionVersion,
  ActionValidation,
  ActionValidationInput,
  ActionValues,
  AllowedValues,
  CatalogDefinition,
  CatalogRef,
  ObjectItem,
  ObjectKey,
  PropertyBaseType,
  WithheldColumn,
} from './generated/types.gen';
import { getCatalogDefinitions } from './objects';
import {
  ApiProblemError,
  buildQueryKey,
  isAbortOrStaleError,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
  StaleSessionResponseError,
} from './requests';

export type {
  ActionApplied,
  ActionBatchValidation,
  ActionBatchValidationInput,
  ActionCandidatePage,
  ActionCandidatePageInput,
  ActionChange,
  ActionChecked,
  ActionCheckInput,
  ActionChecks,
  ActionDescription,
  ActionDescriptionInput,
  ActionEffect,
  ActionInvalid,
  ActionOutcome,
  ActionParameterErrors,
  ActionScalar,
  ActionSubmissionInput,
  ActionSubmissionVersion,
  ActionValidation,
  ActionValidationInput,
  ActionValues,
  AllowedValues,
  CatalogDefinition,
  CatalogRef,
  ObjectItem,
  ObjectKey,
  PropertyBaseType,
  WithheldColumn,
};

export type ActionCandidateItem = ActionCandidatePage['items'][number];
export type ActionBatchValidationItem = ActionBatchValidation['items'][number];

export interface CatalogEntryWithRefs {
  readonly definition: CatalogDefinition;
  readonly requires: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
  readonly related: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
}

export interface CandidateParamDescriptor {
  readonly paramApiName: string;
  readonly targetObjectType: string;
  readonly fromLinkApiName?: string;
}

export type CandidateOriginResolution =
  | { readonly status: 'none' }
  | {
      readonly status: 'resolved';
      readonly originObjectType: string;
      readonly linkName: string;
    }
  | { readonly status: 'unavailable' | 'ambiguous'; readonly reason: string };

export const ACTIONS_EXECUTION_API_PREFIX = '/api/v1/actions';
export const ACTION_DESCRIBE_ENDPOINT = `${ACTIONS_EXECUTION_API_PREFIX}/describe`;
export const ACTION_VALIDATE_ENDPOINT = `${ACTIONS_EXECUTION_API_PREFIX}/validate`;
export const ACTION_CANDIDATES_ENDPOINT = `${ACTIONS_EXECUTION_API_PREFIX}/candidates`;
export const ACTION_VALIDATE_BATCH_ENDPOINT = `${ACTIONS_EXECUTION_API_PREFIX}/validate-batch`;
export const ACTION_SUBMIT_ENDPOINT = `${ACTIONS_EXECUTION_API_PREFIX}/submit`;
export const ACTION_CHECK_ENDPOINT = `${ACTIONS_EXECUTION_API_PREFIX}/check`;

export const ACTION_EXECUTION_RESOURCES = {
  describe: 'actions:describe',
  objectActions: 'actions:object-actions',
} as const;

const CATALOG_BATCH_SIZE = 50;

/** 真实提交与状态查证的客户端主动超时上限（毫秒），避免挂起请求永久锁定弹窗。 */
export const ACTION_SUBMIT_TIMEOUT_MS = 15_000;
export const ACTION_CHECK_TIMEOUT_MS = 10_000;

/** 仅由客户端主动超时触发的错误，与组件卸载、切身份、授权代次变更等外部取消严格区分。 */
export class ActionRequestTimeoutError extends Error {
  readonly operation: 'submit' | 'check';
  readonly timeoutMs: number;

  constructor(operation: 'submit' | 'check', timeoutMs: number) {
    super(operation === 'submit' ? '提交请求超时，正在查证状态。' : '查证请求超时，请再次查证。');
    this.name = 'ActionRequestTimeoutError';
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

async function runWithAbortTimeout<T>(
  operation: 'submit' | 'check',
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const timeoutController = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    timeoutController.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      timeoutController.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer =
    timeoutMs > 0 && !timeoutController.signal.aborted
      ? globalThis.setTimeout(() => {
          timedOut = true;
          timeoutController.abort();
        }, timeoutMs)
      : null;

  try {
    return await run(timeoutController.signal);
  } catch (err) {
    if (
      timedOut &&
      !externalSignal?.aborted &&
      !(err instanceof StaleSessionResponseError)
    ) {
      throw new ActionRequestTimeoutError(operation, timeoutMs);
    }
    throw err;
  } finally {
    if (timer !== null) {
      globalThis.clearTimeout(timer);
    }
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/** 生成单条已发布行动说明查询键（严格按身份、授权代次、本体与发布号隔离）。 */
export function buildActionDescribeQueryKey(
  scope: QueryKeyScope,
  params: {
    readonly ontology: string;
    readonly stableId?: string;
    readonly apiName?: string | null;
    readonly release?: number;
  },
): ScopedQueryKey {
  return buildQueryKey(
    ACTION_EXECUTION_RESOURCES.describe,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: scope.domainId,
      release: scope.release,
      changeSetId: null,
    },
    {
      ontology: params.ontology,
      stableId: params.stableId ?? null,
      apiName: params.apiName ?? null,
      release: params.release ?? null,
    },
  );
}

/** 读取单条已发布行动的运行时定义及当前身份是否可提交（只读 POST）。 */
export async function describeAction(
  requestClient: RequestClient,
  body: ActionDescriptionInput,
  signal?: AbortSignal,
): Promise<ActionDescription> {
  const response = await requestClient.post<ActionDescription>(ACTION_DESCRIBE_ENDPOINT, body, {
    idempotent: false,
    signal,
  });
  return response.data;
}

/** 对已发布行动执行单项预检，返回补齐参数、条件结论、预计变化及合格时的确认凭据（只读 POST）。 */
export async function validateAction(
  requestClient: RequestClient,
  body: ActionValidationInput,
  signal?: AbortSignal,
): Promise<ActionValidation> {
  const response = await requestClient.post<ActionValidation>(ACTION_VALIDATE_ENDPOINT, body, {
    idempotent: false,
    signal,
  });
  const data = response.data;
  return {
    ...data,
    parameters: data?.parameters ?? {},
    conditions: Array.isArray(data?.conditions) ? data.conditions : [],
    parameterErrors: Array.isArray(data?.parameterErrors) ? data.parameterErrors : [],
    objects: data?.objects ?? {},
    changes: Array.isArray(data?.changes) ? data.changes : [],
    rowScope: Array.isArray(data?.rowScope) ? data.rowScope : [],
    withheld: Array.isArray(data?.withheld) ? data.withheld : [],
    freshness: Array.isArray(data?.freshness) ? data.freshness : [],
    issues: Array.isArray(data?.issues) ? data.issues : [],
  };
}

/** 按当前授权与行动候选范围分页列出可选对象，首页返回 total，续页沿用相同上下文与 dataSnapshot（只读 POST）。 */
export async function listActionCandidates(
  requestClient: RequestClient,
  body: ActionCandidatePageInput,
  signal?: AbortSignal,
): Promise<ActionCandidatePage> {
  const response = await requestClient.post<ActionCandidatePage>(ACTION_CANDIDATES_ENDPOINT, body, {
    idempotent: false,
    signal,
  });
  const data = response.data;
  return {
    ...data,
    items: Array.isArray(data?.items)
      ? data.items.map((item) => ({
          ...item,
          properties:
            item?.properties && typeof item.properties === 'object' && !Array.isArray(item.properties)
              ? item.properties
              : {},
        }))
      : [],
    rowScope: Array.isArray(data?.rowScope) ? data.rowScope : [],
    withheld: Array.isArray(data?.withheld) ? data.withheld : [],
    freshness: Array.isArray(data?.freshness) ? data.freshness : [],
    issues: Array.isArray(data?.issues) ? data.issues : [],
  };
}

/** 在同一清单上按选中顺序批量预检 1–50 个候选项，不签发确认凭据（只读 POST）。 */
export async function validateActionsBatch(
  requestClient: RequestClient,
  body: ActionBatchValidationInput,
  signal?: AbortSignal,
): Promise<ActionBatchValidation> {
  const response = await requestClient.post<ActionBatchValidation>(
    ACTION_VALIDATE_BATCH_ENDPOINT,
    body,
    {
      idempotent: false,
      signal,
    },
  );
  const data = response.data;
  return {
    ...data,
    items: Array.isArray(data?.items)
      ? data.items.map((item) => ({
          ...item,
          parameters: item?.parameters ?? {},
          conditions: Array.isArray(item?.conditions) ? item.conditions : [],
          parameterErrors: Array.isArray(item?.parameterErrors) ? item.parameterErrors : [],
        }))
      : [],
    rowScope: Array.isArray(data?.rowScope) ? data.rowScope : [],
    withheld: Array.isArray(data?.withheld) ? data.withheld : [],
    freshness: Array.isArray(data?.freshness) ? data.freshness : [],
    issues: Array.isArray(data?.issues) ? data.issues : [],
  };
}

export interface SubmitActionOptions {
  /** 同一次用户确认的防重幂等键，经 RequestClient 写入 Idempotency-Key 头，重试沿用同一键。 */
  readonly idempotencyKey: string;
  readonly signal?: AbortSignal;
  /** 客户端主动超时（毫秒），省略时默认使用 ACTION_SUBMIT_TIMEOUT_MS。 */
  readonly timeoutMs?: number;
}

/** 提交经用户确认的行动（写 POST，携带 CSRF 与显式幂等键，不自动重试；挂起超时后抛 ActionRequestTimeoutError 转查证）。 */
export async function submitAction(
  requestClient: RequestClient,
  body: ActionSubmissionInput,
  options: SubmitActionOptions,
): Promise<{ outcome: ActionOutcome; idempotentReplayed: boolean }> {
  const response = await runWithAbortTimeout(
    'submit',
    options.timeoutMs ?? ACTION_SUBMIT_TIMEOUT_MS,
    options.signal,
    (signal) =>
      requestClient.post<ActionOutcome>(ACTION_SUBMIT_ENDPOINT, body, {
        idempotent: true,
        idempotencyKey: options.idempotencyKey,
        maxRetries: 0,
        signal,
      }),
  );
  const data = response.data;
  const normalized: ActionOutcome =
    data.status === 'applied'
      ? {
          ...data,
          conditions: Array.isArray(data.conditions) ? data.conditions : [],
          changes: Array.isArray(data.changes) ? data.changes : [],
          withheld: Array.isArray(data.withheld) ? data.withheld : [],
        }
      : {
          ...data,
          conditions: Array.isArray(data.conditions) ? data.conditions : [],
          parameterErrors: Array.isArray(data.parameterErrors) ? data.parameterErrors : [],
        };
  return {
    outcome: normalized,
    idempotentReplayed: response.meta.idempotentReplayed,
  };
}

/** 按意图编号查证行动提交状态（只读 POST，附带主动超时以便无响应时可再次查证）。 */
export async function checkAction(
  requestClient: RequestClient,
  body: ActionCheckInput,
  signal?: AbortSignal,
  timeoutMs: number = ACTION_CHECK_TIMEOUT_MS,
): Promise<ActionChecked> {
  const response = await runWithAbortTimeout('check', timeoutMs, signal, (innerSignal) =>
    requestClient.post<ActionChecked>(ACTION_CHECK_ENDPOINT, body, {
      idempotent: false,
      signal: innerSignal,
    }),
  );
  const data = response.data;
  if (data.status === 'unknown') {
    return data;
  }
  if (data.status === 'applied') {
    return {
      ...data,
      conditions: Array.isArray(data.conditions) ? data.conditions : [],
      changes: Array.isArray(data.changes) ? data.changes : [],
      withheld: Array.isArray(data.withheld) ? data.withheld : [],
      attempts: Array.isArray(data.attempts) ? data.attempts : [],
    };
  }
  return {
    ...data,
    conditions: Array.isArray(data.conditions) ? data.conditions : [],
    parameterErrors: Array.isArray(data.parameterErrors) ? data.parameterErrors : [],
    attempts: Array.isArray(data.attempts) ? data.attempts : [],
  };
}

/** 提取行动定义中声明了 candidates（含空对象）的对象参数信息。 */
export function findCandidateParamInDefinition(
  definition: CatalogDefinition,
): CandidateParamDescriptor | null {
  if (definition.kind !== 'actionType' || !definition.parameters) {
    return null;
  }
  for (const [paramApiName, raw] of Object.entries(definition.parameters)) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const rawCandidates = (raw as { candidates?: unknown }).candidates;
    if (!rawCandidates || typeof rawCandidates !== 'object' || Array.isArray(rawCandidates)) {
      continue;
    }
    const rawObj = (raw as { object?: unknown }).object;
    const targetObjectType =
      rawObj && typeof rawObj === 'object' && typeof (rawObj as { objectType?: unknown }).objectType === 'string'
        ? (rawObj as { objectType: string }).objectType.trim()
        : '';
    if (!targetObjectType) {
      continue;
    }
    const rawFrom = (rawCandidates as { from?: unknown }).from;
    const fromLinkApiName =
      rawFrom && typeof rawFrom === 'object' && typeof (rawFrom as { link?: unknown }).link === 'string'
        ? (rawFrom as { link: string }).link.trim() || undefined
        : undefined;
    return {
      paramApiName,
      targetObjectType,
      fromLinkApiName,
    };
  }
  return null;
}

/**
 * 按目录链接定义精确推导 candidates.from.link 对应的起点对象类型：
 * - 正向：ends.from.apiName === linkApiName 且 to === targetObjectType，起点为 from；
 * - 反向：ends.to.apiName === linkApiName 且 from === targetObjectType，起点为 to。
 * 不按名称臆测；缺链接或存在多个不同起点类型时明确返回不可用/歧义状态。
 */
export function matchCandidateOriginFromLinks(
  targetObjectType: string,
  fromLinkApiName: string,
  linkDefs: readonly CatalogDefinition[],
): CandidateOriginResolution {
  const matched = new Map<string, string>();

  for (const linkDef of linkDefs) {
    if (linkDef.kind !== 'linkType') {
      continue;
    }
    const fromType = linkDef.from?.trim() || '';
    const toType = linkDef.to?.trim() || '';
    const queryable = linkDef.queryable;

    const forwardAllowed = !queryable || queryable.includes('forward');
    if (
      forwardAllowed &&
      fromType &&
      toType === targetObjectType &&
      linkDef.ends?.from?.apiName?.trim() === fromLinkApiName
    ) {
      matched.set(fromType, linkDef.ends.from.name?.trim() || linkDef.name?.trim() || fromLinkApiName);
    }

    const reverseAllowed = !queryable || queryable.includes('reverse');
    if (
      reverseAllowed &&
      toType &&
      fromType === targetObjectType &&
      linkDef.ends?.to?.apiName?.trim() === fromLinkApiName
    ) {
      matched.set(toType, linkDef.ends.to.name?.trim() || linkDef.name?.trim() || fromLinkApiName);
    }
  }

  if (matched.size === 0) {
    return {
      status: 'unavailable',
      reason: '无法从当前授权目录确定候选起点类型，请确认相关链接与起点对象的访问权限。',
    };
  }
  if (matched.size > 1) {
    return {
      status: 'ambiguous',
      reason: '存在多个同名方向链接，当前无法唯一确定候选起点类型。',
    };
  }

  const first = matched.entries().next().value;
  if (!first) {
    return {
      status: 'unavailable',
      reason: '无法从当前授权目录确定候选起点类型。',
    };
  }
  return {
    status: 'resolved',
    originObjectType: first[0],
    linkName: first[1],
  };
}

/** 经 catalog/get 读取行动依赖的链接定义，准确推导声明了 candidates.from.link 的起点对象类型。 */
export async function resolveCandidateOriginType(
  requestClient: RequestClient,
  params: {
    readonly ontology: string;
    readonly actionDefinition: CatalogDefinition;
    readonly release?: number;
  },
  signal?: AbortSignal,
): Promise<CandidateOriginResolution> {
  const candidateParam = findCandidateParamInDefinition(params.actionDefinition);
  if (!candidateParam?.fromLinkApiName) {
    return { status: 'none' };
  }

  const actionEntries = await fetchCatalogEntriesInBatches(
    requestClient,
    params.ontology,
    [{ kind: 'actionType', id: params.actionDefinition.id }],
    params.release,
    signal,
  );
  const actionEntry = actionEntries.find(
    (entry) =>
      entry.definition.kind === 'actionType' && entry.definition.id === params.actionDefinition.id,
  );
  if (!actionEntry) {
    return {
      status: 'unavailable',
      reason: '无法读取当前行动的目录依赖，请确认访问权限后重试。',
    };
  }

  const linkRefs: CatalogRef[] = [];
  for (const dep of [...actionEntry.requires, ...actionEntry.related]) {
    if (dep.kind === 'linkType' && dep.id.trim()) {
      linkRefs.push({ kind: 'linkType', id: dep.id.trim() });
    }
  }
  if (linkRefs.length === 0) {
    return {
      status: 'unavailable',
      reason: '当前授权目录未包含候选所依赖的链接定义，无法选择起点。',
    };
  }

  const linkEntries = await fetchCatalogEntriesInBatches(
    requestClient,
    params.ontology,
    linkRefs,
    params.release,
    signal,
  );
  return matchCandidateOriginFromLinks(
    candidateParam.targetObjectType,
    candidateParam.fromLinkApiName,
    linkEntries.map((entry) => entry.definition),
  );
}

/** 判断某行动定义是否确实以指定对象类型作为输入参数（target 或对象参数）。 */
export function doesActionAcceptObjectTypeInput(
  definition: CatalogDefinition,
  objectTypeApiName: string,
): boolean {
  if (definition.kind !== 'actionType' || !definition.parameters) {
    return false;
  }
  for (const raw of Object.values(definition.parameters)) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const obj = (raw as { object?: unknown }).object;
    if (
      obj &&
      typeof obj === 'object' &&
      (obj as { objectType?: unknown }).objectType === objectTypeApiName
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 发现指定已发布对象类型下当前成员可提交的行动：
 * 1. 通过 catalog/get 取该对象类型的 related 中 kind === 'actionType' 项；
 * 2. 逐项调用 POST /api/v1/actions/describe 核验 submittable 与非停用（含 trial）；
 * 3. 保留确实以该类型为对象输入参数，或其声明的 candidates.from.link 经授权目录解析后起点为该类型的行动。
 */
export async function discoverSubmittableActionsForObjectType(
  requestClient: RequestClient,
  params: {
    readonly ontology: string;
    readonly objectTypeApiName: string;
    readonly release?: number;
  },
  signal?: AbortSignal,
): Promise<ActionDescription[]> {
  const { ontology, objectTypeApiName, release } = params;
  if (!ontology.trim() || !objectTypeApiName.trim()) {
    return [];
  }

  const catalogRes = await getCatalogDefinitions(
    requestClient,
    {
      ontology,
      ...(release !== undefined ? { release } : {}),
      refs: [{ kind: 'objectType', id: objectTypeApiName }],
    },
    signal,
  );
  const objEntry = catalogRes.items.find(
    (entry) => entry.definition.kind === 'objectType' && entry.definition.id === objectTypeApiName,
  );
  const actionIds = Array.from(
    new Set(
      (objEntry?.related ?? [])
        .filter((rel) => rel.kind === 'actionType' && rel.id.trim().length > 0)
        .map((rel) => rel.id.trim()),
    ),
  );
  if (actionIds.length === 0) {
    return [];
  }

  const described = await Promise.all(
    actionIds.map(async (actionId): Promise<ActionDescription | null> => {
      try {
        const desc = await describeAction(
          requestClient,
          {
            ontology,
            action: actionId,
            ...(release !== undefined ? { release } : {}),
          },
          signal,
        );
        if (
          !desc.submittable ||
          desc.definition.kind !== 'actionType' ||
          desc.definition.status === 'deprecated'
        ) {
          return null;
        }
        return desc;
      } catch (err) {
        if (isAbortOrStaleError(err)) {
          throw err;
        }
        return null;
      }
    }),
  );

  const submittableDescriptions = described.filter(
    (item): item is ActionDescription => item !== null,
  );
  if (submittableDescriptions.length === 0) {
    return [];
  }

  const acceptedIds = new Set<string>();
  const originCheckCandidates: Array<{
    readonly desc: ActionDescription;
    readonly candidateParam: CandidateParamDescriptor;
  }> = [];

  for (const desc of submittableDescriptions) {
    if (doesActionAcceptObjectTypeInput(desc.definition, objectTypeApiName)) {
      acceptedIds.add(desc.definition.id);
      continue;
    }
    const candidateParam = findCandidateParamInDefinition(desc.definition);
    if (candidateParam?.fromLinkApiName) {
      originCheckCandidates.push({ desc, candidateParam });
    }
  }

  if (originCheckCandidates.length > 0) {
    try {
      const actionEntries = await fetchCatalogEntriesInBatches(
        requestClient,
        ontology,
        originCheckCandidates.map((item) => ({
          kind: 'actionType' as const,
          id: item.desc.definition.id,
        })),
        release,
        signal,
      );
      const entryByActionId = new Map<string, CatalogEntryWithRefs>();
      const linkRefs: CatalogRef[] = [];
      for (const entry of actionEntries) {
        if (entry.definition.kind === 'actionType') {
          entryByActionId.set(entry.definition.id, entry);
          for (const dep of [...entry.requires, ...entry.related]) {
            if (dep.kind === 'linkType' && dep.id.trim()) {
              linkRefs.push({ kind: 'linkType', id: dep.id.trim() });
            }
          }
        }
      }

      if (linkRefs.length > 0) {
        const linkEntries = await fetchCatalogEntriesInBatches(
          requestClient,
          ontology,
          linkRefs,
          release,
          signal,
        );
        const linkDefById = new Map<string, CatalogDefinition>();
        for (const entry of linkEntries) {
          if (entry.definition.kind === 'linkType') {
            linkDefById.set(entry.definition.id, entry.definition);
          }
        }

        for (const { desc, candidateParam } of originCheckCandidates) {
          if (!candidateParam.fromLinkApiName) {
            continue;
          }
          const actionEntry = entryByActionId.get(desc.definition.id);
          if (!actionEntry) {
            continue;
          }
          const actionLinkDefs: CatalogDefinition[] = [];
          for (const dep of [...actionEntry.requires, ...actionEntry.related]) {
            if (dep.kind === 'linkType') {
              const def = linkDefById.get(dep.id);
              if (def) {
                actionLinkDefs.push(def);
              }
            }
          }
          const resolved = matchCandidateOriginFromLinks(
            candidateParam.targetObjectType,
            candidateParam.fromLinkApiName,
            actionLinkDefs,
          );
          if (resolved.status === 'resolved' && resolved.originObjectType === objectTypeApiName) {
            acceptedIds.add(desc.definition.id);
          }
        }
      }
    } catch (err) {
      if (isAbortOrStaleError(err)) {
        throw err;
      }
      // 无法核实目录链接起点时不猜测，不放开未核实行动
    }
  }

  return submittableDescriptions.filter((desc) => acceptedIds.has(desc.definition.id));
}

/**
 * 为已发布的行动类型详情页解析可执行说明：
 * - 已有 API 名时直接调用 describe；
 * - 普通业务视角仅有稳定 ID 时，通过 catalog/get(actionType, stableId) 获取外部 definition.id；拿不到返回 null，不按名称猜测。
 */
export async function resolvePublishedActionDescription(
  requestClient: RequestClient,
  params: {
    readonly ontology: string;
    readonly stableId: string;
    readonly apiName?: string | null;
  },
  signal?: AbortSignal,
): Promise<ActionDescription | null> {
  const ontology = params.ontology.trim();
  if (!ontology) {
    return null;
  }

  let resolvedApiName = params.apiName?.trim() || '';
  if (!resolvedApiName) {
    if (!params.stableId.trim()) {
      return null;
    }
    try {
      const cat = await getCatalogDefinitions(
        requestClient,
        {
          ontology,
          refs: [{ kind: 'actionType', id: params.stableId.trim() }],
        },
        signal,
      );
      const matched = cat.items.find((entry) => entry.definition.kind === 'actionType');
      resolvedApiName = matched?.definition.id?.trim() || '';
    } catch (err) {
      if (isAbortOrStaleError(err)) {
        throw err;
      }
      return null;
    }
  }

  if (!resolvedApiName) {
    return null;
  }

  try {
    const desc = await describeAction(
      requestClient,
      { ontology, action: resolvedApiName },
      signal,
    );
    if (
      !desc.submittable ||
      desc.definition.kind !== 'actionType' ||
      desc.definition.status === 'deprecated'
    ) {
      return null;
    }
    return desc;
  } catch (err) {
    if (isAbortOrStaleError(err)) {
      throw err;
    }
    return null;
  }
}

/** 分批经 catalog/get 补取引用定义、直接依赖 requires 与关联项 related，支持单次最多 50 项上限。 */
export async function fetchCatalogEntriesInBatches(
  requestClient: RequestClient,
  ontology: string,
  refs: readonly CatalogRef[],
  release?: number,
  signal?: AbortSignal,
): Promise<CatalogEntryWithRefs[]> {
  const deduped: CatalogRef[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = `${ref.kind}:${ref.id}`;
    if (ref.id.trim() && !seen.has(key)) {
      seen.add(key);
      deduped.push({ kind: ref.kind, id: ref.id.trim() });
    }
  }
  if (deduped.length === 0) {
    return [];
  }

  const out: CatalogEntryWithRefs[] = [];
  for (let offset = 0; offset < deduped.length; offset += CATALOG_BATCH_SIZE) {
    const batch = deduped.slice(offset, offset + CATALOG_BATCH_SIZE);
    const res = await getCatalogDefinitions(
      requestClient,
      {
        ontology,
        ...(release !== undefined ? { release } : {}),
        refs: batch,
      },
      signal,
    );
    for (const entry of res.items) {
      out.push({
        definition: entry.definition,
        requires: entry.requires ?? [],
        related: entry.related ?? [],
      });
    }
  }
  return out;
}

/** 判断提交失败是否属于结果不确定（客户端超时、网络断开、网关超时等），需先调 /actions/check 查证而不能盲目重试。 */
export function isUncertainSubmissionError(err: unknown): boolean {
  if (err instanceof ActionRequestTimeoutError) {
    return true;
  }
  if (isAbortOrStaleError(err)) {
    return false;
  }
  if (!(err instanceof ApiProblemError)) {
    return true;
  }
  const { status, code } = err.problem;
  if (status === 0 || status === 408 || status === 502 || status === 504) {
    return true;
  }
  if (status >= 500 && code !== 'data_not_ready') {
    return true;
  }
  return code === 'timeout' || code === 'query_timeout' || code === 'network_error';
}
