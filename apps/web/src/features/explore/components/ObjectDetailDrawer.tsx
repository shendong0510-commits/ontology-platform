// 对象详情抽屉内容：仿原型左名右值两列紧凑展示属性，避免重复标题与主键，同屏相同范围与时效不重复。
import { Fragment, type ReactElement, type ReactNode, useMemo } from 'react';
import type { MissingObject, ObjectItem, ObjectKey, ObjectResult } from '../../../shared/api/objects';
import { Button, cx, ErrorNotice } from '../../../shared/ui';
import {
  type ClassifiedReadError,
  formatFreshnessSummary,
  formatPropertyValue,
  formatRowScopeSummary,
  getWithheldPropertySet,
  indexValueIssues,
  MISSING_KEY_LABELS,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
  type ResolvedPropertyMeta,
} from '../model/exploreQuery';
import {
  buildResultStatusSignature,
  type VisibleResultStatusSignature,
} from '../model/receiptReview';
import styles from '../ExplorePage.module.css';

export type DetailDrawerState =
  | { status: 'closed' }
  | {
      status: 'loading';
      key: string;
      originalKey: ObjectKey;
      title: string;
    }
  | {
      status: 'error';
      key: string;
      originalKey: ObjectKey;
      title: string;
      error: ClassifiedReadError;
      canFreshRequery: boolean;
    }
  | {
      status: 'missing';
      key: string;
      originalKey: ObjectKey;
      title: string;
      missing: MissingObject;
      result: ObjectResult;
    }
  | {
      status: 'ready';
      key: string;
      originalKey: ObjectKey;
      item: ObjectItem;
      result: ObjectResult;
    };

export interface ObjectDetailDrawerProps {
  meta: ResolvedObjectTypeMeta;
  state: DetailDrawerState;
  /** 同屏并排可见列表的状态签名；窄屏浮层或列表不在场时为 null，确保必要提示不丢失。 */
  visibleTableStatus: VisibleResultStatusSignature | null;
  /** 紧接在“属性”上方的可执行行动按钮行，仅在对象详情就绪且存在可提交行动时由外层注入。 */
  actionsNode?: ReactNode;
  /** 紧接在“属性”下方的关联对象区块，由外层在对象详情就绪时注入。 */
  relationsNode?: ReactNode;
  onRetryFreshByKey: (key: ObjectKey, title: string) => void;
}

