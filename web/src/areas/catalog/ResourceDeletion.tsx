import { useCallback } from 'react';
import { prefix, request, useLoad } from '@/lib/api/api';
import { useWorkspace } from '@/lib/state/context';
import { isValueType } from '@/lib/model/valueTypeModel';
import type { ChangeSet, Resource } from '@/lib/model/types';
import { interfaceText, sharedPropertyText, valueTypeText } from '@/lib/text/uiText';
import { DeleteConfirmation } from './ResourceEditor';

const reusableKinds = new Set(['sharedPropertyType', 'valueType', 'interfaceType', 'actionType', 'functionSignature']);

type Dependency = Pick<Resource, 'rid' | 'kind' | 'apiName' | 'displayName'>;

/** 有依赖时，可复用的定义（共享属性、值类型、接口、行动、函数）不能直接删除。 */
function deletionBlockReason(deleting: Resource, dependencies: Dependency[], committed: Resource[] = []) {
  if (isValueType(deleting) && committed.some(item => item.rid === deleting.rid)) return valueTypeText.cannotDelete;
  if (!reusableKinds.has(deleting.kind) || !dependencies.length) return undefined;
  return deleting.kind === 'interfaceType' ? interfaceText.inUse : sharedPropertyText.deleteBlocked;
}

/**
 * 目录与类型图共用的删除流程：同一份依赖检查和确认窗口，确认后只把删除加入未保存的改动。
 * 取消不改动任何东西；保存前仍可在保存窗口或调用方提供的入口撤销。
 */
export function ResourceDeletion({
  resource,
  onCancel,
  onStaged,
}: {
  resource: Resource;
  onCancel: () => void;
  onStaged: (cs: ChangeSet) => void;
}) {
  const { profile, token, version, resources, selectedDraft, stageDelete } = useWorkspace();
  const { rid } = resource;
  const draftId = selectedDraft?.id;
  const revision = selectedDraft?.revision;
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const base = prefix(profile);
      if (draftId) {
        const path = `${base}/changesets/${encodeURIComponent(draftId)}/preview/dependents/${encodeURIComponent(rid)}?revision=${revision}`;
        return (await request<{ resources: Dependency[] }>(path, token, 'GET', undefined, signal)).data.resources;
      }
      const path = `${base}/metadata/resources/${encodeURIComponent(rid)}/impact`;
      const { data } = await request<{ nodes: (Dependency & { distance: number; ownerRid: string | null })[] }>(
        path,
        token,
        'GET',
        undefined,
        signal,
      );
      return data.nodes.filter(item => item.distance === 1 && !item.ownerRid);
    },
    [profile, token, rid, draftId, revision],
  );
  const lookup = useLoad(`delete:${rid}:${version}:${draftId ?? ''}:${revision ?? ''}`, loader);
  const dependencies = lookup.data ?? [];
  return (
    <DeleteConfirmation
      resource={resource}
      dependencies={dependencies}
      lookup={lookup}
      blockReason={deletionBlockReason(resource, dependencies, resources)}
      onCancel={onCancel}
      onDelete={async () => onStaged(await stageDelete(resource))}
    />
  );
}
