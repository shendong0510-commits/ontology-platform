// 链接抽样核对折叠区：按字段区分样本命中、无样本、待核验与真实 0 命中，展示分子分母、平均条数、重复与同一源行联合命中。
import { type ReactElement, useState } from 'react';
import type { LinkCardinality, LinkSample } from '../api/links';
import type { ParsedProblem } from '../api/requests';
import { Button, cx, ErrorNotice, IconChevronDown, IconChevronRight, IconRefresh, StatusDot } from '../ui';
import type { LinkSourceKind } from './linkModel';
import {
  formatLinkBothSampleDisplay,
  formatLinkSideSampleDisplay,
  summarizeLinkSampleDisplays,
} from './linkSampleFormat';
import styles from './LinkWizard.module.css';

export interface LinkSampleState {
  readonly status: 'idle' | 'loading' | 'loaded' | 'error';
  readonly data: LinkSample | null;
  readonly error: ParsedProblem | null;
}

export interface LinkSampleSectionProps {
  sampleState: LinkSampleState;
  canSample: boolean;
  fromObjectName: string;
  toObjectName: string;
  sourceKind: LinkSourceKind;
  cardinality: LinkCardinality;
  defaultOpen?: boolean;
  /** collapsible 用于配置页折叠查看；confirm 用于确认页紧凑首屏直出匹配与提醒、细项按需展开。 */
  variant?: 'collapsible' | 'confirm';
  onRetry: () => void;
}

