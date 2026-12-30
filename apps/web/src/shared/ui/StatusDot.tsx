// 状态点部件：以不同几何形态与文字联合表达状态，不单独依赖颜色。
import type { ReactElement } from 'react';
import { cx } from './cx';
import styles from './StatusDot.module.css';

export type StatusTone = 'ok' | 'warn' | 'bad' | 'info' | 'idle';

export interface StatusDotProps {
  tone: StatusTone;
  label: string;
  className?: string;
}

/** 按状态语义绘制可区分形状的微型标记，使色觉差异用户无需依赖颜色即可分辨。 */
function StatusMarker({ tone }: { tone: StatusTone }): ReactElement {
  return (
    <svg
      width={10}
      height={10}
      viewBox="0 0 10 10"
      fill="none"
      className={styles.marker}
      aria-hidden="true"
    >
      {tone === 'ok' && <circle cx="5" cy="5" r="3.5" fill="currentColor" />}
      {tone === 'warn' && <path d="M5 1.25 8.75 5 5 8.75 1.25 5z" fill="currentColor" />}
      {tone === 'bad' && <rect x="1.75" y="1.75" width="6.5" height="6.5" rx="1.5" fill="currentColor" />}
      {tone === 'info' && (
        <>
          <circle cx="5" cy="5" r="3.75" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="5" cy="5" r="1.5" fill="currentColor" />
        </>
      )}
      {tone === 'idle' && <circle cx="5" cy="5" r="3.25" stroke="currentColor" strokeWidth="1.5" />}
    </svg>
  );
}

/** 渲染带文本的状态指示器。label 为必填项，禁止无文字的纯色状态点。 */
export function StatusDot({ tone, label, className }: StatusDotProps): ReactElement {
  return (
    <span className={cx(styles.root, styles[tone], className)} data-tone={tone}>
      <StatusMarker tone={tone} />
      <span className={styles.label}>{label}</span>
    </span>
  );
}
