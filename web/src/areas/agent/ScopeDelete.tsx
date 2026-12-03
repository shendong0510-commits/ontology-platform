import { showTime } from '@/lib/text/time';
import { Button, Dialog, DialogBody, DialogFooter } from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import type { ColumnDef } from '@tanstack/react-table';
import { ApiError, listAll, prefix, useLoad } from '@/lib/api/api';
import { CopyValue, ErrorView, Loading, Table } from '@/kit/components';
import { resourceLabel } from '@/lib/text/displayLabels';
import { useWorkspace } from '@/lib/state/context';
import { navigate, route } from '@/lib/state/router';
import type { ConsumptionScope, ScopeTokenImpact } from '@/lib/model/scopeTypes';
import { scopeText as text, ui } from '@/lib/text/uiText';

export function ScopeDelete({ scope, onClose }: { scope: ConsumptionScope; onClose: () => void }) {
  const { profile, token, identity, stageDelete } = useWorkspace();
  const loader = useCallback(
    (signal: AbortSignal) =>
      listAll<ScopeTokenImpact>(
        prefix(profile) + '/scopes/' + encodeURIComponent(scope.rid) + '/tokens',
        token,
        signal,
      ),
    [profile, token, scope.rid],
  );
  const load = useLoad(`${profile}:${token}:${scope.rid}`, loader);
  const [page, setPage] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<ApiError>();
  const items = load.data?.data ?? [];
  const remove = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const change = await stageDelete(scope);
      onClose();
      navigate(route(profile, 'integrations', { tab: 'scopes', cs: change.id }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.stageDeletion, '—'));
    } finally {
      setBusy(false);
    }
  };
  const columns: ColumnDef<ScopeTokenImpact>[] = [
    {
      id: 'token',
      header: text.tokenId,
      cell: ({ row }) => <CopyValue label={text.tokenId} value={row.original.tokenId} />,
    },
    {
      id: 'creator',
      header: text.creator,
      cell: ({ row }) => (
        <>
          <span>
            {row.original.creation === 'rotation'
              ? text.rotatedCreator
              : row.original.createdBy === identity.actorId
                ? text.currentCreator
                : text.otherCreator}
          </span>
          {row.original.createdBy && <CopyValue label={text.creator} value={row.original.createdBy} />}
        </>
      ),
    },
    {
      id: 'status',
      header: text.status,
      cell: ({ row }) =>
        row.original.status === 'active'
          ? text.activeTokens
          : row.original.status === 'revoked'
            ? text.revoked
            : text.expired,
    },
    {
      id: 'expires',
      header: text.expiresAt,
      cell: ({ row }) => showTime(row.original.expiresAt),
    },
  ];
  return (
    <Dialog
      isOpen
      title={text.deleteScope}
      className="scope-delete-dialog"
      onClose={onClose}
      canOutsideClickClose={false}
      canEscapeKeyClose={!busy}
      isCloseButtonShown={!busy}
    >
      <DialogBody>
        <h3>{resourceLabel(scope)}</h3>
        <p>{text.deleteNote}</p>
        <div className="scope-impact-heading">
          <h4>{text.tokenImpact}</h4>
          <Button small icon="refresh" variant="minimal" onClick={load.retry} disabled={busy}>
            {text.refreshImpact}
          </Button>
        </div>
        {load.error ? (
          <ErrorView error={load.error} retry={load.retry} />
        ) : !load.data ? (
          <Loading />
        ) : (
          <>
            <p>
              {items.filter(item => item.status === 'active').length} 枚{text.activeTokens} · 共 {items.length} 枚
            </p>
            <Table
              label={text.tokenImpact}
              data={items}
              columns={columns}
              page={page}
              onPage={setPage}
              empty={<p className="muted">{text.noServerTokens}</p>}
            />
            <p className="muted">{text.impactSnapshot}</p>
          </>
        )}
        {error && <ErrorView error={error} retry={() => void remove()} />}
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button onClick={onClose} disabled={busy}>
              {ui.cancel}
            </Button>
            <Button intent="danger" loading={busy} disabled={!load.data || !!load.error} onClick={() => void remove()}>
              {text.stageDeletion}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
