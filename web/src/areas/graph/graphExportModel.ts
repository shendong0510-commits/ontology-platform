import { resourceLabel } from '@/lib/text/displayLabels';
import type { ClusterNode, GroupNode, RelationEdge, TypeNode } from './GraphParts';
import { clusterFrames, clusterTitles, encloseRelations, type ClusterFrame } from './graphClusters';
import { domainGraph } from './graphDomains';
import {
  automaticPorts,
  CARD_HEIGHT,
  CARD_WIDTH,
  memberships,
  type GraphSnapshot,
  type LayoutPorts,
  type Point,
  type Positions,
} from './graphModel';
import { createRelationRouter, relationLabelWidth, type RelationRoute } from './graphRouting';
import type { Resource } from '@/lib/model/types';
import { exchangeText as text, graphText } from '@/lib/text/uiText';

export type ExportScope = 'current' | 'expanded' | 'groups';
export type ExportNode = TypeNode | GroupNode | ClusterNode;
interface SceneNode {
  resource: Resource;
  point: Point;
  draft: boolean;
  group?: boolean;
  count?: number;
  groups: Resource[];
}
interface SceneEdge {
  resource: Resource;
  route: RelationRoute;
  draft: boolean;
  members?: Resource[];
}
export interface GraphScene {
  nodes: SceneNode[];
  edges: SceneEdge[];
  frames: ClusterFrame[];
  typeCount: number;
  linkCount: number;
}
export interface ExportPalette {
  surface: string;
  subtle: string;
  text: string;
  muted: string;
  border: string;
  edge: string;
  font: string;
  mono: string;
}

export function exportPalette(): ExportPalette {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue('--' + name).trim();
  return {
    surface: token('surface'),
    subtle: token('surface-subtle'),
    text: token('text'),
    muted: token('text-muted'),
    border: token('border'),
    edge: token('edge'),
    font: token('font'),
    mono: token('mono'),
  };
}

export function currentScene(
  nodes: ExportNode[],
  edges: RelationEdge[],
  graph: GraphSnapshot,
  touched: Set<string>,
): GraphScene {
  const frames: ClusterFrame[] = [],
    cards: SceneNode[] = [];
  for (const node of nodes) {
    if (node.type === 'cluster')
      frames.push({
        rid: node.data.groupRid,
        label: node.data.label,
        count: node.data.count,
        ...node.position,
        width: Number(node.style?.width),
        height: Number(node.style?.height),
      });
    else if (node.type === 'groupProxy')
      cards.push({
        resource: node.data.group,
        point: node.position,
        groups: [],
        group: true,
        count: node.data.count,
        draft:
          touched.has(node.data.group.rid) ||
          graph.nodes.some(member => node.data.group.members?.includes(member.apiName) && touched.has(member.rid)),
      });
    else
      cards.push({
        resource: node.data.resource,
        point: node.position,
        groups: node.data.groups,
        draft: node.data.draft,
      });
  }
  return {
    nodes: cards,
    edges: edges
      .filter(edge => edge.data)
      .map(edge => ({
        resource: edge.data!.resource,
        route: edge.data!.route,
        draft: edge.data!.draft,
        members: edge.data!.members,
      })),
    frames,
    typeCount: graph.nodes.length,
    linkCount: graph.edges.length,
  };
}

export function expandedScene(
  graph: GraphSnapshot,
  positions: Positions,
  touched: Set<string>,
  selectedGroups?: Set<string>,
  edgePorts: LayoutPorts = automaticPorts,
): GraphScene {
  const members = selectedGroups
    ? new Set(graph.groups.filter(group => selectedGroups.has(group.apiName)).flatMap(group => group.members ?? []))
    : undefined;
  const nodes = graph.nodes.filter(node => !members || members.has(node.apiName)),
    ids = new Set(nodes.map(node => node.rid));
  const selected = {
    ...graph,
    nodes,
    edges: graph.edges.filter(edge => ids.has(edge.sourceRid) && ids.has(edge.targetRid)),
  };
  const domain = domainGraph(selected, positions, new Set());
  const frames = clusterFrames(selected, positions),
    titles = clusterTitles(frames);
  const widths = Object.fromEntries(
    domain.graph.edges.map(edge => [edge.rid, relationLabelWidth(resourceLabel(edge), touched.has(edge.rid))]),
  );
  const routed = createRelationRouter()(domain.graph, domain.positions, widths, titles, edgePorts);
  return {
    nodes: nodes.map(resource => ({
      resource,
      point: positions[resource.rid],
      groups: memberships(resource, graph.groups),
      draft: touched.has(resource.rid),
    })),
    edges: selected.edges.map(resource => ({
      resource,
      route: routed[resource.rid],
      draft: touched.has(resource.rid),
    })),
    frames: encloseRelations(frames, domain.graph, routed),
    typeCount: nodes.length,
    linkCount: selected.edges.length,
  };
}

