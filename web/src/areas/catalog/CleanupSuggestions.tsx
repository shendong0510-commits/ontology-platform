import { Button, Checkbox, HTMLSelect, Tag } from '@blueprintjs/core';
import { useCallback, useRef, useState } from 'react';
import { ApiError, prefix, request, useLoad } from '@/lib/api/api';
import { ErrorView, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { navigate, route } from '@/lib/state/router';
import { cleanupText as text, impactText, kinds } from '@/lib/text/uiText';
import type { ChangeSet } from '@/lib/model/types';

interface Suggestion {
  rid: string;
  kind: string;
  apiName: string;
  displayName: string;
  status: string;
  version: number;
  reasons: { code: string; message: string }[];
  suggestedAction: 'delete' | 'deprecate' | 'keep';
  impact: { description: string; definitionUserCount: number; definitionUserRids: string[]; retainReasons: string[] };
}
interface Page {
  items: Suggestion[];
  total: number;
  pageSize: number;
  nextCursor: string | null;
}

/**
 * 清理建议：找出已弃用、没有任何定义在用、挂接已停用或没有可运行版本的定义，
 * 成批暂存为一张改动单（删除或弃用），仍走校验、送审、独立批准与合并；“保留”项只说明理由。
 */
export function CleanupSuggestions() {
  const { profile, token, identity, version, notify, adoptDraft, openSave } = useWorkspace();
  const [reason, setReason] = useState('');
  const [retained, setRetained] = useState(false);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [picked, setPicked] = useState<Record<string, 'delete' | 'deprecate'>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const attempt = useRef<{ signature: string; key: string } | undefined>(undefined);
  const cursor = cursors.at(-1) ?? null;
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const params = new URLSearchParams({
        pageSize: '50',
        ...(reason ? { reason } : {}),
        ...(retained ? { includeRetained: 'true' } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const result = await request<Page>(
        `${prefix(profile)}/cleanup/suggestions?${params}`,
        token,
        'GET',
        undefined,
        signal,
      );
      return { page: result.data, base: result.readContext.ontologyVersion };
    },
    [profile, token, reason, retained, cursor],
  );
  const load = useLoad(`cleanup:${version}:${reason}:${retained}:${cursor ?? ''}`, loader);
  const canStage = identity.operations.includes('models:propose');
  const chosen = Object.entries(picked);
  const kindLabel = (kind: string) => kinds.find(item => item.id === kind)?.label ?? impactText.kinds[kind] ?? kind;

  async function stage(base: number) {
    const items = chosen.map(([rid, action]) => ({ rid, action }));
    const signature = JSON.stringify({ base, items });
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: crypto.randomUUID() };
    setBusy(true);
    setError(undefined);
    try {
      const changeSet = (
        await request<ChangeSet>(
          `${prefix(profile)}/cleanup/stage`,
          token,
          'POST',
          { base_version: base, summary: text.summary(items.length), items },
          undefined,
          attempt.current.key,
        )
      ).data;
      setPicked({});
      notify(text.staged(items.length));
      adoptDraft(changeSet);
      navigate(route(profile, 'catalog', { kind: 'objectType', cs: changeSet.id }));
      openSave('save');
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="cleanup" aria-label={text.title}>
      <div className="catalog-tools">
        <HTMLSelect
          aria-label={text.reason}
          value={reason}
          onChange={event => {
            setReason(event.target.value);
            setCursors([null]);
            setPicked({});
          }}
          options={[
            { value: '', label: text.allReasons },
            ...Object.entries(text.reasons).map(([value, label]) => ({ value, label })),
          ]}
        />
        <Checkbox
          className="cleanup-retained"
          checked={retained}
          onChange={event => {
            setRetained(event.currentTarget.checked);
            setCursors([null]);
          }}
        >
          {text.showRetained}
        </Checkbox>
        <span className="muted">{text.note}</span>
      </div>
      {load.error ? (
        <ErrorView error={load.error} retry={load.retry} />
      ) : !load.data ? (
        <Loading />
      ) : !load.data.page.items.length ? (
        <State icon="tick-circle" title={text.empty} description={text.emptyNext} />
      ) : (
        <>
          <table className="data-table cleanup-table" aria-label={text.title}>
            <thead>
              <tr>
                <th className="cleanup-pick">
                  <span className="visually-hidden">{text.pick}</span>
                </th>
                <th>{text.resource}</th>
                <th>{text.why}</th>
                <th>{text.action}</th>
                <th>{text.impact}</th>
              </tr>
            </thead>
            <tbody>
              {load.data.page.items.map(item => {
                const actionable = item.suggestedAction !== 'keep';
                return (
                  <tr key={item.rid}>
                    <td className="cleanup-pick">
                      {actionable && (
                        <Checkbox
                          checked={!!picked[item.rid]}
                          disabled={!canStage}
                          aria-label={`${text.pick} ${item.displayName}`}
                          onChange={event =>
                            setPicked(previous => {
                              const next = { ...previous };
                              if (event.currentTarget.checked)
                                next[item.rid] = item.suggestedAction as 'delete' | 'deprecate';
                              else delete next[item.rid];
                              return next;
                            })
                          }
                        />
                      )}
                    </td>
                    <td>
                      <Tag minimal>{kindLabel(item.kind)}</Tag>{' '}
                      <a href={route(profile, 'catalog', { rid: item.rid })}>{item.displayName || item.apiName}</a>
                      <code>{item.apiName}</code>
                    </td>
                    <td>
                      {item.reasons.map(reasonItem => (
                        <span key={reasonItem.code} className="cleanup-reason">
                          {reasonItem.message}
                        </span>
                      ))}
                    </td>
                    <td>
                      <Tag
                        minimal
                        intent={
                          item.suggestedAction === 'delete'
                            ? 'danger'
                            : item.suggestedAction === 'deprecate'
                              ? 'warning'
                              : 'none'
                        }
                      >
                        {text.actions[item.suggestedAction]}
                      </Tag>
                    </td>
                    <td className="cleanup-impact">
                      {item.impact.description}
                      {item.impact.definitionUserCount > 0 && (
                        <small>{text.users(item.impact.definitionUserCount)}</small>
                      )}
                      {item.impact.retainReasons.map(note => (
                        <small key={note}>{note}</small>
                      ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <footer className="list-footer cleanup-footer">
            <span>{text.total(load.data.page.total)}</span>
            <div>
              {cursors.length > 1 && (
                <Button small onClick={() => setCursors(previous => previous.slice(0, -1))}>
                  {text.prev}
                </Button>
              )}
              {load.data.page.nextCursor && (
                <Button small onClick={() => setCursors(previous => [...previous, load.data!.page.nextCursor])}>
                  {text.next}
                </Button>
              )}
              <Button
                intent="primary"
                icon="git-new-branch"
                disabled={!chosen.length || busy || !canStage}
                loading={busy}
                onClick={() => void stage(load.data!.base)}
              >
                {text.stage(chosen.length)}
              </Button>
            </div>
          </footer>
          {!canStage && <p className="muted">{text.noRight}</p>}
        </>
      )}
      {error && <ErrorView error={error} retry={() => load.data && void stage(load.data.base)} />}
    </section>
  );
}
