// 平台成员管理面板（管理员）：按 URL status 同步列表，首批拉取 50 人并按需加载更多，搜索短防抖且输入法合成期间不发请求。
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  memo,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'react-router';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionController,
} from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import {
  buildUrlWithQuery,
  formatDateTime,
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  type UiErrorInfo,
  useIdempotentKey,
  useVersionConflictToast,
} from '../../shared/api/accessApi';
import type {
  AdminChange,
  BindIdentity,
  ChangeReceipt,
  CreateMember,
  Member,
  MemberIdentity,
  MemberPage,
} from '../../shared/api/generated';
import { buildQueryKey, type QueryKeyScope } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { cx } from '../../shared/ui/cx';
import { Dialog } from '../../shared/ui/Dialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { GSearch, IconMore, IconPlus, IconRefresh } from '../../shared/ui/icons';
import { Input } from '../../shared/ui/Input';
import { Menu, type MenuEntry } from '../../shared/ui/Menu';
import { StatusDot } from '../../shared/ui/StatusDot';
import { useToast } from '../../shared/ui/Toast';
import { ConfirmActionDialog } from './ConfirmActionDialog';
import styles from './MembersCommon.module.css';

export type MemberStatusFilter = 'active' | 'pending' | 'disabled';

interface PendingConfirmAction {
  kind: 'disable' | 'grant-admin' | 'revoke-admin';
  member: Member;
}

const MEMBERS_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 150;

const STATUS_OPTIONS: ReadonlyArray<{ value: MemberStatusFilter; label: string }> = [
  { value: 'active', label: '在用' },
  { value: 'pending', label: '待加入' },
  { value: 'disabled', label: '已停用' },
];

function parseMemberStatus(raw: string | null): MemberStatusFilter {
  if (raw === 'pending' || raw === 'disabled') {
    return raw;
  }
  return 'active';
}

function formatMemberLabel(member: Pick<Member, 'name' | 'email'>): string {
  return member.email ? `${member.name}（${member.email}）` : member.name;
}

function renderMemberStatus(status: Member['status']): ReactElement {
  if (status === 'active') {
    return <StatusDot tone="ok" label="在用" />;
  }
  if (status === 'pending') {
    return <StatusDot tone="warn" label="待加入" />;
  }
  return <StatusDot tone="idle" label="已停用" />;
}

/** 将多页响应按成员 id 去重合并，保持服务端返回顺序。 */
function flattenUniqueMembers(pages: readonly MemberPage[] | undefined): Member[] {
  if (!pages || pages.length === 0) {
    return [];
  }
  const result: Member[] = [];
  const seenIds = new Set<string>();
  for (const page of pages) {
    for (const member of page.items) {
      if (!seenIds.has(member.id)) {
        seenIds.add(member.id);
        result.push(member);
      }
    }
  }
  return result;
}

/** 将完整 queryScope 稳定序列化为 React key，切换上下文时在渲染期整体重置状态。 */
function serializeQueryScope(scope: QueryKeyScope): string {
  return JSON.stringify([
    scope.memberId,
    scope.authzGeneration,
    scope.domainId,
    scope.release,
    scope.changeSetId,
  ]);
}

interface MemberSearchInputProps {
  resetNonce: number;
  onCommit: (trimmedQuery: string) => void;
  onPendingChange: (pending: boolean) => void;
}

/** 独立搜索输入框：本地即时回显并合并快速输入（150ms 防抖），输入法合成期间不触发查询，待防抖状态仅在边界切换时通知父层。 */
const MemberSearchInput = memo(function MemberSearchInput({
  resetNonce,
  onCommit,
  onPendingChange,
}: MemberSearchInputProps): ReactElement {
  const [value, setValue] = useState('');
  const isComposingRef = useRef(false);
  const timerRef = useRef<number | null>(null);
  const lastCommittedRef = useRef('');
  const pendingRef = useRef(false);
  const onCommitRef = useRef(onCommit);
  const onPendingChangeRef = useRef(onPendingChange);
  const prevResetNonceRef = useRef(resetNonce);

  useEffect(() => {
    onCommitRef.current = onCommit;
  }, [onCommit]);

  useEffect(() => {
    onPendingChangeRef.current = onPendingChange;
  }, [onPendingChange]);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const setPending = useCallback((nextPending: boolean) => {
    if (pendingRef.current === nextPending) {
      return;
    }
    pendingRef.current = nextPending;
    onPendingChangeRef.current(nextPending);
  }, []);

  const commitNow = useCallback(
    (raw: string) => {
      clearTimer();
      const trimmed = raw.trim();
      setPending(false);
      if (trimmed === lastCommittedRef.current) {
        return;
      }
      lastCommittedRef.current = trimmed;
      onCommitRef.current(trimmed);
    },
    [clearTimer, setPending],
  );

  useEffect(() => clearTimer, [clearTimer]);

  useEffect(() => {
    if (prevResetNonceRef.current === resetNonce) {
      return;
    }
    prevResetNonceRef.current = resetNonce;
    clearTimer();
    isComposingRef.current = false;
    lastCommittedRef.current = '';
    pendingRef.current = false;
    setValue('');
  }, [clearTimer, resetNonce]);

  function handleChange(nextRaw: string): void {
    setValue(nextRaw);
    if (isComposingRef.current) {
      setPending(nextRaw.trim() !== lastCommittedRef.current);
      return;
    }
    clearTimer();
    const nextTrimmed = nextRaw.trim();
    if (nextTrimmed === '') {
      commitNow('');
      return;
    }
    if (nextTrimmed === lastCommittedRef.current) {
      setPending(false);
      return;
    }
    setPending(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      commitNow(nextRaw);
    }, SEARCH_DEBOUNCE_MS);
  }

  function handleCompositionStart(): void {
    isComposingRef.current = true;
    clearTimer();
  }

  function handleCompositionEnd(event: CompositionEvent<HTMLInputElement>): void {
    isComposingRef.current = false;
    const finalized = event.currentTarget.value;
    setValue(finalized);
    commitNow(finalized);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter' && !isComposingRef.current && !event.nativeEvent.isComposing) {
      event.preventDefault();
      commitNow(event.currentTarget.value);
    }
  }

  return (
    <div className={styles.searchInput}>
      <Input
        size="sm"
        leadingIcon={GSearch}
        data-init-focus="member-search"
        aria-label="搜索成员"
        placeholder="按姓名或邮箱搜索"
        value={value}
        onChange={(event) => handleChange(event.target.value)}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onKeyDown={handleKeyDown}
      />
    </div>
  );
});

