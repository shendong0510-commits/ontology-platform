import type { RoleProblem } from '@/lib/model/semanticRoles';
import type { SemanticRole } from '@/lib/model/types';

const roles: Record<SemanticRole, string> = {
  name: '名称或别名',
  identifier: '业务编码',
  sourceSystem: '来源系统',
  sourceRecordId: '原始记录号',
  occurredAt: '发生时间',
  knowledgeTime: '同步时间',
  plannedAt: '计划时间',
};

const name = (prop: { displayName: string; apiName: string }) => prop.displayName || prop.apiName || '另一行';

export const semanticRoleText = {
  label: '语义角色',
  none: '未指定',
  roles,
  hints: {
    name: '人们平常怎么叫它，比如物料俗称。检索时允许漏打或错打一个字，找到后请用户确认。',
    identifier: '料号、单号、车牌这类编码。检索只认完整编码或开头几位，不纠正错字。',
    occurredAt: '业务上发生的时刻。例如仓库在 11:26 收货。',
    knowledgeTime:
      '记录同步到平台的时刻，不是货物入库的时间。仓库 11:26 收货，记录 11:28 才同步过来，按历史时点查询时以 11:28 判断能否看到。',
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
          ? `${roles.knowledgeTime}不能由派生属性提供。取消“由函数计算”或清除角色。`
          : `${roles[role]}已由 ${name(problem.by)} 使用，同一类型只能指定一个。`,
  clear: '清除角色',
  searchable: {
    label: '可检索',
    hint: '对象检索和 Agent 能按这个属性的值找到对象。',
    always: '主键和标题始终可检索。',
    textOnly: '只有文本属性可以设为可检索。',
  },
};
