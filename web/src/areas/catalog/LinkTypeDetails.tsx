import { useCallback } from 'react';
import { listAll, prefix, useLoad } from '@/lib/api/api';
import { useAssetNames } from '@/areas/data/assetNames';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { RelationDiagram, RelationGlyph } from '@/kit/RelationDiagram';
import { relationForm } from '@/lib/model/relationForm';
import { route } from '@/lib/state/router';
import type { Binding, Resource, Side } from '@/lib/model/types';
import { backingText, linkDetailText as text, relationText, typeWorkspaceText } from '@/lib/text/uiText';
import '@/areas/catalog/linkType.css';

/**
 * 关系先说明形式，再用表画出主键、外键或关联表，最后列出两个方向的访问名。
 */
export function LinkTypeDetails({ resource, all }: { resource: Resource; all: Resource[] }) {
  const { profile, token, version, identity, selectedDraft } = useWorkspace();
  const canRead = identity.operations.includes('models:read');
  const loader = useCallback(
    async (signal: AbortSignal) =>
      canRead ? (await listAll<Binding>(prefix(profile) + '/bindings', token, signal)).data : [],
    [profile, token, canRead],
  );
  const binding = useLoad(`link-binding:${resource.rid}:${version}`, loader).data?.find(
    item => item.target === resource.apiName,
  );
  const names = useAssetNames(!!binding?.assetId);
  const typeOf = (apiName?: string) => all.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
  const label = (apiName?: string) => {
    const type = typeOf(apiName);
    return type ? resourceLabel(type) : (apiName ?? '—');
  };
  const form = relationForm(resource);
  const sides: { from?: string; to?: string; side?: Side }[] = [
    { from: resource.source, to: resource.target, side: resource.sourceToTarget },
    { from: resource.target, to: resource.source, side: resource.targetToSource },
  ];
  const bindingHref = route(profile, 'bindings', { target: resource.apiName, cs: selectedDraft?.id ?? 'new' });
  return (
    <div className="lt-details">
      <section className="lt-section" aria-label={relationText.form}>
        <h2 className="relation-cell">
          <RelationGlyph form={form} />
          {relationText.forms[form].name}
        </h2>
        <RelationDiagram
          link={resource}
          all={all}
          binding={binding}
          assetName={binding?.assetId ? (names.get(binding.assetId) ?? binding.assetId) : undefined}
        />
        {resource.objectBacking ? (
          <p>{backingText.carried(label(resource.objectBacking.objectType))}</p>
        ) : (
          <p>
            {relationText.forms[form].storage}。{binding ? relationText.bound : relationText.unbound}{' '}
            <a href={bindingHref}>{binding ? relationText.openBinding : relationText.bind}</a>
          </p>
        )}
      </section>
      <section className="lt-section">
        <h2>{text.sides}</h2>
        <table className="tw-mini-table lt-table" aria-label={text.sides}>
          <thead>
            <tr>
              <th>{text.from}</th>
              <th>{text.accessName}</th>
              <th>{text.accessApi}</th>
              <th>{text.to}</th>
              <th>{text.cardinality}</th>
            </tr>
          </thead>
          <tbody>
            {sides.map((row, index) => (
              <tr key={index}>
                <td>
                  {typeOf(row.from) ? (
                    <a href={route(profile, 'catalog', { kind: 'objectType', rid: typeOf(row.from)!.rid })}>
                      {label(row.from)}
                    </a>
                  ) : (
                    row.from
                  )}
                </td>
                <td>{row.side ? resourceLabel(row.side) : '—'}</td>
                <td>
                  <code>{row.side?.apiName ?? '—'}</code>
                </td>
                <td>
                  {typeOf(row.to) ? (
                    <a href={route(profile, 'catalog', { kind: 'objectType', rid: typeOf(row.to)!.rid })}>
                      {label(row.to)}
                    </a>
                  ) : (
                    row.to
                  )}
                </td>
                <td>
                  {row.side ? (typeWorkspaceText.cardinality[row.side.cardinality] ?? row.side.cardinality) : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
