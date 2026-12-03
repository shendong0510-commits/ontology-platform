import { Button, Dialog, DialogBody, DialogFooter } from '@blueprintjs/core';
import { useState } from 'react';
import { ApiError } from '@/lib/api/api';
import { ErrorView } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { mutableStates } from '@/lib/model/model';
import { navigate, route } from '@/lib/state/router';
import { SaveDialog } from './SaveDialog';
import { saveText as text, ui } from '@/lib/text/uiText';

/** 顶栏的保存入口。改动先留在未保存状态，点“保存”才进入本体，点“放弃”回到当前版本。 */
export function SaveBar() {
  const { profile, identity, selectedDraft, changesets, saveDialog: dialog, openSave: setDialog } = useWorkspace();
  if (!identity.operations.includes('models:propose')) return null;
  const changes = selectedDraft?.operations.length ?? 0;
  const others = (changesets ?? []).filter(
    cs => !['merged', 'closed'].includes(cs.state) && cs.id !== selectedDraft?.id,
  ).length;
  const locked = !!selectedDraft && !mutableStates.has(selectedDraft.state);
  if (locked)
    return (
      <Button onClick={() => navigate(route(profile, 'reviews', { id: selectedDraft.id }))}>{text.inReview}</Button>
    );
  return (
    <>
      {others > 0 && (
        <Button variant="minimal" className="save-others" onClick={() => navigate(route(profile, 'reviews'))}>
          {text.others(others)}
        </Button>
      )}
      {changes > 0 && (
        <Button variant="minimal" onClick={() => setDialog('discard')}>
          {text.discard}
        </Button>
      )}
      <Button
        className="save-button"
        intent={changes ? 'primary' : 'none'}
        disabled={!changes}
        onClick={() => setDialog('save')}
        aria-label={changes ? text.saveCount(changes) : text.save}
        title={changes ? undefined : text.nothing}
      >
        {text.save}
        {changes > 0 && <span className="change-count">{changes}</span>}
      </Button>
      {dialog === 'save' && selectedDraft && (
        <SaveDialog draft={selectedDraft} onClose={() => setDialog(null)} onDiscard={() => setDialog('discard')} />
      )}
      {dialog === 'discard' && changes > 0 && <DiscardDialog count={changes} onClose={() => setDialog(null)} />}
    </>
  );
}

function DiscardDialog({ count, onClose }: { count: number; onClose: () => void }) {
  const { discardAll, notify } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  async function confirm() {
    setBusy(true);
    setError(undefined);
    try {
      await discardAll();
      notify(text.discarded);
      onClose();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.discard, '—'));
      setBusy(false);
    }
  }
  return (
    <Dialog
      isOpen
      title={text.discardTitle}
      onClose={() => {
        if (!busy) onClose();
      }}
      canOutsideClickClose={!busy}
    >
      <DialogBody>
        <p>{text.discardNote(count)}</p>
        {error && <ErrorView error={error} retry={() => void confirm()} />}
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button disabled={busy} onClick={onClose}>
              {ui.cancel}
            </Button>
            <Button intent="danger" loading={busy} onClick={() => void confirm()}>
              {text.discardConfirm}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