const xml = (value: unknown) =>
  String(value ?? '')
    .split('')
    .filter(c => (c.charCodeAt(0) >= 32 && !'\ufffe\uffff'.includes(c)) || '\t\n\r'.includes(c))
    .join('')
    .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
const measure = (value: string) => [...value].reduce((width, c) => width + (c.charCodeAt(0) > 255 ? 13 : 7), 0);
const cardinality = (value?: string) => (value === 'MANY' ? text.graphMany : '1');

export function graphSvg(
  scene: GraphScene,
  palette: ExportPalette,
  profile: string,
  version: number,
  observedAt: string,
) {
  const points = scene.nodes.flatMap(node => [
    node.point,
    { x: node.point.x + CARD_WIDTH, y: node.point.y + CARD_HEIGHT },
  ]);
  for (const edge of scene.edges)
    points.push(
      ...edge.route.points,
      {
        x: edge.route.label.x - relationLabelWidth(resourceLabel(edge.resource), edge.draft) / 2,
        y: edge.route.label.y - 16,
      },
      {
        x: edge.route.label.x + relationLabelWidth(resourceLabel(edge.resource), edge.draft) / 2,
        y: edge.route.label.y + 16,
      },
    );
  for (const frame of scene.frames) points.push(frame, { x: frame.x + frame.width, y: frame.y + frame.height });
  const minX = Math.min(0, ...points.map(p => p.x)),
    minY = Math.min(0, ...points.map(p => p.y));
  const diagramWidth = Math.max(0, ...points.map(p => p.x)) - minX,
    diagramHeight = Math.max(0, ...points.map(p => p.y)) - minY;
  const aggregated = scene.edges.flatMap(edge => edge.members ?? []);
  const appendixHeight = aggregated.length ? 40 + aggregated.length * 20 : 0;
  const width = Math.ceil(Math.max(720, diagramWidth + 48)),
    height = Math.ceil(diagramHeight + 128 + appendixHeight);
  const color = (value: string) => xml(value);
  const label = (x: number, y: number, value: string, size = 13, maxWidth?: number, extra = '') =>
    `<text x="${x}" y="${y}" font-size="${size}"${maxWidth && measure(value) > maxWidth ? ` textLength="${maxWidth}" lengthAdjust="spacingAndGlyphs"` : ''}${extra}>${xml(value)}</text>`;
  const chunks = [
    `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" data-node-count="${scene.nodes.length}" data-edge-count="${scene.edges.length}">`,
    `<title>${xml(text.graphHeader(profile, version))}</title>`,
    `<desc>${xml(text.observed)} ${xml(observedAt)} · ${xml(text.graphSource(scene.typeCount, scene.linkCount))}</desc>`,
    `<rect width="${width}" height="${height}" fill="${color(palette.surface)}"/>`,
    `<g font-family="${xml(palette.font)}" fill="${color(palette.text)}">`,
    label(24, 28, text.graphHeader(profile, version), 18),
    label(24, 50, `${text.observed} ${observedAt}`, 12, width - 48, ` fill="${color(palette.muted)}"`),
    `<g transform="translate(${24 - minX},${72 - minY})">`,
  ];
  for (const frame of scene.frames)
    chunks.push(
      `<g data-kind="domain-frame" data-rid="${xml(frame.rid)}"><rect x="${frame.x}" y="${frame.y}" width="${frame.width}" height="${frame.height}" rx="4" fill="none" stroke="${color(palette.border)}"/>${label(frame.x + 12, frame.y + 21, `${frame.label} · ${graphText.groupCount(frame.count)}`, 12, frame.width - 24, ` fill="${color(palette.muted)}"`)}</g>`,
    );
  for (const edge of scene.edges) {
    const resource = edge.resource,
      route = edge.route;
    const names =
      edge.members
        ?.map(
          member =>
            `${resourceLabel(member)} · ${graphText.endpointSummary(member.targetToSource?.cardinality, member.sourceToTarget?.cardinality)}`,
        )
        .join('\n') ??
      `${resourceLabel(resource)} · ${graphText.endpointSummary(resource.targetToSource?.cardinality, resource.sourceToTarget?.cardinality)}`;
    const labelWidth = relationLabelWidth(resourceLabel(resource), edge.draft);
    chunks.push(
      `<g class="export-edge" data-kind="relation" data-rid="${xml(resource.rid)}" data-draft="${edge.draft}" data-member-count="${edge.members?.length ?? 1}"><title>${xml(names)}</title><path d="${xml(route.path)}" fill="none" stroke="${color(palette.edge)}" stroke-width="1"${edge.draft ? ' stroke-dasharray="6 4"' : ''}/><rect x="${route.label.x - labelWidth / 2}" y="${route.label.y - 11}" width="${labelWidth}" height="22" rx="4" fill="${color(palette.surface)}" stroke="${color(palette.border)}"${edge.draft ? ' stroke-dasharray="4 3"' : ''}/>${label(route.label.x, route.label.y + 4, resourceLabel(resource) + (edge.draft ? ' · ' + text.graphDraft : ''), 12, labelWidth - 12, ' text-anchor="middle"')}`,
    );
    if (!edge.members)
      for (const [point, value] of [
        [route.sourceMark, resource.targetToSource?.cardinality],
        [route.targetMark, resource.sourceToTarget?.cardinality],
      ] as const)
        if (point)
          chunks.push(
            `<circle cx="${point.x}" cy="${point.y}" r="9" fill="${color(palette.surface)}"/>${label(point.x, point.y + 4, cardinality(value), 12, undefined, ' text-anchor="middle"')}`,
          );
    chunks.push('</g>');
  }
  for (const node of scene.nodes) {
    const { x, y } = node.point,
      resource = node.resource;
    chunks.push(
      `<g class="export-node" data-kind="${node.group ? 'group-node' : 'type-node'}" data-rid="${xml(resource.rid)}" data-draft="${node.draft}"><title>${xml(resourceLabel(resource))} · ${xml(resource.apiName)}</title><rect x="${x}" y="${y}" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="4" fill="${color(palette.surface)}" stroke="${color(palette.edge)}"${node.draft ? ' stroke-dasharray="6 4"' : ''}/>${label(x + 8, y + 21, resourceLabel(resource) + (node.draft ? ' · ' + text.graphDraft : ''), 13, CARD_WIDTH - 16, ' font-weight="600"')}${label(x + 8, y + 39, resource.apiName, 12, CARD_WIDTH - 16, ` font-family="${xml(palette.mono)}" fill="${color(palette.muted)}"`)}`,
    );
    if (node.group) chunks.push(label(x + 8, y + 59, graphText.groupCount(node.count ?? 0), 12));
    else chunks.push(label(x + 8, y + 59, `${graphText.key} ${resource.primaryKey ?? '—'}`, 12, CARD_WIDTH - 16));
    chunks.push(
      label(
        x + 8,
        y + 78,
        node.group ? text.graphGroup : node.groups.map(resourceLabel).join('、') || graphText.ungrouped,
        12,
        CARD_WIDTH - 16,
        ` fill="${color(palette.muted)}"`,
      ),
      '</g>',
    );
  }
  chunks.push('</g>');
  const appendixY = 88 + diagramHeight;
  if (aggregated.length) {
    chunks.push(label(24, appendixY, text.graphRelations, 12));
    for (const [index, resource] of aggregated.entries())
      chunks.push(
        label(
          24,
          appendixY + 24 + index * 20,
          `${resourceLabel(resource)} · ${cardinality(resource.targetToSource?.cardinality)} → ${cardinality(resource.sourceToTarget?.cardinality)}`,
          12,
          width - 48,
        ),
      );
  }
  chunks.push(
    label(
      24,
      height - 16,
      `${text.graphCounts(scene.nodes.length, scene.edges.length)} · ${text.graphSource(scene.typeCount, scene.linkCount)}`,
      12,
      width - 48,
      ` fill="${color(palette.muted)}"`,
    ),
    '</g></svg>',
  );
  return { svg: chunks.join('\n'), width, height };
}

export async function rasterizeSvg(svg: string, width: number, height: number): Promise<Blob> {
  if (width > 16384 || height > 16384 || width * height > 64 * 1024 * 1024) throw new Error(text.graphTooLarge);
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error(text.graphFailed);
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error(text.graphFailed))), 'image/png'),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}
