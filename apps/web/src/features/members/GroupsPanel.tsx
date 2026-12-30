// 成员组管理面板（管理员）：创建、重命名、删除成员组，以及按整体 memberIds 维护组成员集合。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type FormEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import type {
  Candidate,
  CandidatePage,
  ChangeReceipt,
  GroupMembers,
  GroupPage,
  MemberGroup,
  Rename,
  ReplaceGroupMembers,
} from '../../shared/api/generated';
import { buildQueryKey } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { GSearch, IconMore, IconPlus, IconRefresh } from '../../shared/ui/icons';
import { Input } from '../../shared/ui/Input';
import { Menu } from '../../shared/ui/Menu';
import { useToast } from '../../shared/ui/Toast';
import {
  buildUrlWithQuery,
  fetchAllPages,
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  type UiErrorInfo,
  useIdempotentKey,
  useVersionConflictToast,
} from '../../shared/api/accessApi';
import { ConfirmActionDialog } from './ConfirmActionDialog';
import styles from './MembersCommon.module.css';

interface GroupFormDialogProps {
  open: boolean;
  mode: 'create' | 'rename';
  target: MemberGroup | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}

function GroupFormDialog({
  open,
  mode,
  target,
  onOpenChange,
  onSaved,
}: GroupFormDialogProps): ReactElement {
  const requestClient = useRequestClient();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const writeKey = useIdempotentKey();

  const [name, setName] = useState('');
  const [fieldError, setFieldError] = useState<string | undefined>(undefined);
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    setName(mode === 'rename' && target ? target.name : '');
    setFieldError(undefined);
    setSubmitError(null);
    writeKey.resetKey();
  }, [open, mode, target, writeKey]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const trimmed = name.trim();
    if (!trimmed) {
      setFieldError('请填写成员组名称。');
      return;
    }

    const payload: Rename = { name: trimmed };
    setSubmitting(true);
    setSubmitError(null);
    setFieldError(undefined);

    try {
      if (mode === 'create') {
        const key = writeKey.resolveKey(JSON.stringify({ op: 'group:create', payload }));
        await requestClient.post<ChangeReceipt>('/api/v1/member-groups', payload, {
          idempotencyKey: key,
        });
        writeKey.resetKey();
        show({ title: `已创建成员组“${trimmed}”。`, tone: 'ok' });
      } else if (target) {
        const etag = formatRevisionEtag(target.revision);
        const key = writeKey.resolveKey(
          JSON.stringify({ op: 'group:rename', id: target.id, etag, payload }),
        );
        await requestClient.patch<ChangeReceipt>(
          `/api/v1/member-groups/${encodeURIComponent(target.id)}`,
          payload,
          {
            idempotencyKey: key,
            precondition: { kind: 'existing-resource', etag },
          },
        );
        writeKey.resetKey();
        show({ title: `已将成员组重命名为“${trimmed}”。`, tone: 'ok' });
      }
      onOpenChange(false);
      onSaved();
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        writeKey.resetKey();
        setSubmitError(toUiError(error));
        notifyConflict(conflict, () => {
          onOpenChange(false);
          onSaved();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      const parsed = toUiError(
        error,
        mode === 'create' ? '创建成员组失败，请稍后重试。' : '重命名成员组失败，请稍后重试。',
      );
      setSubmitError(parsed);
      setFieldError(parsed.fieldErrors.name);
    } finally {
      setSubmitting(false);
    }
  }

  const formId = mode === 'create' ? 'create-group-form' : `rename-group-form-${target?.id ?? ''}`;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) {
          onOpenChange(nextOpen);
        }
      }}
      title={mode === 'create' ? '新建成员组' : '重命名成员组'}
      size="sm"
      footer={
        <div className={styles.dialogFooter}>
          <Button kind="secondary" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button kind="primary" type="submit" form={formId} loading={submitting}>
            {mode === 'create' ? '创建' : '保存'}
          </Button>
        </div>
      }
    >
      <form
        id={formId}
        className={styles.formStack}
        onSubmit={(event) => void handleSubmit(event)}
        noValidate
      >
        {submitError && (
          <ErrorNotice
            message={submitError.message}
            requestId={submitError.requestId ?? undefined}
            action={
              submitError.isConflict ? (
                <Button
                  kind="secondary"
                  size="sm"
                  icon={IconRefresh}
                  onClick={() => {
                    onOpenChange(false);
                    onSaved();
                  }}
                >
                  重新载入
                </Button>
              ) : undefined
            }
          />
        )}

        <Input
          name="name"
          label="成员组名称"
          required
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setFieldError(undefined);
          }}
          error={fieldError}
          disabled={submitting}
        />
      </form>
    </Dialog>
  );
}

