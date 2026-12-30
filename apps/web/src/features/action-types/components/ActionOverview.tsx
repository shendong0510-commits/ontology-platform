import type { ReactElement } from 'react';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import type { ResolvedActionObjectBundle, SavedActionDraft } from '../../../shared/api/actionTypes';
import { resolveDomainName } from '../../../shared/api/changes';
import { GMembers, IconChevronRight } from '../../../shared/ui';
import { GroupMark, VisualMark } from '../../../shared/visuals';
import {
  BASE_TYPE_LABELS,
  formatActionRolesSummary,
  formatNotifyRolesSummary,
  getObjectPropertyMap,
} from '../model/actionModel';
import styles from '../ActionTypesPage.module.css';

interface ActionOverviewProps {
  action: SavedActionDraft;
  objects: ReadonlyMap<string, ResolvedActionObjectBundle>;
  targetName: string;
  effect: string;
  version?: number;
  conditionVersion?: number;
  onOpenParameters: () => void;
  onOpenConditions: () => void;
}

/** 只展示服务端授权返回的参数、写入属性与提交时才确定的值。 */
export function ActionOverview({
  action, objects, targetName, effect, version, conditionVersion,
  onOpenParameters, onOpenConditions,
}: ActionOverviewProps): ReactElement {
  const { domains } = useAuthenticatedSession();
  const domain = domains.find((d) => d.id === action.domainId);
  const target = objects.get(action.objectType)?.document;
  const targetDomain = domains.find((d) => d.id === target?.domainId);
  const props = getObjectPropertyMap(target);
  const entries = Object.entries(action.parameters);
  const writes = new Set(entries.map(([, p]) => p.property));
  const fields = target?.properties?.filter((p) => p.stableId && writes.has(p.stableId)) ?? [];
  const times = action.submitTime.map((id) => props.get(id)?.name || '时间属性');
  const actionName = action.template === 'createObject' ? '新建' : '修改';

  return (
    <div className={styles.overview} data-testid="action-overview">
      <div className={styles.overviewFacts}>
        <dl className={styles.facts}>
          {action.description && <><dt>业务说明</dt><dd>{action.description}</dd></>}
          {action.toolDescription && action.toolDescription !== action.description && (
            <><dt>Agent 工具说明</dt><dd>{action.toolDescription}</dd></>
          )}
          <dt>所属分组</dt>
          <dd>
            <span className={styles.objectRefCell}>
              <GroupMark domain={domain ?? null} size={16} />
              {resolveDomainName(domains, action.domainId)}
            </span>
          </dd>
          {action.apiName && <><dt>API 名</dt><dd><code>{action.apiName}</code></dd></>}
        </dl>
        <dl className={styles.facts}>
          <dt>谁能提交</dt>
          <dd>{formatActionRolesSummary(action.submitRoles, { isPublicDomain: domain?.isPublic })}</dd>
          <dt>提交条件</dt>
          <dd>
            <button className={styles.linkButton} type="button" onClick={onOpenConditions}>
              {action.conditions.length ? `${action.conditions.length} 条` : '无附加条件'}
              <IconChevronRight size={13} />
            </button>
          </dd>
          <dt>站内通知</dt>
          <dd>{action.notifyRoles.length ? formatNotifyRolesSummary(action.notifyRoles) : '无'}</dd>
          {version != null && <><dt>发布版本</dt><dd>v{version}</dd></>}
          {conditionVersion != null && <><dt>条件版本</dt><dd>v{conditionVersion}</dd></>}
        </dl>
      </div>

      <section aria-label="行动流程" className={styles.flow} data-testid="action-flow">
        <section className={styles.flowNode}>
          <h3>
            <button type="button" onClick={onOpenParameters}>
              输入参数 <IconChevronRight size={15} />
            </button>
          </h3>
          <ul>
            {entries.length === 0 && <li>无需填写参数</li>}
            {entries.map(([key, param]) => {
              const field = param.property ? props.get(param.property) : undefined;
              const obj = param.object && objects.get(param.object.objectType)?.document;
              const type = param.object
                ? obj?.name || (param.target ? targetName : '对象')
                : field?.baseType && BASE_TYPE_LABELS[field.baseType];
              return (
                <li key={key}>
                  {param.object ? (
                    <VisualMark size={20} icon={obj?.icon} colorHue={obj?.colorHue}
                      domain={domains.find((d) => d.id === obj?.domainId)} />
                  ) : (
                    <span className={styles.typeMark} aria-hidden="true">
                      {field?.baseType === 'boolean' ? '✓' : field?.baseType === 'integer' || field?.baseType === 'decimal' ? '#' : 'T'}
                    </span>
                  )}
                  <div className={styles.inputName}>
                    <span>
                      {param.name}
                      {param.required && <span className={styles.requiredStar} aria-label="必填">*</span>}
                    </span>
                    {param.description && <span className={styles.fieldHint}>{param.description}</span>}
                  </div>
                  {type && <span className={styles.fieldHint}>{type}</span>}
                </li>
              );
            })}
          </ul>
        </section>
        <div className={styles.connector} aria-hidden="true"><IconChevronRight size={18} /></div>
        <section className={styles.flowNode}>
          <h3>执行效果</h3>
          <ul>
            <li>
              <div className={styles.output}>
                <div className={styles.outputTitle}>
                  {actionName}
                  <VisualMark icon={target?.icon} colorHue={target?.colorHue} domain={targetDomain} size={21} />
                  {targetName || target?.name}
                </div>
                {target ? (
                  <>
                    {fields.length > 0 && (
                      <div>写入 <button type="button" className={styles.linkButton} onClick={onOpenParameters}>
                        {fields.map((field) => field.name || field.apiName).join('、')}
                      </button></div>
                    )}
                    {times.length > 0 && <span>{times.join('、')}取提交时间</span>}
                  </>
                ) : <span>{effect}</span>}
              </div>
            </li>
            {action.notifyRoles.length > 0 && (
              <li><GMembers size={17} />通知{formatNotifyRolesSummary(action.notifyRoles)}</li>
            )}
          </ul>
        </section>
      </section>
    </div>
  );
}
