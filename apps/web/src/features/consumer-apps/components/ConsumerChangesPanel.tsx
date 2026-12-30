// 消费应用开放变更记录面板：按保留期游标分页展示发布、开放范围与启停事件，支持 410 过期游标重读。
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useMemo } from 'react';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { useRequestClient } from '../../../app/session/SessionContext';
import { shouldIgnoreReadError, toUiError } from '../../../shared/api/accessApi';
import {
  buildConsumerChangesQueryKey,
  type CatalogVersion,
  type ConsumerChangePage,
  type GrantDelta,
  listConsumerChanges,
} from '../../../shared/api/consumers';
import { ApiProblemError } from '../../../shared/api/requests';
import { Button, EmptyState, ErrorNotice, IconRefresh } from '../../../shared/ui';
import {
  flattenUniqueByKey,
  formatAnyGrantOperation,
  formatCatalogKind,
  formatConsumerTime,
} from '../model/consumerValidation';
import styles from '../ConsumerAppsPage.module.css';

export interface ConsumerChangesPanelProps {
  appId: string;
}

type ConsumerChangeEvent = ConsumerChangePage['items'][number];

function isInvalidCursorError(error: unknown): boolean {
  return (
    error instanceof ApiProblemError &&
    (error.problem.status === 410 || error.problem.code === 'invalid_cursor')
  );
}

function isGrantDelta(value: unknown): value is GrantDelta {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    ('operations' in value || 'properties' in value)
  );
}

function hasGrantDeltaItems(delta: GrantDelta | undefined): boolean {
  if (!delta) {
    return false;
  }
  const opsCount = Array.isArray(delta.operations) ? delta.operations.length : 0;
  const propsCount = Array.isArray(delta.properties) ? delta.properties.length : 0;
  return opsCount > 0 || propsCount > 0;
}

function formatEventKindLabel(event: ConsumerChangeEvent): {
  label: string;
  tone: 'neutral' | 'info' | 'warn';
} {
  if (event.kind === 'status') {
    if (event.summary.status === 'disabled') {
      return { label: '停用应用', tone: 'warn' };
    }
    if (event.summary.status === 'active') {
      return { label: '恢复启用', tone: 'info' };
    }
    return { label: '状态变更', tone: 'neutral' };
  }
  if (event.kind === 'grants') {
    return { label: '开放范围', tone: 'info' };
  }
  return { label: '发布变更', tone: 'neutral' };
}

function renderCatalogVersionChips(
  entries: readonly CatalogVersion[],
  variant: 'neutral' | 'warn',
): ReactElement {
  return (
    <div className={styles.changeChipList}>
      {entries.map((entry) => (
        <span
          key={`${entry.kind}:${entry.id}:${entry.version}`}
          className={variant === 'warn' ? styles.changeRefChipWarn : styles.changeRefChip}
        >
          <span className={styles.changeRefKind}>{formatCatalogKind(entry.kind)}</span>
          <code className={styles.monoStrong}>{entry.id}</code>
          <code className={styles.monoMuted}>当前版本 v{entry.version}</code>
        </span>
      ))}
    </div>
  );
}

function renderGrantPropertyDetails(
  entries: readonly CatalogVersion[],
  variant: 'neutral' | 'warn',
): ReactElement {
  return (
    <details className={styles.changePropDetails}>
      <summary className={styles.changePropSummary}>{entries.length} 项属性</summary>
      <div className={styles.changeChipList}>
        {entries.map((entry) => (
          <span
            key={`${entry.kind}:${entry.id}:${entry.version}`}
            className={variant === 'warn' ? styles.changeRefChipWarn : styles.changeRefChip}
          >
            {entry.kind !== 'property' && (
              <span className={styles.changeRefKind}>{formatCatalogKind(entry.kind)}</span>
            )}
            <code className={styles.monoStrong}>{entry.id}</code>
            <code className={styles.monoMuted}>当前版本 v{entry.version}</code>
          </span>
        ))}
      </div>
    </details>
  );
}

