import { Icon, Tag } from '@blueprintjs/core';
import { useCallback } from 'react';
import { prefix, request, useLoad } from '@/lib/api/api';
import { ErrorView, Loading } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { route } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';
import { impactText as text, kinds } from '@/lib/text/uiText';
import '@/areas/catalog/impact.css';

interface ImpactNode {
  rid: string;
  kind: string;
  apiName: string;
  displayName: string;
  distance: number;
  ownerRid: string | null;
  domainRids: string[];
  domainBasis: string;
}
interface ImpactEdge {
  sourceRid: string;
  targetRid: string;
  resourceRid: string;
  fieldPath: string;
  targetVersion: string | null;
  kind: 'reference' | 'contains';
}
interface ImpactData {
  rootRid: string;
  nodes: ImpactNode[];
  paths: { resourceRid: string; nextRid: string; edgeIndex: number }[];
  edges: ImpactEdge[];
  domains: { rid: string; apiName: string; displayName: string }[];
  dataGates: {
    completeCandidateChecks: string[];
    metadata: { bindingRids: string[] };
    structural: { bindingRids: string[] };
  };
}

/**
 * 按当前版本追踪资源的直接和间接引用。每条路径都指向具体字段，方便修改前核对。
 */
export function ImpactPanel({ rid }: { rid: string }) {
  const { profile, token, identity, version, resources } = useWorkspace();
  const canRead = identity.operations.includes('models:read');
  // 还没保存的资源没有使用方，不去查。
  const saved = !resources || resources.some(doc => doc.rid === rid);
  const loader = useCallback(
    (signal: AbortSignal) =>
      canRead && saved
        ? request<ImpactData>(
            `${prefix(profile)}/metadata/resources/${encodeURIComponent(rid)}/impact`,
            token,
            'GET',
            undefined,
            signal,
          ).then(result => result.data)
        : Promise.resolve(undefined),
    [profile, token, rid, canRead, saved],
  );
  const load = useLoad(`impact:${rid}:${version}`, loader);
  if (!saved) return null;
  if (!canRead)
    return (
      <section className="impact-panel">
        <header>
          <h2>{text.title}</h2>
        </header>
        <p className="muted">{text.noRight}</p>
      </section>
    );
  if (load.error)
    return (
      <section className="impact-panel">
        <header>
          <h2>{text.title}</h2>
        </header>
        <ErrorView error={load.error} retry={load.retry} />
      </section>
    );
  if (!load.data)
    return (
      <section className="impact-panel">
        <header>
          <h2>{text.title}</h2>
        </header>
        <Loading />
      </section>
    );
  const data = load.data;
  const all = resources ?? [];
  const node = new Map(data.nodes.map(item => [item.rid, item]));
  const step = new Map(data.paths.map(item => [item.resourceRid, item]));
  const domainName = new Map(data.domains.map(item => [item.rid, item.displayName || item.apiName]));
  const users = data.nodes
    .filter(item => item.distance > 0)
    .sort((a, b) => a.distance - b.distance || a.displayName.localeCompare(b.displayName, 'zh-CN'));
  const direct = users.filter(item => item.distance === 1),
    indirect = users.filter(item => item.distance > 1);
  const domainCounts = new Map<string, number>();
  for (const item of users)
    for (const domain of item.domainRids) domainCounts.set(domain, (domainCounts.get(domain) ?? 0) + 1);
  const docOf = (item: ImpactNode) => all.find(doc => doc.rid === (item.ownerRid ?? item.rid));
  const href = (item: ImpactNode) =>
    item.ownerRid
      ? route(profile, 'catalog', { rid: item.ownerRid, tab: 'properties', prop: item.rid })
      : route(profile, 'catalog', { rid: item.rid });
  const kindLabel = (kind: string) => kinds.find(entry => entry.id === kind)?.label ?? text.kinds[kind] ?? kind;
  // 从使用方沿 nextRid 走到根，得到一条最短解释：A → B → 选中资源。
  const chain = (item: ImpactNode) => {
    const names: string[] = [];
    let cursor = step.get(item.rid)?.nextRid;
    while (cursor && cursor !== data.rootRid && names.length < 8) {
      names.push(node.get(cursor)?.displayName ?? cursor);
      cursor = step.get(cursor)?.nextRid;
    }
    return names;
  };
  const fields = (item: ImpactNode) => {
    const next = step.get(item.rid)?.nextRid;
    return data.edges.filter(edge => edge.sourceRid === item.rid && edge.targetRid === next);
  };
  const row = (item: ImpactNode) => {
    const via = chain(item);
    return (
      <li key={item.rid}>
        <div className="impact-user">
          <Tag minimal>{kindLabel(item.kind)}</Tag>
          <a href={href(item)}>{item.displayName || item.apiName}</a>
          <code>{item.apiName}</code>
          {item.domainRids.map(domain => (
            <span key={domain} className="impact-domain">
              {domainName.get(domain) ?? domain}
            </span>
          ))}
        </div>
        {via.length > 0 && (
          <p className="impact-path">
            <Icon icon="flow-linear" size={11} />
            {text.via(via)}
          </p>
        )}
        <ul className="impact-fields">
          {fields(item).map((edge, index) => (
            <li key={index}>
              <code title={edge.fieldPath}>{readablePath(edge.fieldPath, docOf(item))}</code>
              {edge.targetVersion && <span>{text.pinned(edge.targetVersion)}</span>}
              {edge.kind === 'contains' && <span>{text.contains}</span>}
            </li>
          ))}
        </ul>
      </li>
    );
  };
  return (
    <section className="impact-panel" aria-labelledby={`impact-${rid}`}>
      <header>
        <h2 id={`impact-${rid}`}>{text.title}</h2>
        <span>{text.summary(direct.length, indirect.length, domainCounts.size)}</span>
      </header>
      <p className="muted impact-note">{text.note}</p>
      <div className="impact-gates">
        <div>
          <strong>{text.metadataGate}</strong>
          <span>{text.bindings(data.dataGates.metadata.bindingRids.length)}</span>
        </div>
        <div>
          <strong>{text.structuralGate}</strong>
          <span>{text.bindings(data.dataGates.structural.bindingRids.length)}</span>
        </div>
      </div>
      {domainCounts.size > 0 && (
        <p className="impact-domains">
          {text.domains}：
          {[...domainCounts].map(([domain, count]) => (
            <span key={domain} className="impact-domain">
              {domainName.get(domain) ?? domain} · {count}
            </span>
          ))}
        </p>
      )}
      {!users.length ? (
        <p className="muted">{text.none}</p>
      ) : (
        <>
          {direct.length > 0 && (
            <section>
              <h3>
                {text.direct} <small>{direct.length}</small>
              </h3>
              <ul className="impact-list">{direct.map(row)}</ul>
            </section>
          )}
          {indirect.length > 0 && (
            <section>
              <h3>
                {text.indirect} <small>{indirect.length}</small>
              </h3>
              <ul className="impact-list">{indirect.map(row)}</ul>
            </section>
          )}
        </>
      )}
    </section>
  );
}

/** 字段位置里的属性 RID 换成 API 名、参数下标换成参数名，便于人找到要修的地方。 */
function readablePath(path: string, doc?: Resource) {
  const parameters = (doc as { parameters?: { apiName: string }[] } | undefined)?.parameters;
  return path
    .split('/')
    .map((segment, index, parts) => {
      if (segment.startsWith('ri.'))
        return doc?.properties?.find(prop => 'rid' in prop && prop.rid === segment)?.apiName ?? segment.slice(-8);
      if (parts[index - 1] === 'parameters' && /^\d+$/.test(segment))
        return parameters?.[Number(segment)]?.apiName ?? segment;
      return segment;
    })
    .join('/');
}
