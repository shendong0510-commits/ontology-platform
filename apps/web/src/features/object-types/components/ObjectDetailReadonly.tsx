// 只读对象类型详情视图：严格区分“业务人员说明视图”（无技术名/来源/检查/数据状态）与“建模只读视图”（完整建模信息及已发布表供数的“数据”页签）。
import {
  type ReactElement,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import type {
  DefinitionDetail,
  PropertyDraft,
  TableSource,
} from '../../../shared/api/definitions';
import { formatObjectCountNumber } from '../../../shared/api/objectCounts';
import { ObjectSourceDataStatusPanel } from '../../../shared/data-assets';
import { GroupMark, VisualMark } from '../../../shared/visuals';
import {
  useModelingReusableCatalog,
  useSelectedReusableEntries,
} from '../../../shared/reusable';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { IconChevronDown, IconChevronRight } from '../../../shared/ui/icons';
import { StatusDot } from '../../../shared/ui/StatusDot';
import { Tabs, type TabItem } from '../../../shared/ui/Tabs';
import {
  DATA_SCOPE_LABELS,
  DEFINITION_STATUS_LABELS,
  DEFINITION_VISIBILITY_LABELS,
  PROPERTY_BASE_TYPE_LABELS,
  resolveTableLabelInSource,
  publicationFindings,
} from '../model/draftModel';
import { resolveScopedPropertyDisplayName } from '../model/scopedIdentifier';
import type { ObjectCountEntryState } from '../hooks/useObjectCounts';
import { DeprecationNotice } from './DeprecationNotice';
import { ObjectHistoryTab } from './ObjectHistoryTab';
import { ObjectRelatedDefinitions } from './ObjectRelatedDefinitions';
import { ObjectUsageSection } from './ObjectUsageSection';
import styles from './ObjectDetailReadonly.module.css';

export type ReadonlyDetailTab = 'definition' | 'properties' | 'relations' | 'related' | 'data' | 'history';

/** 仅在已发布、表供数的建模只读“数据”页签挂载，从工作台上下文读取请求客户端与缓存作用域。 */
function PublishedObjectDataTab({
  objectKey,
  domainId,
  tableSource,
}: {
  objectKey: string;
  domainId: string;
  tableSource: TableSource;
}): ReactElement {
  const requestClient = useRequestClient();
  const { queryScope } = useWorkspace();

  return (
    <ObjectSourceDataStatusPanel
      objectKey={objectKey}
      domainId={domainId}
      tableSource={tableSource}
      requestClient={requestClient}
      queryScope={queryScope}
    />
  );
}

export interface ObjectDetailReadonlyProps {
  detail: DefinitionDetail;
  domainName: string;
  /** 当前只读查看所属改动单（已发布视图为 null），避免替代项跳转混入其他工作草稿。 */
  changeId?: string | null;
  draftEtag?: string | null;
  initialTab?: ReadonlyDetailTab;
  initialScrollTop?: number;
  /** true 为建模只读视图；false 为纯业务说明视图（不含 API 名、来源、检查和编辑动作）。 */
  isModelingView: boolean;
  /** 已发布对象的授权对象数状态；草稿不展示。 */
  objectCountState?: ObjectCountEntryState | null;
  /** 顶部状态条未覆盖时补充展示的对象只读原因。 */
  readonlyNotice?: {
    message: string;
  } | null;
  selectedPropertyKey?: string | null;
  /** 由提醒深链或点击替代属性定位的高亮属性稳定 ID（仅当该属性属于当前对象时生效）。 */
  focusedPropertyId?: string | null;
  onSelectFocusedProperty?: (stableId: string) => void;
  onInspectProperty?: (prop: PropertyDraft, index: number) => void;
  relationsContent?: ReactNode;
  onActiveTabChange?: (tab: ReadonlyDetailTab) => void;
  onInspectLink?: (link: NonNullable<DefinitionDetail['links']>['items'][number]) => void;
  onCreateLink?: () => void;
}

function resolvePropNameById(
  properties: readonly PropertyDraft[] | undefined,
  stableId: string | undefined,
): string {
  if (!stableId) {
    return '未设置';
  }
  const matched = properties?.find((item) => item.stableId === stableId);
  return matched?.name?.trim() || matched?.apiName?.trim() || '未命名属性';
}

/** 渲染只读对象类型详情；业务人员仅看业务说明与属性说明，建模者看完整结构与进入改动单编辑入口。 */
export function ObjectDetailReadonly({
  detail,
  domainName,
  changeId = null,
  draftEtag = null,
  initialTab = 'definition',
  initialScrollTop,
  isModelingView,
  objectCountState,
  readonlyNotice,
  selectedPropertyKey,
  focusedPropertyId = null,
  onSelectFocusedProperty,
  onInspectProperty,
  relationsContent,
  onActiveTabChange,
  onInspectLink,
  onCreateLink,
}: ObjectDetailReadonlyProps): ReactElement {
  const session = useAuthenticatedSession();
  const [findingsExpanded, setFindingsExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<ReadonlyDetailTab>(initialTab);
  const doc = detail.document;
  const domain = session.domains.find((item) => item.id === doc.domainId);
  const docTableSource = doc.source?.kind === 'table' ? doc.source : null;
  const isDraftInChange = typeof detail.revision === 'number';
  const showPublishedObjectCount =
    !isDraftInChange && Boolean(doc.stableId?.trim()) && objectCountState != null;
  const detailCountText =
    objectCountState?.status === 'loading'
      ? '正在读取…'
      : objectCountState?.status === 'ready'
        ? formatObjectCountNumber(objectCountState.count)
        : '未知';
  const isDetailCountMuted =
    !objectCountState ||
    objectCountState.status === 'loading' ||
    objectCountState.status === 'unknown' ||
    (objectCountState.status === 'ready' && objectCountState.count === null);
  const showDataTab = isModelingView;
  const showHistory = isModelingView && doc.stableId &&
    domain?.operations.includes('definition.read_model') &&
    domain.operations.includes('release.read_history');
  const showRelationsTab = Boolean(relationsContent);

  const properties = doc.properties ?? [];
  const links = detail.links?.items ?? [];
  const tabs: TabItem[] = [
    { id: 'definition', label: '概览' },
    { id: 'properties', label: '属性', count: properties.length },
  ];
  if (showRelationsTab) {
    tabs.push({
      id: 'relations',
      label: '关系',
      count: detail.links?.next ? undefined : detail.links?.items.length,
    });
  }
  if (isModelingView && doc.stableId) {
    tabs.push({ id: 'related', label: '行动与规则' });
  }
  if (showDataTab) {
    tabs.push({ id: 'data', label: '数据' });
  }

  if (showHistory) {
    tabs.push({ id: 'history', label: '历史' });
  }

  const chooseTab = (tab: ReadonlyDetailTab): void => {
    setActiveTab(tab);
    onActiveTabChange?.(tab);
  };
  const featuredProperties = properties
    .map((property, index) => {
      const isTitle = isModelingView && Boolean(doc.title && property.stableId === doc.title);
      const isPrimary = isModelingView && Boolean(doc.primaryKey && property.stableId === doc.primaryKey);
      return { property, index, isTitle, isPrimary, rank: isTitle ? 0 : isPrimary ? 1 : 2 };
    })
    .sort((first, second) => first.rank - second.rank)
    .slice(0, 6);

  const effectiveTab: ReadonlyDetailTab =
    tabs.some((tab) => tab.id === activeTab) ? activeTab : 'definition';
  const statusLabel = doc.status ? DEFINITION_STATUS_LABELS[doc.status] : '试用';
  const findings = detail.findings ?? [];

  const publication = publicationFindings(findings);
  const interfaceCatalog = useModelingReusableCatalog({
    kind: 'interface',
    changeId: detail.changeId ?? null,
    enabled: Boolean(isModelingView && doc.implements && doc.implements.length > 0),
  });
  const implementedInterfaceIds = useMemo(
    () => (isModelingView ? (doc.implements ?? []).map((item) => item.interface) : []),
    [isModelingView, doc.implements],
  );
  const offPageInterfaces = useSelectedReusableEntries({
    ids: implementedInterfaceIds,
    catalogItems: interfaceCatalog.items,
    changeId: detail.changeId ?? null,
    enabled: Boolean(isModelingView && implementedInterfaceIds.length > 0),
  });
  const interfaceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of interfaceCatalog.items) {
      map.set(item.id, item.name);
    }
    for (const entry of offPageInterfaces.entries.values()) {
      if (entry.name && !map.has(entry.id)) {
        map.set(entry.id, entry.name);
      }
    }
    return map;
  }, [interfaceCatalog.items, offPageInterfaces.entries]);

  const objectStableKey = `${doc.stableId ?? 'anon'}::${doc.domainId}`;
  const objectIdentityKey = [
    doc.stableId ?? 'anon',
    doc.domainId,
    isDraftInChange ? `draft:${detail.revision}` : 'published',
    docTableSource?.main.tableId ?? 'none',
    ...(docTableSource?.extensions.map((ext) => ext.table.tableId) ?? []),
  ].join('::');

  const rootRef = useRef<HTMLDivElement | null>(null);
  // 关联列表按需加载，内容足够高再恢复；用户先操作时停止自动定位。
  useLayoutEffect(() => {
    const content = rootRef.current;
    const pane = content?.closest<HTMLElement>('[data-inspector-content="true"]') ?? content?.parentElement;
    if (!content || !pane || !initialScrollTop || effectiveTab !== initialTab) return;
    const observer = new ResizeObserver(restore);
    const stop = () => {
      observer.disconnect();
      pane?.removeEventListener('pointerdown', stop);
      pane?.removeEventListener('wheel', stop);
      pane?.removeEventListener('keydown', stop);
    };
    function restore() {
      if (!pane) return;
      pane.scrollTop = initialScrollTop ?? 0;
      if (Math.abs(pane.scrollTop - (initialScrollTop ?? 0)) < 1) stop();
    }
    observer.observe(content);
    pane.addEventListener('pointerdown', stop);
    pane.addEventListener('wheel', stop);
    pane.addEventListener('keydown', stop);
    restore();
    return stop;
  }, [initialScrollTop, effectiveTab, initialTab]);

  const prevStableKeyRef = useRef(objectStableKey);
  useEffect(() => {
    setFindingsExpanded(false);
    if (prevStableKeyRef.current !== objectStableKey) {
      prevStableKeyRef.current = objectStableKey;
      setActiveTab('definition');
    } else if (!showDataTab && activeTab === 'data') {
      setActiveTab('definition');
    }
  }, [objectIdentityKey, objectStableKey, showDataTab, activeTab]);

  // 深链和替代属性只在目标改变时跳转，用户之后可正常切换页签。
  const propertyTarget = focusedPropertyId || selectedPropertyKey;
  const propertyExists = Boolean(
    propertyTarget && properties.some((prop) => prop.stableId === propertyTarget),
  );
  useEffect(() => {
    if (!propertyExists || !propertyTarget) {
      return;
    }
    setActiveTab('properties');
    const frameId = window.requestAnimationFrame(() => {
      const target = rootRef.current?.querySelector<HTMLElement>(
        '[data-property-stable-id="' + CSS.escape(propertyTarget) + '"]',
      );
      target?.scrollIntoView({ block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [propertyExists, propertyTarget, objectStableKey]);

  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-testid={isModelingView ? 'object-readonly-modeling' : 'object-readonly-business'}
    >
      {isModelingView && effectiveTab === 'definition' && readonlyNotice && (
        <div className={styles.noticeBar} role="status">
          <span className={styles.noticeText}>{readonlyNotice.message}</span>
        </div>
      )}
      {isModelingView && detail.inOtherDraft && (
        <div className={styles.infoNote}>另一张改动单也在修改此对象类型。</div>
      )}

      {tabs.length > 1 && (
        <div className={styles.tabsBar} data-testid="object-readonly-tabs">
          <Tabs
            aria-label="对象详情内容切换"
            items={tabs}
            value={effectiveTab}
            onValueChange={(nextValue) => {
              if (
                nextValue === 'definition' ||
                nextValue === 'properties' ||
                nextValue === 'relations' ||
                nextValue === 'related' ||
                nextValue === 'data' ||
                nextValue === 'history'
              ) {
                chooseTab(nextValue);
              }
            }}
          />
        </div>
      )}

      {effectiveTab === 'relations' && showRelationsTab ? (
        <div data-testid="object-readonly-relations-tab">{relationsContent}</div>
      ) : effectiveTab === 'related' && isModelingView && doc.stableId ? (
        <ObjectRelatedDefinitions objectId={doc.stableId} changeId={changeId} />
      ) : effectiveTab === 'history' && showHistory && doc.stableId ? (
        <ObjectHistoryTab
          key={[session.member.id, doc.stableId, changeId, session.authzGeneration].join(':')}
          objectId={doc.stableId}
          detail={detail}
          changeId={changeId}
          draftEtag={draftEtag}
        />
      ) : effectiveTab === 'data' && showDataTab ? (
        <>
          <section className={styles.section} aria-label="来源与数据范围">
            <h3 className={styles.sectionTitle}>来源与数据范围</h3>
            <dl className={styles.definitionGrid}>
              <div className={styles.definitionItem}>
                <dt>数据来源</dt>
                <dd>
                  {docTableSource ? (
                    <div>
                      <div>
                        {docTableSource.extensions.length > 0 ? '主表：' : ''}
                        {docTableSource.main.namespace
                          ? `${docTableSource.main.namespace}.${docTableSource.main.name}`
                          : docTableSource.main.name}
                      </div>
                      {docTableSource.extensions.length > 0 && (
                        <div>
                          扩展表：
                          {docTableSource.extensions
                            .map(
                              (ext) =>
                                `${ext.table.namespace ? `${ext.table.namespace}.` : ''}${ext.table.name}（键 ${ext.key.name}）`,
                            )
                            .join('、')}
                        </div>
                      )}
                    </div>
                  ) : doc.source?.kind === 'action' ? (
                    '由行动供数'
                  ) : (
                    '暂未指定'
                  )}
                </dd>
              </div>
              <div className={styles.definitionItem}>
                <dt>数据范围</dt>
                <dd>{doc.dataScope ? DATA_SCOPE_LABELS[doc.dataScope] : '未设置'}</dd>
              </div>
              <div className={styles.definitionItem}>
                <dt>主键属性</dt>
                <dd>{resolvePropNameById(properties, doc.primaryKey)}</dd>
              </div>
              <div className={styles.definitionItem}>
                <dt>标题属性</dt>
                <dd>{resolvePropNameById(properties, doc.title)}</dd>
              </div>
              {doc.dataScope === 'plant' && (
                <div className={styles.definitionItem}>
                  <dt>范围属性</dt>
                  <dd>{resolvePropNameById(properties, doc.plantPropertyId)}</dd>
                </div>
              )}
              {doc.systemOfRecord && (
                <div className={styles.definitionItem}>
                  <dt>权威来源</dt>
                  <dd>{doc.systemOfRecord}</dd>
                </div>
              )}
              {doc.visibility && (
                <div className={styles.definitionItem}>
                  <dt>可见性</dt>
                  <dd>{DEFINITION_VISIBILITY_LABELS[doc.visibility]}</dd>
                </div>
              )}
              {doc.lookupRequires && doc.lookupRequires.length > 0 && (
                <div className={styles.definitionItemFull}>
                  <dt>查找前提</dt>
                  <dd>
                    {doc.lookupRequires
                      .map((entry, idx) => {
                        const propName =
                          properties.find((item) => item.stableId === entry.property)?.name?.trim() ||
                          properties.find((item) => item.stableId === entry.property)?.apiName?.trim() ||
                          `前提 #${idx + 1}`;
                        const role = entry.role?.trim();
                        return role ? `${propName}（${role}）` : propName;
                      })
                      .join(' → ')}
                  </dd>
                </div>
              )}
              {doc.scopedIdentifier && (
                <div
                  className={styles.definitionItemFull}
                  data-testid="object-readonly-scoped-identifier"
                >
                  <dt>编号末段</dt>
                  <dd>
                    编号：{resolveScopedPropertyDisplayName(properties, doc.scopedIdentifier.code)} ·
                    业务日：
                    {resolveScopedPropertyDisplayName(
                      properties,
                      doc.scopedIdentifier.businessDate,
                    )}{' '}
                    · 分隔符：
                    <code className={styles.apiCode}>{doc.scopedIdentifier.separator}</code>
                  </dd>
                </div>
              )}
            </dl>
          </section>
          {docTableSource && (
            isDraftInChange ? (
              <div
                role="status"
                className={styles.draftDataNotice}
                data-testid="object-draft-data-notice"
              >
                <StatusDot tone="info" label="当前为改动单草稿" />
                <p className={styles.draftDataNoticeText}>
                  草稿尚未发布，无线上快照核验状态。切回已发布视图可查看当前线上数据。
                </p>
              </div>
            ) : docTableSource ? (
              <PublishedObjectDataTab
                key={objectIdentityKey}
                objectKey={objectIdentityKey}
                domainId={doc.domainId}
                tableSource={docTableSource}
              />
            ) : null
          )}
        </>
      ) : effectiveTab === 'properties' ? (
        <section className={styles.section} aria-label="属性清单">
          {properties.length === 0 ? (
            <EmptyState message="该对象类型暂未定义属性。" />
          ) : !isModelingView ? (
            /* 业务人员只读视图：仅呈现业务显示名、业务说明与停用事实，不暴露技术名、类型、来源或敏感标记 */
            <div className={styles.businessProps}>
              {properties.map((prop, index) => {
                const isFocusedBusinessProp = Boolean(
                  focusedPropertyId && prop.stableId === focusedPropertyId,
                );
                return (
                  <div
                    key={prop.stableId ?? `business-prop-${index}`}
                    data-property-stable-id={prop.stableId}
                    data-focused-property={isFocusedBusinessProp ? 'true' : undefined}
                    className={cx(
                      styles.businessPropRow,
                      isFocusedBusinessProp && styles.businessPropFocused,
                    )}
                  >
                    <div className={styles.businessPropName}>
                      <span>{prop.name?.trim() || '未命名属性'}</span>
                      {prop.status === 'deprecated' && (
                        <span className={styles.badgeDeprecated}>停用</span>
                      )}
                    </div>
                    <div className={styles.businessPropDetails}>
                      {Boolean(prop.description?.trim()) && (
                        <div className={styles.businessPropDesc}>{prop.description}</div>
                      )}
                      {prop.status === 'deprecated' && prop.deprecation && (
                        <DeprecationNotice
                          targetKind="property"
                          deprecation={prop.deprecation}
                          siblingProperties={properties}
                          onSelectReplacementProperty={onSelectFocusedProperty}
                          compact
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className={styles.tableWrap}>
              <table className={styles.propTable}>
                <thead>
                  <tr>
                    <th scope="col">属性</th>
                    <th scope="col">类型</th>
                    <th scope="col">来源</th>
                    <th scope="col">标记</th>
                  </tr>
                </thead>
                <tbody>
                  {properties.map((prop, index) => {
                    const propKey = prop.stableId ?? `ro-prop-${index}`;
                    const isPrimary = Boolean(doc.primaryKey && prop.stableId === doc.primaryKey);
                    const isTitle = Boolean(doc.title && prop.stableId === doc.title);
                    const isPlant = Boolean(
                      doc.dataScope === 'plant' &&
                        doc.plantPropertyId &&
                        prop.stableId === doc.plantPropertyId,
                    );
                    const isInspected = selectedPropertyKey === propKey;

                    return (
                      <tr
                        key={propKey}
                        data-property-stable-id={prop.stableId}
                        className={isInspected ? styles.rowSelected : undefined}
                      >
                        <td>
                          {onInspectProperty ? (
                            <button
                              type="button"
                              className={styles.propNameButton}
                              onClick={() => onInspectProperty(prop, index)}
                            >
                              <span className={styles.propName}>
                                {prop.name?.trim() || '未命名属性'}
                              </span>
                              {prop.apiName && (
                                <code className={styles.propApi}>{prop.apiName}</code>
                              )}
                            </button>
                          ) : (
                            <div className={styles.propTitleCell}>
                              <span className={styles.propName}>
                                {prop.name?.trim() || '未命名属性'}
                              </span>
                              {prop.apiName && (
                                <code className={styles.propApi}>{prop.apiName}</code>
                              )}
                            </div>
                          )}
                        </td>
                        <td>
                          {prop.baseType ? PROPERTY_BASE_TYPE_LABELS[prop.baseType] : '未设置'}
                        </td>
                        <td>
                          {prop.source?.kind === 'column'
                            ? (() => {
                                const tableInfo = resolveTableLabelInSource(
                                  docTableSource,
                                  prop.source.tableId,
                                );
                                return tableInfo && !tableInfo.isMain
                                  ? `${tableInfo.shortName}.${prop.source.name}`
                                  : `列：${prop.source.name}`;
                              })()
                            : prop.source?.kind === 'action'
                              ? prop.source.required
                                ? '行动填写（必填）'
                                : '行动填写'
                              : '暂未指定'}
                        </td>
                        <td>
                          <div className={styles.badges}>
                            {prop.status === 'deprecated' && (
                              <span className={styles.badgeDeprecated}>停用</span>
                            )}
                            {prop.sharedProperty && <span className={styles.badge}>共享</span>}
                            {isPrimary && <span className={styles.badgeKey}>主键</span>}
                            {isTitle && <span className={styles.badge}>标题</span>}
                            {isPlant && <span className={styles.badge}>范围属性</span>}
                            {prop.sensitive && <span className={styles.badgeSensitive}>敏感</span>}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        <>
          {doc.status === 'deprecated' && doc.deprecation && (
            <DeprecationNotice
              targetKind="objectType"
              deprecation={doc.deprecation}
              changeId={changeId ?? detail.changeId ?? null}
            />
          )}
          <section className={styles.overview} aria-label="业务说明">
            <dl className={styles.definitionGrid}>
              <div className={styles.definitionItem}>
                <dt>说明</dt>
                <dd className={styles.preserveText}>{doc.description?.trim() || '—'}</dd>
              </div>
              {doc.grain && (
                <div className={styles.definitionItem}>
                  <dt>一条记录代表</dt>
                  <dd>{doc.grain}</dd>
                </div>
              )}
              {doc.aliases && doc.aliases.length > 0 && (
                <div className={styles.definitionItem}>
                  <dt>别名</dt>
                  <dd>{doc.aliases.join('、')}</dd>
                </div>
              )}
              <div className={styles.definitionItem}>
                <dt>所属分组</dt>
                <dd className={styles.domainInline}>
                  <GroupMark domain={domain ?? null} size={18} />
                  <span>{domainName}</span>
                </dd>
              </div>
              {(doc.labels?.primary || doc.labels?.others?.length) ? (
                <div className={styles.definitionItem}>
                  <dt>标签</dt>
                  <dd>{[doc.labels?.primary, ...(doc.labels?.others ?? [])].filter(Boolean).join('、')}</dd>
                </div>
              ) : null}
              {isModelingView && doc.apiName && (
                <div className={styles.definitionItem}>
                  <dt>API 名</dt>
                  <dd><code className={styles.apiCode}>{doc.apiName}</code></dd>
                </div>
              )}
              {isModelingView && (
                <div className={styles.definitionItem}>
                  <dt>数据来源</dt>
                  <dd>
                    {docTableSource ? (
                      <button type="button" className={styles.inlineAction} onClick={() => chooseTab('data')}>
                        {docTableSource.main.name}
                      </button>
                    ) : doc.source?.kind === 'action' ? '由行动供数' : '未接数据'}
                  </dd>
                </div>
              )}
              {isModelingView && doc.scopedIdentifier && (
                <div
                  className={styles.definitionItem}
                  data-testid="object-readonly-scoped-identifier-overview"
                >
                  <dt>编号末段</dt>
                  <dd>
                    {doc.dataScope === 'plant' && doc.plantPropertyId ? (
                      <>
                        范围：{resolveScopedPropertyDisplayName(properties, doc.plantPropertyId)} ·{' '}
                      </>
                    ) : null}
                    编号：{resolveScopedPropertyDisplayName(properties, doc.scopedIdentifier.code)} ·
                    业务日：
                    {resolveScopedPropertyDisplayName(
                      properties,
                      doc.scopedIdentifier.businessDate,
                    )}{' '}
                    · 分隔符：
                    <code className={styles.apiCode}>{doc.scopedIdentifier.separator}</code>
                  </dd>
                </div>
              )}
            </dl>

            <dl className={cx(styles.definitionGrid, styles.stateGrid)}>
              <div className={styles.definitionItem}>
                <dt>状态</dt>
                <dd>
                  <StatusDot
                    tone={doc.status === 'active' ? 'ok' : doc.status === 'deprecated' ? 'warn' : 'idle'}
                    label={statusLabel}
                  />
                </dd>
              </div>
              {isModelingView && (
                <>
                  <div className={styles.definitionItem}>
                    <dt>可见性</dt>
                    <dd>{doc.visibility ? DEFINITION_VISIBILITY_LABELS[doc.visibility] : '默认'}</dd>
                  </div>
                  <div className={styles.definitionItem}>
                    <dt>数据范围</dt>
                    <dd>{doc.dataScope ? DATA_SCOPE_LABELS[doc.dataScope] : '未设置'}</dd>
                  </div>
                </>
              )}
              {showPublishedObjectCount && (
                <div className={styles.definitionItem} data-testid="object-detail-count">
                  <dt>对象数</dt>
                  <dd className={isDetailCountMuted ? styles.countValueMuted : styles.countValue}>
                    {detailCountText}
                  </dd>
                </div>
              )}
            </dl>
          </section>

          {isModelingView && findings.length > 0 && (
            <section className={styles.findingsSection} aria-label="发布前检查">
              <button
                type="button"
                className={styles.findingsToggle}
                aria-expanded={findingsExpanded}
                onClick={() => setFindingsExpanded((open) => !open)}
              >
                {findingsExpanded ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
                <span>{publication.summary}</span>
              </button>
              {findingsExpanded && (
                publication.groups.map((group) => (
                  <ul key={group.label} className={styles.findingList} aria-label={group.label}>
                    {group.items.map((finding, index) => (
                      <li
                        key={`${finding.stableId}-${finding.pointer}-${index}`}
                        className={styles.findingRow}
                      >
                        <span className={styles.findingKind}>
                          {group.label}
                        </span>
                        <span className={styles.findingReason}>{finding.reason}</span>
                      </li>
                    ))}
                  </ul>
                ))
              )}
            </section>
          )}

          <div className={styles.summaryGrid}>
            <section className={styles.summaryPanel} aria-label="属性摘要">
              <div className={styles.summaryHead}>
                <button type="button" onClick={() => chooseTab('properties')}>
                  属性 <span>{properties.length}</span>
                </button>
              </div>
              {!featuredProperties.length ? (
                <p className={styles.emptyLine}>尚未定义属性</p>
              ) : (
                <ul className={styles.featured}>
                  {featuredProperties.map(({ property, isTitle, isPrimary, index }) => (
                    <li key={property.stableId || index}>
                      <button
                        type="button"
                        onClick={() => {
                          chooseTab('properties');
                          onInspectProperty?.(property, index);
                        }}
                      >
                        <span className={styles.featureName}>{property.name || '未命名属性'}</span>
                        {isTitle && <span className={styles.titleBadge}>标题</span>}
                        {isPrimary && <span className={styles.keyBadge}>主键</span>}
                        {isModelingView && property.baseType && (
                          <span className={styles.typeName}>{PROPERTY_BASE_TYPE_LABELS[property.baseType]}</span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {showRelationsTab && (
              <section className={styles.summaryPanel} aria-label="相邻关系">
                <div className={styles.summaryHead}>
                  <button type="button" onClick={() => chooseTab('relations')}>
                    关系 <span>{links.length}{detail.links?.next ? '+' : ''}</span>
                  </button>
                  {onCreateLink && (
                    <Button kind="ghost" size="sm" onClick={onCreateLink}>新建链接类型</Button>
                  )}
                </div>
                {!links.length ? (
                  <p className={styles.emptyLine}>尚无可见关系</p>
                ) : (
                  <div className={styles.neighbors}>
                    <div className={styles.centralObject}>
                      <VisualMark icon={doc.icon} colorHue={doc.colorHue} domain={domain} />
                      <span>{doc.name || '未命名对象类型'}</span>
                    </div>
                    <ul className={styles.connections}>
                      {links.slice(0, 5).map((link) => {
                        const outgoing = link.from === doc.stableId;
                        const otherId = outgoing ? link.toDomainId : link.fromDomainId;
                        return (
                          <li key={link.id}>
                            <button
                              type="button"
                              onClick={() => {
                                chooseTab('relations');
                                onInspectLink?.(link);
                              }}
                            >
                              <span className={styles.edgeLabel}>
                                {outgoing ? '' : '← '}{link.name}{outgoing ? ' →' : ''}
                              </span>
                              <VisualMark
                                icon={outgoing ? link.toIcon : link.fromIcon}
                                colorHue={outgoing ? link.toColorHue : link.fromColorHue}
                                domain={session.domains.find((item) => item.id === otherId)}
                                size={20}
                              />
                              <span>{outgoing ? link.toName : link.fromName}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </section>
            )}
          </div>
          {isModelingView && doc.implements && doc.implements.length > 0 && (
            <section className={styles.section} aria-label="实现的接口">
              <h3 className={styles.sectionTitle}>实现的接口（{doc.implements.length}）</h3>
              <dl className={styles.definitionGrid}>
                {doc.implements.map((entry, idx) => (
                  <div key={`${entry.interface}-${idx}`} className={styles.definitionItemFull}>
                    <dt>{interfaceNameById.get(entry.interface) ?? `接口 #${idx + 1}`}</dt>
                    <dd>
                      已对应 {entry.properties.length} 项属性：
                      {entry.properties
                        .map((pair) => resolvePropNameById(properties, pair.property))
                        .join('、') || '无'}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          {isModelingView && !isDraftInChange && doc.stableId?.trim() && (
            <ObjectUsageSection resourceId={doc.stableId} />
          )}
        </>
      )}
    </div>
  );
}
