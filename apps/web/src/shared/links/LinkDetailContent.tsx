// 链接类型详情展示组件：严格区分业务说明视图与建模视图，供链接类型页与对象详情右侧检查抽屉复用。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { GroupMark } from '../visuals';
import {
  buildDefinitionDetailQueryKey,
  getDefinition,
} from '../api/definitions';
import {
  buildLinkAttributionDetailQueryKey,
  buildLinkDetailQueryKey,
  getLink,
  getLinkAttributionRule,
  type LinkDetail,
} from '../api/links';
import { isAbortOrStaleError } from '../api/requests';
import { Button, cx, GLink, IconChevronDown, IconChevronRight, StatusDot, Tabs } from '../ui';
import { LinkDiagram, linkEndpoint, LinkEndpoint } from './LinkEndpoints';
import {
  formatAttributionName,
  isUnavailableAttributionError,
} from './linkAttribution';
import {
  LINK_CARDINALITY_LABELS,
  LINK_PROPERTY_TYPE_LABELS,
  LINK_SOURCE_KIND_LABELS,
  LINK_STATUS_LABELS,
  LINK_VISIBILITY_LABELS,
  resolveLinkSentences,
} from './linkModel';
import {
  mapLinkPointerToLocation,
  resolveObjectPrimaryKeyInfo,
} from './linkValidation';
import styles from './LinkDetailContent.module.css';

export interface LinkDetailReadonlyNotice {
  readonly message: string;
  readonly primaryActionLabel?: string;
  readonly onPrimaryAction?: () => void;
  readonly secondaryActionLabel?: string;
  readonly onSecondaryAction?: () => void;
}

export interface LinkDetailContentProps {
  detail: LinkDetail;
  domainName: string;
  /** true 为建模视图（展示 API 名、连接依据、检查项与编辑入口）；false 为业务说明视图。 */
  isModelingView: boolean;
  /** 读取关联对象/路径明细所用的改动单视图 ID；查看已发布视图时传 null。 */
  changeId: string | null;
  /** 用于检查抽屉内的单栏紧凑排版。 */
  compact?: boolean;
  canEdit?: boolean;
  onEdit?: (step: 'naming' | 'keys') => void;
  readonlyNotice?: LinkDetailReadonlyNotice | null;
  showBackToList?: boolean;
  onBackToList?: () => void;
}

