import { copy } from '@/lib/text/uiText';
import { createContext, useContext } from 'react';
import type { ApiError } from '@/lib/api/api';
import type { Binding, ChangeSet, Diagnostics, Identity, Resource } from '@/lib/model/types';
export type PublishPolicy = 'direct' | 'reviewed';
export interface Workspace {
  profile: string;
  token: string;
  identity: Identity;
  version: number;
  changesets?: ChangeSet[];
  resources?: Resource[];
  diagnostics?: Diagnostics;
  catalogError?: ApiError;
  workError?: ApiError;
  diagnosticsError?: ApiError;
  readError?: ApiError;
  selectedDraft?: ChangeSet;
  params: URLSearchParams;
  refresh: () => void;
  notify: (value: string) => void;
  updateDiagnostics: (
    update: (previous: Diagnostics | undefined) => Diagnostics | undefined,
    freshlyRead?: boolean,
  ) => void;
  stage: (value: Resource, rationale: string) => Promise<ChangeSet>;
  /** 把几份定义放进同一次改动，要么都加入，要么都不加。 */
  stageAll: (values: (Resource | Binding)[], rationale: string) => Promise<ChangeSet>;
  stageScope: (value: import('@/lib/model/scopeTypes').ConsumptionScope) => Promise<ChangeSet>;
  activateConsumer: (grant: import('@/lib/model/scopeTypes').ConsumerGrant) => void;
  stageDelete: (value: Resource | import('@/lib/model/scopeTypes').ConsumptionScope) => Promise<ChangeSet>;
  stageBindings: (
    values: Binding[],
    expected: { version: number; revision?: number; csId?: string },
    remove?: boolean,
  ) => Promise<ChangeSet>;
  selectDraft: (id: string) => void;
  /** 从所选改动单移除对某个资源的全部操作；移空后关闭改动单。 */
  discardChange: (rid: string, deletion?: { after: ChangeSet; before?: ChangeSet }) => Promise<void>;
  /** 删除整份未保存的改动，回到当前版本。 */
  discardAll: () => Promise<void>;
  /** 改动已保存，立即从未保存状态移除。 */
  finishDraft: (id: string) => void;
  publishPolicy: PublishPolicy;
  /** 打开保存或放弃窗口。 */
  saveDialog: 'save' | 'discard' | null;
  openSave: (dialog: 'save' | 'discard' | null) => void;
  /** 服务端新建了一份改动（导入、恢复、清理），接着编辑它。 */
  adoptDraft: (cs: ChangeSet) => void;
}
export const WorkspaceContext = createContext<Workspace | null>(null);
export function useWorkspace() {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error(copy.c385);
  return value;
}
