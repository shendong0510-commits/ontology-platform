import { Button, Callout, Icon } from '@blueprintjs/core';
import { useCallback, useRef, useState } from 'react';
import { ApiError, prefix, request, useLoad } from '@/lib/api/api';
import { ErrorView, Loading } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { FieldDifferences } from './ReviewParts';
import { restoreRows } from './reviewDiffModel';
import { navigate, route } from '@/lib/state/router';
import type { ChangeSet, Difference, HistoryRow, Resource } from '@/lib/model/types';
import { historyRestoreText as text } from '@/lib/text/uiText';

export interface RestorePick {
  rid: string;
  version: number;
}
interface RestoreIssue {
  resourceRid?: string;
  path?: string;
  ruleId?: string;
  message: string;
  suggestedFix?: string;
  contractRid?: string;
  contractVersion?: string;
  historicalRid?: string;
  currentRid?: string;
}
interface RestorePreviewData {
  base_version: number;
  selections: (RestorePick & { commitVersion: number; deleted: boolean; hash: string })[];
  diff: Difference[];
  issues: RestoreIssue[];
  valid: boolean;
  noOp: boolean;
  impactScope: { directResourceRids: string[]; resourceRids: string[]; bindingRids: string[] };
  previewHash: string;
}

/**
 * 恢复历史版本会生成新的改动单。先对照当前定义检查差异，再按现有流程送审和合并。
 */
