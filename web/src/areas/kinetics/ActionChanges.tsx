import { Tag } from '@blueprintjs/core';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { formatValue } from '@/lib/model/explorerModel';
import { route } from '@/lib/state/router';
import type { ActionChange, DefinitionSnapshot, LinkState, ObjectState } from '@/lib/api/actionsApi';
import { actionText as text } from '@/lib/text/uiText';

/**
 * 行动预览、请求详情与行动日志共用的变化表。一行一项：
 * 属性改值显示前后值；新建/删除对象显示类型、主键与属性摘要；关系变化显示前后端点。
 * 撤销日志里的条目保留原规则种类，这里按实际前后状态改称“移除 / 恢复”，免得读成又新建了一次。
 */
export function ChangeTable({
  changes,
  snapshot,
  undo = false,
}: {
  changes: ActionChange[];
  snapshot?: DefinitionSnapshot;
  undo?: boolean;
}) {
  const { profile, resources } = useWorkspace();
  const typeOf = (apiName: string) => resources?.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
  const typeLabel = (apiName: string) =>
    snapshot?.objectTypes[apiName]?.displayName ?? (typeOf(apiName) ? resourceLabel(typeOf(apiName)!) : apiName);
  const propLabel = (typeName: string, prop: string) =>
    snapshot?.objectTypes[typeName]?.properties[prop] ??
    (typeOf(typeName)?.properties?.find(item => item.apiName === prop)
      ? resourceLabel(typeOf(typeName)!.properties!.find(item => item.apiName === prop)!)
      : prop);
  const linkLabel = (apiName: string) => {
    const link = resources?.find(doc => doc.kind === 'linkType' && doc.apiName === apiName);
    return link ? resourceLabel(link) : apiName;
  };
  const propOf = (typeName: string, prop: string) => typeOf(typeName)?.properties?.find(item => item.apiName === prop);
  // 日期、时间、数字与对象详情同一种写法；找不到属性定义时原样显示。
  const value = (typeName: string, prop: string, raw: unknown) => formatValue(raw, propOf(typeName, prop));
  const kindLabel = (kind: string, before: unknown, after: unknown) => {
    if (!undo) return text.ruleKinds[kind] ?? kind;
    const link = kind === 'addLink' || kind === 'removeLink' || kind === 'setForeignKey';
    if (before && !after) return link ? text.undoKinds.unlink : text.undoKinds.remove;
    if (!before && after) return link ? text.undoKinds.relink : text.undoKinds.restore;
    return text.undoKinds.revert;
  };
  const objectLink = (type: string, key: string | number) => (
    <a href={route(profile, 'objects', { type, pk: String(key), view: 'full' })}>
      {typeLabel(type)} · {String(key)}
    </a>
  );
  const objectState = (type: string, state: ObjectState) =>
    state && (
      <dl className="action-object-state">
        {Object.entries(state.properties)
          .filter(([name, raw]) => raw !== null && raw !== undefined && name !== typeOf(type)?.primaryKey)
          .map(([name, raw]) => (
            <div key={name}>
              <dt>{propLabel(type, name)}</dt>
              <dd>{value(type, name, raw)}</dd>
            </div>
          ))}
      </dl>
    );
  const endpoints = (state: LinkState) =>
    state ? (
      <span>
        {typeLabel(state.source.objectType)} {String(state.source.primaryKey)} → {typeLabel(state.target.objectType)}{' '}
        {String(state.target.primaryKey)}
      </span>
    ) : (
      <span className="muted">{text.noLink}</span>
    );
  return (
    <table className="action-diff">
      <thead>
        <tr>
          <th>{text.changeTarget}</th>
          <th>{text.before}</th>
          <th aria-hidden="true" />
          <th>{text.after}</th>
        </tr>
      </thead>
      <tbody>
        {changes.map((change, index) => {
          if ('linkType' in change)
            return (
              <tr key={index} className="action-change-link">
                <td>
                  <Tag minimal>{kindLabel(change.kind, change.before, change.after)}</Tag>
                  <span className="action-change-name">{linkLabel(change.linkType)}</span>
                  {change.owner && <small>{objectLink(change.owner.objectType, change.owner.primaryKey)}</small>}
                </td>
                <td className="before-value" data-label={text.before}>
                  {endpoints(change.before)}
                </td>
                <td className="value-arrow" aria-hidden="true">
                  →
                </td>
                <td className="after-value" data-label={text.after}>
                  {endpoints(change.after)}
                </td>
              </tr>
            );
          if (change.kind === 'createObject' || change.kind === 'deleteObject')
            return (
              <tr key={index} className="action-change-object">
                <td colSpan={4}>
                  <Tag minimal intent={change.after ? 'success' : 'danger'}>
                    {kindLabel(change.kind, change.before, change.after)}
                  </Tag>
                  <span className="action-change-name">{objectLink(change.objectType, change.primaryKey)}</span>
                  {objectState(change.objectType, change.after ?? change.before)}
                </td>
              </tr>
            );
          const property = change as Extract<ActionChange, { property: string }>;
          return (
            <tr key={index}>
              <td>
                {propLabel(property.objectType, property.property)}
                <code>{property.property}</code>
                <small>{objectLink(property.objectType, property.primaryKey)}</small>
              </td>
              <td className="before-value" data-label={text.before}>
                {value(property.objectType, property.property, property.before)}
              </td>
              <td className="value-arrow" aria-hidden="true">
                →
              </td>
              <td className="after-value" data-label={text.after}>
                {value(property.objectType, property.property, property.after)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
