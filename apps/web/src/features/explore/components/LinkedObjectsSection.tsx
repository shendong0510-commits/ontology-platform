// 对象详情内的关联对象区块：仿原型按可见关系端名分组展示最多 6 条紧凑卡片，仅在存在更多时显示“查看全部”。
import { type ReactElement, useMemo } from 'react';
import type { ObjectItem, ObjectKey, ObjectResult } from '../../../shared/api/objects';
import type { RequestClient } from '../../../shared/api/requests';
import { Button, cx, ErrorNotice } from '../../../shared/ui';
import {
  type RelationPreviewGroup,
  useObjectRelations,
} from '../hooks/useObjectRelations';
import {
  formatFreshnessSummary,
  formatRowScopeSummary,
  NO_DATA_ACCESS_MESSAGE,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
} from '../model/exploreQuery';
import {
  buildHomonymChipSubLabels,
  findUnlinkedForKey,
  hasCardinalityIssue,
  UNLINKED_REASON_LABELS,
} from '../model/exploreRelations';
import styles from '../ExplorePage.module.css';

export interface LinkedObjectsSectionProps {
  readonly ontology: string;
  readonly release: number;
  readonly dataSnapshot: string;
  readonly sourceMeta: ResolvedObjectTypeMeta;
  readonly sourceItem: ObjectItem;
  readonly scopeKey: string;
  readonly requestClient: RequestClient;
  readonly onRestart: () => void;
  readonly onSelectLinkedObject: (
    item: ObjectItem,
    targetMeta: ResolvedObjectTypeMeta,
    groupResult: ObjectResult,
  ) => void;
  readonly onOpenRelationView: (group: RelationPreviewGroup) => void;
  readonly onOpenGroupReceipt: (
    result: ObjectResult,
    targetMeta: ResolvedObjectTypeMeta,
    relationLabel: string,
  ) => void;
}

interface RelationGroupRowProps {
  readonly group: RelationPreviewGroup;
  readonly startKey: ObjectKey;
  readonly onSelectLinkedObject: LinkedObjectsSectionProps['onSelectLinkedObject'];
  readonly onOpenRelationView: LinkedObjectsSectionProps['onOpenRelationView'];
  readonly onOpenGroupReceipt: LinkedObjectsSectionProps['onOpenGroupReceipt'];
  readonly onRestart: () => void;
  readonly onRetryGroup: (directionId: string) => void;
}

function RelationGroupRow({
  group,
  startKey,
  onSelectLinkedObject,
  onOpenRelationView,
  onOpenGroupReceipt,
  onRetryGroup,
  onRestart,
}: RelationGroupRowProps): ReactElement {
  const { direction, targetMeta, status, result, error } = group;
  const items = useMemo(() => result?.items ?? [], [result?.items]);
  const unlinked = useMemo(
    () => findUnlinkedForKey(result, startKey),
    [result, startKey],
  );
  const homonymSubLabels = useMemo(
    () => buildHomonymChipSubLabels(items, targetMeta),
    [items, targetMeta],
  );
  const targetRowScope = useMemo(
    () => formatRowScopeSummary(result?.rowScope, targetMeta.apiName),
    [result?.rowScope, targetMeta.apiName],
  );
  const targetFreshness = useMemo(
    () => formatFreshnessSummary(result?.freshness, targetMeta.apiName, targetMeta.timeZone),
    [result?.freshness, targetMeta.apiName, targetMeta.timeZone],
  );

  const isUnresolvedEmpty = unlinked?.reason === 'unresolved' && items.length === 0;
  const countNum = typeof result?.total === 'number' ? result.total : undefined;
  const hasMore = Boolean(
    result && ((countNum !== undefined && countNum > items.length) || result.next),
  );
  const cardinalityWarn = hasCardinalityIssue(result?.issues, direction.endApiName);
  const needsLatestRequery =
    error?.kind === 'snapshot_expired' || error?.kind === 'data_unavailable';

  return (
    <div className={styles.relGroup}>
      <div className={styles.relHead}>
        <div className={styles.relHeadMain}>
          {status === 'ready' && result ? (
            <button
              type="button"
              className={styles.relGroupTrigger}
              aria-label={`查看 ${direction.endName} 关联明细`}
              onClick={() => onOpenRelationView(group)}
            >
              <span className={styles.relName}>{direction.endName}</span>
              {!isUnresolvedEmpty && countNum !== undefined && (
                <span className={styles.relCount}>{countNum}</span>
              )}
            </button>
          ) : (
            <>
              <span className={styles.relName}>{direction.endName}</span>
              {status === 'loading' && <span className={styles.relCount}>…</span>}
            </>
          )}
          {status === 'ready' && isUnresolvedEmpty && (
            <span className={cx(styles.statusTag, styles.statusTagWarn)}>无法确认</span>
          )}
          {cardinalityWarn && (
            <span className={cx(styles.statusTag, styles.statusTagWarn)}>超出基数约定</span>
          )}
          {targetFreshness.isStale && (
            <span
              className={cx(styles.statusTag, styles.statusTagWarn)}
              title={targetFreshness.lagText ? `滞后 ${targetFreshness.lagText}` : undefined}
            >
              已陈旧
            </span>
          )}
          {targetFreshness.isBehind && (
            <span className={cx(styles.statusTag, styles.statusTagInfo)}>待核验新快照</span>
          )}
          {!targetRowScope.isAll && !targetRowScope.isNone && targetRowScope.summary && (
            <span className={styles.relScopeMeta}>{targetRowScope.summary}</span>
          )}
        </div>

        {status === 'ready' && result && (
          <div className={styles.relHeadActions}>
            {hasMore && (
              <button
                type="button"
                className={styles.relActionPrimary}
                onClick={() => onOpenRelationView(group)}
              >
                查看全部
              </button>
            )}
            <button
              type="button"
              className={styles.relActionLink}
              aria-label={`查看 ${direction.endName} 读取依据`}
              onClick={() => onOpenGroupReceipt(result, targetMeta, direction.endName)}
            >
              依据
            </button>
          </div>
        )}
      </div>

      {status === 'error' && error ? (
        <ErrorNotice
          message={error.message}
          requestId={error.requestId}
          action={
            needsLatestRequery ? (
              <Button
                kind="secondary"
                size="sm"
                onClick={onRestart}
              >
                重新查询对象列表
              </Button>
            ) : error.retryable ? (
              <Button
                kind="secondary"
                size="sm"
                onClick={() => onRetryGroup(direction.id)}
              >
                重试
              </Button>
            ) : undefined
          }
        />
      ) : status === 'ready' && result ? (
        items.length > 0 ? (
          <div className={styles.relChips}>
            {items.map((item, idx) => {
              const keyStr = objectKeyToString(item.key);
              const titleText = item.title?.trim() || keyStr;
              const subLabel = homonymSubLabels.get(`${keyStr}::${idx}`);
              return (
                <button
                  key={`${keyStr}-${idx}`}
                  type="button"
                  className={styles.objChip}
                  onClick={() => onSelectLinkedObject(item, targetMeta, result)}
                >
                  <span className={styles.objChipTitle}>{titleText}</span>
                  {subLabel && <span className={styles.objChipSub}>{subLabel}</span>}
                </button>
              );
            })}
          </div>
        ) : unlinked && unlinked.reason !== 'empty' && unlinked.reason !== 'unresolved' ? (
          <div className={styles.relEmptyMeta}>{UNLINKED_REASON_LABELS[unlinked.reason]}</div>
        ) : targetRowScope.isNone ? (
          <div className={styles.relEmptyMeta}>{NO_DATA_ACCESS_MESSAGE}</div>
        ) : null
      ) : null}
    </div>
  );
}