/** 渲染链接抽样核对块：异步更新、不阻塞输入，确认页直接呈现关键匹配与低匹配提醒、细项按需展开。 */
export function LinkSampleSection({
  sampleState,
  canSample,
  fromObjectName,
  toObjectName,
  sourceKind,
  cardinality,
  defaultOpen = false,
  variant = 'collapsible',
  onRetry,
}: LinkSampleSectionProps): ReactElement {
  const [expanded, setExpanded] = useState(defaultOpen);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const isOneToOneFk = sourceKind === 'fk' && cardinality === 'oneToOne';
  const sideDisplays =
    sampleState.data?.samples.map((sideSample) =>
      formatLinkSideSampleDisplay(
        sideSample,
        sideSample.side === 'from' ? fromObjectName : toObjectName,
        { isOneToOneFk },
      ),
    ) ?? [];
  const bothDisplay = formatLinkBothSampleDisplay(sampleState.data?.both);

  const summaryBadge = (() => {
    if (!canSample) {
      return { tone: 'idle' as const, text: '待选键' };
    }
    if (sampleState.status === 'loading') {
      return { tone: 'info' as const, text: '正在抽样…' };
    }
    if (sampleState.status === 'error') {
      return { tone: 'bad' as const, text: '抽样失败' };
    }
    if (sampleState.status === 'loaded' && sampleState.data) {
      return summarizeLinkSampleDisplays(sideDisplays, bothDisplay);
    }
    return { tone: 'idle' as const, text: '待抽样' };
  })();

  if (variant === 'confirm') {
    const hasLoadedRows =
      sampleState.status === 'loaded' &&
      Boolean(sampleState.data) &&
      (sideDisplays.length > 0 || bothDisplay !== null);
    const hasExtraDetails =
      hasLoadedRows && sideDisplays.some((item) => Boolean(item.averageText || item.snapshotText));

    return (
      <section
        className={cx(
          styles.sampleConfirmBox,
          summaryBadge.tone === 'ok' && styles.sampleOk,
          summaryBadge.tone === 'warn' && styles.sampleWarn,
          summaryBadge.tone === 'idle' && styles.sampleIdle,
        )}
        data-testid="link-sample-section"
      >
        <div className={styles.sampleConfirmHead}>
          <div className={styles.sampleConfirmHeadMain}>
            <span className={styles.sampleConfirmTitle}>样本匹配</span>
            {!hasLoadedRows && <StatusDot tone={summaryBadge.tone} label={summaryBadge.text} />}
          </div>
          {hasExtraDetails && (
            <button
              type="button"
              className={styles.sampleDetailsBtn}
              aria-expanded={detailsOpen}
              data-testid="link-sample-details-toggle"
              onClick={() => setDetailsOpen((prev) => !prev)}
            >
              <span>{detailsOpen ? '收起详情' : '详情'}</span>
              {detailsOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
            </button>
          )}
        </div>

        <div className={styles.sampleConfirmBody} data-testid="link-sample-body">
          {!canSample ? (
            <p className={styles.mutedText}>请先选择两端对象与兼容的连接键。</p>
          ) : sampleState.status === 'loading' ? (
            <p className={styles.mutedText} role="status">
              正在读取样本（各表最多 1,000 行）…
            </p>
          ) : sampleState.status === 'error' && sampleState.error ? (
            <ErrorNotice
              message={sampleState.error.detail || sampleState.error.title}
              requestId={sampleState.error.requestId ?? undefined}
              action={
                <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetry}>
                  重新抽样
                </Button>
              }
            />
          ) : sampleState.status === 'loaded' && sampleState.data ? (
            <>
              <div className={styles.sampleCompactList}>
                {sideDisplays.map((item) => (
                  <div key={item.side} className={styles.sampleCompactRow}>
                    <div className={styles.sampleCompactLine}>
                      <span className={styles.sampleCompactLabel}>{item.title}</span>
                      <StatusDot tone={item.tone} label={item.matchText} />
                    </div>
                    {item.detailParts.length > 0 && (
                      <div className={styles.sampleDetailLine}>{item.detailParts.join(' · ')}</div>
                    )}
                    {item.warningText && (
                      <div className={styles.sampleWarnLine}>{item.warningText}</div>
                    )}
                    {detailsOpen && (item.averageText || item.snapshotText) && (
                      <div className={styles.sampleExtraBlock}>
                        {item.averageText && (
                          <div className={styles.sampleDetailLine}>{item.averageText}</div>
                        )}
                        {item.snapshotText && (
                          <div className={styles.sampleMetaLine}>{item.snapshotText}</div>
                        )}
                      </div>
                    )}
                  </div>
                ))}

                {bothDisplay && (
                  <div className={styles.sampleCompactRow}>
                    <div className={styles.sampleCompactLine}>
                      <StatusDot tone={bothDisplay.tone} label={bothDisplay.summary} />
                    </div>
                    {bothDisplay.detail && (
                      <div className={styles.sampleDetailLine}>{bothDisplay.detail}</div>
                    )}
                  </div>
                )}
              </div>
              <p className={styles.sampleScopeFootnote}>
                每张表抽取最多 1,000 行。
              </p>
            </>
          ) : (
            <p className={styles.mutedText}>等待抽样结果…</p>
          )}
        </div>
      </section>
    );
  }

  // 收起态单行摘要：展开后细节与提示已在正文中就地呈现，不再在折叠头重复
  const headerBadge = expanded ? null : summaryBadge;

  return (
    <section className={styles.sampleDisclosure} data-testid="link-sample-section">
      <button
        type="button"
        className={styles.disclosureTrigger}
        aria-expanded={expanded}
        data-testid="link-sample-toggle"
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className={styles.disclosureHeading}>
          {expanded ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
          <span>样本匹配</span>
        </span>
        {headerBadge && <StatusDot tone={headerBadge.tone} label={headerBadge.text} />}
      </button>

      {expanded && (
        <div className={styles.disclosureBody} data-testid="link-sample-body">
          {!canSample ? (
            <p className={styles.mutedText}>请先选择两端对象与兼容的连接键。</p>
          ) : sampleState.status === 'loading' ? (
            <p className={styles.mutedText} role="status">
              正在读取样本（各表最多 1,000 行）…
            </p>
          ) : sampleState.status === 'error' && sampleState.error ? (
            <ErrorNotice
              message={sampleState.error.detail || sampleState.error.title}
              requestId={sampleState.error.requestId ?? undefined}
              action={
                <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetry}>
                  重新抽样
                </Button>
              }
            />
          ) : sampleState.status === 'loaded' && sampleState.data ? (
            <div className={styles.sampleCards}>
              {sideDisplays.map((item) => (
                <div
                  key={item.side}
                  className={cx(
                    styles.sampleCard,
                    item.tone === 'ok' && styles.sampleOk,
                    item.tone === 'warn' && styles.sampleWarn,
                    item.tone === 'idle' && styles.sampleIdle,
                  )}
                >
                  <div className={styles.sampleCardHead}>
                    <span className={styles.sampleCardTitle}>{item.title}</span>
                    <StatusDot tone={item.tone} label={item.matchText} />
                  </div>
                  {item.averageText && (
                    <div className={styles.sampleMetricLine}>{item.averageText}</div>
                  )}
                  {item.detailParts.length > 0 && (
                    <div className={styles.sampleDetailLine}>{item.detailParts.join(' · ')}</div>
                  )}
                  {item.warningText && (
                    <div className={styles.sampleWarnLine}>{item.warningText}</div>
                  )}
                  {item.snapshotText && (
                    <div className={styles.sampleMetaLine}>{item.snapshotText}</div>
                  )}
                </div>
              ))}

              {bothDisplay && (
                <div
                  className={cx(
                    styles.sampleCard,
                    bothDisplay.tone === 'ok' && styles.sampleOk,
                    bothDisplay.tone === 'warn' && styles.sampleWarn,
                    bothDisplay.tone === 'idle' && styles.sampleIdle,
                  )}
                >
                  <div className={styles.sampleCardHead}>
                    <StatusDot tone={bothDisplay.tone} label={bothDisplay.summary} />
                  </div>
                  {bothDisplay.detail && (
                    <div className={styles.sampleDetailLine}>{bothDisplay.detail}</div>
                  )}
                </div>
              )}

              <p className={styles.sampleScopeFootnote}>
                每张表抽取最多 1,000 行。
              </p>
            </div>
          ) : (
            <p className={styles.mutedText}>等待抽样结果…</p>
          )}
        </div>
      )}
    </section>
  );
}
