// 可复用定义使用位置与改动影响清单组件：分页展示 direct 引用（含接口属性对应）与 impact 间接受影响及已解除项。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { resolveDomainName } from '../api/changes';
import { domainColor } from '../domainColor';
import {
  buildReusableUsesQueryKey,
  type DefinitionHit,
  type DefinitionHits,
  listDefinitionUses,
} from '../api/reusable';
import { ApiProblemError, isAbortOrStaleError, parseProblem } from '../api/requests';
import { Button, cx, EmptyState, ErrorNotice, StatusDot } from '../ui';
import { buildDefinitionTargetPath, DEFINITION_KIND_LABELS } from './reusableModel';
import styles from './ReusableShared.module.css';

const USES_PAGE_SIZE = 20;

export interface DefinitionUsesSectionProps {
  definitionId: string;
  changeId: string | null;
  view: 'direct' | 'impact';
  /** 可选接口属性稳定编号到名称的映射，用于在 direct 视图直观列出已匹配属性。 */
  interfacePropertyNames?: ReadonlyMap<string, string>;
  /** 可选覆盖空态提示。 */
  emptyMessage?: string;
  /** 允许点击命中项跳转到目标定义页并保留当前域与改动单。 */
  allowNavigate?: boolean;
}

/** 分页呈现指定定义在当前可见权限内的直接引用或改动影响范围，不透露无权域数量。 */
export function DefinitionUsesSection({
  definitionId,
  changeId,
  view,
  interfacePropertyNames,
  emptyMessage,
  allowNavigate = true,
}: DefinitionUsesSectionProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const navigate = useNavigate();

  const [cursorStack, setCursorStack] = useState<ReadonlyArray<string | null>>([null]);
  const [pageIndex, setPageIndex] = useState(0);

  const scopeResetKey = `${definitionId}::${changeId ?? 'pub'}::${view}::${workspace.selectedDomainValue ?? 'none'}`;
  useEffect(() => {
    setCursorStack([null]);
    setPageIndex(0);
  }, [scopeResetKey]);

  const currentCursor = cursorStack[pageIndex] ?? null;

  const queryKey = useMemo(
    () =>
      buildReusableUsesQueryKey(
        workspace.queryScope,
        definitionId,
        {
          changeId,
          view,
          cursor: currentCursor,
          pageSize: USES_PAGE_SIZE,
        },
        { domainScope: workspace.selectedDomainValue },
      ),
    [workspace.queryScope, workspace.selectedDomainValue, definitionId, changeId, view, currentCursor],
  );

  const query = useQuery<DefinitionHits>({
    queryKey,
    enabled: Boolean(definitionId),
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      listDefinitionUses(
        requestClient,
        definitionId,
        {
          change: changeId,
          view,
          pageSize: USES_PAGE_SIZE,
          cursor: currentCursor,
        },
        signal,
      ),
  });

  const errorProblem = useMemo(() => {
    if (!query.error || isAbortOrStaleError(query.error)) {
      return null;
    }
    return query.error instanceof ApiProblemError ? query.error.problem : parseProblem(null);
  }, [query.error]);

  const items = query.data?.items ?? [];
  const nextCursor = query.data?.next?.trim() || null;

  function handleOpenHit(hit: DefinitionHit): void {
    if (!allowNavigate) {
      return;
    }
    void navigate(workspace.buildPathWithDomain(buildDefinitionTargetPath(hit)));
  }

  if (errorProblem) {
    return (
      <ErrorNotice
        message={errorProblem.detail || errorProblem.title}
        requestId={errorProblem.requestId ?? undefined}
        action={
          <Button size="sm" kind="secondary" onClick={() => void query.refetch()}>
            重试
          </Button>
        }
      />
    );
  }

  if (query.isPending) {
    return (
      <div className={styles.loading} role="status">
        {view === 'impact' ? '正在计算可见影响范围…' : '正在读取使用位置…'}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <EmptyState
        message={
          emptyMessage ??
          (view === 'impact'
            ? '当前可见范围内暂无受影响的定义。'
            : '当前可见范围内暂无使用位置。')
        }
      />
    );
  }

  return (
    <div className={styles.stack} data-testid={`reusable-uses-${view}`}>
      <ul className={styles.usesList} aria-label={view === 'impact' ? '改动影响清单' : '使用位置清单'}>
        {items.map((hit) => {
          const domain = session.domains.find((d) => d.id === hit.domainId);
          const domainName = resolveDomainName(session.domains, hit.domainId);
          const kindLabel = DEFINITION_KIND_LABELS[hit.kind] ?? hit.kind;
          const isDraft = hit.model && typeof hit.revision === 'number';
          const implProps = hit.implementation?.properties ?? [];

          const cardContent = (
            <div className={styles.useMain}>
              <div className={styles.useTitleLine}>
                <span className={styles.tag}>{kindLabel}</span>
                <span className={styles.useName}>{hit.name || '未命名定义'}</span>
                {hit.model && hit.apiName && <code className={styles.mono}>{hit.apiName}</code>}
                {isDraft && <StatusDot tone="info" label="草稿" />}
                {hit.previousOnly && (
                  <span className={cx(styles.tag, styles.tagWarn)}>本次改动已解除</span>
                )}
              </div>
              <div className={styles.useMeta}>
                <span className={styles.domainInline}>
                  <span
                    className={styles.domainSwatch}
                    style={{ backgroundColor: domainColor(domain) }}
                    aria-hidden="true"
                  />
                  <span>{domainName}</span>
                </span>
                {hit.labels?.primary && <span>主标签：{hit.labels.primary}</span>}
                {hit.properties && hit.properties.length > 0 && (
                  <span>直接引用 {hit.properties.length} 个属性</span>
                )}
              </div>
              {implProps.length > 0 && (
                <ul className={styles.implList} aria-label="接口属性对应">
                  {implProps.map((mapping, idx) => {
                    const ifaceLabel =
                      interfacePropertyNames?.get(mapping.interfaceProperty) ??
                      `接口属性 ${idx + 1}`;
                    return (
                      <li key={`${mapping.interfaceProperty}-${mapping.property}`}>
                        {ifaceLabel} → 已绑定对象属性
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );

          return (
            <li key={`${hit.kind}:${hit.id}`}>
              {allowNavigate ? (
                <button
                  type="button"
                  className={cx(styles.useCard, styles.useCardButton)}
                  data-use-id={hit.id}
                  onClick={() => handleOpenHit(hit)}
                >
                  {cardContent}
                  <span className={styles.note}>打开</span>
                </button>
              ) : (
                <div className={styles.useCard} data-use-id={hit.id}>
                  {cardContent}
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {(pageIndex > 0 || nextCursor) && (
        <div className={styles.pagination}>
          <Button
            size="sm"
            kind="secondary"
            disabled={pageIndex === 0 || query.isFetching}
            onClick={() => setPageIndex((prev) => Math.max(0, prev - 1))}
          >
            上一页
          </Button>
          <span className={styles.pageInfo}>第 {pageIndex + 1} 页</span>
          <Button
            size="sm"
            kind="secondary"
            disabled={!nextCursor || query.isFetching}
            onClick={() => {
              if (!nextCursor) {
                return;
              }
              setCursorStack((prev) => {
                const next = prev.slice(0, pageIndex + 1);
                next[pageIndex + 1] = nextCursor;
                return next;
              });
              setPageIndex((prev) => prev + 1);
            }}
          >
            下一页
          </Button>
        </div>
      )}
    </div>
  );
}