function renderEventBody(event: ConsumerChangeEvent): ReactElement | null {
  const { summary } = event;

  if (event.kind === 'status') {
    if (summary.status === 'disabled' || summary.status === 'active') {
      return null;
    }
    return <div className={styles.changeEmptyDetail}>无当前可见变更明细</div>;
  }

  if (event.kind === 'grants') {
    const resource = summary.resource;
    const added = summary.added;
    const removed = isGrantDelta(summary.removed) ? summary.removed : undefined;
    const addedOps = Array.isArray(added?.operations) ? added.operations : [];
    const addedProps = Array.isArray(added?.properties) ? added.properties : [];
    const removedOps = Array.isArray(removed?.operations) ? removed.operations : [];
    const removedProps = Array.isArray(removed?.properties) ? removed.properties : [];
    const hasAdded = hasGrantDeltaItems(added);
    const hasRemoved = hasGrantDeltaItems(removed);

    if (!resource && !hasAdded && !hasRemoved) {
      return <div className={styles.changeEmptyDetail}>无当前可见变更明细</div>;
    }

    return (
      <div className={styles.changeBody}>
        {resource && (
          <div className={styles.changeResourceRow}>
            <span className={styles.tagNeutral}>{formatCatalogKind(resource.kind)}</span>
            <code className={styles.monoStrong}>{resource.id}</code>
            <code className={styles.monoMuted}>当前版本 v{resource.version}</code>
          </div>
        )}

        {hasAdded && (
          <div className={styles.changeDeltaRow}>
            <span className={styles.changeDeltaLabel}>新增</span>
            <div className={styles.changeDeltaValues}>
              {addedOps.length > 0 && (
                <div className={styles.tagRow}>
                  {addedOps.map((op) => (
                    <span key={`add-op:${op}`} className={styles.tagInfo}>
                      {formatAnyGrantOperation(op)}
                    </span>
                  ))}
                </div>
              )}
              {addedProps.length > 0 && renderGrantPropertyDetails(addedProps, 'neutral')}
            </div>
          </div>
        )}

        {hasRemoved && (
          <div className={styles.changeDeltaRow}>
            <span className={styles.changeDeltaLabel}>收回</span>
            <div className={styles.changeDeltaValues}>
              {removedOps.length > 0 && (
                <div className={styles.tagRow}>
                  {removedOps.map((op) => (
                    <span key={`rem-op:${op}`} className={styles.tagWarn}>
                      {formatAnyGrantOperation(op)}
                    </span>
                  ))}
                </div>
              )}
              {removedProps.length > 0 && renderGrantPropertyDetails(removedProps, 'warn')}
            </div>
          </div>
        )}
      </div>
    );
  }

  const changed = Array.isArray(summary.changed) ? summary.changed : [];
  const deprecated = Array.isArray(summary.deprecated) ? summary.deprecated : [];
  const removed = Array.isArray(summary.removed) ? summary.removed : [];

  if (changed.length === 0 && deprecated.length === 0 && removed.length === 0) {
    return <div className={styles.changeEmptyDetail}>无当前可见变更明细</div>;
  }

  return (
    <div className={styles.changeBody}>
      {changed.length > 0 && (
        <div className={styles.changeDeltaRow}>
          <span className={styles.changeDeltaLabel}>更新</span>
          <div className={styles.changeDeltaValues}>
            {renderCatalogVersionChips(changed, 'neutral')}
          </div>
        </div>
      )}
      {deprecated.length > 0 && (
        <div className={styles.changeDeltaRow}>
          <span className={styles.changeDeltaLabel}>停用</span>
          <div className={styles.changeDeltaValues}>
            {renderCatalogVersionChips(deprecated, 'warn')}
          </div>
        </div>
      )}
      {removed.length > 0 && (
        <div className={styles.changeDeltaRow}>
          <span className={styles.changeDeltaLabel}>移除</span>
          <div className={styles.changeDeltaValues}>
            {renderCatalogVersionChips(removed, 'warn')}
          </div>
        </div>
      )}
    </div>
  );
}

