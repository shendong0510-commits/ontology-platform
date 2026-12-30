// 对象详情内可复用的“关系”面板：支持对象草稿编辑器与只读详情（建模视图与业务视图），可分页查看与原地新建关系。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { resolveDomainName } from '../api/changes';
import { canReadModelingForDomainId } from '../api/definitions';
import { domainColor } from '../domainColor';
import {
  buildObjectLinksQueryKey,
  type LinkPage,
  type LinkSummary,
  listLinks,
} from '../api/links';
import { ApiProblemError, isAbortOrStaleError, parseProblem } from '../api/requests';
import { Button, cx, EmptyState, ErrorNotice, IconPlus, StatusDot } from '../ui';
import {
  buildDirectionalViewsForObject,
  LINK_CARDINALITY_LABELS,
  LINK_SOURCE_KIND_LABELS,
} from './linkModel';
import styles from './ObjectRelationsPanel.module.css';

const OBJECT_LINKS_PAGE_SIZE = 50;

export interface ObjectRelationsPanelProps {
  /** 当前对象类型稳定 ID；尚未首次保存的全新对象草稿传 null。 */
  objectId: string | null;
  objectDomainId: string;
  /** 对象详情首包携带的首页关系（如有），用于零闪烁首屏呈现。 */
  initialLinks?: LinkPage;
  /** 当前查看/编辑所在的改动单 ID；已发布视图传 null。 */
  changeId: string | null;
  /** true 为建模视图（展示 API 名、连接方式、草稿标记与新建入口）；false 为业务视图。 */
  isModelingView: boolean;
  /** 是否允许当前成员从此处触发“新建关系”（未选单或当前域只读时同样可为 true，由回调引导选单/选域）。 */
  canCreateLink: boolean;
  selectedLinkId?: string | null;
  onInspectLink: (link: LinkSummary) => void;
  onCreateLink?: () => void;
}

