import type { ReactElement } from 'react';
import type { ReusableKind } from '../../shared/api/reusable';
import { cx } from '../../shared/ui';
import styles from './ReusablePage.module.css';

export function ReusableMark({
  kind,
  size = 24,
}: {
  kind: ReusableKind;
  size?: number;
}): ReactElement {
  return (
    <span
      aria-hidden="true"
      className={cx(styles.kindMark, styles[kind])}
      style={{ width: size, height: size }}
    >
      <svg viewBox="0 0 20 20" width="75%" height="75%" fill="none" stroke="currentColor"
        strokeWidth="1.55" strokeLinejoin="round" strokeLinecap="round">
        {kind === 'interface' ? (
          <>
            <circle cx="10" cy="4" r="2" />
            <path d="M10 6v7M4 13V9h12v4" />
            <rect x="2" y="13" width="4" height="4" rx="1" />
            <rect x="8" y="13" width="4" height="4" rx="1" />
            <rect x="14" y="13" width="4" height="4" rx="1" />
          </>
        ) : kind === 'sharedProperty' ? (
          <>
            <circle cx="10" cy="10" r="8" />
            <ellipse cx="10" cy="10" rx="3.6" ry="8" />
            <path d="M2 10h16M3.6 5.4h12.8M3.6 14.6h12.8" />
          </>
        ) : (
          <path d="M6 3H3v14h3 M14 3h3v14h-3 M6 10l3 3 5-6" />
        )}
      </svg>
    </span>
  );
}
