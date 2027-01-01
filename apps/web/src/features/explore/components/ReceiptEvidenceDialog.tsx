// 读取依据对话框：展示原读取必要事实、按需展开的原始时间与编号，以及紧凑的“重读原页”与“复核当前结果”核验区。
import { type ReactElement, useEffect, useMemo, useRef } from 'react';
import type { RequestClient } from '../../../shared/api/requests';
import {
  Button,
  cx,
  Dialog,
  ErrorNotice,
  IconCheck,
  IconCopy,
  IconRefresh,
  Select,
  type SelectOption,
} from '../../../shared/ui';
import { useCopyFeedback, useReceiptEvidence } from '../hooks/useReceiptEvidence';
import {
  formatFreshnessSummary,
  formatRowScopeSummary,
  getWithheldPropertySet,
  type ResolvedObjectTypeMeta,
} from '../model/exploreQuery';
import { formatTimestampDisplay, formatTimestampExact } from '../model/exploreTime';
import {
  RECEIPT_SOURCE_LABELS,
  RECEIPT_TOOL_LABELS,
  type ReceiptEvidenceTarget,
} from '../model/receiptReview';
import { ReceiptRereadView } from './ReceiptRereadView';
import { ReceiptReviewView } from './ReceiptReviewView';
import styles from '../ExplorePage.module.css';

export interface ReceiptEvidenceDialogProps {
  readonly open: boolean;
  readonly target: ReceiptEvidenceTarget | null;
  readonly meta: ResolvedObjectTypeMeta | null;
  readonly ontology: string;
  readonly businessTimezone: string | null;
  readonly scopeKey: string;
  readonly requestClient: RequestClient;
  readonly onClose: () => void;
}

