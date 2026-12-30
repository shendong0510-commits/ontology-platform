// 类型图右侧信息栏详情视图：分别呈现选中对象、选中连线（含双向短句、并行条数、自环与建模视图外键依据）及折叠分组。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type KeyboardEvent,
  type ReactElement,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { resolveDomainName } from '../../../shared/api/changes';
import {
  buildDataTableDetailQueryKey,
  type DataTableDetailRecord,
  getDataTable,
} from '../../../shared/api/dataTables';
import {
  buildDefinitionDetailQueryKey,
  canReadModelingForDomainId,
  type DefinitionDetailRecord,
  getDefinition,
} from '../../../shared/api/definitions';
import { ApiProblemError, type WorkbenchSession } from '../../../shared/api/requests';
import {
  buildLinkDetailQueryKey,
  getLink,
  type LinkDetailRecord,
} from '../../../shared/api/links';
import {
  formatObjectCountNumber,
  normalizeObjectCountValue,
} from '../../../shared/api/objectCounts';
import type {
  DefinitionHit,
  GraphEdge,
  GraphGroup,
  LinkSummary,
} from '../../../shared/api/typeGraph';
import {
  LINK_CARDINALITY_LABELS,
  LINK_SOURCE_KIND_LABELS,
  LINK_STATUS_LABELS,
  resolveLinkSentences,
} from '../../../shared/links';
import { domainColor } from '../../../shared/domainColor';
import { Button, cx, IconChevronDown, IconChevronRight, StatusDot } from '../../../shared/ui';
import {
  buildGraphEdgeId,
  formatGroupDisplayName,
  type GraphSelection,
  type TypeGraphNodeReferenceKind,
} from '../model/graphModel';
import styles from '../TypeGraphPage.module.css';

function canReadDataTablesForDomainId(session: WorkbenchSession, domainId: string): boolean {
  if (session.member.isAdmin) {
    return true;
  }
  const matched = session.domains.find((domain) => domain.id === domainId);
  if (!matched) {
    return false;
  }
  return (
    matched.operations.includes('asset.read') ||
    matched.isOwner ||
    matched.role === 'modeler' ||
    matched.operations.includes('definition.edit')
  );
}

function isForbiddenProblem(error: unknown): boolean {
  return error instanceof ApiProblemError && error.problem.status === 403;
}

interface DraftNodeDataSourceItemProps {
  readonly node: DefinitionHit;
  readonly draftRevision: number;
  readonly changeId: string | null;
  readonly hasModelingRead: boolean;
}

