import { Button, Icon } from '@blueprintjs/core';
import type { Asset } from '@/lib/model/bindingTypes';
import type { Binding } from '@/lib/model/types';
import { useWorkspace } from '@/lib/state/context';
import { route } from '@/lib/state/router';

export function BindingSourceState({
  asset,
  binding,
  canAccept,
  accept,
}: {
  asset: Asset;
  binding: Binding;
  canAccept: boolean;
  accept: () => void;
}) {
  const { profile, params } = useWorkspace();
  if (!asset.sourceId) return null;
  const unavailable = asset.availability?.state === 'unavailable' ? asset.availability : undefined;
  const changed = binding.mode !== 'foreignKey' && binding.expectedSchemaVersion !== asset.schemaVersion;
  const links = (
    <div className="binding-source-actions">
      <a
        href={route(profile, 'bindings', {
          ...Object.fromEntries(params),
          tab: 'assets',
          asset: asset.assetId,
          assetTab: 'columns',
          target: undefined,
        })}
      >
        核对来源列 →
      </a>
      <a
        href={route(profile, 'bindings', {
          ...Object.fromEntries(params),
          tab: 'sources',
          source: asset.sourceId,
          target: undefined,
        })}
      >
        来源连接 →
      </a>
      {changed && !unavailable && (
        <Button small disabled={!canAccept} onClick={accept}>
          按当前结构修复
        </Button>
      )}
    </div>
  );
  if (!unavailable && !changed) return <div className="binding-source-links">{links}</div>;
  return (
    <section className="binding-source-condition" aria-label={unavailable ? '来源不可读取' : '来源结构已变化'}>
      <div className="binding-source-explanation">
        <div className="binding-source-state-title">
          <Icon icon="warning-sign" size={14} />
          <strong>{unavailable ? '来源不可读取' : '来源结构已变化'}</strong>
          {!unavailable && (
            <span>
              结构{' '}
              <code>
                {binding.expectedSchemaVersion} → {asset.schemaVersion}
              </code>
            </span>
          )}
        </div>
        <p>{unavailable ? unavailable.message : '核对字段后完成修复，保存后生效。'}</p>
        {unavailable && (
          <p className="muted">当前列信息为目录记录。恢复来源后刷新目录并重新检查；停用或移除挂接会保留本体定义。</p>
        )}
      </div>
      {links}
    </section>
  );
}
