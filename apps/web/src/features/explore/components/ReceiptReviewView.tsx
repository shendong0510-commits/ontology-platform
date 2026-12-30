// 复核当前结果视图：每项展示单一精准结论与必要事实，新回执号折叠按需复制，不附加同义段落。
import { type ReactElement, useMemo } from 'react';
import type { ReferenceReview } from '../../../shared/api/receipts';
import { Button, cx, ErrorNotice, IconCheck, IconCopy } from '../../../shared/ui';
import {
  type ClassifiedReceiptError,
  formatReviewItemsList,
  type FormattedReviewItem,
  type ReceiptEvidenceTarget,
  type ReviewStatusTone,
} from '../model/receiptReview';
import styles from '../ExplorePage.module.css';

export interface ReceiptReviewViewProps {
  readonly target: ReceiptEvidenceTarget;
  readonly loading: boolean;
  readonly data: ReferenceReview | null;
  readonly error: ClassifiedReceiptError | null;
  readonly copiedKey: string | null;
  readonly onCopy: (key: string, value: string) => Promise<void>;
}

function getToneClass(tone: ReviewStatusTone): string {
  switch (tone) {
    case 'ok':
      return styles.statusTagOk;
    case 'warn':
      return styles.statusTagWarn;
    case 'bad':
      return styles.statusTagBad;
    case 'info':
      return styles.statusTagInfo;
    default:
      return '';
  }
}

/** 渲染按当前发布复核后的结构化结论列表。 */
export function ReceiptReviewView({
  target,
  loading,
  data,
  error,
  copiedKey,
  onCopy,
}: ReceiptReviewViewProps): ReactElement | null {
  const formattedItems = useMemo<FormattedReviewItem[]>(
    () => (data ? formatReviewItemsList(data, target) : []),
    [data, target],
  );

  if (loading && !data) {
    return (
      <div role="status" className={styles.receiptStatusLine}>
        正在按当前发布复核…
      </div>
    );
  }

  if (error) {
    return <ErrorNotice message={error.message} requestId={error.requestId} />;
  }

  if (!data) {
    return null;
  }

  return (
    <div className={styles.receiptResultBlock} aria-label="复核当前结果">
      <div className={styles.receiptResultMeta}>当前复核 · 按当前发布 #{data.release}</div>
      <ul className={styles.receiptReviewList} aria-label="复核结论">
        {formattedItems.map((item) => {
          const receiptCopyKey = `review-receipt:${item.id}`;
          const currentReceipt = item.currentReceipt;
          return (
            <li key={item.id} className={styles.receiptReviewItem}>
              <div className={styles.receiptReviewTop}>
                <span className={styles.receiptReviewLabel}>{item.label}</span>
                <span className={cx(styles.statusTag, getToneClass(item.tone))}>{item.badge}</span>
              </div>
              {item.facts.length > 0 && (
                <div className={styles.receiptReviewDetails}>
                  {item.facts.map((line, idx) => (
                    <span key={idx}>{line}</span>
                  ))}
                </div>
              )}
              {currentReceipt && (
                <details className={styles.receiptInlineDisclosure}>
                  <summary>展开复核新回执</summary>
                  <div className={styles.evidenceValueRow}>
                    <code className={styles.monoCode}>{currentReceipt}</code>
                    <Button
                      kind="ghost"
                      size="sm"
                      icon={copiedKey === receiptCopyKey ? IconCheck : IconCopy}
                      onClick={() => void onCopy(receiptCopyKey, currentReceipt)}
                    >
                      {copiedKey === receiptCopyKey ? '已复制' : '复制'}
                    </Button>
                  </div>
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
