import { Button, PopoverNext } from '@blueprintjs/core';
import type { ReactNode } from 'react';
import { bindingText as text, ui } from '@/lib/text/uiText';

export interface BindingNotice {
  key: string;
  message: ReactNode;
  className?: string;
}

// Keep the task surface stable when several independent reads fail together.
// Full reasons remain keyboard-accessible without stacking banners over the table.
export function BindingNotices({ notices, actions }: { notices: BindingNotice[]; actions?: ReactNode }) {
  if (!notices.length) return null;
  return (
    <div className="binding-notice-region" role="status">
      <div className="binding-notice-copy">
        {notices.map((notice, index) => (
          <span key={notice.key} className={notice.className}>
            {index > 0 && ' · '}
            {notice.message}
          </span>
        ))}
      </div>
      <div className="binding-notice-actions">
        {actions}
        <PopoverNext
          placement="bottom-end"
          canEscapeKeyClose
          content={
            <div className="binding-notice-details">
              {notices.map(notice => (
                <p key={notice.key}>{notice.message}</p>
              ))}
            </div>
          }
        >
          <Button small variant="minimal" icon="info-sign" aria-label={text.noticeDetails} />
        </PopoverNext>
      </div>
    </div>
  );
}

export function RetryRead({ retry }: { retry: () => void }) {
  return (
    <Button small onClick={retry}>
      {ui.retry}
    </Button>
  );
}
