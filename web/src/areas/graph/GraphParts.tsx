import { Button, Classes, Drawer, Icon, Tag } from '@blueprintjs/core';
import {
  BaseEdge,
  EdgeLabelRenderer,
  Handle,
  Position,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import { memo } from 'react';
import { BindingStatus } from '@/areas/data/BindingReports';
import { useWorkspace } from '@/lib/state/context';
import { resourceDescription, resourceLabel } from '@/lib/text/displayLabels';
import { route } from '@/lib/state/router';
import { CopyValue, Status } from '@/kit/components';
import { memberships } from './graphModel';
import type { RelationRoute } from './graphRouting';
import { TypeMark } from '@/kit/TypeMark';
import type { Resource } from '@/lib/model/types';
import { graphText as text, scopeText } from '@/lib/text/uiText';

export type TypeNode = Node<
  {
    resource: Resource;
    groups: Resource[];
    color: string;
    draft: boolean;
    faded: boolean;
    landing: boolean;
    binding?: string;
  },
  'typeCard'
>;
type ToggleGroup = (apiName: string, rid: string, collapse: boolean) => void;
export type ClusterNode = Node<
  { apiName: string; groupRid: string; label: string; count: number; onToggle: ToggleGroup },
  'cluster'
>;
export type GroupNode = Node<{ group: Resource; count: number; cross: number; onToggle: ToggleGroup }, 'groupProxy'>;
export type RelationEdge = Edge<
  {
    resource: Resource;
    draft: boolean;
    faded: boolean;
    related: boolean;
    route: RelationRoute;
    direction: string;
    onSelect: () => void;
    members?: Resource[];
  },
  'relation'
>;

export const TypeCard = memo(
  function TypeCard({ data, selected }: NodeProps<TypeNode>) {
    const { resource, groups, draft, faded, binding } = data;
    const tooltip = [
      `${resourceLabel(resource)} · ${resource.apiName}`,
      resourceDescription(resource.description),
      resource.primaryKey && `${text.key}：${resource.primaryKey}`,
      resource.properties?.map(resourceLabel).join('、'),
    ]
      .filter(Boolean)
      .join('\n');
    return (
      <div
        className={`type-card${selected ? ' is-selected' : ''}${data.landing ? ' is-connection-target' : ''}${draft ? ' is-draft' : ''}${faded ? ' is-faded' : ''}`}
        title={tooltip}
      >
        {(
          [
            ['l', Position.Left],
            ['r', Position.Right],
            ['t', Position.Top],
            ['b', Position.Bottom],
          ] as const
        ).map(([id, position]) => (
          <Handle key={id} id={id} type="source" position={position} aria-label={text.fromType} />
        ))}
        <div className="type-card-title">
          <TypeMark color={data.color} icon={resource.icon} />
          <strong>{resourceLabel(resource)}</strong>
          {draft && <span className="type-draft-label">{text.draft}</span>}
        </div>
        <code className="type-api">{resource.apiName}</code>
        <div className="type-card-bottom">
          <span className="type-group-label" title={groups.map(resourceLabel).join('、')}>
            {text.propertyCount(resource.properties?.length ?? 0)}
            {groups[0] && ` · ${resourceLabel(groups[0])}`}
            {groups.length > 1 && ` +${groups.length - 1}`}
          </span>
          {binding && <BindingStatus value={binding} />}
        </div>
      </div>
    );
    // Pointer movement changes outer node coordinates, not the content of every
    // card. Keep Blueprint labels and handles from rendering for unrelated moves.
  },
  (before, after) =>
    before.selected === after.selected &&
    before.data.resource === after.data.resource &&
    before.data.binding === after.data.binding &&
    before.data.color === after.data.color &&
    before.data.draft === after.data.draft &&
    before.data.faded === after.data.faded &&
    before.data.landing === after.data.landing &&
    before.data.groups.length === after.data.groups.length &&
    before.data.groups.every((group, index) => group === after.data.groups[index]),
);
export const ClusterCard = memo(
  function ClusterCard({ data }: NodeProps<ClusterNode>) {
    return (
      <div className="type-cluster">
        <span>{data.label}</span>
        <small>{text.groupCount(data.count)}</small>
        <Button
          small
          variant="minimal"
          icon="collapse-all"
          className="nodrag nopan"
          aria-label={text.collapseGroup(data.label)}
          onClick={() => data.onToggle(data.apiName, data.groupRid, true)}
        />
      </div>
    );
    // The callbacks dispatch through the workspace's live handler. Moving another
    // card should not render the same Blueprint buttons and icons every frame.
  },
  (before, after) =>
    before.data.apiName === after.data.apiName &&
    before.data.label === after.data.label &&
    before.data.count === after.data.count &&
    before.data.onToggle === after.data.onToggle,
);
export const GroupCard = memo(
  function GroupCard({ data }: NodeProps<GroupNode>) {
    return (
      <div className="type-card group-proxy" data-kind="group-proxy">
        {(
          [
            ['l', Position.Left],
            ['r', Position.Right],
            ['t', Position.Top],
            ['b', Position.Bottom],
          ] as const
        ).map(([id, position]) => (
          <Handle key={id} id={id} type="source" position={position} isConnectable={false} />
        ))}
        <div className="type-card-title">
          <Icon icon="folder-close" size={14} />
          <strong title={resourceLabel(data.group)}>{resourceLabel(data.group)}</strong>
        </div>
        <code className="type-api">{data.group.apiName}</code>
        <div className="group-proxy-count">
          {text.groupCount(data.count)}
          <Button
            small
            variant="minimal"
            icon="expand-all"
            className="nodrag nopan"
            aria-label={text.expandGroup(resourceLabel(data.group))}
            onClick={event => {
              event.stopPropagation();
              data.onToggle(data.group.apiName, data.group.rid, false);
            }}
          />
        </div>
        <small>{text.crossCount(data.cross)}</small>
      </div>
    );
  },
  (before, after) =>
    before.data.group === after.data.group &&
    before.data.count === after.data.count &&
    before.data.cross === after.data.cross &&
    before.data.onToggle === after.data.onToggle,
);
export const Relation = memo(
  function Relation({ id, data, selected }: EdgeProps<RelationEdge>) {
    if (!data) return null;
    const curve = data.route.path;
    const name = resourceLabel(data.resource);
    const cardinality = (value?: string) => (value === 'MANY' ? '多' : '1');
    const label = data.route.label;
    const state = `${selected || data.related ? ' is-selected' : ''}${data.draft ? ' is-draft' : ''}${data.faded ? ' is-faded' : ''}`;
    const markers = [
      { point: data.route.sourceMark, side: 'source', value: data.resource.targetToSource?.cardinality },
      { point: data.route.targetMark, side: 'target', value: data.resource.sourceToTarget?.cardinality },
    ];
    // The focusable React Flow edge carries its name and endpoint description.
    // Its visual path/markers should not repeat that description as extra nodes.
    return (
      <g
        className={`relation-edge${state}`}
        aria-hidden="true"
        data-kind={data.members ? 'group-edge' : undefined}
        data-count={data.members?.length}
      >
        <BaseEdge id={id} path={curve} interactionWidth={20} />
        <EdgeLabelRenderer>
          <div className={`relation-annotations${state}`} aria-hidden="true">
            {!data.members &&
              markers.map(
                ({ point, side, value }) =>
                  point && (
                    <div
                      key={side}
                      className={`relation-cardinality nodrag nopan${data.draft ? ' is-draft' : ''}`}
                      data-edge={id}
                      data-end={side}
                      style={{ transform: `translate(-50%, -50%) translate(${point.x}px,${point.y}px)` }}
                      onClick={event => {
                        event.stopPropagation();
                        data.onSelect();
                      }}
                      title={`${data.direction} · ${text.cardinality}：${cardinality(value)}`}
                      aria-label={`${data.direction} · ${text.cardinality}：${cardinality(value)}`}
                    >
                      {cardinality(value)}
                    </div>
                  ),
              )}
            <div
              className={`relation-label nodrag nopan${state}`}
              data-edge={id}
              onClick={data.onSelect}
              style={{ transform: `translate(-50%, -50%) translate(${label.x}px,${label.y}px)` }}
              title={`${data.direction} · ${name}${data.members ? '' : ` · ${data.resource.apiName}`}`}
            >
              <span>{name}</span>
              {data.draft && <b>{text.draft}</b>}
            </div>
          </div>
        </EdgeLabelRenderer>
      </g>
    );
  },
  (before, after) =>
    before.id === after.id &&
    before.selected === after.selected &&
    (before.data === after.data ||
      (!!before.data &&
        !!after.data &&
        before.data.resource === after.data.resource &&
        before.data.route === after.data.route &&
        before.data.draft === after.data.draft &&
        before.data.related === after.data.related &&
        before.data.faded === after.data.faded)),
);

export function GraphDrawer({
  resource,
  all,
  groups,
  binding,
  editable,
  onClose,
  onOpenDetail,
  onEdit,
  onDelete,
  onSelect,
}: {
  resource: Resource;
  all: Resource[];
  groups: Resource[];
  binding?: string;
  editable: boolean;
  onClose: () => void;
  onOpenDetail: () => void;
  onEdit: () => void;
  /** 与对象类型详情页共用删除流程；只对对象类型提供。 */
  onDelete?: () => void;
  onSelect: (rid: string, edge?: boolean) => void;
}) {
  const { profile, selectedDraft, resources, identity } = useWorkspace();
  const isObject = resource.kind === 'objectType';
  const description = resourceDescription(resource.description);
  const links = all.filter(
    item => item.kind === 'linkType' && (item.source === resource.apiName || item.target === resource.apiName),
  );
  return (
    <Drawer
      isOpen
      position="right"
      size="var(--graph-drawer-width)"
      hasBackdrop={false}
      usePortal={false}
      enforceFocus={false}
      autoFocus={false}
      canOutsideClickClose={false}
      onClose={onClose}
      title={isObject ? text.summary : text.relation}
      className="graph-drawer"
      aria-label={isObject ? text.summary : text.relation}
    >
      <div className="graph-drawer-content" role="dialog" aria-label={isObject ? text.summary : text.relation}>
        <div className={Classes.DRAWER_BODY}>
          <div className="graph-detail-body">
            <h2>{resourceLabel(resource)}</h2>
            <CopyValue value={resource.apiName} label="API 名" />
            <div className="binding-entry">
              <a href={route(profile, 'bindings', { target: resource.apiName, cs: selectedDraft?.id ?? 'new' })}>
                {text.binding}
                {binding && (
                  <>
                    {' '}
                    · <BindingStatus value={binding} />
                  </>
                )}{' '}
                →
              </a>
              {isObject &&
                (resources?.some(item => item.rid === resource.rid) ? (
                  identity.operations.includes('instances:read') ? (
                    <a href={route(profile, 'objects', { type: resource.apiName })}>{scopeText.viewInstances} →</a>
                  ) : (
                    <span className="muted">
                      {scopeText.viewInstances} · {scopeText.noInstances}
                    </span>
                  )
                ) : (
                  <span className="muted">
                    {scopeText.viewInstances} · {scopeText.notMerged}
                  </span>
                ))}
            </div>
            {description && <p>{description}</p>}
            <Status value={resource.status} />
            {isObject ? (
              <>
                <dl className="definition-list">
                  <dt>{text.key}</dt>
                  <dd>
                    <code>{resource.primaryKey}</code>
                  </dd>
                  <dt>{text.titleProperty}</dt>
                  <dd>
                    <code>{resource.titleProperty}</code>
                  </dd>
                </dl>
                <div className="graph-detail-groups">
                  {memberships(resource, groups).map(group => (
                    <Tag minimal key={group.rid}>
                      {resourceLabel(group)}
                    </Tag>
                  ))}
                </div>
                <section>
                  <h3>
                    {text.properties} <small>{resource.properties?.length}</small>
                  </h3>
                  <ul className="graph-property-list">
                    {resource.properties?.map(property => (
                      <li key={property.rid}>
                        <span>
                          {resourceLabel(property)}
                          {property.required && <small>{text.required}</small>}
                        </span>
                        <code>{property.apiName}</code>
                        <small>{property.dataType.base}</small>
                      </li>
                    ))}
                  </ul>
                </section>
                <section>
                  <h3>
                    {text.links} <small>{links.length}</small>
                  </h3>
                  {links.length ? (
                    links.map(link => (
                      <button className="graph-link-item" key={link.rid} onClick={() => onSelect(link.rid, true)}>
                        {resourceLabel(link)}
                        <code>
                          {link.source} ↔ {link.target}
                        </code>
                      </button>
                    ))
                  ) : (
                    <p className="muted">{text.noLinks}</p>
                  )}
                </section>
              </>
            ) : (
              <>
                {resource.source === resource.target && <Tag minimal>{text.selfReference}</Tag>}
                <div className="graph-endpoints">
                  {[resource.source, resource.target].map((name, index) => {
                    const endpoint = all.find(item => item.kind === 'objectType' && item.apiName === name);
                    return (
                      <div key={index}>
                        <small>{index ? text.target : text.source}</small>
                        <button onClick={() => endpoint && onSelect(endpoint.rid)}>
                          {endpoint ? resourceLabel(endpoint) : name}
                        </button>
                        <code>{name}</code>
                      </div>
                    );
                  })}
                </div>
                <h3>{text.names}</h3>
                <dl className="definition-list">
                  {[resource.sourceToTarget, resource.targetToSource].map((side, index) => (
                    <div key={index}>
                      <dt>{side && resourceLabel(side)}</dt>
                      <dd>
                        <code>{side?.apiName}</code> · {side?.cardinality}
                      </dd>
                    </div>
                  ))}
                </dl>
              </>
            )}
            <details>
              <summary>rid</summary>
              <CopyValue value={resource.rid} label="rid" />
            </details>
          </div>
        </div>
        <div className={`${Classes.DRAWER_FOOTER} graph-detail-actions`}>
          <div className="graph-detail-primary">
            <Button onClick={onOpenDetail}>{text.openDetail}</Button>
            {editable && (
              <Button icon="edit" onClick={onEdit}>
                {isObject ? text.edit : text.editLink}
              </Button>
            )}
          </div>
          {editable && isObject && onDelete && (
            <Button className="graph-delete-type" variant="minimal" intent="danger" icon="trash" onClick={onDelete}>
              {text.deleteType}
            </Button>
          )}
        </div>
      </div>
    </Drawer>
  );
}

export function GroupRelationsDrawer({
  members,
  all,
  onClose,
  onSelect,
}: {
  members: Resource[];
  all: Resource[];
  onClose: () => void;
  onSelect: (rid: string, edge?: boolean) => void;
}) {
  const name = (api: string | undefined) => {
    const object = all.find(item => item.kind === 'objectType' && item.apiName === api);
    return object ? resourceLabel(object) : api;
  };
  return (
    <Drawer
      isOpen
      position="right"
      size="var(--graph-drawer-width)"
      hasBackdrop={false}
      usePortal={false}
      enforceFocus={false}
      autoFocus={false}
      canOutsideClickClose={false}
      onClose={onClose}
      title={text.groupRelations}
      className="graph-drawer"
      aria-label={text.groupRelations}
    >
      <div className="graph-drawer-content" role="dialog" aria-label={text.groupRelations}>
        <div className={Classes.DRAWER_BODY}>
          <div className="graph-detail-body">
            <h2>{text.aggregatedCount(members.length)}</h2>
            <p>{text.aggregateHint}</p>
            <ul className="group-relation-list">
              {members.map(resource => (
                <li key={resource.rid}>
                  <button className="graph-link-item" onClick={() => onSelect(resource.rid, true)}>
                    <span>{resourceLabel(resource)}</span>
                    <small>
                      {name(resource.source)} → {name(resource.target)}
                    </small>
                    <code>{resource.apiName}</code>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </Drawer>
  );
}
