// 消费应用表单校验、可编辑范围判定、收窄检测、冲突原因提取与可扩展标签格式化。
import { toUiError } from '../../../shared/api/accessApi';
import type {
  CatalogKind,
  CatalogStatus,
  ConsumerGrant,
  ConsumerPurpose,
  GrantOperation,
} from '../../../shared/api/consumers';
import { ApiProblemError } from '../../../shared/api/requests';
import type {
  DefinitionHit,
  PropertyBaseType,
  PropertyRole,
} from '../../../shared/api/reusable';

export const GRANTABLE_RESOURCE_KINDS = [
  'objectType',
  'linkType',
  'interface',
  'function',
  'query',
  'actionType',
] as const satisfies readonly ConsumerGrant['kind'][];
export type GrantableResourceKind = (typeof GRANTABLE_RESOURCE_KINDS)[number];

export const EDITABLE_GRANT_KINDS = [
  'objectType',
  'linkType',
  'interface',
  'actionType',
] as const satisfies readonly ConsumerGrant['kind'][];
export type EditableGrantKind = (typeof EDITABLE_GRANT_KINDS)[number];

export const OBJECT_INTERFACE_GRANT_OPERATIONS = [
  'read',
  'aggregate',
] as const satisfies readonly GrantOperation[];
export type ObjectInterfaceGrantOperation = (typeof OBJECT_INTERFACE_GRANT_OPERATIONS)[number];

export const LINK_GRANT_OPERATIONS = ['read'] as const satisfies readonly GrantOperation[];
export type LinkGrantOperation = (typeof LINK_GRANT_OPERATIONS)[number];

export const CALL_GRANT_OPERATIONS = ['call'] as const satisfies readonly GrantOperation[];

export const ACTION_GRANT_OPERATIONS = [
  'validate',
  'submit',
] as const satisfies readonly GrantOperation[];
export type ActionGrantOperation = (typeof ACTION_GRANT_OPERATIONS)[number];

export const SUPPORTED_FUNCTION_IMPLEMENTATION_KINDS = [
  'expression',
  'python',
] as const satisfies readonly NonNullable<DefinitionHit['implementationKind']>[];
export type SupportedFunctionImplementationKind =
  (typeof SUPPORTED_FUNCTION_IMPLEMENTATION_KINDS)[number];

export interface ConsumerFormValues {
  apiName: string;
  name: string;
  ownerId: string;
  description: string;
  runUrlTemplate: string;
}

export interface GrantNarrowingDiff {
  removedOperations: GrantOperation[];
  removedProperties: string[];
  isNarrowing: boolean;
}

export interface GrantErrorFeedback {
  message: string;
  requestId: string | null;
  isConflict: boolean;
}

const CONSUMER_PURPOSE_LABELS: Partial<Record<ConsumerPurpose, string>> = {
  app_read: '业务应用读取',
  agent_read: 'Agent 读取',
  submit: '受控提交',
};

const GRANT_KIND_LABELS: Partial<Record<ConsumerGrant['kind'], string>> = {
  objectType: '对象类型',
  linkType: '链接类型',
  interface: '接口',
  function: '函数',
  query: '查询',
  actionType: '行动类型',
};

const CATALOG_KIND_LABELS: Partial<Record<CatalogKind, string>> = {
  objectType: '对象类型',
  property: '属性',
  linkType: '链接类型',
  interface: '接口',
  function: '函数',
  query: '查询',
  actionType: '行动类型',
  sharedProperty: '共享属性',
  valueType: '值类型',
};

const CATALOG_STATUS_LABELS: Partial<Record<CatalogStatus, string>> = {
  recommended: '推荐',
  active: '正式',
  trial: '试用',
  deprecated: '已停用',
};

const OPERATION_LABELS: Partial<Record<GrantOperation, string>> = {
  read: '读取',
  aggregate: '统计',
  call: '调用',
  validate: '预检',
  submit: '提交',
};

const IMPLEMENTATION_LABELS: Partial<
  Record<NonNullable<DefinitionHit['implementationKind']>, string>
> = {
  expression: '表达式',
  python: 'Python',
  view: '视图',
};

const QUERY_OPERATION_LABELS: Partial<Record<NonNullable<DefinitionHit['operation']>, string>> = {
  objects: '明细查询',
  aggregate: '统计查询',
};

