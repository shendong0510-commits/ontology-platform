// 对象类型与属性的恢复使用、申请移除与单项草稿撤回确认弹窗。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ReactElement,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link } from 'react-router';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import {
  type ActiveChangeContextValue,
  useWorkspace,
  type WritableChangeContext,
} from '../../../app/WorkspaceContext';
import { formatChangeTimestamp, resolveDomainName } from '../../../shared/api/changes';
import {
  buildDefinitionNavigationPath,
  canReadModelingForDomainId,
  type DefinitionStatus,
  invalidateDefinitionAfterDraftChange,
  notifyDefinitionDraftCleared,
  removeDefinitionDraft,
  withdrawDefinitionDraft,
} from '../../../shared/api/definitions';
import {
  buildReusableUsesQueryKey,
  type DefinitionHits,
  listDefinitionUses,
} from '../../../shared/api/reusable';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
} from '../../../shared/api/requests';
import { invalidateReviewQueries } from '../../../shared/api/reviews';
import {
  buildDefinitionUsageQueryKey,
  type DefinitionUsage,
  getDefinitionUsage,
} from '../../../shared/api/usage';
import { Button } from '../../../shared/ui/Button';
import { Dialog } from '../../../shared/ui/Dialog';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import type {
  PublishedDefinitionBaselineState,
  PublishedPropertyBaseline,
} from '../hooks/usePublishedDefinitionBaseline';
import { evaluateRemovalEligibility } from '../model/deprecation';
import type { EditableObjectDraft, EditableProperty } from '../model/draftModel';
import { classifyPropertyUsesImpact } from '../model/propertyRemoval';
import styles from './RetireObjectDialogs.module.css';

const DEFINITION_HIT_KIND_LABELS: Record<string, string> = {
  objectType: '对象类型',
  linkType: '关系',
  interface: '接口',
  sharedProperty: '共享属性',
  valueType: '值类型',
  function: '函数',
  actionType: '行动',
};

const COUNT_FORMATTER = new Intl.NumberFormat('zh-CN');

function toReadableProblem(error: unknown, fallback: string): ParsedProblem {
  if (error instanceof ApiProblemError) {
    return error.problem;
  }
  const parsed = parseProblem(null);
  return {
    ...parsed,
    title: fallback,
    detail: error instanceof Error && error.message ? error.message : fallback,
  };
}

export interface RestoreActiveDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly targetKind: 'objectType' | 'property';
  readonly targetName: string;
  readonly finalFocus?: RefObject<HTMLElement | null>;
  readonly onConfirm: () => void;
}

/** 确认将已停用的对象类型或属性恢复为正式状态（不假设原状态为试用）。 */
export function RestoreActiveDialog({
  open,
  onOpenChange,
  targetName,
  finalFocus,
  onConfirm,
}: RestoreActiveDialogProps): ReactElement {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={`恢复「${targetName}」`}
      size="sm"
      finalFocus={finalFocus}
      footer={
        <div className={styles.footer}>
          <Button size="sm" kind="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            size="sm"
            kind="primary"
            data-testid="restore-active-confirm"
            onClick={() => {
              onConfirm();
              onOpenChange(false);
            }}
          >
            恢复为正式
          </Button>
        </div>
      }
    >
      <div className={styles.body}>
        <p className={styles.lead}>恢复为正式，清除停用信息。</p>
      </div>
    </Dialog>
  );
}

export interface RemoveObjectDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly stableId: string;
  readonly objectName: string;
  readonly draftStatus: DefinitionStatus;
  readonly itemEtag: string | null;
  readonly isSaveInFlight: boolean;
  readonly baseline: PublishedDefinitionBaselineState;
  readonly activeChange: ActiveChangeContextValue;
  readonly writableChange: WritableChangeContext;
  readonly finalFocus?: RefObject<HTMLElement | null>;
  readonly onBeforeMutate: () => void;
  readonly onSwitchToDeprecate?: () => void;
  readonly onRemoved: () => void;
}