/** 仅在选中草稿对象节点时按需读取单项定义来源，沿用草稿修订与查询缓存，不以表 ID 替代表名。 */
function DraftNodeDataSourceItem({
  node,
  draftRevision,
  changeId,
  hasModelingRead,
}: DraftNodeDataSourceItemProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();

  const canQueryDefinition = Boolean(hasModelingRead && changeId);
  const baseDetailQueryKey = useMemo(
    () =>
      buildDefinitionDetailQueryKey(workspace.queryScope, node.id, changeId, {
        domainScope: workspace.selectedDomainValue,
      }),
    [changeId, node.id, workspace.queryScope, workspace.selectedDomainValue],
  );
  const detailQueryKey = useMemo(
    () => [...baseDetailQueryKey, { revision: draftRevision }] as const,
    [baseDetailQueryKey, draftRevision],
  );

  const cachedBaseDetail = useMemo<DefinitionDetailRecord | undefined>(() => {
    if (!canQueryDefinition) {
      return undefined;
    }
    const cached = queryClient.getQueryData<DefinitionDetailRecord>(baseDetailQueryKey);
    if (
      !cached ||
      cached.data.document?.kind !== 'objectType' ||
      cached.data.revision !== draftRevision ||
      (cached.data.changeId && cached.data.changeId !== changeId) ||
      (cached.data.document.stableId && cached.data.document.stableId !== node.id) ||
      cached.data.document.domainId !== node.domainId
    ) {
      return undefined;
    }
    return cached;
  }, [
    baseDetailQueryKey,
    canQueryDefinition,
    changeId,
    draftRevision,
    node.domainId,
    node.id,
    queryClient,
  ]);

  const cachedBaseUpdatedAt = cachedBaseDetail
    ? queryClient.getQueryState(baseDetailQueryKey)?.dataUpdatedAt
    : undefined;

  const detailQuery = useQuery<DefinitionDetailRecord>({
    queryKey: detailQueryKey,
    enabled: canQueryDefinition,
    staleTime: 30_000,
    retry: false,
    initialData: cachedBaseDetail,
    initialDataUpdatedAt: cachedBaseUpdatedAt,
    queryFn: ({ signal }) => getDefinition(requestClient, node.id, { change: changeId, signal }),
  });

  const rawDetail = detailQuery.data?.data ?? null;
  const responseMatchesNode =
    rawDetail !== null &&
    rawDetail.document?.kind === 'objectType' &&
    (!rawDetail.changeId || rawDetail.changeId === changeId) &&
    (!rawDetail.document.stableId || rawDetail.document.stableId === node.id) &&
    rawDetail.document.domainId === node.domainId &&
    (typeof rawDetail.revision !== 'number' || rawDetail.revision >= draftRevision);

  const matchedSource =
    !detailQuery.isError && responseMatchesNode && rawDetail !== null
      ? rawDetail.document.source
      : undefined;
  const tableSource = matchedSource?.kind === 'table' ? matchedSource : null;
  const bindingTableId = tableSource?.main?.tableId?.trim() || '';
  const bindingNamespace = tableSource?.main?.namespace?.trim() || '';
  const bindingName = tableSource?.main?.name?.trim() || '';
  const extensionCount = Array.isArray(tableSource?.extensions)
    ? tableSource.extensions.length
    : 0;

  const canReadTableCatalog = canReadDataTablesForDomainId(session, node.domainId);
  const needsTableLookup = Boolean(
    canQueryDefinition &&
      !detailQuery.isError &&
      responseMatchesNode &&
      tableSource &&
      bindingTableId &&
      (!bindingName || !bindingNamespace) &&
      canReadTableCatalog,
  );

  const tableDetailQuery = useQuery<DataTableDetailRecord>({
    queryKey: buildDataTableDetailQueryKey(
      workspace.queryScope,
      bindingTableId || '__none__',
      node.domainId,
    ),
    enabled: needsTableLookup,
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) =>
      getDataTable(requestClient, bindingTableId, { domain: node.domainId, signal }),
  });

  const matchedTable =
    !tableDetailQuery.isError && tableDetailQuery.data?.data.table.id === bindingTableId
      ? tableDetailQuery.data.data.table
      : null;

  let sourceText: string;
  let isMuted = false;

  if (!hasModelingRead) {
    sourceText = '无权查看';
    isMuted = true;
  } else if (!changeId) {
    sourceText = '暂无法读取';
    isMuted = true;
  } else if (detailQuery.isError) {
    sourceText = isForbiddenProblem(detailQuery.error) ? '无权查看' : '暂无法读取';
    isMuted = true;
  } else if (detailQuery.isPending) {
    sourceText = '读取中…';
    isMuted = true;
  } else if (!responseMatchesNode) {
    sourceText = '暂无法读取';
    isMuted = true;
  } else if (!matchedSource) {
    sourceText = '未指定';
    isMuted = true;
  } else if (matchedSource.kind === 'action') {
    sourceText = '行动供数';
  } else if (matchedSource.kind === 'table') {
    const resolvedName = bindingName || matchedTable?.name?.trim() || '';
    const resolvedNamespace = bindingNamespace || matchedTable?.namespace?.trim() || '';
    if (resolvedName) {
      const mainLabel = resolvedNamespace ? `${resolvedNamespace}.${resolvedName}` : resolvedName;
      sourceText =
        extensionCount > 0 ? `${mainLabel}（含 ${extensionCount} 张扩展表）` : mainLabel;
    } else if (!bindingTableId) {
      sourceText = '暂无法读取';
      isMuted = true;
    } else if (needsTableLookup && tableDetailQuery.isPending) {
      sourceText = '读取中…';
      isMuted = true;
    } else if (!canReadTableCatalog || isForbiddenProblem(tableDetailQuery.error)) {
      sourceText = '无权查看';
      isMuted = true;
    } else {
      sourceText = '暂无法读取';
      isMuted = true;
    }
  } else {
    sourceText = '暂无法读取';
    isMuted = true;
  }

  return (
    <div className={styles.inspectorMetaItemFull} data-testid="graph-inspector-node-source">
      <dt>数据来源</dt>
      <dd className={isMuted ? styles.inspectorCountUnknown : undefined}>{sourceText}</dd>
    </div>
  );
}

interface EdgeLinkDetailSourceProps {
  readonly link: LinkSummary;
  readonly changeId: string | null;
}

