import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  FormGroup,
  InputGroup,
  Tab,
  Tabs,
  Tag,
} from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import { ApiError, prefix, request, useLoad } from '@/lib/api/api';
import { ErrorView, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { editHref, hasEditor, operationRid } from '@/lib/state/editTarget';
import { project } from '@/lib/model/model';
import { fieldLabel } from '@/lib/text/fieldLabel';
import { readableRows } from '@/areas/changes/reviewDiffModel';
import { FieldDifferences } from '@/areas/changes/ReviewParts';
import { navigate, route } from '@/lib/state/router';
import { TypeMark } from '@/kit/TypeMark';
import { typeColor } from '@/lib/model/typeColor';
import type { Binding, ChangeSet, Difference, Finding, Operation, Report, Resource } from '@/lib/model/types';
import { kinds, saveText as text, ui } from '@/lib/text/uiText';
import '@/app/save.css';

interface RuleFindings {
  ruleId: string;
  findings: Finding[];
}
interface PublicationCheck {
  revision: number;
  base_version: number;
  headVersion: number;
  digest: string;
  valid: boolean;
  diff: Difference[];
  errors: RuleFindings[];
  warnings: RuleFindings[];
  /** 建议不影响保存，也不用确认。 */
  advisories?: RuleFindings[];
  publishPolicy: 'direct' | 'reviewed';
}

/** 保存前的核对：逐项列出改动，错误阻断，警告确认后可继续。单人直接生效，双人审阅时改为送审。 */
export function SaveDialog({
  draft,
  onClose,
  onDiscard,
}: {
  draft: ChangeSet;
  onClose: () => void;
  onDiscard: () => void;
}) {
  const { profile, token, version, resources, notify, refresh, finishDraft, discardChange } = useWorkspace();
  const loader = useCallback(
    async (signal: AbortSignal) =>
      (
        await request<PublicationCheck>(
          `${prefix(profile)}/changesets/${draft.id}/check`,
          token,
          'POST',
          { revision: draft.revision },
          signal,
        )
      ).data,
    [profile, token, draft.id, draft.revision],
  );
  const load = useLoad(`save:${draft.id}:${draft.revision}:${version}`, loader, true);
  const [tab, setTab] = useState('changes');
  const [opened, setOpened] = useState<string>();
  // 确认只对当前核对结果有效，改动一变就要重新确认。
  const [acceptedDigest, setAcceptedDigest] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState<ApiError>();
  const check = load.data;
  const accepted = !!check && acceptedDigest === check.digest;
  const candidate = project(resources ?? [], draft);
  const documentOf = (rid: string | null) =>
    candidate.find(doc => doc.rid === rid) ?? resources?.find(doc => doc.rid === rid);
  const explicit = new Set(draft.operations.map(operationRid));
  const derived = [...new Set(check?.diff.map(item => item.resourceRid) ?? [])].filter(rid => !explicit.has(rid));
  const findings = (groups: RuleFindings[] | undefined, rid?: string) =>
    (groups ?? []).flatMap(group =>
      group.findings
        .filter(item => rid === undefined || item.resourceRid === rid)
        .map(item => ({ ...item, ruleId: group.ruleId })),
    );
  const stale = !!check && check.base_version !== check.headVersion;
  const touched = new Set([...explicit, ...derived]);
  const errors = stale ? [] : findings(check?.errors);
  // 没改动的定义以前已确认过，它们的警告只计数，不再逐条要求确认。
  const everyWarning = findings(check?.warnings);
  const warnings = everyWarning.filter(item => !item.resourceRid || touched.has(item.resourceRid));
  const settled = everyWarning.length - warnings.length;
  const advisories = stale
    ? []
    : findings(check?.advisories).filter(item => !item.resourceRid || touched.has(item.resourceRid));
  const direct = check?.publishPolicy !== 'reviewed';
  const blocked = !check || load.loading || stale || !check.valid || (warnings.length > 0 && !accepted && direct);

  async function run(action: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', fallback, '—'));
      // 内容在别处变了就重新核对，避免拿旧结果再试。
      load.retry();
      refresh();
    } finally {
      setBusy(false);
    }
  }
  const save = () =>
    run(async () => {
      if (!check) return;
      const base = `${prefix(profile)}/changesets/${draft.id}`;
      if (direct) {
        const commit = (
          await request<{ ontologyVersion: number }>(
            `${base}/publish`,
            token,
            'POST',
            {
              revision: check.revision,
              digest: check.digest,
              acknowledgedWarnings: check.warnings.map(rule => rule.ruleId),
              comment: comment.trim(),
            },
            undefined,
            crypto.randomUUID(),
          )
        ).data;
        // 要索引的挂接保存后马上索引，对象直接可看。索引失败不影响已保存的定义。
        const targets = [
          ...new Set(
            draft.operations.flatMap(op => {
              const doc = op.value as unknown as Binding | undefined;
              return op.op !== 'deleteResource' &&
                doc?.kind === 'binding' &&
                doc.bindingKind === 'object' &&
                doc.enabled &&
                doc.readMode === 'materialized'
                ? [doc.target]
                : [];
            }),
          ),
        ];
        let failed = 0;
        for (const [index, target] of targets.entries()) {
          setProgress(text.indexing(index + 1, targets.length));
          try {
            await request(`${prefix(profile)}/read-models/${encodeURIComponent(target)}/build`, token, 'POST', {});
          } catch {
            failed += 1;
          }
        }
        finishDraft(draft.id);
        notify(
          text.saved(commit.ontologyVersion) +
            (failed ? text.indexFailed(failed) : targets.length ? text.indexed(targets.length) : ''),
        );
        onClose();
        return;
      }
      const report = (
        await request<Report>(`${base}/validate`, token, 'POST', {
          base_version: draft.base_version,
          revision: draft.revision,
        })
      ).data;
      await request(
        `${base}/submit`,
        token,
        'POST',
        { base_version: draft.base_version, revision: draft.revision, digest: report.digest },
        undefined,
        crypto.randomUUID(),
      );
      notify(text.submitted);
      refresh();
      onClose();
      navigate(route(profile, 'reviews', { id: draft.id }));
    }, text.failed);
  const undo = (rid: string) => run(() => discardChange(rid), text.failed);
  const edit = (rid: string, path?: string, message?: string) => {
    onClose();
    navigate(
      editHref({
        profile,
        cs: draft,
        rid,
        doc: documentOf(rid),
        path,
        message,
        published: resources?.find(doc => doc.rid === rid),
      }),
    );
  };
  const name = (rid: string | null) => {
    const doc = documentOf(rid);
    return doc ? resourceLabel(doc) : text.whole;
  };

  const place = (item: Finding) =>
    item.path && item.path !== '/' ? fieldLabel(item.path, documentOf(item.resourceRid)) + '：' : '';

  const row = (rid: string, op?: Operation) => {
    const doc = documentOf(rid) ?? (op?.value as Resource | undefined);
    const rows = readableRows(check?.diff ?? [], rid);
    const problems = stale ? 0 : findings(check?.errors, rid).length,
      notices = findings(check?.warnings, rid).length;
    const expanded = opened === rid;
    return (
      <li key={rid} className={expanded ? 'is-open' : undefined}>
        <div className="save-row">
          <button
            type="button"
            className="save-row-main"
            aria-expanded={expanded}
            onClick={() => setOpened(expanded ? undefined : rid)}
          >
            <span className={`save-op is-${op ? kindOf(op) : 'derived'}`}>
              {op ? text.ops[kindOf(op)] : text.derived}
            </span>
            <TypeMark
              kind={doc?.kind ?? 'objectType'}
              icon={doc?.icon}
              color={doc?.kind === 'objectType' ? typeColor(doc.apiName, candidate) : undefined}
            />
            <strong>{doc ? resourceLabel(doc) : rid.slice(-12)}</strong>
            <span className="save-kind">
              {kinds.find(item => item.id === doc?.kind)?.label ?? text.kinds[doc?.kind ?? ''] ?? ''}
            </span>
            <code>{doc?.apiName}</code>
          </button>
          {problems > 0 && (
            <Tag minimal intent="danger">
              {text.problems(problems)}
            </Tag>
          )}
          {notices > 0 && (
            <Tag minimal intent="warning">
              {text.notices(notices)}
            </Tag>
          )}
          <span className="save-fields">{op && kindOf(op) === 'modified' ? text.fields(rows.length) : ''}</span>
          {op && hasEditor(draft, rid, doc) && (
            <Button
              small
              variant="minimal"
              icon="edit"
              aria-label={text.edit(name(rid))}
              title={text.edit(name(rid))}
              onClick={() => edit(rid)}
            />
          )}
          {op && (
            <Button
              small
              variant="minimal"
              icon="trash"
              disabled={busy}
              aria-label={text.undo(name(rid))}
              title={text.undo(name(rid))}
              onClick={() => void undo(rid)}
            />
          )}
        </div>
        {expanded && (
          <div className="save-detail">
            {[check?.errors, check?.warnings, check?.advisories]
              .flatMap(groups => findings(groups, rid))
              .map((item, index) => (
                <p key={index}>
                  {place(item)}
                  {item.message}
                </p>
              ))}
            {rows.length > 0 ? (
              <FieldDifferences
                rows={rows}
                resource={doc}
                only={op && kindOf(op) === 'added' ? 'after' : op && kindOf(op) === 'deleted' ? 'before' : undefined}
              />
            ) : (
              <p className="muted">{text.noFields}</p>
            )}
          </div>
        )}
      </li>
    );
  };
  const list = (items: (Finding & { ruleId: string })[]) => (
    <ul className="save-findings">
      {items.map((item, index) => (
        <li key={index}>
          <div>
            <strong>{name(item.resourceRid)}</strong>
            <p>
              {place(item)}
              {item.message}
            </p>
            {item.suggestedFix && <small>{item.suggestedFix}</small>}
          </div>
          {item.resourceRid && hasEditor(draft, item.resourceRid, documentOf(item.resourceRid)) && (
            <Button small variant="minimal" onClick={() => edit(item.resourceRid!, item.path, item.message)}>
              {text.locate}
            </Button>
          )}
        </li>
      ))}
    </ul>
  );

  return (
    <Dialog
      isOpen
      className="save-dialog"
      title={direct ? text.title : text.titleReview}
      onClose={() => {
        if (!busy) onClose();
      }}
      canOutsideClickClose={false}
    >
      <DialogBody>
        {error && (
          <ErrorView
            error={error}
            retry={() => {
              setError(undefined);
              load.retry();
            }}
          />
        )}
        {stale && (
          <Callout intent="warning" title={text.staleTitle(check.headVersion)}>
            <p>{text.staleNote}</p>
            <Button
              small
              onClick={() => {
                onClose();
                navigate(route(profile, 'reviews', { id: draft.id, align: '1' }));
              }}
            >
              {text.align}
            </Button>
          </Callout>
        )}
        {load.error && !check ? (
          <ErrorView error={load.error} retry={load.retry} />
        ) : !check ? (
          <Loading />
        ) : (
          <>
            <Tabs id="save-tabs" selectedTabId={tab} onChange={value => setTab(String(value))}>
              <Tab id="changes" title={text.tabChanges(draft.operations.length)} />
              <Tab id="errors" title={text.tabErrors(errors.length)} disabled={!errors.length} />
              <Tab id="warnings" title={text.tabWarnings(warnings.length)} disabled={!warnings.length} />
              <Tab id="advisories" title={text.tabAdvisories(advisories.length)} disabled={!advisories.length} />
            </Tabs>
            <div className="save-panel" aria-busy={load.loading}>
              {tab === 'errors' && errors.length ? (
                list(errors)
              ) : tab === 'warnings' && warnings.length ? (
                list(warnings)
              ) : tab === 'advisories' && advisories.length ? (
                list(advisories)
              ) : draft.operations.length ? (
                <ul className="save-list">
                  {draft.operations.map(op => row(operationRid(op), op))}
                  {derived.map(rid => row(rid))}
                </ul>
              ) : (
                <State title={text.nothing} />
              )}
            </div>
            {direct && !stale && (
              <FormGroup label={text.comment} labelFor="save-comment">
                <InputGroup
                  id="save-comment"
                  maxLength={2000}
                  autoComplete="off"
                  placeholder={text.commentHint}
                  value={comment}
                  onChange={event => setComment(event.target.value)}
                />
              </FormGroup>
            )}
            {direct && !stale && warnings.length > 0 && (
              <Checkbox
                checked={accepted}
                onChange={event => setAcceptedDigest(event.currentTarget.checked ? check.digest : '')}
              >
                {text.accept(warnings.length)}
              </Checkbox>
            )}
            {settled > 0 && <small className="muted">{text.settled(settled)}</small>}
          </>
        )}
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button disabled={busy} onClick={onClose}>
              {ui.cancel}
            </Button>
            <Button intent="primary" loading={busy} disabled={blocked} onClick={() => void save()}>
              {direct ? text.confirm : text.submit}
            </Button>
          </>
        }
      >
        <Button variant="minimal" intent="danger" disabled={busy} onClick={onDiscard}>
          {text.discardAll}
        </Button>
        {errors.length > 0 && <span className="save-blocked">{text.blocked(errors.length)}</span>}
        {busy && progress && (
          <span className="muted" role="status">
            {progress}
          </span>
        )}
      </DialogFooter>
    </Dialog>
  );
}

function kindOf(op: Operation): 'added' | 'modified' | 'deleted' {
  return op.op === 'deleteResource' ? 'deleted' : op.op === 'createResource' ? 'added' : 'modified';
}
