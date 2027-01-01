// 重读原页结果视图：仅展示当次重读返回的授权候选或对象行、可见范围、缺失与值域问题，绝不沿用原结果。
import { type ReactElement, useMemo } from 'react';
import type { ObjectValueIssue } from '../../../shared/api/objects';
import type { RereadPage } from '../../../shared/api/receipts';
import { cx, ErrorNotice } from '../../../shared/ui';
import {
  formatFreshnessSummary,
  formatPropertyValue,
  formatRowScopeSummary,
  getWithheldPropertySet,
  indexValueIssues,
  MATCH_KIND_LABELS,
  MISSING_KEY_LABELS,
  objectKeyToString,
  type ResolvedObjectTypeMeta,
} from '../model/exploreQuery';
import {
  formatAggregateGroupKeyValue,
  formatAggregateNullCount,
  formatAggregateScalarValue,
  formatAggregateUnit,
  UNLINKED_REASON_LABELS,
} from '../model/exploreRelations';
import {
  type ClassifiedReceiptError,
  formatRereadEmptyMessage,
  parseRereadPageResult,
  type ReceiptEvidenceTarget,
} from '../model/receiptReview';
import styles from '../ExplorePage.module.css';

export interface ReceiptRereadViewProps {
  readonly target: ReceiptEvidenceTarget;
  readonly meta: ResolvedObjectTypeMeta | null;
  readonly selectedPage: number;
  readonly loading: boolean;
  readonly data: RereadPage | null;
  readonly error: ClassifiedReceiptError | null;
}

