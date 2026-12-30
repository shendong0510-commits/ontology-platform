// 分步弹窗部件：基于 Base UI Dialog，保活各步骤表单状态，支持直接跳至指定步骤并聚焦目标字段。
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Button } from './Button';
import { cx } from './cx';
import { focusFieldInContainer, resolveStepIndexForLocator } from './focusTarget';
import { IconCheck, IconClose } from './icons';
import styles from './StepDialog.module.css';

export interface StepDialogStep {
  id: string;
  title: string;
  description?: string;
  /** 步骤栏已明确显示标题且无附加说明时可隐藏面板内重复标题。 */
  hideHeading?: boolean;
  content: ReactNode;
}

export interface StepDialogFocusTarget {
  stepId?: string;
  fieldName: string;
  /** 递增序号，用于重复定位到同一字段时重新触发聚焦。 */
  requestKey?: number;
}

export interface StepDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  steps: readonly StepDialogStep[];
  activeStepId?: string;
  defaultStepId?: string;
  onStepChange?: (stepId: string) => void;
  focusTarget?: StepDialogFocusTarget | null;
  finishLabel?: string;
  onFinish?: () => void;
  finishDisabled?: boolean;
  size?: 'md' | 'lg';
  closeLabel?: string;
  finalFocus?: boolean | RefObject<HTMLElement | null>;
  className?: string;
}

