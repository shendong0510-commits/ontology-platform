import {
  Button as BlueprintButton,
  ButtonGroup,
  Callout,
  Dialog,
  DialogBody,
  DialogFooter,
  HTMLSelect,
  InputGroup,
} from '@blueprintjs/core';
import {
  ConnectionMode,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  applyNodeChanges,
  useReactFlow,
  useStore,
  type Connection,
  type NodeChange,
  type ReactFlowProps,
  type XYPosition,
} from '@xyflow/react';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { ApiError, prefix, request, useLoad } from '@/lib/api/api';
import { ErrorView, Heading, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import {
  ClusterCard,
  GraphDrawer,
  GroupCard,
  GroupRelationsDrawer,
  Relation,
  TypeCard,
  type ClusterNode,
  type GroupNode,
  type RelationEdge,
  type TypeNode,
} from './GraphParts';
import {
  arrange,
  CARD_HEIGHT,
  CARD_WIDTH,
  definitionGraph,
  graphPort,
  incrementalPositions,
  memberships,
  type EdgePorts,
  type GraphPort,
  type GraphSnapshot,
  type Positions,
} from './graphModel';
import { clusterFrames, clusterTitles, encloseRelations } from './graphClusters';
import { domainGraph } from './graphDomains';
import { createGraphElementCache } from './graphElements';
import { createRelationRouter, moveRelation, relationLabelWidth } from './graphRouting';
import { suggestGraphLayout } from './graphArrangement';
import { mutableStates, newResource, project } from '@/lib/model/model';
import { ResourceEditor } from '@/areas/catalog/ResourceEditor';
import { ResourceDeletion } from '@/areas/catalog/ResourceDeletion';
import type { ChangeSet, Resource } from '@/lib/model/types';
import { navigate, route, updateParams, useDirty } from '@/lib/state/router';
import { graphText as text, statuses, ui } from '@/lib/text/uiText';
import { typeColor } from '@/lib/model/typeColor';
import { useGraphLayout } from './useGraphLayout';
import { GraphExport } from './GraphExport';
import '@/areas/graph/graph.css';

const nodeTypes = { typeCard: TypeCard, cluster: ClusterCard, groupProxy: GroupCard };
const edgeTypes = { relation: Relation };

const CachedButton = memo(BlueprintButton);
function Button(props: ComponentProps<typeof BlueprintButton>) {
  const onClick = useRef(props.onClick);
  useEffect(() => {
    onClick.current = props.onClick;
  }, [props.onClick]);
  const dispatch = useCallback<NonNullable<typeof props.onClick>>(event => onClick.current?.(event), []);
  // Blueprint Text measures itself in a layout effect. Unchanged toolbar
  // buttons need no new measurements when a card is selected or dragged.
  return <CachedButton {...props} onClick={props.onClick ? dispatch : undefined} />;
}
type CanvasNode = TypeNode | ClusterNode | GroupNode;
type CanvasProps = ReactFlowProps<CanvasNode, RelationEdge>;
const proOptions = { hideAttribution: true };
const minimapClass = (node: { type?: string }) => (node.type === 'cluster' ? 'minimap-cluster' : 'minimap-type');
function useGraphEvent<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  }, [handler]);
  return useCallback((...args: Args) => latest.current(...args), []);
}
const SelectionFit = memo(function SelectionFit({
  id,
  source,
  target,
  overview,
  ready,
  host,
}: {
  id?: string;
  source?: string;
  target?: string;
  overview: boolean;
  ready: boolean;
  host: RefObject<HTMLDivElement | null>;
}) {
  const flow = useReactFlow<CanvasNode, RelationEdge>();
  const width = useStore(state => state.width),
    height = useStore(state => state.height);
  useEffect(() => {
    if (!id || !ready) return;
    const timer = window.setTimeout(() => {
      const ids = source && target ? [source, target] : [id];
      const mini = host.current?.querySelector('.type-minimap')?.getBoundingClientRect();
      void flow.fitView({
        ...(overview
          ? { padding: mini ? { x: 0.16, y: 0.16, right: `${mini.width + 24}px` as const } : 0.16 }
          : { nodes: ids.map(id => ({ id })), padding: 0.35 }),
        maxZoom: 1.1,
        duration: 0,
      });
    }, 90);
    return () => window.clearTimeout(timer);
  }, [id, source, target, overview, ready, flow, host, width, height]);
  return null;
});
export function TypeGraph() {
  const { identity } = useWorkspace();
  if (!identity.operations.includes('metadata:read') && !identity.operations.includes('models:read'))
    return (
      <>
        <Heading title={text.title} />
        <State title={ui.noPermission} icon="lock" />
      </>
    );
  return (
    <ReactFlowProvider>
      <GraphWorkspace />
    </ReactFlowProvider>
  );
}