/** 渲染单个已读页的重读核验结论与真实返回条目。 */
export function ReceiptRereadView({
  target,
  meta,
  selectedPage,
  loading,
  data,
  error,
}: ReceiptRereadViewProps): ReactElement | null {
  const parsed = useMemo(
    () => (data ? parseRereadPageResult(data.result) : null),
    [data],
  );

  const rereadRowScope = useMemo(
    () => (parsed ? formatRowScopeSummary(parsed.rowScope, target.objectTypeApiName) : null),
    [parsed, target.objectTypeApiName],
  );

  const rereadFreshness = useMemo(
    () => (parsed ? formatFreshnessSummary(parsed.freshness, target.objectTypeApiName, meta?.timeZone ?? null) : null),
    [parsed, target.objectTypeApiName, meta?.timeZone],
  );

  const withheld = useMemo(
    () => getWithheldPropertySet(parsed?.withheld, target.objectTypeApiName),
    [parsed?.withheld, target.objectTypeApiName],
  );
  const rereadWithheldNames = Array.from(withheld).map(
    (api) => meta?.propertyByApiName.get(api)?.name ?? api,
  );

  const rereadIssueIndex = useMemo<Map<string, ObjectValueIssue>>(
    () => (parsed ? indexValueIssues(parsed.issues, target.objectTypeApiName) : new Map()),
    [parsed, target.objectTypeApiName],
  );

  const objectColumns = useMemo(() => {
    if (!parsed || parsed.kind !== 'objects') {
      return [];
    }
    const orderedKeys: string[] = [];
    const seen = new Set<string>();

    for (const prop of meta?.properties ?? []) {
      if (withheld.has(prop.apiName)) {
        continue;
      }
      if (parsed.items.some((row) => prop.apiName in row.properties) && !seen.has(prop.apiName)) {
        seen.add(prop.apiName);
        orderedKeys.push(prop.apiName);
      }
    }
    for (const row of parsed.items) {
      for (const propKey of Object.keys(row.properties)) {
        if (!seen.has(propKey) && !withheld.has(propKey)) {
          seen.add(propKey);
          orderedKeys.push(propKey);
        }
      }
    }
    return orderedKeys.filter(
      (colApi) => colApi !== meta?.titleApiName && colApi !== meta?.primaryKeyApiName,
    );
  }, [meta?.primaryKeyApiName, meta?.properties, meta?.titleApiName, parsed, withheld]);

  const outOfDomainCount = useMemo(
    () => (parsed ? parsed.issues.filter((item) => item.kind === 'out_of_domain').length : 0),
    [parsed],
  );
  const cardinalityIssueCount = useMemo(
    () => (parsed ? parsed.issues.filter((item) => item.kind === 'cardinality').length : 0),
    [parsed],
  );
  const unmappedIssueCount = useMemo(
    () => (parsed ? parsed.issues.filter((item) => item.kind === 'unmapped').length : 0),
    [parsed],
  );
  const showFromColumn = useMemo(
    () => Boolean(parsed && parsed.kind === 'objects' && parsed.items.some((row) => row.from !== undefined)),
    [parsed],
  );

  if (loading && !data) {
    return (
      <div role="status" className={styles.receiptStatusLine}>
        正在重读第 {selectedPage} 页…
      </div>
    );
  }

  if (error) {
    return <ErrorNotice message={error.message} requestId={error.requestId} />;
  }

  if (!data || !parsed) {
    return null;
  }

  return (
    <div className={styles.receiptResultBlock} aria-label="重读原页结果">
      <div className={styles.receiptResultHeadline}>
        <span className={cx(styles.statusTag, data.same ? styles.statusTagOk : styles.statusTagWarn)}>
          {data.same ? '与原页一致' : '与原页不同'}
        </span>
        <span className={styles.receiptResultMeta}>
          原页重读 · 第 {data.page} 页 · 发布 #{data.release}
        </span>
      </div>

      <div className={styles.receiptRereadFacts}>
        {rereadRowScope?.fullText && <span>可见数据范围：{rereadRowScope.fullText}</span>}
        {rereadFreshness?.isStale && (
          <span className={cx(styles.statusTag, styles.statusTagWarn)}>已陈旧</span>
        )}
        {rereadFreshness?.isBehind && (
          <span className={cx(styles.statusTag, styles.statusTagInfo)}>待核验新快照</span>
        )}
        {parsed.kind === 'lookup' && parsed.lookupStatus === 'no_index' && (
          <span className={cx(styles.statusTag, styles.statusTagWarn)}>无查找索引</span>
        )}
        {parsed.kind === 'lookup' && parsed.unique && (
          <span className={cx(styles.statusTag, styles.statusTagOk)}>唯一精确匹配</span>
        )}
        {parsed.coverage === 'partial' && <span className={styles.statusTag}>未完全列出</span>}
        {outOfDomainCount > 0 && (
          <span className={cx(styles.statusTag, styles.statusTagWarn)}>
            {outOfDomainCount} 处值域外
          </span>
        )}
        {cardinalityIssueCount > 0 && (
          <span className={cx(styles.statusTag, styles.statusTagWarn)}>
            {cardinalityIssueCount} 处超出基数约定
          </span>
        )}
        {unmappedIssueCount > 0 && (
          <span className={cx(styles.statusTag, styles.statusTagInfo)}>
            {unmappedIssueCount} 处接口属性未映射
          </span>
        )}
        {rereadWithheldNames.length > 0 && (
          <details className={styles.inlineCompactDetails}>
            <summary>已隐藏 {rereadWithheldNames.length} 项</summary>
            <span>{rereadWithheldNames.join('、')}</span>
          </details>
        )}
      </div>

      {parsed.missingKeys.length > 0 && (
        <ul className={styles.receiptBulletList} aria-label="缺失对象">
          {parsed.missingKeys.map((entry, idx) => {
            const keyStr = objectKeyToString(entry.key);
            return (
              <li key={`${keyStr}-${idx}`}>
                主键 <code className={styles.monoCode}>{keyStr}</code>：
                {MISSING_KEY_LABELS[entry.reason] ?? '未读取到对象。'}
              </li>
            );
          })}
        </ul>
      )}

      {parsed.unlinked.length > 0 && (
        <ul className={styles.receiptBulletList} aria-label="未关联起点">
          {parsed.unlinked.map((entry, idx) => {
            const keyStr = objectKeyToString(entry.key);
            return (
              <li key={`unlinked-${keyStr}-${idx}`}>
                起点 <code className={styles.monoCode}>{keyStr}</code>：
                {UNLINKED_REASON_LABELS[entry.reason]}
              </li>
            );
          })}
        </ul>
      )}

      {parsed.kind === 'aggregate' ? (
        parsed.groups.length === 0 ? (
          <div className={styles.receiptEmptyResult}>
            {formatRereadEmptyMessage('aggregate', Boolean(rereadRowScope?.isNone))}
          </div>
        ) : (
          <div className={styles.receiptTableWrap}>
            <table className={styles.receiptMiniTable} aria-label="重读统计分组">
              <thead>
                <tr>
                  {(parsed.groups[0]?.key ?? []).map((_, keyIdx) => (
                    <th key={`g-${keyIdx}`} scope="col">
                      {target.aggregateLabels?.groupByLabels[keyIdx] ?? `分组 ${keyIdx + 1}`}
                    </th>
                  ))}
                  {(parsed.groups[0]?.metrics ?? []).map((_, mIdx) => (
                    <th key={`m-${mIdx}`} scope="col">
                      {target.aggregateLabels?.metricLabels[mIdx] ?? `指标 ${mIdx + 1}`}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {parsed.groups.map((group, rowIdx) => (
                  <tr key={rowIdx}>
                    {group.key.map((keyVal, keyIdx) => (
                      <td key={`k-${keyIdx}`}>
                        {formatAggregateGroupKeyValue(keyVal,
                          meta?.propertyByApiName.get(target.aggregateLabels?.groupBy[keyIdx] ?? ''))}
                      </td>
                    ))}
                    {group.metrics.map((metric, mIdx) => {
                      const prop = meta?.propertyByApiName.get(target.aggregateLabels?.metrics[mIdx] ?? '');
                      const unitText = formatAggregateUnit(metric.unit);
                      const byUnitParts = Array.isArray(metric.byUnit)
                        ? metric.byUnit.map(
                            (entry) =>
                              `${formatAggregateScalarValue(entry.value, prop)} ${entry.unit}`,
                          )
                        : null;
                      const missingUnitText =
                        metric.missingUnit && metric.missingUnit > 0
                          ? `缺单位 ${metric.missingUnit} 条`
                          : '';
                      const mainText = byUnitParts
                        ? [...byUnitParts, ...(missingUnitText ? [missingUnitText] : [])].join('；') ||
                          '—'
                        : `${formatAggregateScalarValue(metric.value, prop)}${
                            metric.value !== null && unitText ? ` ${unitText}` : ''
                          }`;
                      const extras: string[] = [];
                      const nullCountText = formatAggregateNullCount(metric.nulls);
                      if (nullCountText) {
                        extras.push(nullCountText);
                      }
                      if (metric.exact === false) {
                        extras.push('浮点近似');
                      }
                      return (
                        <td key={`mv-${mIdx}`}>
                          {mainText}
                          {extras.length > 0 ? `（${extras.join('，')}）` : ''}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : parsed.kind === 'lookup' ? (
        parsed.lookupStatus === 'no_index' ? null : parsed.items.length === 0 ? (
          <div className={styles.receiptEmptyResult}>
            {formatRereadEmptyMessage('lookup', Boolean(rereadRowScope?.isNone))}
          </div>
        ) : (
          <ul className={styles.receiptCandidateList} aria-label="重读候选结果">
            {parsed.items.map((row, rowIdx) => {
              const keyStr = objectKeyToString(row.key);
              const matchLabel = row.match ? MATCH_KIND_LABELS[row.match] ?? row.match : null;
              const visibleEntries = Object.entries(row.properties).filter(
                ([propApi]) => !withheld.has(propApi) && propApi !== meta?.titleApiName && propApi !== meta?.primaryKeyApiName,
              );
              return (
                <li key={`${keyStr}-${rowIdx}`} className={styles.receiptCandidateItem}>
                  <div className={styles.lookupCandidateTitleRow}>
                    <span className={styles.lookupCandidateTitle}>{row.title || keyStr}</span>
                    {matchLabel && (
                      <span
                        className={cx(
                          styles.statusTag,
                          row.match === 'similar' ? styles.statusTagWarn : styles.statusTagInfo,
                        )}
                      >
                        {matchLabel}
                      </span>
                    )}
                    {row.code && <span className={styles.lookupCandidateCode}>编码 {row.code}</span>}
                    <span className={styles.lookupCandidateCode}>主键 {keyStr}</span>
                  </div>
                  {visibleEntries.length > 0 && (
                    <div className={styles.lookupCandidateProps}>
                      {visibleEntries.map(([propApi, rawVal]) => {
                        const propMeta = meta?.propertyByApiName.get(propApi);
                        const issue = rereadIssueIndex.get(`${keyStr}::${propApi}`);
                        const formatted = formatPropertyValue(
                          rawVal,
                          propMeta,
                          row.properties,
                          Boolean(issue),
                          { withheld },
                        );
                        return (
                          <span key={propApi} className={styles.lookupCandidatePropPair}>
                            <span className={styles.lookupCandidatePropName}>
                              {propMeta?.name ?? propApi}：
                            </span>
                            <span className={styles.lookupCandidatePropVal} title={formatted.exactText}>{formatted.text}</span>
                          </span>
                        );
                      })}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )
      ) : parsed.items.length === 0 ? (
        <div className={styles.receiptEmptyResult}>
          {formatRereadEmptyMessage('objects', Boolean(rereadRowScope?.isNone))}
        </div>
      ) : (
        <div className={styles.receiptTableWrap}>
          <table className={styles.receiptMiniTable} aria-label="重读原页数据">
            <thead>
              <tr>
                {showFromColumn && <th scope="col">起点主键</th>}
                <th scope="col">标题</th>
                <th scope="col">主键</th>
                {objectColumns.map((colApi) => (
                  <th key={colApi} scope="col">
                    {meta?.propertyByApiName.get(colApi)?.name ?? colApi}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {parsed.items.map((row, rowIdx) => {
                const keyStr = objectKeyToString(row.key);
                return (
                  <tr key={`${keyStr}-${rowIdx}`}>
                    {showFromColumn && (
                      <td className={styles.monoCode}>
                        {row.from !== undefined ? objectKeyToString(row.from) : '—'}
                      </td>
                    )}
                    <td>{row.title || keyStr}</td>
                    <td className={styles.monoCode}>{keyStr}</td>
                    {objectColumns.map((colApi) => {
                      const propMeta = meta?.propertyByApiName.get(colApi);
                      const issue = rereadIssueIndex.get(`${keyStr}::${colApi}`);
                      const formatted = formatPropertyValue(
                        row.properties[colApi],
                        propMeta,
                        row.properties,
                        Boolean(issue),
                        { withheld },
                      );
                      return (
                        <td
                          key={colApi}
                          title={formatted.exactText ?? formatted.rawText ?? undefined}
                        >
                          {formatted.text}
                          {issue ? '（值域外）' : ''}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