/** 仅在建模视图按需懒查单条链接的连接依据（外键属性 / 关联表 / 中间对象），业务视图永不挂载。 */
function ModelingLinkSourceLine({ link, changeId }: EdgeLinkDetailSourceProps): ReactElement | null {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();

  const linkDetailQuery = useQuery<LinkDetailRecord>({
    queryKey: buildLinkDetailQueryKey(workspace.queryScope, link.id, changeId, {
      domainScope: workspace.selectedDomainValue,
    }),
    staleTime: 30_000,
    queryFn: ({ signal }) => getLink(requestClient, link.id, { change: changeId, signal }),
  });

  const source = linkDetailQuery.data?.data.document.source;
  const fkPropertyId = source?.kind === 'fk' ? source.property : null;
  const viaObjectId = source?.kind === 'via' ? source.objectType : null;

  const toObjectQuery = useQuery({
    queryKey: buildDefinitionDetailQueryKey(workspace.queryScope, link.to, changeId, {
      domainScope: workspace.selectedDomainValue,
    }),
    enabled: Boolean(fkPropertyId),
    staleTime: 30_000,
    queryFn: ({ signal }) => getDefinition(requestClient, link.to, { change: changeId, signal }),
  });

  const viaObjectQuery = useQuery({
    queryKey: buildDefinitionDetailQueryKey(
      workspace.queryScope,
      viaObjectId ?? '__none__',
      changeId,
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: Boolean(viaObjectId),
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      viaObjectId
        ? getDefinition(requestClient, viaObjectId, { change: changeId, signal })
        : Promise.reject(new Error('缺少中间对象标识。')),
  });

  if (!source) {
    if (!link.sourceKind) {
      return null;
    }
    return (
      <div className={styles.inspectorSourceInline} data-testid={`graph-inspector-source-${link.id}`}>
        {LINK_SOURCE_KIND_LABELS[link.sourceKind]}
      </div>
    );
  }

  let detailText: string;
  if (source.kind === 'fk') {
    const props = toObjectQuery.data?.data.document.properties ?? [];
    const fkProp = props.find((p) => p.stableId === source.property);
    const fkName = fkProp?.name?.trim() || fkProp?.apiName?.trim() || '外键属性';
    detailText = `外键　${link.toName}.${fkName}`;
  } else if (source.kind === 'joinTable') {
    const tableLabel = source.table.namespace
      ? `${source.table.namespace}.${source.table.name}`
      : source.table.name;
    detailText = `关联表　${tableLabel} (${source.fromColumn.name} ↔ ${source.toColumn.name})`;
  } else {
    const viaName = viaObjectQuery.data?.data.document.name?.trim() || '中间对象';
    detailText = `经中间对象　${viaName}`;
  }

  return (
    <div className={styles.inspectorSourceInline} data-testid={`graph-inspector-source-${link.id}`}>
      {detailText}
    </div>
  );
}

function formatLinkDirectionSummary(link: LinkSummary): string {
  const cardinalityLabel = LINK_CARDINALITY_LABELS[link.cardinality] ?? link.cardinality;
  if (link.from === link.to) {
    return cardinalityLabel;
  }
  const arrow = link.cardinality === 'manyToMany' ? '↔' : '→';
  return `${link.fromName} ${arrow} ${link.toName} · ${cardinalityLabel}`;
}

/** 建模视图按需展开的技术名称（原生 details/summary，零额外状态）。 */
function LinkTechnicalDetails({ link }: { readonly link: LinkSummary }): ReactElement | null {
  const fromEndText =
    link.ends.from.name || link.ends.from.apiName
      ? `${link.ends.from.name || link.toName}${link.ends.from.apiName ? ` (${link.ends.from.apiName})` : ''}`
      : null;
  const toEndText =
    link.ends.to.name || link.ends.to.apiName
      ? `${link.ends.to.name || link.fromName}${link.ends.to.apiName ? ` (${link.ends.to.apiName})` : ''}`
      : null;

  if (!link.apiName && !fromEndText && !toEndText) {
    return null;
  }

  const isSelf = link.from === link.to;

  return (
    <details key={link.id} className={styles.techDetails}>
      <summary
        className={styles.techDetailsSummary}
        data-testid={`graph-inspector-link-tech-${link.id}`}
      >
        端名与 API 名
      </summary>
      <dl className={styles.techDetailsList}>
        {link.apiName && (
          <div className={styles.techDetailRow}>
            <dt>API 名</dt>
            <dd className={styles.monoText}>{link.apiName}</dd>
          </div>
        )}
        {fromEndText && (
          <div className={styles.techDetailRow}>
            <dt>{isSelf ? '正向端' : `${link.fromName} → ${link.toName}`}</dt>
            <dd>{fromEndText}</dd>
          </div>
        )}
        {toEndText && (
          <div className={styles.techDetailRow}>
            <dt>{isSelf ? '反向端' : `${link.toName} → ${link.fromName}`}</dt>
            <dd>{toEndText}</dd>
          </div>
        )}
      </dl>
    </details>
  );
}

/** 渲染单条链接展开后的核心详情：两条业务短句、建模连接依据、按需技术名与跳转独立详情入口。 */
function LinkExpandedDetails({
  link,
  changeId,
  isModelingView,
  onOpenLinkDetail,
}: {
  readonly link: LinkSummary;
  readonly changeId: string | null;
  readonly isModelingView: boolean;
  readonly onOpenLinkDetail: (linkId: string) => void;
}): ReactElement {
  const sentences = resolveLinkSentences(link);
  const isSelf = link.from === link.to;
  const fromRole = isSelf ? link.ends.from.name?.trim() || null : null;
  const toRole = isSelf ? link.ends.to.name?.trim() || null : null;

  return (
    <div className={styles.edgeLinkBody}>
      <div className={styles.edgeSentenceList}>
        <p className={styles.inspectorSentence}>
          {fromRole && <strong className={styles.edgeRoleLabel}>{fromRole}：</strong>}
          {sentences.fromSentence}
        </p>
        <p className={styles.inspectorSentence}>
          {toRole && <strong className={styles.edgeRoleLabel}>{toRole}：</strong>}
          {sentences.toSentence}
        </p>
      </div>

      {isModelingView && <ModelingLinkSourceLine link={link} changeId={changeId} />}

      <div className={styles.edgeLinkFooter}>
        {isModelingView ? <LinkTechnicalDetails link={link} /> : <span />}
        <div className={styles.edgeLinkFooterActions}>
          <Button size="sm" kind="secondary" onClick={() => onOpenLinkDetail(link.id)}>
            打开链接详情
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 合并多条关系的紧凑手风琴列表：未选中项收起便于对照，支持键盘上下切换与定位突出显示。 */
function MergedEdgeLinkList({
  edgeId,
  links,
  highlightLinkId,
  changeId,
  canReadModeling,
  onOpenLinkDetail,
}: {
  readonly edgeId: string;
  readonly links: readonly LinkSummary[];
  readonly highlightLinkId: string | null | undefined;
  readonly changeId: string | null;
  readonly canReadModeling: (domainId: string) => boolean;
  readonly onOpenLinkDetail: (linkId: string) => void;
}): ReactElement {
  const resolveDefaultExpanded = (): string | null => {
    if (highlightLinkId && links.some((item) => item.id === highlightLinkId)) {
      return highlightLinkId;
    }
    return links[0]?.id ?? null;
  };

  const [expandedLinkId, setExpandedLinkId] = useState<string | null>(resolveDefaultExpanded);
  const lastTargetRef = useRef<{ edgeId: string; highlightLinkId: string | null | undefined }>({
    edgeId,
    highlightLinkId,
  });
  const triggerRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    const targetChanged =
      lastTargetRef.current.edgeId !== edgeId ||
      lastTargetRef.current.highlightLinkId !== highlightLinkId;
    lastTargetRef.current = { edgeId, highlightLinkId };

    if (targetChanged) {
      if (highlightLinkId && links.some((item) => item.id === highlightLinkId)) {
        setExpandedLinkId(highlightLinkId);
      } else {
        setExpandedLinkId(links[0]?.id ?? null);
      }
      return;
    }

    setExpandedLinkId((prev) => {
      if (prev === null) {
        return null;
      }
      return links.some((item) => item.id === prev) ? prev : (links[0]?.id ?? null);
    });
  }, [edgeId, highlightLinkId, links]);

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (links.length <= 1) {
      return;
    }
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') {
      nextIndex = (index + 1) % links.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = (index - 1 + links.length) % links.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = links.length - 1;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      triggerRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <ul className={styles.mergedLinkList} aria-label="合并关系列表">
      {links.map((link, index) => {
        const isExpanded = expandedLinkId === link.id;
        const isTargeted = highlightLinkId === link.id;
        const isModelingView = canReadModeling(link.domainId);
        const statusLabel = LINK_STATUS_LABELS[link.status] ?? link.status;
        const directionSummary = formatLinkDirectionSummary(link);

        return (
          <li
            key={link.id}
            className={cx(
              styles.mergedLinkItem,
              isExpanded && styles.mergedLinkItemExpanded,
            )}
            data-testid={`graph-inspector-link-${link.id}`}
            data-active={isExpanded ? 'true' : 'false'}
            data-targeted={isTargeted ? 'true' : undefined}
          >
            <button
              ref={(el) => {
                triggerRefs.current[index] = el;
              }}
              type="button"
              className={styles.mergedLinkTrigger}
              aria-expanded={isExpanded}
              data-testid={`graph-inspector-link-toggle-${link.id}`}
              onClick={() => setExpandedLinkId((prev) => (prev === link.id ? null : link.id))}
              onKeyDown={(event) => handleTriggerKeyDown(event, index)}
            >
              <span className={styles.mergedLinkChevron} aria-hidden="true">
                {isExpanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
              </span>
              <span className={styles.mergedLinkSummary}>
                <span className={styles.mergedLinkTitleRow}>
                  <span className={styles.inspectorRelTitle}>{link.name}</span>
                  <span className={styles.mergedLinkMeta}>
                    <StatusDot
                      tone={
                        link.status === 'active'
                          ? 'ok'
                          : link.status === 'deprecated'
                            ? 'warn'
                            : 'idle'
                      }
                      label={statusLabel}
                    />
                    {typeof link.revision === 'number' && (
                      <span className={styles.inspectorDraftTag}>草稿</span>
                    )}
                  </span>
                </span>
                <span className={styles.mergedLinkDirection}>{directionSummary}</span>
              </span>
            </button>

            {isExpanded && (
              <div className={styles.mergedLinkPanel}>
                <LinkExpandedDetails
                  link={link}
                  changeId={changeId}
                  isModelingView={isModelingView}
                  onOpenLinkDetail={onOpenLinkDetail}
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export interface GraphInspectorContentProps {
  readonly selection: GraphSelection;
  readonly activeDomainId: string | null;
  readonly nodes: readonly DefinitionHit[];
  readonly groups: readonly GraphGroup[];
  readonly edges: readonly GraphEdge[];
  readonly nodeReferenceKinds: ReadonlyMap<string, TypeGraphNodeReferenceKind>;
  readonly changeId: string | null;
  readonly canCreateLink: boolean;
  readonly isFocusModeOnNode: (nodeId: string) => boolean;
  readonly onFocusNode: (nodeId: string) => void;
  readonly onCreateLinkFromNode: (nodeId: string) => void;
  readonly onHideReferenceCategory?: (kind: 'public' | 'cross-group') => void;
  readonly onRemoveReference?: (id: string) => void;
  readonly onExpandGroup: (label: string, groupId: string) => void;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onSelectEdge: (edgeId: string, highlightLinkId?: string | null) => void;
  readonly onOpenObjectDetail: (objectId: string) => void;
  readonly onOpenLinkDetail: (linkId: string) => void;
}

/** 渲染右侧信息栏正文：保留图上快速查看、在图中隐藏参考对象与前往独立详情页（移除/停用走详情原有审批流程）。 */
export function GraphInspectorContent({
  selection,
  activeDomainId,
  nodes,
  groups,
  edges,
  nodeReferenceKinds,
  changeId,
  canCreateLink,
  isFocusModeOnNode,
  onFocusNode,
  onCreateLinkFromNode,
  onHideReferenceCategory,
  onRemoveReference,
  onExpandGroup,
  onSelectNode,
  onSelectEdge,
  onOpenObjectDetail,
  onOpenLinkDetail,
}: GraphInspectorContentProps): ReactElement | null {
  const session = useAuthenticatedSession();

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const groupById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);

  if (selection.kind === 'node') {
    const node = nodeById.get(selection.id);
    if (!node) {
      return null;
    }
    const isFocused = isFocusModeOnNode(node.id);
    const isDraft = typeof node.revision === 'number';
    const normalizedCount = isDraft ? null : normalizeObjectCountValue(node.count);
    const incidentEdges = edges.filter((e) => e.from === node.id || e.to === node.id);
    const statusLabel = LINK_STATUS_LABELS[node.status] ?? node.status;
    const primaryLabel = node.labels?.primary?.trim() || null;
    const nodeDomain = session.domains.find((d) => d.id === node.domainId);
    const rawDomainName = resolveDomainName(session.domains, node.domainId);
    const nodeDomainLabel =
      nodeDomain?.isPublic && !rawDomainName.includes('公共')
        ? `${rawDomainName}（公共分组）`
        : rawDomainName;
    const nodeDomainColor = domainColor(nodeDomain);
    const refKind = nodeReferenceKinds.get(node.id) ?? 'own';
    const isReferenceInSingleDomain = Boolean(activeDomainId && node.domainId !== activeDomainId);
    const canHideFromCanvas =
      isReferenceInSingleDomain &&
      Boolean(onRemoveReference || onHideReferenceCategory) &&
      (refKind === 'public' || refKind === 'cross-group');
    const hasModelingRead = Boolean(node.model) && canReadModelingForDomainId(session, node.domainId);
    const canStartLinkFromNode = canCreateLink && hasModelingRead;
    const unlinkableReason =
      canCreateLink && !hasModelingRead
        ? `如需新建关系，请联系「${nodeDomainLabel}」负责人开通模型引用权限。`
        : null;

    return (
      <div className={styles.inspectorBody} data-testid="graph-inspector-node">
        <div className={styles.inspectorActionRow}>
          {!isFocused && (!onRemoveReference || incidentEdges.length > 0) && (
            <Button
              size="sm"
              kind="primary"
              data-testid="graph-inspector-focus-btn"
              onClick={() => onFocusNode(node.id)}
            >
              只看相邻
            </Button>
          )}
          {canStartLinkFromNode && (
            <Button
              size="sm"
              kind={isFocused ? 'primary' : 'secondary'}
              data-testid="graph-inspector-create-link"
              onClick={() => onCreateLinkFromNode(node.id)}
            >
              新建关系
            </Button>
          )}
          <Button
            size="sm"
            kind="secondary"
            data-testid="graph-inspector-open-object"
            onClick={() => onOpenObjectDetail(node.id)}
          >
            打开对象详情
          </Button>
        </div>

        {canHideFromCanvas && (refKind === 'public' || refKind === 'cross-group') && (
          <div className={styles.inspectorSecondaryActions}>
            <Button
              size="sm"
              kind="ghost"
              data-testid="graph-inspector-hide-reference"
              onClick={() =>
                onRemoveReference ? onRemoveReference(node.id) : onHideReferenceCategory?.(refKind)
              }
            >
              {onRemoveReference
                ? '从画布移除'
                : refKind === 'public' ? '在图中隐藏公共分组' : '在图中隐藏跨组直连'}
            </Button>
          </div>
        )}

        {unlinkableReason && (
          <p
            className={styles.inspectorEmptyText}
            role="status"
            data-testid="graph-inspector-unlinkable-reason"
          >
            {unlinkableReason}
          </p>
        )}

        <dl className={styles.inspectorMetaGrid}>
          <div className={isReferenceInSingleDomain ? styles.inspectorMetaItemFull : styles.inspectorMetaItem}>
            <dt>所属分组</dt>
            <dd className={styles.inspectorDomainLine}>
              <span
                className={styles.inspectorDomainSwatch}
                style={{ backgroundColor: nodeDomainColor }}
                aria-hidden="true"
              />
              <span>{nodeDomainLabel}</span>
              {isReferenceInSingleDomain && refKind === 'cross-group' && (
                <span className={styles.inspectorTag}>跨组引用</span>
              )}
            </dd>
          </div>
          <div className={styles.inspectorMetaItem}>
            <dt>状态</dt>
            <dd className={styles.inspectorStatusLine}>
              <StatusDot
                tone={
                  node.status === 'active'
                    ? 'ok'
                    : node.status === 'deprecated'
                      ? 'warn'
                      : 'idle'
                }
                label={statusLabel}
              />
              {isDraft && <span className={styles.inspectorDraftTag}>草稿</span>}
            </dd>
          </div>
          {!isDraft && (
            <div className={styles.inspectorMetaItem} data-testid="graph-inspector-node-count">
              <dt>对象数</dt>
              <dd
                className={cx(
                  styles.inspectorCountValue,
                  normalizedCount === null && styles.inspectorCountUnknown,
                )}
              >
                {formatObjectCountNumber(normalizedCount)}
              </dd>
            </div>
          )}
          {typeof node.revision === 'number' && (
            <DraftNodeDataSourceItem
              node={node}
              draftRevision={node.revision}
              changeId={changeId}
              hasModelingRead={hasModelingRead}
            />
          )}
          {primaryLabel && (
            <div className={styles.inspectorMetaItem}>
              <dt>主标签</dt>
              <dd>{primaryLabel}</dd>
            </div>
          )}
          {node.grain && (
            <div className={styles.inspectorMetaItemFull}>
              <dt>一条记录代表什么</dt>
              <dd>{node.grain}</dd>
            </div>
          )}
        </dl>

        <section className={styles.inspectorSection}>
          <div className={styles.inspectorSectionHeader}>
            <h3 className={styles.inspectorSectionTitle}>
              关联关系 ({incidentEdges.reduce((sum, e) => sum + e.count, 0)})
            </h3>
          </div>

          {incidentEdges.length === 0 ? (
            <p className={styles.inspectorEmptyText}>当前视图暂无关联关系。</p>
          ) : (
            <ul className={styles.inspectorList}>
              {incidentEdges.map((edge) => {
                const edgeId = buildGraphEdgeId(edge);
                const isSelf = edge.from === edge.to;
                const otherId = isSelf ? node.id : edge.from === node.id ? edge.to : edge.from;
                const otherNode = nodeById.get(otherId);
                const otherGroup = groupById.get(otherId);

                if (otherGroup && otherGroup.collapsed) {
                  const groupName = formatGroupDisplayName(otherGroup.label);
                  const kind = otherGroup.id.startsWith('domain:') ? '分组' : '标签';
                  return (
                    <li key={edgeId} className={styles.inspectorListItem}>
                      <div className={styles.inspectorRelTop}>
                        <span className={styles.inspectorRelTitle}>
                          {groupName}（折叠{kind}）
                        </span>
                        <span className={styles.inspectorTag}>{edge.count} 条</span>
                      </div>
                      <div className={styles.inspectorRelActions}>
                        <Button
                          size="sm"
                          kind="ghost"
                          onClick={() => onExpandGroup(otherGroup.label, otherGroup.id)}
                        >
                          展开{kind}
                        </Button>
                        <Button size="sm" kind="ghost" onClick={() => onSelectEdge(edgeId)}>
                          查看连线
                        </Button>
                      </div>
                    </li>
                  );
                }

                const counterpartLabel = isSelf
                  ? `${node.name}（自环）`
                  : (otherNode?.name ??
                      (edge.links[0]
                        ? edge.links[0].from === node.id
                          ? edge.links[0].toName
                          : edge.links[0].fromName
                        : otherId));

                return (
                  <li key={edgeId} className={styles.inspectorListItem}>
                    <div className={styles.inspectorRelTop}>
                      {!isSelf && otherNode ? (
                        <button
                          type="button"
                          className={styles.inspectorLinkBtn}
                          data-testid={`graph-inspector-goto-node-${otherNode.id}`}
                          onClick={() => onSelectNode(otherNode.id)}
                        >
                          {counterpartLabel}
                        </button>
                      ) : (
                        <span className={styles.inspectorRelTitle}>{counterpartLabel}</span>
                      )}
                      <span className={styles.inspectorTag}>
                        {edge.count > 1
                          ? `${edge.count} 条`
                          : LINK_CARDINALITY_LABELS[edge.links[0]?.cardinality ?? 'oneToMany']}
                      </span>
                    </div>

                    {edge.links.map((link) => {
                      const sentences = resolveLinkSentences(link);
                      const fromThisNode = link.from === node.id;
                      const cardLabel =
                        edge.count > 1
                          ? LINK_CARDINALITY_LABELS[link.cardinality] ?? link.cardinality
                          : null;
                      return (
                        <div key={link.id} className={styles.inspectorMiniLink}>
                          <div className={styles.inspectorMiniLinkHead}>
                            <button
                              type="button"
                              className={styles.inspectorSubLinkBtn}
                              data-testid={`graph-inspector-open-edge-link-${link.id}`}
                              onClick={() => onSelectEdge(edgeId, link.id)}
                            >
                              {link.name}
                            </button>
                            {cardLabel && <span className={styles.inspectorTag}>{cardLabel}</span>}
                            {typeof link.revision === 'number' && (
                              <span className={styles.inspectorDraftTag}>草稿</span>
                            )}
                          </div>
                          <p className={styles.inspectorSentence}>
                            {fromThisNode ? sentences.fromSentence : sentences.toSentence}
                          </p>
                          {isSelf && sentences.toSentence !== sentences.fromSentence && (
                            <p className={styles.inspectorSentence}>{sentences.toSentence}</p>
                          )}
                        </div>
                      );
                    })}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    );
  }

  if (selection.kind === 'group') {
    const group = groupById.get(selection.id);
    if (!group) {
      return null;
    }
    const groupDomain = session.domains.find((d) => d.id === group.domainId);
    const domainName = resolveDomainName(session.domains, group.domainId);
    const groupDomainColor = domainColor(groupDomain);
    const isDomain = group.id.startsWith('domain:');
    const kind = isDomain ? '分组' : '标签';
    const incidentEdges = edges.filter((e) => e.from === group.id || e.to === group.id);

    return (
      <div className={styles.inspectorBody} data-testid="graph-inspector-group">
        <div className={styles.inspectorActionRow}>
          <Button
            size="sm"
            kind="primary"
            data-testid="graph-inspector-expand-group"
            onClick={() => onExpandGroup(group.label, group.id)}
          >
            展开此{kind}
          </Button>
        </div>

        {!isDomain && (
          <dl className={styles.inspectorMetaGrid}>
            <div className={styles.inspectorMetaItem}>
              <dt>所属分组</dt>
              <dd className={styles.inspectorDomainLine}>
                <span
                  className={styles.inspectorDomainSwatch}
                  style={{ backgroundColor: groupDomainColor }}
                  aria-hidden="true"
                />
                <span>{domainName}</span>
              </dd>
            </div>
            <div className={styles.inspectorMetaItem}>
              <dt>包含类型数</dt>
              <dd>{group.memberCount} 个</dd>
            </div>
          </dl>
        )}

        <section className={styles.inspectorSection}>
          <div className={styles.inspectorSectionHeader}>
            <h3 className={styles.inspectorSectionTitle}>
              跨{kind}关系 ({incidentEdges.reduce((sum, e) => sum + e.count, 0)})
            </h3>
          </div>
          {incidentEdges.length === 0 ? (
            <p className={styles.inspectorEmptyText}>当前视图暂无跨{kind}关系。</p>
          ) : (
            <ul className={styles.inspectorList}>
              {incidentEdges.map((edge) => {
                const edgeId = buildGraphEdgeId(edge);
                const otherId = edge.from === group.id ? edge.to : edge.from;
                const otherNode = nodeById.get(otherId);
                const otherGroup = groupById.get(otherId);
                const otherName = otherNode
                  ? otherNode.name
                  : otherGroup
                    ? formatGroupDisplayName(otherGroup.label)
                    : otherId;
                return (
                  <li key={edgeId} className={styles.inspectorListItem}>
                    <div className={styles.inspectorRelTop}>
                      <button
                        type="button"
                        className={styles.inspectorLinkBtn}
                        onClick={() => onSelectEdge(edgeId)}
                      >
                        {otherName}
                      </button>
                      <span className={styles.inspectorTag}>{edge.count} 条</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    );
  }

  // 选中边：完整列出合并边上的所有并行链接、两个方向与建模连接依据
  const edge = edges.find((e) => buildGraphEdgeId(e) === selection.id);
  if (!edge) {
    return null;
  }

  const isSelfLoop = edge.from === edge.to;
  const fromNode = nodeById.get(edge.from);
  const toNode = nodeById.get(edge.to);
  const fromGroup = groupById.get(edge.from);
  const toGroup = groupById.get(edge.to);
  const fromLabel = fromNode?.name ?? (fromGroup ? formatGroupDisplayName(fromGroup.label) : edge.from);
  const toLabel = toNode?.name ?? (toGroup ? formatGroupDisplayName(toGroup.label) : edge.to);
  const singleLink = edge.links.length === 1 ? edge.links[0]! : null;

  const renderEndpoint = (node: DefinitionHit | undefined, group: GraphGroup | undefined, label: string) => {
    if (!node && !group) return <span>{label}</span>;
    return (
      <button
        type="button"
        className={styles.inspectorLinkBtn}
        aria-label={group ? `展开 ${label}` : `定位到对象 ${label}`}
        onClick={() => {
          if (group) onExpandGroup(group.label, group.id);
          else if (node) onSelectNode(node.id);
        }}
      >
        {group ? `展开 ${label}` : label}
      </button>
    );
  };

  const renderEndpointHeader = (): ReactElement => (
    <div className={styles.inspectorEdgeSummary}>
      <div className={styles.inspectorEndpointRow}>
        {renderEndpoint(fromNode, fromGroup, fromLabel)}
        {isSelfLoop ? (
          singleLink && <span className={styles.inspectorTag}>自环</span>
        ) : (
          <>
            <span className={styles.inspectorEndpointSep} aria-hidden="true">
              ↔
            </span>
            {renderEndpoint(toNode, toGroup, toLabel)}
          </>
        )}
      </div>
    </div>
  );

  // 单条关系：页头呈现名称与状态，正文给出一组可点端点、一次方向与数量限制、两端业务语句、建模依据与移除/详情操作
  if (singleLink) {
    const isModelingView = canReadModelingForDomainId(session, singleLink.domainId);
    const linkDomain = session.domains.find((d) => d.id === singleLink.domainId);
    const linkDomainName = resolveDomainName(session.domains, singleLink.domainId);

    return (
      <div className={styles.inspectorBody} data-testid="graph-inspector-edge">
        {renderEndpointHeader()}

        <div
          className={styles.inspectorSingleLink}
          data-testid={`graph-inspector-link-${singleLink.id}`}
        >
          <div className={styles.singleLinkMetaRow}>
            <span className={styles.singleLinkDirectionSummary}>
              {formatLinkDirectionSummary(singleLink)}
            </span>
            <span className={styles.inspectorDomainLine}>
              <span
                className={styles.inspectorDomainSwatch}
                style={{ backgroundColor: domainColor(linkDomain) }}
                aria-hidden="true"
              />
              <span>{linkDomainName}</span>
            </span>
          </div>
          <LinkExpandedDetails
            link={singleLink}
            changeId={changeId}
            isModelingView={isModelingView}
            onOpenLinkDetail={onOpenLinkDetail}
          />
        </div>
      </div>
    );
  }

  return (
    <div className={styles.inspectorBody} data-testid="graph-inspector-edge">
      {renderEndpointHeader()}

      {edge.links.length > 0 && (
        <MergedEdgeLinkList
          edgeId={selection.id}
          links={edge.links}
          highlightLinkId={selection.highlightLinkId}
          changeId={changeId}
          canReadModeling={(domainId) => canReadModelingForDomainId(session, domainId)}
          onOpenLinkDetail={onOpenLinkDetail}
        />
      )}
    </div>
  );
}