/** 渲染分步向导弹窗。弹窗打开期间各步骤面板保持挂载，来回切换时受控与非受控输入均不会丢失。 */
export function StepDialog({
  open,
  onOpenChange,
  title,
  description,
  steps,
  activeStepId,
  defaultStepId,
  onStepChange,
  focusTarget = null,
  finishLabel = '完成',
  onFinish,
  finishDisabled = false,
  size = 'md',
  closeLabel = '关闭分步弹窗',
  finalFocus,
  className,
}: StepDialogProps): ReactElement {
  const firstStepId = steps[0]?.id ?? '';
  const [internalStepId, setInternalStepId] = useState<string>(defaultStepId ?? firstStepId);
  const stepBarRef = useRef<HTMLDivElement | null>(null);
  const panelRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const openCycleRef = useRef(0);
  const prevOpenRef = useRef(false);
  const consumedStepSignatureRef = useRef<string | null>(null);
  const consumedFocusSignatureRef = useRef<string | null>(null);

  const isControlledStep = activeStepId !== undefined;
  const resolvedStepId = isControlledStep ? activeStepId : internalStepId;
  const rawIndex = steps.findIndex((step) => step.id === resolvedStepId);
  const currentIndex = rawIndex >= 0 ? rawIndex : 0;
  const currentStep = steps[currentIndex];
  const currentStepId = currentStep?.id ?? '';
  const currentStepIdRef = useRef(currentStepId);

  const targetStepId = focusTarget?.stepId ?? '';
  const targetFieldName = focusTarget?.fieldName ?? '';
  const targetRequestKey = focusTarget?.requestKey ?? 0;
  const hasFocusTarget = Boolean(targetStepId || targetFieldName);

  function buildRequestSignature(): string | null {
    if (!open || !hasFocusTarget) {
      return null;
    }
    return `${openCycleRef.current}|${targetStepId}|${targetFieldName}|${targetRequestKey}`;
  }

  function selectStepByIndex(nextIndex: number): void {
    const targetStep = steps[nextIndex];
    if (!targetStep) {
      return;
    }
    // 用户主动切换步骤后，当前打开周期内的待定位请求视为已消费，不再拉回旧步骤
    const activeSignature = buildRequestSignature();
    if (activeSignature) {
      consumedStepSignatureRef.current = activeSignature;
      consumedFocusSignatureRef.current = activeSignature;
    }
    if (!isControlledStep) {
      setInternalStepId(targetStep.id);
    }
    if (targetStep.id !== currentStepId) {
      onStepChange?.(targetStep.id);
    }
  }

  // 同步当前步骤快照，供步骤定位副作用在不依赖 currentStepId 的前提下判重
  useEffect(() => {
    currentStepIdRef.current = currentStepId;
  }, [currentStepId]);

  // 维护打开周期：每次重新打开递增周期并清空已消费标记，确保关闭再打开可再次定位
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      openCycleRef.current += 1;
      consumedStepSignatureRef.current = null;
      consumedFocusSignatureRef.current = null;
    } else if (!open) {
      consumedStepSignatureRef.current = null;
      consumedFocusSignatureRef.current = null;
    }
    prevOpenRef.current = open;
  }, [open]);

  // 清空定位目标时重置消费标记，便于同一次打开周期内再次传入新请求
  useEffect(() => {
    if (!hasFocusTarget) {
      consumedStepSignatureRef.current = null;
      consumedFocusSignatureRef.current = null;
    }
  }, [hasFocusTarget]);

  // 按“打开周期 + stepId/fieldName/requestKey”仅消费一次跳步请求，避免用户手动切步被拉回
  useEffect(() => {
    if (!open || !targetStepId) {
      return;
    }
    const signature = `${openCycleRef.current}|${targetStepId}|${targetFieldName}|${targetRequestKey}`;
    if (consumedStepSignatureRef.current === signature) {
      return;
    }

    const targetIndex = resolveStepIndexForLocator(steps, { stepId: targetStepId });
    consumedStepSignatureRef.current = signature;
    if (targetIndex === null) {
      return;
    }
    const targetStep = steps[targetIndex];
    if (!targetStep || targetStep.id === currentStepIdRef.current) {
      return;
    }
    if (!isControlledStep) {
      setInternalStepId(targetStep.id);
    }
    onStepChange?.(targetStep.id);
  }, [
    open,
    targetStepId,
    targetFieldName,
    targetRequestKey,
    steps,
    isControlledStep,
    onStepChange,
  ]);

  // 等待目标步骤已展示后，按同一次定位签名将焦点落到目标字段（兼容 Base UI 初始聚焦帧）
  useEffect(() => {
    if (!open || !targetFieldName) {
      return;
    }
    if (targetStepId && targetStepId !== currentStepId) {
      return;
    }

    const signature = `${openCycleRef.current}|${targetStepId}|${targetFieldName}|${targetRequestKey}`;
    if (consumedFocusSignatureRef.current === signature) {
      return;
    }

    const tryFocusField = (): boolean => {
      const panelEl = panelRefs.current.get(currentStepId) ?? null;
      if (!panelEl || panelEl.hidden) {
        return false;
      }
      return focusFieldInContainer(panelEl, targetFieldName);
    };

    let secondFrameId = 0;
    const firstFrameId = window.requestAnimationFrame(() => {
      if (tryFocusField()) {
        consumedFocusSignatureRef.current = signature;
        return;
      }
      secondFrameId = window.requestAnimationFrame(() => {
        if (tryFocusField()) {
          consumedFocusSignatureRef.current = signature;
        }
      });
    });

    return () => {
      window.cancelAnimationFrame(firstFrameId);
      if (secondFrameId) {
        window.cancelAnimationFrame(secondFrameId);
      }
    };
  }, [open, currentStepId, targetStepId, targetFieldName, targetRequestKey]);

  /** 支持步骤栏使用方向键快速在步骤按钮间移动焦点。 */
  function handleStepBarKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const buttons = stepBarRef.current?.querySelectorAll<HTMLButtonElement>('button[data-step-id]');
    if (!buttons || buttons.length === 0) {
      return;
    }
    const focusedIndex = Array.from(buttons).findIndex((btn) => btn === document.activeElement);
    if (focusedIndex < 0) {
      return;
    }

    let nextIndex = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = Math.min(buttons.length - 1, focusedIndex + 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = Math.max(0, focusedIndex - 1);
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = buttons.length - 1;
    }

    if (nextIndex >= 0 && nextIndex !== focusedIndex) {
      event.preventDefault();
      buttons[nextIndex]?.focus();
    }
  }

  const isFirstStep = currentIndex <= 0;
  const isLastStep = currentIndex >= steps.length - 1;

  return (
    <BaseDialog.Root open={open} onOpenChange={(nextOpen) => onOpenChange(nextOpen)}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className={styles.backdrop} />
        <BaseDialog.Popup
          initialFocus={focusTarget?.fieldName ? false : undefined}
          finalFocus={finalFocus}
          className={cx(styles.popup, styles[size], className)}
        >
          <div data-step-slot="header" className={styles.header}>
            <div className={styles.heading}>
              <BaseDialog.Title className={styles.title}>{title}</BaseDialog.Title>
              {description && (
                <BaseDialog.Description className={styles.description}>
                  {description}
                </BaseDialog.Description>
              )}
            </div>
            <BaseDialog.Close className={styles.closeButton} aria-label={closeLabel}>
              <IconClose size={16} />
            </BaseDialog.Close>
          </div>

          <div
            ref={stepBarRef}
            role="navigation"
            aria-label="向导步骤"
            className={styles.stepBar}
            onKeyDown={handleStepBarKeyDown}
          >
            {steps.map((step, index) => {
              const isActive = index === currentIndex;
              const isCompleted = index < currentIndex;
              return (
                <button
                  key={step.id}
                  type="button"
                  data-step-id={step.id}
                  aria-current={isActive ? 'step' : undefined}
                  className={cx(
                    styles.stepButton,
                    isActive && styles.stepButtonActive,
                    isCompleted && styles.stepButtonCompleted,
                  )}
                  onClick={() => selectStepByIndex(index)}
                >
                  <span className={styles.stepIndex} aria-hidden="true">
                    {isCompleted ? <IconCheck size={12} /> : index + 1}
                  </span>
                  <span>{step.title}</span>
                </button>
              );
            })}
          </div>

          <div data-step-slot="body" className={styles.body}>
            {steps.map((step) => {
              const isActive = step.id === currentStepId;
              return (
                <div
                  key={step.id}
                  ref={(node) => {
                    if (node) {
                      panelRefs.current.set(step.id, node);
                    } else {
                      panelRefs.current.delete(step.id);
                    }
                  }}
                  hidden={!isActive}
                  data-step-panel={step.id}
                  className={styles.stepPanel}
                >
                  {(!step.hideHeading || step.description) && (
                    <div className={styles.stepHeading}>
                      {!step.hideHeading && <h3 className={styles.stepTitle}>{step.title}</h3>}
                      {step.description && <p className={styles.stepDesc}>{step.description}</p>}
                    </div>
                  )}
                  {step.content}
                </div>
              );
            })}
          </div>

          <div data-step-slot="footer" className={styles.footer}>
            <BaseDialog.Close render={<Button kind="ghost">取消</Button>} />
            <div className={styles.actions}>
              {!isFirstStep && (
                <Button kind="secondary" onClick={() => selectStepByIndex(currentIndex - 1)}>
                  上一步
                </Button>
              )}
              {isLastStep ? (
                <Button
                  kind="primary"
                  disabled={finishDisabled}
                  onClick={() => {
                    onFinish?.();
                  }}
                >
                  {finishLabel}
                </Button>
              ) : (
                <Button kind="primary" onClick={() => selectStepByIndex(currentIndex + 1)}>
                  下一步
                </Button>
              )}
            </div>
          </div>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
