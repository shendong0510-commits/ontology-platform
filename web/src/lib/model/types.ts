export type Kind =
  | 'objectType'
  | 'property'
  | 'linkType'
  | 'typeGroup'
  | 'actionType'
  | 'interfaceType'
  | 'sharedPropertyType'
  | 'valueType'
  | 'functionSignature';
export interface Common {
  kind: string;
  rid: string;
  apiName: string;
  displayName: string;
  description: string;
  aliases: string[];
  status: string;
  owner: string;
  protected: boolean;
  version: number;
}
export interface ValueReference {
  apiName: string;
  version: string;
}
export type ValueScalar = string | number | boolean;
export interface ValueConstraints {
  minimum?: string | number;
  maximum?: string | number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  allowedValues?: ValueScalar[];
  maxScale?: number;
}
export interface ValueRelease {
  valueVersion: string;
  baseType: string;
  constraints: ValueConstraints;
}
/** 属性由已发布函数的精确实现计算；对象参数固定为当前对象，标量取同对象属性或常量。 */
export type DerivedInput = { object: true } | { property: string } | { literal: unknown };
export interface DerivedConfig {
  function: string;
  implementationVersion: string;
  inputs: Record<string, DerivedInput>;
}
export interface PropertyShape {
  apiName: string;
  displayName: string;
  description: string;
  dataType: { base: string; array: boolean };
  required: boolean;
  visibility: string;
  sharedPropertyType: string | null;
  valueType: ValueReference | null;
  /** 消费接口随属性带出的代码显示名。 */
  valueLabels?: Record<string, string> | null;
  derived?: DerivedConfig | null;
}
/**
 * 属性在业务上承担的角色。检索按名称和编码决定是否纠正错字；
 * 问答按角色找来源、记录号和时间字段，不按字段名猜。
 */
export type SemanticRole =
  'name' | 'identifier' | 'sourceSystem' | 'sourceRecordId' | 'occurredAt' | 'knowledgeTime' | 'plannedAt';
export interface Property extends Common, PropertyShape {
  kind: 'property';
  /** 对象检索和 Agent 能否按这个属性的值找到对象。未开启时省略。 */
  searchable?: boolean;
  /** 未指定时省略，不写 null。 */
  semanticRole?: SemanticRole;
}
export interface InterfaceProperty extends PropertyShape {
  rid?: never;
}
export interface InterfaceLinkConstraint {
  apiName: string;
  displayName: string;
  description: string;
  targetKind: 'objectType' | 'interfaceType';
  target: string;
  cardinality: 'ONE' | 'MANY';
  required: boolean;
}
export interface InterfaceImplementation {
  interfaceType: string;
  propertyMapping: Record<string, string>;
  linkMapping?: Record<string, string> | null;
  actionMapping?: Record<string, string> | null;
}
export interface Side {
  apiName: string;
  displayName: string;
  cardinality: 'ONE' | 'MANY';
}
export interface Resource extends Common {
  icon?: string;
  objectBacking?: { objectType: string; sourceLink: string; targetLink: string };
  properties?: (Property | InterfaceProperty)[];
  primaryKey?: string;
  titleProperty?: string;
  implements?: InterfaceImplementation[];
  capabilities?: Record<string, unknown>;
  source?: string;
  target?: string;
  sourceToTarget?: Side;
  targetToSource?: Side;
  members?: string[];
  color?: string;
  displayOrder?: number;
  dataType?: Property['dataType'];
  visibility?: string;
  valueType?: ValueReference | null;
  valueVersion?: string;
  baseType?: string;
  constraints?: ValueConstraints;
  releases?: ValueRelease[];
  /** 值类型里代码的显示名。 */
  valueLabels?: Record<string, string> | null;
}
export interface InterfaceDefinition extends Resource {
  kind: 'interfaceType';
  properties: InterfaceProperty[];
  extends: string[];
  linkConstraints: InterfaceLinkConstraint[];
  actionConstraints: [];
}
export function isInterfaceDefinition(resource?: Resource): resource is InterfaceDefinition {
  return resource?.kind === 'interfaceType';
}
export function objectProperties(resource?: Resource): Property[] {
  return resource?.kind === 'objectType'
    ? (resource.properties ?? []).filter((prop): prop is Property => !!prop.rid)
    : [];
}
/**
 * 校验结果用 `/properties/<序号>/…` 指提交版本里的第几个属性。
 * 按这份文档的属性顺序换成属性 RID，之后再调序也能找回原来那一行。
 */
