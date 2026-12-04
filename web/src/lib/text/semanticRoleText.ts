import type { RoleProblem } from '@/lib/model/semanticRoles';
import type { SemanticRole } from '@/lib/model/types';

const roles: Record<SemanticRole, string> = {
  sourceSystem: '来源系统',
  sourceRecordId: '原始记录号',
  occurredAt: '发生时间',
  knowledgeTime: '入库时间',
  plannedAt: '计划时间',
};

const name = (prop: { displayName: string; apiName: string }) => prop.displayName || prop.apiName || '另一行';

export const semanticRoleText = {
  label: '语义角色',
  none: '未指定',
  roles,
  hints: {
    occurredAt: '业务上发生的时刻。例如签收发生在 11:26。',
    knowledgeTime: '系统收到记录的时刻。签收发生在 11:26，系统在 11:28 才收到记录，历史查询按 11:28 判断可见性。',
  } as Partial<Record<SemanticRole, string>>,
  /** 下拉选项后面的括注，说明为什么不能选。 */
  blocked: (problem: RoleProblem) =>
    problem.kind === 'type'
      ? `需要 ${problem.bases.join(' 或 ')}`
      : problem.kind === 'array'
        ? '不能是数组'
        : problem.kind === 'derived'
          ? '派生属性不能承担'
          : `已由 ${name(problem.by)} 使用`,
  /** 已选的角色不再成立时，就地说明。 */
  problem: (role: SemanticRole, problem: RoleProblem, current: { base: string; array: boolean }) =>
    problem.kind === 'type'
      ? `${roles[role]}需要 ${problem.bases.join(' 或 ')} 属性，当前是 ${current.base}。改回类型或清除角色。`
      : problem.kind === 'array'
        ? `${roles[role]}需要单值属性，当前是 ${current.base}[]。改回单值或清除角色。`
        : problem.kind === 'derived'
          ? '入库时间不能由派生属性提供。取消“由函数计算”或清除角色。'
          : `${roles[role]}已由 ${name(problem.by)} 使用，同一类型只能指定一个。`,
  clear: '清除角色',
};