/** 渲染单条链接类型详情：含双向关系短句、连接依据（仅建模视图）、说明与待完善检查。 */
export function LinkDetailContent({
  detail,
  domainName,
  isModelingView,
  changeId,
  compact = false,
  canEdit = false,
  onEdit,
  readonlyNotice = null,
  showBackToList = false,
  onBackToList,
}: LinkDetailContentProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const [findingsExpanded, setFindingsExpanded] = useState(false);

  const { summary, document: doc } = detail;
  const group = session.domains.find((d) => d.id === (doc.domainId || summary.domainId));
  const [tab, setTab] = useState('overview');
  // 跨域发布链接可能仅返回业务说明而不含 document.source；无 source 时严格按业务视图展示，不露出编辑或技术占位
  const effectiveModelingView = isModelingView && Boolean(doc.source);
  const isDraftInChange = typeof detail.revision === 'number';
  const findings = detail.findings ?? [];
  const sentences = resolveLinkSentences(summary);

  const linkIdentityKey = `${summary.id}::${detail.revision ?? 'pub'}::${changeId ?? 'pub'}`;
  useEffect(() => {
    setFindingsExpanded(false);
  }, [linkIdentityKey]);

  const fkSource = effectiveModelingView && doc.source?.kind === 'fk' ? doc.source : null;
  const joinSource = effectiveModelingView && doc.source?.kind === 'joinTable' ? doc.source : null;
  const viaSource = effectiveModelingView && doc.source?.kind === 'via' ? doc.source : null;
  const boundAttributionId =
    effectiveModelingView && doc.cardinality === 'manyToMany'
      ? doc.attribution?.trim() || null
      : null;

  // 外键模式懒加载起点/终点对象详情，展示人类可读的主键名与外键属性名而非内部 UUID。
  const fromObjectQuery = useQuery({
    queryKey: buildDefinitionDetailQueryKey(
      workspace.queryScope,
      summary.from,
      changeId,
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: Boolean(fkSource || joinSource),
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      getDefinition(requestClient, summary.from, { change: changeId, signal }),
  });

  const toObjectQuery = useQuery({
    queryKey: buildDefinitionDetailQueryKey(
      workspace.queryScope,
      summary.to,
      changeId,
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: Boolean(fkSource || joinSource),
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      getDefinition(requestClient, summary.to, { change: changeId, signal }),
  });

  const viaObjectQuery = useQuery({
    queryKey: buildDefinitionDetailQueryKey(
      workspace.queryScope,
      viaSource?.objectType ?? '__none__',
      changeId,
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: Boolean(viaSource?.objectType),
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      getDefinition(requestClient, viaSource!.objectType, { change: changeId, signal }),
  });

  const viaFromLinkQuery = useQuery({
    queryKey: buildLinkDetailQueryKey(
      workspace.queryScope,
      viaSource?.fromLink ?? '__none__',
      changeId,
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: Boolean(viaSource?.fromLink),
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      getLink(requestClient, viaSource!.fromLink, { change: changeId, signal }),
  });

  const viaToLinkQuery = useQuery({
    queryKey: buildLinkDetailQueryKey(
      workspace.queryScope,
      viaSource?.toLink ?? '__none__',
      changeId,
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: Boolean(viaSource?.toLink),
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      getLink(requestClient, viaSource!.toLink, { change: changeId, signal }),
  });

  // 仅建模视图且多对多链接已绑定分摊规则时按需读取规则名称；无 source 的业务视图不请求不展示
  const attributionQuery = useQuery({
    queryKey: buildLinkAttributionDetailQueryKey(
      workspace.queryScope,
      boundAttributionId ?? '__none__',
      changeId,
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: Boolean(boundAttributionId),
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      getLinkAttributionRule(requestClient, boundAttributionId!, {
        change: changeId,
        signal,
      }),
  });
  const attributionDetail =
    boundAttributionId &&
    attributionQuery.data &&
    attributionQuery.data.document.stableId === boundAttributionId
      ? attributionQuery.data
      : null;

  const fromPk = resolveObjectPrimaryKeyInfo(fromObjectQuery.data?.data ?? null);
  const toPk = resolveObjectPrimaryKeyInfo(toObjectQuery.data?.data ?? null);
  const fkProp =
    fkSource && toObjectQuery.data
      ? (toObjectQuery.data.data.document.properties ?? []).find(
          (p) => p.stableId === fkSource.property,
        ) ?? null
      : null;

  const displayName = doc.name?.trim() || summary.name?.trim() || '未命名链接';
  const statusValue = doc.status ?? summary.status;
  const statusLabel = LINK_STATUS_LABELS[statusValue] ?? '试用';
  const cardinalityLabel = LINK_CARDINALITY_LABELS[doc.cardinality] ?? doc.cardinality;
  const aliases = (doc.aliases ?? []).map((item) => item.trim()).filter(Boolean);
  const primaryLabel = doc.labels?.primary?.trim();
  const otherLabels = doc.labels?.others ?? [];
  const labels = [primaryLabel, ...otherLabels].filter(Boolean);
  const overview = compact || !effectiveModelingView || tab === 'overview';
  const sourceTab = effectiveModelingView && (compact || tab === 'source');
  const via = viaObjectQuery.data?.data.document;
  const from = linkEndpoint(summary, 'from');
  const to = linkEndpoint(summary, 'to');

  return (
    <div
      className={cx(styles.root, compact && styles.rootCompact)}
      data-testid={effectiveModelingView ? 'link-detail-modeling' : 'link-detail-business'}
    >
      <header className={styles.header}>
        <div className={styles.headerRow}>
          <div className={styles.headerLeft}>
            {showBackToList && onBackToList && (
              <Button size="sm" kind="ghost" onClick={onBackToList} data-testid="link-detail-back">
                返回列表
              </Button>
            )}
            <div className={styles.titleBlock}>
              <h2 className={styles.title}>
                <LinkEndpoint object={from} domains={session.domains} linkDomainId={summary.domainId} />
                <GLink size={18} />
                <LinkEndpoint object={to} domains={session.domains} linkDomainId={summary.domainId} />
              </h2>
              <div className={styles.subtitleRow}>
                {!compact && <span>{displayName}</span>}
                <span>{cardinalityLabel}</span>
                {effectiveModelingView && doc.source && (
                  <span>{LINK_SOURCE_KIND_LABELS[doc.source.kind]}</span>
                )}
              </div>
            </div>
          </div>

          {effectiveModelingView && canEdit && onEdit && (
            <div className={styles.headerActions}>
              <Button
                size="sm"
                kind="secondary"
                onClick={() => onEdit(overview ? 'naming' : 'keys')}
                data-testid="link-detail-edit-btn"
              >
                {overview ? '编辑链接' : '编辑连接依据'}
              </Button>
            </div>
          )}
        </div>

        {effectiveModelingView && readonlyNotice && (
          <div className={styles.noticeBar} role="status">
            <span>{readonlyNotice.message}</span>
            {(readonlyNotice.primaryActionLabel || readonlyNotice.secondaryActionLabel) && (
              <div className={styles.noticeActions}>
                {readonlyNotice.secondaryActionLabel && readonlyNotice.onSecondaryAction && (
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={readonlyNotice.onSecondaryAction}
                  >
                    {readonlyNotice.secondaryActionLabel}
                  </Button>
                )}
                {readonlyNotice.primaryActionLabel && readonlyNotice.onPrimaryAction && (
                  <Button size="sm" kind="primary" onClick={readonlyNotice.onPrimaryAction}>
                    {readonlyNotice.primaryActionLabel}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}

        {effectiveModelingView && detail.inOtherDraft && (
          <div className={cx(styles.noticeBar, styles.noticeWarn)} role="status">
            <span>另一张改动单也在修改此链接。</span>
          </div>
        )}
      </header>

      {!compact && effectiveModelingView && (
        <Tabs
          aria-label="链接详情"
          items={[{ id: 'overview', label: '概览' }, { id: 'source', label: '数据来源' }]}
          value={tab}
          onValueChange={setTab}
        />
      )}

      {overview && (
        <>
          <dl className={styles.basisList}>
            <div className={styles.basisItem}>
              <dt className={styles.basisLabel}>所属分组</dt>
              <dd className={styles.basisValue}>
                <GroupMark domain={group ?? null} size={16} />
                {domainName}
              </dd>
            </div>
            <div className={styles.basisItem}>
              <dt className={styles.basisLabel}>状态</dt>
              <dd className={styles.basisValue}>
                <StatusDot
                  tone={statusValue === 'active' ? 'ok' : statusValue === 'deprecated' ? 'warn' : 'idle'}
                  label={statusLabel}
                />
                {effectiveModelingView && (isDraftInChange ? (
                  <StatusDot tone="info" label="草稿" />
                ) : (
                  <StatusDot tone="ok" label="已发布" />
                ))}
              </dd>
            </div>
            {effectiveModelingView && (doc.apiName || summary.apiName) && (
              <div className={styles.basisItem}>
                <dt className={styles.basisLabel}>API 名</dt>
                <dd className={styles.basisValue}><code>{doc.apiName || summary.apiName}</code></dd>
              </div>
            )}
            {effectiveModelingView && doc.visibility && (
              <div className={styles.basisItem}>
                <dt className={styles.basisLabel}>可见性</dt>
                <dd className={styles.basisValue}>{LINK_VISIBILITY_LABELS[doc.visibility]}</dd>
              </div>
            )}
            {labels.length > 0 && (
              <div className={styles.basisItem}>
                <dt className={styles.basisLabel}>标签</dt>
                <dd className={styles.basisValue}>{labels.join('、')}</dd>
              </div>
            )}
            {aliases.length > 0 && (
              <div className={styles.basisItem}>
                <dt className={styles.basisLabel}>别名</dt>
                <dd className={styles.basisValue}>{aliases.join('、')}</dd>
              </div>
            )}
          </dl>
          {doc.description?.trim() && <p className={styles.description}>{doc.description}</p>}
        </>
      )}

      {effectiveModelingView && doc.source && (
        <div className={styles.diagram}>
          <LinkDiagram
            from={from}
            to={to}
            domains={session.domains}
            via={via && via.name ? { ...via, name: via.name } : null}
            cardinality={doc.cardinality}
            sourceKind={doc.source.kind}
          />
        </div>
      )}

      {overview && (
        <section className={styles.section} aria-label="双向关系">
          <h3 className={styles.sectionTitle}>双向关系</h3>
          <div className={styles.directionGrid}>
            {(['from', 'to'] as const).map((side) => {
              const origin = side === 'from' ? from : to;
              const target = side === 'from' ? to : from;
              const end = doc.ends[side];
              const apiName = side === 'from' ? summary.fromApiName : summary.toApiName;
              return (
                <div key={side} className={styles.directionCard}>
                  <div className={styles.directionMeta}>
                    <LinkEndpoint object={origin} domains={session.domains} size={18} />
                    <span aria-hidden="true">→</span>
                    <strong>{end.name?.trim() || target.name}</strong>
                  </div>
                  <p className={styles.directionSentence}>
                    {side === 'from' ? sentences.fromSentence : sentences.toSentence}
                  </p>
                  {effectiveModelingView && end.apiName && (
                    <code className={styles.apiCode}>{[apiName, end.apiName].filter(Boolean).join('.')}</code>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {sourceTab && doc.source && (
        <section className={styles.section} aria-label="连接依据">
          <h3 className={styles.sectionTitle}>连接依据 · {LINK_SOURCE_KIND_LABELS[doc.source.kind]}</h3>
          <dl className={styles.basisList}>
            {fkSource && (
              <>
                <div className={styles.basisItem}>
                  <dt className={styles.basisLabel}>起点对象（主键端）</dt>
                  <dd className={styles.basisValue}>
                    <span>{summary.fromName}</span>
                    {fromObjectQuery.isPending ? (
                      <span className={styles.basisSub}>读取主键中…</span>
                    ) : fromPk.propertyId ? (
                      <span className={styles.basisSub}>
                        主键：{fromPk.name}
                        {fromPk.baseType
                          ? `（${LINK_PROPERTY_TYPE_LABELS[fromPk.baseType] ?? fromPk.baseType}）`
                          : ''}
                      </span>
                    ) : (
                      <span className={styles.basisSub}>未设置主键</span>
                    )}
                  </dd>
                </div>
                <div className={styles.basisItem}>
                  <dt className={styles.basisLabel}>终点对象（外键端）</dt>
                  <dd className={styles.basisValue}>
                    <span>{summary.toName}</span>
                    {toObjectQuery.isPending ? (
                      <span className={styles.basisSub}>读取外键属性中…</span>
                    ) : fkProp ? (
                      <>
                        <span className={styles.basisSub}>
                          外键：{fkProp.name?.trim() || fkProp.apiName?.trim() || '未命名属性'}
                          {fkProp.baseType
                            ? `（${LINK_PROPERTY_TYPE_LABELS[fkProp.baseType] ?? fkProp.baseType}）`
                            : ''}
                        </span>
                        {fkProp.apiName && (
                          <code className={styles.apiCode}>{fkProp.apiName}</code>
                        )}
                      </>
                    ) : (
                      <span className={styles.basisSub}>外键属性在当前视图中不可见或已移除</span>
                    )}
                  </dd>
                </div>
              </>
            )}

            {joinSource && (
              <>
                <div className={cx(styles.basisItem, styles.basisItemFull)}>
                  <dt className={styles.basisLabel}>独立关联表</dt>
                  <dd className={styles.basisValue}>
                    <span>{joinSource.table.name}</span>
                    {joinSource.table.namespace && (
                      <span className={styles.basisSub}>{joinSource.table.namespace}</span>
                    )}
                  </dd>
                </div>
                <div className={styles.basisItem}>
                  <dt className={styles.basisLabel}>对应「{summary.fromName}」主键的列</dt>
                  <dd className={styles.basisValue}>
                    <code className={styles.apiCode}>{joinSource.fromColumn.name}</code>
                    <span className={styles.basisSub}>{joinSource.fromColumn.nativeType}</span>
                    {fromPk.propertyId && (
                      <span className={styles.basisSub}>→ 主键 {fromPk.name}</span>
                    )}
                  </dd>
                </div>
                <div className={styles.basisItem}>
                  <dt className={styles.basisLabel}>对应「{summary.toName}」主键的列</dt>
                  <dd className={styles.basisValue}>
                    <code className={styles.apiCode}>{joinSource.toColumn.name}</code>
                    <span className={styles.basisSub}>{joinSource.toColumn.nativeType}</span>
                    {toPk.propertyId && (
                      <span className={styles.basisSub}>→ 主键 {toPk.name}</span>
                    )}
                  </dd>
                </div>
              </>
            )}

            {viaSource && (
              <>
                <div className={cx(styles.basisItem, styles.basisItemFull)}>
                  <dt className={styles.basisLabel}>中间对象类型</dt>
                  <dd className={styles.basisValue}>
                    {viaObjectQuery.isPending ? (
                      <span className={styles.basisSub}>读取中间对象中…</span>
                    ) : viaObjectQuery.data ? (
                      <>
                        <span>
                          {viaObjectQuery.data.data.document.name?.trim() || '未命名对象'}
                        </span>
                        {viaObjectQuery.data.data.document.apiName && (
                          <code className={styles.apiCode}>
                            {viaObjectQuery.data.data.document.apiName}
                          </code>
                        )}
                      </>
                    ) : (
                      <span className={styles.basisSub}>中间对象不可见或已移除</span>
                    )}
                  </dd>
                </div>
                <div className={styles.basisItem}>
                  <dt className={styles.basisLabel}>起点到中间对象路径</dt>
                  <dd className={styles.basisValue}>
                    {viaFromLinkQuery.isPending ? (
                      <span className={styles.basisSub}>读取路径中…</span>
                    ) : viaFromLinkQuery.data ? (
                      <span>{viaFromLinkQuery.data.data.summary.name}</span>
                    ) : (
                      <span className={styles.basisSub}>关联的外键链接不可见或已移除</span>
                    )}
                  </dd>
                </div>
                <div className={styles.basisItem}>
                  <dt className={styles.basisLabel}>终点到中间对象路径</dt>
                  <dd className={styles.basisValue}>
                    {viaToLinkQuery.isPending ? (
                      <span className={styles.basisSub}>读取路径中…</span>
                    ) : viaToLinkQuery.data ? (
                      <span>{viaToLinkQuery.data.data.summary.name}</span>
                    ) : (
                      <span className={styles.basisSub}>关联的外键链接不可见或已移除</span>
                    )}
                  </dd>
                </div>
              </>
            )}

            {boundAttributionId && (
              <div
                className={cx(styles.basisItem, styles.basisItemFull)}
                data-testid="link-detail-attribution"
              >
                <dt className={styles.basisLabel}>分摊规则</dt>
                <dd className={styles.basisValue}>
                  {attributionQuery.isPending ? (
                    <span className={styles.basisSub}>读取分摊规则中…</span>
                  ) : attributionDetail ? (
                    <span>{formatAttributionName(attributionDetail.document)}</span>
                  ) : attributionQuery.isError &&
                    !isAbortOrStaleError(attributionQuery.error) &&
                    !isUnavailableAttributionError(attributionQuery.error) ? (
                    <span className={styles.basisSub}>分摊规则读取失败</span>
                  ) : (
                    <span className={styles.basisSub}>分摊规则在当前视图中不可见或已移除</span>
                  )}
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}

      {effectiveModelingView && findings.length > 0 && (
        <div className={styles.findingsBox} data-testid="link-detail-findings">
          <button
            type="button"
            className={styles.findingsToggle}
            aria-expanded={findingsExpanded}
            onClick={() => setFindingsExpanded((prev) => !prev)}
          >
            <span className={styles.findingsToggleLeft}>
              {findingsExpanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              <span>发布前待完善 {findings.length} 项</span>
            </span>
          </button>
          {findingsExpanded && (
            <ul className={styles.findingsList}>
              {findings.map((finding, index) => {
                const loc = mapLinkPointerToLocation(finding.pointer);
                return (
                  <li
                    key={`${finding.stableId}-${finding.pointer}-${index}`}
                    className={cx(
                      styles.findingItem,
                      finding.severity === 'blocking' && styles.findingBlocking,
                    )}
                  >
                    <span className={styles.findingField}>{loc.label}</span>
                    <span>{finding.reason}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
