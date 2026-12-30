// 单条行动记录详情视图：业务效果与通知状态优先展示，技术审计信息默认折叠；导出时按当前身份重取复核，补发仅对 canRedeliver 开放。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  buildActionCatalogLookup,
  EMPTY_ACTION_CATALOG_LOOKUP,
  formatExecutionScalar,
  resolveCatalogObjectName,
  resolveCatalogPropertyName,
  toFullCatalogPropertyId,
} from '../../../shared/actions/actionExecutionModel';
import { resolveConditionDisplay } from '../../../shared/actions/conditionPresentation';
import {
  type ActionChange,
  type ActionScalar,
  type CatalogRef,
  fetchCatalogEntriesInBatches,
  type WithheldColumn,
} from '../../../shared/api/actionExecution';
import {
  ACTION_HISTORY_RESOURCES,
  type ActionRecord,
  buildActionOperationDetailQueryKey,
  getActionOperation,
  redeliverActionNotifications,
} from '../../../shared/api/actionHistory';
import {
  ApiProblemError,
  buildQueryKey,
  createIdempotencyKey,
  isAbortOrStaleError,
} from '../../../shared/api/requests';
import {
  Button,
  Dialog,
  EmptyState,
  ErrorNotice,
  GAgent,
  GLog,
  GObject,
  IconExternalLink,
  StatusDot,
} from '../../../shared/ui';
import styles from '../ActionLogPage.module.css';
import {
  ACTION_ORIGIN_LABELS,
  downloadActionRecordJson,
  formatFullTimestamp,
  RECIPIENT_STATUS_META,
  resolveSafeExternalHttpUrl,
  summarizeNotificationProgress,
} from '../model/actionHistoryModel';

export interface ActionOperationDetailViewProps {
  readonly operationId: string;
  readonly canReadList: boolean;
  readonly onBack?: () => void;
  readonly onBackToOverview: () => void;
}

const UUID_KEY_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveObjectDisplay(
  objectKey: ActionChange['key'],
  objectTitle?: string,
): { readonly text: string; readonly isTitle: boolean; readonly rawKey: string } {
  const rawKey = String(objectKey);
  const trimmedTitle = objectTitle?.trim() || '';
  if (trimmedTitle) {
    return { text: trimmedTitle, isTitle: true, rawKey };
  }
  if (UUID_KEY_REGEX.test(rawKey)) {
    return { text: `${rawKey.slice(0, 8)}…${rawKey.slice(-4)}`, isTitle: false, rawKey };
  }
  return { text: rawKey, isTitle: false, rawKey };
}

function formatCompactRunId(raw: string): string {
  const trimmed = raw.trim();
  if (UUID_KEY_REGEX.test(trimmed)) {
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  }
  if (trimmed.length > 12) {
    return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
  }
  return trimmed;
}

function collectCatalogRefsForRecord(record: ActionRecord): CatalogRef[] {
  const refs: CatalogRef[] = [];
  if (record.operation.objectType) {
    refs.push({ kind: 'objectType', id: record.operation.objectType });
  }
  if (record.result.status === 'applied') {
    for (const change of record.result.changes) {
      refs.push({ kind: 'objectType', id: change.objectType });
      const propKeys = new Set<string>([
        ...Object.keys(change.set ?? {}),
        ...Object.keys(change.before ?? {}),
        ...(change.submitTime ?? []),
      ]);
      for (const propKey of propKeys) {
        refs.push({
          kind: 'property',
          id: toFullCatalogPropertyId(propKey, change.objectType),
        });
      }
    }
    for (const withheld of record.result.withheld) {
      refs.push({
        kind: 'property',
        id: toFullCatalogPropertyId(withheld.property, withheld.objectType),
      });
    }
  }
  return refs;
}

function formatWithheldNames(
  withheld: readonly WithheldColumn[],
  resolveProperty: (objectType: string, property: string) => string,
): string {
  return Array.from(new Set(withheld.map((item) => resolveProperty(item.objectType, item.property)))).join('、');
}