const FUNCTION_CATEGORY_LABELS: Partial<Record<NonNullable<DefinitionHit['category']>, string>> = {
  rule: '规则',
  metric: '口径',
};

const BASE_TYPE_LABELS: Partial<Record<PropertyBaseType, string>> = {
  string: '文本',
  integer: '整数',
  decimal: '小数',
  boolean: '布尔',
  date: '日期',
  timestamp: '时间',
};

const PROPERTY_ROLE_LABELS: Partial<Record<PropertyRole, string>> = {
  code: '编码',
  name: '名称',
  status: '状态',
  plannedTime: '计划时间',
  actualTime: '实际时间',
  deadline: '截止时间',
  quantity: '数量',
  amount: '金额',
};

/** 调用统计按 UTC 日汇总。变更记录沿用相同时区，并保留原有的秒精度。 */
export function formatConsumerTime(raw: string, precision: 'minute' | 'second'): string {
  const instant = new Date(raw);
  if (Number.isNaN(instant.getTime())) return raw;
  const end = precision === 'second' ? 19 : 16;
  return instant.toISOString().slice(0, end).replace('T', ' ') + ' UTC';
}

export function formatConsumerPurpose(purpose: ConsumerPurpose): string {
  return CONSUMER_PURPOSE_LABELS[purpose] ?? purpose;
}

export function formatGrantKind(kind: ConsumerGrant['kind']): string {
  return GRANT_KIND_LABELS[kind] ?? kind;
}

export function formatCatalogKind(kind: CatalogKind): string {
  return CATALOG_KIND_LABELS[kind] ?? kind;
}

export function formatCatalogStatus(status: CatalogStatus): string {
  return CATALOG_STATUS_LABELS[status] ?? status;
}

export function formatGrantOperation(operation: GrantOperation): string {
  return OPERATION_LABELS[operation] ?? operation;
}

export function formatAnyGrantOperation(operation: string): string {
  return (OPERATION_LABELS as Record<string, string | undefined>)[operation] ?? operation;
}

/** 一次生成稳定且合法的默认应用 API 名（纯 ASCII 小写字母与数字，避开保留名 self）。 */
export function generateDefaultConsumerApiName(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  let suffix = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      suffix += alphabet[byte % alphabet.length];
    }
  } else {
    const stamp = Date.now().toString(36).slice(-5);
    const rand = Math.floor(Math.random() * 46656)
      .toString(36)
      .padStart(3, 'a')
      .slice(0, 3);
    suffix = `${stamp}${rand}`.replace(/[^a-z0-9]/g, 'a');
  }
  return `app${suffix}`;
}

export function formatImplementationKind(
  kind: NonNullable<DefinitionHit['implementationKind']>,
): string {
  return IMPLEMENTATION_LABELS[kind] ?? kind;
}

export function formatQueryOperation(operation: NonNullable<DefinitionHit['operation']>): string {
  return QUERY_OPERATION_LABELS[operation] ?? operation;
}

export function formatFunctionCategory(category: NonNullable<DefinitionHit['category']>): string {
  return FUNCTION_CATEGORY_LABELS[category] ?? category;
}

export function formatBaseType(baseType: PropertyBaseType): string {
  return BASE_TYPE_LABELS[baseType] ?? baseType;
}

export function formatPropertyRole(role: PropertyRole): string {
  return PROPERTY_ROLE_LABELS[role] ?? role;
}

/** 判定资源种类是否属于当前支持编辑的对象类型、链接类型或接口。 */
export function isEditableGrantKind(kind: ConsumerGrant['kind']): kind is EditableGrantKind {
  return (EDITABLE_GRANT_KINDS as readonly string[]).includes(kind);
}

/** 判定操作是否属于对象类型与接口允许的读取或统计操作。 */
export function isObjectInterfaceGrantOperation(
  operation: GrantOperation,
): operation is ObjectInterfaceGrantOperation {
  return (OBJECT_INTERFACE_GRANT_OPERATIONS as readonly string[]).includes(operation);
}

/** 判定操作是否属于链接类型允许的读取操作。 */
export function isLinkGrantOperation(operation: GrantOperation): operation is LinkGrantOperation {
  return (LINK_GRANT_OPERATIONS as readonly string[]).includes(operation);
}

