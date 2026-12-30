// 类型图主页面：装配页头图表切换、占满工作台高度的画布容器、右侧检查栏同步与空态/阻断/错误边界。
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router';
import { useAuthenticatedSession } from '../../app/session/SessionContext';
import { useWorkspace, useWritableChange } from '../../app/WorkspaceContext';
import {
  canAccessChanges,
  getEditableChangeDomains,
  resolveDomainName,
} from '../../shared/api/changes';
import { canReadModelingInDomain, getWritableDefinitionDomains } from '../../shared/api/definitions';
import { domainColor } from '../../shared/domainColor';
import {
  LINK_STATUS_LABELS,
  LinkChangePickerDialog,
  LinkTargetDomainDialog,
  LinkWizardDialog,
} from '../../shared/links';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GData,
  GGraph,
  GObject,
  IconPlus,
  type InspectorLayoutMetrics,
  Menu,
} from '../../shared/ui';
import {
  CanvasCreateMenu,
  TYPE_GRAPH_CREATE_MENU_LABELS,
  useCanvasCreateMenu,
} from './components/CanvasCreateMenu';
import { computeEmptyCanvasViewportBounds } from './model/nodePlacement';
import { GraphCanvas } from './components/GraphCanvas';
import { GraphObjectSearch } from './components/GraphObjectSearch';
import { GraphViewControls } from './components/GraphViewControls';
import { GraphInspectorContent } from './components/GraphInspectorContent';
import { LayoutConflictDialog } from './components/LayoutConflictDialog';
import { useGraphLinkCreation } from './hooks/useGraphLinkCreation';
import { useGraphObjectCounts } from './hooks/useGraphObjectCounts';
import { type PositionedGraphItem, useTypeGraph } from './hooks/useTypeGraph';
import {
  buildGraphEdgeId,
  type CanvasBoundsRect,
  formatGroupDisplayName,
  type GraphConnectExtension,
} from './model/graphModel';
import styles from './TypeGraphPage.module.css';

export type TypeGraphCreateObjectMode = 'from-table' | 'manual';

export interface TypeGraphCreateObjectRequest {
  readonly requestId: number;
  readonly mode: TypeGraphCreateObjectMode;
  readonly preferredWorldPos: PositionedGraphItem | null;
  readonly viewportBounds: CanvasBoundsRect | null;
}

export interface TypeGraphObjectCreatedPayload {
  readonly objectId: string;
  readonly domainId: string;
  readonly changeId: string;
  readonly primaryLabel: string | null;
  readonly preferredWorldPos: PositionedGraphItem | null;
  readonly viewportBounds: CanvasBoundsRect | null;
}

export interface TypeGraphCreateObjectFlowRenderProps {
  readonly mounted: boolean;
  readonly request: TypeGraphCreateObjectRequest | null;
  readonly onRequestConsumed: (requestId: number) => void;
  readonly onObjectCreated: (payload: TypeGraphObjectCreatedPayload) => void;
}

export interface TypeGraphCreateChangeRenderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (changeId: string) => void;
}

export interface TypeGraphPageProps {
  /** 可选的新建改动单弹窗渲染器。 */
  renderCreateChangeDialog?: (props: TypeGraphCreateChangeRenderProps) => ReactNode;
  /** 由路由装配层懒注入的对象类型原地新建宿主，避免跨功能目录直接耦合。 */
  renderCreateObjectFlow?: (props: TypeGraphCreateObjectFlowRenderProps) => ReactNode;
}

const WORKBENCH_SCROLL_SELECTOR = '[data-inspector-content="true"]';