/** 渲染单个对象类型的全部可见关联关系，按当前对象视角展示两端短句与数量上限。 */
export function ObjectRelationsPanel({
  objectId,
  objectDomainId,
  initialLinks,
  changeId,
  isModelingView,
  canCreateLink,
  selectedLinkId = null,
  onInspectLink,
  onCreateLink,
}: ObjectRelationsPanelProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();

  const [cursorStack, setCursorStack] = useState<ReadonlyArray<string | null>>([null]);
  const [pageIndex, setPageIndex] = useState(0);

  const resetScopeKey = `${objectId ?? 'unsaved'}::${changeId ?? 'pub'}::${workspace.selectedDomainValue ?? 'none'}`;
  useEffect(() => {
    setCursorStack([null]);
    setPageIndex(0);
  }, [resetScopeKey]);

  const currentCursor = cursorStack[pageIndex] ?? null;

  const queryKey = useMemo(
    () =>
      buildObjectLinksQueryKey(
        workspace.queryScope,
        {
          objectType: objectId ?? '__unsaved__',
          changeId,
          cursor: currentCursor,
          pageSize: OBJECT_LINKS_PAGE_SIZE,
        },
        { domainScope: workspace.selectedDomainValue },
      ),
    [workspace.queryScope, workspace.selectedDomainValue, objectId, changeId, currentCursor],
  );

  const query = useQuery<LinkPage>({
    queryKey,
    enabled: Boolean(objectId),
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      listLinks(
        requestClient,
        {
          objectType: objectId!,
          change: changeId,
          cursor: currentCursor,
          pageSize: OBJECT_LINKS_PAGE_SIZE,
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

  const effectivePage: LinkPage | undefined =
    query.data ?? (pageIndex === 0 ? initialLinks : undefined);
  const items = effectivePage?.items ?? [];
  const nextCursor = effectivePage?.next?.trim() || null;

  const rows = useMemo(() => {
    if (!objectId) {
      return [];
    }
    const result: Array<{
      readonly rowKey: string;
      readonly link: LinkSummary;
      readonly view: ReturnType<typeof buildDirectionalViewsForObject>[number];
    }> = [];
    for (const link of items) {
      const views = buildDirectionalViewsForObject(link, objectId);
      for (const view of views) {
        result.push({
          rowKey: `${link.id}::${view.direction}`,
          link,
          view,
        });
      }
    }
    return result;
  }, [items, objectId]);

  if (!objectId) {
    return (
      <div className={styles.root} data-testid="object-relations-panel">
        <EmptyState message="请先保存对象草稿，再查看或建立关系。" />
      </div>
    );
  }

  const showCreateButton = isModelingView && canCreateLink && Boolean(onCreateLink);
  const hasItems = rows.length > 0;

  return (
    <div className={styles.root} data-testid="object-relations-panel">
      {hasItems && (
        <div className={styles.toolbar}>
          <p className={styles.summaryText}>
            {nextCursor || pageIndex > 0
              ? `第 ${pageIndex + 1} 页 · 显示 ${items.length} 条关系`
              : `共 ${items.length} 条可见关系`}
          </p>
          {showCreateButton && (
            <Button
              size="sm"
              kind="primary"
              icon={IconPlus}
              onClick={onCreateLink}
              data-testid="object-relations-create-btn"
            >
              新建关系
            </Button>
          )}
        </div>
      )}

      {errorProblem ? (
        <ErrorNotice
          message={errorProblem.detail || errorProblem.title}
          requestId={errorProblem.requestId ?? undefined}
          action={
            <Button size="sm" kind="secondary" onClick={() => void query.refetch()}>
              重试
            </Button>
          }
        />
      ) : query.isPending && !effectivePage ? (
        <div className={styles.loading} role="status">
          正在读取当前对象的关系…
        </div>
      ) : !hasItems ? (
        <EmptyState
          message="暂无关系"
          action={
            showCreateButton ? (
              <Button
                size="sm"
                kind="primary"
                icon={IconPlus}
                onClick={onCreateLink}
                data-testid="object-relations-create-btn"
              >
                新建关系
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <ul className={styles.list} aria-label="对象关联关系列表">
            {rows.map(({ rowKey, link, view }) => {
              const isSelected = selectedLinkId === link.id;
              // 摘要无 sourceKind 时仅展示业务说明（跨域链接可能某端仅有业务可读权）
              const linkDomain = session.domains.find((d) => d.id === link.domainId);
              const rowModeling =
                isModelingView &&
                canReadModelingForDomainId(session, link.domainId) &&
                Boolean(link.sourceKind);
              const isDraft = typeof link.revision === 'number';
              const linkDomainName = resolveDomainName(session.domains, link.domainId);
              const showDomainBadge = link.domainId !== objectDomainId || Boolean(linkDomain?.isPublic);
              const graphSearch = new URLSearchParams();
              const canUseObjectDomain = session.domains.some((d) => d.id === objectDomainId);
              const canUseLinkDomain = session.domains.some((d) => d.id === link.domainId);
              const targetDomainScope =
                workspace.isAllDomainsSelected ||
                workspace.selectedDomainValue === objectDomainId ||
                workspace.selectedDomainValue === link.domainId
                  ? workspace.selectedDomainValue
                  : canUseObjectDomain
                    ? objectDomainId
                    : canUseLinkDomain
                      ? link.domainId
                      : workspace.selectedDomainValue;
              if (targetDomainScope) {
                graphSearch.set('domain', targetDomainScope);
              }
              if (changeId) {
                graphSearch.set('change', changeId);
              }
              graphSearch.set('select', link.id);
              const graphHref = `/type-graph?${graphSearch.toString()}`;

              return (
                <li
                  key={rowKey}
                  className={cx(styles.row, isSelected && styles.rowSelected)}
                >
                  <button
                    type="button"
                    className={styles.rowMainBtn}
                    aria-current={isSelected ? 'true' : undefined}
                    data-link-row-id={link.id}
                    onClick={() => onInspectLink(link)}
                  >
                    <div className={styles.rowMain}>
                      <div className={styles.rowTitleLine}>
                        <span className={styles.endName}>{view.endName}</span>
                        <span className={styles.counterpart}>→ {view.counterpartName}</span>
                        <span className={styles.tag}>{view.limitLabel}</span>
                        {rowModeling && view.endApiName && (
                          <code className={styles.apiCode}>{view.endApiName}</code>
                        )}
                        {rowModeling && isDraft && <StatusDot tone="info" label="草稿" />}
                      </div>
                      <p className={styles.sentence}>{view.sentence}</p>
                      <div className={styles.rowMeta}>
                        <span>{LINK_CARDINALITY_LABELS[link.cardinality] ?? link.cardinality}</span>
                        {rowModeling && link.sourceKind && (
                          <span>{LINK_SOURCE_KIND_LABELS[link.sourceKind]}</span>
                        )}
                        {showDomainBadge && (
                          <span className={styles.domainInline}>
                            <span
                              className={styles.domainSwatch}
                              style={{ backgroundColor: domainColor(linkDomain) }}
                              aria-hidden="true"
                            />
                            <span>归属分组：{linkDomainName}</span>
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                  <div className={styles.rowActions}>
                    <Link
                      to={graphHref}
                      className={styles.graphLink}
                      data-testid={`object-relation-view-graph-${link.id}`}
                    >
                      在图中查看
                    </Link>
                    <button
                      type="button"
                      className={styles.detailActionBtn}
                      onClick={() => onInspectLink(link)}
                    >
                      查看详情
                    </button>
                  </div>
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
              <span className={styles.pageIndicator}>第 {pageIndex + 1} 页</span>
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
        </>
      )}
    </div>
  );
}
