// 消息提示部件：基于 Base UI Toast，统一管理操作结果短提示并提供无障碍播报与关闭。
import { Toast as BaseToast } from '@base-ui/react/toast';
import { type ReactElement, type ReactNode, useCallback } from 'react';
import { cx } from './cx';
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconCheckCircle,
  IconClose,
  IconInfo,
} from './icons';
import styles from './Toast.module.css';

export type ToastTone = 'info' | 'ok' | 'warn' | 'bad';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  title: string;
  description?: string;
  tone?: ToastTone;
  timeout?: number;
  action?: ToastAction;
}

export type ToastManager = ReturnType<typeof BaseToast.createToastManager>;

export interface ToastProviderProps {
  children: ReactNode;
  timeout?: number;
  limit?: number;
  toastManager?: ToastManager;
}

/** 创建可跨组件共享的消息提示管理器，供非 React 模块在必要时触发提示。 */
export function createToastManager(): ToastManager {
  return BaseToast.createToastManager();
}

/** 将 Base UI 的字符串类型字段安全收敛为受支持的提示语义。 */
function resolveToastTone(type: string | undefined): ToastTone {
  if (type === 'ok' || type === 'warn' || type === 'bad' || type === 'info') {
    return type;
  }
  return 'info';
}

/** 按提示语义渲染对应图形图标，确保不单靠颜色传递提示级别。 */
function ToastToneIcon({ tone }: { tone: ToastTone }): ReactElement {
  if (tone === 'ok') {
    return <IconCheckCircle size={16} className={styles.icon} />;
  }
  if (tone === 'warn') {
    return <IconAlertTriangle size={16} className={styles.icon} />;
  }
  if (tone === 'bad') {
    return <IconAlertCircle size={16} className={styles.icon} />;
  }
  return <IconInfo size={16} className={styles.icon} />;
}

/** 挂载在文档顶层的消息队列视口，随 ToastProvider 自动启用。 */
function ToastViewport(): ReactElement {
  const { toasts } = BaseToast.useToastManager();

  return (
    <BaseToast.Portal>
      <BaseToast.Viewport aria-label="消息通知" className={styles.viewport}>
        {toasts.map((toast) => {
          const tone = resolveToastTone(toast.type);
          return (
            <BaseToast.Root
              key={toast.id}
              toast={toast}
              data-tone={tone}
              className={cx(styles.toast, styles[tone])}
            >
              <ToastToneIcon tone={tone} />
              <BaseToast.Content className={styles.content}>
                {toast.title != null && (
                  <BaseToast.Title className={styles.title}>{toast.title}</BaseToast.Title>
                )}
                {toast.description != null && (
                  <BaseToast.Description className={styles.description}>
                    {toast.description}
                  </BaseToast.Description>
                )}
                {toast.actionProps && <BaseToast.Action className={styles.action} />}
              </BaseToast.Content>
              <BaseToast.Close className={styles.closeButton} aria-label="关闭消息">
                <IconClose size={14} />
              </BaseToast.Close>
            </BaseToast.Root>
          );
        })}
      </BaseToast.Viewport>
    </BaseToast.Portal>
  );
}

/** 为子树提供消息提示上下文，并自动挂载右上/右下角浮层视口。 */
export function ToastProvider({
  children,
  timeout = 4500,
  limit = 4,
  toastManager,
}: ToastProviderProps): ReactElement {
  return (
    <BaseToast.Provider timeout={timeout} limit={limit} toastManager={toastManager}>
      {children}
      <ToastViewport />
    </BaseToast.Provider>
  );
}

export interface UseToastResult {
  show: (options: ToastOptions) => string;
  dismiss: (id: string) => void;
}

/** 在 ToastProvider 子树内读取消息触发接口。返回 show（返回消息编号）与 dismiss。 */
export function useToast(): UseToastResult {
  const manager = BaseToast.useToastManager();

  const show = useCallback(
    ({ title, description, tone = 'info', timeout, action }: ToastOptions): string =>
      manager.add({
        title,
        description,
        type: tone,
        timeout,
        actionProps: action
          ? {
              children: action.label,
              onClick: action.onClick,
            }
          : undefined,
      }),
    [manager],
  );

  return {
    show,
    dismiss: manager.close,
  };
}
