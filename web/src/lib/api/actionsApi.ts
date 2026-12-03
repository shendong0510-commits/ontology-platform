import { prefix, request } from './api';
import type { Resource } from '@/lib/model/types';

/** 行动定义、请求、执行结果和撤销日志的接口类型。 */
export type ActionValueType = { base: string; array: boolean; objectType?: string };
export interface ActionParameter {
  apiName: string;
  displayName?: string | null;
  description?: string;
  dataType: ActionValueType;
  required: boolean;
  visibility?: 'visible' | 'hidden';
  defaultValue?: { literal: unknown } | null;
  validation?: {
    allowedValues?: unknown[];
    minimum?: string | number;
    maximum?: string | number;
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    maxScale?: number;
  };
  /** 可选值的显示名。 */
  valueLabels?: Record<string, string> | null;
}
export type ActionOperand =
  | { literal: unknown }
  | { parameter: string }
  | { context: 'role' | 'actorId' | 'asOf' | 'submittedAt' }
  | { objectProperty: { parameter: string; property: string } };
/** 规则支持编辑属性、创建或删除对象，以及维护关联。函数计算必须单独使用。 */
export type ActionRule =
  | { kind: 'modifyObject'; targetParameter: string; set: Record<string, ActionOperand> }
  | {
      kind: 'createObject';
      targetParameter: string;
      set?: Record<string, ActionOperand>;
      generatedPrimaryKey?: { prefix: string };
    }
  | { kind: 'deleteObject'; targetParameter: string }
  | { kind: 'setForeignKey'; linkType: string; ownerParameter: string; targetParameter: string | null }
  | { kind: 'addLink'; linkType: string; sourceParameter: string; targetParameter: string }
  | { kind: 'removeLink'; linkType: string; sourceParameter: string; targetParameter: string }
  | {
      kind: 'function';
      function: string;
      implementationVersion: string;
      arguments: Record<string, string>;
      targetParameter: string;
      property: string;
      booleanValues?: { onTrue: unknown; onFalse: unknown };
    };
export type RuleKind = ActionRule['kind'];
export interface ActionCondition {
  op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
  left: ActionOperand;
  right: ActionOperand;
  failureMessage: string;
}
export interface ActionTypeDefinition extends Resource {
  kind: 'actionType';
  parameters: ActionParameter[];
  rules: ActionRule[];
  submissionCriteria: { all: ActionCondition[] };
  toolDescription?: string;
  parameterOrder?: string[];
}
export function isActionType(resource?: Resource): resource is ActionTypeDefinition {
  return resource?.kind === 'actionType' && Array.isArray((resource as Partial<ActionTypeDefinition>).parameters);
}
/** 被“新建对象”规则当作目标的参数：发起时要填新主键，不能从已有对象里选，也不该用当前对象预填。 */
export function createTargets(action?: ActionTypeDefinition): Set<string> {
  return new Set((action?.rules ?? []).flatMap(rule => (rule.kind === 'createObject' ? [rule.targetParameter] : [])));
}

/** 主键由平台生成的新建目标：发起时整个参数都不填。 */
export function generatedTargets(action?: ActionTypeDefinition): Map<string, string> {
  return new Map(
    (action?.rules ?? []).flatMap(rule =>
      rule.kind === 'createObject' && rule.generatedPrimaryKey
        ? [[rule.targetParameter, rule.generatedPrimaryKey.prefix] as const]
        : [],
    ),
  );
}

export function orderedParameters(action: ActionTypeDefinition) {
  const order = action.parameterOrder?.length ? action.parameterOrder : action.parameters.map(param => param.apiName);
  return order.flatMap(name => action.parameters.find(param => param.apiName === name) ?? []);
}

export type ObjectRef = { objectType: string; primaryKey: string | number };
export interface ActionObjectEvidence {
  parameter: string;
  objectType: string;
  primaryKey: string | number;
  objectVersion: string;
  sourceState: { state: string; bound?: boolean; bindingVersion?: number; checkedAt?: string };
  asOf: string | null;
  observedAt: string;
}
export type ObjectState = { generation?: number; properties: Record<string, unknown> } | null;
export type LinkState = { source: ObjectRef; target: ObjectRef } | null;
/** 预览与日志里的一项变化：属性改值、对象新建/删除、关系变化。按有无 kind 与 property 区分。 */
export type ActionChange =
  | {
      kind?: 'modifyObject' | 'function';
      targetParameter: string;
      objectType: string;
      primaryKey: string | number;
      property: string;
      before: unknown;
      after: unknown;
    }
  | {
      kind: 'createObject' | 'deleteObject';
      targetParameter: string;
      objectType: string;
      primaryKey: string | number;
      set?: Record<string, unknown>;
      before: ObjectState;
      after: ObjectState;
    }
  | {
      kind: 'setForeignKey' | 'addLink' | 'removeLink';
      linkType: string;
      owner?: ObjectRef;
      before: LinkState;
      after: LinkState;
    };