/** 渲染当前选中对象的“关联对象”分区；仅展示已发布目录授权的可见方向，无可见方向时不占空位。 */
export function LinkedObjectsSection({
  ontology,
  release,
  dataSnapshot,
  sourceMeta,
  sourceItem,
  scopeKey,
  requestClient,
  onRestart,
  onSelectLinkedObject,
  onOpenRelationView,
  onOpenGroupReceipt,
}: LinkedObjectsSectionProps): ReactElement | null {
  const { status, discoveryError, groups, retryDiscovery, retryGroup } = useObjectRelations({
    enabled: Boolean(ontology && sourceMeta.apiName),
    ontology,
    release,
    dataSnapshot,
    startTypeApiName: sourceMeta.apiName,
    timeZone: sourceMeta.timeZone,
    startKey: sourceItem.key,
    scopeKey,
    requestClient,
  });

  if (status === 'idle') {
    return null;
  }

  if (status === 'discovering') {
    return (
      <section className={styles.drawerSection} aria-label="关联对象">
        <h3 className={styles.drawerSectionHeading}>关联对象</h3>
        <div role="status" className={styles.stateMeta}>
          正在加载关联对象…
        </div>
      </section>
    );
  }

  if (status === 'error' && discoveryError) {
    return (
      <section className={styles.drawerSection} aria-label="关联对象">
        <h3 className={styles.drawerSectionHeading}>关联对象</h3>
        <ErrorNotice
          message={discoveryError.message}
          requestId={discoveryError.requestId}
          action={
            discoveryError.kind === 'snapshot_expired' ? (
              <Button kind="secondary" size="sm" onClick={onRestart}>重新查询对象列表</Button>
            ) : (
              <Button kind="secondary" size="sm" onClick={retryDiscovery}>重试</Button>
            )
          }
        />
      </section>
    );
  }

  if (groups.length === 0) {
    return null;
  }

  return (
    <section className={styles.drawerSection} aria-label="关联对象">
      <h3 className={styles.drawerSectionHeading}>关联对象</h3>
      <div className={styles.relGroupList}>
        {groups.map((group) => (
          <RelationGroupRow
            key={group.direction.id}
            group={group}
            startKey={sourceItem.key}
            onSelectLinkedObject={onSelectLinkedObject}
            onOpenRelationView={onOpenRelationView}
            onOpenGroupReceipt={onOpenGroupReceipt}
            onRetryGroup={retryGroup}
            onRestart={onRestart}
          />
        ))}
      </div>
    </section>
  );
}
