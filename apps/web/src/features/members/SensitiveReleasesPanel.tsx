// 敏感属性放行面板（管理员）：按定义目录中的敏感属性稳定 ID 配置整体放行角色与成员组，404 与分组不一致时拒绝编辑保存。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ReactElement,
  useCallback,
  useMemo,
  useState,
} from 'react';
import { useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import type { DefinitionCatalogItem } from '../../shared/api/accessSources';
import type {
  ChangeReceipt,
  Domain,
  DomainPage,
  GroupPage,
  MemberGroup,
  ReplaceRelease,
  SensitiveRelease,
  SensitiveReleasePage,
} from '../../shared/api/generated';
import { ApiProblemError, buildQueryKey } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconRefresh } from '../../shared/ui/icons';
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
import styles from './MembersCommon.module.css';

export interface SensitiveReleasesPanelProps {
  sensitiveProperties: readonly DefinitionCatalogItem[];
  onReloadCatalog?: () => Promise<unknown>;
}

interface ReleaseTargetRow {
  id: string;
  name: string;
  objectTypeName?: string;
  domainId: string;
  release: SensitiveRelease | null;
}

interface ReleaseDraft {
  propertyId: string;
  roles: Array<'modeler' | 'reader'>;
  groupIds: string[];
}

const RELEASE_ROLES: ReadonlyArray<{ value: 'modeler' | 'reader'; label: string }> = [
  { value: 'modeler', label: '建模者' },
  { value: 'reader', label: '业务人员' },
];

function formatRoleLabel(role: 'modeler' | 'reader'): string {
  return role === 'modeler' ? '建模者' : '业务人员';
}

function formatPropertyLabel(
  row: Pick<ReleaseTargetRow, 'id' | 'name' | 'objectTypeName'>,
): string {
  const displayName = row.name.trim() || row.id;
  const objectType = row.objectTypeName?.trim();
  return objectType ? `${objectType} · ${displayName}` : displayName;
}

interface EditSensitiveReleaseDialogProps {
  target: ReleaseTargetRow | null;
  domainName: string;
  showTargetId: boolean;
  groups: readonly MemberGroup[];
  groupsReady: boolean;
  onClose: () => void;
  onSaved: () => void;
  onReloadCatalog?: () => Promise<unknown>;
}

