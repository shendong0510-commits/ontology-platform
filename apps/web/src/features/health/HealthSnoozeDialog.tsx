// 提醒暂缓确认弹窗：填写必填暂缓理由并选择默认 90 天或指定带时区到期时刻，支持请求结果不明时沿用原幂等键重试。
import { type ReactElement, useEffect, useState } from 'react';
import type { HealthFinding, SnoozeRequest } from '../../shared/api/healthChecks';
import { Button, Dialog, ErrorNotice, Input, Textarea } from '../../shared/ui';
import { buildZonedUntilIso, formatDefaultCustomUntilInput } from './healthModel';
import type { PendingSnoozePlan } from './healthStore';
import type { HealthOperationError } from './useHealthChecks';
import styles from './HealthPage.module.css';

export interface HealthSnoozeDialogProps {
  open: boolean;
  finding: HealthFinding | null;
  pendingPlan: PendingSnoozePlan | null;
  error: HealthOperationError | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (
    findingKey: string,
    input: SnoozeRequest,
    options?: { reuseUncertain?: boolean },
  ) => Promise<boolean>;
  onDiscardPending: (findingKey: string) => void;
}

/** 渲染提醒暂缓对话框：阻断项不进入此弹窗，暂缓仅对当前检查证据生效。 */
export function HealthSnoozeDialog({
  open,
  finding,
  pendingPlan,
  error,
  onOpenChange,
  onSubmit,
  onDiscardPending,
}: HealthSnoozeDialogProps): ReactElement {
  const [reason, setReason] = useState('');
  const [expiryMode, setExpiryMode] = useState<'default90' | 'custom'>('default90');
  const [customUntil, setCustomUntil] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  const isSubmitting = pendingPlan?.status === 'submitting';
  const isUncertain = pendingPlan?.status === 'uncertain';

  useEffect(() => {
    if (!open || !finding) {
      return;
    }
    if (pendingPlan && pendingPlan.kind === 'snooze') {
      setReason(pendingPlan.reason ?? '');
      if (pendingPlan.until) {
        setExpiryMode('custom');
      } else {
        setExpiryMode('default90');
      }
      setValidationError(null);
      return;
    }
    setReason('');
    setExpiryMode('default90');
    setCustomUntil(formatDefaultCustomUntilInput());
    setValidationError(null);
  }, [open, finding, pendingPlan]);

  async function handleConfirm(): Promise<void> {
    if (!finding) {
      return;
    }
    if (isUncertain) {
      const ok = await onSubmit(
        finding.key,
        { reason: pendingPlan?.reason ?? reason, until: pendingPlan?.until },
        { reuseUncertain: true },
      );
      if (ok) {
        onOpenChange(false);
      }
      return;
    }

    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      setValidationError('请填写暂缓理由。');
      return;
    }

    let resolvedUntil: string | undefined;
    if (expiryMode === 'custom') {
      const parsed = buildZonedUntilIso(customUntil);
      if (parsed.error || !parsed.iso) {
        setValidationError(parsed.error ?? '请填写有效的到期时间。');
        return;
      }
      resolvedUntil = parsed.iso;
    }

    setValidationError(null);
    const ok = await onSubmit(finding.key, {
      reason: trimmedReason,
      ...(resolvedUntil ? { until: resolvedUntil } : {}),
    });
    if (ok) {
      onOpenChange(false);
    }
  }

  function handleClose(): void {
    if (isSubmitting) {
      return;
    }
    if (finding && isUncertain) {
      // 保留未决计划供重开重试确认，仅关闭对话框
      onOpenChange(false);
      return;
    }
    if (finding) {
      onDiscardPending(finding.key);
    }
    onOpenChange(false);
  }

  return (
    <Dialog
      open={open && Boolean(finding)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          handleClose();
        }
      }}
      title="暂缓提醒"
      description={
        finding
          ? `对象：${finding.name || '未命名定义'} · ${finding.title}。到期或核验证据变化后将自动重新出现。`
          : undefined
      }
      size="sm"
      closeLabel="关闭暂缓提醒"
      footer={
        <div className={styles.dialogFooter}>
          {isUncertain && finding ? (
            <Button
              size="sm"
              kind="ghost"
              disabled={isSubmitting}
              onClick={() => {
                onDiscardPending(finding.key);
                onOpenChange(false);
              }}
            >
              放弃重试
            </Button>
          ) : (
            <span />
          )}
          <div className={styles.dialogFooterBtns}>
            <Button size="sm" kind="secondary" disabled={isSubmitting} onClick={handleClose}>
              {isUncertain ? '稍后确认' : '取消'}
            </Button>
            <Button
              size="sm"
              kind="primary"
              disabled={isSubmitting}
              data-testid="health-snooze-submit"
              onClick={() => {
                void handleConfirm();
              }}
            >
              {isSubmitting ? '正在提交…' : isUncertain ? '重试确认' : '确认暂缓'}
            </Button>
          </div>
        </div>
      }
    >
      <div className={styles.snoozeForm} data-testid="health-snooze-dialog">
        {isUncertain && (
          <div className={styles.uncertainBar} role="status">
            暂缓结果待确认，重试不会重复提交。
          </div>
        )}

        {error && !isUncertain && (
          <ErrorNotice message={error.message} requestId={error.requestId ?? undefined} />
        )}

        <Textarea
          name="snoozeReason"
          label="暂缓理由"
          required
          rows={3}
          disabled={isSubmitting || isUncertain}
          placeholder="说明暂时不处理该提醒的业务原因"
          value={reason}
          error={validationError && !reason.trim() ? validationError : undefined}
          onChange={(event) => {
            setReason(event.target.value);
            if (validationError) {
              setValidationError(null);
            }
          }}
        />

        <fieldset className={styles.expiryFieldset} disabled={isSubmitting || isUncertain}>
          <legend className={styles.expiryLegend}>暂缓期限</legend>
          <div className={styles.expiryChoices}>
            <label className={styles.radioLabel}>
              <input
                type="radio"
                name="snoozeExpiryMode"
                checked={expiryMode === 'default90'}
                onChange={() => {
                  setExpiryMode('default90');
                  setValidationError(null);
                }}
              />
              <span>默认 90 天</span>
            </label>
            <label className={styles.radioLabel}>
              <input
                type="radio"
                name="snoozeExpiryMode"
                checked={expiryMode === 'custom'}
                onChange={() => {
                  setExpiryMode('custom');
                  if (!customUntil) {
                    setCustomUntil(formatDefaultCustomUntilInput());
                  }
                  setValidationError(null);
                }}
              />
              <span>指定到期时间</span>
            </label>
          </div>

          {expiryMode === 'custom' && (
            <Input
              name="snoozeUntil"
              type="datetime-local"
              aria-label="自定义暂缓到期时间"
              value={customUntil}
              error={validationError && reason.trim() ? validationError : undefined}
              onChange={(event) => {
                setCustomUntil(event.target.value);
                if (validationError) {
                  setValidationError(null);
                }
              }}
            />
          )}
        </fieldset>
      </div>
    </Dialog>
  );
}
