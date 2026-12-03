import { showTime } from '@/lib/text/time';
import { Button, Callout, Dialog, DialogBody, DialogFooter, InputGroup, Tag } from '@blueprintjs/core';
import { useEffect, useState } from 'react';
import { ApiError, prefix, request } from '@/lib/api/api';
import { CopyValue, ErrorView, Loading } from '@/kit/components';
import { displayLabel } from '@/lib/text/displayLabels';
import { useWorkspace } from '@/lib/state/context';
import { navigate, route, useDirty } from '@/lib/state/router';
import { preference, setPreference } from '@/lib/state/storage';
import type { ConsumerGrant, ConsumptionScope, TokenReceipt } from '@/lib/model/scopeTypes';
import { scopeText as text, ui } from '@/lib/text/uiText';

export function ScopeTokens({ scope, scopeRid }: { scope?: ConsumptionScope; scopeRid?: string }) {
  const { profile, token, identity, activateConsumer, notify } = useWorkspace();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const storageKey = `tokenReceipts.${profile}`;
  const [receipts, setReceipts] = useState(() => preference<TokenReceipt[]>(storageKey, []));
  const [issued, setIssued] = useState<ConsumerGrant>();
  const [issuing, setIssuing] = useState(false);
  useDirty(issuing || !!issued);
  const [revoking, setRevoking] = useState<TokenReceipt>();
  const [clearing, setClearing] = useState<TokenReceipt>();
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<ApiError>();
  const [copyError, setCopyError] = useState(false);
  const remember = (next: TokenReceipt[]) => {
    setReceipts(next);
    setPreference(storageKey, next);
  };
  const issue = async () => {
    if (!scope) return;
    setBusy(true);
    setIssuing(true);
    setError(undefined);
    try {
      const grant = (
        await request<ConsumerGrant>(prefix(profile) + '/tokens', token, 'POST', {
          role: 'consumer',
          scopeRid: scope.rid,
          operations: scope.operations,
        })
      ).data;
      // The receipt contains no secret. Only an explicit browse action retains a
      // credential, in the same session store as the two existing identities.
      remember([
        {
          tokenId: grant.tokenId,
          scopeRid: scope.rid,
          scopeName: scope.displayName,
          createdBy: identity.actorId,
          createdAt: new Date().toISOString(),
          expiresAt: grant.expiresAt,
          revoked: false,
        },
        ...receipts,
      ]);
      setIssued({ ...grant, scopeRid: scope.rid, scopeName: scope.displayName });
      setCopyError(false);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.createToken, '—'));
    } finally {
      setBusy(false);
      setIssuing(false);
    }
  };
  const revoke = async () => {
    if (!revoking) return;
    setBusy(true);
    setError(undefined);
    try {
      await request(prefix(profile) + '/tokens/' + encodeURIComponent(revoking.tokenId), token, 'DELETE');
      remember(
        receipts.map(receipt => (receipt.tokenId === revoking.tokenId ? { ...receipt, revoked: true } : receipt)),
      );
      setRevoking(undefined);
      notify(text.revoked);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.revoke, '—'));
    } finally {
      setBusy(false);
    }
  };
  const canIssue = identity.operations.includes('tokens:manage');
  const matching = receipts.filter(
    receipt => !(scope?.rid ?? scopeRid) || receipt.scopeRid === (scope?.rid ?? scopeRid),
  );
  const pageCount = Math.max(1, Math.ceil(matching.length / 10));
  const currentPage = Math.min(page, pageCount - 1);
  return (
    <section className="scope-tokens">
      <div className="scope-detail-heading">
        <h3>{scope || scopeRid ? text.tokenHistory : text.allReceipts}</h3>
        {canIssue && scope && (
          <Button small icon="key" loading={busy && !revoking} onClick={() => void issue()}>
            {text.createToken}
          </Button>
        )}
      </div>
      <p className="muted">{text.tokenHistoryNote}</p>
      {!canIssue && <p className="muted">{text.denied}</p>}
      <div className="scope-token-list">
        {matching.slice(currentPage * 10, (currentPage + 1) * 10).map(receipt => (
          <div className="scope-token-row" key={receipt.tokenId}>
            <div className="scope-token-identity">
              <CopyValue value={receipt.tokenId} label={text.tokenId} />
              <Tag minimal>
                {receipt.revoked
                  ? text.revoked
                  : receipt.expiresAt && Date.parse(receipt.expiresAt) <= now
                    ? text.expired
                    : text.issued}
              </Tag>
            </div>
            <div className="scope-token-meta">
              {!scope && (
                <span title={displayLabel(receipt.scopeName, receipt.scopeRid)}>
                  {displayLabel(receipt.scopeName, receipt.scopeRid)}
                </span>
              )}
              <span title={receipt.createdBy}>
                {receipt.createdBy === identity.actorId ? text.currentCreator : text.otherCreator}
              </span>
              <CopyValue value={receipt.createdBy} label={text.creator} />
              <time title={text.createdAt} dateTime={receipt.createdAt}>
                {showTime(receipt.createdAt)}
              </time>
            </div>
            <div className="scope-token-actions">
              {canIssue && !receipt.revoked && (
                <Button
                  small
                  intent="danger"
                  variant="minimal"
                  disabled={busy}
                  onClick={() => {
                    setError(undefined);
                    setRevoking(receipt);
                  }}
                >
                  {text.revoke}
                </Button>
              )}
              <Button small variant="minimal" disabled={busy} onClick={() => setClearing(receipt)}>
                {text.removeReceipt}
              </Button>
            </div>
          </div>
        ))}
      </div>
      {!matching.length && <p className="muted">{text.noTokens}</p>}
      {pageCount > 1 && (
        <div className="scope-token-pages">
          <Button small disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            {text.previous}
          </Button>
          <span>
            {currentPage + 1} / {pageCount}
          </span>
          <Button small disabled={currentPage === pageCount - 1} onClick={() => setPage(currentPage + 1)}>
            {text.next}
          </Button>
        </div>
      )}
      {error && !revoking && <ErrorView error={error} retry={() => void issue()} />}
      <Dialog
        isOpen={issuing || !!issued}
        title={issuing ? text.issuing : text.once}
        onClose={() => {
          if (!issuing) setIssued(undefined);
        }}
        canOutsideClickClose={false}
        canEscapeKeyClose={!issuing}
        isCloseButtonShown={!issuing}
        className="receipt-dialog"
      >
        <DialogBody>
          {issuing ? (
            <>
              <p>{text.issuingNote}</p>
              <Loading />
            </>
          ) : (
            <>
              <p>{text.onceNote}</p>
              <Callout>{text.issuedNote}</Callout>
              <InputGroup
                className="scope-secret"
                aria-label={text.secret}
                value={issued?.token ?? ''}
                readOnly
                autoComplete="off"
                spellCheck={false}
              />
              <Button
                icon="duplicate"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(issued?.token ?? '');
                    notify(text.copied);
                    setCopyError(false);
                  } catch {
                    setCopyError(true);
                  }
                }}
              >
                {text.copy}
              </Button>
              {copyError && <p role="alert">{text.copyFailed}</p>}
            </>
          )}
        </DialogBody>
        {!issuing && (
          <DialogFooter
            actions={
              <>
                <Button onClick={() => setIssued(undefined)}>{text.closeReceipt}</Button>
                <Button
                  intent="primary"
                  onClick={() => {
                    if (!issued) return;
                    const grant = issued;
                    setIssued(undefined);
                    if (navigate(route(profile, 'objects', { type: scope?.objectTypes[0] }), { permitDirty: true }))
                      activateConsumer(grant);
                  }}
                >
                  {text.browse}
                </Button>
              </>
            }
          />
        )}
      </Dialog>
      <Dialog
        isOpen={!!clearing}
        title={text.removeReceiptTitle}
        onClose={() => setClearing(undefined)}
        canOutsideClickClose={false}
      >
        <DialogBody>
          <p>{text.removeReceiptNote}</p>
          <code>{clearing?.tokenId}</code>
        </DialogBody>
        <DialogFooter
          actions={
            <>
              <Button onClick={() => setClearing(undefined)}>{ui.cancel}</Button>
              <Button
                onClick={() => {
                  if (clearing) {
                    remember(receipts.filter(receipt => receipt.tokenId !== clearing.tokenId));
                    setClearing(undefined);
                    notify(text.receiptRemoved);
                  }
                }}
              >
                {text.removeReceipt}
              </Button>
            </>
          }
        />
      </Dialog>
      <Dialog
        isOpen={!!revoking}
        title={text.revokeTitle}
        onClose={() => {
          if (!busy) setRevoking(undefined);
        }}
        canOutsideClickClose={false}
        isCloseButtonShown={!busy}
        canEscapeKeyClose={!busy}
      >
        <DialogBody>
          <p>{text.revokeNote}</p>
          <code>{revoking?.tokenId}</code>
          {error && <ErrorView error={error} retry={() => void revoke()} />}
        </DialogBody>
        <DialogFooter
          actions={
            <>
              <Button disabled={busy} onClick={() => setRevoking(undefined)}>
                {ui.cancel}
              </Button>
              <Button intent="danger" loading={busy} onClick={() => void revoke()}>
                {text.revoke}
              </Button>
            </>
          }
        />
      </Dialog>
    </section>
  );
}
