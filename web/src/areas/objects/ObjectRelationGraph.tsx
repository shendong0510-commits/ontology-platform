import { Button, HTMLSelect } from '@blueprintjs/core';
import {
  Background,
  BaseEdge,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLoad } from '@/lib/api/api';
import { Loading } from '@/kit/components';
import { BindingStatus } from '@/areas/data/BindingReports';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import type { ExplorerReader, ObjectRecord } from '@/lib/api/explorerApi';
import { cardinality, detailHref, domainName, identityKey } from '@/lib/model/explorerModel';
import { objectTitle } from '@/lib/text/propertyDisplay';
import { explorerText as text } from '@/lib/text/explorerText';
import { DomainBadge, InstanceFailure } from './ExplorerParts';
import type { Resource } from '@/lib/model/types';
import { navigate, route } from '@/lib/state/router';

type CardNode = Node<{ object: ObjectRecord; all: Resource[]; href: string; center: boolean }, 'objectCard'>;
function ObjectCard({ data }: NodeProps<CardNode>) {
  const type = data.all.find(doc => doc.rid === data.object.objectTypeRid);
  return (
    <div className={`object-graph-node${data.center ? ' is-center' : ''}`}>
      <Handle type="target" position={Position.Top} />
      <a href={data.href} title={String(data.object.title)}>
        {data.object.title}
      </a>
      <small>{type ? resourceLabel(type) : data.object.objectType}</small>
      <DomainBadge name={data.object.objectType} all={data.all} />
      <code title={String(data.object.primaryKey)}>{String(data.object.primaryKey)}</code>
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}
const nodeTypes = { objectCard: ObjectCard };
type RoutedEdge = Edge<{ path: string; label?: string; labelX: number; labelY: number }, 'objectRoute'>;
function ObjectEdge({ id, data, markerEnd, style }: EdgeProps<RoutedEdge>) {
  return (
    data && (
      <BaseEdge
        id={id}
        path={data.path}
        markerEnd={markerEnd}
        style={style}
        label={data.label}
        labelX={data.labelX}
        labelY={data.labelY}
        labelStyle={{ fontSize: 12, fill: 'var(--text-muted)' }}
        labelBgStyle={{ fill: 'var(--surface)' }}
        labelBgPadding={[4, 3]}
      />
    )
  );
}
const edgeTypes = { objectRoute: ObjectEdge };
export function ObjectRelationGraph(props: {
  reader: ExplorerReader;
  object: ObjectRecord;
  all: Resource[];
  generation: number;
}) {
  return (
    <ReactFlowProvider>
      <RelationGraph {...props} />
    </ReactFlowProvider>
  );
}
function RelationGraph({
  reader,
  object,
  all,
  generation,
}: {
  reader: ExplorerReader;
  object: ObjectRecord;
  all: Resource[];
  generation: number;
}) {
  const { profile, params } = useWorkspace();
  const [depth, setDepth] = useState(1);
  const [selected, setSelected] = useState('');
  const flow = useReactFlow();
  const minimap = useRef<HTMLElement>(null);
  const [minimapSize, setMinimapSize] = useState<{ width: number; height: number }>();
  const loader = useCallback(
    (signal: AbortSignal) => reader.neighbors(object.objectType, object.primaryKey, depth, signal),
    [reader, object.objectType, object.primaryKey, depth],
  );
  const load = useLoad(object.objectType + ':' + object.primaryKey + ':' + depth + ':' + generation, loader);
  const graphReady = !!load.data;
  const labelByType = new Map(all.map(doc => [doc.apiName, resourceLabel(doc)]));
  useEffect(() => {
    const container = minimap.current;
    if (!container || !graphReady) return;
    // MiniMap does arithmetic with its dimensions; supply measured numbers,
    // while the reserved region keeps its size in CSS tokens.
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setMinimapSize({ width, height });
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [graphReady]);
  const graph = useMemo(() => {
    if (!load.data) return { nodes: [] as CardNode[], edges: [] as RoutedEdge[] };
    const root = identityKey(object);
    const ordered = load.data.nodes
      .map(item => ({
        ...item,
        title: objectTitle(
          item,
          all.find(doc => doc.rid === item.objectTypeRid),
        ),
      }))
      .sort(
        (a, b) =>
          (identityKey(a) === root ? -1 : identityKey(b) === root ? 1 : 0) ||
          domainName(a.objectType, all).localeCompare(domainName(b.objectType, all), 'zh-CN') ||
          a.title.localeCompare(b.title, 'zh-CN'),
      );
    const nodes: CardNode[] = ordered.map((item, index) => {
      const id = identityKey(item),
        neighbor = index - 1;
      return {
        id,
        type: 'objectCard',
        position: index === 0 ? { x: 480, y: 0 } : { x: (neighbor % 4) * 320, y: 260 + Math.floor(neighbor / 4) * 260 },
        width: 220,
        height: 120,
        data: { object: item, all, href: detailHref(profile, item, params), center: id === root },
        draggable: false,
      };
    });
    const labeled = new Set<string>();
    const byId = new Map(nodes.map(node => [node.id, node]));
    const right = Math.max(...nodes.map(node => node.position.x + 220));
    const edges: RoutedEdge[] = load.data.edges.map((edge, i) => {
      const link = all.find(doc => doc.rid === edge.linkTypeRid);
      const side = link?.sourceToTarget ?? link;
      const label = labeled.has(edge.linkTypeRid)
        ? undefined
        : `${side ? resourceLabel(side) : ''} · ${cardinality(link?.sourceToTarget?.cardinality)} ↔ ${cardinality(link?.targetToSource?.cardinality)}`;
      labeled.add(edge.linkTypeRid);
      const source = byId.get(identityKey(edge.source))!,
        target = byId.get(identityKey(edge.target))!;
      // The grid keeps one 260px row pitch. Edges leave the card facing the other end,
      // so an incoming edge never loops below its source. Rows next to each other use a
      // short connector inside the shared gutter; farther rows use the outer bus, whose
      // horizontal segments stay in the empty row gutters. Edges at the center share one
      // trunk and one branch line, so a hub reads as a tree instead of a bundle.
      const rows = Math.round((target.position.y - source.position.y) / 260),
        dir = rows >= 0 ? 1 : -1;
      const sx = source.position.x + 110,
        sy = source.position.y + (dir > 0 ? 120 : 0),
        tx = target.position.x + 110,
        ty = target.position.y + (dir > 0 ? 0 : 120);
      const hub = source.data.center || target.data.center;
      let path: string, labelX: number, labelY: number;
      if (Math.abs(rows) === 1) {
        const mid = (sy + ty) / 2;
        path = `M ${sx} ${sy} L ${sx} ${mid} L ${tx} ${mid} L ${tx} ${ty}`;
        labelX = (sx + tx) / 2;
        labelY = mid;
      } else {
        const bus = (sx + tx) / 2 < right / 2 ? -56 - (hub ? 0 : (i % 12) * 6) : right + 56 + (hub ? 0 : (i % 12) * 6);
        const lane = hub ? 0 : (i % 4) * 20,
          out = sy + dir * (24 + lane),
          into = ty - dir * (24 + lane);
        path = `M ${sx} ${sy} L ${sx} ${out} L ${bus} ${out} L ${bus} ${into} L ${tx} ${into} L ${tx} ${ty}`;
        labelX = (sx + bus) / 2;
        labelY = out;
      }
      return {
        id: String(i),
        source: source.id,
        target: target.id,
        type: 'objectRoute',
        markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12 },
        data: { path, label, labelX, labelY },
        style: { stroke: 'var(--edge)', strokeWidth: 1 },
      };
    });
    return { nodes, edges };
  }, [load.data, object, all, profile, params]);
  return (
    <div className="object-relation-graph">
      <div className="object-graph-toolbar">
        <HTMLSelect
          aria-label={text.graph}
          value={depth}
          options={[
            { value: 1, label: text.oneHop },
            { value: 2, label: text.twoHops },
          ]}
          onChange={e => setDepth(Number(e.target.value))}
        />
        <HTMLSelect
          aria-label={text.graphSearch}
          value={selected}
          onChange={e => {
            setSelected(e.target.value);
            if (e.target.value) void flow.fitView({ nodes: [{ id: e.target.value }], maxZoom: 1, padding: 0.3 });
          }}
          options={[
            { value: '', label: text.graphSearch },
            ...graph.nodes.map(node => ({ value: node.id, label: String(node.data.object.title) })),
          ]}
        />
        <Button small variant="minimal" icon="plus" aria-label={text.zoomIn} onClick={() => void flow.zoomIn()} />
        <Button small variant="minimal" icon="minus" aria-label={text.zoomOut} onClick={() => void flow.zoomOut()} />
        <Button
          small
          variant="minimal"
          icon="zoom-to-fit"
          onClick={() => void flow.fitView({ padding: 0.2, maxZoom: 1 })}
        >
          {text.fit}
        </Button>
        <span role="status">
          {load.data && (load.data.truncated ? text.graphLimit(graph.nodes.length) : text.graphAll(graph.nodes.length))}
        </span>
      </div>
      {!!load.data?.skippedCount &&
        (reader.canSeeSources && load.data.skippedSides ? (
          <details className="object-graph-skipped">
            <summary>
              {load.data.skippedSides.every(side => side.code === 'OBJECT_TYPE_UNBOUND')
                ? text.skippedUnbound(load.data.skippedCount)
                : text.skipped(load.data.skippedCount)}
            </summary>
            <ul>
              {load.data.skippedSides.map((side, index) => (
                <li key={index}>
                  <span>{labelByType.get(side.target) ?? side.target}</span>
                  <code>{side.apiName}</code>
                  <BindingStatus value={side.state} />
                  {reader.canRepair && (
                    <a href={route(profile, 'bindings', { target: side.bindingTarget, cs: 'new' })}>{text.binding} →</a>
                  )}
                </li>
              ))}
            </ul>
          </details>
        ) : (
          <p className="object-graph-skipped">{text.skipped(load.data.skippedCount)}</p>
        ))}
      {load.error ? (
        <InstanceFailure
          error={load.error}
          retry={load.retry}
          profile={profile}
          type={object.objectType}
          repair={reader.canRepair}
        />
      ) : !load.data ? (
        <Loading />
      ) : (
        <div className="object-graph-layout">
          <div className="object-graph-canvas">
            <ReactFlow
              key={depth + ':' + generation}
              nodes={graph.nodes}
              edges={graph.edges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              fitView
              fitViewOptions={{
                nodes: graph.nodes.slice(0, 5).map(node => ({ id: node.id })),
                maxZoom: 1,
                padding: 0.2,
              }}
              onNodeClick={(event, node) => {
                if (!node.data.center && !(event.target as Element).closest('a')) navigate(node.data.href);
              }}
              nodesDraggable={false}
              nodesConnectable={false}
              minZoom={0.1}
              maxZoom={1.5}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={24} size={1} color="var(--border)" />
            </ReactFlow>
          </div>
          <aside ref={minimap} className="object-graph-minimap">
            {minimapSize && (
              <MiniMap
                pannable
                zoomable
                style={minimapSize}
                nodeColor="var(--surface-selected)"
                nodeStrokeColor="var(--border)"
                maskColor="transparent"
              />
            )}
          </aside>
        </div>
      )}
      <small className="object-graph-hint">{text.graphHint}</small>
    </div>
  );
}
