import { Button, Dialog, DialogBody, DialogFooter, Spinner } from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import { ApiError, useLoad } from '@/lib/api/api';
import {
  deleteConversation,
  listConversations,
  loadConversation,
  type ConversationSummary,
  type SavedConversation,
} from '@/lib/api/agentHistoryApi';
import { useWorkspace } from '@/lib/state/context';
import { agentText } from '@/lib/text/agentText';

const text = agentText.history;
const groups = ['today', 'week', 'earlier'] as const;
type Group = (typeof groups)[number];

/** 按北京时间的日期分组。now 取列表读回来的时刻，组别不随页面停留时间变化。 */
function groupOf(updatedAt: string, now: number): Group {
  const date = (at: number) => new Date(at + 8 * 3_600_000).toISOString().slice(0, 10);
  const at = Date.parse(updatedAt);
  if (date(at) === date(now)) return 'today';
  return now - at < 7 * 86_400_000 ? 'week' : 'earlier';
}

interface RailProps {
  open: boolean;
  activeId?: string;
  /** 本页答完一问后会变，用来刷新列表。 */
  version: string;
  /** 正在提问时不能切换或删除当前对话。 */
  busy: boolean;
  canNew: boolean;
  onToggle: () => void;
  onNew: () => void;
  onLoaded: (conversation: SavedConversation) => void;
  onRemoved: (conversationId: string) => void;
}

/** Agent 页面左侧的对话栏：新建对话，按时间列出自己保存的对话，可打开或删除。 */
export function ConversationRail({
  open,
  activeId,
  version,
  busy,
  canNew,
  onToggle,
  onNew,
  onLoaded,
  onRemoved,
}: RailProps) {
  const { profile, token, identity, notify } = useWorkspace();
  const [reload, setReload] = useState(0);
  const loader = useCallback(
    (signal: AbortSignal) => listConversations(profile, token, signal).then(result => ({ ...result, now: Date.now() })),
    [profile, token],
  );
  const list = useLoad(`agent-conversations:${profile}:${identity.tokenId}:${version}:${reload}`, loader, true);
  const [opening, setOpening] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [removing, setRemoving] = useState<ConversationSummary>();
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string>();
  const title = (item: ConversationSummary) => item.title || text.untitled;

  async function openConversation(item: ConversationSummary) {
    if (busy || opening) return;
    setOpening(item.conversationId);
    setNotice(undefined);
    try {
      onLoaded(await loadConversation(profile, token, item.conversationId));
    } catch (caught) {
      const gone = caught instanceof ApiError && caught.code === 'AGENT_CONVERSATION_GONE';
      setNotice(gone ? text.gone : `${text.openFailed}：${caught instanceof ApiError ? caught.message : ''}`);
      if (gone) setReload(n => n + 1);
    } finally {
      setOpening(undefined);
    }
  }

  async function confirmRemove() {
    if (!removing) return;
    setRemoveBusy(true);
    setRemoveError(undefined);
    try {
      await deleteConversation(profile, token, removing.conversationId);
    } catch (caught) {
      const gone = caught instanceof ApiError && caught.code === 'AGENT_CONVERSATION_GONE';
      if (!gone) {
        setRemoveError(
          caught instanceof ApiError && caught.code === 'AGENT_BUSY'
            ? text.busy
            : caught instanceof ApiError
              ? caught.message
              : text.loadFailed,
        );
        setRemoveBusy(false);
        return;
      }
    }
    setRemoveBusy(false);
    setRemoving(undefined);
    notify(text.removed);
    onRemoved(removing.conversationId);
    setReload(n => n + 1);
  }

  const items = list.data?.items ?? [];
  return (
    <nav className={`assistant-rail${open ? '' : ' is-collapsed'}`} aria-label={text.label}>
      <div className="rail-top">
        <Button
          variant="minimal"
          icon={open ? 'menu-closed' : 'menu-open'}
          aria-label={open ? text.collapse : text.expand}
          aria-expanded={open}
          onClick={onToggle}
        />
        <Button
          icon="plus"
          variant={open ? 'outlined' : 'minimal'}
          disabled={!canNew}
          aria-label={open ? undefined : agentText.newChat}
          title={open ? undefined : agentText.newChat}
          onClick={onNew}
        >
          {open ? agentText.newChat : undefined}
        </Button>
      </div>
      {open && (
        <div className="rail-list">
          {notice && (
            <p className="rail-notice" role="status">
              {notice}
            </p>
          )}
          {list.error && !list.data ? (
            <div className="rail-notice" role="alert">
              <span>{text.loadFailed}</span>
              <Button small variant="minimal" icon="refresh" onClick={list.retry}>
                {text.retry}
              </Button>
            </div>
          ) : !list.data ? (
            <Spinner size={16} />
          ) : !items.length ? (
            <p className="rail-notice">{text.empty}</p>
          ) : (
            groups.map(group => {
              const members = items.filter(item => groupOf(item.updatedAt, list.data!.now) === group);
              if (!members.length) return null;
              return (
                <section key={group} className="rail-group" aria-label={text[group]}>
                  <h3>{text[group]}</h3>
                  <ul>
                    {members.map(item => {
                      const active = item.conversationId === activeId;
                      return (
                        <li key={item.conversationId} className={active ? 'is-active' : undefined}>
                          <button
                            type="button"
                            className="rail-item"
                            aria-current={active ? 'true' : undefined}
                            aria-label={text.open(title(item))}
                            title={title(item)}
                            disabled={busy || (!!opening && opening !== item.conversationId)}
                            onClick={() => (active ? undefined : openConversation(item))}
                          >
                            <span>{title(item)}</span>
                            {opening === item.conversationId && <Spinner size={12} aria-label={text.opening} />}
                          </button>
                          <Button
                            className="rail-remove"
                            small
                            variant="minimal"
                            icon="trash"
                            aria-label={text.remove(title(item))}
                            disabled={busy && active}
                            onClick={() => {
                              setRemoveError(undefined);
                              setRemoving(item);
                            }}
                          />
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })
          )}
          {list.data?.more && <p className="rail-notice">{text.more}</p>}
        </div>
      )}
      {removing && (
        <Dialog isOpen title={text.removeTitle} onClose={() => !removeBusy && setRemoving(undefined)}>
          <DialogBody>
            <p>{text.removeBody(title(removing))}</p>
            {removeError && <p className="rail-error">{removeError}</p>}
          </DialogBody>
          <DialogFooter
            actions={
              <>
                <Button disabled={removeBusy} onClick={() => setRemoving(undefined)}>
                  {text.removeCancel}
                </Button>
                <Button intent="danger" loading={removeBusy} onClick={confirmRemove}>
                  {text.removeConfirm}
                </Button>
              </>
            }
          />
        </Dialog>
      )}
    </nav>
  );
}