export function RestorePreview({
  target,
  history,
  onClose,
}: {
  target: RestorePick[] | number;
  history: HistoryRow[];
  onClose: () => void;
}) {
  const { profile, token, resources, identity, notify, adoptDraft, openSave } = useWorkspace();
  const commitVersion = typeof target === 'number' ? target : undefined;
  const picks = Array.isArray(target) ? target : [];
  const signature = JSON.stringify(picks);
  const path = commitVersion === undefined ? 'restore' : `commits/${commitVersion}/revert`;
  const endpoint = `${prefix(profile)}/history/${path}`;
  const loader = useCallback(
    (signal: AbortSignal) =>
      request<RestorePreviewData>(
        `${endpoint}/preview`,
        token,
        commitVersion === undefined ? 'POST' : 'GET',
        commitVersion === undefined ? { selections: JSON.parse(signature) as RestorePick[] } : undefined,
        signal,
      ).then(result => result.data),
    [endpoint, token, signature, commitVersion],
  );
  const load = useLoad(`${endpoint}:${signature}`, loader);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const attempt = useRef<{ hash: string; key: string } | undefined>(undefined);
  const canPropose = identity.operations.includes('models:propose');
  const documentOf = (rid: string): Resource | undefined =>
    resources?.find(doc => doc.rid === rid) ?? history.find(row => row.document.rid === rid)?.document;
  const label = (rid?: string) => {
    const doc = rid ? documentOf(rid) : undefined;
    return doc ? resourceLabel(doc) : (rid?.slice(-12) ?? '—');
  };

  async function create(preview: RestorePreviewData) {
    if (attempt.current?.hash !== preview.previewHash)
      attempt.current = { hash: preview.previewHash, key: crypto.randomUUID() };
    setBusy(true);
    setError(undefined);
    try {
      const created = (
        await request<{ changeSet: ChangeSet }>(
          endpoint,
          token,
          'POST',
          {
            ...(commitVersion === undefined ? { selections: picks } : {}),
            base_version: preview.base_version,
            previewHash: preview.previewHash,
          },
          undefined,
          attempt.current.key,
        )
      ).data;
      notify(text.created);
      adoptDraft(created.changeSet);
      navigate(route(profile, 'catalog', { kind: 'objectType', cs: created.changeSet.id }));
      openSave('save');
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
      if (caught instanceof ApiError && caught.code === 'RESTORE_PREVIEW_STALE') load.retry();
    } finally {
      setBusy(false);
    }
  }

  const preview = load.data;
  const byResource = preview ? [...new Set(preview.diff.map(row => row.resourceRid))] : [];
  return (
    <section className="restore-preview" aria-labelledby="restore-preview-title">
      <header>
        <h3 id="restore-preview-title">
          <Icon icon="history" size={14} />
          {commitVersion === undefined ? text.title : text.revertTitle(commitVersion)}
        </h3>
        {preview && (
          <span className="muted">
            {commitVersion === undefined
              ? text.meta(preview.base_version, picks.length)
              : text.base(preview.base_version)}
          </span>
        )}
        <Button small variant="minimal" icon="cross" aria-label={text.close} onClick={onClose} />
      </header>
      {load.error ? (
        <ErrorView error={load.error} retry={load.retry} />
      ) : !preview ? (
        <Loading />
      ) : (
        <>
          {commitVersion === undefined && (
            <ul className="restore-picks">
              {preview.selections.map(item => (
                <li key={item.rid}>
                  <strong>{label(item.rid)}</strong>
                  <code>{text.revision(item.version)}</code>
                  <span className="muted">{text.savedIn(item.commitVersion)}</span>
                  {item.deleted && <span className="restore-tombstone">{text.tombstone}</span>}
                </li>
              ))}
            </ul>
          )}
          {!preview.valid && (
            <Callout
              intent="warning"
              icon="warning-sign"
              title={commitVersion === undefined ? text.blocked : text.revertBlocked}
            >
              <ul className="restore-issues">
                {preview.issues.map((issue, index) => (
                  <li key={index}>
                    <strong>{label(issue.resourceRid)}</strong>
                    {issue.path && <code>{issue.path}</code>}
                    {issue.ruleId && <small>{issue.ruleId}</small>}
                    <p>{issue.message}</p>
                    {issue.suggestedFix && (
                      <p className="muted">
                        {text.fix}：{issue.suggestedFix}
                      </p>
                    )}
                    {issue.historicalRid && issue.currentRid && (
                      <p className="muted">{text.renamed(label(issue.historicalRid), label(issue.currentRid))}</p>
                    )}
                    {issue.contractRid && (
                      <p className="muted">{text.contract(label(issue.contractRid), issue.contractVersion ?? '—')}</p>
                    )}
                  </li>
                ))}
              </ul>
            </Callout>
          )}
          {preview.valid && preview.noOp && (
            <Callout icon="tick">{commitVersion === undefined ? text.noOp : text.reverted}</Callout>
          )}
          {byResource.map(rid => (
            <section key={rid} className="restore-resource">
              <h4>
                {label(rid)}
                <code>{documentOf(rid)?.apiName}</code>
                {picks.some(pick => pick.rid === rid) && (
                  <small className="muted">{text.restoreTo(picks.find(pick => pick.rid === rid)!.version)}</small>
                )}
              </h4>
              <FieldDifferences
                rows={restoreRows(preview.diff.filter(row => row.resourceRid === rid))}
                resource={documentOf(rid)}
              />
            </section>
          ))}
          {preview.impactScope.resourceRids.length > preview.impactScope.directResourceRids.length ||
          preview.impactScope.bindingRids.length ? (
            <p className="muted restore-impact">
              {text.impact(preview.impactScope.resourceRids.length, preview.impactScope.bindingRids.length)}
            </p>
          ) : null}
          {error && <ErrorView error={error} retry={() => void create(preview)} />}
          <footer>
            <p>{commitVersion === undefined ? text.governance : text.revertGovernance}</p>
            <Button
              intent="primary"
              icon="git-new-branch"
              loading={busy}
              disabled={busy || !preview.valid || preview.noOp || !canPropose}
              onClick={() => void create(preview)}
            >
              {commitVersion === undefined ? text.create : text.createRevert}
            </Button>
            {!canPropose && <small className="muted">{text.noRight}</small>}
          </footer>
        </>
      )}
    </section>
  );
}
