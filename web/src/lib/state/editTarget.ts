import { route } from './router';
import { setPreference } from './storage';
import { propertyPath, type Binding, type ChangeSet, type Operation, type Resource } from '@/lib/model/types';

const editors = new Set([
  'binding',
  'scope',
  'objectType',
  'linkType',
  'typeGroup',
  'sharedPropertyType',
  'valueType',
  'interfaceType',
  'actionType',
  'functionSignature',
]);

export const operationRid = (op: Operation) => op.objectTypeRid ?? op.targetRid ?? op.value?.rid ?? '';

// 从检查结果定位时带过去的服务端原话，按改动单、定义和字段记下，编辑器打开后读取。
const notes = new Map<string, string>();
const noteKey = (cs: string, rid: string, field: string) => [cs, rid, field.replace(/^\//, '')].join(' ');
export const findingNote = (cs: string | null, rid: string, field: string | null) =>
  cs && field ? notes.get(noteKey(cs, rid, field)) : undefined;

export function hasEditor(cs: ChangeSet, rid: string, doc?: { kind: string }) {
  return (
    !!doc && editors.has(doc.kind) && !cs.operations.some(op => operationRid(op) === rid && op.op === 'deleteResource')
  );
}

/** 从一条改动或一条检查结果回到对应的编辑位置。 */
export function editHref({
  profile,
  cs,
  rid,
  doc,
  path: findingPath,
  published,
  message,
}: {
  profile: string;
  cs: ChangeSet;
  rid: string;
  doc?: Resource;
  path?: string;
  published?: Resource;
  /** 检查结果的原话，编辑器在对应字段旁显示。 */
  message?: string;
}) {
  setPreference(`draft.${profile}`, cs.id);
  // 属性按序号报的问题换成属性 RID，编辑器里调过顺序也能找到那一行。`doc` 应是被检查的那一版。
  const path = findingPath && propertyPath(findingPath, doc);
  if (path && message) notes.set(noteKey(cs.id, rid, path), message);
  if (doc?.kind === 'binding')
    return route(profile, 'bindings', {
      target: (doc as unknown as Binding).target,
      cs: cs.id,
      field: path?.split('/')[1] === 'propertyMappings' ? path.split('/')[2] : path?.split('/')[1],
      panel: 'mapping',
    });
  if (doc?.kind === 'scope')
    return route(profile, 'integrations', { tab: 'scopes', scope: rid, edit: '1', cs: cs.id, field: path });
  if (doc?.kind === 'objectType' && path?.startsWith('/implements')) {
    return route(profile, 'catalog', {
      rid,
      kind: 'objectType',
      tab: 'interfaces',
      mapping: path.split('/')[2],
      cs: cs.id,
      field: path,
    });
  }
  const step =
    path?.startsWith('/properties/') ||
    path?.startsWith('/members') ||
    path?.startsWith('/extends') ||
    (doc?.kind === 'objectType' && /primaryKey|titleProperty/.test(path ?? '')) ||
    (doc?.kind === 'sharedPropertyType' && /^\/(dataType|visibility|valueType)/.test(path ?? '')) ||
    (doc?.kind === 'valueType' && /^\/(constraints|releases)/.test(path ?? '')) ||
    (doc?.kind === 'linkType' && /^\/objectBacking/.test(path ?? ''))
      ? '1'
      : path?.includes('To') || path?.startsWith('/linkConstraints')
        ? '2'
        : '0';
  const publishValue =
    doc?.kind === 'valueType' && path?.startsWith('/constraints') && published?.valueVersion === doc.valueVersion
      ? '1'
      : undefined;
  return route(profile, 'catalog', { rid, edit: '1', cs: cs.id, field: path, step, publishValue });
}