function GraphWorkspace() {
  const workspace = useWorkspace();
  const {
    profile,
    token,
    identity,
    version,
    params,
    diagnostics,
    diagnosticsError,
    changesets,
    selectedDraft,
    selectDraft,
    refresh,
    openSave,
    discardChange,
  } = workspace;
  const canRead = identity.operations.includes('metadata:read') || identity.operations.includes('models:read');
  const canWriteLayout = identity.operations.includes('layouts:write');
  const layout = useGraphLayout(
    profile,
    token,
    identity.operations.includes('layouts:read') || identity.operations.includes('models:read'),
    canWriteLayout,
    selectedDraft?.id,
  );
  useDirty(layout.unsaved);
  const loader = useCallback(
    (signal: AbortSignal) =>
      request<GraphSnapshot>(prefix(profile) + '/metadata/graph', token, 'GET', undefined, signal),
    [profile, token],
  );
  // A refresh keeps the mounted canvas and the user's camera while new
  // metadata is read. Recreating React Flow would reset it to the origin.
  const read = useLoad('graph:' + version, loader, true);
  const source = read.data?.data;
  const resources = useMemo(
    () => project(source ? [...source.nodes, ...source.edges, ...source.groups] : [], selectedDraft),
    [source, selectedDraft],
  );
  const graph = useMemo(() => definitionGraph(resources), [resources]);
  const defaultPositions = useMemo(() => arrange(graph), [graph]);
  const [displayed, setDisplayed] = useState({
    graph,
    stored: layout.positions,
    ready: layout.ready,
    positions: defaultPositions,
  });
  let positions = displayed.positions;
  if (displayed.graph !== graph || displayed.stored !== layout.positions || displayed.ready !== layout.ready) {
    positions = source
      ? incrementalPositions(graph, defaultPositions, {
          ...(displayed.ready ? displayed.positions : {}),
          ...layout.positions,
        })
      : displayed.positions;
    setDisplayed({ graph, stored: layout.positions, ready: layout.ready, positions });
  }
  const ensureLayout = layout.ensure;
  const storedPositions = layout.positions;
  useEffect(() => {
    if (source && graph.nodes.length) void ensureLayout(positions);
  }, [positions, storedPositions, source, graph.nodes.length, ensureLayout]);
  const touched = useMemo(
    () =>
      new Set(
        selectedDraft?.operations
          .map(operation => operation.objectTypeRid ?? operation.targetRid ?? operation.value?.rid)
          .filter((rid): rid is string => !!rid),
      ),
    [selectedDraft],
  );
  const [dragPositions, setDragPositions] = useState<Positions>({});
  const dragStart = useRef<Positions>({});
  const currentPositions = { ...positions, ...dragPositions };
  // 「整理布局」判断现有布局已经够好时记下这份坐标；坐标一变，提示随之消失。
  const [keptPositions, setKeptPositions] = useState<Positions>();
  const layoutKept = keptPositions === positions && !Object.keys(dragPositions).length;
  const group = graph.groups.find(item => item.apiName === params.get('group') || item.rid === params.get('group'));
  const visible = graph.nodes.filter(node => !group || group.members?.includes(node.apiName));
  const visibleRids = new Set(visible.map(node => node.rid));
  const visibleEdges = graph.edges.filter(edge => visibleRids.has(edge.sourceRid) && visibleRids.has(edge.targetRid));
  const collapsedValue = params.get('collapsed') ?? '';
  const collapsed = useMemo(
    () => new Set(collapsedValue.split(',').filter(name => graph.groups.some(item => item.apiName === name))),
    [collapsedValue, graph],
  );
  const groupFilter = params.get('group') ?? '';
  const visibleGraph = useMemo(() => {
    const selectedGroup = graph.groups.find(item => item.rid === groupFilter || item.apiName === groupFilter);
    const nodes = graph.nodes.filter(node => !selectedGroup || selectedGroup.members?.includes(node.apiName)),
      ids = new Set(nodes.map(node => node.rid));
    return { ...graph, nodes, edges: graph.edges.filter(edge => ids.has(edge.sourceRid) && ids.has(edge.targetRid)) };
  }, [graph, groupFilter]);
  const domain = useMemo(() => domainGraph(visibleGraph, positions, collapsed), [visibleGraph, positions, collapsed]);
  const canvasPositions = { ...domain.positions, ...dragPositions };
  const selectedNode = visible.find(node => node.rid === params.get('centerRid'));
  const selectedEdge = visibleEdges.find(edge => edge.rid === params.get('edgeRid'));
  const selectedAggregate = domain.aggregates.get(params.get('edgeRid') ?? '');
  const selected = selectedEdge ?? selectedNode;
  const neighbors = new Set(
    selectedNode
      ? [
          selectedNode.rid,
          ...visibleEdges
            .filter(edge => edge.sourceRid === selectedNode.rid || edge.targetRid === selectedNode.rid)
            .flatMap(edge => [edge.sourceRid, edge.targetRid]),
        ]
      : selectedEdge
        ? [selectedEdge.sourceRid, selectedEdge.targetRid]
        : [],
  );
  const editable =
    identity.operations.includes('models:propose') &&
    (!selectedDraft || (mutableStates.has(selectedDraft.state) && selectedDraft.base_version === version));
  const lockedReason =
    !editable && identity.operations.includes('models:propose')
      ? ['in_review', 'approved'].includes(selectedDraft?.state ?? '')
        ? text.reviewLocked
        : text.draftLocked
      : undefined;
  const [placeMode, setPlaceMode] = useState(false),
    [choosingTarget, setChoosingTarget] = useState(false),
    [target, setTarget] = useState('');
  const [gestureHint, setGestureHint] = useState('');
  const [connectionTarget, setConnectionTarget] = useState<string>();
  const connectionSource = useRef<string | undefined>(undefined),
    connectionPort = useRef<GraphPort | undefined>(undefined),
    connected = useRef(false),
    suppressClick = useRef(false);
  const [moving, setMoving] = useState<string>();
  // 图上删除对象类型：确认前什么都不改；确认后只进入未保存的改动，可在这里或保存窗口撤销。
  const [deleting, setDeleting] = useState<Resource>();
  const [removed, setRemoved] = useState<{ resource: Resource; after: ChangeSet; before?: ChangeSet }>();
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState<ApiError>();
  const flow = useReactFlow<CanvasNode, RelationEdge>();
  const host = useRef<HTMLDivElement>(null);
  const [pendingFocus, setPendingFocus] = useState<{ id: string; button: boolean }>();
  const search = params.get('q') ?? '';
  const matches = search
    ? visible.filter(node =>
        [node.apiName, node.displayName].some(value => value.toLocaleLowerCase().includes(search.toLocaleLowerCase())),
      )
    : [];
  const editorKind = params.get('new');
  const editing = params.get('edit') === '1';
  const editingResource = resources.find(resource => resource.rid === params.get('editRid'));
  const editorOpen = editable && (!!editorKind || (editing && !!editingResource));
  const fromApi = params.get('from') ?? '',
    toApi = params.get('to') ?? '';
  const initial = useMemo(
    () =>
      editing && editingResource
        ? editingResource
        : {
            ...newResource(editorKind ?? 'objectType'),
            ...(editorKind === 'linkType' ? { source: fromApi, target: toApi } : {}),
          },
    [editing, editingResource, editorKind, fromApi, toApi],
  );
  const update = (patch: Record<string, string | undefined>, permitDirty = false) =>
    updateParams(params, patch, profile, 'graph', permitDirty);
  const select = (rid: string, edge = false) => {
    const next = new Set(collapsed);
    const ends = edge
      ? graph.edges.filter(item => item.rid === rid).flatMap(item => [item.sourceRid, item.targetRid])
      : [rid];
    for (const id of ends) {
      const node = graph.nodes.find(item => item.rid === id);
      if (node) {
        const group = memberships(node, graph.groups)[0];
        if (group) next.delete(group.apiName);
      }
    }
    update({
      group: ends.some(id => !visibleRids.has(id)) ? undefined : (params.get('group') ?? undefined),
      collapsed: [...next].sort().join(',') || undefined,
      centerRid: edge ? undefined : rid,
      edgeRid: edge ? rid : undefined,
    });
  };
  const latestSelect = useRef(select);
  useEffect(() => {
    latestSelect.current = select;
  });
  const toggleGroup = useCallback(
    (apiName: string, rid: string, collapse: boolean) => {
      const currentParams = new URLSearchParams(window.location.search);
      const next = new Set((currentParams.get('collapsed') ?? '').split(',').filter(Boolean));
      if (collapse) next.add(apiName);
      else next.delete(apiName);
      updateParams(
        currentParams,
        { collapsed: [...next].sort().join(',') || undefined, centerRid: undefined, edgeRid: undefined },
        profile,
        'graph',
      );
      const target = (collapse ? 'group:' : 'cluster:') + rid;
      setPendingFocus({ id: target, button: !collapse });
    },
    [profile],
  );
  useEffect(() => {
    if (!pendingFocus) return;
    const timer = window.setTimeout(
      () =>
        host.current
          ?.querySelector<HTMLElement>(
            `.react-flow__node[data-id="${CSS.escape(pendingFocus.id)}"]${pendingFocus.button ? ' button' : ''}`,
          )
          ?.focus({ preventScroll: true }),
      80,
    );
    return () => window.clearTimeout(timer);
  }, [pendingFocus]);
  const close = () => update({ centerRid: undefined, edgeRid: undefined });
  const removalPending =
    !!removed && selectedDraft?.id === removed.after.id && selectedDraft.revision === removed.after.revision;
  const staged = (resource: Resource, cs: ChangeSet) => {
    setDeleting(undefined);
    setUndoError(undefined);
    setRemoved({ resource, before: selectedDraft, after: cs });
    navigate(
      route(profile, 'graph', { ...Object.fromEntries(params), cs: cs.id, centerRid: undefined, edgeRid: undefined }),
      { permitDirty: true },
    );
  };
  const undoRemoval = async () => {
    if (!removed) return;
    setUndoing(true);
    setUndoError(undefined);
    try {
      await discardChange(removed.resource.rid, removed);
      setRemoved(undefined);
      update({ centerRid: removed.resource.rid, edgeRid: undefined }, true);
    } catch (caught) {
      setUndoError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setUndoing(false);
    }
  };
  const onNodesChange = useGraphEvent((changes: NodeChange<CanvasNode>[]) => {
    // Definitions and membership never come from React Flow changes.
    const movement = changes.filter(change => change.type === 'position');
    if (movement.length) {
      const updated = applyNodeChanges(movement, flow.getNodes());
      setDragPositions(
        Object.fromEntries(updated.filter(node => node.type === 'typeCard').map(node => [node.id, node.position])),
      );
    }
  });
  const nodes: CanvasNode[] = domain.graph.nodes
    .filter(resource => !domain.proxies.has(resource.rid))
    .map(resource => ({
      id: resource.rid,
      type: 'typeCard',
      position: currentPositions[resource.rid] ?? { x: 0, y: 0 },
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
      selected: selected?.rid === resource.rid || (selectedEdge && neighbors.has(resource.rid)) || false,
      zIndex: moving === resource.rid ? 5 : selected?.rid === resource.rid ? 4 : 2,
      ariaLabel: text.nodeAria(resourceLabel(resource)),
      data: {
        resource,
        groups: memberships(resource, graph.groups),
        color: resource.color ?? typeColor(resource.apiName, graph.groups),
        draft: touched.has(resource.rid),
        faded: neighbors.size > 0 && !neighbors.has(resource.rid) && connectionTarget !== resource.rid,
        landing: connectionTarget === resource.rid,
        binding: diagnosticsError
          ? undefined
          : diagnostics?.types.find(item => item.apiName === resource.apiName)?.state,
      },
    }));
  // Keep the frame steady during pointer movement, then derive it from the
  // committed card coordinates. Relationship changes have no role here.
  const frames = useMemo(() => (source ? clusterFrames(graph, positions) : []), [graph, positions, source]);
  const dispersed = useMemo(
    () =>
      graph.nodes.filter(node => {
        const primary = memberships(node, graph.groups)[0];
        if (!primary) return false;
        const frame = frames.find(frame => frame.rid === primary.rid),
          point = positions[node.rid];
        return (
          !frame ||
          point.x < frame.x ||
          point.y < frame.y ||
          point.x + CARD_WIDTH > frame.x + frame.width ||
          point.y + CARD_HEIGHT > frame.y + frame.height
        );
      }).length >= Math.max(2, graph.nodes.length / 10),
    [graph, positions, frames],
  );
  const expandedFrames = useMemo(
    () => frames.filter(frame => !collapsed.has(graph.groups.find(item => item.rid === frame.rid)!.apiName)),
    [frames, collapsed, graph.groups],
  );
  const titleBoxes = useMemo(() => clusterTitles(expandedFrames), [expandedFrames]);
  const proxies: GroupNode[] = [...domain.proxies].map(([id, group]) => ({
    id,
    type: 'groupProxy',
    position: domain.positions[id],
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    draggable: false,
    connectable: false,
    zIndex: 2,
    ariaLabel: text.groupAria(resourceLabel(group)),
    data: { group, count: domain.memberCounts.get(id)!, cross: domain.crossCounts.get(id)!, onToggle: toggleGroup },
  }));
  const planRoutes = useMemo(() => createRelationRouter(), []);
  const labelWidths = useMemo(
    () =>
      Object.fromEntries(
        domain.graph.edges.map(edge => [edge.rid, relationLabelWidth(resourceLabel(edge), touched.has(edge.rid))]),
      ),
    [domain.graph, touched],
  );
  const routed = useMemo(
    () => planRoutes(domain.graph, domain.positions, labelWidths, titleBoxes, layout.edgePorts),
    [planRoutes, domain, labelWidths, titleBoxes, layout.edgePorts],
  );
  const primaryGroups = new Set(visible.flatMap(resource => memberships(resource, graph.groups)[0]?.rid ?? []));
  // Only the header button accepts pointer events. Keep it above transparent
  // edge hit areas; the frame itself stays transparent to lines and clicks.
  const clusters: CanvasNode[] = encloseRelations(expandedFrames, domain.graph, routed)
    .filter(frame => primaryGroups.has(frame.rid))
    .map(frame => ({
      id: 'cluster:' + frame.rid,
      type: 'cluster',
      position: { x: frame.x, y: frame.y },
      style: { width: frame.width, height: frame.height },
      draggable: false,
      selectable: false,
      connectable: false,
      focusable: false,
      zIndex: 1,
      data: {
        apiName: graph.groups.find(group => group.rid === frame.rid)!.apiName,
        groupRid: frame.rid,
        label: frame.label,
        count: frame.count,
        onToggle: toggleGroup,
      },
    }));
  const labelByRid = new Map(domain.graph.nodes.map(node => [node.rid, resourceLabel(node)]));
  const edges: RelationEdge[] = domain.graph.edges.map(resource => {
    const original = routed[resource.rid];
    const delta = (rid: string) => ({
      x: canvasPositions[rid].x - domain.positions[rid].x,
      y: canvasPositions[rid].y - domain.positions[rid].y,
    });
    const from = delta(resource.sourceRid),
      to = delta(resource.targetRid);
    const route = moveRelation(original, from, to, canvasPositions, titleBoxes);
    const related = !!selectedNode && [resource.sourceRid, resource.targetRid].includes(selectedNode.rid);
    const members = domain.aggregates.get(resource.rid);
    const direction = members
      ? text.between(labelByRid.get(resource.sourceRid), labelByRid.get(resource.targetRid))
      : text.direction(resource.source, resource.target);
    return {
      id: resource.rid,
      type: 'relation',
      source: resource.sourceRid,
      target: resource.targetRid,
      sourceHandle: route.sourceHandle,
      targetHandle: route.targetHandle,
      selected: params.get('edgeRid') === resource.rid,
      zIndex: 0,
      ariaLabel: text.edgeAria(resourceLabel(resource)),
      domAttributes: {
        'aria-description': `${direction}${members ? '' : ' · ' + text.endpointSummary(resource.targetToSource?.cardinality, resource.sourceToTarget?.cardinality)}`,
      },
      data: {
        resource,
        members,
        draft: members ? members.some(member => touched.has(member.rid)) : touched.has(resource.rid),
        related,
        faded: neighbors.size > 0 && !related && selectedEdge?.rid !== resource.rid,
        route,
        direction,
        onSelect: () => latestSelect.current(resource.rid, true),
      },
    };
  });
  const elementCache = useMemo(() => createGraphElementCache(), []);
  const canvasNodes = elementCache.nodes([...clusters, ...nodes, ...proxies]),
    canvasEdges = elementCache.edges(edges);
  const nodeSignature = domain.graph.nodes
    .map(resource => resource.rid)
    .sort()
    .join(',');
  const selectedId = selected?.rid ?? (selectedAggregate ? params.get('edgeRid') : undefined);
  const canvasPadding = collapsed.size ? 0.16 : 0.08;
  const manualFitPadding = collapsed.size ? 0.16 : dispersed ? 0.2 : 0.08;
  const graphLoaded = !!source;
  // Refetched objects are new references, but unchanged visible types do not
  // warrant moving an already established view.
  useEffect(() => {
    if (!graphLoaded || !layout.ready) return;
    const timer = window.setTimeout(() => {
      void flow.fitView({ padding: canvasPadding, maxZoom: 1.1, duration: 0 });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [graphLoaded, nodeSignature, layout.ready, flow, canvasPadding]);
  const openType = (point: XYPosition) => {
    setPlaceMode(false);
    update({
      new: 'objectType',
      edit: undefined,
      step: '0',
      x: String(Math.round(point.x)),
      y: String(Math.round(point.y)),
    });
  };
  const center = () => {
    const bounds = host.current?.getBoundingClientRect();
    return flow.screenToFlowPosition({
      x: bounds ? bounds.x + bounds.width / 2 : innerWidth / 2,
      y: bounds ? bounds.y + bounds.height / 2 : innerHeight / 2,
    });
  };
  const connect = (sourceRid: string, targetRid: string, ports?: EdgePorts) => {
    const from = graph.nodes.find(node => node.rid === sourceRid),
      to = graph.nodes.find(node => node.rid === targetRid);
    if (!from || !to) return;
    setChoosingTarget(false);
    update({
      new: 'linkType',
      from: from.apiName,
      to: to.apiName,
      fromPort: ports?.source,
      toPort: ports?.target,
      edit: undefined,
      step: '0',
    });
  };
  const onConnect = useGraphEvent((connection: Connection) => {
    connected.current = true;
    if (editable)
      connect(connection.source, connection.target, {
        source: graphPort(connection.sourceHandle),
        target: graphPort(connection.targetHandle),
      });
  });
  useEffect(() => {
    if (!placeMode) return;
    const cancelPlace = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (event.target as HTMLElement).closest('input,select,textarea,[contenteditable="true"],[role="dialog"]')
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      setPlaceMode(false);
    };
    document.addEventListener('keydown', cancelPlace, true);
    return () => document.removeEventListener('keydown', cancelPlace, true);
  }, [placeMode]);
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      editorOpen ||
      choosingTarget ||
      (event.target as HTMLElement).closest('input,select,textarea,button,a,[role="dialog"]')
    )
      return;
    if (event.key === 'Escape') {
      setPlaceMode(false);
      close();
      return;
    }
    const edge = (event.target as HTMLElement).closest<HTMLElement>('.react-flow__edge');
    if (event.key === 'Enter' && edge?.dataset.id) {
      event.preventDefault();
      event.stopPropagation();
      select(edge.dataset.id, true);
      return;
    }
    const element = (event.target as HTMLElement).closest<HTMLElement>(
      '.react-flow__node-typeCard, .react-flow__node-groupProxy',
    );
    const rid = element?.dataset.id;
    if (!rid) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const group = domain.proxies.get(rid);
      if (group) toggleGroup(group.apiName, group.rid, false);
      else select(rid);
      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const point = canvasPositions[rid],
      horizontal = ['ArrowLeft', 'ArrowRight'].includes(event.key),
      sign = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1;
    if (event.shiftKey && canWriteLayout && layout.ready && !domain.proxies.has(rid)) {
      const next = {
        ...currentPositions,
        [rid]: { x: point.x + (horizontal ? sign * 16 : 0), y: point.y + (horizontal ? 0 : sign * 16) },
      };
      setDragPositions({});
      layout.commit(next, currentPositions);
      return;
    }
    const candidates = domain.graph.nodes
      .filter(node => node.rid !== rid)
      .map(node => ({
        id: node.rid,
        dx: canvasPositions[node.rid].x - point.x,
        dy: canvasPositions[node.rid].y - point.y,
      }))
      .filter(node => (horizontal ? node.dx : node.dy) * sign > 0)
      .sort(
        (a, b) =>
          Math.hypot(a.dx, a.dy) +
          Math.abs(horizontal ? a.dy : a.dx) * 2 -
          (Math.hypot(b.dx, b.dy) + Math.abs(horizontal ? b.dy : b.dx) * 2),
      );
    const next =
      candidates[0] ??
      domain.graph.nodes
        .filter(node => node.rid !== rid)
        .sort(
          (a, b) =>
            sign *
              (horizontal
                ? canvasPositions[a.rid].x - canvasPositions[b.rid].x
                : canvasPositions[a.rid].y - canvasPositions[b.rid].y) || a.apiName.localeCompare(b.apiName),
        )
        .map(node => ({ id: node.rid }))[0];
    if (next) {
      host.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(next.id)}"]`)?.focus();
      void flow.setCenter(canvasPositions[next.id].x + CARD_WIDTH / 2, canvasPositions[next.id].y + CARD_HEIGHT / 2, {
        zoom: Math.max(flow.getZoom(), 0.65),
        duration: 0,
      });
    }
  };
  const layoutLabel =
    layout.status === 'saving'
      ? text.layoutSaving
      : layout.status === 'pending'
        ? text.pending
        : layout.status === 'conflict'
          ? text.layoutConflict
          : layout.status === 'failed'
            ? layout.ready
              ? text.layoutFailure
              : text.layoutReadFailure
            : canWriteLayout
              ? Object.keys(layout.positions).length
                ? text.layoutSaved
                : text.layoutDefault
              : text.layoutReadOnly;
  // 保留布局不会改变保存状态；已有失败或冲突时两句都显示，重试入口照旧。
  const layoutStatus = layoutKept
    ? layout.status === 'saved'
      ? text.layoutKept
      : `${text.layoutKept} · ${layoutLabel}`
    : layoutLabel;
  const invalidEdges = resources.filter(resource => resource.kind === 'linkType').length - graph.edges.length;
  const connectStart: NonNullable<CanvasProps['onConnectStart']> = (_event, connection) => {
    connectionSource.current = connection.nodeId ?? undefined;
    connectionPort.current = graphPort(connection.handleId);
    connected.current = false;
    suppressClick.current = true;
    setGestureHint('');
    setConnectionTarget(undefined);
  };
  const connectEnd: NonNullable<CanvasProps['onConnectEnd']> = event => {
    const point = 'changedTouches' in event ? event.changedTouches[0] : event;
    const targetRid = document
      .elementFromPoint(point.clientX, point.clientY)
      ?.closest<HTMLElement>('.react-flow__node-typeCard')?.dataset.id;
    const sourceRid = connectionSource.current;
    if (!connected.current && sourceRid && targetRid) {
      if (!editable) setGestureHint(lockedReason ? '' : text.readonly);
      else if (sourceRid !== targetRid) connect(sourceRid, targetRid, { source: connectionPort.current });
      else setGestureHint(text.selfConnectHint);
    }
    connectionSource.current = undefined;
    connectionPort.current = undefined;
    setConnectionTarget(undefined);
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 50);
  };
  const nodeClick: NonNullable<CanvasProps['onNodeClick']> = (_event, node) => {
    if (!suppressClick.current) {
      if (node.type === 'typeCard') select(node.id);
      else if (node.type === 'groupProxy') toggleGroup(node.data.group.apiName, node.data.group.rid, false);
    }
  };
  const edgeClick: NonNullable<CanvasProps['onEdgeClick']> = (_event, edge) => select(edge.id, true);
  const paneClick: NonNullable<CanvasProps['onPaneClick']> = event => {
    if (placeMode) openType(flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
    else if (!suppressClick.current) close();
  };
  const dragBegin: NonNullable<CanvasProps['onNodeDragStart']> = (_event, node) => {
    setMoving(node.id);
    dragStart.current = structuredClone(currentPositions);
  };
  const dragEnd: NonNullable<CanvasProps['onNodeDragStop']> = (event, node) => {
    const point = event.altKey
      ? node.position
      : { x: Math.round(node.position.x / 8) * 8, y: Math.round(node.position.y / 8) * 8 };
    const next = { ...currentPositions, [node.id]: point };
    setMoving(undefined);
    setDragPositions({});
    layout.commit(next, dragStart.current);
  };
  const validConnection: NonNullable<CanvasProps['isValidConnection']> = connection =>
    editable && connection.source !== connection.target;
  const onConnectStart = useGraphEvent(connectStart),
    onConnectEnd = useGraphEvent(connectEnd),
    onNodeClick = useGraphEvent(nodeClick),
    onEdgeClick = useGraphEvent(edgeClick),
    onPaneClick = useGraphEvent(paneClick),
    onNodeDragStart = useGraphEvent(dragBegin),
    onNodeDragStop = useGraphEvent(dragEnd),
    isValidConnection = useGraphEvent(validConnection);
  if (!canRead)
    return (
      <>
        <Heading title={text.title} />
        <State title={ui.noPermission} icon="lock" />
      </>
    );
  if (read.error)
    return (
      <>
        <Heading title={text.title} />
        <ErrorView error={read.error} retry={read.retry} />
      </>
    );
  if (!source)
    return (
      <>
        <Heading title={text.title} />
        <Loading />
      </>
    );
  return (
    <section className="type-graph-workspace">
      <div className="graph-toolbar">
        <h1>{text.title}</h1>
        <span className="heading-count">{visible.length}</span>
        <div className="graph-discovery">
          <InputGroup
            aria-label={text.search}
            leftIcon="search"
            placeholder={text.searchPlaceholder}
            value={search}
            onChange={event => update({ q: event.target.value })}
            onKeyDown={event => {
              if (event.key === 'Enter' && matches[0]) select(matches[0].rid);
            }}
          />
          <HTMLSelect
            aria-label={text.groups}
            value={params.get('group') ?? ''}
            onChange={event => update({ group: event.target.value, centerRid: undefined, edgeRid: undefined })}
            options={[
              { value: '', label: text.allGroups },
              ...[...graph.groups]
                .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0))
                .map(item => ({ value: item.apiName, label: resourceLabel(item) })),
            ]}
          />
        </div>
        <div className="graph-layout-tools">
          <ButtonGroup>
            <Button
              small
              variant="minimal"
              icon="undo"
              aria-label={text.undo}
              disabled={!layout.undo || !canWriteLayout}
              onClick={() => {
                setDragPositions({});
                layout.undoMove(currentPositions);
              }}
            />
            <Button
              small
              variant="minimal"
              icon="redo"
              aria-label={text.redo}
              disabled={!layout.redo || !canWriteLayout}
              onClick={() => {
                setDragPositions({});
                layout.redoMove(currentPositions);
              }}
            />
          </ButtonGroup>
          <Button
            small
            variant="minimal"
            icon="layout-auto"
            disabled={!canWriteLayout || !layout.ready || !graph.nodes.length}
            onClick={() => {
              // 只在点击时计算。算法认为现有布局已经排好时原样返回，不保存、不记撤销、不动视角。
              const next = suggestGraphLayout(graph, currentPositions, defaultPositions, layout.edgePorts);
              if (next === currentPositions) {
                setKeptPositions(positions);
                return;
              }
              setKeptPositions(undefined);
              if (window.confirm(text.layoutArrange)) {
                setDragPositions({});
                layout.commit(next, currentPositions);
                void flow.fitView({ padding: 0.08 });
              }
            }}
          >
            {text.arrange}
          </Button>
          {identity.operations.includes('models:propose') && (
            <Button
              small
              variant="minimal"
              icon="new-link"
              disabled={!editable || !selectedNode}
              title={lockedReason ?? (!selectedNode ? text.chooseNode : undefined)}
              onClick={() => {
                setTarget(visible.find(node => node.rid !== selectedNode?.rid)?.rid ?? selectedNode?.rid ?? '');
                setChoosingTarget(true);
              }}
            >
              {text.connect}
            </Button>
          )}
        </div>
        <ButtonGroup className="graph-domain-tools">
          <Button
            small
            variant="minimal"
            icon="collapse-all"
            aria-label={text.collapseAll}
            title={text.collapseAll}
            disabled={!graph.groups.length || graph.groups.every(group => collapsed.has(group.apiName))}
            onClick={() =>
              update({
                collapsed: graph.groups
                  .map(group => group.apiName)
                  .sort()
                  .join(','),
                centerRid: undefined,
                edgeRid: undefined,
              })
            }
          />
          <Button
            small
            variant="minimal"
            icon="expand-all"
            aria-label={text.expandAll}
            title={text.expandAll}
            disabled={!collapsed.size}
            onClick={() => update({ collapsed: undefined, centerRid: undefined, edgeRid: undefined })}
          />
        </ButtonGroup>
        {changesets?.some(item => !['merged', 'closed'].includes(item.state)) && (
          <HTMLSelect
            minimal
            aria-label="图中改动单"
            value={selectedDraft?.id ?? 'new'}
            onChange={event => {
              selectDraft(event.target.value);
              update({ cs: event.target.value });
            }}
            options={[
              { value: 'new', label: text.current },
              ...changesets
                .filter(item => !['merged', 'closed'].includes(item.state))
                .map(item => ({ value: item.id, label: `${item.summary} · ${statuses[item.state]}` })),
            ]}
          />
        )}
        {identity.operations.includes('models:propose') && graph.nodes.length > 0 && (
          <Button
            small
            intent={selectedDraft?.operations.length ? 'none' : 'primary'}
            icon="add"
            disabled={!editable}
            title={lockedReason}
            onClick={() => setPlaceMode(value => !value)}
          >
            {text.newType}
          </Button>
        )}
        <Button
          small
          variant="minimal"
          icon="refresh"
          aria-label={text.refresh}
          title={text.refresh}
          loading={read.loading}
          onClick={() => {
            refresh();
            read.retry();
          }}
        />
      </div>
      {diagnosticsError && (
        <Callout className="graph-notice" intent="warning">
          {text.diagnosticFailure}
          <code>requestId：{diagnosticsError.requestId}</code>
          <Button small onClick={refresh}>
            {ui.retry}
          </Button>
        </Callout>
      )}
      {lockedReason && (
        <Callout className="graph-notice">
          {lockedReason}
          {selectedDraft && <a href={route(profile, 'reviews', { id: selectedDraft.id })}>{text.viewChanges}</a>}
        </Callout>
      )}
      {removalPending && (
        <Callout className="graph-notice graph-removal-notice" aria-live="polite">
          {text.deleteStaged(resourceLabel(removed.resource))}
          <Button small icon="undo" loading={undoing} onClick={() => void undoRemoval()}>
            {text.undoDelete}
          </Button>
          <Button small variant="minimal" onClick={() => openSave('save')}>
            {text.viewChanges}
          </Button>
          <Button
            small
            variant="minimal"
            icon="cross"
            aria-label={text.closeHint}
            onClick={() => setRemoved(undefined)}
          />
          {undoError && <ErrorView error={undoError} retry={() => void undoRemoval()} />}
        </Callout>
      )}
      {gestureHint && gestureHint !== lockedReason && (
        <Callout className="graph-notice" aria-live="polite">
          {gestureHint}
          <Button small variant="minimal" icon="cross" aria-label={text.closeHint} onClick={() => setGestureHint('')} />
        </Callout>
      )}
      {invalidEdges > 0 && (
        <Callout className="graph-notice" intent="warning">
          {text.invalidEdges(invalidEdges)}
          {selectedDraft && (
            <Button small onClick={() => openSave('save')}>
              {text.viewChanges}
            </Button>
          )}
        </Callout>
      )}
      {(((params.has('centerRid') || params.has('edgeRid')) && !selected && !selectedAggregate && !editorOpen) ||
        (params.has('group') && !group)) && (
        <Callout className="graph-notice" intent="warning">
          {text.missingSelection} · {text.missingSelectionNext}
          <Button small onClick={() => update({ centerRid: undefined, edgeRid: undefined, group: undefined })}>
            {text.clearFilter}
          </Button>
        </Callout>
      )}
      {placeMode && (
        <Callout className="graph-notice placement-notice">
          {text.placeHint}
          <Button small onClick={() => openType(center())}>
            {text.placeAtCenter}
          </Button>
          <Button small variant="minimal" onClick={() => setPlaceMode(false)}>
            {text.cancelPlace}
          </Button>
        </Callout>
      )}
      <div
        className={`graph-body${(selected || selectedAggregate) && !editorOpen && !choosingTarget ? ' has-graph-drawer' : ''}`}
        onKeyDownCapture={keydown}
      >
        <div
          ref={host}
          className={`type-graph-canvas${placeMode ? ' placing-type' : ''}`}
          onPointerMoveCapture={event => {
            if (!connectionSource.current) return;
            const rid = document
              .elementFromPoint(event.clientX, event.clientY)
              ?.closest<HTMLElement>('.react-flow__node-typeCard')?.dataset.id;
            setConnectionTarget(editable && rid !== connectionSource.current ? rid : undefined);
          }}
        >
          <ReactFlow<CanvasNode, RelationEdge>
            nodes={canvasNodes}
            edges={canvasEdges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={onNodesChange}
            onConnect={onConnect}
            connectionMode={ConnectionMode.Loose}
            isValidConnection={isValidConnection}
            nodesConnectable={identity.operations.includes('models:propose')}
            nodesDraggable={canWriteLayout && layout.ready}
            nodesFocusable
            edgesFocusable
            deleteKeyCode={null}
            selectionKeyCode={null}
            multiSelectionKeyCode={null}
            disableKeyboardA11y
            minZoom={0.2}
            maxZoom={1.5}
            zoomOnDoubleClick={false}
            proOptions={proOptions}
            aria-label={text.canvas}
            onConnectStart={onConnectStart}
            onConnectEnd={onConnectEnd}
            onNodeClick={onNodeClick}
            onEdgeClick={onEdgeClick}
            onPaneClick={onPaneClick}
            onNodeDragStart={onNodeDragStart}
            onNodeDragStop={onNodeDragStop}
          >
            <SelectionFit
              id={selectedId ?? undefined}
              source={selectedEdge?.sourceRid}
              target={selectedEdge?.targetRid}
              overview={!!selectedAggregate}
              ready={layout.ready}
              host={host}
            />
            {params.get('minimap') !== 'off' && graph.nodes.length > 0 && (
              <MiniMap
                className="type-minimap"
                pannable
                zoomable
                nodeClassName={minimapClass}
                nodeBorderRadius={2}
                aria-label={text.minimap}
              />
            )}
          </ReactFlow>
          <div className="graph-zoom-tools">
            <ButtonGroup vertical>
              <Button small aria-label={text.zoomIn} icon="zoom-in" onClick={() => void flow.zoomIn({ duration: 0 })} />
              <Button
                small
                aria-label={text.zoomOut}
                icon="zoom-out"
                onClick={() => void flow.zoomOut({ duration: 0 })}
              />
              <Button
                small
                aria-label={text.fit}
                icon="zoom-to-fit"
                onClick={() => void flow.fitView({ padding: manualFitPadding, maxZoom: 1.1, duration: 0 })}
              />
            </ButtonGroup>
          </div>
          {graph.nodes.length === 0 && !editorOpen && (
            <div className="graph-empty">
              <State
                title={text.empty}
                description={text.emptyNext}
                action={
                  editable ? (
                    <Button intent="primary" icon="add" onClick={() => openType(center())}>
                      {text.newType}
                    </Button>
                  ) : undefined
                }
              />
            </div>
          )}
          {graph.nodes.length > 0 && !visible.length && (
            <div className="graph-empty">
              <State
                title={text.filteredEmpty}
                action={<Button onClick={() => update({ group: undefined })}>{text.clearFilter}</Button>}
              />
            </div>
          )}
          {search && (
            <div className="graph-search-results" aria-label={text.searchResults}>
              {matches.length ? (
                matches.map(node => (
                  <button key={node.rid} onClick={() => select(node.rid)}>
                    {resourceLabel(node)}
                    <code>{node.apiName}</code>
                  </button>
                ))
              ) : (
                <span>{text.noMatch}</span>
              )}
            </div>
          )}
        </div>
        {selectedAggregate && !editorOpen && (
          <GroupRelationsDrawer members={selectedAggregate} all={resources} onClose={close} onSelect={select} />
        )}
        {selected && !editorOpen && !choosingTarget && (
          <GraphDrawer
            resource={selected}
            all={resources}
            groups={graph.groups}
            binding={
              diagnosticsError ? undefined : diagnostics?.types.find(item => item.apiName === selected.apiName)?.state
            }
            editable={editable}
            onClose={close}
            onSelect={select}
            onOpenDetail={() =>
              navigate(route(profile, 'catalog', { rid: selected.rid, kind: selected.kind, cs: selectedDraft?.id }))
            }
            onEdit={() => update({ edit: '1', editRid: selected.rid, step: '0' })}
            onDelete={selected.kind === 'objectType' ? () => setDeleting(selected) : undefined}
          />
        )}
      </div>
      <footer className={`graph-status${layout.error ? ' layout-error' : ''}`}>
        <span>
          {text.counts(visible.length, visibleEdges.length)} · {selectedDraft ? text.overlay : text.current}
          {selectedDraft && <span> · {statuses[selectedDraft.state]}</span>}
        </span>
        <span role="status" aria-live="polite" data-layout-status={layout.status}>
          {layoutStatus}
        </span>
        {layout.error && (
          <>
            <code>requestId：{layout.error.requestId}</code>
            <Button small onClick={() => void layout.retry()}>
              {layout.ready ? text.layoutRetry : text.layoutReadRetry}
            </Button>
          </>
        )}
        <span className="graph-status-tools" title={text.keyboard}>
          <Button
            small
            variant="minimal"
            active={params.get('minimap') !== 'off'}
            onClick={() => update({ minimap: params.get('minimap') === 'off' ? undefined : 'off' })}
          >
            {text.minimap}
          </Button>
          <GraphExport
            graph={graph}
            visibleGraph={visibleGraph}
            nodes={canvasNodes}
            edges={canvasEdges}
            positions={currentPositions}
            edgePorts={layout.edgePorts}
            touched={touched}
          />
        </span>
      </footer>
      {identity.role === 'reviewer' && (
        <small className="graph-role-note">{canWriteLayout ? text.readonly : text.limited}</small>
      )}
      {editorOpen && (
        <ResourceEditor
          key={editorKind ?? editingResource?.rid}
          initial={initial}
          others={resources}
          editing={editing}
          workspaceId="graph"
          onClose={() =>
            update({
              new: undefined,
              edit: undefined,
              editRid: undefined,
              step: undefined,
              from: undefined,
              to: undefined,
              fromPort: undefined,
              toPort: undefined,
              x: undefined,
              y: undefined,
            })
          }
          onStaged={(value, cs) => {
            if (value.kind === 'linkType' && !editing) {
              layout.pin(
                value.rid,
                {
                  source: value.source === fromApi ? graphPort(params.get('fromPort')) : undefined,
                  target: value.target === toApi ? graphPort(params.get('toPort')) : undefined,
                },
                cs.id,
              );
            }
            if (value.kind === 'objectType' && !editing && Number.isFinite(Number(params.get('x'))) && params.has('x'))
              layout.commit(
                { ...currentPositions, [value.rid]: { x: Number(params.get('x')), y: Number(params.get('y')) } },
                currentPositions,
              );
            navigate(
              route(profile, 'graph', {
                ...Object.fromEntries(params),
                cs: cs.id,
                new: undefined,
                edit: undefined,
                editRid: undefined,
                step: undefined,
                from: undefined,
                to: undefined,
                fromPort: undefined,
                toPort: undefined,
                x: undefined,
                y: undefined,
                centerRid: value.kind === 'objectType' ? value.rid : undefined,
                edgeRid: value.kind === 'linkType' ? value.rid : undefined,
              }),
              { permitDirty: true },
            );
          }}
        />
      )}
      {deleting && (
        <ResourceDeletion
          resource={deleting}
          onCancel={() => setDeleting(undefined)}
          onStaged={cs => staged(deleting, cs)}
        />
      )}
      {choosingTarget && selectedNode && (
        <Dialog isOpen title={text.chooseTarget} onClose={() => setChoosingTarget(false)}>
          <DialogBody>
            <p>
              {text.source}：{resourceLabel(selectedNode)} · <code>{selectedNode.apiName}</code>
            </p>
            <label className="select-field">
              {text.target}
              <HTMLSelect
                aria-label={text.target}
                value={target}
                onChange={event => setTarget(event.target.value)}
                options={visible.map(node => ({
                  value: node.rid,
                  label: `${resourceLabel(node)} · ${node.apiName}${node.rid === selectedNode.rid ? ` · ${text.selfReference}` : ''}`,
                }))}
              />
            </label>
            <p className="muted">{text.connectHint}</p>
          </DialogBody>
          <DialogFooter
            actions={
              <>
                <Button onClick={() => setChoosingTarget(false)}>{ui.cancel}</Button>
                <Button intent="primary" disabled={!target} onClick={() => connect(selectedNode.rid, target)}>
                  {text.continue}
                </Button>
              </>
            }
          />
        </Dialog>
      )}
    </section>
  );
}
