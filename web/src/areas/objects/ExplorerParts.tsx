import { useAssetNames } from '@/areas/data/assetNames';
import { Button, Callout, Icon, Tag, type IconName } from '@blueprintjs/core';
import { ApiError } from '@/lib/api/api';
import { candidateParams } from '@/lib/api/candidateReader';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import type { ReadContext } from '@/lib/api/explorerApi';
import { crossDomain, domainName, memberships } from '@/lib/model/explorerModel';
import { explorerErrors, explorerText as text } from '@/lib/text/explorerText';
import { readModelTime } from '@/lib/text/readModelText';
import { route } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';

export function DomainBadge({ name, all, from }: { name: string; all: Resource[]; from?: string }) {
  const { identity } = useWorkspace();
  const groups = memberships(name, all);
  if (!groups.length && identity.role === 'consumer') return null;
  return (
    <span className="object-domain" title={groups.map(resourceLabel).join('、') || text.ungrouped}>
      <Tag minimal>{domainName(name, all)}</Tag>
      {from && crossDomain(from, name, all) && <span className="cross-domain">{text.cross}</span>}
    </span>
  );
}
export function ReadMarker({ context }: { context?: ReadContext }) {
  const models = context?.readModels ?? [];
  const perSource = context?.asOfBasis === 'per_source' && !!context.sourceObservations?.length;
  const assetNames = useAssetNames(perSource);
  const publication = (model: NonNullable<ReadContext['readModels']>[number]) => (
    <span>
      读版本 <code title={model.version}>{model.version.slice(0, 12)}</code> · 构建{' '}
      <time dateTime={model.builtAt} title={model.builtAt}>
        {readModelTime(model.builtAt)}
      </time>
      {model.sourceObservedAt && (
        <>
          {' '}
          · 来源观察{' '}
          <time dateTime={model.sourceObservedAt} title={model.sourceObservedAt}>
            {readModelTime(model.sourceObservedAt)}
          </time>
        </>
      )}
      {model.refreshing && (
        <span title={model.refreshStartedAt ? `刷新开始于 ${readModelTime(model.refreshStartedAt)}` : undefined}>
          {' '}
          · 刷新中，当前使用已发布版
        </span>
      )}
    </span>
  );
  return (
    <details className="object-read-marker" data-as-of={context?.asOf ?? ''}>
      <summary>{context ? text.readInfo : text.notRead}</summary>
      {context && (
        <div>
          <span>
            本次读取：
            {context.observedAt ? (
              <time dateTime={context.observedAt} title={context.observedAt}>
                {readModelTime(context.observedAt)}
              </time>
            ) : (
              '未知'
            )}
          </span>
          {perSource ? (
            <span className="per-source-times">
              各来源时点：
              {context.sourceObservations!.map(item => (
                <span key={item.sourceRef} title={item.assetId}>
                  {assetNames.get(item.assetId ?? '') ?? <code>{item.assetId ?? item.sourceRef}</code>}{' '}
                  {item.asOf ? (
                    <time dateTime={item.asOf} title={item.asOf}>
                      {readModelTime(item.asOf)}
                    </time>
                  ) : (
                    '未知'
                  )}
                </span>
              ))}
            </span>
          ) : (
            <span>
              来源数据时点：
              {context.asOf ? (
                <time dateTime={context.asOf} title={context.asOf}>
                  {readModelTime(context.asOf)}
                </time>
              ) : (
                '未知'
              )}
            </span>
          )}
          {models.length === 1 && publication(models[0])}
          {models.length > 1 && (
            <details>
              <summary>已发布版本 · {models.length}</summary>
              <ul>
                {models.map(model => (
                  <li key={model.version}>{publication(model)}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </details>
  );
}
export function InstanceFailure({
  error,
  retry,
  profile,
  type,
  repair,
  target,
  reset,
  title,
}: {
  error: ApiError;
  retry: () => void;
  profile: string;
  type?: string;
  repair: boolean;
  target?: string;
  reset?: () => void;
  title?: string;
}) {
  const { params } = useWorkspace();
  const state = explorerErrors[error.code];
  const permission = error.status === 403 || error.status === 401;
  const cursor = ['CURSOR_STALE', 'CURSOR_INVALID'].includes(error.code);
  const builtModel = error.code.startsWith('READ_MODEL_');
  const binding =
    builtModel ||
    error.code.startsWith('SOURCE_') ||
    [
      'OBJECT_TYPE_UNBOUND',
      'LINK_TYPE_UNBOUND',
      'BINDING_INVALID',
      'BINDING_STALE',
      'BINDING_DISABLED',
      'ASSET_CATALOG_UNINITIALIZED',
    ].includes(error.code);
  const failureTarget = error.details.find(detail => typeof detail.target === 'string')?.target;
  const repairTarget = builtModel && typeof failureTarget === 'string' ? failureTarget : (target ?? type);
  return (
    <Callout
      className="instance-failure"
      role="status"
      data-error-code={error.code}
      intent={binding || permission || cursor ? 'warning' : 'danger'}
      title={
        permission
          ? text.noPermission
          : (title ?? (error.code === 'EXPLORER_URL_INVALID' ? text.invalidUrl : (state?.title ?? text.genericFailure)))
      }
    >
      <p>
        {permission
          ? text.permissionNext
          : error.code === 'EXPLORER_URL_INVALID'
            ? `${error.message} ${text.invalidUrlNext}`
            : (state?.next ?? error.message)}
      </p>
      <div className="object-error-actions">
        <Button small onClick={cursor && reset ? reset : retry}>
          {cursor ? text.refresh : text.retry}
        </Button>
        {reset && error.code === 'EXPLORER_URL_INVALID' && (
          <Button small onClick={reset}>
            {text.resetQuery}
          </Button>
        )}
        {binding && repair && repairTarget && (
          <a href={route(profile, 'bindings', { target: repairTarget, cs: 'new', panel: 'checks' })}>
            {builtModel ? '查看索引状态' : text.binding} →
          </a>
        )}
        {!binding && <a href={route(profile, 'objects', { type, ...candidateParams(params) })}>{text.backExplorer}</a>}
      </div>
      <small>
        <code>{error.code}</code> · {text.reference}：{error.requestId}
      </small>
    </Callout>
  );
}
export function TypeMark({ name, icon, color }: { name?: string; icon?: string; color?: string }) {
  return <Icon icon={(icon ?? 'cube') as IconName} size={14} title={name} color={color} />;
}