/** 渲染轻量“读取依据”对话框：保留原页选中状态，无底部多余空白栏，核验反馈切换后即时可见。 */
export function ReceiptEvidenceDialog({
  open,
  target,
  meta,
  ontology,
  businessTimezone,
  scopeKey,
  requestClient,
  onClose,
}: ReceiptEvidenceDialogProps): ReactElement | null {
  const {
    receipt,
    receiptLoading,
    receiptError,
    selectedPage,
    rereadData,
    rereadLoading,
    rereadError,
    reviewData,
    reviewLoading,
    reviewError,
    activeView,
    resultScrollTick,
    setActiveView,
    selectPage,
    retryReceipt,
    runReread,
    runReview,
  } = useReceiptEvidence({
    open,
    target,
    ontology,
    scopeKey,
    requestClient,
  });

  const copyResetSignal = `${open ? '1' : '0'}:${target?.receiptId ?? ''}:${scopeKey}`;
  const { copiedKey, copyValue } = useCopyFeedback(copyResetSignal);
  const resultHostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (resultScrollTick === 0 || !activeView) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      resultHostRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [resultScrollTick, activeView]);

  const targetRowScope = useMemo(
    () => (target ? formatRowScopeSummary(target.rowScope, target.objectTypeApiName) : null),
    [target],
  );
  const targetFreshness = useMemo(
    () => (target ? formatFreshnessSummary(target.freshness, target.objectTypeApiName, businessTimezone) : null),
    [target, businessTimezone],
  );
  const targetWithheldNames = useMemo(() => {
    if (!target) {
      return [];
    }
    const set = getWithheldPropertySet(target.withheld, target.objectTypeApiName);
    return Array.from(set).map((propApi) => meta?.propertyByApiName.get(propApi)?.name ?? propApi);
  }, [meta, target]);

  const pageOptions = useMemo<SelectOption<string>[]>(() => {
    const count = Math.max(1, receipt?.pages || 1);
    const list: SelectOption<string>[] = [];
    for (let p = 1; p <= count; p += 1) {
      list.push({ value: String(p), label: `第 ${p} 页` });
    }
    return list;
  }, [receipt?.pages]);

  if (!open || !target) {
    return null;
  }

  const sourceLabel = receipt ? RECEIPT_SOURCE_LABELS[receipt.source] ?? receipt.source : '';
  const toolLabel = receipt ? RECEIPT_TOOL_LABELS[receipt.tool] ?? receipt.tool : '';

  const hasRereadOutput = Boolean(rereadData || rereadError || rereadLoading);
  const hasReviewOutput = Boolean(reviewData || reviewError || reviewLoading);
  const canSwitchViews = hasRereadOutput && hasReviewOutput;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          onClose();
        }
      }}
      title={`读取依据 · ${target.originLabel}`}
      size="lg"
      className={styles.receiptDialog}
    >
      <div className={styles.receiptBody}>
        {receiptLoading ? (
          <div role="status" className={styles.receiptStatusLine}>
            正在读取回执依据…
          </div>
        ) : receiptError ? (
          <ErrorNotice
            message={receiptError.message}
            requestId={receiptError.requestId}
            action={
              receiptError.retryable ? (
                <Button kind="secondary" size="sm" icon={IconRefresh} onClick={retryReceipt}>
                  重试
                </Button>
              ) : undefined
            }
          />
        ) : receipt ? (
          <>
            {/* 1. 原读取必要事实（业务时区；原始偏移时间与长回执号收纳到下方按需展开） */}
            <section className={styles.receiptSection} aria-label="读取信息">
              <dl className={styles.receiptMetaGrid}>
                <div className={styles.receiptMetaCell}>
                  <dt className={styles.evidenceLabel}>原发布</dt>
                  <dd className={styles.receiptMetaValue}>#{receipt.release}</dd>
                </div>
                <div className={styles.receiptMetaCell}>
                  <dt className={styles.evidenceLabel}>读取人</dt>
                  <dd className={styles.receiptMetaValue}>{receipt.actor}</dd>
                </div>
                <div className={styles.receiptMetaCell}>
                  <dt className={styles.evidenceLabel}>读取时刻</dt>
                  <dd className={styles.receiptMetaValue}>
                    {formatTimestampDisplay(receipt.readAt, businessTimezone)}
                  </dd>
                </div>
                <div className={styles.receiptMetaCell}>
                  <dt className={styles.evidenceLabel}>页数状态</dt>
                  <dd className={styles.receiptMetaValue}>
                    已读 {receipt.pages} 页 · {receipt.complete ? '已读完' : '未读完'}
                  </dd>
                </div>
                <div className={styles.receiptMetaCell}>
                  <dt className={styles.evidenceLabel}>读取方式</dt>
                  <dd className={styles.receiptMetaValue}>
                    {sourceLabel}
                    {toolLabel ? ` · ${toolLabel}` : ''}
                  </dd>
                </div>
                {targetRowScope?.fullText && (
                  <div className={styles.receiptMetaCell}>
                    <dt className={styles.evidenceLabel}>原数据范围</dt>
                    <dd className={styles.receiptMetaValue}>{targetRowScope.fullText}</dd>
                  </div>
                )}
                {(targetFreshness?.text || targetFreshness?.isStale || targetFreshness?.isBehind) && (
                  <div className={styles.receiptMetaCellWide}>
                    <dt className={styles.evidenceLabel}>数据覆盖</dt>
                    <dd className={styles.receiptMetaValue}>
                      {targetFreshness.text && <span>{targetFreshness.text}</span>}
                      {targetFreshness.isStale && (
                        <span className={cx(styles.statusTag, styles.statusTagWarn)}>
                          已陈旧{targetFreshness.lagText ? `（滞后 ${targetFreshness.lagText}）` : ''}
                        </span>
                      )}
                      {targetFreshness.isBehind && (
                        <span className={cx(styles.statusTag, styles.statusTagInfo)}>
                          待核验新快照
                        </span>
                      )}
                    </dd>
                  </div>
                )}
                {businessTimezone && (
                  <div className={styles.receiptMetaCell}>
                    <dt className={styles.evidenceLabel}>业务时区</dt>
                    <dd className={styles.receiptMetaValue}>{businessTimezone}</dd>
                  </div>
                )}
                {targetWithheldNames.length > 0 && (
                  <div className={styles.receiptMetaCell}>
                    <dt className={styles.evidenceLabel}>已隐藏属性</dt>
                    <dd className={styles.receiptMetaValue}>
                      {targetWithheldNames.join('、')}（{targetWithheldNames.length} 项）
                    </dd>
                  </div>
                )}
              </dl>

              {receipt.sources.length > 0 && (
                <div className={styles.receiptSourcesBlock}>
                  <span className={styles.receiptSubheading}>来源表与快照</span>
                  <ul className={styles.receiptSourcesList}>
                    {receipt.sources.map((src, idx) => {
                      const snapKey = `snap:${idx}:${src.snapshot}`;
                      return (
                        <li
                          key={`${src.table}-${src.snapshot}-${idx}`}
                          className={styles.receiptSourceRow}
                        >
                          <code className={styles.monoCode}>{src.table}</code>
                          <span className={styles.receiptSnapshotGroup}>
                            <code className={styles.receiptSnapshotCode}>快照 {src.snapshot}</code>
                            <Button
                              kind="ghost"
                              size="sm"
                              icon={copiedKey === snapKey ? IconCheck : IconCopy}
                              aria-label={`复制表 ${src.table} 快照号`}
                              onClick={() => void copyValue(snapKey, src.snapshot)}
                            />
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              <details className={styles.drawerDetailsDisclosure}>
                <summary className={styles.drawerDetailsSummary}>原始时间与回执编号</summary>
                <div className={styles.drawerDetailsBody}>
                  <div className={styles.evidenceItem}>
                    <span className={styles.evidenceLabel}>读取精确时刻</span>
                    <code className={styles.monoCode}>{formatTimestampExact(receipt.readAt)}</code>
                  </div>
                  {targetFreshness?.exactCoveredThrough && (
                    <div className={styles.evidenceItem}>
                      <span className={styles.evidenceLabel}>覆盖精确时刻</span>
                      <code className={styles.monoCode}>{targetFreshness.exactCoveredThrough}</code>
                    </div>
                  )}
                  <div className={styles.evidenceItem}>
                    <span className={styles.evidenceLabel}>回执号</span>
                    <div className={styles.evidenceValueRow}>
                      <code className={styles.monoCode}>{receipt.receipt}</code>
                      <Button
                        kind="secondary"
                        size="sm"
                        icon={copiedKey === 'receipt' ? IconCheck : IconCopy}
                        onClick={() => void copyValue('receipt', receipt.receipt)}
                      >
                        {copiedKey === 'receipt' ? '已复制' : '复制'}
                      </Button>
                    </div>
                  </div>
                  <div className={styles.evidenceItem}>
                    <span className={styles.evidenceLabel}>读取清单</span>
                    <div className={styles.evidenceValueRow}>
                      <code className={styles.monoCode}>{target.dataSnapshot}</code>
                      <Button
                        kind="secondary"
                        size="sm"
                        icon={copiedKey === 'snapshot' ? IconCheck : IconCopy}
                        onClick={() => void copyValue('snapshot', target.dataSnapshot)}
                      >
                        {copiedKey === 'snapshot' ? '已复制' : '复制'}
                      </Button>
                    </div>
                  </div>
                  <div className={styles.evidenceItem}>
                    <span className={styles.evidenceLabel}>数据版本</span>
                    <div className={styles.evidenceValueRow}>
                      <code className={styles.monoCode}>{target.dataVersion}</code>
                      <Button
                        kind="secondary"
                        size="sm"
                        icon={copiedKey === 'version' ? IconCheck : IconCopy}
                        onClick={() => void copyValue('version', target.dataVersion)}
                      >
                        {copiedKey === 'version' ? '已复制' : '复制'}
                      </Button>
                    </div>
                  </div>
                </div>
              </details>
            </section>

            {/* 2. 紧凑核验操作条与即时可见的结果区（重读原页 / 复核当前结果分明且不互相顶出视口） */}
            {!receipt.replayable ? (
              <div role="status" className={styles.receiptStatusLine}>
                此回执不支持重读原页与复核当前结果。
              </div>
            ) : (
              <section className={styles.receiptSection} aria-label="回执核验">
                <div className={styles.receiptActionBar}>
                  <div className={styles.receiptActionControls}>
                    {receipt.pages > 1 ? (
                      <Select
                        size="sm"
                        aria-label="选择重读页码"
                        options={pageOptions}
                        value={String(selectedPage)}
                        onValueChange={(val) => {
                          if (val) {
                            selectPage(Number.parseInt(val, 10));
                          }
                        }}
                      />
                    ) : (
                      <span className={styles.receiptPageBadge}>第 1 页</span>
                    )}
                    <Button
                      kind="secondary"
                      size="sm"
                      loading={rereadLoading}
                      onClick={() => void runReread()}
                    >
                      重读原页
                    </Button>
                    <Button
                      kind="secondary"
                      size="sm"
                      loading={reviewLoading}
                      onClick={() => void runReview()}
                    >
                      复核当前结果
                    </Button>
                  </div>

                  {canSwitchViews && (
                    <div className={styles.receiptViewSwitch} role="tablist" aria-label="切换核验结果">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeView === 'reread'}
                        className={cx(
                          styles.receiptViewTab,
                          activeView === 'reread' && styles.receiptViewTabActive,
                        )}
                        onClick={() => setActiveView('reread')}
                      >
                        原页重读
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeView === 'review'}
                        className={cx(
                          styles.receiptViewTab,
                          activeView === 'review' && styles.receiptViewTabActive,
                        )}
                        onClick={() => setActiveView('review')}
                      >
                        当前复核
                      </button>
                    </div>
                  )}
                </div>

                {((activeView === 'reread' && hasRereadOutput) ||
                  (activeView === 'review' && hasReviewOutput)) && (
                  <div ref={resultHostRef} className={styles.receiptResultHost}>
                    {activeView === 'reread' ? (
                      <ReceiptRereadView
                        target={target}
                        meta={meta}
                        selectedPage={selectedPage}
                        loading={rereadLoading}
                        data={rereadData}
                        error={rereadError}
                      />
                    ) : (
                      <ReceiptReviewView
                        target={target}
                        loading={reviewLoading}
                        data={reviewData}
                        error={reviewError}
                        copiedKey={copiedKey}
                        onCopy={copyValue}
                      />
                    )}
                  </div>
                )}
              </section>
            )}
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
