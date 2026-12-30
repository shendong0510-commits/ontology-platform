import { useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useActiveChange, useWorkspace } from '../../../app/WorkspaceContext';
import { ensureWorkingDraft, getChange, verifyWorkingDraftDetail } from '../../../shared/api/changes';
import {
  buildDefinitionDetailQueryKey,
  invalidateDefinitionListQueries,
  saveObjectDraft,
} from '../../../shared/api/definitions';
import type { ObjectDraft, ObjectHistoryItem } from '../../../shared/api/generated';
import { ApiProblemError, createIdempotencyKey } from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { Dialog } from '../../../shared/ui/Dialog';
import { hasLocalObjectMapping } from '../mapping/mappingStore';
import { hasLocalObjectDraft } from '../model/scopeStore';
import { ObjectHistoryDiff } from './ObjectHistoryDiff';
import styles from './ObjectHistoryTab.module.css';

interface ObjectRestoreDialogProps {
  objectId: string;
  document: ObjectDraft;
  changeId: string | null;
  draftEtag: string | null;
  item: ObjectHistoryItem;
  currentRelease: number;
  onClose: (result?: 'saved' | 'withdrawn') => void;
  onRefresh: () => void;
}

interface RestoreProblem {
  message: string;
  refresh?: boolean;
  openDraft?: string;
}

export function ObjectRestoreDialog({
  objectId, document, changeId, draftEtag, item, currentRelease, onClose, onRefresh,
}: ObjectRestoreDialogProps): ReactElement {
  const client = useRequestClient();
  const session = useAuthenticatedSession();
  const active = useActiveChange();
  const { queryScope, selectedDomainValue } = useWorkspace();
  const queryClient = useQueryClient();
  const [, setSearchParams] = useSearchParams();
  const [problem, setProblem] = useState<RestoreProblem | null>(null);
  const [saving, setSaving] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const [keys] = useState(() => ({
    ensure: createIdempotencyKey(),
    restore: createIdempotencyKey(),
  }));
  useEffect(() => () => controller.current?.abort(), []);

  function openDraft(id: string): void {
    if (!active.isScopeCurrent(active.scopeKey)) return;
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.set('change', id);
      next.set('select', objectId);
      return next;
    });
  }

  const restore = async (): Promise<void> => {
    if (controller.current) return;
    const writable = active.writable;
    const target = writable?.captureSaveTarget();
    const request = new AbortController();
    const { signal } = request;
    controller.current = request;
    setSaving(true);
    setProblem(null);
    let id = changeId;
    try {
      if (!active.isScopeCurrent(active.scopeKey)) return;
      if (item.withdrawsDraft && (!id || !draftEtag)) {
        setProblem({ message: '草稿状态已变更，请重新查看差异。', refresh: true });
        return;
      }
      if (!id && active.status === 'none') {
        // 只有确认恢复才创建工作草稿。若其中已有这个对象，首次写入条件会阻止覆盖。
        const mainDomainId = document.domainId;
        const draft = await ensureWorkingDraft(client, { mainDomainId }, { idempotencyKey: keys.ensure, signal });
        const { data } = await getChange(client, draft.id, signal);
        if (data.id !== draft.id || !verifyWorkingDraftDetail(data, session.member.id, mainDomainId).ok) {
          setProblem({ message: '工作草稿已不可编辑，请重新选择草稿。', refresh: true });
          return;
        }
        id = draft.id;
      } else if (!writable || !target || id !== target.changeId || !writable.isSaveTargetCurrent(target)) {
        setProblem({ message: '草稿已变更，请重新查看差异。', refresh: true });
        return;
      }
      if (signal.aborted || !active.isScopeCurrent(active.scopeKey)) return;
      const local = { ...queryScope, changeId: id, stableId: objectId };
      if (hasLocalObjectDraft(local) || hasLocalObjectMapping(local)) {
        setProblem({ message: '该对象还有未保存的编辑，请先保存或取消编辑。', openDraft: changeId ? undefined : id });
        return;
      }
      const { receipt } = await saveObjectDraft(
        client, id, objectId, {
          restoreRelease: item.record.release,
          currentRelease,
          ...(item.withdrawsDraft ? { withdrawDraft: true } : {}),
        },
        {
          idempotencyKey: keys.restore,
          precondition: draftEtag ? { kind: 'existing-draft', etag: draftEtag } : { kind: 'first-draft' },
          signal,
        },
      );
      if (signal.aborted || !active.isScopeCurrent(active.scopeKey)) return;
      if (receipt.changeId !== id || receipt.id !== objectId) {
        setProblem({ message: '无法核对恢复结果，请重新读取草稿。', refresh: true });
        return;
      }
      void invalidateDefinitionListQueries(queryClient, queryScope, id);
      if (writable && target) {
        writable.applyChangeReceipt({ id, revision: receipt.changeRevision }, target);
        void queryClient.invalidateQueries({
          queryKey: buildDefinitionDetailQueryKey(queryScope, objectId, id, { domainScope: selectedDomainValue }),
        });
      } else {
        openDraft(id);
      }
      onClose(receipt.withdrawn ? 'withdrawn' : 'saved');
    } catch (error) {
      if (signal.aborted) return;
      const failure = error instanceof ApiProblemError ? error.problem : null;
      if (failure?.status === 412 || failure?.status === 409) {
        setProblem({
          message: '草稿或已发布版本有变化。请查看最新内容后重新确认。',
          refresh: true,
          openDraft: !changeId && id ? id : undefined,
        });
      } else {
        setProblem({
          message: failure?.detail || '未能确认恢复结果，请重试。',
          refresh: !!failure?.status && !failure.retryable,
        });
      }
    } finally {
      controller.current = null;
      if (!signal.aborted) setSaving(false);
    }
  };

  const destination = active.change?.title ?? session.domains.find((d) => d.id === document.domainId)?.name;
  const effect = item.withdrawsDraft
    ? `该版本与当前正式内容一致。将从「${destination}」撤回此对象的草稿修改，保留其他改动和发布历史。`
    : draftEtag
    ? `将替换「${destination}」中该对象的草稿，已发布版本不变。`
    : `将写入「${destination}」${changeId ? '' : '的工作草稿'}，已发布版本不变。`;
  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open && !saving) onClose(); }}
      title={item.withdrawsDraft
        ? `撤回「${document.name}」的草稿修改？`
        : `将「${document.name}」恢复到发布版 #${item.record.release}？`}
      description={effect}
      size="lg"
      footer={
        <>
          <Button disabled={saving} onClick={() => onClose()}>取消</Button>
          {problem?.openDraft ? (
            <Button kind="primary" onClick={() => openDraft(problem.openDraft!)}>打开工作草稿</Button>
          ) : problem?.refresh ? (
            <Button kind="primary" onClick={onRefresh}>重新读取</Button>
          ) : (
            <Button kind="primary" loading={saving} onClick={() => void restore()}>
              {item.withdrawsDraft
                ? (saving ? '正在撤回' : '确认撤回草稿修改')
                : (saving ? '正在恢复' : '确认恢复到草稿')}
            </Button>
          )}
        </>
      }
    >
      {problem && <p className={styles.error} role="alert">{problem.message}</p>}
      <ObjectHistoryDiff document={document} fields={item.restoreFields} restoring />
    </Dialog>
  );
}
