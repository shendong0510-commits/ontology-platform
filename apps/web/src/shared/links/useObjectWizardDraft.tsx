import { useQuery } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkingDraft } from '../../app/useWorkingDraft';
import { useActiveChange, useWorkspace } from '../../app/WorkspaceContext';
import {
  buildChangesListQueryKey,
  canOpenChangeInDomain,
  type ChangeSet,
  getChange,
  isChangeWritableByMember,
  listChanges,
  resolveDomainName,
  verifyWorkingDraftDetail,
} from '../api/changes';
import { canEditDefinitionsForDomainId } from '../api/definitions';
import { Button, Select } from '../ui';

/** 未选改动单时先读正式版，浏览与取消均不创建工作草稿。 */
export function useObjectWizardDraft(domainId: string, enabled: boolean) {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const active = useActiveChange();
  const workspace = useWorkspace();
  const { resolveWorkingDraft, isPending, error, clearError } = useWorkingDraft();
  const confirmed = useRef<ChangeSet | null>(null);
  const [picked, setPicked] = useState<ChangeSet | null>(null);
  const [openedDomain, setOpenedDomain] = useState<string | null>(null);
  const domain = session.domains.find((item) => item.id === domainId);
  const preview = enabled && active.status === 'none' && !active.requestedChangeId;
  const canStart = Boolean(preview && domain && canOpenChangeInDomain(domain) &&
    canEditDefinitionsForDomainId(session, domainId));
  const selected = preview ? picked : null;
  const changeId = active.status === 'ready' ? active.id : selected?.id ?? null;
  const memberId = session.member.id;
  const filters = { mine: true, mainDomainId: openedDomain ?? domainId, status: 'draft' as const };
  const drafts = useQuery({
    queryKey: buildChangesListQueryKey(workspace.queryScope, filters),
    queryFn: ({ signal }) => listChanges(requestClient, filters, signal),
    enabled: canStart,
    refetchOnWindowFocus: 'always',
  });
  const available = (drafts.data?.items ?? []).filter(
    (change) => change.itemCount !== 0 &&
      verifyWorkingDraftDetail(change, memberId, filters.mainDomainId).ok,
  );

  const describe = (change: ChangeSet) =>
    change.title + ' · ' + resolveDomainName(session.domains, change.mainDomainId);
  const current = active.status === 'ready' ? active.change : selected;
  const title = current ? describe(current) : '我的工作草稿';
  const ensureDraft = useCallback(async (pendingId?: string): Promise<string | null> => {
    if (!canStart || !active.isScopeCurrent(active.scopeKey)) return null;
    const target = selected ?? confirmed.current;
    // 回执未确认时只重读原单，禁止按当前分组另开一张重放。
    const expectedId = pendingId ?? target?.id;
    if (expectedId) {
      const { data } = await getChange(requestClient, expectedId);
      if (!active.isScopeCurrent(active.scopeKey)) return null;
      if (data.id !== expectedId || !isChangeWritableByMember(data, memberId) ||
          (target && (data.id !== target.id || data.mainDomainId !== target.mainDomainId))) {
        throw new Error('所选草稿已不可编辑，请重新选择改动单。');
      }
      return data.id;
    }
    const result = await resolveWorkingDraft(domainId);
    if (result.status === 'error') throw new Error(result.error.message);
    if (result.status !== 'ready') return null;
    confirmed.current = result.change;
    return result.change.id;
  }, [active, canStart, domainId, memberId, requestClient, resolveWorkingDraft, selected]);

  // 对象编辑在独立标签页进行。只有用户明确选单，才切换原向导读取的对象版本。
  const choices = selected && !available.some((item) => item.id === selected.id)
    ? [selected, ...available] : available;
  const picker = canStart && choices.length > 0 ? (
    <Select
      label="我的草稿"
      value={selected?.id ?? null}
      placeholder="查看草稿里的对象类型"
      disabled={isPending}
      options={[
        ...(selected ? [{ value: '__published__', label: '返回正式版对象' }] : []),
        ...choices.map((change) => ({ value: change.id, label: describe(change) })),
      ]}
      onValueChange={(value) => {
        if (!value || value === selected?.id) return;
        clearError();
        setPicked(available.find((item) => item.id === value) ?? null);
      }}
    />
  ) : null;

  // 抽样服务必须指定草稿。用户明确请求时才开单，并显示其实际归属。
  async function prepareSample(): Promise<void> {
    if (!canStart || changeId || isPending) return;
    const result = await resolveWorkingDraft(domainId);
    if (result.status === 'ready') setPicked(result.change);
  }

  function objectShortcut(label: string, targetDomain = domainId, id?: string) {
    if (!canEditDefinitionsForDomainId(session, targetDomain)) return null;
    const group = session.domains.find((item) => item.id === targetDomain);
    if (!changeId && (!canStart || !group || !canOpenChangeInDomain(group))) return null;
    const params = new URLSearchParams({ domain: targetDomain });
    if (changeId) params.set('change', changeId);
    if (id) {
      params.set('select', id);
      params.set('edit', 'keys');
    } else {
      params.set('create', 'manual');
    }
    return (
      <Button
        size="sm"
        kind="secondary"
        onClick={() => {
          if (!changeId) setOpenedDomain(targetDomain);
          window.open('/object-types?' + params.toString(), '_blank', 'noopener,noreferrer');
        }}
      >
        {label}
      </Button>
    );
  }

  return {
    canStart, selected, title, ensureDraft, objectShortcut, picker,
    prepareSample, preparing: isPending, error,
  };
}
