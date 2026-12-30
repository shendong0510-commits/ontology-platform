// 全局错误边界与全屏出错页：出错只显示一句话并把请求编号收在可复制详情中。
import { Component, type ReactElement, type ReactNode } from 'react';
import { ApiProblemError } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { BrandMark } from '../../shared/ui/icons';
import styles from './WorkbenchErrorBoundary.module.css';

export interface WorkbenchErrorPageProps {
  message: string;
  requestId?: string | null;
  actionLabel?: string;
  onAction?: () => void;
  productName?: string;
}

/** 渲染全局或路由级出错页：仅展示一句可理解说明、恢复动作及可展开复制的请求编号。 */
export function WorkbenchErrorPage({
  message,
  requestId,
  actionLabel = '重新加载',
  onAction,
  productName = 'Ontology Platform',
}: WorkbenchErrorPageProps): ReactElement {
  return (
    <main className={styles.screen}>
      <div className={styles.card}>
        <div className={styles.brandRow}>
          <BrandMark size={18} />
          <span>{productName}</span>
        </div>
        <ErrorNotice
          message={message}
          requestId={requestId ?? undefined}
          action={
            onAction ? (
              <Button kind="primary" size="sm" onClick={onAction}>
                {actionLabel}
              </Button>
            ) : undefined
          }
        />
      </div>
    </main>
  );
}

/** 渲染会话初始化过程中的安静等待态，不提前绘制空数字或占位统计。 */
export function SessionLoadingScreen({ label }: { label: string }): ReactElement {
  return (
    <main className={styles.screen} role="status" aria-live="polite">
      <div className={styles.card}>
        <div className={styles.brandRow}>
          <BrandMark size={18} />
          <span>Ontology Platform</span>
        </div>
        <p className={styles.message}>{label}</p>
      </div>
    </main>
  );
}

interface WorkbenchErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string;
}

interface WorkbenchErrorBoundaryState {
  error: Error | null;
}

/** 捕获工作台渲染期未预期异常，避免白屏并展示可复制请求编号的出错页。 */
export class WorkbenchErrorBoundary extends Component<
  WorkbenchErrorBoundaryProps,
  WorkbenchErrorBoundaryState
> {
  state: WorkbenchErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): WorkbenchErrorBoundaryState {
    return { error };
  }

  componentDidUpdate(prevProps: WorkbenchErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error !== null) {
      this.setState({ error: null });
    }
  }

  private handleReset = (): void => {
    this.setState({ error: null });
    window.location.assign('/');
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }

    const requestId = error instanceof ApiProblemError ? error.problem.requestId : null;
    const message =
      error instanceof ApiProblemError
        ? error.problem.detail || error.problem.title
        : '页面遇到意外错误，请返回总览或刷新页面后重试。';

    return (
      <WorkbenchErrorPage
        message={message}
        requestId={requestId}
        actionLabel="返回总览"
        onAction={this.handleReset}
      />
    );
  }
}