/** 渲染右侧详情面板内的对象业务属性；主标题与主键各留一处，同屏相同范围、快照与隐藏集合不重复显示。 */
export function ObjectDetailDrawer({
  meta,
  state,
  visibleTableStatus,
  actionsNode,
  relationsNode,
  onRetryFreshByKey,
}: ObjectDetailDrawerProps): ReactElement | null {
  const activeResult =
    state.status === 'ready' || state.status === 'missing' ? state.result : null;

  const withheldSet = useMemo(
    () => getWithheldPropertySet(activeResult?.withheld, meta.apiName),
    [activeResult?.withheld, meta.apiName],
  );

  const withheldNames = useMemo(
    () =>
      Array.from(withheldSet).map(
        (propApi) => meta.propertyByApiName.get(propApi)?.name ?? propApi,
      ),
    [meta.propertyByApiName, withheldSet],
  );

  const rowScopeInfo = useMemo(
    () => formatRowScopeSummary(activeResult?.rowScope, meta.apiName),
    [activeResult?.rowScope, meta.apiName],
  );

  const freshnessInfo = useMemo(
    () => formatFreshnessSummary(activeResult?.freshness, meta.apiName),
    [activeResult?.freshness, meta.apiName],
  );

  const issueIndex = useMemo(
    () => indexValueIssues(activeResult?.issues, meta.apiName),
    [activeResult?.issues, meta.apiName],
  );

  const orderedDetailProperties = useMemo<ResolvedPropertyMeta[]>(() => {
    if (state.status !== 'ready') {
      return [];
    }
    const item = state.item;
    const list: ResolvedPropertyMeta[] = [];
    const seen = new Set<string>();

    const append = (prop: ResolvedPropertyMeta | undefined): void => {
      if (!prop || seen.has(prop.apiName) || withheldSet.has(prop.apiName)) {
        return;
      }
      seen.add(prop.apiName);
      list.push(prop);
    };

    if (meta.primaryKeyApiName) {
      append(meta.propertyByApiName.get(meta.primaryKeyApiName));
    }
    if (meta.titleApiName) {
      append(meta.propertyByApiName.get(meta.titleApiName));
    }
    for (const prop of meta.properties) {
      if (prop.visibility === 'prominent') {
        append(prop);
      }
    }
    for (const prop of meta.properties) {
      if (prop.visibility !== 'prominent') {
        append(prop);
      }
    }
    for (const key of Object.keys(item.properties)) {
      if (seen.has(key) || withheldSet.has(key)) {
        continue;
      }
      seen.add(key);
      list.push({
        apiName: key,
        name: key,
        searchable: false,
        filterable: false,
        isPrimaryKey: meta.primaryKeyApiName === key,
        isTitle: meta.titleApiName === key,
      });
    }

    return list;
  }, [meta, state, withheldSet]);

  if (state.status === 'closed') {
    return null;
  }

  if (state.status === 'loading') {
    return (
      <div role="status" className={styles.drawerContent}>
        <span className={styles.stateMeta}>正在加载对象详情…</span>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className={styles.drawerContent}>
        <ErrorNotice
          message={state.error.message}
          requestId={state.error.requestId}
          action={
            state.canFreshRequery ? (
              <Button
                kind="primary"
                size="sm"
                onClick={() => onRetryFreshByKey(state.originalKey, state.title)}
              >
                按最新清单重查
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  if (state.status === 'missing') {
    const missingText =
      MISSING_KEY_LABELS[state.missing.reason] ?? '未读取到该对象的可见数据。';
    return (
      <div className={styles.drawerContent}>
        <div role="status" className={styles.stateMeta}>
          {missingText}
        </div>
      </div>
    );
  }

  const { item, result } = state;
  const keyStr = objectKeyToString(item.key);
  const headerTitle = item.title || keyStr;
  const detailSignature = buildResultStatusSignature(result, meta.apiName);

  // 仅当标题属性与抽屉主标题完全一致、无值域外问题且非精确时间戳时省略重复行；
  // 若主键与标题为同一字段，由抽屉副标题标注主键字段名，避免正文重复展示同一值。
  const renderedRows = orderedDetailProperties
    .map((prop) => {
      const rawVal =
        prop.apiName in item.properties
          ? item.properties[prop.apiName]
          : prop.isPrimaryKey
            ? item.key
            : prop.isTitle
              ? item.title
              : undefined;
      const issue = issueIndex.get(`${keyStr}::${prop.apiName}`);
      const formatted = formatPropertyValue(rawVal, prop, item.properties, Boolean(issue));
      const fixedUnitSuffix =
        !formatted.isEmpty && prop.unitFixed && !issue ? ` ${prop.unitFixed}` : '';
      const displayText = `${formatted.text}${fixedUnitSuffix}`;

      const duplicatesHeaderTitle =
        prop.isTitle &&
        !issue &&
        prop.baseType !== 'timestamp' &&
        displayText === headerTitle;

      return {
        prop,
        issue,
        formatted,
        displayText,
        duplicatesHeaderTitle,
      };
    })
    .filter((entry) => !entry.duplicatesHeaderTitle);

  const sameSnapshotAsVisibleTable = Boolean(
    visibleTableStatus && detailSignature.snapshotKey === visibleTableStatus.snapshotKey,
  );
  const showDetailScope =
    !rowScopeInfo.isAll &&
    !rowScopeInfo.isNone &&
    Boolean(rowScopeInfo.summary) &&
    (!visibleTableStatus || detailSignature.rowScopeKey !== visibleTableStatus.rowScopeKey);
  const showDetailStale =
    freshnessInfo.isStale && !(sameSnapshotAsVisibleTable && visibleTableStatus?.isStale);
  const showDetailBehind =
    freshnessInfo.isBehind && !(sameSnapshotAsVisibleTable && visibleTableStatus?.isBehind);
  const showDetailWithheld =
    withheldNames.length > 0 &&
    (!visibleTableStatus || detailSignature.withheldKey !== visibleTableStatus.withheldKey);

  const showStatusRow = showDetailScope || showDetailStale || showDetailBehind;

  return (
    <div className={styles.drawerContent}>
      {showStatusRow && (
        <div className={styles.drawerCompactStatusRow}>
          {showDetailScope && rowScopeInfo.summary && (
            <span className={styles.provenanceItem}>{rowScopeInfo.summary}</span>
          )}
          {showDetailStale && (
            <span
              className={cx(styles.statusTag, styles.statusTagWarn)}
              title={freshnessInfo.lagText ? `滞后 ${freshnessInfo.lagText}` : undefined}
            >
              已陈旧
            </span>
          )}
          {showDetailBehind && (
            <span className={cx(styles.statusTag, styles.statusTagInfo)}>待核验新快照</span>
          )}
        </div>
      )}

      {actionsNode}

      {renderedRows.length > 0 && (
        <section className={styles.drawerSection} aria-label="对象属性">
          <h3 className={styles.drawerSectionHeading}>属性</h3>
          <dl className={styles.drawerPropGrid}>
            {renderedRows.map(({ prop, issue, formatted, displayText }) => (
              <Fragment key={prop.apiName}>
                <dt className={styles.drawerPropLabel}>
                  <span>{prop.name}</span>
                  {prop.isPrimaryKey && <span className={styles.headerKeyMark}>主键</span>}
                </dt>
                <dd
                  className={cx(
                    styles.drawerPropValue,
                    formatted.isEmpty && styles.drawerPropValueEmpty,
                  )}
                >
                  <span className={styles.drawerPropValueLine}>
                    <span>{displayText}</span>
                    {issue && (
                      <span className={cx(styles.statusTag, styles.statusTagWarn)}>
                        值域外（{issue.constraint}）
                      </span>
                    )}
                  </span>
                  {formatted.exactText && (
                    <details className={styles.exactTimeDetails}>
                      <summary>精确时刻</summary>
                      <code className={styles.monoCode}>{formatted.exactText}</code>
                    </details>
                  )}
                </dd>
              </Fragment>
            ))}
          </dl>
        </section>
      )}

      {relationsNode}

      {showDetailWithheld && (
        <details className={styles.compactDetails}>
          <summary>已隐藏 {withheldNames.length} 项</summary>
          <span className={styles.compactDetailsText}>{withheldNames.join('、')}</span>
        </details>
      )}
    </div>
  );
}
