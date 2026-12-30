import type { ReactElement } from 'react';
import { GObject } from '../ui';
import type { LinkCardinality, LinkSummary } from '../api/links';
import type { SessionDomain } from '../api/requests';
import { VisualMark, type VisualStyle } from '../visuals';
import {
  LINK_CARDINALITY_LABELS,
  LINK_SOURCE_KIND_LABELS,
  type LinkSourceKind,
} from './linkModel';
import styles from './LinkEndpoints.module.css';

interface Endpoint extends VisualStyle {
  name: string;
  domainId?: string;
}

export function linkEndpoint(link: LinkSummary, side: 'from' | 'to'): Endpoint {
  return {
    name: link[`${side}Name`],
    domainId: link[`${side}DomainId`],
    icon: link[`${side}Icon`],
    colorHue: link[`${side}ColorHue`],
  };
}

interface LinkEndpointProps {
  object: Endpoint;
  domains: readonly SessionDomain[];
  linkDomainId?: string;
  size?: number;
}

/** 标出公共和跨组端点。只有链接的归属分组明确时，才判断是否跨组。 */
export function LinkEndpoint({
  object,
  domains,
  linkDomainId,
  size = 22,
}: LinkEndpointProps): ReactElement {
  const group = domains.find((item) => item.id === object.domainId);
  const showGroup = group && linkDomainId && (group.isPublic || group.id !== linkDomainId);
  return (
    <span className={styles.endpoint}>
      <VisualMark icon={object.icon} colorHue={object.colorHue} domain={group} size={size} />
      <span className={styles.name}>{object.name}</span>
      {showGroup && <span className={styles.group}>{group.name}</span>}
    </span>
  );
}

interface LinkDiagramProps {
  from?: Endpoint | null;
  to?: Endpoint | null;
  via?: Endpoint | null;
  domains?: readonly SessionDomain[];
  cardinality: LinkCardinality;
  sourceKind: LinkSourceKind;
}

/** 预览中每个方标代表一个对象实例。外键在终点，关联表的两列和中间对象的两条路径分别对应起终点。 */
export function LinkDiagram({
  from,
  to,
  via,
  domains,
  cardinality,
  sourceKind,
}: LinkDiagramProps): ReactElement {
  const oneToOne = cardinality === 'oneToOne';
  const direct = sourceKind === 'fk';
  const label = [
    from?.name,
    LINK_CARDINALITY_LABELS[cardinality],
    to?.name,
    LINK_SOURCE_KIND_LABELS[sourceKind],
    via?.name,
  ].filter(Boolean).join(' · ');

  const node = (object: Endpoint | null | undefined, x: number, y: number): ReactElement => (
    <span className={styles.node} style={{ left: `${x}%`, top: `${y}%` }}>
      {object ? (
        <VisualMark
          icon={object.icon}
          colorHue={object.colorHue}
          domain={domains?.find((group) => group.id === object.domainId)}
          size={18}
        />
      ) : (
        <GObject size={17} />
      )}
    </span>
  );

  return (
    <div className={styles.pattern} role="img" aria-label={label} data-testid="link-direction-preview">
      <svg viewBox="0 0 400 100" preserveAspectRatio="none" aria-hidden="true">
        {direct ? (
          <>
            <path d="M12 16 H388 M12 50 H388" />
            {oneToOne ? (
              <path d="M12 84 H388" />
            ) : (
              <path d="M198 50 Q207 50 207 59 V75 Q207 84 216 84 H388" />
            )}
          </>
        ) : (
          <>
            <path d="M12 16 H200 M12 84 H200 M200 50 H388 M200 84 H388" />
            <path d="M84 84 Q94 84 94 74 V60 Q94 50 104 50 H200" />
            <path d="M200 16 H296 Q306 16 306 26 V40 Q306 50 316 50" />
          </>
        )}
      </svg>
      {node(from, 3, 16)}
      {direct && node(from, 3, 50)}
      {(!direct || oneToOne) && node(from, 3, 84)}
      {direct && node(to, 97, 16)}
      {node(to, 97, 50)}
      {node(to, 97, 84)}
      {sourceKind === 'via' && (
        <>
          {node(via, 50, 16)}
          {node(via, 50, 50)}
          {node(via, 50, 84)}
        </>
      )}
      {sourceKind === 'joinTable' && (
        <span className={styles.mapping} aria-hidden="true">
          <span /><span /><span /><span /><span /><span />
        </span>
      )}
    </div>
  );
}