/** 申请移除已发布对象类型：先核对已发布状态与到期日，展示真实可见引用和使用情况，再按单项条件提交移除申请。 */
export function RemoveObjectDialog({
  open,
  onOpenChange,
  stableId,
  objectName,
  draftStatus,
  itemEtag,
  isSaveInFlight,
  baseline,
  activeChange,
  writableChange,
  finalFocus,
  onBeforeMutate,
  onSwitchToDeprecate,
  onRemoved,
}: RemoveObjectDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const { queryScope } = workspace;

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<ParsedProblem | null>(null);
  const [versionStale, setVersionStale] = useState(false);
  const idempotencyKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      setSubmitting(false);
      setSubmitError(null);
      setVersionStale(false);
      idempotencyKeyRef.current = null;
    }
  }, [open, stableId, itemEtag]);

  const eligibility = useMemo(
    () =>
      evaluateRemovalEligibility({
        isPublished: baseline.isPublished,
        publishedStatus: baseline.publishedStatus,
        publishedDeprecation: baseline.publishedDeprecation,
        businessTimezone: session.settings.businessTimezone,
        targetKind: 'objectType',
      }),
    [
      baseline.isPublished,
      baseline.publishedStatus,
      baseline.publishedDeprecation,
      session.settings.businessTimezone,
    ],
  );

  const canCheckReferences = open && baseline.status === 'ready' && eligibility.eligible;

  const usesQuery = useQuery<DefinitionHits>({
    queryKey: buildReusableUsesQueryKey(
      queryScope,
      stableId,
      {
        changeId: writableChange.id,
        view: 'direct',
        cursor: null,
        pageSize: 20,
      },
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: canCheckReferences,
    staleTime: 15_000,
    retry: false,
    queryFn: ({ signal }) =>
      listDefinitionUses(
        requestClient,
        stableId,
        {
          change: writableChange.id,
          view: 'direct',
          pageSize: 20,
        },
        signal,
      ),
  });

  const usageQuery = useQuery<DefinitionUsage>({
    queryKey: buildDefinitionUsageQueryKey(queryScope, stableId),
    enabled: canCheckReferences && baseline.isPublished,
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) => getDefinitionUsage(requestClient, stableId, signal),
  });

  const usesError =
    usesQuery.error && !isAbortOrStaleError(usesQuery.error)
      ? toReadableProblem(usesQuery.error, '读取引用情况失败，请重试。')
      : null;

  const usageError =
    usageQuery.error && !isAbortOrStaleError(usageQuery.error)
      ? toReadableProblem(usageQuery.error, '暂无法读取近 30 天使用情况。')
      : null;

  const visibleUses = useMemo(
    () => (usesQuery.data?.items ?? []).filter((item) => !item.previousOnly),
    [usesQuery.data],
  );

  const handleConfirmRemove = async (): Promise<void> => {
    if (submitting || isSaveInFlight || !eligibility.eligible || versionStale) {
      return;
    }
    onBeforeMutate();
    setSubmitting(true);
    setSubmitError(null);

    const capturedScopeKey = activeChange.scopeKey;
    const capturedMemberId = session.member.id;
    const capturedAuthzGen = session.authzGeneration;
    const capturedQueryScope = queryScope;
    const target = writableChange.captureSaveTarget();
    const idempotencyKey = idempotencyKeyRef.current ?? createIdempotencyKey();
    idempotencyKeyRef.current = idempotencyKey;

    try {
      const result = await removeDefinitionDraft(requestClient, writableChange.id, stableId, {
        precondition: itemEtag
          ? { kind: 'existing-draft', etag: itemEtag }
          : { kind: 'first-draft' },
        idempotencyKey,
      });

      notifyDefinitionDraftCleared({
        memberId: capturedMemberId,
        authzGeneration: capturedAuthzGen,
        changeId: result.receipt.changeId,
        stableId,
      });
      await Promise.all([
        invalidateDefinitionAfterDraftChange(
          queryClient,
          capturedQueryScope,
          result.receipt.changeId,
          stableId,
        ),
        invalidateReviewQueries(queryClient, capturedQueryScope, {
          changeId: result.receipt.changeId,
        }),
      ]);

      if (!mountedRef.current || !activeChange.isScopeCurrent(capturedScopeKey)) {
        return;
      }

      writableChange.applyChangeReceipt(
        { id: result.receipt.changeId, revision: result.receipt.changeRevision },
        target,
      );
      setSubmitting(false);
      onOpenChange(false);
      onRemoved();
    } catch (caught: unknown) {
      if (isAbortOrStaleError(caught) || !mountedRef.current) {
        return;
      }
      setSubmitting(false);
      if (caught instanceof ApiProblemError && caught.problem.status === 412) {
        idempotencyKeyRef.current = null;
        setVersionStale(true);
        setSubmitError({
          ...caught.problem,
          detail: '该对象类型在确认期间刚被更新，未执行移除。请关闭弹窗核对最新内容后再操作。',
        });
        return;
      }
      if (caught instanceof ApiProblemError && caught.problem.status < 500 && caught.problem.status !== 408 && caught.problem.status !== 429) {
        idempotencyKeyRef.current = null;
      }
      setSubmitError(toReadableProblem(caught, '申请移除失败，请重试。'));
    }
  };

  const renderUsageFact = (): ReactElement => {
    if (usageQuery.isPending) {
      return <span className={styles.usageMuted}>正在读取近 30 天使用情况…</span>;
    }
    if (usageError) {
      if (usageError.status === 403) {
        return <span className={styles.usageMuted}>当前无权查看近 30 天使用情况。</span>;
      }
      return (
        <div className={styles.inlineActionRow}>
          <span className={styles.usageMuted}>{usageError.detail || '暂无法读取使用情况'}</span>
          <Button
            size="sm"
            kind="ghost"
            onClick={() => {
              void usageQuery.refetch();
            }}
          >
            重试
          </Button>
        </div>
      );
    }
    const usage = usageQuery.data?.usage ?? null;
    if (usage === null) {
      return <span className={styles.usageMuted}>尚未汇总</span>;
    }
    const asOfText = formatChangeTimestamp(usage.asOf, session.settings.businessTimezone);
    if (
      usage.reads === 0 &&
      usage.writes === 0 &&
      usage.members === 0 &&
      usage.applicationCount === 0
    ) {
      return (
        <span className={styles.usageMuted}>
          无使用记录{asOfText ? `（截至 ${asOfText}）` : ''}
        </span>
      );
    }
    return (
      <div className={styles.usageRow}>
        <span>读取 {COUNT_FORMATTER.format(usage.reads)} 次</span>
        <span>行动写入 {COUNT_FORMATTER.format(usage.writes)} 次</span>
        <span>应用 {COUNT_FORMATTER.format(usage.applicationCount)} 个</span>
        {asOfText && <span className={styles.usageMuted}>截至 {asOfText}</span>}
      </div>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) {
          onOpenChange(nextOpen);
        }
      }}
      title={`移除「${objectName}」`}
      size="md"
      finalFocus={finalFocus}
      footer={
        <div className={styles.footer}>
          <Button
            size="sm"
            kind="secondary"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          {baseline.status === 'ready' && !eligibility.eligible && eligibility.needsDeprecationFirst && draftStatus !== 'deprecated' && onSwitchToDeprecate && (
            <Button
              size="sm"
              kind="primary"
              data-testid="remove-switch-to-deprecate"
              onClick={() => {
                onOpenChange(false);
                onSwitchToDeprecate();
              }}
            >
              去停用
            </Button>
          )}
          {baseline.status === 'ready' && eligibility.eligible && (
            <Button
              size="sm"
              kind="danger"
              loading={submitting}
              disabled={isSaveInFlight || versionStale}
              data-testid="remove-object-confirm"
              onClick={() => {
                void handleConfirmRemove();
              }}
            >
              加入待移除
            </Button>
          )}
        </div>
      }
    >
      <div className={styles.body}>
        {baseline.status === 'loading' ? (
          <p className={styles.note} role="status">
            正在核对已发布状态…
          </p>
        ) : baseline.status === 'error' ? (
          <ErrorNotice
            message="暂无法确认已发布状态，无法判定是否满足移除条件。"
            action={
              <Button size="sm" kind="secondary" onClick={baseline.refetch}>
                重试
              </Button>
            }
          />
        ) : !eligibility.eligible ? (
          <div className={styles.blockedBox} role="status" data-testid="remove-object-blocked">
            <p className={styles.blockedText}>{eligibility.reason}</p>
          </div>
        ) : (
          <>
            <p className={styles.lead}>发布后移除。</p>

            {isSaveInFlight && (
              <p className={styles.note} role="status">
                正在保存草稿，完成后可继续移除。
              </p>
            )}

            <div className={styles.section}>
              <h4 className={styles.sectionTitle}>当前可见引用</h4>
              {usesQuery.isPending ? (
                <span className={styles.usageMuted} role="status">
                  正在读取可见引用…
                </span>
              ) : usesError ? (
                <ErrorNotice
                  message={usesError.detail || usesError.title}
                  requestId={usesError.requestId ?? undefined}
                  action={
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => {
                        void usesQuery.refetch();
                      }}
                    >
                      重试
                    </Button>
                  }
                />
              ) : visibleUses.length === 0 ? (
                <span className={styles.usageMuted} data-testid="remove-object-visible-uses-empty">
                  当前可见范围内无引用。
                </span>
              ) : (
                <>
                  <ul className={styles.factList} data-testid="remove-object-visible-uses">
                    {visibleUses.map((hit) => {
                      const targetHref = buildDefinitionNavigationPath({
                        kind: hit.kind,
                        id: hit.id,
                        domainId: hit.domainId,
                        changeId: writableChange.id,
                        visibleDomains: session.domains,
                        buildPathWithDomain: workspace.buildPathWithDomain,
                      });
                      return (
                        <li key={hit.id} className={styles.factItem}>
                          <span className={styles.factMain}>
                            {targetHref ? (
                              <Link
                                to={targetHref}
                                className={styles.factLink}
                                data-testid="remove-object-use-link"
                                onClick={() => onOpenChange(false)}
                              >
                                {hit.name}
                              </Link>
                            ) : (
                              <span className={styles.factName}>{hit.name}</span>
                            )}
                            <span className={styles.factKind}>
                              {DEFINITION_HIT_KIND_LABELS[hit.kind] ?? hit.kind}
                            </span>
                          </span>
                          <span className={styles.factDomain}>
                            {resolveDomainName(session.domains, hit.domainId)}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  {usesQuery.data?.next && (
                    <span className={styles.usageMuted}>
                      仅显示前 {visibleUses.length} 项可见引用。
                    </span>
                  )}
                </>
              )}
            </div>

            <div className={styles.section}>
              <h4 className={styles.sectionTitle}>近 30 天使用</h4>
              {renderUsageFact()}
            </div>

            {submitError && (
              <ErrorNotice
                message={submitError.detail || submitError.title}
                requestId={submitError.requestId ?? undefined}
              />
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

export interface WithdrawObjectDraftDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly stableId: string;
  readonly objectName: string;
  readonly itemEtag: string;
  readonly isPublished: boolean;
  readonly hasUnsavedChanges: boolean;
  readonly isSaveInFlight: boolean;
  readonly activeChange: ActiveChangeContextValue;
  readonly writableChange: WritableChangeContext;
  readonly finalFocus?: RefObject<HTMLElement | null>;
  readonly onBeforeMutate: () => void;
  readonly onWithdrawn: () => void;
}

/** 撤回当前改动单中单个对象的全部未发布修改（不放弃整张改动单）。 */
export function WithdrawObjectDraftDialog({
  open,
  onOpenChange,
  stableId,
  objectName,
  itemEtag,
  isPublished,
  hasUnsavedChanges,
  isSaveInFlight,
  activeChange,
  writableChange,
  finalFocus,
  onBeforeMutate,
  onWithdrawn,
}: WithdrawObjectDraftDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const { queryScope } = workspace;

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<ParsedProblem | null>(null);
  const [versionStale, setVersionStale] = useState(false);
  const idempotencyKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      setSubmitting(false);
      setSubmitError(null);
      setVersionStale(false);
      idempotencyKeyRef.current = null;
    }
  }, [open, stableId, itemEtag]);

  const handleConfirmWithdraw = async (): Promise<void> => {
    if (submitting || isSaveInFlight || versionStale) {
      return;
    }
    onBeforeMutate();
    setSubmitting(true);
    setSubmitError(null);

    const capturedScopeKey = activeChange.scopeKey;
    const capturedMemberId = session.member.id;
    const capturedAuthzGen = session.authzGeneration;
    const capturedQueryScope = queryScope;
    const target = writableChange.captureSaveTarget();
    const idempotencyKey = idempotencyKeyRef.current ?? createIdempotencyKey();
    idempotencyKeyRef.current = idempotencyKey;

    try {
      const result = await withdrawDefinitionDraft(requestClient, writableChange.id, stableId, {
        etag: itemEtag,
        idempotencyKey,
      });

      notifyDefinitionDraftCleared({
        memberId: capturedMemberId,
        authzGeneration: capturedAuthzGen,
        changeId: result.withdrawal.changeId,
        stableId,
      });
      await Promise.all([
        invalidateDefinitionAfterDraftChange(
          queryClient,
          capturedQueryScope,
          result.withdrawal.changeId,
          stableId,
        ),
        invalidateReviewQueries(queryClient, capturedQueryScope, {
          changeId: result.withdrawal.changeId,
        }),
      ]);

      if (!mountedRef.current || !activeChange.isScopeCurrent(capturedScopeKey)) {
        return;
      }

      writableChange.applyChangeReceipt(
        { id: result.withdrawal.changeId, revision: result.withdrawal.changeRevision },
        target,
      );
      setSubmitting(false);
      onOpenChange(false);
      onWithdrawn();
    } catch (caught: unknown) {
      if (isAbortOrStaleError(caught) || !mountedRef.current) {
        return;
      }
      setSubmitting(false);
      if (caught instanceof ApiProblemError && caught.problem.status === 412) {
        idempotencyKeyRef.current = null;
        setVersionStale(true);
        setSubmitError({
          ...caught.problem,
          detail: '该对象类型在确认期间刚被更新，未执行撤回。请关闭弹窗并核对最新内容。',
        });
        return;
      }
      if (caught instanceof ApiProblemError && caught.problem.status < 500 && caught.problem.status !== 408 && caught.problem.status !== 429) {
        idempotencyKeyRef.current = null;
      }
      setSubmitError(toReadableProblem(caught, '撤回本项改动失败，请重试。'));
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) {
          onOpenChange(nextOpen);
        }
      }}
      title={`撤回「${objectName}」的本单改动`}
      size="sm"
      finalFocus={finalFocus}
      footer={
        <div className={styles.footer}>
          <Button
            size="sm"
            kind="secondary"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            size="sm"
            kind="danger"
            loading={submitting}
            disabled={isSaveInFlight || versionStale}
            data-testid="withdraw-object-draft-confirm"
            onClick={() => {
              void handleConfirmWithdraw();
            }}
          >
            撤回修改
          </Button>
        </div>
      }
    >
      <div className={styles.body}>
        <p className={styles.lead}>
          {isPublished
            ? '撤回后将丢弃这项的全部草稿修改，恢复当前发布的版本。'
            : '撤回后将删除这项未发布的新建草稿。'}
        </p>
        {hasUnsavedChanges && (
          <p className={styles.note}>尚未保存的本地输入也会一并清除。</p>
        )}
        {isSaveInFlight && (
          <p className={styles.note} role="status">
            正在保存草稿，完成后可继续撤回。
          </p>
        )}
        {submitError && (
          <ErrorNotice
            message={submitError.detail || submitError.title}
            requestId={submitError.requestId ?? undefined}
          />
        )}
      </div>
    </Dialog>
  );
}

export interface RemovePropertyDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly draft: EditableObjectDraft;
  readonly property: EditableProperty;
  readonly publishedBaseline: PublishedPropertyBaseline | null;
  readonly changeId?: string | null;
  readonly isPrimaryKey: boolean;
  readonly isTitle: boolean;
  readonly isPlantProperty: boolean;
  readonly onSwitchToDeprecate?: () => void;
  readonly onConfirmRemove: () => void;
}