/** 单个敏感属性放行配置弹窗：仅在服务端返回 200 且 domainId 与目录一致时允许编辑与保存，绝不伪造 r0。 */
function EditSensitiveReleaseDialog({
  target,
  domainName,
  showTargetId,
  groups,
  groupsReady,
  onClose,
  onSaved,
  onReloadCatalog,
}: EditSensitiveReleaseDialogProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const saveKey = useIdempotentKey();

  const [draft, setDraft] = useState<ReleaseDraft | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);

  const detailQuery = useQuery<{ data: SensitiveRelease; etag: string | null }>({
    queryKey: buildQueryKey('access:sensitive-release-detail', workspace.queryScope, {
      propertyId: target?.id ?? null,
    }),
    enabled: Boolean(target),
    queryFn: async ({ signal }) => {
      const response = await requestClient.get<SensitiveRelease>(
        `/api/v1/sensitive-releases/${encodeURIComponent(target?.id ?? '')}`,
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

  const handleClose = useCallback(() => {
    setDraft(null);
    setSubmitError(null);
    saveKey.resetKey();
    onClose();
  }, [onClose, saveKey]);

  const handleReload = useCallback(async () => {
    saveKey.resetKey();
    setDraft(null);
    setSubmitError(null);
    if (onReloadCatalog) {
      await onReloadCatalog();
    }
    await detailQuery.refetch();
    onSaved();
  }, [detailQuery, onReloadCatalog, onSaved, saveKey]);

  const serverData = detailQuery.data?.data ?? null;
  const isNotFound =
    detailQuery.error instanceof ApiProblemError && detailQuery.error.problem.status === 404;
  const domainMismatch = Boolean(
    target && serverData && serverData.domainId !== target.domainId,
  );
  const canEdit = Boolean(
    target &&
      serverData &&
      groupsReady &&
      !detailQuery.isPending &&
      !detailQuery.error &&
      !domainMismatch,
  );

  const activeRoles = useMemo<Array<'modeler' | 'reader'>>(() => {
    if (target && draft && draft.propertyId === target.id) {
      return draft.roles;
    }
    return serverData?.roles ?? [];
  }, [draft, serverData?.roles, target]);

  const activeGroupIds = useMemo<string[]>(() => {
    if (target && draft && draft.propertyId === target.id) {
      return draft.groupIds;
    }
    return serverData?.groupIds ?? [];
  }, [draft, serverData?.groupIds, target]);

  function toggleRole(role: 'modeler' | 'reader'): void {
    if (!target || !canEdit) {
      return;
    }
    const nextRoles = activeRoles.includes(role)
      ? activeRoles.filter((item) => item !== role)
      : [...activeRoles, role];
    setDraft({
      propertyId: target.id,
      roles: nextRoles,
      groupIds: activeGroupIds,
    });
    if (submitError && !submitError.isConflict) {
      setSubmitError(null);
    }
  }

  function toggleGroup(groupId: string): void {
    if (!target || !canEdit) {
      return;
    }
    const nextGroupIds = activeGroupIds.includes(groupId)
      ? activeGroupIds.filter((item) => item !== groupId)
      : [...activeGroupIds, groupId];
    setDraft({
      propertyId: target.id,
      roles: activeRoles,
      groupIds: nextGroupIds,
    });
    if (submitError && !submitError.isConflict) {
      setSubmitError(null);
    }
  }

  async function handleSave(): Promise<void> {
    if (submitting || !target || !detailQuery.data || !canEdit) {
      return;
    }
    if (detailQuery.data.data.domainId !== target.domainId) {
      return;
    }

    const payload: ReplaceRelease = {
      roles: [...activeRoles].sort(),
      groupIds: [...activeGroupIds].sort(),
    };
    const record = detailQuery.data;
    const key = saveKey.resolveKey(
      JSON.stringify({
        op: 'sensitive-release:set',
        propertyId: target.id,
        revision: record.data.revision,
        payload,
      }),
    );

    setSubmitting(true);
    setSubmitError(null);

    try {
      await requestClient.put<ChangeReceipt>(
        `/api/v1/sensitive-releases/${encodeURIComponent(target.id)}`,
        payload,
        {
          idempotencyKey: key,
          precondition: { kind: 'replace-collection', etag: record.etag },
        },
      );
      saveKey.resetKey();
      setDraft(null);
      show({ title: `已保存“${formatPropertyLabel(target)}”的敏感属性放行规则。`, tone: 'ok' });
      onSaved();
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
      setSubmitError(toUiError(error, '保存放行规则失败，请稍后重试。'));
    } finally {
      setSubmitting(false);
    }
  }

  const roleSet = useMemo(() => new Set(activeRoles), [activeRoles]);
  const groupSet = useMemo(() => new Set(activeGroupIds), [activeGroupIds]);

  const loadErrorInfo = useMemo<UiErrorInfo | null>(() => {
    if (!detailQuery.error || shouldIgnoreReadError(detailQuery.error)) {
      return null;
    }
    if (isNotFound) {
      const parsed = toUiError(detailQuery.error);
      return {
        message: '该敏感属性不存在、已不再标记为敏感或当前不可配置，无法编辑放行规则。',
        requestId: parsed.requestId,
        isConflict: false,
        fieldErrors: {},
      };
    }
    return toUiError(detailQuery.error, '无法读取敏感属性放行配置，请稍后重试。');
  }, [detailQuery.error, isNotFound]);

  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) {
          handleClose();
        }
      }}
      title={target ? `敏感属性放行：${formatPropertyLabel(target)}` : '配置敏感属性放行'}
      size="md"
      footer={
        <div className={styles.dialogFooter}>
          <Button kind="secondary" disabled={submitting} onClick={handleClose}>
            取消
          </Button>
          <Button
            kind="primary"
            loading={submitting}
            disabled={!canEdit}
            onClick={() => void handleSave()}
          >
            保存放行规则
          </Button>
        </div>
      }
    >
      <div className={styles.formStack}>
        {target && (
          <div className={styles.dialogMeta}>
            <span>归属分组：{domainName}</span>
            {showTargetId && <span className={styles.mono}>{target.id}</span>}
          </div>
        )}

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

        {detailQuery.isPending ? (
          <div role="status" className={styles.loadingText}>
            正在加载当前放行规则…
          </div>
        ) : loadErrorInfo ? (
          <ErrorNotice
            message={loadErrorInfo.message}
            requestId={loadErrorInfo.requestId ?? undefined}
            action={
              <Button kind="secondary" size="sm" icon={IconRefresh} onClick={() => void handleReload()}>
                重新载入
              </Button>
            }
          />
        ) : domainMismatch ? (
          <ErrorNotice
            message="服务端返回的敏感属性归属分组与当前定义目录不一致，请重新载入目录后再配置。"
            action={
              <Button kind="secondary" size="sm" icon={IconRefresh} onClick={() => void handleReload()}>
                重新载入
              </Button>
            }
          />
        ) : serverData ? (
          <>
            <fieldset className={styles.fieldset}>
              <legend className={styles.legend}>放行角色</legend>
              <div className={styles.inlineChecks}>
                {RELEASE_ROLES.map((item) => (
                  <label key={item.value} className={styles.inlineCheckLabel}>
                    <input
                      type="checkbox"
                      className={styles.checkbox}
                      checked={roleSet.has(item.value)}
                      disabled={submitting}
                      onChange={() => toggleRole(item.value)}
                    />
                    <span>{item.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <fieldset className={styles.fieldset}>
              <legend className={styles.legend}>放行成员组</legend>
              {groups.length === 0 ? (
                <EmptyState message="尚未创建成员组，可在“成员组”中新建后再放行。" />
              ) : (
                <div className={styles.checklist} role="group" aria-label="放行成员组列表">
                  {groups.map((group) => (
                    <label key={group.id} className={styles.checklistRow}>
                      <input
                        type="checkbox"
                        className={styles.checkbox}
                        checked={groupSet.has(group.id)}
                        disabled={submitting}
                        onChange={() => toggleGroup(group.id)}
                      />
                      <span className={styles.primaryText}>{group.name}</span>
                    </label>
                  ))}
                </div>
              )}
            </fieldset>
          </>
        ) : null}
      </div>
    </Dialog>
  );
}

/** 渲染敏感属性放行对象列表及编辑弹窗。 */
export function SensitiveReleasesPanel({
  sensitiveProperties,
  onReloadCatalog,
}: SensitiveReleasesPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();

  const [editTarget, setEditTarget] = useState<ReleaseTargetRow | null>(null);

  const releasesQueryKey = useMemo(
    () => buildQueryKey('access:sensitive-releases', workspace.queryScope),
    [workspace.queryScope],
  );

  const releasesQuery = useQuery({
    queryKey: releasesQueryKey,
    queryFn: ({ signal }) =>
      fetchAllPages<SensitiveRelease>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/sensitive-releases', { cursor, pageSize: 100 });
        const response = await requestClient.get<SensitiveReleasePage>(url, { signal });
        return response.data;
      }),
  });

  const domainsQuery = useQuery({
    queryKey: buildQueryKey('access:domains', workspace.queryScope),
    queryFn: ({ signal }) =>
      fetchAllPages<Domain>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/domains', { cursor, pageSize: 100 });
        const response = await requestClient.get<DomainPage>(url, { signal });
        return response.data;
      }),
  });

  const groupsQuery = useQuery({
    queryKey: buildQueryKey('access:groups', workspace.queryScope),
    queryFn: ({ signal }) =>
      fetchAllPages<MemberGroup>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/member-groups', { cursor, pageSize: 100 });
        const response = await requestClient.get<GroupPage>(url, { signal });
        return response.data;
      }),
  });

  const domainNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const domain of domainsQuery.data ?? []) {
      map.set(domain.id, domain.name);
    }
    return map;
  }, [domainsQuery.data]);

  const groupNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of groupsQuery.data ?? []) {
      map.set(group.id, group.name);
    }
    return map;
  }, [groupsQuery.data]);

  const rows = useMemo<ReleaseTargetRow[]>(() => {
    const releaseById = new Map<string, SensitiveRelease>();
    for (const release of releasesQuery.data ?? []) {
      releaseById.set(release.id, release);
    }

    const result: ReleaseTargetRow[] = [];
    const seen = new Set<string>();

    for (const prop of sensitiveProperties) {
      seen.add(prop.id);
      result.push({
        id: prop.id,
        name: prop.name,
        objectTypeName: prop.objectTypeName,
        domainId: prop.domainId,
        release: releaseById.get(prop.id) ?? null,
      });
    }

    for (const release of releasesQuery.data ?? []) {
      if (!seen.has(release.id)) {
        result.push({
          id: release.id,
          name: release.id,
          domainId: release.domainId,
          release,
        });
      }
    }

    return result;
  }, [releasesQuery.data, sensitiveProperties]);

  // 统计同分组内各显示名出现次数，仅当显示名重复且本身不是标识时补一行稳定 ID 区分
  const domainLabelCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const key = `${row.domainId}\0${formatPropertyLabel(row)}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [rows]);

  function shouldShowPropertyId(row: ReleaseTargetRow): boolean {
    const label = formatPropertyLabel(row);
    return label !== row.id && (domainLabelCounts.get(`${row.domainId}\0${label}`) ?? 0) > 1;
  }

  const refreshAll = useCallback(async () => {
    if (onReloadCatalog) {
      await onReloadCatalog();
    }
    await queryClient.invalidateQueries({ queryKey: releasesQueryKey });
    await queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey) && query.queryKey[0] === 'access:sensitive-release-detail',
    });
  }, [onReloadCatalog, queryClient, releasesQueryKey]);

  const loading = releasesQuery.isPending || domainsQuery.isPending || groupsQuery.isPending;
  const loadError = releasesQuery.error ?? domainsQuery.error ?? groupsQuery.error;

  function describeRelease(release: SensitiveRelease | null): string {
    if (!release || (release.roles.length === 0 && release.groupIds.length === 0)) {
      return '未放行（仅管理员可见）';
    }
    const parts: string[] = [];
    if (release.roles.length > 0) {
      parts.push(`角色：${release.roles.map(formatRoleLabel).join('、')}`);
    }
    if (release.groupIds.length > 0) {
      const names = release.groupIds.map((id) => groupNameById.get(id) ?? id);
      parts.push(`成员组：${names.join('、')}`);
    }
    return parts.join('；');
  }

  return (
    <section className={styles.section} aria-label="敏感属性放行">
      <div className={styles.toolbarEnd}>
        <Button
          kind="secondary"
          size="sm"
          icon={IconRefresh}
          loading={releasesQuery.isFetching && !releasesQuery.isPending}
          onClick={() => void refreshAll()}
        >
          刷新
        </Button>
      </div>

      {loading ? (
        <div role="status" className={styles.loadingText}>
          正在加载敏感属性放行配置…
        </div>
      ) : loadError && !shouldIgnoreReadError(loadError) ? (
        <ErrorNotice
          message={toUiError(loadError, '无法读取敏感属性放行列表，请稍后重试。').message}
          requestId={toUiError(loadError).requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={() => void refreshAll()}>
              重试
            </Button>
          }
        />
      ) : rows.length === 0 ? (
        <EmptyState message="当前定义目录中暂无敏感属性定义。" />
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>敏感属性</th>
                <th>归属分组</th>
                <th>放行对象</th>
                <th className={styles.alignRight}>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} data-sensitive-property-id={row.id}>
                  <td>
                    <div className={styles.primaryCell}>
                      <span className={styles.primaryText}>{formatPropertyLabel(row)}</span>
                      {shouldShowPropertyId(row) && <span className={styles.mono}>{row.id}</span>}
                    </div>
                  </td>
                  <td>
                    <span className={styles.secondaryText}>
                      {domainNameById.get(row.domainId) ?? row.domainId}
                    </span>
                  </td>
                  <td>
                    <span className={styles.secondaryText}>{describeRelease(row.release)}</span>
                  </td>
                  <td className={styles.alignRight}>
                    <div className={styles.rowActions}>
                      <Button
                        kind="secondary"
                        size="sm"
                        onClick={() => setEditTarget(row)}
                      >
                        配置放行
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <EditSensitiveReleaseDialog
        target={editTarget}
        domainName={
          editTarget ? (domainNameById.get(editTarget.domainId) ?? editTarget.domainId) : ''
        }
        showTargetId={editTarget ? shouldShowPropertyId(editTarget) : false}
        groups={groupsQuery.data ?? []}
        groupsReady={groupsQuery.isSuccess && !groupsQuery.error}
        onClose={() => setEditTarget(null)}
        onSaved={() => {
          void refreshAll();
        }}
        onReloadCatalog={onReloadCatalog}
      />
    </section>
  );
}
