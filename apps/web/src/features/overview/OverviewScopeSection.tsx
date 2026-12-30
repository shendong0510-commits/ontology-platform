// 总览当前工作范围条：横向自然并排展示分组、登录成员、当前发布（0 只展示尚未发布）与业务时区，保留既有测试锚点。
import type { ReactElement } from 'react';
import { useAuthenticatedSession, useSessionState } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { GroupMark } from '../../shared/visuals';
import { formatReleaseLabel } from '../../shared/api/changes';
import type { SessionDomain } from '../../shared/api/requests';
import styles from './OverviewScopeSection.module.css';

/** 按分组对象给出当前成员在该分组内的真实身份标签，避免“公共分组 公共分组只读”重复词。 */
function describeDomainMembership(domain: SessionDomain, isAdmin: boolean): string | null {
  if (domain.isOwner) {
    return '负责人';
  }
  if (domain.role === 'modeler') {
    return '建模者';
  }
  if (domain.role === 'reference') {
    return '模型引用者';
  }
  if (domain.isPublic && !isAdmin && domain.operations.includes('definition.read_model')) {
    return domain.role === 'reader' ? '业务人员 · 可引用' : '可引用';
  }
  if (domain.role === 'reader') {
    return '业务人员';
  }
  if (
    domain.isPublic &&
    !isAdmin &&
    !domain.operations.includes('change.open') &&
    !domain.operations.includes('definition.edit')
  ) {
    return '只读';
  }
  return null;
}

/** 渲染总览顶部的简洁工作范围信息条，窄屏自然换行且不缩字号。 */
export function OverviewScopeSection(): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const workspace = useWorkspace();

  const domainText = workspace.isAllDomainsSelected
    ? '全部分组'
    : (workspace.activeDomain?.name ?? '暂无可用分组');
  const domainRoleLabel = workspace.activeDomain
    ? describeDomainMembership(workspace.activeDomain, session.member.isAdmin)
    : null;
  const memberRoleLabel = session.member.isAdmin ? '企业管理员' : '平台成员';

  return (
    <section
      aria-label="当前工作范围"
      data-testid="overview-scope"
      className={styles.scopeBar}
    >
      <dl className={styles.scopeList}>
        <div className={styles.scopeItem}>
          <dt className={styles.scopeTerm}>分组</dt>
          <dd className={styles.scopeDetail} data-testid="overview-domain">
            <GroupMark domain={workspace.activeDomain} />
            <span className={styles.scopePrimary}>{domainText}</span>
            {domainRoleLabel && <span className={styles.scopeSecondary}>{domainRoleLabel}</span>}
          </dd>
        </div>

        <div className={styles.scopeItem}>
          <dt className={styles.scopeTerm}>成员</dt>
          <dd className={styles.scopeDetail} data-testid="overview-member">
            <span className={styles.scopePrimary}>{session.member.name}</span>
            <span className={styles.scopeSecondary}>{memberRoleLabel}</span>
          </dd>
        </div>

        {sessionState.currentRelease !== null && (
          <div className={styles.scopeItem}>
            <dt className={styles.scopeTerm}>当前发布</dt>
            <dd className={styles.scopeDetail} data-testid="overview-release">
              <span className={styles.scopeMono}>
                {formatReleaseLabel(sessionState.currentRelease)}
              </span>
            </dd>
          </div>
        )}

        {session.settings.businessTimezone && (
          <div className={styles.scopeItem}>
            <dt className={styles.scopeTerm}>业务时区</dt>
            <dd className={styles.scopeDetail} data-testid="overview-timezone">
              <span className={styles.scopeMono}>{session.settings.businessTimezone}</span>
            </dd>
          </div>
        )}
      </dl>
    </section>
  );
}
