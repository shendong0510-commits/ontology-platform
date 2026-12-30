// 分组管理面板（管理员）：查看全部分组、新建分组、改名/改说明/换负责人，并在切换工作台分组时清掉旧分组弹窗。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type FormEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionController,
} from '../../app/session/SessionContext';
import { useSearchParams } from 'react-router';
import { ALL_DOMAINS_VALUE } from '../../app/router/navigation';
import { useWorkspace } from '../../app/WorkspaceContext';
import type {
  Candidate,
  CandidatePage,
  ChangeReceipt,
  CreateDomain,
  Domain,
  DomainPage,
  DomainIcon,
  UpdateDomain,
} from '../../shared/api/generated';
import { buildQueryKey } from '../../shared/api/requests';
import { GroupMark, VisualPicker } from '../../shared/visuals';
import { ConfirmActionDialog } from './ConfirmActionDialog';
import { DomainInspector } from './DomainInspector';
import layout from './DomainsPanel.module.css';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { GSearch, IconPlus, IconRefresh, IconTrash } from '../../shared/ui/icons';
import { Input, Textarea } from '../../shared/ui/Input';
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
import { resolveDefaultNewDomainOwnerId } from './domainOwnerDefaults';
import styles from './MembersCommon.module.css';

interface DomainFormDialogProps {
  open: boolean;
  mode: 'create' | 'edit';
  target: Domain | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}

interface DomainFieldErrors {
  name?: string;
  ownerId?: string;
  description?: string;
}

