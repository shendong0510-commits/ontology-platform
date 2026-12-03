import { Button, Dialog, DialogBody, DialogFooter } from '@blueprintjs/core';
import { useState } from 'react';
import { ApiError, prefix, request } from '@/lib/api/api';
import { ErrorView } from './components';
import { useWorkspace } from '@/lib/state/context';
import { deleteText as text, ui } from '@/lib/text/uiText';

/** 单条工作记录的删除。只有操作者可用，删除后不能恢复，审计仍保留这次操作。 */
export function DeleteButton({
  path,
  name,
  note,
  onDone,
  icon,
}: {
  path: string;
  name: string;
  note: string;
  onDone: () => void;
  icon?: boolean;
}) {
  const { profile, token, identity, notify } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  if (!identity.operations.includes('work:delete')) return null;
  async function confirm() {
    setBusy(true);
    setError(undefined);
    try {
      await request(prefix(profile) + path, token, 'DELETE', undefined, undefined, crypto.randomUUID());
      setOpen(false);
      notify(text.done(name));
      onDone();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.failed, '—'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button
        className="row-action"
        small
        variant="minimal"
        intent="danger"
        icon={icon ? 'trash' : undefined}
        aria-label={text.label(name)}
        onClick={() => {
          setError(undefined);
          setOpen(true);
        }}
      >
        {icon ? undefined : text.action}
      </Button>
      {open && (
        <Dialog
          isOpen
          title={text.title}
          onClose={() => {
            if (!busy) setOpen(false);
          }}
        >
          <DialogBody>
            <p>{note}</p>
            {error && <ErrorView error={error} retry={() => void confirm()} />}
          </DialogBody>
          <DialogFooter
            actions={
              <>
                <Button disabled={busy} onClick={() => setOpen(false)}>
                  {ui.cancel}
                </Button>
                <Button intent="danger" loading={busy} onClick={() => void confirm()}>
                  {text.action}
                </Button>
              </>
            }
          />
        </Dialog>
      )}
    </>
  );
}
