// 管理员相关设置：支持嵌入平台设置页展示未完成步骤并保留原跳转，显示已完成的设置，当前页步骤聚焦对应控件。
import type { ReactElement } from 'react';
import { Link, useLocation } from 'react-router';
import {
  useAuthenticatedSession,
  useRequestClient,
} from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { useConnectionsAvailability } from '../../shared/api/accessApi';
import { cx } from '../../shared/ui/cx';
import { IconCheckCircle } from '../../shared/ui/icons';
import styles from './InitializationProgressBar.module.css';

export interface InitializationStepItem {
  id: 'settings' | 'domains' | 'connections' | 'plants' | 'members';
  order: number;
  label: string;
  to: string;
  done: boolean;
}

export interface InitializationProgressBarProps {
  embedded?: boolean;
}

/** 判断浏览器当前地址是否已处于指定初始化步骤对应页面。 */
function isAtStepLocation(
  stepId: InitializationStepItem['id'],
  pathname: string,
  search: string,
): boolean {
  const normalizedPath =
    pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const params = new URLSearchParams(search);
  const tab = params.get('tab');
  const scope = params.get('scope');
  const status = params.get('status');

  if (stepId === 'settings') {
    return normalizedPath === '/settings';
  }
  if (stepId === 'domains') {
    return normalizedPath === '/domains' || (normalizedPath === '/members' && tab === 'domains');
  }
  if (stepId === 'connections') {
    return normalizedPath === '/data-assets' && tab === 'connections';
  }
  if (stepId === 'plants') {
    return (
      normalizedPath === '/members' &&
      (tab === 'plants' || (tab === 'data-scope' && (!scope || scope === 'plants')))
    );
  }
  return normalizedPath === '/members' && !tab && status === 'pending';
}

/** 当前已在步骤页时，点击该步骤直接把焦点移至主操作或首个必填输入。 */
function focusStepControl(stepId: InitializationStepItem['id']): void {
  const main = document.querySelector('main');
  if (stepId === 'connections') {
    const target =
      main?.querySelector<HTMLElement>('[data-init-focus="create-connection"]') ??
      document.querySelector<HTMLElement>('[data-init-focus="create-connection"]');
    target?.focus();
    return;
  }
  if (!main) {
    return;
  }

  let target: HTMLElement | null = null;
  if (stepId === 'settings') {
    const tzInput = main.querySelector<HTMLInputElement>('input[name="businessTimezone"]');
    if (tzInput && !tzInput.value.trim()) {
      target = tzInput;
    } else {
      target =
        main.querySelector<HTMLElement>('input[name="productName"]') ??
        main.querySelector<HTMLElement>('input, textarea, button');
    }
  } else if (stepId === 'domains') {
    target = main.querySelector<HTMLElement>('[data-init-focus="create-domain"]');
  } else if (stepId === 'plants') {
    target = main.querySelector<HTMLElement>('[data-init-focus="create-plant"]');
  } else if (stepId === 'members') {
    target = main.querySelector<HTMLElement>('[data-init-focus="member-search"]');
  }

  target?.focus();
}

/** 渲染管理员初始化五步进度；非管理员、缺少进度数据或五步全部完成时返回 null。 */
export function InitializationProgressBar({
  embedded = false,
}: InitializationProgressBarProps = {}): ReactElement | null {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const location = useLocation();
  const initialization = session.member.isAdmin ? session.initialization : undefined;

  const { hasRegisteredConnection } = useConnectionsAvailability({
    requestClient,
    queryScope: workspace.queryScope,
    enabled: Boolean(initialization),
  });

  if (!initialization) {
    return null;
  }

  const steps: readonly InitializationStepItem[] = [
    {
      id: 'settings',
      order: 1,
      label: '平台设置',
      to: '/settings',
      done: initialization.settings,
    },
    {
      id: 'domains',
      order: 2,
      label: '建分组',
      to: '/domains',
      done: initialization.domains,
    },
    {
      id: 'connections',
      order: 3,
      label: '登记数据连接',
      to: '/data-assets?tab=connections',
      done: hasRegisteredConnection,
    },
    {
      id: 'plants',
      order: 4,
      label: '维护范围值清单',
      to: '/members?tab=plants',
      done: initialization.plants,
    },
    {
      id: 'members',
      order: 5,
      label: '加成员',
      to: '/members?status=pending',
      done: initialization.members,
    },
  ];

  const completedCount = steps.filter((step) => step.done).length;
  if (completedCount === steps.length) {
    return null;
  }

  const nextStep = steps.find((step) => !step.done) ?? null;
  // 已有显式 domain 或当前改动单时沿用工作台解析后的上下文参数，无上下文参数时保持干净默认地址
  const shouldPreserveContext =
    Boolean(workspace.changeSetId) || new URLSearchParams(location.search).has('domain');

  return (
    <nav
      aria-label="平台初始化进度"
      data-testid="initialization-progress-bar"
      className={cx(styles.bar, embedded && styles.barEmbedded)}
    >
      <div className={styles.lead}>
        <span className={styles.title}>相关设置</span>
        <span className={styles.ratio} data-testid="initialization-progress-ratio">
          {completedCount}/{steps.length}
        </span>
      </div>

      <ol className={cx(styles.stepList, embedded && styles.stepListEmbedded)}>
        {steps.map((step) => {
          const isNext = nextStep?.id === step.id;
          const isCurrent = isAtStepLocation(step.id, location.pathname, location.search);
          const content = (
            <>
              {step.done ? (
                <IconCheckCircle size={14} className={styles.stepDoneIcon} />
              ) : (
                <span className={styles.stepNumber} aria-hidden="true">
                  {step.order}
                </span>
              )}
              <span>{step.label}</span>
            </>
          );

          const commonClass = cx(
            styles.stepLink,
            step.done && styles.stepDone,
          );

          return (
            <li key={step.id} className={styles.stepItem}>
              {isCurrent ? (
                <button
                  type="button"
                  data-init-step={step.id}
                  data-done={step.done ? 'true' : 'false'}
                  aria-current={isNext ? 'step' : 'page'}
                  className={commonClass}
                  onClick={() => focusStepControl(step.id)}
                >
                  {content}
                </button>
              ) : (
                <Link
                  to={shouldPreserveContext ? workspace.buildPathWithDomain(step.to) : step.to}
                  data-init-step={step.id}
                  data-done={step.done ? 'true' : 'false'}
                  aria-current={isNext ? 'step' : undefined}
                  className={commonClass}
                >
                  {content}
                </Link>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
