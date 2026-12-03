import { showTime } from '@/lib/text/time';
import { Button, HTMLSelect, Switch } from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import { ApiError, useLoad } from '@/lib/api/api';
import { ErrorView } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import type { syncApi, SyncSettings } from './syncApi';
import { syncText as text } from '@/lib/text/uiText';

const steps = [30, 60, 300, 900, 3600, 86400];

/** 自动索引：来源文件变了就重新索引，间隔是最短间隔。 */
export function SyncSettingsBar({ api, next }: { api: ReturnType<typeof syncApi>; next?: string }) {
  const { profile, identity } = useWorkspace();
  const allowed =
    identity.source === 'human' && identity.role === 'operator' && identity.operations.includes('profiles:configure');
  const loader = useCallback(
    (signal: AbortSignal) => (allowed ? api.settings(signal) : Promise.resolve(undefined)),
    [api, allowed],
  );
  const load = useLoad(`sync-settings:${profile}:${allowed}`, loader, true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const value = load.data;
  if (!allowed) return null;
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!value) return <div className="sync-settings" aria-busy="true" />;
  async function save(patch: Partial<SyncSettings>) {
    setBusy(true);
    setError(undefined);
    try {
      const saved = await api.configure({ ...value!, ...patch });
      load.updateData(() => saved);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.failed, '—'));
    } finally {
      setBusy(false);
    }
  }
  const intervals = [...new Set([...steps, value.intervalSeconds])].sort((a, b) => a - b);
  return (
    <>
      <div className="sync-settings">
        <Switch
          checked={value.enabled}
          disabled={busy}
          label={text.auto}
          onChange={event => void save({ enabled: event.currentTarget.checked, paused: false })}
        />
        {value.enabled ? (
          <>
            <label>
              {text.interval}
              <HTMLSelect
                value={value.intervalSeconds}
                disabled={busy}
                aria-label={text.interval}
                onChange={event => void save({ intervalSeconds: Number(event.target.value) })}
                options={intervals.map(seconds => ({ value: seconds, label: text.every(seconds) }))}
              />
            </label>
            <span className="muted">{value.paused ? text.paused : next ? text.next(clock(next)) : text.watching}</span>
            <Button
              small
              disabled={busy}
              icon={value.paused ? 'play' : 'pause'}
              onClick={() => void save({ paused: !value.paused })}
            >
              {value.paused ? text.resume : text.pause}
            </Button>
          </>
        ) : (
          <span className="muted">{text.manual}</span>
        )}
      </div>
      {error && <ErrorView error={error} retry={() => setError(undefined)} />}
    </>
  );
}

function clock(value: string) {
  return showTime(value);
}