interface PlatformMembersTableProps {
  members: readonly Member[];
  status: MemberStatusFilter;
  currentMemberId: string;
  busyMemberId: string | null;
  onActivate: (member: Member) => void;
  onEnable: (member: Member) => void;
  onOpenIdentities: (memberId: string) => void;
  onRequestConfirm: (action: PendingConfirmAction) => void;
}

/** 成员数据表：仅依赖成员数据、真实写忙碌态与稳定回调，搜索过渡期由外层 inert 容器隔离，避免键入触发整表重绘。 */
const PlatformMembersTable = memo(function PlatformMembersTable({
  members,
  status,
  currentMemberId,
  busyMemberId,
  onActivate,
  onEnable,
  onOpenIdentities,
  onRequestConfirm,
}: PlatformMembersTableProps): ReactElement {
  const disableRowActions = Boolean(busyMemberId);

  function buildMemberMenuItems(member: Member): MenuEntry[] {
    if (member.status === 'pending') {
      return [
        {
          id: 'identities',
          label: '身份管理',
          onSelect: () => onOpenIdentities(member.id),
        },
      ];
    }

    if (member.status === 'disabled') {
      const entries: MenuEntry[] = [
        {
          id: 'identities',
          label: '身份管理',
          onSelect: () => onOpenIdentities(member.id),
        },
      ];
      if (member.isAdmin) {
        entries.push(
          { kind: 'separator', id: 'sep-admin' },
          {
            id: 'revoke-admin',
            label: '取消管理员',
            danger: true,
            onSelect: () => onRequestConfirm({ kind: 'revoke-admin', member }),
          },
        );
      }
      return entries;
    }

    return [
      {
        id: member.isAdmin ? 'revoke-admin' : 'grant-admin',
        label: member.isAdmin ? '取消管理员' : '设为管理员',
        danger: member.isAdmin,
        onSelect: () =>
          onRequestConfirm({
            kind: member.isAdmin ? 'revoke-admin' : 'grant-admin',
            member,
          }),
      },
      { kind: 'separator', id: 'sep-disable' },
      {
        id: 'disable',
        label: '停用成员',
        danger: true,
        onSelect: () => onRequestConfirm({ kind: 'disable', member }),
      },
    ];
  }

  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>成员</th>
            <th>状态</th>
            <th>身份</th>
            <th>{status === 'pending' ? '首次访问' : '最近访问'}</th>
            <th className={styles.alignRight}>操作</th>
          </tr>
        </thead>
        <tbody>
          {members.map((member) => {
            const isRowBusy = busyMemberId === member.id;
            const isSelf = member.id === currentMemberId;
            const menuItems = buildMemberMenuItems(member);
            return (
              <tr key={member.id} data-member-id={member.id}>
                <td>
                  <div className={styles.primaryCell}>
                    <div className={styles.primaryLine}>
                      <span className={styles.primaryText}>{member.name}</span>
                      {member.isAdmin && <span className={styles.badge}>管理员</span>}
                      {isSelf && <span className={styles.badge}>当前账号</span>}
                    </div>
                    {member.email && <span className={styles.secondaryText}>{member.email}</span>}
                  </div>
                </td>
                <td>{renderMemberStatus(member.status)}</td>
                <td>
                  <span className={styles.secondaryText}>{member.identities.length} 个</span>
                </td>
                <td>
                  <span className={styles.secondaryText}>
                    {formatDateTime(
                      status === 'pending'
                        ? member.firstLogin
                        : (member.lastLogin ?? member.firstLogin),
                    )}
                  </span>
                </td>
                <td className={styles.alignRight}>
                  <div className={styles.rowActions}>
                    {member.status === 'pending' && (
                      <Button
                        kind="primary"
                        size="sm"
                        loading={isRowBusy}
                        disabled={disableRowActions && !isRowBusy}
                        onClick={() => onActivate(member)}
                      >
                        加入平台
                      </Button>
                    )}

                    {member.status === 'disabled' && (
                      <Button
                        kind="primary"
                        size="sm"
                        loading={isRowBusy}
                        disabled={disableRowActions && !isRowBusy}
                        onClick={() => onEnable(member)}
                      >
                        恢复
                      </Button>
                    )}

                    {member.status === 'active' && (
                      <Button
                        kind="secondary"
                        size="sm"
                        disabled={disableRowActions}
                        onClick={() => onOpenIdentities(member.id)}
                      >
                        身份管理
                      </Button>
                    )}

                    <Menu
                      items={menuItems}
                      align="end"
                      trigger={
                        <Button
                          kind="ghost"
                          size="sm"
                          icon={IconMore}
                          aria-label={`${member.name} 更多操作`}
                          disabled={disableRowActions}
                        />
                      }
                    />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
});

interface MemberIdentitiesDialogProps {
  memberId: string | null;
  onClose: () => void;
  onChanged: () => void;
}

/** 成员身份管理弹窗：读取单条成员含 identities 与修订号，支持绑定新身份与二次确认解绑。 */
function MemberIdentitiesDialog({
  memberId,
  onClose,
  onChanged,
}: MemberIdentitiesDialogProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const bindKey = useIdempotentKey();
  const unbindKey = useIdempotentKey();

  const [issuer, setIssuer] = useState('');
  const [subject, setSubject] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ issuer?: string; subject?: string }>({});
  const [bindError, setBindError] = useState<UiErrorInfo | null>(null);
  const [binding, setBinding] = useState(false);

  const [unbindTarget, setUnbindTarget] = useState<MemberIdentity | null>(null);
  const [unbinding, setUnbinding] = useState(false);
  const [unbindError, setUnbindError] = useState<UiErrorInfo | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const memberQuery = useQuery<{ data: Member; etag: string }>({
    queryKey: buildQueryKey('access:member-detail', workspace.queryScope, { memberId }),
    enabled: Boolean(memberId),
    queryFn: async ({ signal }) => {
      const response = await requestClient.get<Member>(
        `/api/v1/members/${encodeURIComponent(memberId ?? '')}`,
        { signal },
      );
      return {
        data: response.data,
        etag: response.meta.etag ?? formatRevisionEtag(response.data.revision),
      };
    },
  });

  const handleReload = useCallback(async () => {
    bindKey.resetKey();
    unbindKey.resetKey();
    setBindError(null);
    setUnbindError(null);
    await memberQuery.refetch();
    onChanged();
  }, [bindKey, memberQuery, onChanged, unbindKey]);

  async function handleBindSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (binding || !memberQuery.data) {
      return;
    }

    const nextIssuer = issuer.trim();
    const nextSubject = subject.trim();
    const nextErrors: { issuer?: string; subject?: string } = {};
    if (!nextIssuer) {
      nextErrors.issuer = '请填写签发方。';
    }
    if (!nextSubject) {
      nextErrors.subject = '请填写身份标识。';
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }

    const member = memberQuery.data.data;
    const etag = memberQuery.data.etag;
    const payload: BindIdentity = { issuer: nextIssuer, subject: nextSubject };
    const key = bindKey.resolveKey(
      JSON.stringify({ op: 'member:bind-identity', id: member.id, etag, payload }),
    );

    setBinding(true);
    setBindError(null);
    setFieldErrors({});

    try {
      await requestClient.post<ChangeReceipt>(
        `/api/v1/members/${encodeURIComponent(member.id)}/identities`,
        payload,
        {
          idempotencyKey: key,
          precondition: { kind: 'existing-resource', etag },
        },
      );
      if (!mountedRef.current) {
        return;
      }
      bindKey.resetKey();
      setIssuer('');
      setSubject('');
      show({ title: '已绑定外部身份。', tone: 'ok' });
      await memberQuery.refetch();
      if (mountedRef.current) {
        onChanged();
      }
    } catch (error: unknown) {
      if (!mountedRef.current) {
        return;
      }
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        bindKey.resetKey();
        setBindError(toUiError(error));
        notifyConflict(conflict, () => {
          void handleReload();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      const parsed = toUiError(error, '绑定身份失败，请稍后重试。');
      setBindError(parsed);
      setFieldErrors({
        issuer: parsed.fieldErrors.issuer,
        subject: parsed.fieldErrors.subject,
      });
    } finally {
      if (mountedRef.current) {
        setBinding(false);
      }
    }
  }

  async function handleConfirmUnbind(): Promise<void> {
    if (unbinding || !unbindTarget || !memberQuery.data) {
      return;
    }
    const member = memberQuery.data.data;
    const etag = memberQuery.data.etag;
    const key = unbindKey.resolveKey(
      JSON.stringify({ op: 'member:unbind-identity', id: member.id, iid: unbindTarget.id, etag }),
    );

    setUnbinding(true);
    setUnbindError(null);

    try {
      await requestClient.delete<ChangeReceipt>(
        `/api/v1/members/${encodeURIComponent(member.id)}/identities/${encodeURIComponent(unbindTarget.id)}`,
        {
          idempotencyKey: key,
          precondition: { kind: 'existing-resource', etag },
        },
      );
      if (!mountedRef.current) {
        return;
      }
      unbindKey.resetKey();
      setUnbindTarget(null);
      show({ title: '已解绑外部身份。', tone: 'ok' });
      await memberQuery.refetch();
      if (mountedRef.current) {
        onChanged();
      }
    } catch (error: unknown) {
      if (!mountedRef.current) {
        return;
      }
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        unbindKey.resetKey();
        setUnbindError(toUiError(error));
        notifyConflict(conflict, () => {
          setUnbindTarget(null);
          void handleReload();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      setUnbindError(toUiError(error, '解绑身份失败，请稍后重试。'));
    } finally {
      if (mountedRef.current) {
        setUnbinding(false);
      }
    }
  }

  const member = memberQuery.data?.data ?? null;

  return (
    <>
      <Dialog
        open={Boolean(memberId)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !binding && !unbinding) {
            setIssuer('');
            setSubject('');
            setFieldErrors({});
            setBindError(null);
            onClose();
          }
        }}
        title={member ? `${member.name}的外部身份` : '成员外部身份'}
        size="md"
      >
        {memberQuery.isPending ? (
          <div role="status" className={styles.loadingText}>
            正在加载成员身份信息…
          </div>
        ) : memberQuery.error && !shouldIgnoreReadError(memberQuery.error) ? (
          <ErrorNotice
            message={toUiError(memberQuery.error, '无法读取成员身份信息。').message}
            requestId={toUiError(memberQuery.error).requestId ?? undefined}
            action={
              <Button kind="secondary" size="sm" icon={IconRefresh} onClick={() => void handleReload()}>
                重试
              </Button>
            }
          />
        ) : member ? (
          <div className={styles.formStack}>
            <div className={styles.checklistToolbar}>
              <span className={styles.checklistMeta}>
                {member.identities.length === 0
                  ? '尚未绑定外部身份'
                  : `已绑定 ${member.identities.length} 个身份`}
              </span>
              <Button
                kind="ghost"
                size="sm"
                icon={IconRefresh}
                disabled={binding || unbinding}
                onClick={() => void handleReload()}
              >
                刷新
              </Button>
            </div>

            {member.identities.length > 0 && (
              <div className={styles.identityList}>
                {member.identities.map((identity) => (
                  <div key={identity.id} className={styles.identityCard}>
                    <div className={styles.identityMeta}>
                      <div className={styles.identityField}>
                        <span className={styles.identityLabel}>签发方</span>
                        <span className={styles.mono}>{identity.issuer}</span>
                      </div>
                      <div className={styles.identityField}>
                        <span className={styles.identityLabel}>身份标识</span>
                        <span className={styles.mono}>{identity.subject}</span>
                      </div>
                      <div className={styles.secondaryText}>来源：{identity.source}</div>
                    </div>
                    <Button
                      kind="ghost"
                      size="sm"
                      disabled={binding || unbinding}
                      onClick={() => {
                        setUnbindError(null);
                        setUnbindTarget(identity);
                      }}
                    >
                      解绑
                    </Button>
                  </div>
                ))}
              </div>
            )}

            <div className={styles.divider} />

            <form
              className={styles.formStack}
              aria-label="绑定外部身份"
              onSubmit={(event) => void handleBindSubmit(event)}
              noValidate
            >
              {bindError && (
                <ErrorNotice
                  message={bindError.message}
                  requestId={bindError.requestId ?? undefined}
                  action={
                    bindError.isConflict ? (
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
              <Input
                name="issuer"
                label="签发方（issuer）"
                placeholder="https://id.example.com/realms/team"
                required
                monospace
                value={issuer}
                onChange={(event) => {
                  setIssuer(event.target.value);
                  setFieldErrors((prev) => ({ ...prev, issuer: undefined }));
                }}
                error={fieldErrors.issuer}
                disabled={binding}
              />
              <Input
                name="subject"
                label="身份标识（subject）"
                placeholder="550e8400-e29b-41d4-a716-446655440000"
                required
                monospace
                value={subject}
                onChange={(event) => {
                  setSubject(event.target.value);
                  setFieldErrors((prev) => ({ ...prev, subject: undefined }));
                }}
                error={fieldErrors.subject}
                disabled={binding}
              />
              <div className={styles.dialogFooter}>
                <Button kind="primary" type="submit" loading={binding}>
                  绑定身份
                </Button>
              </div>
            </form>
          </div>
        ) : null}
      </Dialog>

      <ConfirmActionDialog
        open={Boolean(unbindTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setUnbindTarget(null);
            setUnbindError(null);
          }
        }}
        title="确认解绑外部身份"
        description={
          unbindTarget && member
            ? `确定从平台成员 ${formatMemberLabel(member)} 解绑身份标识“${unbindTarget.subject}”吗？解绑后该外部身份将无法访问此平台账号。`
            : ''
        }
        confirmLabel="确认解绑"
        confirmKind="danger"
        loading={unbinding}
        error={unbindError}
        onReload={() => {
          setUnbindTarget(null);
          void handleReload();
        }}
        onConfirm={() => {
          void handleConfirmUnbind();
        }}
      />
    </>
  );
}

interface PlatformMembersPanelContentProps {
  queryScope: QueryKeyScope;
}

/** 渲染单个作用域内的平台成员列表与管理动作（状态与 URL status 同步，首批 50 人按需加载更多，全量服务端搜索）。 */
function PlatformMembersPanelContent({
  queryScope,
}: PlatformMembersPanelContentProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionController = useSessionController();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const createKey = useIdempotentKey();
  const rowActionKey = useIdempotentKey();
  const confirmActionKey = useIdempotentKey();

  const status = parseMemberStatus(searchParams.get('status'));
  const [committedQuery, setCommittedQuery] = useState('');
  const [searchPending, setSearchPending] = useState(false);
  const [searchResetNonce, setSearchResetNonce] = useState(0);

  const [newMember, setNewMember] = useState<CreateMember | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<UiErrorInfo | null>(null);
  const [busyMemberId, setBusyMemberId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<UiErrorInfo | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmAction | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<UiErrorInfo | null>(null);
  const [identityMemberId, setIdentityMemberId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const busyWriteRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const membersQueryKey = useMemo(
    () =>
      buildQueryKey('access:members', queryScope, {
        status,
        q: committedQuery,
        pageSize: MEMBERS_PAGE_SIZE,
      }),
    [queryScope, status, committedQuery],
  );

  const membersQuery = useInfiniteQuery({
    queryKey: membersQueryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }): Promise<MemberPage> => {
      const url = buildUrlWithQuery('/api/v1/members', {
        status,
        q: committedQuery || undefined,
        cursor: pageParam,
        pageSize: MEMBERS_PAGE_SIZE,
      });
      const response = await requestClient.get<MemberPage>(url, { signal });
      return response.data;
    },
    getNextPageParam: (lastPage, allPages): string | undefined => {
      const next = lastPage.next?.trim();
      if (!next) {
        return undefined;
      }
      if (allPages.slice(0, -1).some((page) => page.next?.trim() === next)) {
        return undefined;
      }
      return next;
    },
    placeholderData: (previousData, previousQuery) => {
      if (!previousData || !previousQuery) {
        return undefined;
      }
      if (!previousData.pages.some((page) => page.items.length > 0)) {
        return undefined;
      }
      const prevParams = previousQuery.queryKey[2] as { status?: MemberStatusFilter } | undefined;
      return prevParams?.status === status ? previousData : undefined;
    },
  });

  const {
    data,
    error,
    isPending,
    isPlaceholderData,
    isFetching,
    isFetchingNextPage,
    isFetchNextPageError,
    isRefetchError,
    hasNextPage,
    fetchNextPage,
    refetch,
  } = membersQuery;

  const members = useMemo(() => flattenUniqueMembers(data?.pages), [data?.pages]);

  const isSearchTransition = isPlaceholderData || (searchPending && members.length > 0);
  const isSearchTransitionRef = useRef(isSearchTransition);
  useEffect(() => {
    isSearchTransitionRef.current = isSearchTransition;
  }, [isSearchTransition]);
  const isManualRefreshing = isFetching && !isPending && !isPlaceholderData && !isFetchingNextPage;
  const visibleError = error && !shouldIgnoreReadError(error) ? error : null;
  const showInitialLoading = isPending || Boolean(!data && error && !visibleError);
  const showInitialError = Boolean(!data && visibleError);
  const showLoadMoreError = Boolean(
    data && !isPlaceholderData && isFetchNextPageError && visibleError,
  );
  const showRefetchError = Boolean(
    data && !isPlaceholderData && !isFetchNextPageError && isRefetchError && visibleError,
  );

  const refreshMembers = useCallback(async () => {
    setActionError(null);
    await queryClient.invalidateQueries({
      predicate: (query) => Array.isArray(query.queryKey) && query.queryKey[0] === 'access:members',
    });
    await queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey) && query.queryKey[0] === 'access:candidates',
    });
  }, [queryClient]);

  const handleLoadMore = useCallback(() => {
    if (isSearchTransition || !hasNextPage || isFetchingNextPage || isFetching) {
      return;
    }
    void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetching, isFetchingNextPage, isSearchTransition]);

  const handleCommitSearch = useCallback((nextQuery: string) => {
    setActionError(null);
    setCommittedQuery(nextQuery);
  }, []);

  const handleClearSearch = useCallback(() => {
    setActionError(null);
    setSearchPending(false);
    setCommittedQuery('');
    setSearchResetNonce((prev) => prev + 1);
  }, []);

  const handleDirectTransition = useCallback(
    async (member: Member, action: 'activate' | 'enable'): Promise<void> => {
      if (busyWriteRef.current || isSearchTransitionRef.current) {
        return;
      }
      const etag = formatRevisionEtag(member.revision);
      const key = rowActionKey.resolveKey(
        JSON.stringify({ op: `member:${action}`, id: member.id, etag }),
      );

      busyWriteRef.current = true;
      setBusyMemberId(member.id);
      setActionError(null);

      try {
        await requestClient.post<ChangeReceipt>(
          `/api/v1/members/${encodeURIComponent(member.id)}/${action}`,
          undefined,
          {
            idempotencyKey: key,
            precondition: { kind: 'existing-resource', etag },
          },
        );
        if (!mountedRef.current) {
          return;
        }
        rowActionKey.resetKey();
        show({
          title: action === 'activate' ? `已将 ${member.name} 加入平台。` : `已恢复成员 ${member.name}。`,
          tone: 'ok',
        });
        await refreshMembers();
        if (mountedRef.current && session.initialization && !session.initialization.members) {
          sessionController.retryBootstrap();
        }
      } catch (writeError: unknown) {
        if (!mountedRef.current) {
          return;
        }
        const conflict = getVersionConflictInfo(writeError);
        if (conflict) {
          rowActionKey.resetKey();
          setActionError(toUiError(writeError));
          notifyConflict(conflict, () => {
            void refreshMembers();
          });
          return;
        }
        if (shouldIgnoreWriteError(writeError)) {
          return;
        }
        setActionError(
          toUiError(
            writeError,
            action === 'activate' ? '加入平台失败，请稍后重试。' : '恢复成员失败，请稍后重试。',
          ),
        );
      } finally {
        if (mountedRef.current) {
          busyWriteRef.current = false;
          setBusyMemberId((current) => (current === member.id ? null : current));
        }
      }
    },
    [
      notifyConflict,
      refreshMembers,
      requestClient,
      rowActionKey,
      session.initialization,
      sessionController,
      show,
    ],
  );

  const handleActivateMember = useCallback(
    (member: Member) => {
      void handleDirectTransition(member, 'activate');
    },
    [handleDirectTransition],
  );

  const handleEnableMember = useCallback(
    (member: Member) => {
      void handleDirectTransition(member, 'enable');
    },
    [handleDirectTransition],
  );

  const handleOpenIdentities = useCallback((memberId: string) => {
    if (isSearchTransitionRef.current) {
      return;
    }
    setIdentityMemberId(memberId);
  }, []);

  const handleRequestConfirm = useCallback((action: PendingConfirmAction) => {
    if (isSearchTransitionRef.current) {
      return;
    }
    setConfirmError(null);
    setPendingConfirm(action);
  }, []);

  async function handleConfirmSubmit(): Promise<void> {
    if (!pendingConfirm || busyWriteRef.current) {
      return;
    }
    const { kind, member } = pendingConfirm;
    const etag = formatRevisionEtag(member.revision);
    const key = confirmActionKey.resolveKey(
      JSON.stringify({ op: `member:${kind}`, id: member.id, etag }),
    );

    busyWriteRef.current = true;
    setConfirmBusy(true);
    setConfirmError(null);

    try {
      if (kind === 'disable') {
        await requestClient.post<ChangeReceipt>(
          `/api/v1/members/${encodeURIComponent(member.id)}/disable`,
          undefined,
          {
            idempotencyKey: key,
            precondition: { kind: 'existing-resource', etag },
          },
        );
        if (!mountedRef.current) {
          return;
        }
        confirmActionKey.resetKey();
        setPendingConfirm(null);
        show({ title: `已停用成员 ${member.name}。`, tone: 'ok' });
        await refreshMembers();
        if (mountedRef.current && session.initialization) {
          sessionController.retryBootstrap();
        }
      } else {
        const nextIsAdmin = kind === 'grant-admin';
        const body: AdminChange = { isAdmin: nextIsAdmin };
        await requestClient.put<ChangeReceipt>(
          `/api/v1/members/${encodeURIComponent(member.id)}/admin`,
          body,
          {
            idempotencyKey: key,
            precondition: { kind: 'existing-resource', etag },
          },
        );
        if (!mountedRef.current) {
          return;
        }
        confirmActionKey.resetKey();
        setPendingConfirm(null);
        show({
          title: nextIsAdmin
            ? `已将 ${member.name} 设为企业管理员。`
            : `已取消 ${member.name} 的企业管理员权限。`,
          tone: 'ok',
        });
        await refreshMembers();
      }
    } catch (writeError: unknown) {
      if (!mountedRef.current) {
        return;
      }
      const conflict = getVersionConflictInfo(writeError);
      if (conflict) {
        confirmActionKey.resetKey();
        setConfirmError(toUiError(writeError));
        notifyConflict(conflict, () => {
          setPendingConfirm(null);
          void refreshMembers();
        });
        return;
      }
      if (shouldIgnoreWriteError(writeError)) {
        return;
      }
      setConfirmError(toUiError(writeError, '成员权限更新失败，请稍后重试。'));
    } finally {
      if (mountedRef.current) {
        busyWriteRef.current = false;
        setConfirmBusy(false);
      }
    }
  }

  function handleStatusChange(nextStatus: MemberStatusFilter): void {
    setActionError(null);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (nextStatus === 'active') {
          next.delete('status');
        } else {
          next.set('status', nextStatus);
        }
        return next;
      },
      { replace: true },
    );
  }

  async function handleCreateMember(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!session.member.isAdmin || !newMember?.name.trim() || busyWriteRef.current) {
      return;
    }
    const email = newMember.email?.trim();
    const body: CreateMember = { name: newMember.name.trim(), ...(email && { email }) };
    busyWriteRef.current = true;
    setCreating(true);
    setCreateError(null);
    try {
      await requestClient.post<ChangeReceipt>('/api/v1/members', body, {
        idempotencyKey: createKey.resolveKey(JSON.stringify(body)),
      });
      if (!mountedRef.current) {
        return;
      }
      createKey.resetKey();
      setNewMember(null);
      handleClearSearch();
      if (status !== 'active') {
        handleStatusChange('active');
      }
      show({ title: `已添加成员 ${body.name}。`, tone: 'ok' });
      await refreshMembers();
      if (mountedRef.current && session.initialization && !session.initialization.members) {
        sessionController.retryBootstrap();
      }
    } catch (error) {
      if (mountedRef.current && !shouldIgnoreWriteError(error)) {
        setCreateError(toUiError(error, '无法添加成员，请重试。'));
      }
    } finally {
      if (mountedRef.current) {
        busyWriteRef.current = false;
        setCreating(false);
      }
    }
  }

  const confirmDialogConfig = useMemo(() => {
    if (!pendingConfirm) {
      return null;
    }
    const { kind, member } = pendingConfirm;
    const label = formatMemberLabel(member);
    if (kind === 'disable') {
      return {
        title: '确认停用平台成员',
        description: `停用后，平台成员 ${label} 将立即无法访问整个平台，所有会话同步失效。确认停用吗？`,
        confirmLabel: '确认停用',
        confirmKind: 'danger' as const,
      };
    }
    if (kind === 'grant-admin') {
      return {
        title: '确认设为企业管理员',
        description: `设为企业管理员后，${label} 将拥有全平台成员、分组、数据范围与平台设置的全部管理权限。确认授予吗？`,
        confirmLabel: '设为管理员',
        confirmKind: 'primary' as const,
      };
    }
    return {
      title: '确认取消企业管理员',
      description: `取消后，${label} 将失去企业管理员权限，仅保留其所属分组的既有角色。确认取消吗？`,
      confirmLabel: '取消管理员',
      confirmKind: 'danger' as const,
    };
  }, [pendingConfirm]);

  const showPendingVerbatimEmpty =
    status === 'pending' && committedQuery === '' && !isPlaceholderData && members.length === 0;

  return (
    <section className={styles.section} aria-label="平台成员管理">
      <div className={styles.toolbar}>
        <div className={styles.toolbarLeft}>
          <div className={styles.segmented} role="group" aria-label="按成员状态筛选">
            {STATUS_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={status === option.value}
                className={cx(
                  styles.segmentButton,
                  status === option.value && styles.segmentActive,
                )}
                onClick={() => handleStatusChange(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>

          <MemberSearchInput
            resetNonce={searchResetNonce}
            onCommit={handleCommitSearch}
            onPendingChange={setSearchPending}
          />
        </div>

        <div className={styles.toolbarRight}>
          {isSearchTransition && (
            <span role="status" aria-live="polite" className={styles.searchStatus}>
              正在搜索…
            </span>
          )}
          <Button
            kind="secondary"
            size="sm"
            icon={IconRefresh}
            loading={isManualRefreshing}
            disabled={isSearchTransition || isFetchingNextPage}
            onClick={() => void refreshMembers()}
          >
            刷新
          </Button>
          {session.member.isAdmin && (
            <Dialog
              title="添加成员"
              size="sm"
              open={newMember !== null}
              onOpenChange={(open) => {
                if (!creating) {
                  setCreateError(null);
                  setNewMember(open ? { name: '' } : null);
                }
              }}
              trigger={
                <Button kind="primary" size="sm" icon={IconPlus} disabled={Boolean(busyMemberId) || creating}>
                  添加成员
                </Button>
              }
              footer={
                <div className={styles.dialogFooter}>
                  <Button disabled={creating} onClick={() => setNewMember(null)}>取消</Button>
                  <Button
                    kind="primary"
                    type="submit"
                    form="create-platform-member"
                    loading={creating}
                    disabled={!newMember?.name.trim()}
                  >
                    添加
                  </Button>
                </div>
              }
            >
              {newMember && (
                <form
                  id="create-platform-member"
                  className={styles.formStack}
                  onSubmit={(event) => void handleCreateMember(event)}
                  onChange={() => setCreateError(null)}
                >
                  {createError && (
                    <ErrorNotice message={createError.message} requestId={createError.requestId ?? undefined} />
                  )}
                  <Input
                    name="name"
                    label="姓名"
                    required
                    maxLength={120}
                    value={newMember.name}
                    onChange={(event) => setNewMember({ ...newMember, name: event.target.value })}
                    error={createError?.fieldErrors.name}
                    disabled={creating}
                  />
                  <Input
                    name="email"
                    label="邮箱（选填）"
                    type="email"
                    maxLength={254}
                    value={newMember.email ?? ''}
                    onChange={(event) => setNewMember({ ...newMember, email: event.target.value })}
                    error={createError?.fieldErrors.email}
                    disabled={creating}
                  />
                </form>
              )}
            </Dialog>
          )}
        </div>
      </div>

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
                onClick={() => void refreshMembers()}
              >
                重新载入
              </Button>
            ) : undefined
          }
        />
      )}

      {showRefetchError && visibleError && (
        <ErrorNotice
          message={toUiError(visibleError, '刷新成员列表失败，当前显示此前已加载的成员。').message}
          requestId={toUiError(visibleError).requestId ?? undefined}
          action={
            <Button
              kind="secondary"
              size="sm"
              icon={IconRefresh}
              onClick={() => void refetch()}
            >
              重试
            </Button>
          }
        />
      )}

      {showInitialLoading ? (
        <div role="status" className={styles.listLoadingBox}>
          {committedQuery ? '正在搜索成员…' : '正在加载成员列表…'}
        </div>
      ) : showInitialError && visibleError ? (
        <ErrorNotice
          message={toUiError(visibleError, '无法读取成员列表，请稍后重试。').message}
          requestId={toUiError(visibleError).requestId ?? undefined}
          action={
            <Button
              kind="secondary"
              size="sm"
              icon={IconRefresh}
              onClick={() => void refetch()}
            >
              重试
            </Button>
          }
        />
      ) : showPendingVerbatimEmpty ? (
        <EmptyState message="没有待加入的成员。" />
      ) : members.length === 0 ? (
        <EmptyState
          message={
            committedQuery
              ? '没有匹配的成员记录。'
              : status === 'disabled'
                ? '当前没有已停用的成员。'
                : '当前没有在用成员。'
          }
          action={
            committedQuery ? (
              <Button kind="secondary" size="sm" onClick={handleClearSearch}>
                清除搜索
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <div inert={isSearchTransition} aria-busy={isSearchTransition || undefined}>
            <PlatformMembersTable
              members={members}
              status={status}
              currentMemberId={session.member.id}
              busyMemberId={busyMemberId}
              onActivate={handleActivateMember}
              onEnable={handleEnableMember}
              onOpenIdentities={handleOpenIdentities}
              onRequestConfirm={handleRequestConfirm}
            />
          </div>

          {showLoadMoreError && visibleError ? (
            <ErrorNotice
              message={toUiError(visibleError, '加载更多成员失败，请重试。').message}
              requestId={toUiError(visibleError).requestId ?? undefined}
              action={
                <Button
                  kind="secondary"
                  size="sm"
                  icon={IconRefresh}
                  loading={isFetchingNextPage}
                  onClick={handleLoadMore}
                >
                  重试
                </Button>
              }
            />
          ) : !isSearchTransition && hasNextPage ? (
            <div className={styles.loadMoreBar}>
              <Button
                kind="secondary"
                size="sm"
                loading={isFetchingNextPage}
                disabled={isFetchingNextPage || isManualRefreshing}
                onClick={handleLoadMore}
              >
                加载更多
              </Button>
            </div>
          ) : null}
        </>
      )}

      <MemberIdentitiesDialog
        memberId={identityMemberId}
        onClose={() => setIdentityMemberId(null)}
        onChanged={() => {
          void refreshMembers();
        }}
      />

      <ConfirmActionDialog
        open={Boolean(pendingConfirm && confirmDialogConfig)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setPendingConfirm(null);
            setConfirmError(null);
          }
        }}
        title={confirmDialogConfig?.title ?? ''}
        description={confirmDialogConfig?.description ?? ''}
        confirmLabel={confirmDialogConfig?.confirmLabel ?? '确认'}
        confirmKind={confirmDialogConfig?.confirmKind ?? 'danger'}
        loading={confirmBusy}
        error={confirmError}
        onReload={() => {
          setPendingConfirm(null);
          void refreshMembers();
        }}
        onConfirm={() => {
          void handleConfirmSubmit();
        }}
      />
    </section>
  );
}

/** 渲染平台成员管理面板，以完整 queryScope 隔离实例，切换作用域时在渲染期重置搜索、弹窗与在途状态。 */
export function PlatformMembersPanel(): ReactElement {
  const { queryScope } = useWorkspace();
  return (
    <PlatformMembersPanelContent
      key={serializeQueryScope(queryScope)}
      queryScope={queryScope}
    />
  );
}
