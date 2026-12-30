// 可见影响清单部件：供草稿送审页与送审版审批页共用；按服务端权限隐藏无权查看的应用区域，有应用明细时就地按需展开。
import { type ReactElement, useId, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { formatChangeTimestamp, resolveDomainName } from '../../../shared/api/changes';
import {
  buildDefinitionNavigationPath,
  type RemovalReceipt,
} from '../../../shared/api/definitions';
import type { ChangeImpact, ImpactDefinition } from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { IconChevronDown, IconChevronRight } from '../../../shared/ui/icons';
import { StatusDot } from '../../../shared/ui/StatusDot';
import { formatDefinitionKindLabel } from '../model/reviewFormatters';
import styles from './ChangeImpactPanel.module.css';

export interface DraftImpactActionsContext {
  readonly changeId: string;
  /** 来自工作区首页的待移除项映射（按稳定标识匹配）。 */
  readonly removalsByStableId: ReadonlyMap<string, RemovalReceipt>;
  /** 工作区待移除清单就绪状态：未就绪、拉取中、失败或版本不一致时禁止将直接项误判为普通修改或开放撤回。 */
  readonly removalsStatus: 'loading' | 'ready' | 'error';
  readonly removalsError?: { readonly message: string; readonly requestId: string | null } | null;
  readonly onRetryRemovals?: () => void;
  /** 仅当前作者在可写草稿视图下允许撤回直接修改项。 */
  readonly canWithdrawDirectItems: boolean;
  readonly onRequestWithdraw?: (item: ImpactDefinition, removal: RemovalReceipt | null) => void;
}

export interface ImpactDefinitionLinkContext {
  /** 显式传入改动单 ID（审批中/已批准/已驳回）或 null（已发布，不混入其他工作草稿）。 */
  readonly changeId: string | null;
  /** 已标记移除或已从发布版删除的定义标识集合，不生成详情链接。 */
  readonly excludedStableIds?: ReadonlySet<string>;
}

export interface ChangeImpactPanelProps {
  impact: ChangeImpact | null;
  isLoading?: boolean;
  /** 相比上一版送审，当前有权查看的影响范围是否变化；仅变化时提示。 */
  impactChangedSincePrevious?: boolean | null;
  heading?: string;
  /** 仅草稿视图传入，用于待移除标记、可达定义定位链接与直接项单项撤回；冻结送审版与发布历史绝不传入。 */
  draftActions?: DraftImpactActionsContext;
  /** 非草稿视图的可达定义定位上下文（如审批详情按目标单或已发布视图跳转）。 */
  linkContext?: ImpactDefinitionLinkContext;
}

/** 渲染可见分组、直接/间接受影响定义、获准查看的已开放应用及近 30 天使用情况。 */
export function ChangeImpactPanel({
  impact,
  isLoading = false,
  impactChangedSincePrevious = null,
  heading = '影响范围',
  draftActions,
  linkContext,
}: ChangeImpactPanelProps): ReactElement {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const appsListId = useId();

  // 展开态严格绑定身份、授权代次、当前域、目标单与修订，跨目标/权限/版本时同步归位，绝不残留旧明细
  const impactScopeKey = impact
    ? [
        session.member.id,
        String(session.authzGeneration),
        activeChange.domainScope ?? '',
        heading,
        impact.changeId,
        String(impact.revision),
        String(impact.baseRelease),
        impact.applicationCount === null ? 'null' : String(impact.applicationCount),
      ].join('|')
    : null;

  const [expandedImpactKey, setExpandedImpactKey] = useState<string | null>(null);

  const domainMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of session.domains) {
      map.set(d.id, d.name);
    }
    if (impact) {
      for (const d of impact.domains) {
        map.set(d.id, d.name);
      }
    }
    return map;
  }, [impact, session.domains]);

  if (isLoading) {
    return (
      <section className={styles.section} aria-label={heading} data-testid="change-impact-panel">
        <div className={styles.headerRow}>
          <h3 className={styles.heading}>{heading}</h3>
        </div>
        <div role="status" className={styles.loadingText}>
          正在计算影响范围…
        </div>
      </section>
    );
  }

  if (!impact) {
    return (
      <section className={styles.section} aria-label={heading} data-testid="change-impact-panel">
        <div className={styles.headerRow}>
          <h3 className={styles.heading}>{heading}</h3>
        </div>
        <EmptyState message="暂未获取到影响清单。" />
      </section>
    );
  }

  const directDefs = impact.definitions.filter((item) => item.direct);
  const indirectDefs = impact.definitions.filter((item) => !item.direct);
  const removalsReady = !draftActions || draftActions.removalsStatus === 'ready';
  const pendingRemovalCount =
    draftActions && removalsReady
      ? directDefs.filter((item) => draftActions.removalsByStableId.has(item.stableId)).length
      : 0;
  const showActionsCol = Boolean(
    draftActions?.canWithdrawDirectItems && draftActions.onRequestWithdraw,
  );

  // applicationCount 为 null 时无应用查看权，省略整项事实区域，不暴露存在性、名称或数量
  const hasAppVisibility = impact.applicationCount !== null;
  const visibleApplications =
    hasAppVisibility &&
    impact.applicationCount !== null &&
    impact.applicationCount > 0 &&
    Array.isArray(impact.applications) &&
    impact.applications.length > 0
      ? impact.applications
      : [];
  const canExpandApplications = visibleApplications.length > 0;
  const appsExpanded =
    canExpandApplications && impactScopeKey !== null && expandedImpactKey === impactScopeKey;

  const usageText =
    impact.usageLast30Days === null
      ? '未统计'
      : `读取 ${impact.usageLast30Days.reads} 次 · 写入 ${impact.usageLast30Days.writes} 次`;

  const usageAsOfText =
    impact.usageLast30Days !== null
      ? `截止 ${formatChangeTimestamp(
          impact.usageLast30Days.asOf,
          session.settings.businessTimezone,
        )}`
      : null;

  return (
    <section className={styles.section} aria-label={heading} data-testid="change-impact-panel">
      <div className={styles.headerRow}>
        <h3 className={styles.heading}>{heading}</h3>
        {impactChangedSincePrevious === true && (
          <span className={styles.changedNote}>较上版有变化</span>
        )}
      </div>

      <dl className={styles.facts}>
        <div className={styles.factItem}>
          <dt className={styles.factTerm}>涉及分组</dt>
          <dd className={styles.factValue}>
            {impact.domains.length > 0
              ? impact.domains.map((domain) => domain.name).join('、')
              : '—'}
          </dd>
        </div>

        <div className={styles.factItem}>
          <dt className={styles.factTerm}>受影响定义</dt>
          <dd className={styles.factValue}>
            {removalsReady ? (
              <>
                直接修改 {directDefs.length} 项
                {pendingRemovalCount > 0 ? `（含待移除 ${pendingRemovalCount} 项）` : ''}
              </>
            ) : (
              <>
                直接涉及 {directDefs.length} 项
                {draftActions?.removalsStatus === 'loading'
                  ? '（核对移除状态中…）'
                  : '（移除状态未确认）'}
              </>
            )}
            {indirectDefs.length > 0 ? ` · 间接影响 ${indirectDefs.length} 项` : ''}
          </dd>
        </div>

        {hasAppVisibility && impact.applicationCount !== null && (
          <div className={styles.factItem}>
            <dt className={styles.factTerm}>已开放应用</dt>
            <dd className={styles.factValue} data-testid="impact-application-count">
              <div className={styles.appCountRow}>
                <span>{impact.applicationCount} 个应用</span>
                {canExpandApplications && (
                  <button
                    type="button"
                    aria-expanded={appsExpanded}
                    aria-controls={appsListId}
                    data-testid="impact-applications-toggle"
                    className={styles.appsToggle}
                    onClick={() => {
                      setExpandedImpactKey((prev) =>
                        prev === impactScopeKey ? null : impactScopeKey,
                      );
                    }}
                  >
                    <span>{appsExpanded ? '收起' : '查看明细'}</span>
                    {appsExpanded ? (
                      <IconChevronDown size={14} />
                    ) : (
                      <IconChevronRight size={14} />
                    )}
                  </button>
                )}
              </div>
            </dd>
          </div>
        )}

        <div className={styles.factItem}>
          <dt className={styles.factTerm}>近 30 天使用</dt>
          <dd className={styles.factValue} data-testid="impact-usage-30d">
            <span>{usageText}</span>
            {usageAsOfText && <span className={styles.factSub}>{usageAsOfText}</span>}
          </dd>
        </div>
      </dl>

      {appsExpanded && (
        <div
          id={appsListId}
          className={styles.appsDetail}
          data-testid="impact-applications-list"
        >
          <ul className={styles.appsList} aria-label="已开放应用明细">
            {visibleApplications.map((app) => (
              <li
                key={app.id}
                className={styles.appRow}
                data-testid="impact-application-row"
              >
                <span className={styles.appName}>{app.name}</span>
                <span className={styles.appOwner}>
                  负责人：{app.ownerName.trim() || '—'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {draftActions?.removalsStatus === 'error' && (
        <ErrorNotice
          message={
            draftActions.removalsError?.message ||
            '未能核对本单的待移除状态，暂无法确认直接项状态或执行撤回。'
          }
          requestId={draftActions.removalsError?.requestId ?? undefined}
          action={
            draftActions.onRetryRemovals ? (
              <Button
                size="sm"
                kind="secondary"
                data-testid="impact-removals-retry"
                onClick={draftActions.onRetryRemovals}
              >
                重试
              </Button>
            ) : undefined
          }
        />
      )}

      {impact.definitions.length === 0 ? (
        <div className={styles.emptyNotice}>当前草稿还没有保存定义修改。</div>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">定义名称</th>
                <th scope="col">类型</th>
                <th scope="col">所属分组</th>
                <th scope="col">影响方式</th>
                {showActionsCol && (
                  <th scope="col" className={styles.actionCol}>
                    操作
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {impact.definitions.map((item) => {
                const kindLabel = formatDefinitionKindLabel(item.kind);
                const domainName =
                  domainMap.get(item.domainId) ??
                  resolveDomainName(session.domains, item.domainId);
                const isDirectUnconfirmed = Boolean(item.direct && draftActions && !removalsReady);
                const matchedRemoval =
                  item.direct && draftActions && removalsReady
                    ? (draftActions.removalsByStableId.get(item.stableId) ?? null)
                    : null;
                const displayName = item.name || kindLabel;
                const isExcludedFromLink = Boolean(
                  matchedRemoval ||
                    isDirectUnconfirmed ||
                    linkContext?.excludedStableIds?.has(item.stableId),
                );
                const targetHref =
                  !isExcludedFromLink && (draftActions || linkContext)
                    ? buildDefinitionNavigationPath({
                        kind: item.kind,
                        id: item.stableId,
                        domainId: item.domainId,
                        fallbackDomainValue: workspace.selectedDomainValue,
                        changeId: draftActions ? draftActions.changeId : (linkContext?.changeId ?? null),
                        visibleDomains: session.domains,
                      })
                    : null;

                let relationLabel = item.direct ? '直接修改' : '关联引用';
                if (!item.direct && item.effectiveChanged === true) {
                  relationLabel = '关联引用（有效内容已变）';
                } else if (!item.direct && item.effectiveChanged === false) {
                  relationLabel = '关联引用（有效内容未变）';
                } else if (item.effectiveChanged === null) {
                  relationLabel = item.direct ? '直接修改（待解析）' : '关联引用（待解析）';
                }

                return (
                  <tr key={item.stableId} data-testid="impact-definition-row">
                    <td className={styles.nameCell}>
                      {targetHref ? (
                        <Link
                          to={targetHref}
                          className={styles.definitionLink}
                          data-testid="impact-definition-link"
                        >
                          {displayName}
                        </Link>
                      ) : (
                        displayName
                      )}
                    </td>
                    <td>{kindLabel}</td>
                    <td>{domainName}</td>
                    <td
                      className={
                        !matchedRemoval &&
                        !isDirectUnconfirmed &&
                        item.effectiveChanged === true &&
                        !item.direct
                          ? styles.effectiveCell
                          : undefined
                      }
                    >
                      {isDirectUnconfirmed ? (
                        <span
                          className={styles.mutedStatus}
                          data-testid="impact-item-status-pending"
                        >
                          {draftActions?.removalsStatus === 'loading' ? '核对中…' : '状态未确认'}
                        </span>
                      ) : matchedRemoval ? (
                        <span data-testid="impact-item-pending-removal">
                          <StatusDot tone="bad" label="待移除" />
                        </span>
                      ) : (
                        relationLabel
                      )}
                    </td>
                    {showActionsCol && (
                      <td className={styles.actionCol}>
                        {item.direct ? (
                          isDirectUnconfirmed ? (
                            <span
                              className={styles.mutedDash}
                              data-testid="impact-withdraw-unready"
                            >
                              {draftActions?.removalsStatus === 'loading' ? '核对中…' : '暂不可撤回'}
                            </span>
                          ) : (
                            <Button
                              size="sm"
                              kind="ghost"
                              data-testid="impact-withdraw-item"
                              onClick={() =>
                                draftActions?.onRequestWithdraw?.(item, matchedRemoval)
                              }
                            >
                              {matchedRemoval ? '撤回移除' : '撤回'}
                            </Button>
                          )
                        ) : (
                          <span className={styles.mutedDash} aria-hidden="true">
                            —
                          </span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
