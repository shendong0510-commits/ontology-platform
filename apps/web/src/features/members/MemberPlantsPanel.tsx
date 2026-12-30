// 成员范围授权面板（管理员）：须显式选择目标成员后再加载修改，以不透明 ID 持久化所选分组与成员到 URL，切换分组清空旧选项并跟随工作台分组。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'react-router';
import { useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import type {
  Candidate,
  CandidatePage,
  ChangeReceipt,
  Domain,
  DomainPage,
  Plant,
  PlantPage,
  PlantSet,
  ReplacePlants,
} from '../../shared/api/generated';
import { buildQueryKey } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconRefresh } from '../../shared/ui/icons';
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
import styles from './MembersCommon.module.css';

export interface MemberPlantsPanelProps {
  onGoToPlants?: () => void;
}

interface PlantSetRecord {
  data: PlantSet;
  etag: string | null;
}

interface PlantGrantDraft {
  signature: string;
  plantIds: string[];
}

function sameIdSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const set = new Set(left);
  return right.every((id) => set.has(id));
}

/** 渲染各人在各分组内的范围授权配置界面。 */
export function MemberPlantsPanel({ onGoToPlants }: MemberPlantsPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const saveKey = useIdempotentKey();

  const [draft, setDraft] = useState<PlantGrantDraft | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const prevWorkspaceDomainRef = useRef(workspace.selectedDomainValue);

  const domainsQuery = useQuery({
    queryKey: buildQueryKey('access:domains', workspace.queryScope),
    queryFn: ({ signal }) =>
      fetchAllPages<Domain>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/domains', { cursor, pageSize: 100 });
        const response = await requestClient.get<DomainPage>(url, { signal });
        return response.data;
      }),
  });

  const candidatesQuery = useQuery({
    queryKey: buildQueryKey('access:candidates', workspace.queryScope, { scope: 'member-plants' }),
    queryFn: ({ signal }) =>
      fetchAllPages<Candidate>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/members/candidates', { cursor, pageSize: 100 });
        const response = await requestClient.get<CandidatePage>(url, { signal });
        return response.data;
      }),
  });

  const plantsQuery = useQuery({
    queryKey: buildQueryKey('access:plants', workspace.queryScope),
    queryFn: ({ signal }) =>
      fetchAllPages<Plant>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/plants', { cursor, pageSize: 100 });
        const response = await requestClient.get<PlantPage>(url, { signal });
        return response.data;
      }),
  });

  const domains = useMemo(() => domainsQuery.data ?? [], [domainsQuery.data]);
  const candidates = useMemo(() => candidatesQuery.data ?? [], [candidatesQuery.data]);
  const plants = useMemo(() => plantsQuery.data ?? [], [plantsQuery.data]);

  // 切换工作台侧栏分组时清掉旧范围授权选项并让默认分组跟随新工作台分组，防止误写；412 重挂不触发此分支
  useEffect(() => {
    if (prevWorkspaceDomainRef.current === workspace.selectedDomainValue) {
      return;
    }
    prevWorkspaceDomainRef.current = workspace.selectedDomainValue;
    setDraft(null);
    setSubmitError(null);
    saveKey.resetKey();
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('grantDomain');
        next.delete('grantMember');
        return next;
      },
      { replace: true },
    );
  }, [saveKey, setSearchParams, workspace.selectedDomainValue]);

  const rawGrantDomain = searchParams.get('grantDomain')?.trim() || null;
  const rawGrantMember = searchParams.get('grantMember')?.trim() || null;

  const defaultDomainId = useMemo<string | null>(() => {
    if (domains.length === 0) {
      return null;
    }
    const preferred =
      (workspace.activeDomain &&
        domains.find((domain) => domain.id === workspace.activeDomain?.id)) ??
      domains.find((domain) => !domain.isPublic) ??
      domains[0];
    return preferred?.id ?? null;
  }, [domains, workspace.activeDomain]);

  const isGrantDomainInvalid = Boolean(
    rawGrantDomain && domainsQuery.isSuccess && !domains.some((d) => d.id === rawGrantDomain),
  );
  const isGrantMemberInvalid = Boolean(
    rawGrantMember &&
      candidatesQuery.isSuccess &&
      !candidates.some((candidate) => candidate.id === rawGrantMember),
  );

  const effectiveDomainId = useMemo<string | null>(() => {
    if (rawGrantDomain) {
      return domainsQuery.isSuccess && domains.some((d) => d.id === rawGrantDomain)
        ? rawGrantDomain
        : null;
    }
    return defaultDomainId;
  }, [defaultDomainId, domains, domainsQuery.isSuccess, rawGrantDomain]);

  const effectiveMemberId = useMemo<string | null>(() => {
    if (!rawGrantMember) {
      return null;
    }
    return candidatesQuery.isSuccess &&
      candidates.some((candidate) => candidate.id === rawGrantMember)
      ? rawGrantMember
      : null;
  }, [candidates, candidatesQuery.isSuccess, rawGrantMember]);

  const targetSignature =
    effectiveDomainId && effectiveMemberId ? `${effectiveDomainId}:${effectiveMemberId}` : null;

  const grantQueryKey = useMemo(
    () =>
      buildQueryKey('access:member-plants', workspace.queryScope, {
        domainId: effectiveDomainId,
        memberId: effectiveMemberId,
      }),
    [workspace.queryScope, effectiveDomainId, effectiveMemberId],
  );

  const grantQuery = useQuery<PlantSetRecord>({
    queryKey: grantQueryKey,
    enabled: Boolean(effectiveDomainId && effectiveMemberId),
    queryFn: async ({ signal }) => {
      const url = buildUrlWithQuery(
        `/api/v1/members/${encodeURIComponent(effectiveMemberId ?? '')}/plants`,
        { domain: effectiveDomainId ?? '' },
      );
      const response = await requestClient.get<PlantSet>(url, { signal });
      return {
        data: response.data,
        etag:
          response.data.revision > 0
            ? (response.meta.etag ?? formatRevisionEtag(response.data.revision))
            : null,
      };
    },
  });

  const handleReload = useCallback(async () => {
    saveKey.resetKey();
    setDraft(null);
    setSubmitError(null);
    await grantQuery.refetch();
  }, [grantQuery, saveKey]);

  const domainOptions = useMemo<SelectOption<string>[]>(
    () =>
      domains.map((domain) => ({
        value: domain.id,
        label:
          domain.isPublic && domain.name.trim() !== '公共分组'
            ? `${domain.name}（公共分组）`
            : domain.name,
      })),
    [domains],
  );

  const memberOptions = useMemo<SelectOption<string>[]>(
    () =>
      candidates.map((candidate) => ({
        value: candidate.id,
        label: candidate.name,
        description: candidate.email ?? undefined,
      })),
    [candidates],
  );

  const activePlantIds = useMemo<string[]>(() => {
    if (targetSignature && draft && draft.signature === targetSignature) {
      return draft.plantIds;
    }
    return grantQuery.data?.data.plantIds ?? [];
  }, [draft, grantQuery.data?.data.plantIds, targetSignature]);

  const selectedSet = useMemo(() => new Set(activePlantIds), [activePlantIds]);

  const isDirty = useMemo(() => {
    if (!targetSignature || !grantQuery.data || !draft || draft.signature !== targetSignature) {
      return false;
    }
    return !sameIdSet(draft.plantIds, grantQuery.data.data.plantIds);
  }, [draft, grantQuery.data, targetSignature]);

  function handleDomainSelect(nextDomainId: string | null): void {
    setDraft(null);
    setSubmitError(null);
    saveKey.resetKey();
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (nextDomainId) {
          next.set('grantDomain', nextDomainId);
        } else {
          next.delete('grantDomain');
        }
        // 切换目标分组时清除已选成员与旧授权，避免把旧勾选误写到新分组
        next.delete('grantMember');
        return next;
      },
      { replace: true },
    );
  }

  function handleMemberSelect(nextMemberId: string | null): void {
    setDraft(null);
    setSubmitError(null);
    saveKey.resetKey();
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (effectiveDomainId) {
          next.set('grantDomain', effectiveDomainId);
        }
        if (nextMemberId) {
          next.set('grantMember', nextMemberId);
        } else {
          next.delete('grantMember');
        }
        return next;
      },
      { replace: true },
    );
  }

  function handleClearInvalidParams(clearDomain: boolean, clearMember: boolean): void {
    setDraft(null);
    setSubmitError(null);
    saveKey.resetKey();
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (clearDomain) {
          next.delete('grantDomain');
        }
        if (clearMember) {
          next.delete('grantMember');
        }
        return next;
      },
      { replace: true },
    );
  }

  function updateDraft(nextPlantIds: string[]): void {
    if (!targetSignature) {
      return;
    }
    setDraft({ signature: targetSignature, plantIds: nextPlantIds });
    if (submitError && !submitError.isConflict) {
      setSubmitError(null);
    }
  }

  function togglePlant(plantId: string): void {
    const nextPlantIds = activePlantIds.includes(plantId)
      ? activePlantIds.filter((id) => id !== plantId)
      : [...activePlantIds, plantId];
    updateDraft(nextPlantIds);
  }

  async function handleSave(): Promise<void> {
    if (
      submitting ||
      !effectiveDomainId ||
      !effectiveMemberId ||
      !grantQuery.data ||
      grantQuery.isFetching ||
      !plantsQuery.isSuccess ||
      Boolean(plantsQuery.error) ||
      isGrantDomainInvalid ||
      isGrantMemberInvalid
    ) {
      return;
    }

    const sortedPlantIds = [...activePlantIds].sort();
    const payload: ReplacePlants = { plantIds: sortedPlantIds };
    const record = grantQuery.data;
    const key = saveKey.resolveKey(
      JSON.stringify({
        op: 'member-plants:set',
        domainId: effectiveDomainId,
        memberId: effectiveMemberId,
        revision: record.data.revision,
        payload,
      }),
    );

    setSubmitting(true);
    setSubmitError(null);

    try {
      const url = buildUrlWithQuery(
        `/api/v1/members/${encodeURIComponent(effectiveMemberId)}/plants`,
        { domain: effectiveDomainId },
      );
      await requestClient.put<ChangeReceipt>(url, payload, {
        idempotencyKey: key,
        precondition: { kind: 'replace-collection', etag: record.etag },
      });

      saveKey.resetKey();
      setDraft(null);
      await queryClient.invalidateQueries({ queryKey: grantQueryKey });
      await grantQuery.refetch();
      show({ title: '已保存成员范围授权。', tone: 'ok' });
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
      setSubmitError(toUiError(error, '保存成员范围授权失败，请稍后重试。'));
    } finally {
      setSubmitting(false);
    }
  }

  const baseLoading = domainsQuery.isPending || candidatesQuery.isPending || plantsQuery.isPending;
  const baseError = domainsQuery.error ?? candidatesQuery.error ?? plantsQuery.error;

  return (
    <section className={styles.section} aria-label="成员范围授权">
      {baseLoading ? (
        <div role="status" className={styles.loadingText}>
          正在加载分组、成员与范围值清单…
        </div>
      ) : baseError && !shouldIgnoreReadError(baseError) ? (
        <ErrorNotice
          message={toUiError(baseError, '无法加载范围授权基础数据，请稍后重试。').message}
          requestId={toUiError(baseError).requestId ?? undefined}
          action={
            <Button
              kind="secondary"
              size="sm"
              icon={IconRefresh}
              onClick={() => {
                void domainsQuery.refetch();
                void candidatesQuery.refetch();
                void plantsQuery.refetch();
              }}
            >
              重试
            </Button>
          }
        />
      ) : plants.length === 0 ? (
        <EmptyState
          message="尚未添加范围值。"
          action={
            onGoToPlants ? (
              <Button kind="primary" size="sm" onClick={onGoToPlants}>
                前往维护范围值清单
              </Button>
            ) : undefined
          }
        />
      ) : domains.length === 0 ? (
        <EmptyState message="当前没有可选择的分组。" />
      ) : candidates.length === 0 ? (
        <EmptyState message="当前没有可授权的在用成员。" />
      ) : (
        <div className={styles.grantArea}>
          <div className={styles.selectorGrid}>
            <Select
              label="分组"
              placeholder="请选择分组"
              options={domainOptions}
              value={effectiveDomainId}
              onValueChange={handleDomainSelect}
              disabled={submitting}
            />
            <Select
              label="成员"
              placeholder="请选择目标成员"
              options={memberOptions}
              value={effectiveMemberId}
              onValueChange={handleMemberSelect}
              disabled={submitting || !effectiveDomainId}
            />
          </div>

          {isGrantDomainInvalid && (
            <ErrorNotice
              message="地址中指定的分组不存在或不可访问，请重新选择分组。"
              action={
                <Button
                  kind="secondary"
                  size="sm"
                  onClick={() => handleClearInvalidParams(true, true)}
                >
                  重置分组
                </Button>
              }
            />
          )}

          {!isGrantDomainInvalid && isGrantMemberInvalid && (
            <ErrorNotice
              message="地址中指定的成员不存在、已停用或不可授权，请重新选择目标成员。"
              action={
                <Button
                  kind="secondary"
                  size="sm"
                  onClick={() => handleClearInvalidParams(false, true)}
                >
                  重新选择成员
                </Button>
              }
            />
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

          {isGrantDomainInvalid ||
          isGrantMemberInvalid ||
          !effectiveDomainId ||
          !effectiveMemberId ? null : grantQuery.isPending ? (
            <div role="status" className={styles.loadingText}>
              正在加载该成员的授权范围…
            </div>
          ) : grantQuery.error && !shouldIgnoreReadError(grantQuery.error) ? (
            <ErrorNotice
              message={toUiError(grantQuery.error, '无法读取成员范围授权，请稍后重试。').message}
              requestId={toUiError(grantQuery.error).requestId ?? undefined}
              action={
                <Button kind="secondary" size="sm" icon={IconRefresh} onClick={() => void handleReload()}>
                  重试
                </Button>
              }
            />
          ) : (
            <>
              <div className={styles.checklistToolbar}>
                <span className={styles.checklistMeta}>
                  已选 {activePlantIds.length} / {plants.length} 项
                </span>
                <div className={styles.checklistActions}>
                  <Button
                    kind="ghost"
                    size="sm"
                    icon={IconRefresh}
                    disabled={submitting}
                    loading={grantQuery.isFetching && !grantQuery.isPending}
                    onClick={() => void handleReload()}
                  >
                    刷新
                  </Button>
                  <Button
                    kind="ghost"
                    size="sm"
                    disabled={submitting || activePlantIds.length === plants.length}
                    onClick={() => updateDraft(plants.map((plant) => plant.id))}
                  >
                    全选
                  </Button>
                  <Button
                    kind="ghost"
                    size="sm"
                    disabled={submitting || activePlantIds.length === 0}
                    onClick={() => updateDraft([])}
                  >
                    清空
                  </Button>
                </div>
              </div>

              <div className={styles.checklist} role="group" aria-label="可访问的范围值">
                {plants.map((plant) => (
                  <label key={plant.id} className={styles.checklistRow}>
                    <input
                      type="checkbox"
                      className={styles.checkbox}
                      checked={selectedSet.has(plant.id)}
                      disabled={submitting || grantQuery.isFetching}
                      onChange={() => togglePlant(plant.id)}
                    />
                    <span className={styles.checklistText}>
                      <span className={styles.primaryText}>{plant.name}</span>
                      <span className={styles.mono}>{plant.key}</span>
                    </span>
                  </label>
                ))}
              </div>

              <div className={styles.panelFooter}>
                {isDirty && (
                  <span className={styles.checklistMeta}>有尚未保存的更改</span>
                )}
                <div className={styles.toolbarRight}>
                  <Button
                    kind="secondary"
                    disabled={submitting || !isDirty}
                    onClick={() => {
                      setDraft(null);
                      setSubmitError(null);
                    }}
                  >
                    还原
                  </Button>
                  <Button
                    kind="primary"
                    loading={submitting}
                    disabled={!grantQuery.data || grantQuery.isFetching}
                    onClick={() => void handleSave()}
                  >
                    保存范围授权
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
