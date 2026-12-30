// 整单发布确认弹窗：仅展示操作对象、当前权限下的可见影响与直接生效后果，路由或上下文变化时自动关闭。
import { type ReactElement, useEffect, useRef } from 'react';
import { useLocation } from 'react-router';
import type { ChangeSet } from '../../../shared/api/changes';
import type { ReviewSubmission } from '../../../shared/api/reviews';
import { Button } from '../../../shared/ui/Button';
import { Dialog } from '../../../shared/ui/Dialog';
import styles from './PublishConfirmDialog.module.css';

export interface PublishConfirmDialogProps {
  open: boolean;
  change: ChangeSet;
  submission: ReviewSubmission;
  isPublishing: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

/** 渲染精简的整单发布确认：仅陈述可见范围与生效后果，未获应用查看权时不展示已开放应用项。 */
export function PublishConfirmDialog({
  open,
  change,
  submission,
  isPublishing,
  onOpenChange,
  onConfirm,
}: PublishConfirmDialogProps): ReactElement | null {
  const location = useLocation();

  const routeSnapshot = `${location.key}|${location.pathname}|${location.search}|${change.id}|${change.revision}|${submission.version}`;
  const openRouteRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      openRouteRef.current = null;
      return;
    }
    if (openRouteRef.current === null) {
      openRouteRef.current = routeSnapshot;
      return;
    }
    if (openRouteRef.current !== routeSnapshot && !isPublishing) {
      openRouteRef.current = null;
      onOpenChange(false);
    }
  }, [isPublishing, onOpenChange, open, routeSnapshot]);

  if (!open) {
    return null;
  }

  const directCount = submission.impact.definitions.filter((item) => item.direct).length;
  const indirectCount = submission.impact.definitions.filter((item) => !item.direct).length;
  const visibleDomainNames = submission.impact.domains.map((domain) => domain.name).join('、');

  let visibleImpactSummary = '当前权限下无可见定义明细';
  if (directCount > 0 || indirectCount > 0) {
    const parts: string[] = [];
    if (directCount > 0) {
      parts.push(`直接修改 ${directCount} 项`);
    }
    if (indirectCount > 0) {
      parts.push(`间接影响 ${indirectCount} 项`);
    }
    visibleImpactSummary = visibleDomainNames
      ? `${parts.join('，')}（${visibleDomainNames}）`
      : parts.join('，');
  }

  const hasAppVisibility = submission.impact.applicationCount !== null;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isPublishing) {
          onOpenChange(false);
        }
      }}
      title="确认发布改动单"
      size="sm"
      closeLabel="关闭发布确认"
      footer={
        <div className={styles.footer}>
          <Button
            kind="secondary"
            disabled={isPublishing}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            kind="primary"
            loading={isPublishing}
            data-testid="confirm-publish-change"
            onClick={onConfirm}
          >
            {isPublishing ? '正在发布…' : '确认发布'}
          </Button>
        </div>
      }
    >
      <div className={styles.body}>
        <dl className={styles.summary}>
          <dt className={styles.term}>改动单</dt>
          <dd className={styles.detail}>{change.title}</dd>

          <dt className={styles.term}>可见影响</dt>
          <dd className={styles.detail}>{visibleImpactSummary}</dd>

          {hasAppVisibility && submission.impact.applicationCount !== null && (
            <>
              <dt className={styles.term}>已开放应用</dt>
              <dd className={styles.detail}>{submission.impact.applicationCount} 个应用</dd>
            </>
          )}
        </dl>

        <p className={styles.consequence}>发布后，整单立即生效。</p>
      </div>
    </Dialog>
  );
}