interface GroupMembersDraft {
  groupId: string;
  memberIds: string[];
}

interface GroupMembersDialogProps {
  group: MemberGroup | null;
  onClose: () => void;
}

/** 组成员维护弹窗：整体提交 memberIds，首次空集合自动携带 If-Match: "r0"。 */
function GroupMembersDialog({ group, onClose }: GroupMembersDialogProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const saveKey = useIdempotentKey();

  const [filterText, setFilterText] = useState('');
  const [draft, setDraft] = useState<GroupMembersDraft | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);

  const membersQueryKey = useMemo(
    () => buildQueryKey('access:group-members', workspace.queryScope, { groupId: group?.id ?? null }),
    [workspace.queryScope, group?.id],
  );

  const groupMembersQuery = useQuery<{ data: GroupMembers; etag: string | null }>({
    queryKey: membersQueryKey,
    enabled: Boolean(group),
    queryFn: async ({ signal }) => {
      const response = await requestClient.get<GroupMembers>(
        `/api/v1/member-groups/${encodeURIComponent(group?.id ?? '')}/members`,
        { signal },
      );
      return {
        data: response.data,
        etag:
          response.data.revision > 0
            ? (response.meta.etag ?? formatRevisionEtag(response.data.revision))
            : null,
      };
    },
  });

  const candidatesQuery = useQuery({
    queryKey: buildQueryKey('access:candidates', workspace.queryScope, { scope: 'group-members' }),
    enabled: Boolean(group),
    queryFn: ({ signal }) =>
      fetchAllPages<Candidate>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/members/candidates', { cursor, pageSize: 100 });
        const response = await requestClient.get<CandidatePage>(url, { signal });
        return response.data;
      }),
  });

  const handleClose = useCallback(() => {
    setFilterText('');
    setDraft(null);
    setSubmitError(null);
    saveKey.resetKey();
    onClose();
  }, [onClose, saveKey]);

  const handleReload = useCallback(async () => {
    saveKey.resetKey();
    setDraft(null);
    setSubmitError(null);
    await groupMembersQuery.refetch();
  }, [groupMembersQuery, saveKey]);

  const candidates = useMemo(() => candidatesQuery.data ?? [], [candidatesQuery.data]);

  const filteredCandidates = useMemo(() => {
    const keyword = filterText.trim().toLowerCase();
    if (!keyword) {
      return candidates;
    }
    return candidates.filter(
      (candidate) =>
        candidate.name.toLowerCase().includes(keyword) ||
        (candidate.email?.toLowerCase().includes(keyword) ?? false),
    );
  }, [candidates, filterText]);

  const activeMemberIds = useMemo<string[]>(() => {
    if (group && draft && draft.groupId === group.id) {
      return draft.memberIds;
    }
    return groupMembersQuery.data?.data.memberIds ?? [];
  }, [draft, group, groupMembersQuery.data?.data.memberIds]);

  const selectedSet = useMemo(() => new Set(activeMemberIds), [activeMemberIds]);

  function toggleMember(memberId: string): void {
    if (!group) {
      return;
    }
    const nextIds = activeMemberIds.includes(memberId)
      ? activeMemberIds.filter((id) => id !== memberId)
      : [...activeMemberIds, memberId];
    setDraft({ groupId: group.id, memberIds: nextIds });
    if (submitError && !submitError.isConflict) {
      setSubmitError(null);
    }
  }

  async function handleSave(): Promise<void> {
    if (
      submitting ||
      !group ||
      !groupMembersQuery.data ||
      Boolean(groupMembersQuery.error) ||
      Boolean(candidatesQuery.error) ||
      !candidatesQuery.isSuccess
    ) {
      return;
    }

    const payload: ReplaceGroupMembers = { memberIds: [...activeMemberIds].sort() };
    const record = groupMembersQuery.data;
    const key = saveKey.resolveKey(
      JSON.stringify({
        op: 'group-members:set',
        groupId: group.id,
        revision: record.data.revision,
        payload,
      }),
    );

    setSubmitting(true);
    setSubmitError(null);

    try {
      await requestClient.put<ChangeReceipt>(
        `/api/v1/member-groups/${encodeURIComponent(group.id)}/members`,
        payload,
        {
          idempotencyKey: key,
          precondition: { kind: 'replace-collection', etag: record.etag },
        },
      );
      saveKey.resetKey();
      setDraft(null);
      await queryClient.invalidateQueries({ queryKey: membersQueryKey });
      show({ title: `已保存“${group.name}”的组成员。`, tone: 'ok' });
      onClose();
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        saveKey.resetKey();
        setSubmitError(toUiError(error));
        notifyConflict(conflict, () => {
          void handleReload();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      setSubmitError(toUiError(error, '保存组成员失败，请稍后重试。'));
    } finally {
      setSubmitting(false);
    }
  }

  const loading = groupMembersQuery.isPending || candidatesQuery.isPending;
  const loadError = groupMembersQuery.error ?? candidatesQuery.error;

  return (
    <Dialog
      open={Boolean(group)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          handleClose();
        }
      }}
      title={group ? `维护“${group.name}”的成员` : '维护组成员'}
      size="md"
      footer={
        <div className={styles.dialogFooter}>
          <Button kind="secondary" disabled={submitting} onClick={handleClose}>
            取消
          </Button>
          <Button
            kind="primary"
            loading={submitting}
            disabled={
              loading ||
              Boolean(loadError) ||
              !groupMembersQuery.data ||
              !candidatesQuery.isSuccess
            }
            onClick={() => void handleSave()}
          >
            保存组成员
          </Button>
        </div>
      }
    >
      <div className={styles.formStack}>
        {submitError && (
          <ErrorNotice
            message={submitError.message}
            requestId={submitError.requestId ?? undefined}
            action={
              submitError.isConflict ? (
                <Button
                  kind="secondary"
                  size="sm"
                  icon={IconRefresh}
                  onClick={() => void handleReload()}
                >
                  重新载入
                </Button>
              ) : undefined
            }
          />
        )}

        {loading ? (
          <div role="status" className={styles.loadingText}>
            正在加载组成员与候选列表…
          </div>
        ) : loadError && !shouldIgnoreReadError(loadError) ? (
          <ErrorNotice
            message={toUiError(loadError, '无法读取组成员数据。').message}
            requestId={toUiError(loadError).requestId ?? undefined}
            action={
              <Button kind="secondary" size="sm" icon={IconRefresh} onClick={() => void handleReload()}>
                重试
              </Button>
            }
          />
        ) : candidates.length === 0 ? (
          <EmptyState message="当前没有可加入成员组的在用成员。" />
        ) : (
          <>
            <Input
              size="sm"
              leadingIcon={GSearch}
              aria-label="筛选在用成员"
              placeholder="按姓名或邮箱筛选"
              value={filterText}
              onChange={(event) => setFilterText(event.target.value)}
              disabled={submitting}
            />

            <div className={styles.checklistToolbar}>
              <span className={styles.checklistMeta}>
                已选 {activeMemberIds.length} 人
              </span>
              <div className={styles.checklistActions}>
                <Button
                  kind="ghost"
                  size="sm"
                  disabled={submitting || activeMemberIds.length === 0}
                  onClick={() => {
                    if (group) {
                      setDraft({ groupId: group.id, memberIds: [] });
                    }
                  }}
                >
                  清空
                </Button>
              </div>
            </div>

            {filteredCandidates.length === 0 ? (
              <EmptyState message="没有匹配的在用成员。" />
            ) : (
              <div className={styles.checklist} role="group" aria-label="成员组勾选列表">
                {filteredCandidates.map((candidate) => (
                  <label key={candidate.id} className={styles.checklistRow}>
                    <input
                      type="checkbox"
                      className={styles.checkbox}
                      checked={selectedSet.has(candidate.id)}
                      disabled={submitting}
                      onChange={() => toggleMember(candidate.id)}
                    />
                    <span className={styles.checklistText}>
                      <span className={styles.primaryText}>{candidate.name}</span>
                      {candidate.email && (
                        <span className={styles.secondaryText}>{candidate.email}</span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

/** 渲染成员组列表与新建、改名、删组、维护组成员操作。 */
export function GroupsPanel(): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const deleteKey = useIdempotentKey();

  const [createOpen, setCreateOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<MemberGroup | null>(null);
  const [membersTarget, setMembersTarget] = useState<MemberGroup | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MemberGroup | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<UiErrorInfo | null>(null);

  const listQueryKey = useMemo(
    () => buildQueryKey('access:groups', workspace.queryScope),
    [workspace.queryScope],
  );

  const groupsQuery = useQuery({
    queryKey: listQueryKey,
    queryFn: ({ signal }) =>
      fetchAllPages<MemberGroup>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/member-groups', { cursor, pageSize: 100 });
        const response = await requestClient.get<GroupPage>(url, { signal });
        return response.data;
      }),
  });

  const groups = useMemo(() => groupsQuery.data ?? [], [groupsQuery.data]);

  const refreshGroups = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: listQueryKey });
  }, [listQueryKey, queryClient]);

  async function handleConfirmDelete(): Promise<void> {
    if (!deleteTarget || deleting) {
      return;
    }
    const etag = formatRevisionEtag(deleteTarget.revision);
    const key = deleteKey.resolveKey(
      JSON.stringify({ op: 'group:delete', id: deleteTarget.id, etag }),
    );

    setDeleting(true);
    setDeleteError(null);

    try {
      await requestClient.delete<ChangeReceipt>(
        `/api/v1/member-groups/${encodeURIComponent(deleteTarget.id)}`,
        {
          idempotencyKey: key,
          precondition: { kind: 'existing-resource', etag },
        },
      );
      deleteKey.resetKey();
      const removedName = deleteTarget.name;
      setDeleteTarget(null);
      show({ title: `已删除成员组“${removedName}”。`, tone: 'ok' });
      await refreshGroups();
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        deleteKey.resetKey();
        setDeleteError(toUiError(error));
        notifyConflict(conflict, () => {
          setDeleteTarget(null);
          void refreshGroups();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      setDeleteError(toUiError(error, '删除成员组失败，请稍后重试。'));
    } finally {
      setDeleting(false);
    }
  }

  const isEmpty = !groupsQuery.isPending && !groupsQuery.error && groups.length === 0;

  return (
    <section className={styles.section} aria-label="成员组管理">
      <div className={styles.toolbarEnd}>
        <Button
          kind="secondary"
          size="sm"
          icon={IconRefresh}
          loading={groupsQuery.isFetching && !groupsQuery.isPending}
          onClick={() => void refreshGroups()}
        >
          刷新
        </Button>
        {!isEmpty && (
          <Button kind="primary" size="sm" icon={IconPlus} onClick={() => setCreateOpen(true)}>
            新建成员组
          </Button>
        )}
      </div>

      {groupsQuery.isPending ? (
        <div role="status" className={styles.loadingText}>
          正在加载成员组…
        </div>
      ) : groupsQuery.error && !shouldIgnoreReadError(groupsQuery.error) ? (
        <ErrorNotice
          message={toUiError(groupsQuery.error, '无法读取成员组列表，请稍后重试。').message}
          requestId={toUiError(groupsQuery.error).requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={() => void refreshGroups()}>
              重试
            </Button>
          }
        />
      ) : groups.length === 0 ? (
        <EmptyState
          message="尚未创建成员组。"
          action={
            <Button kind="primary" size="sm" icon={IconPlus} onClick={() => setCreateOpen(true)}>
              新建成员组
            </Button>
          }
        />
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>成员组</th>
                <th className={styles.alignRight}>操作</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((group) => (
                <tr key={group.id} data-group-id={group.id}>
                  <td>
                    <span className={styles.primaryText}>{group.name}</span>
                  </td>
                  <td className={styles.alignRight}>
                    <div className={styles.rowActions}>
                      <Button
                        kind="secondary"
                        size="sm"
                        onClick={() => setMembersTarget(group)}
                      >
                        组成员
                      </Button>
                      <Menu
                        align="end"
                        items={[
                          {
                            id: 'rename',
                            label: '重命名',
                            onSelect: () => setRenameTarget(group),
                          },
                          { kind: 'separator', id: 'sep-delete' },
                          {
                            id: 'delete',
                            label: '删除成员组',
                            danger: true,
                            onSelect: () => {
                              setDeleteError(null);
                              setDeleteTarget(group);
                            },
                          },
                        ]}
                        trigger={
                          <Button
                            kind="ghost"
                            size="sm"
                            icon={IconMore}
                            aria-label={`${group.name} 更多操作`}
                          />
                        }
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <GroupFormDialog
        open={createOpen}
        mode="create"
        target={null}
        onOpenChange={setCreateOpen}
        onSaved={() => {
          void refreshGroups();
        }}
      />

      <GroupFormDialog
        open={Boolean(renameTarget)}
        mode="rename"
        target={renameTarget}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setRenameTarget(null);
          }
        }}
        onSaved={() => {
          void refreshGroups();
        }}
      />

      <GroupMembersDialog
        group={membersTarget}
        onClose={() => setMembersTarget(null)}
      />

      <ConfirmActionDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        title="确认删除成员组"
        description={
          deleteTarget
            ? `确定要删除成员组“${deleteTarget.name}”吗？若仍有敏感属性引用该成员组，请先调整对应放行配置。`
            : ''
        }
        confirmLabel="确认删除"
        confirmKind="danger"
        loading={deleting}
        error={deleteError}
        onReload={() => {
          setDeleteTarget(null);
          void refreshGroups();
        }}
        onConfirm={() => {
          void handleConfirmDelete();
        }}
      />
    </section>
  );
}