/** 新建或编辑分组弹窗：负责人从在用候选成员拉取全部页，不遗漏人选。 */
function DomainFormDialog({
  open,
  mode,
  target,
  onOpenChange,
  onSaved,
}: DomainFormDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const sessionController = useSessionController();
  const workspace = useWorkspace();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const writeKey = useIdempotentKey();

  const [name, setName] = useState('');
  const [appearance, setAppearance] = useState<{icon?: DomainIcon; colorHue?: number}>({});
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [description, setDescription] = useState('');
  const [fieldErrors, setFieldErrors] = useState<DomainFieldErrors>({});
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const candidatesQuery = useQuery({
    queryKey: buildQueryKey('access:candidates', workspace.queryScope, { scope: 'domain-owner' }),
    enabled: open,
    queryFn: ({ signal }) =>
      fetchAllPages<Candidate>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/members/candidates', {
          cursor,
          pageSize: 100,
        });
        const response = await requestClient.get<CandidatePage>(url, { signal });
        return response.data;
      }),
  });

  const ownerTouchedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    ownerTouchedRef.current = false;
    setAppearance({ icon: target?.icon, colorHue: target?.colorHue === target?.autoColorHue ? undefined : target?.colorHue });
    if (mode === 'edit' && target) {
      setName(target.name);
      setOwnerId(target.ownerId);
      setDescription(target.description);
    } else {
      setName('');
      setOwnerId(null);
      setDescription('');
    }
    setFieldErrors({});
    setSubmitError(null);
    writeKey.resetKey();
  }, [open, mode, target, writeKey]);

  // 新建分组时仅在当前登录成员属于合法在用候选时默认本人，唯一候选是他人时由创建者显式选择
  useEffect(() => {
    if (!open || mode !== 'create' || ownerTouchedRef.current) {
      return;
    }
    const defaultOwnerId = resolveDefaultNewDomainOwnerId(candidatesQuery.data, session.member.id);
    if (!defaultOwnerId) {
      return;
    }
    setOwnerId((prev) => prev ?? defaultOwnerId);
  }, [open, mode, candidatesQuery.data, session.member.id]);

  const ownerOptions = useMemo<SelectOption<string>[]>(() => {
    const items = candidatesQuery.data ?? [];
    const options: SelectOption<string>[] = items.map((candidate) => ({
      value: candidate.id,
      label: candidate.name,
      description: candidate.email ?? undefined,
    }));
    if (
      mode === 'edit' &&
      target &&
      target.ownerId &&
      !options.some((item) => item.value === target.ownerId)
    ) {
      options.unshift({
        value: target.ownerId,
        label: target.ownerName || target.ownerId,
      });
    }
    return options;
  }, [candidatesQuery.data, mode, target]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    const nextErrors: DomainFieldErrors = {};
    if (!trimmedName) {
      nextErrors.name = '请填写分组名称。';
    }
    if (!ownerId) {
      nextErrors.ownerId = '请选择分组负责人。';
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }

    const resolvedOwnerId = ownerId;
    if (!resolvedOwnerId) {
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    setFieldErrors({});

    try {
      if (mode === 'create') {
        const payload: CreateDomain = {
          ...appearance,
          name: trimmedName,
          ownerId: resolvedOwnerId,
          description: trimmedDesc,
        };
        const key = writeKey.resolveKey(JSON.stringify({ op: 'domain:create', payload }));
        await requestClient.post<ChangeReceipt>('/api/v1/domains', payload, {
          idempotencyKey: key,
        });
        writeKey.resetKey();
        show({ title: `已新建分组“${trimmedName}”。`, tone: 'ok' });
      } else if (target) {
        const payload: UpdateDomain = {
          ...(appearance.icon !== target.icon ? {icon: appearance.icon ?? null} : {}),
          ...(appearance.colorHue !== (target.colorHue === target.autoColorHue ? undefined : target.colorHue) ? {colorHue: appearance.colorHue ?? null} : {}),
          name: trimmedName,
          ownerId: resolvedOwnerId,
          description: trimmedDesc,
        };
        const etag = formatRevisionEtag(target.revision);
        const key = writeKey.resolveKey(
          JSON.stringify({ op: 'domain:update', id: target.id, etag, payload }),
        );
        await requestClient.patch<ChangeReceipt>(
          `/api/v1/domains/${encodeURIComponent(target.id)}`,
          payload,
          {
            idempotencyKey: key,
            precondition: { kind: 'existing-resource', etag },
          },
        );
        writeKey.resetKey();
        show({ title: `已更新分组“${trimmedName}”。`, tone: 'ok' });
      }

      onOpenChange(false);
      onSaved();
      sessionController.retryBootstrap();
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
        mode === 'create' ? '新建分组失败，请稍后重试。' : '保存分组失败，请稍后重试。',
      );
      setSubmitError(parsed);
      setFieldErrors({
        name: parsed.fieldErrors.name,
        ownerId: parsed.fieldErrors.ownerId,
        description: parsed.fieldErrors.description,
      });
    } finally {
      setSubmitting(false);
    }
  }

  const formId = mode === 'create' ? 'create-domain-form' : `edit-domain-form-${target?.id ?? ''}`;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) {
          onOpenChange(nextOpen);
        }
      }}
      title={mode === 'create' ? '新建分组' : '编辑分组'}
      size="md"
      footer={
        <div className={styles.dialogFooter}>
          <Button kind="secondary" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button kind="primary" type="submit" form={formId} loading={submitting}>
            {mode === 'create' ? '创建分组' : '保存修改'}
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
          label="分组名称"
          required
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setFieldErrors((prev) => ({ ...prev, name: undefined }));
          }}
          error={fieldErrors.name}
          disabled={submitting}
        />

        <div className={layout.appearance}>
          <span>图标与颜色</span>
          <VisualPicker kind="group" value={appearance} onChange={setAppearance} domain={target && {...target, colorHue:target.autoColorHue}} disabled={submitting} />
        </div>

        {candidatesQuery.isPending ? (
          <div role="status" className={styles.loadingText}>
            正在加载可选负责人…
          </div>
        ) : candidatesQuery.error && !shouldIgnoreReadError(candidatesQuery.error) ? (
          <ErrorNotice
            message={toUiError(candidatesQuery.error, '无法加载候选成员列表。').message}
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
        ) : (
          <Select
            label="分组负责人"
            placeholder="请选择分组负责人"
            options={ownerOptions}
            value={ownerId}
            onValueChange={(nextValue) => {
              ownerTouchedRef.current = true;
              setOwnerId(nextValue);
              setFieldErrors((prev) => ({ ...prev, ownerId: undefined }));
            }}
            error={fieldErrors.ownerId}
            disabled={submitting}
          />
        )}

        <Textarea
          name="description"
          label="说明（选填）"
          value={description}
          onChange={(event) => {
            setDescription(event.target.value);
            setFieldErrors((prev) => ({ ...prev, description: undefined }));
          }}
          error={fieldErrors.description}
          disabled={submitting}
        />
      </form>
    </Dialog>
  );
}