/** 渲染消费应用开放变更记录；首次不传 after，仅在 hasMore 为真时按返回序号续页。 */
export function ConsumerChangesPanel({ appId }: ConsumerChangesPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const { queryScope } = useWorkspace();

  const queryKey = useMemo(
    () => buildConsumerChangesQueryKey(queryScope, appId),
    [appId, queryScope],
  );

  const query = useInfiniteQuery({
    queryKey,
    enabled: Boolean(appId),
    staleTime: 0,
    gcTime: 0,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam, signal }) =>
      listConsumerChanges(
        requestClient,
        appId,
        pageParam !== undefined ? { after: pageParam } : {},
        signal,
      ),
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.after : undefined),
  });

  const events = useMemo<ConsumerChangeEvent[]>(
    () =>
      flattenUniqueByKey(
        query.data?.pages.map((page) => page.items),
        (item) => String(item.seq),
      ),
    [query.data],
  );

  function handleResetFromRetentionStart(): void {
    void queryClient.resetQueries({ queryKey, exact: true });
  }

  const hasReadError = query.isError || query.isFetchNextPageError || query.isRefetchError;
  const showError = hasReadError && !shouldIgnoreReadError(query.error);
  const expiredCursor = showError && isInvalidCursorError(query.error);
  const errorInfo = showError
    ? toUiError(
        query.error,
        expiredCursor
          ? '记录游标已超出保留期，请从保留期首项重新读取。'
          : '变更记录加载失败。',
      )
    : null;

  if (showError && errorInfo && events.length === 0) {
    return (
      <ErrorNotice
        message={errorInfo.message}
        requestId={errorInfo.requestId ?? undefined}
        action={
          expiredCursor ? (
            <Button size="sm" kind="primary" onClick={handleResetFromRetentionStart}>
              从保留期首项重读
            </Button>
          ) : (
            <Button size="sm" onClick={handleResetFromRetentionStart}>
              重试
            </Button>
          )
        }
      />
    );
  }

  if (query.isPending || (hasReadError && !showError && events.length === 0)) {
    return (
      <div role="status" className={styles.loadingState}>
        正在加载变更记录…
      </div>
    );
  }

  return (
    <div className={styles.sectionBlock}>
      <div className={styles.sectionToolbar}>
        <div className={styles.toolbarMeta}>
          <span>已加载 {events.length} 条记录</span>
        </div>

        <Button
          size="sm"
          kind="secondary"
          icon={IconRefresh}
          loading={query.isFetching && !query.isFetchingNextPage}
          onClick={handleResetFromRetentionStart}
        >
          刷新
        </Button>
      </div>

      {events.length === 0 ? (
        <EmptyState message="当前保留期内暂无变更记录。" />
      ) : (
        <ol className={styles.changesList}>
          {events.map((event) => {
            const kindBadge = formatEventKindLabel(event);
            return (
              <li key={event.seq} className={styles.changeItem}>
                <div className={styles.changeItemHeader}>
                  <div className={styles.changeItemLead}>
                    <code className={styles.monoMuted}>#{event.seq}</code>
                    <span
                      className={
                        kindBadge.tone === 'warn'
                          ? styles.tagWarn
                          : kindBadge.tone === 'info'
                            ? styles.tagInfo
                            : styles.tagNeutral
                      }
                    >
                      {kindBadge.label}
                    </span>
                    <span className={styles.tagNeutral}>发布 #{event.release}</span>
                  </div>
                  <time className={styles.changeTime} dateTime={event.at}>
                    {formatConsumerTime(event.at, 'second')}
                  </time>
                </div>

                {renderEventBody(event)}
              </li>
            );
          })}
        </ol>
      )}

      {showError && errorInfo && events.length > 0 && (
        <ErrorNotice
          message={errorInfo.message}
          requestId={errorInfo.requestId ?? undefined}
          action={
            expiredCursor ? (
              <Button size="sm" kind="primary" onClick={handleResetFromRetentionStart}>
                从保留期首项重读
              </Button>
            ) : (
              <Button
                size="sm"
                onClick={() => {
                  void query.fetchNextPage();
                }}
              >
                重试加载
              </Button>
            )
          }
        />
      )}

      {query.hasNextPage && !expiredCursor && (
        <div className={styles.loadMoreBar}>
          <Button
            size="sm"
            kind="secondary"
            loading={query.isFetchingNextPage}
            onClick={() => {
              void query.fetchNextPage();
            }}
          >
            加载更多记录
          </Button>
        </div>
      )}
    </div>
  );
}
