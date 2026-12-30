// 分组成员管理面板：供分组负责人或管理员在指定分组内查看成员、从候选加人、直接改角色与经菜单确认移出分组。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type FormEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import type {
  AssignRole,
  Candidate,
  CandidatePage,
  ChangeReceipt,
  DomainMember,
  DomainMemberPage,
} from '../../shared/api/generated';
import { buildQueryKey } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { GSearch, IconMore, IconPlus, IconRefresh } from '../../shared/ui/icons';
import { Input } from '../../shared/ui/Input';
import { Menu } from '../../shared/ui/Menu';
import { Select, type SelectOption } from '../../shared/ui/Select';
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

export interface DomainMembersPanelProps {
  domainId: string;
  domainName: string;
  canManage: boolean;
  hideHeaderTitle?: boolean;
}

function domainRoleOptions(isPublic: boolean): readonly SelectOption<AssignRole['role']>[] {
  return [
    {
      value: 'modeler', label: '建模者',
      description: isPublic ? '可编辑公共模型' : '可编辑本组模型，直接引用公共模型',
    },
    {
      value: 'reference', label: '模型引用者',
      description: isPublic ? '业务分组的建模者和负责人已可引用' : '可引用本组已发布的模型，不能修改',
    },
    { value: 'reader', label: '业务人员' },
  ];
}

const ROLE_OPTIONS = domainRoleOptions(false);
const PUBLIC_ROLE_OPTIONS = domainRoleOptions(true);

function useRoleOptions(domainId: string): typeof ROLE_OPTIONS {
  const session = useAuthenticatedSession();
  return session.domains.find((domain) => domain.id === domainId)?.isPublic
    ? PUBLIC_ROLE_OPTIONS
    : ROLE_OPTIONS;
}

function roleLabel(role: AssignRole['role']): string {
  return ROLE_OPTIONS.find((option) => option.value === role)?.label ?? role;
}

function formatPersonLabel(person: { name: string; email: string | null }): string {
  return person.email ? `${person.name}（${person.email}）` : person.name;
}

interface AddDomainMemberDialogProps {
  open: boolean;
  domainId: string;
  domainName: string;
  existingMemberIds: ReadonlySet<string>;
  onOpenChange: (open: boolean) => void;
  onAdded: () => void;
}