export function propertyPath(path: string, resource?: Resource) {
  const match = /^\/properties\/(\d+)(\/.*)?$/.exec(path);
  const rid = match && resource?.kind === 'objectType' ? resource.properties?.[Number(match[1])]?.rid : undefined;
  return match && rid ? `/properties/${rid}${match[2] ?? ''}` : path;
}
export interface SharedProperty extends Resource {
  kind: 'sharedPropertyType';
  dataType: Property['dataType'];
  visibility: string;
  valueType: ValueReference | null;
}
export interface ValueType extends Resource, ValueRelease {
  kind: 'valueType';
  valueVersion: string;
  baseType: string;
  constraints: ValueConstraints;
}
/** 按对象主键对齐的来源。只有历史覆盖模式包含优先级和回退策略。 */
export interface ColumnSource {
  assetId: string;
  expectedSchemaVersion: number;
  keyColumn: string;
  propertyMappings: Record<string, string>;
  priority?: number;
  missingRow?: 'skip' | 'error';
  nullValue?: 'fallback' | 'keep';
}
export interface Binding extends Common {
  sourceMode?: 'sharedPrimaryKey';
  columnSources?: ColumnSource[] | null;
  kind: 'binding';
  bindingKind: 'object' | 'link';
  target: string;
  readMode: 'virtual' | 'materialized';
  enabled: boolean;
  assetId?: string | null;
  expectedSchemaVersion?: number | null;
  propertyMappings?: Record<string, string> | null;
  primaryKey?: { property: string; column: string } | null;
  title?: { property: string; column: string } | null;
  mode?: 'foreignKey' | 'associationTable' | null;
  foreignKey?: { objectType: string; property: string; end?: 'source' | 'target' } | null;
  sourceColumn?: string | null;
  targetColumn?: string | null;
}
export interface Operation {
  opId: string;
  op: string;
  rationale: string;
  sourceRefs: { sourceId: string; locator: string }[];
  resourceKind?: string;
  targetRid?: string;
  objectTypeRid?: string;
  expectedResourceVersion?: number;
  value?: Resource | Property | Binding | import('./scopeTypes').ConsumptionScope;
  members?: string[];
}
export interface ChangeSet {
  id: string;
  actorId: string;
  source: string;
  summary: string;
  base_version: number;
  revision: number;
  state: string;
  operations: Operation[];
  observations: unknown[];
  activeProposal: string | null;
  validationRun: string | null;
  digest: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface Grant {
  tokenId: string;
  token: string;
  actorId: string;
  role: string;
  operations: string[];
  expiresAt?: string;
  profileId?: string;
  scopeRid?: string;
  scopeName?: string;
}
export interface Identity {
  tokenId: string;
  actorId: string;
  role: string;
  source: string;
  operations: string[];
  profileId: string;
}
export interface Envelope<T> {
  data: T;
  readContext: { profileId: string; ontologyVersion: number };
  warnings: unknown[];
  requestId: string;
}
export interface PageData<T> {
  items: T[];
  total: number;
  nextCursor: string | null;
}
export interface Finding {
  resourceRid: string | null;
  path: string;
  message: string;
  suggestedFix?: string;
}
export interface Rule {
  id: string;
  severity: string;
  status: string;
  description: string;
  reason: string;
  findings: Finding[];
}
export interface Difference {
  resourceRid: string;
  path: string;
  before: unknown;
  after: unknown;
}
export interface Diff {
  diff: Difference[];
  stale: boolean;
  operations: Operation[];
}
export interface Report {
  id: string;
  valid: boolean;
  ledger: Rule[];
  diff: Difference[];
  candidate: Resource[];
  digest: string;
  base_version: number;
  bindingChecks?: import('./bindingTypes').BindingCheck[];
}
export interface Review {
  id: string;
  decision: string;
  comment: string;
  reviewerId: string;
  reviewedAt: string;
  acknowledgedWarnings: string[];
}
export interface Proposal {
  id: string;
  changeSetId: string;
  revision: number;
  digest: string;
  status: string;
  validationRun: string;
  createdAt: string;
  reviews?: Review[];
}
export interface HistoryRow {
  resourceRid: string;
  version: number;
  deleted: boolean;
  document: Resource;
  commit: { ontologyVersion: number; [key: string]: unknown };
  [key: string]: unknown;
}
export interface Diagnostics {
  types: { rid: string; apiName: string; state: string; bindingRid?: string | null; [key: string]: unknown }[];
  bindings?: import('./bindingTypes').BindingCheck[];
  alerts?: import('./bindingTypes').DriftAlert[];
  [key: string]: unknown;
}