/** 确认移除或删除已保存属性：核对主键/标题/范围属性保护、停用到期条件、同对象内引用及单属性 /uses?view=impact 影响范围。 */
export function RemovePropertyDialog({
  open,
  onOpenChange,
  draft,
  property,
  publishedBaseline,
  changeId = null,
  isPrimaryKey,
  isTitle,
  isPlantProperty,
  onSwitchToDeprecate,
  onConfirmRemove,
}: RemovePropertyDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const propName = property.name.trim() || property.apiName.trim() || '未命名属性';
  const isPublishedProperty = Boolean(publishedBaseline);
  const propertyStableId = property.stableId?.trim() || null;
  const canReadModeling = canReadModelingForDomainId(session, draft.domainId);

  const keyRoleReasons = useMemo(() => {
    const reasons: string[] = [];
    if (isPrimaryKey) {
      reasons.push(
        isPublishedProperty
          ? '该属性是当前对象类型的主键，不可移除。'
          : '该属性当前被指定为主键，删除后需重新指定主键。',
      );
    }
    if (isTitle) {
      reasons.push(
        isPublishedProperty
          ? '该属性当前被指定为对象标题，请先在来源与数据范围中改选其他标题属性。'
          : '该属性当前被指定为对象标题，删除后需改选其他标题属性。',
      );
    }
    if (isPlantProperty) {
      reasons.push(
        isPublishedProperty
          ? '请先改选范围属性。'
          : '删除后需重新指定范围属性。',
      );
    }
    return reasons;
  }, [isPublishedProperty, isPrimaryKey, isTitle, isPlantProperty]);

  const keyBlockingReasons = isPublishedProperty ? keyRoleReasons : [];

  const internalReferences = useMemo(() => {
    if (!propertyStableId) {
      return [];
    }
    const refs: string[] = [];
    for (const other of draft.properties) {
      if (other.rowKey === property.rowKey) {
        continue;
      }
      const otherLabel = other.name.trim() || other.apiName.trim() || '其他属性';
      if (other.unitFromProperty === propertyStableId) {
        refs.push(`属性「${otherLabel}」将其设为计量单位来源`);
      }
      if (other.plannedTimeOf === propertyStableId) {
        refs.push(`属性「${otherLabel}」将其设为对应计划时间`);
      }
    }
    if (draft.lookupRequires?.some((req) => req.property === propertyStableId)) {
      refs.push('对象查找前提引用了该属性');
    }
    if (
      draft.implements?.some((impl) =>
        impl.properties.some((pair) => pair.property === propertyStableId),
      )
    ) {
      refs.push('对象实现的接口映射引用了该属性');
    }
    return refs;
  }, [draft.implements, draft.lookupRequires, draft.properties, property.rowKey, propertyStableId]);

  const eligibility = useMemo(
    () =>
      evaluateRemovalEligibility({
        isPublished: isPublishedProperty,
        publishedStatus: publishedBaseline?.status ?? null,
        publishedDeprecation: publishedBaseline?.deprecation,
        businessTimezone: session.settings.businessTimezone,
        targetKind: 'property',
      }),
    [isPublishedProperty, publishedBaseline, session.settings.businessTimezone],
  );

  // 仅对有权查看建模且已保存（存在 stableId）的属性查询单属性影响，避免向未保存属性或越权域发无效请求
  const canQueryPropertyUses = open && Boolean(propertyStableId) && canReadModeling;

  const propertyUsesQuery = useQuery<DefinitionHits>({
    queryKey: buildReusableUsesQueryKey(
      workspace.queryScope,
      propertyStableId ?? '__unsaved__',
      {
        changeId,
        view: 'impact',
        cursor: null,
        pageSize: 20,
      },
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: canQueryPropertyUses,
    staleTime: 15_000,
    retry: false,
    queryFn: ({ signal }) =>
      listDefinitionUses(
        requestClient,
        propertyStableId!,
        {
          change: changeId,
          view: 'impact',
          pageSize: 20,
        },
        signal,
      ),
  });

  const usesImpact = useMemo(
    () =>
      classifyPropertyUsesImpact({
        hasStableId: Boolean(propertyStableId),
        canReadModeling,
        isPending: canQueryPropertyUses && propertyUsesQuery.isPending,
        error: propertyUsesQuery.error,
        data: propertyUsesQuery.data,
        ownerObjectId: draft.stableId,
      }),
    [
      canQueryPropertyUses,
      canReadModeling,
      draft.stableId,
      propertyStableId,
      propertyUsesQuery.data,
      propertyUsesQuery.error,
      propertyUsesQuery.isPending,
    ],
  );

  const canConfirm = keyBlockingReasons.length === 0 && eligibility.eligible;
  const confirmBusy = usesImpact.status === 'loading';

  const renderImpactList = (
    items: readonly DefinitionHits['items'][number][],
    testId: string,
  ): ReactElement => (
    <ul className={styles.factList} data-testid={testId}>
      {items.map((hit) => {
        const targetHref = buildDefinitionNavigationPath({
          kind: hit.kind,
          id: hit.id,
          domainId: hit.domainId,
          changeId,
          visibleDomains: session.domains,
          buildPathWithDomain: workspace.buildPathWithDomain,
        });
        return (
          <li key={`${hit.id}-${hit.previousOnly ? 'prev' : 'cur'}`} className={styles.factItem}>
            <span className={styles.factMain}>
              {targetHref ? (
                <Link
                  to={targetHref}
                  className={styles.factLink}
                  onClick={() => onOpenChange(false)}
                >
                  {hit.name}
                </Link>
              ) : (
                <span className={styles.factName}>{hit.name}</span>
              )}
              <span className={styles.factKind}>
                {DEFINITION_HIT_KIND_LABELS[hit.kind] ?? hit.kind}
              </span>
            </span>
            <span className={styles.factDomain}>
              {resolveDomainName(session.domains, hit.domainId)}
            </span>
          </li>
        );
      })}
    </ul>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={isPublishedProperty ? `移除属性「${propName}」` : `删除属性「${propName}」`}
      size="md"
      footer={
        <div className={styles.footer}>
          <Button size="sm" kind="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          {keyBlockingReasons.length === 0 &&
            !eligibility.eligible &&
            eligibility.needsDeprecationFirst &&
            property.status !== 'deprecated' &&
            onSwitchToDeprecate && (
              <Button
                size="sm"
                kind="primary"
                data-testid="remove-property-switch-to-deprecate"
                onClick={() => {
                  onOpenChange(false);
                  onSwitchToDeprecate();
                }}
              >
                去停用属性
              </Button>
            )}
          {canConfirm && (
            <Button
              size="sm"
              kind="danger"
              disabled={confirmBusy}
              data-testid="remove-property-confirm"
              onClick={() => {
                onConfirmRemove();
                onOpenChange(false);
              }}
            >
              {isPublishedProperty ? '移除属性' : '删除属性'}
            </Button>
          )}
        </div>
      }
    >
      <div className={styles.body}>
        {keyBlockingReasons.length > 0 ? (
          <div className={styles.blockedBox} role="status" data-testid="remove-property-blocked">
            {keyBlockingReasons.map((reason) => (
              <p key={reason} className={styles.blockedText}>
                {reason}
              </p>
            ))}
          </div>
        ) : !eligibility.eligible ? (
          <div className={styles.blockedBox} role="status" data-testid="remove-property-blocked">
            <p className={styles.blockedText}>{eligibility.reason}</p>
          </div>
        ) : (
          <>
            <p className={styles.lead}>
              {isPublishedProperty
                ? '发布后移除该属性。'
                : '从当前草稿删除该属性。'}
            </p>
            {!isPublishedProperty && keyRoleReasons.length > 0 && (
              <div className={styles.blockedBox} role="note">
                {keyRoleReasons.map((reason) => (
                  <p key={reason} className={styles.blockedText}>
                    {reason}
                  </p>
                ))}
              </div>
            )}
            {internalReferences.length > 0 && (
              <div className={styles.blockedBox} role="note">
                <p className={styles.blockedText}>当前对象内仍有以下引用，移除后需一并调整：</p>
                <ul className={styles.factList}>
                  {internalReferences.map((item) => (
                    <li key={item} className={styles.factItem}>
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}

        {usesImpact.status !== 'unsaved' && (
          <div className={styles.section} data-testid="remove-property-uses-section">
            <h4 className={styles.sectionTitle}>其他定义影响</h4>
            {usesImpact.status === 'loading' ? (
              <span className={styles.usageMuted} role="status">
                正在核对其他定义的引用影响…
              </span>
            ) : usesImpact.status === 'unauthorized' ? (
              <div className={styles.blockedBox} role="status" data-testid="remove-property-uses-unverified">
                <p className={styles.blockedText}>
                  当前无权核对其他定义的引用影响，请勿据此视为无人使用。
                </p>
              </div>
            ) : usesImpact.status === 'error' ? (
              <ErrorNotice
                message={usesImpact.message}
                requestId={usesImpact.requestId ?? undefined}
                action={
                  usesImpact.canRetry ? (
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => {
                        void propertyUsesQuery.refetch();
                      }}
                    >
                      重试
                    </Button>
                  ) : undefined
                }
              />
            ) : usesImpact.activeItems.length === 0 &&
              usesImpact.previousOnlyItems.length === 0 &&
              !usesImpact.hasMore ? (
              <span className={styles.usageMuted} data-testid="remove-property-uses-empty">
                当前可见范围内未查到其他定义引用此属性。
              </span>
            ) : (
              <>
                {usesImpact.activeItems.length > 0 ? (
                  renderImpactList(usesImpact.activeItems, 'remove-property-uses-active')
                ) : (
                  <span className={styles.usageMuted}>当前草稿下未查到生效中的引用。</span>
                )}
                {usesImpact.previousOnlyItems.length > 0 && (
                  <>
                    <h5 className={styles.sectionTitle}>仅历史发布版引用（当前草稿已解除）</h5>
                    {renderImpactList(usesImpact.previousOnlyItems, 'remove-property-uses-previous')}
                  </>
                )}
                {usesImpact.hasMore && (
                  <span className={styles.usageMuted}>
                    仅展示首批引用项，仍有更多关联定义未展开。
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
