// 登记查询（Doris 视图）试算卡片：在当前可编辑改动单下免参数直接试算第一页授权结果，对比同次返回的已发布页并展示回执与水位。
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
} from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { formatChangeTimestamp } from '../../../shared/api/changes';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
} from '../../../shared/api/requests';
import {
  type FunctionReferenceMap,
  type ObjectItem,
  type PropertyBaseType,
  type QueryTrialPage,
  type QueryTrialResponseRecord,
  runQueryTrial,
  type SavedQueryDraft,
} from '../../../shared/api/rules';
import {
  Button,
  cx,
  ErrorNotice,
  IconAlertTriangle,
  IconCheck,
  IconChevronRight,
  IconCopy,
} from '../../../shared/ui';
import {
  buildQueryColumnMappings,
  formatMetricResultCell,
  formatQueryMetric,
  QUERY_OPERATION_LABELS,
  resolveQueryPropertyName,
  resolveQueryPropertyRef,
  summarizeQueryTrialFirstPageDiff,
} from '../model/queryModel';
import {
  describeTrialProblem,
  formatFreshnessLine,
  formatRowScopeLine,
  formatValueIssueLine,
  formatWithheldLine,
} from '../model/trialModel';
import styles from './QueryTrialCard.module.css';

export interface QueryTrialCardProps {
  stableId: string;
  draftDoc: SavedQueryDraft;
  draftRevision: number | null;
  publishedDoc: SavedQueryDraft | null;
  isDraftInChange: boolean;
  verifiedChangeId: string | null;
  canOpenChange: boolean;
  viewModeKind: 'change' | 'published';
  refMap: FunctionReferenceMap;
  onSwitchToChangeView: () => void;
  onRequestChangeToTrial?: () => void;
}

interface TrialErrorState {
  readonly problem: ParsedProblem;
  readonly requestId: string | null;
}

interface ObjectTableColumn {
  readonly key: string;
  readonly propertyApiName: string;
  readonly viewColumn?: string;
  readonly label: string;
  readonly unit?: string;
  readonly baseType?: PropertyBaseType;
}

const EMPTY_LABEL_MAP = new Map<string, string>();
const EMPTY_COLUMN_MAP = new Map<string, ReadonlyMap<string, string>>();

async function copyPlainText(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // 权限受限时走降级复制
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

function CopyCode({ label, value }: { label: string; value: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    },
    [],
  );

  return (
    <span className={styles.codeRow}>
      <code className={styles.monoCode}>{value}</code>
      <Button
        size="sm"
        kind="ghost"
        icon={copied ? IconCheck : IconCopy}
        aria-label={`复制${label}`}
        onClick={() => {
          void copyPlainText(value).then((ok) => {
            if (!ok) {
              return;
            }
            setCopied(true);
            if (timerRef.current !== null) {
              window.clearTimeout(timerRef.current);
            }
            timerRef.current = window.setTimeout(() => {
              setCopied(false);
              timerRef.current = null;
            }, 1800);
          });
        }}
      >
        {copied ? '已复制' : '复制'}
      </Button>
    </span>
  );
}

function formatCellScalar(
  value: string | number | boolean | null | undefined,
  baseType: PropertyBaseType | undefined,
  businessTimezone: string | null,
): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  if (baseType === 'timestamp' && typeof value === 'string') {
    return formatChangeTimestamp(value, businessTimezone);
  }
  return String(value);
}

function buildObjectTrialColumns(
  items: readonly ObjectItem[],
  activeDoc: SavedQueryDraft | null,
  fallbackObjectTypeId: string,
  refMap: FunctionReferenceMap,
): ObjectTableColumn[] {
  const columns: ObjectTableColumn[] = [];
  const seenApiNames = new Set<string>();
  const objectTypeId = activeDoc?.objectType ?? fallbackObjectTypeId;

  if (activeDoc && activeDoc.operation === 'objects') {
    const mapped = buildQueryColumnMappings(activeDoc, refMap);
    for (const row of mapped) {
      if (row.targetKind !== 'property') {
        continue;
      }
      const apiKey = row.propertyApiName || row.viewColumn;
      if (seenApiNames.has(apiKey)) {
        continue;
      }
      seenApiNames.add(apiKey);
      columns.push({
        key: `${row.viewColumn}:${apiKey}`,
        propertyApiName: apiKey,
        viewColumn: row.viewColumn,
        label: row.targetLabel,
        unit: row.unit,
        baseType: row.propertyBaseType,
      });
    }
  }

  // 若已发布版结构与草稿不同或存在额外已返回可见属性，补充实际返回的可见列
  for (const item of items) {
    for (const propKey of Object.keys(item.properties ?? {})) {
      if (seenApiNames.has(propKey)) {
        continue;
      }
      seenApiNames.add(propKey);
      const propRef = resolveQueryPropertyRef(objectTypeId, propKey, refMap);
      columns.push({
        key: propKey,
        propertyApiName: propKey,
        label: propRef?.name ?? resolveQueryPropertyName(objectTypeId, propKey, refMap),
        unit: propRef?.unit,
        baseType: propRef?.baseType,
      });
    }
  }

  return columns;
}

