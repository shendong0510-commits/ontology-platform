import { Button } from '@blueprintjs/core';
import { useEffect, useState } from 'react';
import { ApiError, request } from '@/lib/api/api';
import { ErrorView, Loading } from '@/kit/components';
import { writeSession, type Session } from '@/lib/state/storage';
import type { Grant } from '@/lib/model/types';
import { ui } from '@/lib/text/uiText';

type LocalAccess = Pick<Session, 'profile' | 'profiles' | 'grants'>;
const pending = new Map<string, Promise<Session>>();

function openSession(profile: string, bootstrap?: string): Promise<Session> {
  const key = JSON.stringify([profile, bootstrap]);
  const existing = pending.get(key);
  if (existing) return existing;

  // 开发模式会重新挂载组件。两次挂载应共用一次请求，避免重复兑换旧登录链接。
  const result: Promise<LocalAccess> = bootstrap
    ? request<Record<string, Grant>>('/api/v1/bootstrap/exchange', bootstrap, 'POST', { profileId: profile }).then(
        response => ({ profile, grants: response.data }),
      )
    : request<LocalAccess>('/api/local/session', '', 'POST', { profileId: profile || null }).then(
        response => response.data,
      );
  const session = result.then(access => ({ ...access, active: 'operator' })).finally(() => pending.delete(key));
  pending.set(key, session);
  return session;
}

export function Login({
  profile,
  bootstrap,
  paused,
  onLogin,
}: {
  profile: string;
  bootstrap?: string;
  paused: boolean;
  onLogin: (session: Session) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<ApiError>();
  const waiting = paused && attempt === 0 && !bootstrap;
  useEffect(() => {
    if (waiting) return;
    let current = true;
    openSession(profile, bootstrap)
      .then(session => {
        if (!current) return;
        writeSession(session);
        onLogin(session);
      })
      .catch((cause: unknown) => {
        if (current)
          setError(cause instanceof ApiError ? cause : new ApiError('SESSION_FAILED', '无法打开工作区，请重试', '—'));
      });
    return () => {
      current = false;
    };
  }, [profile, bootstrap, attempt, waiting, onLogin]);

  function retry() {
    setError(undefined);
    setAttempt(n => n + 1);
  }
  return (
    <div className="login-shell">
      <header className="platform-header">
        <span className="wordmark">{ui.product}</span>
      </header>
      <main className="login-main">
        {waiting ? (
          <Button intent="primary" icon="log-in" onClick={retry}>
            进入工作区
          </Button>
        ) : error ? (
          <ErrorView error={error} retry={retry} />
        ) : (
          <Loading />
        )}
      </main>
    </div>
  );
}