interface UiErrorInfo {
  readonly status?: number;
  readonly message: string;
  readonly requestId?: string;
}

function toUiErrorInfo(err: unknown, fallback: string): UiErrorInfo {
  if (err instanceof ApiProblemError) {
    return {
      status: err.problem.status,
      message: err.problem.detail || err.problem.title || fallback,
      requestId: err.problem.requestId ?? undefined,
    };
  }
  return { message: fallback };
}

/** 渲染单条行动记录详情；身份、授权代次或操作号变化时立即清空旧态，确保撤权后不留旧值。 */
export function ActionOperationDetailView({
  operationId,
  canReadList,
  onBack,
  onBackToOverview,
}: ActionOperationDetailViewProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();

  const businessTimezone = session.settings.businessTimezone;
  const ontology = session.settings.ontology?.trim() || '';
  const scopeKey = `${session.member.id}:${session.authzGeneration}:${operationId}`;

  const detailQueryKey = useMemo(
    () => buildActionOperationDetailQueryKey(workspace.queryScope, operationId),
    [operationId, workspace.queryScope],
  );

  const [revokedError, setRevokedError] = useState<UiErrorInfo | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [confirmRedeliverOpen, setConfirmRedeliverOpen] = useState(false);
  const [redelivering, setRedelivering] = useState(false);
  const [redeliverError, setRedeliverError] = useState<UiErrorInfo | null>(null);
  const [redeliverFeedback, setRedeliverFeedback] = useState<string | null>(null);

  const redeliverKeyRef = useRef<string | null>(null);
  const writeControllerRef = useRef<AbortController | null>(null);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;

  useEffect(() => {
    writeControllerRef.current?.abort();
    writeControllerRef.current = null;
    redeliverKeyRef.current = null;
    setRevokedError(null);
    setDownloading(false);
    setConfirmRedeliverOpen(false);
    setRedelivering(false);
    setRedeliverError(null);
    setRedeliverFeedback(null);

    return () => {
      writeControllerRef.current?.abort();
      writeControllerRef.current = null;
    };
  }, [scopeKey]);

  const detailQuery = useQuery<ActionRecord>({
    queryKey: detailQueryKey,
    queryFn: ({ signal }) => getActionOperation(requestClient, operationId, signal),
    enabled: revokedError === null && operationId.trim().length > 0,
    retry: false,
    gcTime: 0,
  });

  const record = revokedError ? undefined : detailQuery.data;

  const catalogRefs = useMemo(
    () => (record ? collectCatalogRefsForRecord(record) : []),
    [record],
  );

  const catalogQueryKey = useMemo(
    () =>
      buildQueryKey(
        'action-operations:catalog-labels',
        {
          memberId: workspace.queryScope.memberId,
          authzGeneration: workspace.queryScope.authzGeneration,
          domainId: null,
          release: record?.result.release ?? null,
          changeSetId: null,
        },
        {
          ontology,
          operationId,
          refsCount: catalogRefs.length,
        },
      ),
    [
      catalogRefs.length,
      ontology,
      operationId,
      record?.result.release,
      workspace.queryScope.authzGeneration,
      workspace.queryScope.memberId,
    ],
  );

  const catalogQuery = useQuery({
    queryKey: catalogQueryKey,
    queryFn: async ({ signal }) => {
      try {
        const entries = await fetchCatalogEntriesInBatches(
          requestClient,
          ontology,
          catalogRefs,
          record?.result.release,
          signal,
        );
        return buildActionCatalogLookup(entries.map((entry) => entry.definition));
      } catch (err: unknown) {
        if (isAbortOrStaleError(err)) {
          throw err;
        }
        return EMPTY_ACTION_CATALOG_LOOKUP;
      }
    },
    enabled: Boolean(record && ontology && catalogRefs.length > 0),
    retry: false,
  });

  const catalogLookup = catalogQuery.data ?? EMPTY_ACTION_CATALOG_LOOKUP;

  const handleDownloadJson = useCallback(async () => {
    if (downloading) {
      return;
    }
    writeControllerRef.current?.abort();
    const controller = new AbortController();
    writeControllerRef.current = controller;
    const expectedScope = activeScopeRef.current;

    setDownloading(true);
    setRedeliverFeedback(null);

    try {
      // 导出前按当前身份重新 GET 同一记录，确保权限与遮蔽结果均以当前时刻为准
      const freshRecord = await getActionOperation(requestClient, operationId, controller.signal);
      if (controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      queryClient.setQueryData(detailQueryKey, freshRecord);
      downloadActionRecordJson(freshRecord);
    } catch (err: unknown) {
      if (isAbortOrStaleError(err) || controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      // 失败或已撤权时立即清除已缓存记录，绝不保留或导出旧值
      queryClient.removeQueries({ queryKey: detailQueryKey });
      setRevokedError(
        toUiErrorInfo(err, '导出前重新核实行动记录失败，已清除当前页面内容，请重试。'),
      );
    } finally {
      if (activeScopeRef.current === expectedScope) {
        setDownloading(false);
      }
    }
  }, [detailQueryKey, downloading, operationId, queryClient, requestClient]);

  const handleOpenRedeliverConfirm = useCallback(() => {
    redeliverKeyRef.current = createIdempotencyKey();
    setRedeliverError(null);
    setConfirmRedeliverOpen(true);
  }, []);

  const handleConfirmRedeliver = useCallback(async () => {
    if (redelivering) {
      return;
    }
    writeControllerRef.current?.abort();
    const controller = new AbortController();
    writeControllerRef.current = controller;
    const expectedScope = activeScopeRef.current;
    const idempotencyKey = redeliverKeyRef.current ?? createIdempotencyKey();
    redeliverKeyRef.current = idempotencyKey;

    setRedelivering(true);
    setRedeliverError(null);

    try {
      const result = await redeliverActionNotifications(requestClient, operationId, {
        idempotencyKey,
        signal: controller.signal,
      });
      if (controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      redeliverKeyRef.current = null;
      setConfirmRedeliverOpen(false);
      setRedeliverFeedback(
        result.updated > 0
          ? `已重新排队 ${result.updated} 条失败通知。`
          : '当前无待补发的失败通知。',
      );
      void detailQuery.refetch();
      void queryClient.invalidateQueries({
        predicate: (query) => query.queryKey[0] === ACTION_HISTORY_RESOURCES.operationsList,
      });
    } catch (err: unknown) {
      if (isAbortOrStaleError(err) || controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      setRedeliverError(toUiErrorInfo(err, '重新排队失败通知失败，请重试。'));
    } finally {
      if (activeScopeRef.current === expectedScope) {
        setRedelivering(false);
      }
    }
  }, [detailQuery, operationId, queryClient, redelivering, requestClient]);

  const activeError: UiErrorInfo | null =
    revokedError ?? (detailQuery.error ? toUiErrorInfo(detailQuery.error, '无法加载行动记录。') : null);

  if (detailQuery.isPending && !activeError) {
    return (
      <div className={styles.detailScroll}>
        <div role="status" className={styles.loadingText}>
          正在加载行动记录…
        </div>
      </div>
    );
  }

  if (activeError || !record) {
    const isDeniedOrMissing =
      activeError?.status === 403 || activeError?.status === 404;
    const message = isDeniedOrMissing
      ? '无权查看此行动记录，或记录不存在。'
      : (activeError?.message ?? '无法加载行动记录。');

    return (
      <div className={styles.detailScroll}>
        <div className={styles.detailInner}>
          {canReadList && onBack && (
            <div>
              <Button kind="ghost" size="sm" onClick={onBack}>
                ← 返回列表
              </Button>
            </div>
          )}
          {isDeniedOrMissing ? (
            <EmptyState
              icon={GLog}
              message={message}
              action={
                canReadList && onBack ? (
                  <Button kind="secondary" size="sm" onClick={onBack}>
                    返回行动记录
                  </Button>
                ) : (
                  <Button kind="primary" size="sm" onClick={onBackToOverview}>
                    返回总览
                  </Button>
                )
              }
            />
          ) : (
            <ErrorNotice
              message={message}
              requestId={activeError?.requestId}
              action={
                <Button
                  kind="secondary"
                  size="sm"
                  onClick={() => {
                    if (revokedError) {
                      setRevokedError(null);
                    } else {
                      void detailQuery.refetch();
                    }
                  }}
                >
                  重试
                </Button>
              }
            />
          )}
        </div>
      </div>
    );
  }

  const { operation, result } = record;
  const isApplied = operation.status === 'applied';
  const progressSummary = summarizeNotificationProgress(operation.progress);
  const safeRunUrl = resolveSafeExternalHttpUrl(operation.runUrl);
  const fullRun = operation.run?.trim() || '';
  const compactRun = fullRun ? formatCompactRunId(fullRun) : '';
  const mainObjectTypeLabel = resolveCatalogObjectName(catalogLookup, operation.objectType);
  const mainObjectDisplay = resolveObjectDisplay(operation.object, operation.objectTitle);
  const failedCount = operation.progress.failed;

  const renderChangeCard = (change: ActionChange, index: number): ReactElement => {
    const typeLabel = resolveCatalogObjectName(catalogLookup, change.objectType);
    const isMainObjectChange =
      change.objectType === operation.objectType &&
      String(change.key) === String(operation.object);
    const changeObjectDisplay = resolveObjectDisplay(
      change.key,
      isMainObjectChange ? operation.objectTitle : undefined,
    );
    const submitTimeSet = new Set(change.submitTime ?? []);
    const propKeys = Array.from(
      new Set<string>([
        ...Object.keys(change.set ?? {}),
        ...Object.keys(change.before ?? {}),
        ...(change.submitTime ?? []),
      ]),
    );

    return (
      <div key={`${change.objectType}:${String(change.key)}:${index}`} className={styles.changeCard}>
        <div className={styles.changeHeader}>
          <span
            className={styles.objectInline}
            title={
              changeObjectDisplay.isTitle
                ? `${changeObjectDisplay.text} · ${changeObjectDisplay.rawKey}`
                : changeObjectDisplay.rawKey
            }
            data-object-key={changeObjectDisplay.rawKey}
          >
            <GObject size={14} className={styles.objectIcon} />
            <span className={changeObjectDisplay.isTitle ? styles.mutedText : undefined}>
              {typeLabel}
            </span>
            {changeObjectDisplay.isTitle ? (
              <span className={styles.actorName}>{changeObjectDisplay.text}</span>
            ) : (
              <span className={styles.mono}>{changeObjectDisplay.text}</span>
            )}
          </span>
          <span className={styles.changeKind}>{change.created ? '新增对象' : '修改对象'}</span>
        </div>

        {propKeys.length > 0 ? (
          <div className={styles.tableScroll}>
            <table className={styles.diffTable}>
              <thead>
                <tr>
                  <th>属性</th>
                  {!change.created && <th>原值</th>}
                  <th>{change.created ? '写入值' : '变更后'}</th>
                </tr>
              </thead>
              <tbody>
                {propKeys.map((propKey) => {
                  const propLabel = resolveCatalogPropertyName(
                    catalogLookup,
                    change.objectType,
                    propKey,
                  );
                  const beforeMap = change.before;
                  const beforeVal: ActionScalar | undefined =
                    beforeMap !== undefined &&
                    Object.prototype.hasOwnProperty.call(beforeMap, propKey)
                      ? beforeMap[propKey]
                      : undefined;
                  const afterVal: ActionScalar | undefined = Object.prototype.hasOwnProperty.call(
                    change.set,
                    propKey,
                  )
                    ? change.set[propKey]
                    : undefined;
                  const isSubmitTime = submitTimeSet.has(propKey);
                  const fullPropId = toFullCatalogPropertyId(propKey, change.objectType);
                  const isTimestamp =
                    isSubmitTime || catalogLookup.propertyBaseTypes.get(fullPropId) === 'timestamp';

                  const formatCellVal = (
                    val: ActionScalar | undefined,
                    isAfter: boolean,
                  ): string => {
                    if (isAfter && isSubmitTime && val === undefined) {
                      return '提交时刻写入';
                    }
                    if (val === null) {
                      return isAfter && !change.created ? '清空' : '—';
                    }
                    if (isTimestamp && typeof val === 'string') {
                      return formatFullTimestamp(val, businessTimezone);
                    }
                    return formatExecutionScalar(val);
                  };

                  return (
                    <tr key={propKey}>
                      <td>
                        {propLabel}
                        {isSubmitTime ? '（提交时刻）' : ''}
                      </td>
                      {!change.created && (
                        <td className={styles.beforeVal}>{formatCellVal(beforeVal, false)}</td>
                      )}
                      <td className={styles.afterVal}>{formatCellVal(afterVal, true)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className={styles.mutedText}>无可见字段明细。</div>
        )}
      </div>
    );
  };

  return (
    <div className={styles.detailScroll} data-testid="action-operation-detail">
      <div className={styles.detailInner}>
        <div className={styles.detailTopBar}>
          <div className={styles.detailTitleGroup}>
            {canReadList && onBack && (
              <Button kind="ghost" size="sm" onClick={onBack}>
                ← 返回列表
              </Button>
            )}
            <h2 className={styles.detailTitle}>{operation.actionName || operation.action}</h2>
            <StatusDot
              tone={isApplied ? 'ok' : 'bad'}
              label={isApplied ? '已生效' : '无效'}
            />
          </div>

          <div className={styles.detailActions}>
            <Button
              kind="secondary"
              size="sm"
              loading={downloading}
              disabled={downloading}
              onClick={() => {
                void handleDownloadJson();
              }}
            >
              下载 JSON
            </Button>
            {record.canRedeliver && (
              <Button
                kind="primary"
                size="sm"
                disabled={redelivering}
                onClick={handleOpenRedeliverConfirm}
              >
                补发失败通知
              </Button>
            )}
          </div>
        </div>

        {redeliverFeedback && (
          <div className={styles.inlineFeedback} role="status" data-testid="redeliver-feedback">
            <StatusDot tone="ok" label={redeliverFeedback} />
          </div>
        )}

        <div className={styles.metaGrid}>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>目标对象</span>
            <span
              className={styles.metaValue}
              title={
                mainObjectDisplay.isTitle
                  ? `${mainObjectDisplay.text} · ${mainObjectDisplay.rawKey}`
                  : mainObjectDisplay.rawKey
              }
              data-object-key={mainObjectDisplay.rawKey}
            >
              <GObject size={14} className={styles.objectIcon} />
              <span className={mainObjectDisplay.isTitle ? styles.mutedText : undefined}>
                {mainObjectTypeLabel}
              </span>
              {mainObjectDisplay.isTitle ? (
                <span>{mainObjectDisplay.text}</span>
              ) : (
                <span className={styles.monoFull}>{mainObjectDisplay.text}</span>
              )}
            </span>
          </div>

          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>发起人</span>
            <span className={styles.metaValue}>
              <span>{operation.actor}</span>
              {compactRun && safeRunUrl ? (
                <a
                  href={safeRunUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.runChipLink}
                >
                  {operation.source === 'agent' && <GAgent size={13} />}
                  <span className={styles.chipText}>{compactRun}</span>
                  <IconExternalLink size={11} />
                </a>
              ) : compactRun ? (
                <span className={styles.runChip}>
                  {operation.source === 'agent' && <GAgent size={13} />}
                  <span className={styles.chipText}>{compactRun}</span>
                </span>
              ) : null}
            </span>
          </div>

          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>来源</span>
            <span className={styles.metaValue}>
              <span>{ACTION_ORIGIN_LABELS[operation.source]}</span>
              {operation.application && (
                <span className={styles.originBadge}>
                  <span className={styles.chipText}>{operation.application}</span>
                </span>
              )}
              {operation.purpose && (
                <span className={styles.mutedText}>· {operation.purpose}</span>
              )}
            </span>
          </div>

          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>
              {result.status === 'applied' ? '生效时间' : '记录时间'}
            </span>
            <span className={styles.metaValue}>
              {formatFullTimestamp(
                result.status === 'applied' ? result.appliedAt : operation.createdAt,
                businessTimezone,
              )}
            </span>
          </div>

          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>通知进度</span>
            <span
              className={styles.metaValue}
              title={operation.progress.total > 0 ? progressSummary.detail : undefined}
            >
              <StatusDot tone={progressSummary.tone} label={progressSummary.label} />
            </span>
          </div>

          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>发布版本</span>
            <span className={styles.metaValue}>R{result.release}</span>
          </div>
        </div>

        {result.status === 'applied' ? (
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>业务效果</h3>
            </div>
            {result.changes.length > 0 ? (
              result.changes.map((change, idx) => renderChangeCard(change, idx))
            ) : (
              <div className={styles.mutedText}>无可见字段变更。</div>
            )}
            {result.withheld.length > 0 && (
              <div className={styles.withheldNote}>
                部分属性因当前权限未展示：
                {formatWithheldNames(result.withheld, (objType, prop) =>
                  resolveCatalogPropertyName(catalogLookup, objType, prop),
                )}
              </div>
            )}
          </section>
        ) : (
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>未生效原因</h3>
            </div>
            {result.parameterErrors.length > 0 ? (
              <ul className={styles.paramErrorList}>
                {result.parameterErrors.map((errItem, idx) => (
                  <li key={`${errItem.parameter}:${idx}`} className={styles.paramErrorItem}>
                    <span className={styles.mono}>{errItem.parameter}</span>
                    <span>{errItem.message}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className={styles.mutedText}>提交未满足条件或参数校验未通过，未产生写入。</div>
            )}
          </section>
        )}

        {result.conditions.length > 0 && (() => {
          const metCount = result.conditions.filter((cond) => cond.status === 'met').length;
          const notApplicableCount = result.conditions.filter(
            (cond) => cond.status === 'not_applicable',
          ).length;
          const failedCount = result.conditions.filter((cond) => cond.status === 'failed').length;
          const unknownCount = result.conditions.filter((cond) => cond.status === 'unknown').length;
          const attentionConditions = result.conditions
            .map((cond, originalIndex) => ({ cond, originalIndex }))
            .filter(({ cond }) => cond.status === 'failed' || cond.status === 'unknown');

          let summaryTone: 'ok' | 'warn' | 'bad' | 'idle' = 'ok';
          let summaryLabel = `全部通过（${metCount} 项）`;
          if (failedCount > 0) {
            summaryTone = 'bad';
            const parts = [`未通过 ${failedCount} 项`];
            if (unknownCount > 0) {
              parts.push(`未判断 ${unknownCount} 项`);
            }
            if (metCount > 0) {
              parts.push(`已通过 ${metCount} 项`);
            }
            summaryLabel = parts.join('，');
          } else if (unknownCount > 0) {
            summaryTone = 'warn';
            summaryLabel =
              metCount > 0
                ? `未判断 ${unknownCount} 项，已通过 ${metCount} 项`
                : `未判断 ${unknownCount} 项`;
          } else if (notApplicableCount > 0) {
            summaryTone = metCount > 0 ? 'ok' : 'idle';
            summaryLabel =
              metCount > 0
                ? `已通过 ${metCount} 项，不适用 ${notApplicableCount} 项`
                : `不适用 ${notApplicableCount} 项`;
          }

          return (
            <section className={styles.section}>
              <div className={styles.sectionHeader}>
                <h3 className={styles.sectionTitle}>提交条件</h3>
              </div>
              <div className={styles.conditionSummary}>
                <StatusDot tone={summaryTone} label={summaryLabel} />
              </div>
              {attentionConditions.length > 0 && (
                <ul className={styles.simpleList}>
                  {attentionConditions.map(({ cond, originalIndex }) => {
                    const { label, status, detail } = resolveConditionDisplay(cond, originalIndex);
                    return (
                      <li key={`${cond.id}:${originalIndex}`} className={styles.conditionListItem}>
                        <div className={styles.conditionHeaderRow}>
                          <span className={styles.conditionLabel}>{label}</span>
                          <span className={styles.conditionStatus}>
                            <StatusDot tone={status.tone} label={status.label} />
                          </span>
                        </div>
                        {detail && (
                          <span
                            className={
                              cond.status === 'failed' ? styles.conditionError : styles.mutedText
                            }
                          >
                            {detail}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })()}

        {(operation.progress.total > 0 || record.notifications.length > 0) && (
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>站内通知</h3>
              <span className={styles.mutedText}>{progressSummary.detail}</span>
            </div>
            {record.notifications.length > 0 ? (
              <div className={styles.tableScroll}>
                <table className={styles.diffTable}>
                  <thead>
                    <tr>
                      <th>接收人</th>
                      <th>状态</th>
                      <th>送达时间</th>
                      <th>已读时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {record.notifications.map((item, idx) => {
                      const meta = RECIPIENT_STATUS_META[item.status];
                      return (
                        <tr key={`${item.recipient}:${idx}`}>
                          <td>{item.recipient}</td>
                          <td>
                            <StatusDot tone={meta.tone} label={meta.label} />
                          </td>
                          <td className={styles.timeCell}>
                            {formatFullTimestamp(item.deliveredAt, businessTimezone)}
                          </td>
                          <td className={styles.timeCell}>
                            {formatFullTimestamp(item.readAt, businessTimezone)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className={styles.mutedText}>当前无可见通知接收明细。</div>
            )}
          </section>
        )}

        <details className={styles.techDetails} data-testid="action-operation-tech-details">
          <summary className={styles.techSummary}>技术详情与审计核对</summary>
          <div className={styles.techBody}>
            <dl className={styles.techDl}>
              <dt>操作号</dt>
              <dd>{operation.operationId}</dd>
              <dt>行动 API 名</dt>
              <dd>{operation.action}</dd>
              <dt>主对象键</dt>
              <dd>{mainObjectDisplay.rawKey}</dd>
              {fullRun && (
                <>
                  <dt>运行号</dt>
                  <dd>{fullRun}</dd>
                </>
              )}
              {safeRunUrl && (
                <>
                  <dt>运行链接</dt>
                  <dd>
                    <a
                      href={safeRunUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.techLink}
                    >
                      <span>{safeRunUrl}</span>
                      <IconExternalLink size={12} />
                    </a>
                  </dd>
                </>
              )}
              <dt>记录时间</dt>
              <dd title={operation.createdAt}>
                {formatFullTimestamp(operation.createdAt, businessTimezone)}
              </dd>
              <dt>意图号</dt>
              <dd>{record.intentId}</dd>
              <dt>回执号</dt>
              <dd>{result.receipt}</dd>
              <dt>版本</dt>
              <dd>
                行动版本 {String(record.version)} · 条件版本 R{record.conditionVersion} · 发布 R
                {result.release}
              </dd>
              <dt>参数摘要</dt>
              <dd>{record.parameterDigest}</dd>
              {result.status === 'applied' && (
                <>
                  <dt>生效依据路径</dt>
                  <dd>{result.effect.ref}</dd>
                  <dt>首次生效尝试</dt>
                  <dd>{result.effect.attemptId}</dd>
                </>
              )}
            </dl>

            {result.conditions.length > 0 && (
              <div className={styles.section}>
                <h4 className={styles.sectionTitle}>条件核对明细（{result.conditions.length}）</h4>
                <div className={styles.tableScroll}>
                  <table className={styles.diffTable}>
                    <thead>
                      <tr>
                        <th>条件</th>
                        <th>版本</th>
                        <th>说明</th>
                        <th className={styles.condStatusCol}>状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.conditions.map((cond, idx) => {
                        const { label, status, detail } = resolveConditionDisplay(cond, idx);
                        return (
                          <tr key={`${cond.id}:${idx}`}>
                            <td className={styles.condNoWrapCol}>{label}</td>
                            <td className={`${styles.condNoWrapCol} ${styles.mutedText}`}>
                              R{cond.version}
                            </td>
                            <td className={cond.status === 'failed' ? styles.conditionError : undefined}>
                              {detail ?? '—'}
                            </td>
                            <td className={styles.condStatusCol}>
                              <StatusDot tone={status.tone} label={status.label} />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className={styles.section}>
              <h4 className={styles.sectionTitle}>提交参数</h4>
              <pre className={styles.codeBlock}>
                {JSON.stringify(record.parameters, null, 2)}
              </pre>
            </div>

            {record.evidence.length > 0 && (
              <div className={styles.section}>
                <h4 className={styles.sectionTitle}>读取依据</h4>
                <ul className={styles.simpleList}>
                  {record.evidence.map((ev) => (
                    <li key={ev} className={styles.simpleListItem}>
                      <span className={styles.mono}>{ev}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {record.attempts.length > 0 && (
              <div className={styles.section}>
                <h4 className={styles.sectionTitle}>提交尝试记录（{record.attempts.length}）</h4>
                <div className={styles.tableScroll}>
                  <table className={styles.diffTable}>
                    <thead>
                      <tr>
                        <th>尝试号</th>
                        <th>请求号</th>
                        <th>接收时间</th>
                        <th>类型</th>
                      </tr>
                    </thead>
                    <tbody>
                      {record.attempts.map((attempt, idx) => (
                        <tr key={`${attempt.attemptId}:${idx}`}>
                          <td className={styles.mono}>{attempt.attemptId}</td>
                          <td className={styles.mono}>{attempt.requestId}</td>
                          <td className={styles.timeCell}>
                            {formatFullTimestamp(attempt.receivedAt, businessTimezone)}
                          </td>
                          <td>{attempt.replayed ? '重复请求（复用原结果）' : '首次提交'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </details>
      </div>

      <Dialog
        open={confirmRedeliverOpen}
        onOpenChange={(nextOpen) => {
          if (redelivering) {
            return;
          }
          if (!nextOpen) {
            redeliverKeyRef.current = null;
            setRedeliverError(null);
          }
          setConfirmRedeliverOpen(nextOpen);
        }}
        title="确认补发失败通知"
        size="sm"
        closeLabel="取消补发"
        footer={
          <div className={styles.confirmActions}>
            <Button
              kind="secondary"
              size="sm"
              disabled={redelivering}
              onClick={() => {
                redeliverKeyRef.current = null;
                setRedeliverError(null);
                setConfirmRedeliverOpen(false);
              }}
            >
              取消
            </Button>
            <Button
              kind="primary"
              size="sm"
              loading={redelivering}
              disabled={redelivering}
              onClick={() => {
                void handleConfirmRedeliver();
              }}
            >
              确认补发
            </Button>
          </div>
        }
      >
        <div className={styles.confirmBody}>
          <div>仅重发失败通知，不会重复执行操作。</div>
          <dl className={styles.confirmMeta}>
            <dt>行动</dt>
            <dd>{operation.actionName || operation.action}</dd>
            <dt>目标对象</dt>
            <dd
              title={
                mainObjectDisplay.isTitle
                  ? `${mainObjectDisplay.text} · ${mainObjectDisplay.rawKey}`
                  : mainObjectDisplay.rawKey
              }
            >
              {mainObjectTypeLabel} ·{' '}
              {mainObjectDisplay.isTitle ? (
                <span>{mainObjectDisplay.text}</span>
              ) : (
                <span className={styles.mono}>{mainObjectDisplay.text}</span>
              )}
            </dd>
            <dt>待补发</dt>
            <dd>{failedCount > 0 ? `${failedCount} 条失败通知` : '当前失败通知'}</dd>
          </dl>
          {redeliverError && (
            <ErrorNotice
              message={redeliverError.message}
              requestId={redeliverError.requestId}
            />
          )}
        </div>
      </Dialog>
    </div>
  );
}
