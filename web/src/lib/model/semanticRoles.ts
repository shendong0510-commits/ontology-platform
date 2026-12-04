import type { Property, SemanticRole } from './types';

export const semanticRoles: SemanticRole[] = [
  'sourceSystem',
  'sourceRecordId',
  'occurredAt',
  'knowledgeTime',
  'plannedAt',
];

/** 与发布校验 `semantic_role_findings` 同一套规则；这里只用来提示，能否发布以服务端校验为准。 */
export const roleBases: Record<SemanticRole, string[]> = {
  sourceSystem: ['string'],
  sourceRecordId: ['string'],
  occurredAt: ['timestamp'],
  knowledgeTime: ['timestamp'],
  plannedAt: ['date', 'timestamp'],
};

export type RoleProblem =
  { kind: 'type'; bases: string[] } | { kind: 'array' } | { kind: 'derived' } | { kind: 'taken'; by: Property };

export const isSemanticRole = (value: string): value is SemanticRole => (semanticRoles as string[]).includes(value);

/**
 * 某个属性承担某个角色时有哪些问题。`siblings` 是同一对象类型的全部属性，按当前顺序。
 * 重复时，排在前面的属性先占用，与服务端只给后出现的那一行报错一致。
 */
export function roleProblems(role: SemanticRole, prop: Property, siblings: Property[]): RoleProblem[] {
  const problems: RoleProblem[] = [];
  if (prop.dataType.array) problems.push({ kind: 'array' });
  else if (!roleBases[role].includes(prop.dataType.base)) problems.push({ kind: 'type', bases: roleBases[role] });
  if (role === 'knowledgeTime' && prop.derived) problems.push({ kind: 'derived' });
  const index = siblings.findIndex(item => item.rid === prop.rid);
  const before = siblings.find((item, at) => item.semanticRole === role && item.rid !== prop.rid && at < index);
  const after = siblings.find((item, at) => item.semanticRole === role && item.rid !== prop.rid && at > index);
  // 选项里：任何一行占用都算占用。已选的角色：只有前面已有同一角色时才算重复。
  const by = prop.semanticRole === role ? before : (before ?? after);
  if (by) problems.push({ kind: 'taken', by });
  return problems;
}

/** 去掉角色时整个字段省略，不留空值。 */
export function withRole(prop: Property, role: SemanticRole | ''): Property {
  if (role) return { ...prop, semanticRole: role };
  const next = { ...prop };
  delete next.semanticRole;
  return next;
}