/** 从候选在用成员中选人加入当前分组（新加携带 If-None-Match: *），提交前明确展示成员、角色与所在分组。 */
function AddDomainMemberDialog({
  open,
  domainId,
  domainName,
  existingMemberIds,
  onOpenChange,
  onAdded,
}: AddDomainMemberDialogProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const addKey = useIdempotentKey();
  const roleOptions = useRoleOptions(domainId);

  const [candidateSearch, setCandidateSearch] = useState('');
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null);
  const [selectedRole, setSelectedRole] = useState<AssignRole['role']>('reader');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const [fieldError, setFieldError] = useState<string | undefined>(undefined);

  const trimmedSearch = candidateSearch.trim();

  const candidatesQuery = useQuery({
    queryKey: buildQueryKey('access:candidates', workspace.queryScope, {
      scope: 'domain-add',
      q: trimmedSearch,
    }),
    enabled: open,
    queryFn: ({ signal }) =>
      fetchAllPages<Candidate>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/members/candidates', {
          q: trimmedSearch || undefined,
          cursor,
          pageSize: 100,
        });
        const response = await requestClient.get<CandidatePage>(url, { signal });
        return response.data;
      }),
  });

  const candidates = useMemo(() => candidatesQuery.data ?? [], [candidatesQuery.data]);

  const candidateOptions = useMemo<SelectOption<string>[]>(
    () =>
      candidates.map((candidate) => {
        const alreadyInDomain = existingMemberIds.has(candidate.id);
        return {
          value: candidate.id,
          label: alreadyInDomain ? `${candidate.name}（已在当前分组）` : candidate.name,
          description: candidate.email ?? undefined,
          disabled: alreadyInDomain,
        };
      }),
    [candidates, existingMemberIds],
  );

  const selectedCandidate = useMemo(
    () => candidates.find((candidate) => candidate.id === selectedMemberId) ?? null,
    [candidates, selectedMemberId],
  );

  const availableCount = useMemo(
    () => candidateOptions.filter((item) => !item.disabled).length,
    [candidateOptions],
  );

  function resetDialog(): void {
    setCandidateSearch('');
    setSelectedMemberId(null);
    setSelectedRole('reader');
    setSubmitError(null);
    setFieldError(undefined);
    addKey.resetKey();
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }
    if (!selectedMemberId) {
      setFieldError('请选择要加入的成员。');
      return;
    }

    const payload: AssignRole = { role: selectedRole };
    const key = addKey.resolveKey(
      JSON.stringify({ op: 'domain-member:add', domainId, memberId: selectedMemberId, payload }),
    );

    setSubmitting(true);
    setSubmitError(null);
    setFieldError(undefined);

    try {
      await requestClient.put<ChangeReceipt>(
        `/api/v1/domains/${encodeURIComponent(domainId)}/members/${encodeURIComponent(selectedMemberId)}`,
        payload,
        {
          idempotencyKey: key,
          precondition: { kind: 'create-domain-member' },
        },
      );
      addKey.resetKey();
      show({
        title: selectedCandidate
          ? `已将 ${selectedCandidate.name} 以“${roleLabel(selectedRole)}”加入“${domainName}”。`
          : '已添加组内成员。',
        tone: 'ok',
      });
      resetDialog();
      onOpenChange(false);
      onAdded();
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        addKey.resetKey();
        setSubmitError(toUiError(error));
        notifyConflict(conflict, () => {
          onAdded();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      setSubmitError(toUiError(error, '添加组内成员失败，请稍后重试。'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) {
          if (!nextOpen) {
            resetDialog();
          }
          onOpenChange(nextOpen);
        }
      }}
      title={`添加组内成员 · ${domainName}`}
      size="sm"
      footer={
        <div className={styles.dialogFooter}>
          <Button
            kind="secondary"
            disabled={submitting}
            onClick={() => {
              resetDialog();
              onOpenChange(false);
            }}
          >
            取消
          </Button>
          <Button
            kind="primary"
            type="submit"
            form={`add-domain-member-form-${domainId}`}
            loading={submitting}
            disabled={candidatesQuery.isPending || availableCount === 0}
          >
            确认添加
          </Button>
        </div>
      }
    >
      <form
        id={`add-domain-member-form-${domainId}`}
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
                    onAdded();
                    void candidatesQuery.refetch();
                  }}
                >
                  重新载入
                </Button>
              ) : undefined
            }
          />
        )}

        <Input
          size="sm"
          leadingIcon={GSearch}
          label="筛选候选成员"
          placeholder="按姓名或邮箱筛选"
          value={candidateSearch}
          onChange={(event) => {
            setCandidateSearch(event.target.value);
            setSelectedMemberId(null);
          }}
          disabled={submitting}
        />

        {candidatesQuery.isPending ? (
          <div role="status" className={styles.loadingText}>
            正在加载候选成员…
          </div>
        ) : candidatesQuery.error && !shouldIgnoreReadError(candidatesQuery.error) ? (
          <ErrorNotice
            message={toUiError(candidatesQuery.error, '无法读取候选成员列表。').message}
            requestId={toUiError(candidatesQuery.error).requestId ?? undefined}
            action={
              <Button
                kind="secondary"
                size="sm"
                icon={IconRefresh}
                onClick={() => void candidatesQuery.refetch()}
              >
                重试
              </Button>
            }
          />
        ) : availableCount === 0 ? (
          <EmptyState
            message={
              trimmedSearch
                ? '没有符合条件的可添加候选成员。'
                : '当前没有可新加入该分组的在用成员。'
            }
          />
        ) : (
          <div className={styles.fieldGroup}>
            <Select
              label="选择成员"
              placeholder="请选择成员"
              options={candidateOptions}
              value={selectedMemberId}
              onValueChange={(nextValue) => {
                setSelectedMemberId(nextValue);
                setFieldError(undefined);
              }}
              error={fieldError}
              disabled={submitting}
            />
            {selectedCandidate?.email && (
              <span className={styles.fieldMeta}>{selectedCandidate.email}</span>
            )}
          </div>
        )}

        <Select
          label="组内角色"
          options={roleOptions}
          value={selectedRole}
          onValueChange={(nextRole) => {
            if (nextRole) {
              setSelectedRole(nextRole);
            }
          }}
          disabled={submitting}
        />
      </form>
    </Dialog>
  );
}

