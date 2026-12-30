// 错误提示部件：正面只显示一句可理解的错误说明，请求编号收纳在可展开详情中并支持一键复制。
import { type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Button } from './Button';
import { cx } from './cx';
import { IconAlertCircle, IconCheck, IconChevronRight, IconCopy } from './icons';
import styles from './ErrorNotice.module.css';

export interface ErrorNoticeProps {
  message: string;
  requestId?: string;
  action?: ReactNode;
  detailsLabel?: string;
  copyLabel?: string;
  copiedLabel?: string;
  copyFailedLabel?: string;
  className?: string;
}

type CopyState = 'idle' | 'copied' | 'failed';

/** 将文本写入剪贴板；优先使用 Clipboard API，不支持时退回临时只读文本框复制。 */
async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限受限或非安全上下文时尝试降级路径
    }
  }

  if (typeof document === 'undefined') {
    return false;
  }

  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', 'true');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();

  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(field);
  }
}

/** 渲染页面或局部错误提示。requestId 默认折叠，展开“详情”后可复制以便排查。 */
export function ErrorNotice({
  message,
  requestId,
  action,
  detailsLabel = '详情',
  copyLabel = '复制请求编号',
  copiedLabel = '已复制',
  copyFailedLabel = '复制失败，请手动复制',
  className,
}: ErrorNoticeProps): ReactElement {
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleCopy(): Promise<void> {
    if (!requestId) {
      return;
    }

    const ok = await copyText(requestId);
    setCopyState(ok ? 'copied' : 'failed');

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopyState('idle');
      timerRef.current = null;
    }, 2000);
  }

  return (
    <div role="alert" className={cx(styles.root, className)}>
      <div className={styles.header}>
        <div className={styles.summary}>
          <IconAlertCircle size={18} className={styles.icon} />
          <p className={styles.message}>{message}</p>
        </div>
        <div className={styles.controls}>
          {action}
          {requestId && (
            <button
              type="button"
              className={styles.detailsToggle}
              aria-expanded={detailsOpen}
              aria-controls={detailsId}
              onClick={() => setDetailsOpen((open) => !open)}
            >
              <IconChevronRight
                size={14}
                className={cx(styles.chevron, detailsOpen && styles.chevronOpen)}
              />
              {detailsLabel}
            </button>
          )}
        </div>
      </div>

      {requestId && detailsOpen && (
        <div id={detailsId} className={styles.details}>
          <div className={styles.requestMeta}>
            <span className={styles.requestLabel}>请求编号</span>
            <code className={styles.requestId}>{requestId}</code>
          </div>
          <div className={styles.copyGroup}>
            {copyState === 'failed' && (
              <span role="status" aria-live="polite" className={styles.copyFeedback}>
                {copyFailedLabel}
              </span>
            )}
            <Button
              kind="secondary"
              size="sm"
              icon={copyState === 'copied' ? IconCheck : IconCopy}
              onClick={() => {
                void handleCopy();
              }}
            >
              <span aria-live="polite">
                {copyState === 'copied' ? copiedLabel : copyLabel}
              </span>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