/** 判定操作是否属于行动类型允许的预检或提交操作。 */
export function isActionGrantOperation(
  operation: GrantOperation,
): operation is ActionGrantOperation {
  return (ACTION_GRANT_OPERATIONS as readonly string[]).includes(operation);
}

/** 判定函数实现种类是否为当前支持的表达式或 Python 实现。 */
export function isSupportedFunctionImplementationKind(
  kind: DefinitionHit['implementationKind'],
): kind is SupportedFunctionImplementationKind {
  return (
    typeof kind === 'string' &&
    (SUPPORTED_FUNCTION_IMPLEMENTATION_KINDS as readonly string[]).includes(kind)
  );
}

/** 仅允许表达式或 Python 函数进入函数开放候选，避免与分摊规则或查询混淆。 */
export function isGrantableFunctionHit(
  item: DefinitionHit,
): item is DefinitionHit & {
  kind: 'function';
  implementationKind: SupportedFunctionImplementationKind;
} {
  return (
    item.kind === 'function' && isSupportedFunctionImplementationKind(item.implementationKind)
  );
}

/** 仅允许视图登记查询进入查询开放候选，避免与普通函数或其他定义混淆。 */
export function isGrantableQueryHit(
  item: DefinitionHit,
): item is DefinitionHit & {
  kind: 'query';
  implementationKind: 'view';
} {
  return item.kind === 'query' && item.implementationKind === 'view';
}

/** 判定已有授权是否可在本页打开编辑弹窗；函数与查询无编辑流，未知资源或未知操作一律只读展示。 */
export function isEditableConsumerGrant(grant: ConsumerGrant): boolean {
  if (!isEditableGrantKind(grant.kind) || grant.operations.length === 0) {
    return false;
  }
  if (grant.kind === 'linkType') {
    return grant.operations.every((op) => isLinkGrantOperation(op));
  }
  if (grant.kind === 'actionType') {
    return grant.operations.every((op) => isActionGrantOperation(op));
  }
  return grant.operations.every((op) => isObjectInterfaceGrantOperation(op));
}

/** 判定已有授权是否可在本页执行撤回；可编辑资源与仅含 call 的函数/查询可撤回，未知资源或未知操作保持只读。 */
export function isRevocableConsumerGrant(grant: ConsumerGrant): boolean {
  if (isEditableConsumerGrant(grant)) {
    return true;
  }
  return (
    (grant.kind === 'function' || grant.kind === 'query') &&
    grant.operations.length > 0 &&
    grant.operations.every((op) => op === 'call')
  );
}

/** 解析开放或撤回授权时的接口错误；若服务端返回具体 fieldErrors.reason，直接作为主提示并保留全部条目。 */
export function parseGrantWriteError(error: unknown, fallback: string): GrantErrorFeedback {
  if (error instanceof ApiProblemError) {
    const seen = new Set<string>();
    const reasons: string[] = [];
    for (const entry of error.problem.fieldErrors) {
      const reason = entry.reason.trim();
      if (!reason || seen.has(reason)) {
        continue;
      }
      seen.add(reason);
      reasons.push(reason);
    }
    const message =
      reasons.length > 0
        ? reasons.join('\n')
        : error.problem.detail || error.problem.title || fallback;
    return {
      message,
      requestId: error.problem.requestId ?? error.meta.requestId ?? null,
      isConflict: false,
    };
  }

  const parsed = toUiError(error, fallback);
  return {
    message: parsed.message,
    requestId: parsed.requestId,
    isConflict: parsed.isConflict,
  };
}

