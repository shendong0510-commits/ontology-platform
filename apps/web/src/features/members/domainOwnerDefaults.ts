// 新建分组默认负责人选择辅助：仅当当前登录成员在合法在用候选列表中时默认选中本人，绝不擅自默认授权他人。
import type { Candidate } from '../../shared/api/generated';

export type DomainOwnerCandidate = Pick<Candidate, 'id'> & {
  readonly status?: string | null;
};

/** 仅本人属于在用候选成员时默认本人；唯一候选是他人或本人不在候选中时返回 null，交由创建者显式选择。 */
export function resolveDefaultNewDomainOwnerId(
  candidates: readonly DomainOwnerCandidate[] | undefined,
  currentMemberId: string | null | undefined,
): string | null {
  const selfId = currentMemberId?.trim();
  if (!selfId || !candidates || candidates.length === 0) {
    return null;
  }
  const selfCandidate = candidates.find(
    (candidate) =>
      candidate.id === selfId && (!candidate.status || candidate.status === 'active'),
  );
  return selfCandidate ? selfCandidate.id : null;
}