/** 渲染类型图工作区：读图、自动排布与避障走线、折叠聚焦、手拖存布局、原地新建对象、拖线建链、路径查询与检查栏让位。 */
export function TypeGraphPage({
  renderCreateChangeDialog,
  renderCreateObjectFlow,
}: TypeGraphPageProps = {}): ReactElement {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();
  const writableChange = useWritableChange();
  const navigate = useNavigate();

  const {
    activeDomain,
    buildPathWithDomain,
    isAllDomainsSelected,
    setHeaderSlots,
    setInspector,
  } = workspace;

  const activeDomainId = activeDomain?.id ?? null;
  const activeDomainName = isAllDomainsSelected
    ? '全部分组'
    : (activeDomain?.name ?? '当前分组');
  const activeDomainColor = useMemo(() => domainColor(activeDomain), [activeDomain]);

  const domainNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const domain of session.domains) {
      map.set(domain.id, domain.name);
    }
    return map;
  }, [session.domains]);

  const writableDomains = useMemo(() => getWritableDefinitionDomains(session), [session]);
  const canOpenChange = useMemo(
    () => canAccessChanges(session) && getEditableChangeDomains(session).length > 0,
    [session],
  );
  const canCreateObjects =
    writableDomains.length > 0 && (canOpenChange || Boolean(writableChange));

  const typeGraph = useTypeGraph();
  const displayNodes = useGraphObjectCounts({
    queryScope: workspace.queryScope,
    domainScope: workspace.selectedDomainValue,
    changeSetId: typeGraph.verifiedChangeId,
    enabled:
      typeGraph.readMode !== 'disabled' &&
      !typeGraph.blockedState &&
      !typeGraph.readError &&
      typeGraph.graph !== null &&
      !typeGraph.isLoading &&
      !typeGraph.isFetching &&
      !typeGraph.isLayouting,
    visibleNodes: typeGraph.visibleNodes,
  });
  const { refreshAfterObjectCreated } = typeGraph;
  const linkCreation = useGraphLinkCreation({
    visibleNodes: typeGraph.visibleNodes,
    onLinkCommitted: typeGraph.refreshAfterLinkCreated,
  });

  const [createFlowMounted, setCreateFlowMounted] = useState(false);
  const [createObjectRequest, setCreateObjectRequest] =
    useState<TypeGraphCreateObjectRequest | null>(null);
  const createRequestSeqRef = useRef(0);
  const usableViewportBoundsGetterRef = useRef<(() => CanvasBoundsRect | null) | null>(null);

  const triggerCreateObject = useCallback(
    (
      mode: TypeGraphCreateObjectMode,
      preferredWorldPos: PositionedGraphItem | null,
      explicitViewportBounds?: CanvasBoundsRect | null,
    ) => {
      if (!canCreateObjects) {
        return;
      }
      createRequestSeqRef.current += 1;
      const viewportBounds =
        explicitViewportBounds !== undefined
          ? explicitViewportBounds
          : (usableViewportBoundsGetterRef.current?.() ?? null);
      setCreateFlowMounted(true);
      setCreateObjectRequest({
        requestId: createRequestSeqRef.current,
        mode,
        preferredWorldPos,
        viewportBounds,
      });
    },
    [canCreateObjects],
  );

  const handleRequestCreateObjectAt = useCallback(
    (
      mode: TypeGraphCreateObjectMode,
      worldPos: PositionedGraphItem,
      viewportBounds: CanvasBoundsRect | null,
    ) => {
      triggerCreateObject(mode, worldPos, viewportBounds);
    },
    [triggerCreateObject],
  );

  const handleCreateObjectConsumed = useCallback((requestId: number) => {
    setCreateObjectRequest((prev) => (prev && prev.requestId === requestId ? null : prev));
  }, []);

  const handleObjectCreated = useCallback(
    (payload: TypeGraphObjectCreatedPayload) => {
      refreshAfterObjectCreated(payload);
    },
    [refreshAfterObjectCreated],
  );

  const connectExtension = useMemo<GraphConnectExtension>(
    () => ({
      enabled: linkCreation.canCreateLink,
      canConnectNode: linkCreation.isNodeLinkable,
      onConnectNodes: linkCreation.requestCreateLink,
    }),
    [linkCreation.canCreateLink, linkCreation.isNodeLinkable, linkCreation.requestCreateLink],
  );

  const pageRef = useRef<HTMLDivElement | null>(null);
  const [canvasHeightPx, setCanvasHeightPx] = useState<number | null>(null);
  const [hasTopBanner, setHasTopBanner] = useState(false);
  const [inspectorMetrics, setInspectorMetrics] = useState<InspectorLayoutMetrics | null>(null);

  // 动态测量工作台内容滚动容器真实高度，让画布吃满剩余视口而不出现外层双滚动条
  useEffect(() => {
    const pageEl = pageRef.current;
    if (!pageEl) {
      return;
    }
    const scrollEl = pageEl.closest<HTMLElement>(WORKBENCH_SCROLL_SELECTOR);
    if (!scrollEl) {
      return;
    }

    const measure = (): void => {
      const prevEl = pageEl.previousElementSibling as HTMLElement | null;
      const bannerHeight = prevEl ? Math.ceil(prevEl.getBoundingClientRect().height) : 0;
      const bannerPresent = bannerHeight > 0;
      setHasTopBanner((prev) => (prev === bannerPresent ? prev : bannerPresent));

      const available = bannerPresent
        ? Math.max(380, Math.floor(scrollEl.clientHeight - bannerHeight - 36))
        : Math.max(420, Math.floor(scrollEl.clientHeight));
      setCanvasHeightPx((prev) => (prev === available ? prev : available));
    };

    measure();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(scrollEl);
    if (pageEl.parentElement) {
      observer.observe(pageEl.parentElement);
    }
    const prevEl = pageEl.previousElementSibling as HTMLElement | null;
    if (prevEl) {
      observer.observe(prevEl);
    }
    return () => observer.disconnect();
  }, []);

  const openListViewRef = useRef<() => void>(() => {});
  openListViewRef.current = () => {
    void navigate(buildPathWithDomain('/object-types'));
  };
  const triggerCreateFromHeaderRef = useRef<(mode: TypeGraphCreateObjectMode) => void>(() => {});
  triggerCreateFromHeaderRef.current = (mode) => {
    triggerCreateObject(mode, null);
  };

  // 页头槽位仅依赖稳定回调与权限标量，提供“图 / 列表”切换及唯一顶部新建对象入口
  useEffect(() => {
    setHeaderSlots({
      title: '类型图',
      primaryActionSlot: (
        <div className={styles.headerActionGroup}>
          <div
            className={styles.viewToggleGroup}
            role="group"
            aria-label="切换图与列表视图"
            data-testid="type-graph-view-switch"
          >
            <span className={cx(styles.viewToggleItem, styles.viewToggleActive)} aria-current="page">
              <GGraph size={14} />
              <span>图</span>
            </span>
            <button
              type="button"
              className={styles.viewToggleItem}
              data-testid="type-graph-switch-to-list"
              onClick={() => openListViewRef.current()}
            >
              <GObject size={14} />
              <span>列表</span>
            </button>
          </div>
          {canCreateObjects && (
            <Menu
              align="end"
              side="bottom"
              sideOffset={6}
              trigger={
                <Button
                  kind="primary"
                  size="sm"
                  icon={IconPlus}
                  data-testid="type-graph-create-object-btn"
                >
                  新建对象类型
                </Button>
              }
              items={[
                {
                  id: 'from-table',
                  label: TYPE_GRAPH_CREATE_MENU_LABELS.fromTable,
                  icon: GData,
                  onSelect: () => triggerCreateFromHeaderRef.current('from-table'),
                },
                {
                  id: 'manual',
                  label: TYPE_GRAPH_CREATE_MENU_LABELS.manual,
                  icon: GObject,
                  onSelect: () => triggerCreateFromHeaderRef.current('manual'),
                },
              ]}
            />
          )}
        </div>
      ),
    });
    return () => {
      setHeaderSlots({});
    };
  }, [setHeaderSlots, canCreateObjects]);

  // 页面卸载时关闭工作台右侧检查栏，避免残留旧详情
  useEffect(() => {
    return () => {
      setInspector(null);
    };
  }, [setInspector]);

  const handleInspectorLayoutChange = useCallback((metrics: InspectorLayoutMetrics) => {
    setInspectorMetrics((prev) => {
      if (
        prev &&
        prev.open === metrics.open &&
        prev.effectiveMode === metrics.effectiveMode &&
        prev.occludedRect.width === metrics.occludedRect.width &&
        prev.remainingSize.width === metrics.remainingSize.width &&
        prev.containerSize.width === metrics.containerSize.width
      ) {
        return prev;
      }
      return metrics;
    });
  }, []);

  const handleOpenObjectDetail = useCallback(
    (objectId: string) => {
      void navigate(buildPathWithDomain(`/object-types?select=${encodeURIComponent(objectId)}`));
    },
    [navigate, buildPathWithDomain],
  );

  const handleOpenLinkDetail = useCallback(
    (linkId: string) => {
      void navigate(buildPathWithDomain(`/link-types?select=${encodeURIComponent(linkId)}`));
    },
    [navigate, buildPathWithDomain],
  );

  const {
    selection,
    setSelection,
    visibleNodes,
    visibleGroups,
    visibleEdges,
    nodeReferenceKinds,
    verifiedChangeId,
    viewMode,
    showPublicGroup,
    showCrossGroup,
    toggleShowPublicGroup,
    toggleShowCrossGroup,
    enterFocusMode,
    selectLabelView,
    toggleDomain,
    referenceIds,
    removeReference,
    personalView,
    graph: sourceGraph,
  } = typeGraph;

  const handleExpandGroup = useCallback(
    (label: string, id: string) => {
      if (id.startsWith('domain:')) toggleDomain(id.slice(7));
      else selectLabelView(label);
    },
    [toggleDomain, selectLabelView],
  );

  const handleHideReferenceCategory = useCallback(
    (kind: 'public' | 'cross-group') => {
      if (kind === 'public' && showPublicGroup) {
        toggleShowPublicGroup();
      } else if (kind === 'cross-group' && showCrossGroup) {
        toggleShowCrossGroup();
      }
    },
    [showCrossGroup, showPublicGroup, toggleShowCrossGroup, toggleShowPublicGroup],
  );

  const handleCloseInspector = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setSelection(null);
      }
    },
    [setSelection],
  );

  const isFocusModeOnNode = useCallback(
    (nodeId: string) => viewMode.kind === 'focus' && viewMode.nodeId === nodeId,
    [viewMode],
  );

  const handleSelectNodeFromInspector = useCallback(
    (nodeId: string) => {
      setSelection({ kind: 'node', id: nodeId });
    },
    [setSelection],
  );

  const handleSelectEdgeFromInspector = useCallback(
    (edgeId: string, highlightLinkId?: string | null) => {
      setSelection({ kind: 'edge', id: edgeId, highlightLinkId });
    },
    [setSelection],
  );

  const canCreateLinkFromGraph = linkCreation.canCreateLink;
  const handleCreateLinkFromInspector = linkCreation.requestCreateLink;

  // 将选中卡片、边或折叠分组同步到工作台右侧检查栏；禁止把 inspectorMetrics 放入依赖以防重入

  useEffect(() => {
    if (!selection) {
      setInspector(null);
      return;
    }

    let title = '详情';
    let description: string | undefined;

    if (selection.kind === 'node') {
      const node = visibleNodes.find((n) => n.id === selection.id);
      if (!node) {
        setInspector(null);
        return;
      }
      title = node.name;
      const matchedDomain = session.domains.find((d) => d.id === node.domainId);
      const rawDomainLabel = resolveDomainName(session.domains, node.domainId);
      const domainLabel =
        matchedDomain?.isPublic && !rawDomainLabel.includes('公共')
          ? `${rawDomainLabel}（公共分组）`
          : rawDomainLabel;
      description = node.model && node.apiName ? `${node.apiName} · ${domainLabel}` : domainLabel;
    } else if (selection.kind === 'group') {
      const group = visibleGroups.find((g) => g.id === selection.id);
      if (!group) {
        setInspector(null);
        return;
      }
      title = formatGroupDisplayName(group.label);
      description = `${resolveDomainName(session.domains, group.domainId)} · ${group.memberCount} 个对象类型`;
    } else {
      const edge = visibleEdges.find((e) => buildGraphEdgeId(e) === selection.id);
      if (!edge) {
        setInspector(null);
        return;
      }
      if (edge.links.length === 1) {
        const link = edge.links[0]!;
        title = link.name;
        const statusLabel = LINK_STATUS_LABELS[link.status] ?? link.status;
        const metaParts = [statusLabel];
        if (typeof link.revision === 'number') {
          metaParts.push('草稿');
        }
        description = metaParts.join(' · ');
      } else {
        title = edge.from === edge.to ? '自环关系' : '关联关系';
        description = `共 ${edge.count} 条`;
      }
    }

    setInspector({
      open: true,
      autoHideTarget: selection,
      title,
      description,
      onOpenChange: handleCloseInspector,
      onLayoutChange: handleInspectorLayoutChange,
      content: (
        <GraphInspectorContent
          selection={selection}
          activeDomainId={activeDomainId}
          nodes={displayNodes}
          groups={visibleGroups}
          edges={visibleEdges}
          nodeReferenceKinds={nodeReferenceKinds}
          changeId={verifiedChangeId}
          canCreateLink={canCreateLinkFromGraph}
          isFocusModeOnNode={isFocusModeOnNode}
          onFocusNode={enterFocusMode}
          onCreateLinkFromNode={handleCreateLinkFromInspector}
          onHideReferenceCategory={personalView ? undefined : handleHideReferenceCategory}
          onRemoveReference={
            !personalView && selection.kind === 'node' && referenceIds.includes(selection.id)
              && (nodeReferenceKinds.get(selection.id) === 'public'
                ? !showPublicGroup
                : !showCrossGroup || !sourceGraph?.nodes.some((node) => node.id === selection.id))
              ? removeReference : undefined
          }
          onExpandGroup={handleExpandGroup}
          onSelectNode={handleSelectNodeFromInspector}
          onSelectEdge={handleSelectEdgeFromInspector}
          onOpenObjectDetail={handleOpenObjectDetail}
          onOpenLinkDetail={handleOpenLinkDetail}
        />
      ),
    });
  }, [
    selection,
    activeDomainId,
    visibleNodes,
    displayNodes,
    visibleGroups,
    visibleEdges,
    nodeReferenceKinds,
    verifiedChangeId,
    canCreateLinkFromGraph,
    session.domains,
    setInspector,
    handleCloseInspector,
    handleInspectorLayoutChange,
    isFocusModeOnNode,
    enterFocusMode,
    handleCreateLinkFromInspector,
    handleHideReferenceCategory,
    handleExpandGroup,
    referenceIds,
    removeReference,
    personalView,
    sourceGraph,
    showPublicGroup,
    showCrossGroup,
    handleSelectNodeFromInspector,
    handleSelectEdgeFromInspector,
    handleOpenObjectDetail,
    handleOpenLinkDetail,
  ]);

  const [emptySearchOpen, setEmptySearchOpen] = useState(false);
  const isEmptyGraph =
    !typeGraph.blockedState &&
    !typeGraph.readError &&
    !typeGraph.isLoading &&
    typeGraph.graph !== null &&
    !visibleNodes.length &&
    typeGraph.graph.nodes.length === 0 &&
    typeGraph.graph.groups.length === 0;

  const emptyMenu = useCanvasCreateMenu({
    enabled: isEmptyGraph && canCreateObjects,
    scopeKey: typeGraph.scopeKey,
    containerRef: pageRef,
    resolveWorldPoint: (x, y, rect) => ({ x: x - rect.left, y: y - rect.top }),
    resolveViewportBounds: (rect) => computeEmptyCanvasViewportBounds(rect.width, rect.height),
    onSelect: handleRequestCreateObjectAt,
  });

  return (
    <div
      ref={pageRef}
      className={cx(styles.page, hasTopBanner ? styles.pageWithBanner : styles.pageEdgeToEdge)}
      style={canvasHeightPx ? { height: `${canvasHeightPx}px` } : undefined}
      data-testid="type-graph-page"
    >
      {typeGraph.blockedState ? (
        <div className={styles.centerState}>
          <EmptyState
            icon={GGraph}
            message={typeGraph.blockedState.message}
            action={
              typeGraph.blockedState.actionLabel && typeGraph.blockedState.onAction ? (
                <Button size="sm" kind="primary" onClick={typeGraph.blockedState.onAction}>
                  {typeGraph.blockedState.actionLabel}
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : typeGraph.readError ? (
        <div className={styles.centerState}>
          <div className={styles.errorWrap}>
            <ErrorNotice
              message={typeGraph.readError.detail || typeGraph.readError.title}
              requestId={typeGraph.readError.requestId ?? undefined}
              action={
                <Button size="sm" kind="secondary" onClick={() => void typeGraph.refetch()}>
                  重试
                </Button>
              }
            />
          </div>
        </div>
      ) : typeGraph.isLoading ? (
        <div className={styles.centerState} role="status">
          正在加载类型图…
        </div>
      ) : isEmptyGraph ? (
        <div
          className={styles.centerState}
          data-testid="type-graph-empty"
          onContextMenu={emptyMenu.openFromContextMenuEvent}
        >
          {canCreateLinkFromGraph && writableDomains.some((d) => d.id === activeDomainId) &&
            session.domains.some((d) => d.id !== activeDomainId && canReadModelingInDomain(session, d)) && (
              <div className={styles.topControls}>
                <GraphObjectSearch
                  key={typeGraph.scopeKey}
                  open={emptySearchOpen}
                  onOpenChange={setEmptySearchOpen}
                  value={typeGraph.searchText}
                  onValueChange={typeGraph.setSearchText}
                  visibleNodes={visibleNodes}
                  visibleGroups={visibleGroups}
                  domainNames={domainNames}
                  changeId={verifiedChangeId}
                  allowReferences
                  onReferenceNode={typeGraph.referenceNode}
                  onLocateNode={(id) => setSelection({ kind: 'node', id })}
                  onExpandGroup={selectLabelView}
                />
              </div>
            )}
          <EmptyState
            icon={GGraph}
            message={
              canCreateObjects
                ? '当前范围内还没有对象类型。'
                : '当前范围内没有可见的对象类型。'
            }
          />
          <CanvasCreateMenu
            menuState={emptyMenu.menuState}
            visible={canCreateObjects}
            onSelect={emptyMenu.selectMode}
            onClose={emptyMenu.closeMenu}
          />
        </div>
      ) : (
        <GraphCanvas
          scopeKey={typeGraph.scopeKey}
          allNodes={typeGraph.graph?.nodes}
          verifiedChangeId={verifiedChangeId}
          onReferenceNode={typeGraph.referenceNode}
          onExpandDomain={typeGraph.toggleDomain}
          privateView={Boolean(typeGraph.personalView)}
          viewControls={<GraphViewControls key={'views:' + typeGraph.scopeKey} graph={typeGraph} domains={session.domains} />}
          activeDomainId={activeDomainId}
          activeDomainName={activeDomainName}
          activeDomainColor={activeDomainColor}
          domains={session.domains}
          domainNames={domainNames}
          visibleNodes={displayNodes}
          visibleGroups={typeGraph.visibleGroups}
          visibleEdges={typeGraph.visibleEdges}
          allGroups={typeGraph.allGroups}
          publicNodeCount={typeGraph.publicNodeCount}
          crossGroupNodeCount={typeGraph.crossGroupNodeCount}
          nodeReferenceKinds={typeGraph.nodeReferenceKinds}
          draftNodeCount={typeGraph.draftNodeCount}
          collapsedGroupCount={typeGraph.collapsedGroupCount}
          viewMode={typeGraph.viewMode}
          showPublicGroup={typeGraph.showPublicGroup}
          showCrossGroup={typeGraph.showCrossGroup}
          searchText={typeGraph.searchText}
          savedViewport={typeGraph.viewport}
          isLayouting={typeGraph.isLayouting}
          isFetching={typeGraph.isFetching}
          positions={typeGraph.positions}
          routedEdges={typeGraph.routedEdges}
          layoutVersion={typeGraph.layoutVersion}
          forceFitVersion={typeGraph.forceFitVersion}
          selection={typeGraph.selection}
          inspectorMetrics={inspectorMetrics}
          connectExtension={connectExtension}
          canCreateObjects={canCreateObjects}
          onRequestCreateObjectAt={handleRequestCreateObjectAt}
          usableViewportBoundsGetterRef={usableViewportBoundsGetterRef}
          layoutSave={typeGraph.layoutSave}
          pathQueryOpen={typeGraph.pathQueryOpen}
          pathStartId={typeGraph.pathStartId}
          pathEndId={typeGraph.pathEndId}
          pathResult={typeGraph.pathResult}
          onOpenPathQuery={typeGraph.openPathQuery}
          onClosePathQuery={typeGraph.closePathQuery}
          onChangePathEndpoints={typeGraph.setPathEndpoints}
          onExpandAllForPath={typeGraph.expandAllForPathQuery}
          onSelectionChange={typeGraph.setSelection}
          onSelectLabelView={typeGraph.selectLabelView}
          onExitFocus={typeGraph.exitFocusMode}
          onToggleShowPublicGroup={typeGraph.toggleShowPublicGroup}
          onToggleShowCrossGroup={typeGraph.toggleShowCrossGroup}
          onSearchTextChange={typeGraph.setSearchText}
          onViewportChange={typeGraph.setViewport}
          onNodeDrag={typeGraph.handleNodeDrag}
          onNodeDragStop={typeGraph.handleNodeDragStop}
          onRelayout={typeGraph.relayout}
          onAdoptRelayout={typeGraph.adoptRelayout}
          onRevertRelayout={typeGraph.revertRelayout}
        />
      )}

      <LayoutConflictDialog
        conflictState={typeGraph.layoutSave.conflictState}
        saving={typeGraph.layoutSave.saving}
        onKeepLocal={() => void typeGraph.layoutSave.resolveConflict('keep-local')}
        onUseLatest={() => void typeGraph.layoutSave.resolveConflict('use-latest')}
        onClose={typeGraph.layoutSave.dismissConflict}
      />

      <LinkChangePickerDialog
        open={linkCreation.changePickerOpen}
        onOpenChange={linkCreation.handleChangePickerOpenChange}
        canCreateChange={linkCreation.canOpenChange}
        preferredDomainId={linkCreation.pickerPreferredDomainId}
        candidateDomainIds={linkCreation.pickerCandidateDomainIds}
        requireExplicitDomainChoice={linkCreation.pickerRequireExplicitChoice}
        onSelectChange={linkCreation.handleSelectChange}
        onRequestCreateChange={linkCreation.handleRequestCreateChangeFromPicker}
      />

      {linkCreation.domainPickerState && (
        <LinkTargetDomainDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              linkCreation.setDomainPickerState(null);
            }
          }}
          reason={linkCreation.domainPickerState.reason}
          currentDomainName={activeDomainName}
          writableDomains={linkCreation.writableDomains}
          preferredDomainId={linkCreation.domainPickerState.preferredDomainId}
          candidateDomainIds={linkCreation.domainPickerState.candidateDomainIds}
          requireExplicitChoice={linkCreation.domainPickerState.requireExplicitChoice}
          onConfirmInPlace={linkCreation.handleConfirmDomainInPlace}
          onConfirmSwitchDomain={linkCreation.handleConfirmDomainSwitch}
        />
      )}

      {linkCreation.wizardLaunch &&
        linkCreation.wizardLaunch.scopeKey === linkCreation.linkScopeKey &&
        linkCreation.writableChange && (
          <LinkWizardDialog
            open
            mode="create"
            scope={linkCreation.linkScope}
            queryScope={workspace.queryScope}
            domains={session.domains}
            domainId={linkCreation.wizardLaunch.domainId}
            domainName={resolveDomainName(session.domains, linkCreation.wizardLaunch.domainId)}
            isAdmin={session.member.isAdmin}
            writableChange={linkCreation.writableChange}
            initialFromObjectId={linkCreation.wizardLaunch.fromObjectId}
            initialToObjectId={linkCreation.wizardLaunch.toObjectId}
            onCommitted={linkCreation.handleWizardCommitted}
            onClose={linkCreation.handleWizardClose}
          />
        )}

      {renderCreateChangeDialog?.({
        open: linkCreation.createChangeOpen,
        onOpenChange: linkCreation.handleCreateChangeOpenChange,
        onCreated: linkCreation.handleChangeCreated,
      })}

      {renderCreateObjectFlow?.({
        mounted: createFlowMounted,
        request: createObjectRequest,
        onRequestConsumed: handleCreateObjectConsumed,
        onObjectCreated: handleObjectCreated,
      })}
    </div>
  );
}