/** 函数行动的计算证据。 */
export interface FunctionEvidence {
  implementation: {
    apiName: string;
    signatureVersion: string;
    implementationVersion: string;
    digest: string;
    trustedImplementation?: { id: string; digest: string };
  };
  activeImplementationVersion?: string;
  functionDefinitionVersion?: number;
  parameters: Record<string, unknown>;
  inputs: { parameters: Record<string, unknown>; properties: Record<string, unknown> };
  relationReads: import('./functionsApi').RelationRead[];
  result: unknown;
  returns: { base: string; array: boolean };
}
export interface ActionCriterion {
  index: number;
  passed: boolean;
  reason: string | null;
}
/** 提交时的定义快照：审阅者不必有读元数据权限也能读懂这次请求；定义后来改名也保留原文。 */
export interface DefinitionSnapshot {
  displayName: string;
  description?: string;
  parameters: Record<string, string>;
  objectTypes: Record<string, { displayName: string; properties: Record<string, string> }>;
  criteria: { index: number; description: string; failureMessage: string }[];
}
export interface ActionEvaluation {
  actionType: string;
  actionRid: string;
  definitionVersion: number;
  parameters: Record<string, unknown>;
  objects: ActionObjectEvidence[];
  changes: ActionChange[];
  criteria: ActionCriterion[];
  submittable: boolean;
  digest: string;
  definitionSnapshot?: DefinitionSnapshot | null;
  function?: FunctionEvidence | null;
  /** 平台在预览时固定的提交人和提交时刻，行动可以写入，提交人不能自己填。 */
  submissionContext?: { actorId: string; submittedAt: string } | null;
  propertyInputs?: { parameter: string; property: string; value: unknown }[];
  /** 可选对象没填而跳过的关系规则。 */
  skippedRules?: { index: number; kind: string; parameters: string[]; reason: string }[];
}
export type ActionRequestStatus = 'previewed' | 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'undone';
/** 执行和撤销分别记录日志，保留各自的批次、时间和操作者。 */
export interface ActionLogEntry {
  id: string;
  requestId: string;
  kind: 'execute' | 'undo';
  batchId: number;
  actorId: string;
  createdAt: string;
  digest: string;
  changes: ActionChange[];
  function?: FunctionEvidence | null;
}
export interface ActionRequest extends ActionEvaluation {
  previewId: string;
  status: ActionRequestStatus;
  proposedBy: string;
  previewedAt: string;
  id?: string;
  submittedAt?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  comment?: string;
  expiredAt?: string;
  staleReason?: { code: string; message: string };
  execution?: ActionLogEntry;
  undo?: ActionLogEntry;
  undoEligibility?: { allowed: boolean; reason: string | null; code: string | null };
}
export interface ActionRequestSummary {
  id: string;
  actionType: string;
  actionDisplayName?: string | null;
  definitionVersion: number;
  status: ActionRequestStatus;
  proposedBy: string;
  submittedAt: string;
  digest: string;
  staleReason?: { code: string; message: string };
}

export function createActionsApi(profile: string, token: string) {
  const base = prefix(profile);
  return {
    validate: async (type: string, parameters: Record<string, unknown>, signal?: AbortSignal) =>
      (
        await request<ActionEvaluation>(
          `${base}/actions/${encodeURIComponent(type)}/validate`,
          token,
          'POST',
          { parameters },
          signal,
        )
      ).data,
    preview: async (type: string, parameters: Record<string, unknown>) =>
      (
        await request<ActionRequest>(`${base}/actions/${encodeURIComponent(type)}/preview`, token, 'POST', {
          parameters,
        })
      ).data,
    submit: async (type: string, previewId: string, digest: string) =>
      (
        await request<ActionRequest>(`${base}/actions/${encodeURIComponent(type)}/proposals`, token, 'POST', {
          previewId,
          digest,
        })
      ).data,
    list: async (cursor: string | null, signal?: AbortSignal) =>
      (
        await request<{ items: ActionRequestSummary[]; total: number; pageSize: number; nextCursor: string | null }>(
          `${base}/action-proposals?${new URLSearchParams({ pageSize: '50', ...(cursor ? { cursor } : {}) })}`,
          token,
          'GET',
          undefined,
          signal,
        )
      ).data,
    detail: async (id: string, signal?: AbortSignal) =>
      (
        await request<ActionRequest>(
          `${base}/action-proposals/${encodeURIComponent(id)}`,
          token,
          'GET',
          undefined,
          signal,
        )
      ).data,
    review: async (id: string, decision: 'approve' | 'reject', digest: string, comment: string) =>
      (
        await request<ActionRequest>(`${base}/action-proposals/${encodeURIComponent(id)}/review`, token, 'POST', {
          decision,
          digest,
          comment,
        })
      ).data,
    /** 执行与撤销必须带幂等键：网络结果未知时用同一把键重试，不会重复写入。 */
    execute: async (id: string, digest: string, key: string) =>
      (
        await request<ActionRequest>(
          `${base}/action-proposals/${encodeURIComponent(id)}/execute`,
          token,
          'POST',
          { digest },
          undefined,
          key,
        )
      ).data,
    undo: async (id: string, digest: string, key: string) =>
      (
        await request<ActionRequest>(
          `${base}/action-proposals/${encodeURIComponent(id)}/undo`,
          token,
          'POST',
          { digest },
          undefined,
          key,
        )
      ).data,
    logs: async (id: string, signal?: AbortSignal) =>
      (
        await request<{ items: ActionLogEntry[] }>(
          `${base}/action-proposals/${encodeURIComponent(id)}/logs`,
          token,
          'GET',
          undefined,
          signal,
        )
      ).data,
  };
}

/** 把条件操作数说成人话，用于定义详情与预览里的条件列表。 */
export function describeOperand(
  operand: ActionOperand,
  labels: {
    parameter: (name: string) => string;
    property: (param: string, prop: string) => string;
    context: Record<string, string>;
  },
): string {
  if ('literal' in operand) return JSON.stringify(operand.literal);
  if ('parameter' in operand) return labels.parameter(operand.parameter);
  if ('context' in operand) return labels.context[operand.context] ?? operand.context;
  return labels.property(operand.objectProperty.parameter, operand.objectProperty.property);
}