/** 校验可选运行地址模板：须为 HTTPS 且在路径或查询串中恰好包含一个 {run}。 */
export function validateRunUrlTemplate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  if (!trimmed.startsWith('https://')) {
    return '须以 https:// 开头。';
  }

  const placeholderMatches = trimmed.match(/\{run\}/g) ?? [];
  if (placeholderMatches.length !== 1) {
    return '路径或查询串中须恰好包含一个 {run}。';
  }

  const withoutScheme = trimmed.slice('https://'.length);
  const hashIndex = withoutScheme.indexOf('#');
  const beforeHash = hashIndex >= 0 ? withoutScheme.slice(0, hashIndex) : withoutScheme;
  const fragment = hashIndex >= 0 ? withoutScheme.slice(hashIndex) : '';
  if (fragment.includes('{run}')) {
    return '{run} 不能放在片段标识（#）中，请移至路径或查询串。';
  }

  const pathOrQueryStart = beforeHash.search(/[/?]/);
  if (pathOrQueryStart < 0) {
    return '须在路径或查询串中包含 {run}。';
  }

  const hostPart = beforeHash.slice(0, pathOrQueryStart);
  const pathAndQuery = beforeHash.slice(pathOrQueryStart);
  if (hostPart.includes('{run}')) {
    return '{run} 不能放在主机名中，请移至路径或查询串。';
  }
  if (!pathAndQuery.includes('{run}')) {
    return '须在路径或查询串中包含 {run}。';
  }

  const sampleUrl = trimmed.replace('{run}', 'run-sample');
  try {
    const parsed = new URL(sampleUrl);
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      return '请输入有效的 HTTPS 地址。';
    }
  } catch {
    return '地址格式无效，请检查后重试。';
  }

  return null;
}

/** 校验新建或编辑消费应用表单；新建时校验 API 名并禁止保留字 self。 */
export function validateConsumerForm(
  values: ConsumerFormValues,
  mode: 'create' | 'edit',
): Record<string, string> {
  const errors: Record<string, string> = {};

  if (mode === 'create') {
    const apiName = values.apiName.trim();
    if (!apiName) {
      errors.apiName = '请输入 API 名。';
    } else if (apiName.toLowerCase() === 'self') {
      errors.apiName = 'self 为保留名称，请改用其他 API 名。';
    } else if (/\s/.test(apiName)) {
      errors.apiName = 'API 名不能包含空白字符。';
    }
  }

  if (!values.name.trim()) {
    errors.name = '请输入显示名。';
  }

  if (!values.ownerId.trim()) {
    errors.ownerId = '请选择在用负责人。';
  }

  const templateError = validateRunUrlTemplate(values.runUrlTemplate);
  if (templateError) {
    errors.runUrlTemplate = templateError;
  }

  return errors;
}

/** 比较已有授权与拟保存授权，识别操作或属性收窄项以触发风险确认。 */
export function computeGrantNarrowing(
  existing: ConsumerGrant | null,
  nextOperations: readonly GrantOperation[],
  nextProperties: readonly string[] | undefined,
): GrantNarrowingDiff {
  if (!existing) {
    return { removedOperations: [], removedProperties: [], isNarrowing: false };
  }

  const nextOpSet = new Set<GrantOperation>(nextOperations);
  const removedOperations = existing.operations.filter((op) => !nextOpSet.has(op));

  let removedProperties: string[] = [];
  if (existing.kind === 'objectType') {
    const nextPropSet = new Set(nextProperties ?? []);
    removedProperties = existing.properties.filter((propId) => !nextPropSet.has(propId));
  }

  return {
    removedOperations,
    removedProperties,
    isNarrowing: removedOperations.length > 0 || removedProperties.length > 0,
  };
}

/** 按修订号择优获取最新的应用强 ETag。 */
export function resolveLatestConsumerEtag(
  candidates: ReadonlyArray<{ revision: number; etag: string } | null | undefined>,
): string | null {
  let best: { revision: number; etag: string } | null = null;
  for (const item of candidates) {
    if (!item || !item.etag.trim()) {
      continue;
    }
    if (!best || item.revision > best.revision) {
      best = item;
    }
  }
  return best?.etag ?? null;
}

/** 将文本复制到剪贴板，优先使用 Clipboard API 并在受限环境下安全降级。 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 降级到只读临时输入框复制
    }
  }

  if (typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();

  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

/** 将多页分页数据按主键稳定去重合并，保留服务端返回顺序。 */
export function flattenUniqueByKey<TItem>(
  pages: ReadonlyArray<readonly TItem[]> | undefined,
  getKey: (item: TItem) => string,
): TItem[] {
  if (!pages || pages.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: TItem[] = [];
  for (const page of pages) {
    for (const item of page) {
      const key = getKey(item);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(item);
      }
    }
  }
  return result;
}