/** 渲染登记查询详情页的就地试算卡片。 */
export function QueryTrialCard({
  stableId,
  draftDoc,
  draftRevision,
  publishedDoc,
  isDraftInChange,
  verifiedChangeId,
  canOpenChange,
  viewModeKind,
  refMap,
  onSwitchToChangeView,
  onRequestChangeToTrial,
}: QueryTrialCardProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const businessTimezone = session.settings.businessTimezone;

  const [running, setRunning] = useState(false);
  const [trialRecord, setTrialRecord] = useState<QueryTrialResponseRecord | null>(null);
  const [trialError, setTrialError] = useState<TrialErrorState | null>(null);
  const [activeTab, setActiveTab] = useState<'draft' | 'published'>('draft');

  const mountedRef = useRef(true);
  const runAbortRef = useRef<AbortController | null>(null);
  const runSeqRef = useRef(0);

  const contextScopeKey = `${workspace.queryScope.memberId}:${workspace.queryScope.authzGeneration}:${workspace.selectedDomainValue ?? 'none'}:${workspace.queryScope.release ?? 'none'}:${verifiedChangeId ?? 'none'}:${viewModeKind}:${stableId}:${draftRevision ?? 'pub'}:${draftDoc.implementation.version}:${draftDoc.view.createSha256}`;
  const contextScopeKeyRef = useRef(contextScopeKey);
  contextScopeKeyRef.current = contextScopeKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runAbortRef.current?.abort();
    };
  }, []);

  // 切换规则、改动单、草稿修订、发布视图或权限作用域时，立即取消在途请求并清除陈旧试算结果
  const prevScopeRef = useRef(contextScopeKey);
  useEffect(() => {
    if (prevScopeRef.current === contextScopeKey) {
      return;
    }
    prevScopeRef.current = contextScopeKey;
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    runSeqRef.current += 1;
    setRunning(false);
    setTrialRecord(null);
    setTrialError(null);
    setActiveTab('draft');
  }, [contextScopeKey]);

  const handleCancelRun = useCallback(() => {
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    runSeqRef.current += 1;
    setRunning(false);
  }, []);

  const handleRunTrial = useCallback(async () => {
    if (!verifiedChangeId || viewModeKind !== 'change') {
      return;
    }
    runAbortRef.current?.abort();
    const controller = new AbortController();
    runAbortRef.current = controller;
    const seq = runSeqRef.current + 1;
    runSeqRef.current = seq;
    const launchScope = contextScopeKeyRef.current;

    setRunning(true);
    setTrialRecord(null);
    setTrialError(null);
    setActiveTab('draft');

    try {
      const response = await runQueryTrial(
        requestClient,
        stableId,
        { change: verifiedChangeId },
        controller.signal,
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        runSeqRef.current !== seq ||
        contextScopeKeyRef.current !== launchScope
      ) {
        return;
      }
      setTrialRecord(response);
      setActiveTab('draft');
      setRunning(false);
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        runSeqRef.current !== seq ||
        contextScopeKeyRef.current !== launchScope
      ) {
        return;
      }
      if (isAbortOrStaleError(err)) {
        setRunning(false);
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      setTrialRecord(null);
      setTrialError({ problem, requestId: problem.requestId });
      setRunning(false);
    }
  }, [verifiedChangeId, viewModeKind, requestClient, stableId]);

  const errorDescription = useMemo(
    () =>
      trialError
        ? describeTrialProblem(trialError.problem, EMPTY_LABEL_MAP, EMPTY_COLUMN_MAP)
        : null,
    [trialError],
  );

  const result = trialRecord?.result ?? null;
  const hasPublished = Boolean(result?.published);
  const effectiveTab: 'draft' | 'published' =
    activeTab === 'published' && hasPublished ? 'published' : 'draft';
  const activePage: QueryTrialPage | null = result
    ? effectiveTab === 'published' && result.published
      ? result.published
      : result.draft
    : null;
  const activeDocForColumns: SavedQueryDraft | null =
    effectiveTab === 'published'
      ? publishedDoc && publishedDoc.operation === activePage?.operation
        ? publishedDoc
        : null
      : draftDoc.operation === activePage?.operation
        ? draftDoc
        : null;

  const firstPageDiff = useMemo(
    () =>
      result ? summarizeQueryTrialFirstPageDiff(result.draft, result.published) : null,
    [result],
  );

  const objectColumns = useMemo(() => {
    if (!activePage || activePage.operation !== 'objects') {
      return [];
    }
    return buildObjectTrialColumns(
      activePage.items ?? [],
      activeDocForColumns,
      draftDoc.objectType,
      refMap,
    );
  }, [activePage, activeDocForColumns, draftDoc.objectType, refMap]);

  const withheldPropNames = useMemo(
    () => new Set((activePage?.withheld ?? []).map((w) => w.property)),
    [activePage?.withheld],
  );

  if (!verifiedChangeId) {
    return (
      <section className={styles.card} aria-label="试算" data-testid="query-trial-card">
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>试算</h3>
        </div>
        <div className={styles.cardBody}>
          <div className={styles.gateRow}>
            <span className={styles.gateText}>选择改动单后可试算第 1 页结果。</span>
            {canOpenChange && onRequestChangeToTrial && (
              <Button
                size="sm"
                kind="secondary"
                data-testid="query-trial-select-change-btn"
                onClick={onRequestChangeToTrial}
              >
                选择改动单
              </Button>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (viewModeKind === 'published') {
    return (
      <section className={styles.card} aria-label="试算" data-testid="query-trial-card">
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>试算</h3>
        </div>
        <div className={styles.cardBody}>
          <div className={styles.gateRow}>
            <span className={styles.gateText}>当前为已发布视图。</span>
            <Button
              size="sm"
              kind="secondary"
              data-testid="query-trial-switch-change-btn"
              onClick={onSwitchToChangeView}
            >
              切回当前改动单试算
            </Button>
          </div>
        </div>
      </section>
    );
  }

  const publishedTabLabel = '已发布';
  const draftTabLabel = isDraftInChange ? '草稿' : '当前版';

  const effectiveRowScope =
    activePage && activePage.rowScope.length > 0
      ? activePage.rowScope
      : (result?.rowScope ?? []);

  return (
    <section className={styles.card} aria-label="试算" data-testid="query-trial-card">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleGroup}>
          <h3 className={styles.cardTitle}>试算</h3>
        </div>
        <div className={styles.cardActions}>
          {running && (
            <Button size="sm" kind="ghost" onClick={handleCancelRun}>
              取消
            </Button>
          )}
          <Button
            size="sm"
            kind="primary"
            loading={running}
            disabled={running}
            data-testid="query-trial-run-btn"
            onClick={() => {
              void handleRunTrial();
            }}
          >
            {running ? '运行中…' : '▷ 运行'}
          </Button>
        </div>
      </div>

      {(trialError || result) && (
        <div className={styles.cardBody}>
          {trialError && errorDescription && (
            <div data-testid="query-trial-error">
              <ErrorNotice
                message={errorDescription.summary}
                requestId={trialError.requestId ?? undefined}
              />
              {errorDescription.fieldItems.length > 0 && (
                <ul className={styles.fieldErrorList}>
                  {errorDescription.fieldItems.map((item, idx) => (
                    <li key={`${item.label}-${idx}`}>
                      {item.label ? `${item.label}：${item.reason}` : item.reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {result && activePage && (
            <div data-testid="query-trial-result" className={styles.resultBody}>
              <div className={styles.resultBar}>
                <div className={styles.resultBarLeft}>
                  {hasPublished && (
                    <div className={styles.modeSwitch} role="tablist" aria-label="试算版本切换">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveTab === 'draft'}
                        className={cx(
                          styles.modeTab,
                          effectiveTab === 'draft' && styles.modeTabActive,
                        )}
                        data-testid="query-trial-tab-draft"
                        onClick={() => setActiveTab('draft')}
                      >
                        {draftTabLabel}
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={effectiveTab === 'published'}
                        className={cx(
                          styles.modeTab,
                          effectiveTab === 'published' && styles.modeTabActive,
                        )}
                        data-testid="query-trial-tab-published"
                        onClick={() => setActiveTab('published')}
                      >
                        {publishedTabLabel}
                      </button>
                    </div>
                  )}
                  {firstPageDiff && (
                    <span
                      className={cx(
                        styles.diffPill,
                        firstPageDiff.hasDiff ? styles.diffPillChanged : styles.diffPillSame,
                      )}
                      data-testid="query-trial-diff-badge"
                    >
                      {firstPageDiff.summary}
                    </span>
                  )}
                </div>

                <span className={styles.pageMeta} data-testid="query-trial-page-meta">
                  {QUERY_OPERATION_LABELS[activePage.operation]} · 第 {result.page} 页（
                  {activePage.operation === 'objects'
                    ? `${(activePage.items ?? []).length} 行`
                    : `${(activePage.groups ?? []).length} 组`}
                  ）{activePage.more ? ' · 另有更多结果' : ''}
                </span>
              </div>

              {activePage.withheld.length > 0 && (
                <div className={styles.noticeWarn} role="status">
                  <IconAlertTriangle size={14} />
                  <span>
                    未开放字段已隐藏：
                    {activePage.withheld
                      .map((w) => formatWithheldLine(w, refMap))
                      .join('、')}
                  </span>
                </div>
              )}

              {activePage.operation === 'objects' ? (
                (activePage.items ?? []).length === 0 ? (
                  <div className={styles.emptyResult}>第 1 页无符合当前权限与条件的记录。</div>
                ) : (
                  <div className={styles.tableScroller}>
                    <table className={styles.resultTable} aria-label="试算明细结果">
                      <thead>
                        <tr>
                          {objectColumns.length > 0 ? (
                            objectColumns.map((col) => (
                              <th key={col.key}>
                                {col.unit ? `${col.label}（${col.unit}）` : col.label}
                              </th>
                            ))
                          ) : (
                            <th>记录</th>
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {(activePage.items ?? []).map((item, rowIdx) => (
                          <tr key={`${String(item.key)}-${rowIdx}`}>
                            {objectColumns.length > 0 ? (
                              objectColumns.map((col) => {
                                if (withheldPropNames.has(col.propertyApiName)) {
                                  return (
                                    <td key={col.key} className={styles.metricSub}>
                                      未开放
                                    </td>
                                  );
                                }
                                const rawVal =
                                  col.propertyApiName in item.properties
                                    ? item.properties[col.propertyApiName]
                                    : col.viewColumn && col.viewColumn in item.properties
                                      ? item.properties[col.viewColumn]
                                      : undefined;
                                return (
                                  <td key={col.key}>
                                    {formatCellScalar(rawVal, col.baseType, businessTimezone)}
                                  </td>
                                );
                              })
                            ) : (
                              <td>{item.title || String(item.key)}</td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              ) : (activePage.groups ?? []).length === 0 ? (
                <div className={styles.emptyResult}>第 1 页无统计分组结果。</div>
              ) : (
                (() => {
                  const groups = activePage.groups ?? [];
                  const firstGroup = groups[0];
                  const groupDefs =
                    activeDocForColumns?.operation === 'aggregate'
                      ? (activeDocForColumns.request.groupBy ?? [])
                      : [];
                  const metricDefs =
                    activeDocForColumns?.operation === 'aggregate'
                      ? (activeDocForColumns.request.metrics ?? [])
                      : [];
                  const groupCount = Math.max(groupDefs.length, firstGroup?.key.length ?? 0);
                  const metricCount = Math.max(metricDefs.length, firstGroup?.metrics.length ?? 0);
                  const objTypeId = activeDocForColumns?.objectType ?? draftDoc.objectType;

                  const groupCols = Array.from({ length: groupCount }, (_, idx) => {
                    const propRef = groupDefs[idx];
                    const resolved = propRef
                      ? resolveQueryPropertyRef(objTypeId, propRef, refMap)
                      : null;
                    return {
                      label:
                        resolved?.name ??
                        (propRef
                          ? resolveQueryPropertyName(objTypeId, propRef, refMap)
                          : `分组 ${idx + 1}`),
                      baseType: resolved?.baseType,
                    };
                  });

                  const metricCols = Array.from({ length: metricCount }, (_, idx) => {
                    const formatted = formatQueryMetric(metricDefs[idx], idx, objTypeId, refMap);
                    return formatted.unit
                      ? `${formatted.label}（${formatted.unit}）`
                      : formatted.label;
                  });

                  return (
                    <div className={styles.tableScroller}>
                      <table className={styles.resultTable} aria-label="试算统计结果">
                        <thead>
                          <tr>
                            {groupCols.map((col, idx) => (
                              <th key={`g-${idx}`}>{col.label}</th>
                            ))}
                            {metricCols.map((label, idx) => (
                              <th key={`m-${idx}`}>{label}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {groups.map((group, rowIdx) => (
                            <tr key={`grp-${rowIdx}`}>
                              {groupCols.map((col, idx) => (
                                <td key={`gv-${idx}`}>
                                  {formatCellScalar(group.key[idx], col.baseType, businessTimezone)}
                                </td>
                              ))}
                              {metricCols.map((_, idx) => {
                                const cell = formatMetricResultCell(group.metrics[idx]);
                                return (
                                  <td key={`mv-${idx}`}>
                                    <div className={styles.metricCell}>
                                      <span className={styles.metricPrimary}>{cell.primary}</span>
                                      {cell.sub && (
                                        <span className={styles.metricSub}>{cell.sub}</span>
                                      )}
                                    </div>
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  );
                })()
              )}

              <details className={styles.metaDetails} data-testid="query-trial-meta-details">
                <summary className={styles.detailsSummary}>
                  <span className={styles.detailsSummaryLeft}>
                    <IconChevronRight size={13} className={styles.detailsChevron} />
                    <span>回执、数据范围与水位</span>
                  </span>
                  <span className={styles.pageMeta}>发布 {result.release}</span>
                </summary>
                <div className={styles.detailsBody}>
                  <dl className={styles.kvList}>
                    <dt>读取发布</dt>
                    <dd>发布 {result.release}</dd>
                    <dt>草稿版本</dt>
                    <dd>r{result.changeRevision}</dd>
                    <dt>数据版本</dt>
                    <dd>{result.dataVersion}</dd>
                    <dt>试算回执</dt>
                    <dd>
                      <CopyCode label="试算回执" value={result.receipt} />
                    </dd>
                    <dt>数据快照</dt>
                    <dd>
                      <CopyCode label="数据快照" value={result.dataSnapshot} />
                    </dd>
                    {trialRecord?.requestId && (
                      <>
                        <dt>请求编号</dt>
                        <dd>
                          <CopyCode label="请求编号" value={trialRecord.requestId} />
                        </dd>
                      </>
                    )}
                    {effectiveRowScope.length > 0 && (
                      <>
                        <dt>可见数据范围</dt>
                        <dd>
                          <ul className={styles.plainList}>
                            {effectiveRowScope.map((scope, idx) => (
                              <li key={`${scope.objectType}-${idx}`}>
                                {formatRowScopeLine(scope, refMap)}
                              </li>
                            ))}
                          </ul>
                        </dd>
                      </>
                    )}
                    {activePage.freshness.length > 0 && (
                      <>
                        <dt>数据水位</dt>
                        <dd>
                          <ul className={styles.plainList}>
                            {activePage.freshness.map((f, idx) => (
                              <li key={`${f.objectType}-${idx}`}>
                                {formatFreshnessLine(f, refMap, businessTimezone)}
                              </li>
                            ))}
                          </ul>
                        </dd>
                      </>
                    )}
                    {activePage.issues.length > 0 && (
                      <>
                        <dt>值质量问题</dt>
                        <dd>
                          <ul className={styles.plainList}>
                            {activePage.issues.map((issue, idx) => (
                              <li key={`${issue.objectType}-${idx}`}>
                                {formatValueIssueLine(issue, refMap)}
                              </li>
                            ))}
                          </ul>
                        </dd>
                      </>
                    )}
                  </dl>
                </div>
              </details>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
