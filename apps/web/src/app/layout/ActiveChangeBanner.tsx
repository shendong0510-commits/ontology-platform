// 当前改动单异常与只读提示条：在无法写入或加载失败时简明提示状态，并提供重试或回到发布版入口。
import type { ReactElement } from 'react';
import { Button } from '../../shared/ui/Button';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { StatusDot } from '../../shared/ui/StatusDot';
import { useActiveChange } from '../changeContext';
import styles from './ActiveChangeBanner.module.css';

/** 仅在地址栏指定了 ?change= 且当前不可写（只读、无权、未找到或读取失败）时展示恢复条。 */
export function ActiveChangeBanner(): ReactElement | null {
  const activeChange = useActiveChange();

  if (
    activeChange.status === 'none' ||
    activeChange.status === 'loading' ||
    activeChange.status === 'ready'
  ) {
    return null;
  }

  if (activeChange.status === 'readonly' && activeChange.change) {
    const isAbandoned = activeChange.change.status === 'abandoned';
    const isOtherAuthor = !isAbandoned && activeChange.readonlyReason === 'not_author';
    return (
      <div
        role="status"
        data-testid="active-change-banner"
        data-change-state="readonly"
        className={styles.banner}
      >
        <div className={styles.summary}>
          <StatusDot tone="warn" label={isAbandoned ? '已放弃' : '只读'} />
          <strong>{activeChange.change.title}</strong>
          {isOtherAuthor && (
            <span className={styles.message}>作者 {activeChange.change.authorName}</span>
          )}
        </div>
        <div className={styles.actions}>
          <Button size="sm" kind="secondary" onClick={activeChange.leaveChange}>
            回到发布版
          </Button>
        </div>
      </div>
    );
  }

  if (activeChange.status === 'forbidden') {
    return (
      <div
        role="alert"
        data-testid="active-change-banner"
        data-change-state="forbidden"
        className={styles.banner}
      >
        <div className={styles.summary}>
          <StatusDot tone="bad" label="无权访问改动单" />
        </div>
        <div className={styles.actions}>
          <Button size="sm" kind="secondary" onClick={activeChange.leaveChange}>
            回到发布版
          </Button>
        </div>
      </div>
    );
  }

  if (activeChange.status === 'not_found') {
    return (
      <div
        role="alert"
        data-testid="active-change-banner"
        data-change-state="not_found"
        className={styles.banner}
      >
        <div className={styles.summary}>
          <StatusDot tone="bad" label="未找到改动单" />
        </div>
        <div className={styles.actions}>
          {activeChange.canAccessChanges && (
            <Button
              size="sm"
              kind="secondary"
              onClick={() => {
                void activeChange.refresh();
              }}
            >
              重试
            </Button>
          )}
          <Button size="sm" kind="secondary" onClick={activeChange.leaveChange}>
            回到发布版
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="active-change-banner"
      data-change-state="error"
      className={styles.errorWrap}
    >
      <ErrorNotice
        message={activeChange.error?.detail || '读取当前改动单失败，当前无法编辑。'}
        requestId={activeChange.error?.requestId ?? undefined}
        action={
          <div className={styles.actions}>
            {activeChange.canAccessChanges && (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  void activeChange.refresh();
                }}
              >
                重试
              </Button>
            )}
            <Button size="sm" kind="secondary" onClick={activeChange.leaveChange}>
              回到发布版
            </Button>
          </div>
        }
      />
    </div>
  );
}