/** 渲染单个分组的成员列表，支持添加候选成员、直接修改角色与经菜单确认移出分组。 */
export function DomainMembersPanel({
  domainId,
  domainName,
  canManage,
  hideHeaderTitle = false,
}: DomainMembersPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const roleChangeKey = useIdempotentKey();
  const removeKey = useIdempotentKey();
  const roleOptions = useRoleOptions(domainId);

  const [addOpen, setAddOpen] = useState(false);
  const [busyMemberId, setBusyMemberId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<UiErrorInfo | null>(null);
  const [removeTarget, setRemoveTarget] = useState<DomainMember | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<UiErrorInfo | null>(null);

  // 分组切换时立即清理旧分组弹窗与操作错误，避免跨组误提交
  useEffect(() => {
    setAddOpen(false);
    setRemoveTarget(null);
    setActionError(null);
    setRemoveError(null);
    roleChangeKey.resetKey();
    removeKey.resetKey();
  }, [domainId, removeKey, roleChangeKey]);

  const listQueryKey = useMemo(
    () => buildQueryKey('access:domain-members', workspace.queryScope, { domainId }),
    [workspace.queryScope, domainId],
  );

  const domainMembersQuery = useQuery({
    queryKey: listQueryKey,
    queryFn: ({ signal }) =>
      fetchAllPages<DomainMember>(async (cursor) => {
        const url = buildUrlWithQuery(`/api/v1/domains/${encodeURIComponent(domainId)}/members`, {
          cursor,
          pageSize: 100,
        });
        const response = await requestClient.get<DomainMemberPage>(url, { signal });
        return response.data;
      }),
  });

  const members = useMemo(() => domainMembersQuery.data ?? [], [domainMembersQuery.data]);
  const existingMemberIds = useMemo(() => new Set(members.map((item) => item.id)), [members]);

  const refreshList = useCallback(async () => {
    setActionError(null);
    await queryClient.invalidateQueries({ queryKey: listQueryKey });
  }, [listQueryKey, queryClient]);

  async function handleRoleChange(member: DomainMember, nextRole: AssignRole['role']): Promise<void> {
    if (nextRole === member.role || busyMemberId || removing) {
      return;
    }
    const etag = formatRevisionEtag(member.revision);
    const payload: AssignRole = { role: nextRole };
    const key = roleChangeKey.resolveKey(
      JSON.stringify({ op: 'domain-member:role', domainId, memberId: member.id, etag, payload }),
    );

    setBusyMemberId(member.id);
    setActionError(null);

    try {
      await requestClient.put<ChangeReceipt>(
        `/api/v1/domains/${encodeURIComponent(domainId)}/members/${encodeURIComponent(member.id)}`,
        payload,
        {
          idempotencyKey: key,
          precondition: { kind: 'existing-resource', etag },
        },
      );
      roleChangeKey.resetKey();
      show({
        title: `已将 ${member.name} 在“${domainName}”的角色更新为${roleLabel(nextRole)}。`,
        tone: 'ok',
      });
      await refreshList();
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        roleChangeKey.resetKey();
        setActionError(toUiError(error));
        notifyConflict(conflict, () => {
          void refreshList();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      setActionError(toUiError(error, '修改组内角色失败，请稍后重试。'));
    } finally {
      setBusyMemberId(null);
    }
  }

  async function handleConfirmRemove(): Promise<void> {
    if (!removeTarget || removing) {
      return;
    }
    const etag = formatRevisionEtag(removeTarget.revision);
    const key = removeKey.resolveKey(
      JSON.stringify({ op: 'domain-member:remove', domainId, memberId: removeTarget.id, etag }),
    );

    setRemoving(true);
    setRemoveError(null);

    try {
      await requestClient.delete<ChangeReceipt>(
        `/api/v1/domains/${encodeURIComponent(domainId)}/members/${encodeURIComponent(removeTarget.id)}`,
        {
          idempotencyKey: key,
          precondition: { kind: 'existing-resource', etag },
        },
      );
      removeKey.resetKey();
      const removedName = removeTarget.name;
      setRemoveTarget(null);
      show({ title: `已将 ${removedName} 移出“${domainName}”。`, tone: 'ok' });
      await refreshList();
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        removeKey.resetKey();
        setRemoveError(toUiError(error));
        notifyConflict(conflict, () => {
          setRemoveTarget(null);
          void refreshList();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      setRemoveError(toUiError(error, '移出组内成员失败，请稍后重试。'));
    } finally {
      setRemoving(false);
    }
  }

  const isEmpty = !domainMembersQuery.isPending && !domainMembersQuery.error && members.length === 0;

  const toolbarActions = (
    <>
      <Button
        kind="secondary"
        size="sm"
        icon={IconRefresh}
        loading={domainMembersQuery.isFetching && !domainMembersQuery.isPending}
        onClick={() => void refreshList()}
      >
        刷新
      </Button>
      {canManage && !isEmpty && (
        <Button kind="primary" size="sm" icon={IconPlus} onClick={() => setAddOpen(true)}>
          添加成员
        </Button>
      )}
    </>
  );

  return (
    <section className={styles.section} aria-label={`${domainName}组内成员`}>
      {hideHeaderTitle ? (
        <div className={styles.toolbarEnd}>{toolbarActions}</div>
      ) : (
        <div className={styles.sectionHeader}>
          <h2 className={styles.sectionTitle}>{domainName} · 组内成员</h2>
          <div className={styles.toolbarRight}>{toolbarActions}</div>
        </div>
      )}

      {actionError && (
        <ErrorNotice
          message={actionError.message}
          requestId={actionError.requestId ?? undefined}
          action={
            actionError.isConflict ? (
              <Button
                kind="secondary"
                size="sm"
                icon={IconRefresh}
                onClick={() => void refreshList()}
              >
                重新载入
              </Button>
            ) : undefined
          }
        />
      )}

      {domainMembersQuery.isPending ? (
        <div role="status" className={styles.loadingText}>
          正在加载组内成员…
        </div>
      ) : domainMembersQuery.error && !shouldIgnoreReadError(domainMembersQuery.error) ? (
        <ErrorNotice
          message={toUiError(domainMembersQuery.error, '无法读取组内成员列表。').message}
          requestId={toUiError(domainMembersQuery.error).requestId ?? undefined}
          action={
            <Button
              kind="secondary"
              size="sm"
              icon={IconRefresh}
              onClick={() => void refreshList()}
            >
              重试
            </Button>
          }
        />
      ) : members.length === 0 ? (
        <EmptyState
          message="当前分组尚未添加成员。"
          action={
            canManage ? (
              <Button kind="primary" size="sm" icon={IconPlus} onClick={() => setAddOpen(true)}>
                添加成员
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>成员</th>
                <th>组内角色</th>
                <th className={styles.alignRight}>操作</th>
              </tr>
            </thead>
            <tbody>
              {members.map((member) => {
                const isRowBusy = busyMemberId === member.id;
                return (
                  <tr key={member.id} data-domain-member-id={member.id}>
                    <td>
                      <div className={styles.primaryCell}>
                        <span className={styles.primaryText}>{member.name}</span>
                        {member.email && <span className={styles.secondaryText}>{member.email}</span>}
                      </div>
                    </td>
                    <td>
                      {canManage ? (
                        <div className={styles.inlineSelect}>
                          <Select
                            size="sm"
                            aria-label={`${member.name} 在 ${domainName} 的组内角色`}
                            options={roleOptions}
                            value={member.role}
                            disabled={isRowBusy || Boolean(busyMemberId)}
                            onValueChange={(nextRole) => {
                              if (nextRole) {
                                void handleRoleChange(member, nextRole);
                              }
                            }}
                          />
                        </div>
                      ) : (
                        <span className={styles.badge}>{roleLabel(member.role)}</span>
                      )}
                    </td>
                    <td className={styles.alignRight}>
                      {canManage && (
                        <div className={styles.rowActions}>
                          <Menu
                            align="end"
                            items={[
                              {
                                id: 'remove',
                                label: '移出分组',
                                danger: true,
                                onSelect: () => {
                                  setRemoveError(null);
                                  setRemoveTarget(member);
                                },
                              },
                            ]}
                            trigger={
                              <Button
                                kind="ghost"
                                size="sm"
                                icon={IconMore}
                                aria-label={`${member.name} 更多操作`}
                                disabled={Boolean(busyMemberId)}
                              />
                            }
                          />
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {canManage && (
        <AddDomainMemberDialog
          open={addOpen}
          domainId={domainId}
          domainName={domainName}
          existingMemberIds={existingMemberIds}
          onOpenChange={setAddOpen}
          onAdded={() => {
            void refreshList();
          }}
        />
      )}

      <ConfirmActionDialog
        open={Boolean(removeTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setRemoveTarget(null);
            setRemoveError(null);
          }
        }}
        title="确认移出分组"
        description={
          removeTarget
            ? `确定将 ${formatPersonLabel(removeTarget)}（${roleLabel(removeTarget.role)}）移出分组“${domainName}”吗？移出后保留平台账号。`
            : ''
        }
        confirmLabel="移出分组"
        confirmKind="danger"
        loading={removing}
        error={removeError}
        onReload={() => {
          setRemoveTarget(null);
          void refreshList();
        }}
        onConfirm={() => {
          void handleConfirmRemove();
        }}
      />
    </section>
  );
}