/** 渲染分组列表与新建、改名、换负责人、管理组内成员操作。 */
export function DomainsPanel(): ReactElement {
  const controller = useSessionController();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();

  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<Domain | null>(null);
  const [filter, setFilter] = useState('');
  const [inspectId, setInspectId] = useState<string | null>(null);
  const [deletion, setDeletion] = useState<Domain | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<UiErrorInfo | null>(null);
  const deleteKey = useIdempotentKey();
  const prevWorkspaceDomainRef = useRef(workspace.selectedDomainValue);
  const [params, setParams] = useSearchParams();

  // 删除会刷新授权并重挂管理页。此时移除旧分组及其草稿的深链，避免误落到另一个可写分组。
  useEffect(() => {
    const id = params.get('domain');
    if (!id || id === workspace.selectedDomainValue || id === ALL_DOMAINS_VALUE) return;
    const next = new URLSearchParams(params);
    next.set('domain', ALL_DOMAINS_VALUE);
    next.delete('change');
    setParams(next, { replace: true });
  }, [params, setParams, workspace.selectedDomainValue]);

  // 切换工作台分组时关闭旧分组弹窗，防止在旧上下文误提交
  useEffect(() => {
    if (prevWorkspaceDomainRef.current === workspace.selectedDomainValue) {
      return;
    }
    prevWorkspaceDomainRef.current = workspace.selectedDomainValue;
    setCreateOpen(false);
    setEditTarget(null);
    setInspectId(null);
    setDeletion(null);
    setFilter('');
  }, [workspace.selectedDomainValue]);

  const listQueryKey = useMemo(
    () => buildQueryKey('access:domains', workspace.queryScope),
    [workspace.queryScope],
  );

  const domainsQuery = useQuery({
    queryKey: listQueryKey,
    queryFn: ({ signal }) =>
      fetchAllPages<Domain>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/domains', { cursor, pageSize: 100 });
        const response = await requestClient.get<DomainPage>(url, { signal });
        return response.data;
      }),
  });

  const domains = useMemo(() => domainsQuery.data ?? [], [domainsQuery.data]);

  const refreshDomains = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: listQueryKey });
  }, [listQueryKey, queryClient]);

  const inspected = domains.find(domain => domain.id === inspectId);
  const search = filter.trim().toLowerCase();
  const visible = domains.filter(domain =>
    !search || [domain.name, domain.ownerName, domain.description].some(value => value?.toLowerCase().includes(search))
  );
  function requestDelete(domain: Domain): void {
    if (domain.isPublic || deleting) return;
    deleteKey.resetKey();
    setDeleteError(null);
    setDeletion(domain);
  }
  async function deleteDomain(): Promise<void> {
    if (!deletion || deleting || deletion.isPublic) return;
    const etag = formatRevisionEtag(deletion.revision);
    setDeleting(true);
    setDeleteError(null);
    try {
      await requestClient.delete<ChangeReceipt>(`/api/v1/domains/${encodeURIComponent(deletion.id)}`, {
        idempotencyKey: deleteKey.resolveKey(JSON.stringify([deletion.id, etag])),
        precondition: { kind: 'existing-resource', etag },
      });
      if (inspectId === deletion.id) setInspectId(null);
      setDeletion(null);
      void refreshDomains();
      controller.retryBootstrap();
    } catch (error) {
      if (!shouldIgnoreWriteError(error)) setDeleteError(toUiError(error, '删除分组失败，请重试。'));
    } finally {
      setDeleting(false);
    }
  }

  const isEmpty = !domainsQuery.isPending && !domainsQuery.error && domains.length === 0;

  return (
    <section className={styles.section} aria-label="分组管理">
      <div className={layout.toolbar}>
        <Input leadingIcon={GSearch} size="sm" type="search" aria-label="搜索分组" placeholder="搜索分组或负责人"
          value={filter} onChange={event => setFilter(event.target.value)} />
        <span className={layout.count}>{visible.length} 个分组</span>
        <Button
          kind="ghost"
          size="sm"
          icon={IconRefresh}
          loading={domainsQuery.isFetching && !domainsQuery.isPending}
          onClick={() => void refreshDomains()}
        >
          刷新
        </Button>
        {!isEmpty && (
          <Button
            kind="primary"
            size="sm"
            icon={IconPlus}
            data-init-focus="create-domain"
            onClick={() => setCreateOpen(true)}
          >
            新建分组
          </Button>
        )}
      </div>

      {domainsQuery.isPending ? (
        <div role="status" className={styles.loadingText}>
          正在加载分组…
        </div>
      ) : domainsQuery.error && !shouldIgnoreReadError(domainsQuery.error) ? (
        <ErrorNotice
          message={toUiError(domainsQuery.error, '无法读取分组列表，请稍后重试。').message}
          requestId={toUiError(domainsQuery.error).requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={() => void refreshDomains()}>
              重试
            </Button>
          }
        />
      ) : domains.length === 0 ? (
        <EmptyState
          message="尚未创建分组。"
          action={
            <Button
              kind="primary"
              size="sm"
              icon={IconPlus}
              data-init-focus="create-domain"
              onClick={() => setCreateOpen(true)}
            >
              新建分组
            </Button>
          }
        />
      ) : (
        <div className={layout.workspace}>
          <div className={layout.list}>
            <table className={layout.table}>
              <thead>
                <tr><th>分组名称</th><th>对象类型</th><th>负责人</th><th>组内成员</th><th>操作</th></tr>
              </thead>
              <tbody>
                {visible.map(domain => (
                  <tr key={domain.id} data-domain-id={domain.id} data-selected={inspected?.id === domain.id}
                    onClick={() => setInspectId(domain.id)}>
                    <td>
                      <button type="button" className={layout.name} aria-pressed={inspected?.id === domain.id}
                        onClick={() => setInspectId(domain.id)}>
                        <GroupMark domain={domain} size={22} />
                        <span>{domain.name}</span>
                        {domain.isPublic && domain.name.trim() !== '公共分组' && <small>公共分组</small>}
                      </button>
                    </td>
                    <td>{domain.objectCount ?? '—'}</td>
                    <td>{domain.ownerName || '—'}</td>
                    <td>{domain.memberCount ?? '—'}</td>
                    <td>
                      <div className={layout.actions} onClick={event => event.stopPropagation()}>
                        <Button kind="ghost" size="sm" onClick={() => setEditTarget(domain)}>编辑</Button>
                        {!domain.isPublic && (
                          <Button kind="ghost" size="sm" icon={IconTrash} className={layout.danger} title="删除分组"
                            aria-label={`删除分组“${domain.name}”`} onClick={() => requestDelete(domain)} />
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!visible.length && <EmptyState message="没有匹配的分组" action={<Button size="sm" onClick={() => setFilter('')}>清空搜索</Button>} />}
          </div>
          {inspected && (
            <DomainInspector key={inspected.id} domain={inspected} onClose={() => setInspectId(null)}
              onEdit={() => setEditTarget(inspected)} onDelete={() => requestDelete(inspected)} />
          )}
        </div>
      )}

      <ConfirmActionDialog
        open={Boolean(deletion)} onOpenChange={open => { if (!open) setDeletion(null); }}
        title={`删除分组“${deletion?.name ?? ''}”？`}
        description="删除后无法恢复。未使用的自动草稿和空白布局会一并移除。"
        confirmLabel="删除分组" loading={deleting} error={deleteError}
        onConfirm={() => void deleteDomain()} onReload={() => { setDeletion(null); void refreshDomains(); }}
      />

      <DomainFormDialog
        open={createOpen}
        mode="create"
        target={null}
        onOpenChange={setCreateOpen}
        onSaved={() => {
          void refreshDomains();
        }}
      />

      <DomainFormDialog
        open={Boolean(editTarget)}
        mode="edit"
        target={editTarget}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setEditTarget(null);
          }
        }}
        onSaved={() => {
          void refreshDomains();
        }}
      />

    </section>
  );
}
