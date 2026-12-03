import { Button, Icon } from '@blueprintjs/core';
import type { ReactNode } from 'react';
import { CopyValue, Status } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceDescription, resourceLabel } from '@/lib/text/displayLabels';
import { memberships } from '@/lib/model/explorerModel';
import { route } from '@/lib/state/router';
import { TypeMark } from '@/kit/TypeMark';
import { typeColor } from '@/lib/model/typeColor';
import type { Resource } from '@/lib/model/types';
import { copy, kinds, typeWorkspaceText as text } from '@/lib/text/uiText';
import '@/areas/catalog/typeWorkspace.css';

/** 所有资源详情共用的头部：类型图标、名称、状态、所属域、API 名、负责人、修订与操作。版式与对象类型工作区一致。 */

export function ResourceHeader({
  resource,
  all,
  status,
  backLabel,
  onBack,
  actions,
}: {
  resource: Resource;
  all: Resource[];
  status: string;
  backLabel: string;
  onBack: () => void;
  actions?: ReactNode;
}) {
  const { profile } = useWorkspace();
  const groups =
    resource.kind === 'objectType' || resource.kind === 'linkType' ? memberships(resource.apiName, all) : [];
  const description = resourceDescription(resource.description);
  const kindLabel = kinds.find(kind => kind.id === resource.kind)?.label ?? text.kind;
  return (
    <>
      <div className="tw-crumbs">
        <Button small variant="minimal" icon="arrow-left" onClick={onBack}>
          {backLabel === copy.c087 ? kindLabel : backLabel}
        </Button>
      </div>
      <header className="tw-header">
        <div className="tw-identity">
          <TypeMark
            large
            kind={resource.kind}
            icon={resource.icon}
            color={resource.kind === 'objectType' ? typeColor(resource.apiName, all) : undefined}
          />
          <div className="tw-identity-text">
            <div className="tw-title">
              <h1 title={resourceLabel(resource)}>{resourceLabel(resource)}</h1>
              <Status value={status} />
              {groups.map(group => (
                <a
                  key={group.rid}
                  className="tw-group"
                  href={route(profile, 'catalog', { kind: 'typeGroup', rid: group.rid })}
                  title={`${text.domains} · ${group.apiName}`}
                >
                  <Icon icon="folder-close" size={12} />
                  {resourceLabel(group)}
                </a>
              ))}
            </div>
            <div className="tw-meta">
              <CopyValue value={resource.apiName} label={copy.c079} />
              <span>
                <span className="tw-meta-label">{copy.c086}</span>
                {resource.owner || '—'}
              </span>
              <span>
                <span className="tw-meta-label">{copy.c134}</span>
                <code>{resource.version}</code>
              </span>
            </div>
          </div>
        </div>
        {actions && <div className="tw-actions">{actions}</div>}
      </header>
      {description && <p className="tw-description">{description}</p>}
    </>
  );
}
