import { showTime } from '@/lib/text/time';
import { DeleteButton } from '@/kit/DeleteButton';
import { editHref, hasEditor, operationRid } from '@/lib/state/editTarget';
import { readableRows } from './reviewDiffModel';
import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  FormGroup,
  HTMLSelect,
  Icon,
  InputGroup,
  Tab,
  Tabs,
  TextArea,
} from '@blueprintjs/core';
import type { ColumnDef } from '@tanstack/react-table';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, listAll, prefix, request, useLoad } from '@/lib/api/api';
import { CopyValue, ErrorView, Heading, Loading, State, Status, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { downloadBlob } from '@/lib/state/downloads';
import { BindingDifference, BindingReport } from '@/areas/data/BindingReports';
import { mutableStates } from '@/lib/model/model';
import { FieldDifferences, LedgerGroup } from './ReviewParts';
import { RestorePreview, type RestorePick } from './HistoryRestore';
import { CleanupSuggestions } from '@/areas/catalog/CleanupSuggestions';
import { ReviewQueue } from './ReviewQueue';
import { RebasePanel } from './RebasePanel';
import { CandidateLink } from './CandidateWorkspace';
import { queueContext, reviewEntryId, reviewGroup, useQueueFocus } from './reviewQueueModel';
import { navigate, route, updateParams } from '@/lib/state/router';
import { readSessions } from '@/lib/state/storage';
import type {
  Binding,
  ChangeSet,
  Difference,
  Diff,
  Finding,
  HistoryRow,
  Operation,
  Proposal,
  Report,
  Resource,
} from '@/lib/model/types';
import { propertyPath } from '@/lib/model/types';
import {
  candidateExportText,
  cleanupText,
  copy,
  errors,
  historyRestoreText,
  reviewText,
  roles,
  saveText,
  sharedPropertyText,
  statuses,
  ui,
} from '@/lib/text/uiText';
import '@/areas/changes/reviews.css';

function date(value: string) {
  return showTime(value);
}
function changeState(cs: ChangeSet, version: number) {
  const stale = reviewGroup(cs.state) === 'pending' && cs.base_version !== version;
  return stale ? 'stale' : cs.state;
}

export function Reviews() {
  const { profile, params, changesets, workError, refresh, version, identity } = useWorkspace();
  const tab = params.get('tab') ?? 'changesets';
  const id = params.get('id');
  const proposalId = params.get('proposal');
  const heading = (
    <Heading
      title={copy.c237}
      layer={copy.c238}
      actions={
        <>
          <ClearClosed />
          <PublishPolicyPicker />
          <Button variant="minimal" icon="refresh" onClick={refresh}>
            {copy.c046}
          </Button>
        </>
      }
    />
  );
  if (!identity.operations.includes('models:read'))
    return (
      <>
        {heading}
        <State title={ui.noPermission} icon="lock" />
      </>
    );
  if (id || proposalId) return <ReviewDetail key={proposalId ?? id} id={id ?? ''} proposalId={proposalId} />;
  return (
    <>
      {heading}
      <Tabs
        id="review-tabs"
        selectedTabId={tab}
        onChange={value => navigate(route(profile, 'reviews', { tab: String(value) }))}
      >
        <Tab id="changesets" title={copy.c101} />
        {tab === 'proposals' && <Tab id="proposals" title={copy.c239} />}
        <Tab id="history" title={copy.c240} />
        <Tab id="cleanup" title={cleanupText.tab} />
      </Tabs>
      {tab === 'history' ? (
        <History />
      ) : tab === 'proposals' ? (
        <Proposals />
      ) : tab === 'cleanup' ? (
        <CleanupSuggestions />
      ) : workError ? (
        <ErrorView error={workError} retry={refresh} />
      ) : !changesets ? (
        <Loading />
      ) : (
        <ReviewQueue<ChangeSet>
          queue="changesets"
          rows={changesets.map(record => ({
            id: record.id,
            state: changeState(record, version),
            updatedAt: record.updatedAt,
            record,
          }))}
          columns={entry => [
            {
              id: 'summary',
              header: copy.c101,
              cell: ({ row }) => (
                <a {...entry(row.original.id)} title={row.original.record.summary}>
                  {row.original.record.summary}
                </a>
              ),
            },
            { id: 'state', header: copy.c080, cell: ({ row }) => <Status value={row.original.state} /> },
            { id: 'operations', header: copy.c246, cell: ({ row }) => row.original.record.operations.length },
            { id: 'base', header: copy.c247, cell: ({ row }) => <code>v{row.original.record.base_version}</code> },
            { id: 'actor', header: copy.c248, cell: ({ row }) => <Actor id={row.original.record.actorId} /> },
            { accessorKey: 'updatedAt', header: copy.c249, cell: ({ row }) => date(row.original.updatedAt) },
            { id: 'actions', header: '', cell: ({ row }) => <ChangeActions record={row.original.record} /> },
          ]}
        />
      )}
    </>
  );
}

/** 没有生效的改动可以删掉；送审中的先撤回。已生效的版本只增不删，从历史恢复。 */
function ChangeActions({ record }: { record: ChangeSet }) {
  const { finishDraft } = useWorkspace();
  if (['merged', 'in_review', 'approved'].includes(record.state)) return null;
  return (
    <DeleteButton
      path={'/changesets/' + record.id}
      name={record.summary}
      note={reviewText.deleteNote(record.summary, record.operations.length)}
      onDone={() => finishDraft(record.id)}
    />
  );
}

/** 把已放弃的记录一次清掉，每批最多 100 份。 */
function ClearClosed() {
  const { profile, token, params, identity, changesets, refresh, notify } = useWorkspace();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const closed = (changesets ?? []).filter(cs => cs.state === 'closed');
  if (params.get('group') !== 'closed' || !closed.length || !identity.operations.includes('work:delete')) return null;
  async function clear() {
    setBusy(true);
    setError(undefined);
    try {
      let removed = 0;
      for (let at = 0; at < closed.length; at += 100) {
        const ids = closed.slice(at, at + 100).map(cs => cs.id);
        const result = (
          await request<{ items: { deleted: boolean }[] }>(
            prefix(profile) + '/changesets/batch-delete',
            token,
            'POST',
            { ids },
            undefined,
            crypto.randomUUID(),
          )
        ).data;
        removed += result.items.filter(item => item.deleted).length;
      }
      setConfirm(false);
      notify(reviewText.cleared(removed));
      refresh();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', reviewText.clearClosed, '—'));
      refresh();
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button small variant="minimal" icon="trash" onClick={() => setConfirm(true)}>
        {reviewText.clearClosed}
      </Button>
      {confirm && (
        <Dialog
          isOpen
          title={reviewText.clearClosed}
          onClose={() => {
            if (!busy) setConfirm(false);
          }}
        >
          <DialogBody>
            <p>{reviewText.clearNote(closed.length)}</p>
            {error && <ErrorView error={error} retry={() => void clear()} />}
          </DialogBody>
          <DialogFooter
            actions={
              <>
                <Button disabled={busy} onClick={() => setConfirm(false)}>
                  {ui.cancel}
                </Button>
                <Button intent="danger" loading={busy} onClick={() => void clear()}>
                  {reviewText.clearConfirm}
                </Button>
              </>
            }
          />
        </Dialog>
      )}
    </>
  );
}

/** 保存方式：单人直接生效，或送审后由另一个身份批准合并。只有操作者能改。 */
function PublishPolicyPicker() {
  const { profile, token, identity, publishPolicy, refresh, notify } = useWorkspace();
  const [busy, setBusy] = useState(false);
  if (!identity.operations.includes('profiles:configure')) return null;
  async function change(next: string) {
    setBusy(true);
    try {
      await request(prefix(profile) + '/settings', token, 'PUT', { publishPolicy: next });
      notify(reviewText.policySaved);
    } catch (caught) {
      notify(caught instanceof ApiError ? caught.message : reviewText.policyFailed);
    } finally {
      setBusy(false);
      refresh();
    }
  }
  return (
    <label className="publish-policy">
      {reviewText.policy}
      <HTMLSelect
        minimal
        disabled={busy}
        value={publishPolicy}
        onChange={event => void change(event.target.value)}
        options={(['direct', 'reviewed'] as const).map(value => ({ value, label: reviewText.policies[value] }))}
      />
    </label>
  );
}

function Proposals() {
  const { profile, token, params, changesets, version } = useWorkspace();
  const loader = useCallback(
    (signal: AbortSignal) => listAll<Proposal>(prefix(profile) + '/proposals', token, signal),
    [profile, token],
  );
  const load = useLoad('proposals', loader);
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  const linkedId = params.get('changeSet');
  const parents = new Map(changesets?.map(cs => [cs.id, cs]));
  const rows = load.data.data
    .filter(proposal => !linkedId || proposal.changeSetId === linkedId)
    .map(record => {
      const parent = parents.get(record.changeSetId);
      const current = parent?.activeProposal === record.id;
      const state =
        current && reviewGroup(record.status) === 'pending' && changeState(parent, version) === 'stale'
          ? 'stale'
          : record.status;
      return { id: record.id, state, updatedAt: current ? parent.updatedAt : record.createdAt, record };
    });
  return (
    <ReviewQueue<Proposal>
      queue="proposals"
      rows={rows}
      columns={entry => [
        {
          id: 'id',
          header: copy.c239,
          cell: ({ row }) => {
            const parent = parents.get(row.original.record.changeSetId);
            return (
              <a {...entry(row.original.id)} title={row.original.id}>
                {parent?.summary ?? row.original.id.slice(0, 8)}
              </a>
            );
          },
        },
        { id: 'status', header: copy.c080, cell: ({ row }) => <Status value={row.original.state} /> },
        { id: 'revision', header: copy.c255, cell: ({ row }) => row.original.record.revision },
        { id: 'created', header: copy.c256, cell: ({ row }) => date(row.original.record.createdAt) },
      ]}
    />
  );
}

type ReviewReport = Report & {
  impactScope?: Partial<{ directResourceRids: string[]; resourceRids: string[]; bindingRids: string[] }>;
};

function ReviewDetail({ id, proposalId }: { id: string; proposalId: string | null }) {
  const {
    profile,
    token,
    version,
    identity,
    params,
    refresh,
    resources,
    notify,
    publishPolicy,
    selectDraft,
    openSave,
  } = useWorkspace();
  const [generation, setGeneration] = useState(0);
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const selectedProposal = proposalId
        ? (
            await request<Proposal>(
              prefix(profile) + '/proposals/' + encodeURIComponent(proposalId),
              token,
              'GET',
              undefined,
              signal,
            )
          ).data
        : undefined;
      const cs = (
        await request<ChangeSet>(
          prefix(profile) + '/changesets/' + encodeURIComponent(selectedProposal?.changeSetId ?? id),
          token,
          'GET',
          undefined,
          signal,
        )
      ).data;
      const results = await Promise.all([
        request<Diff>(prefix(profile) + '/changesets/' + cs.id + '/diff', token, 'GET', undefined, signal),
        (selectedProposal?.validationRun ?? cs.validationRun)
          ? request<ReviewReport>(
              prefix(profile) + '/validations/' + (selectedProposal?.validationRun ?? cs.validationRun),
              token,
              'GET',
              undefined,
              signal,
            )
          : undefined,
        cs.activeProposal
          ? request<Proposal>(prefix(profile) + '/proposals/' + cs.activeProposal, token, 'GET', undefined, signal)
          : undefined,
      ]);
      const archived = selectedProposal && selectedProposal.id !== cs.activeProposal;
      const report = results[1]?.data;
      if (archived && report) {
        const recordedDirect = report.impactScope?.directResourceRids;
        const rids = [...new Set(report.diff.map(item => item.resourceRid))];
        const operations: Operation[] = rids
          .filter(rid => !recordedDirect || recordedDirect.includes(rid))
          .map(rid => {
            const document = report.candidate.find(doc => doc.rid === rid);
            const removed = report.diff.find(
              item => item.resourceRid === rid && item.path === '/' && item.after === null,
            )?.before as Resource | undefined;
            const added = report.diff.some(
              item => item.resourceRid === rid && item.path === '/' && item.before === null,
            );
            return {
              opId: rid,
              op: document ? (added ? 'createResource' : 'replaceResource') : 'deleteResource',
              targetRid: rid,
              value: document ?? removed,
              rationale: '',
              sourceRefs: [],
            };
          });
        return {
          currentState: cs.state,
          cs: {
            ...cs,
            state: selectedProposal.status,
            revision: selectedProposal.revision,
            base_version: report.base_version,
            operations,
            digest: selectedProposal.digest,
            summary: copy.historicalProposal(selectedProposal.id),
          },
          diff: { ...results[0].data, diff: report.diff },
          report,
          proposal: selectedProposal,
        };
      }
      return {
        currentState: cs.state,
        cs,
        diff: results[0].data,
        report,
        proposal: selectedProposal ?? results[2]?.data,
      };
    },
    [profile, token, id, proposalId],
  );
  const load = useLoad('review:' + id + ':' + proposalId + ':' + version + ':' + generation, loader);
  useEffect(() => {
    const alignedRevision = Number(params.get('aligned'));
    if (
      !alignedRevision ||
      !load.data ||
      load.loading ||
      params.get('align') === '1' ||
      load.data.cs.revision < alignedRevision
    )
      return;
    const conditions = document.querySelector<HTMLElement>('.review-conditions');
    const target =
      (load.data.report?.valid
        ? conditions?.querySelector<HTMLElement>('.review-decision .bp6-intent-primary:not([disabled])')
        : null) ?? conditions?.querySelector<HTMLElement>('h2');
    if (target) {
      if (target.tagName === 'H2') target.tabIndex = -1;
      target.focus();
      navigate(route(profile, 'reviews', { ...Object.fromEntries(params), aligned: undefined }), {
        replace: true,
        permitDirty: true,
      });
    }
  }, [load.data, load.loading, params, profile]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [exporting, setExporting] = useState(false);
  const [confirm, setConfirm] = useState<'close' | 'withdraw' | 'remove' | null>(null);
  const dialogTrigger = useRef<HTMLElement | null>(null);
  const [removeId, setRemoveId] = useState('');
  const [comment, setComment] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [acks, setAcks] = useState<string[]>([]);
  const [rejectError, setRejectError] = useState(false);
  const origin = queueContext(params);
  const returnTab =
    origin.tab === 'history' || origin.tab === 'proposals' || origin.tab === 'changesets'
      ? origin.tab
      : proposalId
        ? 'proposals'
        : 'changesets';
  const returnLabel = reviewText.back[returnTab];
  const backToQueue = (status = '') =>
    route(profile, 'reviews', {
      ...origin,
      tab: returnTab,
      group: returnTab === 'history' ? undefined : (origin.group ?? reviewGroup(origin.state ?? status)),
      focus: origin.focus ?? proposalId ?? id,
    });
  if (load.error)
    return (
      <>
        <Heading title={copy.c257} layer={copy.c238} />
        <ErrorView error={load.error} retry={load.retry} />
        <a href={backToQueue()}>{returnLabel}</a>
      </>
    );
  if (!load.data) return <Loading />;
  const { cs, diff, report, proposal, currentState } = load.data;
  // 把这张改动单的候选状态导出成 YAML（清单标明草稿候选、基线与修订），可到另一档案预览导入。
  const canExportCandidate =
    identity.operations.includes('models:export') && identity.operations.includes('models:read');
  async function downloadCandidate() {
    setExporting(true);
    try {
      const exported = (
        await request<{ yaml: string }>(`${prefix(profile)}/exports?changeSet=${encodeURIComponent(cs.id)}`, token)
      ).data;
      downloadBlob(
        new Blob([exported.yaml], { type: 'application/yaml;charset=utf-8' }),
        `ontology-${cs.id.slice(0, 8)}-r${cs.revision}.yaml`,
      );
      notify(candidateExportText.done(cs.revision));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setExporting(false);
    }
  }
  const historical = !!proposalId && proposalId !== cs.activeProposal;
  if (params.get('align') === '1' && !historical)
    return (
      <RebasePanel
        changeSet={cs}
        back={route(profile, 'reviews', { ...Object.fromEntries(params), align: undefined })}
        onComplete={() => {
          refresh();
          setGeneration(value => value + 1);
        }}
      />
    );
  const isAuthor = identity.operations.includes('models:propose');
  const stale = !historical && changeState(cs, version) === 'stale';
  const active = !historical && reviewGroup(cs.state) === 'pending';
  const canEdit = active && isAuthor && !stale && mutableStates.has(cs.state);
  const canValidate = identity.operations.includes('models:validate');
  const canReview =
    active &&
    cs.state === 'in_review' &&
    !stale &&
    identity.actorId !== cs.actorId &&
    identity.operations.includes('models:approve');
  const validationFailure = error?.code === 'VALIDATION_FAILED' && report && !report.valid ? error : undefined;
  const openDialog = (action: NonNullable<typeof confirm> | 'reject', trigger: HTMLElement) => {
    dialogTrigger.current = trigger;
    if (action === 'reject') setRejecting(true);
    else setConfirm(action);
  };
  const dismissDialog = () => {
    if (busy) return;
    const trigger = dialogTrigger.current;
    setConfirm(null);
    setRejecting(false);
    requestAnimationFrame(() => trigger?.focus());
  };
  const warnings = report?.ledger.filter(rule => rule.severity === 'Warning' && rule.status === 'failed') ?? [];
  const acknowledged = warnings.filter(rule => acks.includes(rule.id)).map(rule => rule.id);
  const warningMissing = warnings.some(rule => !acknowledged.includes(rule.id));
  const operations = cs.operations;
  const explicitRids = new Set(operations.map(operationRid));
  const derivedRids = [...new Set(diff.diff.map(item => item.resourceRid))].filter(rid => !explicitRids.has(rid));
  const requestedResource = params.get('resource') ?? '';
  const resourceRid =
    explicitRids.has(requestedResource) || derivedRids.includes(requestedResource)
      ? requestedResource
      : operations[0]
        ? operationRid(operations[0])
        : (derivedRids[0] ?? '');
  const chosen = operations.find(op => operationRid(op) === resourceRid);
  const documentFor = (rid: string) =>
    report?.candidate.find(doc => doc.rid === rid) ??
    operations.find(op => op.value?.rid === rid)?.value ??
    resources?.find(doc => doc.rid === rid);
  const chosenResource = documentFor(resourceRid) as Resource | undefined;
  const visibleRows = (rid: string) => readableRows(diff.diff, rid);
  const run = async (path: string, body: unknown, feedback: string, method = 'POST') => {
    setBusy(true);
    setError(undefined);
    try {
      await request(
        prefix(profile) + path,
        token,
        method,
        body,
        undefined,
        /\/(submit|merge)$/.test(path) ? crypto.randomUUID() : undefined,
      );
      setAcks([]);
      setComment('');
      setRejecting(false);
      setConfirm(null);
      notify(feedback);
      refresh();
      setGeneration(n => n + 1);
    } catch (caught) {
      const problem = caught as ApiError;
      setError(problem);
      if (
        ['VALIDATION_FAILED', 'CHANGESET_STALE', 'APPROVAL_STALE', 'STATE_TRANSITION_INVALID'].includes(problem.code)
      ) {
        setGeneration(n => n + 1);
      }
    } finally {
      setBusy(false);
    }
  };
  const base = { base_version: cs.base_version };
  const editTarget = (rid = resourceRid, path?: string, message?: string) =>
    navigate(
      editHref({
        profile,
        cs,
        rid,
        doc: documentFor(rid) as Resource | undefined,
        path,
        message,
        published: resources?.find(item => item.rid === rid),
      }),
    );
  const canOpen = (rid: string) => hasEditor(cs, rid, documentFor(rid));
  const findingAction = (finding: Finding) => {
    if (!finding.resourceRid) return;
    const target = operations.find(op =>
      [operationRid(op), op.targetRid, op.value?.rid].includes(finding.resourceRid ?? ''),
    );
    const rid = target ? operationRid(target) : finding.resourceRid;
    if (canEdit && canOpen(rid)) return { label: copy.c335, run: () => editTarget(rid, finding.path, finding.message) };
    if (!target) return;
    const path = propertyPath(finding.path, documentFor(rid) as Resource | undefined);
    const field = visibleRows(rid).find(row => row.path === path)?.path;
    return {
      label: field ? copy.c335 : reviewText.openDifference,
      run: () => {
        updateParams(params, { resource: rid, field }, profile, 'reviews');
        requestAnimationFrame(() =>
          document.getElementById(field ? 'field-' + encodeURIComponent(field) : 'review-diff-resource')?.focus(),
        );
      },
    };
  };
  const impact = report?.impactScope;
  const direct = new Set(impact?.directResourceRids);
  const affected = [...new Set([...(impact?.resourceRids ?? []), ...(impact?.bindingRids ?? [])])].filter(
    rid => !direct.has(rid),
  );
  // 单人保存时不走校验、送审、批准，直接打开保存窗口。
  const saveDirectly = publishPolicy === 'direct' && canEdit;
  const primary = !active ? null : saveDirectly ? (
    <Button
      intent="primary"
      onClick={() => {
        selectDraft(cs.id);
        openSave('save');
      }}
    >
      {saveText.save}
    </Button>
  ) : stale ? (
    isAuthor && ['in_review', 'approved', 'stale'].includes(cs.state) ? (
      <Button intent="primary" loading={busy} onClick={event => openDialog('withdraw', event.currentTarget)}>
        {copy.c260}
      </Button>
    ) : isAuthor && canValidate ? (
      <Button intent="primary" onClick={() => updateParams(params, { align: '1' }, profile, 'reviews')}>
        对齐到当前版
      </Button>
    ) : null
  ) : canValidate && ['draft', 'invalid'].includes(cs.state) ? (
    <Button
      intent="primary"
      loading={busy}
      onClick={() => void run('/changesets/' + cs.id + '/validate', { ...base, revision: cs.revision }, copy.c262)}
    >
      {copy.c263}
    </Button>
  ) : isAuthor && cs.state === 'validated' ? (
    <Button
      intent="primary"
      loading={busy}
      onClick={() =>
        void run('/changesets/' + cs.id + '/submit', { ...base, revision: cs.revision, digest: cs.digest }, copy.c264)
      }
    >
      {copy.c265}
    </Button>
  ) : canEdit && chosen && cs.state === 'rejected' && canOpen(resourceRid) ? (
    <Button intent="primary" onClick={() => editTarget()}>
      {copy.c266}
    </Button>
  ) : canReview ? (
    <Button
      intent="primary"
      loading={busy}
      disabled={warningMissing}
      onClick={() =>
        void run(
          '/proposals/' + cs.activeProposal + '/reviews',
          { ...base, digest: cs.digest, decision: 'approve', comment, acknowledgedWarnings: acknowledged },
          copy.c267,
        )
      }
    >
      {copy.c268}
    </Button>
  ) : identity.operations.includes('models:merge') && cs.state === 'approved' ? (
    <Button
      intent="primary"
      loading={busy}
      onClick={() => void run('/proposals/' + cs.activeProposal + '/merge', { ...base, digest: cs.digest }, copy.c269)}
    >
      {copy.c270}
    </Button>
  ) : null;
  return (
    <>
      <div className="breadcrumb">
        <a href={backToQueue(historical ? (proposal?.status ?? cs.state) : changeState(cs, version))}>{returnLabel}</a>
        <code>{cs.id.slice(0, 8)}</code>
      </div>
      <Heading
        title={cs.summary}
        layer={copy.c238}
        status={stale ? 'stale' : historical ? proposal?.status : cs.state}
        actions={
          <>
            {canExportCandidate && !['closed', 'merged'].includes(cs.state) && (
              <Button
                small
                variant="minimal"
                icon="download"
                loading={exporting}
                title={candidateExportText.hint}
                onClick={() => void downloadCandidate()}
              >
                {candidateExportText.button}
              </Button>
            )}
            <Button small variant="minimal" icon="refresh" onClick={refresh}>
              {copy.c046}
            </Button>
          </>
        }
      />
      <div className="review-context">
        {!historical && (
          <CandidateLink
            changeSet={cs}
            type={chosenResource?.kind === 'objectType' ? chosenResource.apiName : undefined}
          />
        )}
        <span>
          {copy.c272}
          <code>v{cs.base_version}</code> {copy.c273}
          <code>v{version}</code>
        </span>
        <span>
          {copy.c274}
          <Actor id={cs.actorId} /> · {date(cs.updatedAt)}
        </span>
        <span>
          {copy.c275}
          {cs.source === 'human' ? copy.c276 : cs.source} {copy.c277}
          {cs.revision}
        </span>
        {!proposalId && (
          <a href={route(profile, 'reviews', { tab: 'proposals', group: reviewGroup(cs.state), changeSet: cs.id })}>
            {reviewText.relatedProposals}
          </a>
        )}
        <details>
          <summary>{copy.c278}</summary>
          <CopyValue value={cs.id} label={copy.c279} />
          {cs.digest && <CopyValue value={cs.digest} label={copy.c280} />}
          {validationFailure && (
            <div className="review-validation-id">
              <span>{reviewText.validationRequest}</span>
              <CopyValue value={validationFailure.requestId} label={reviewText.validationRequest} />
            </div>
          )}
        </details>
      </div>
      {stale && (
        <Callout intent="warning" className="stale-banner" title={copy.c281(cs.base_version, version)}>
          待对齐的草稿不会覆盖当前定义。进入三方比较，保留无冲突修改并选择冲突版本。
        </Callout>
      )}
      {historical && (
        <Callout>
          {copy.c284}
          {statuses[currentState]}。
          <a href={route(profile, 'reviews', { ...origin, tab: returnTab, id: cs.id })}>{copy.c285}</a>
        </Callout>
      )}
      {error && !validationFailure && !confirm && !rejecting && (
        <ErrorView
          error={error}
          retry={() => {
            setError(undefined);
            setGeneration(n => n + 1);
          }}
        />
      )}
      <div className="review-grid">
        <aside className="review-resources">
          <div className="panel-heading">
            <h2>{copy.c286}</h2>
            <span>{operations.length + derivedRids.length}</span>
          </div>
          {operations.map(op => {
            const rid = operationRid(op);
            return (
              <a
                key={op.opId}
                className={`review-resource${rid === resourceRid ? ' selected' : ''}`}
                href={route(profile, 'reviews', { ...Object.fromEntries(params), resource: rid, field: undefined })}
              >
                <span className="operation-label">{operationLabel(op)}</span>
                <strong>
                  {op.value?.displayName ?? resources?.find(doc => doc.rid === rid)?.displayName ?? rid.slice(-12)}
                </strong>
                <code>{op.value?.apiName ?? resources?.find(doc => doc.rid === rid)?.apiName ?? copy.c287}</code>
              </a>
            );
          })}
          {derivedRids.map(rid => {
            const doc = documentFor(rid);
            return (
              <a
                key={rid}
                className={`review-resource${rid === resourceRid ? ' selected' : ''}`}
                href={route(profile, 'reviews', { ...Object.fromEntries(params), resource: rid, field: undefined })}
              >
                <span className="operation-label">{sharedPropertyText.sharedChanges}</span>
                <strong>{doc?.displayName ?? rid.slice(-12)}</strong>
                <code>{doc?.apiName ?? copy.c287}</code>
              </a>
            );
          })}
        </aside>
        <section className="review-diff">
          <div className="panel-heading">
            <h2>{copy.c288}</h2>
            {canEdit && chosen && canOpen(resourceRid) && (
              <Button small variant="minimal" icon="edit" onClick={() => editTarget()}>
                {copy.c289}
              </Button>
            )}
          </div>
          {resourceRid ? (
            <>
              <div className="diff-resource-heading" id="review-diff-resource" tabIndex={-1}>
                <strong>{chosenResource?.displayName ?? copy.c290}</strong>
                <code>{chosenResource?.apiName ?? resourceRid}</code>
              </div>
              {chosenResource?.kind === 'binding' ? (
                <BindingDifference
                  before={bindingBefore(resourceRid, diff.diff, chosenResource as unknown as Binding)}
                  after={
                    (report?.candidate.find(doc => doc.rid === resourceRid) ?? chosenResource) as unknown as Binding
                  }
                  resources={report?.candidate ?? resources ?? []}
                />
              ) : (
                <FieldDifferences
                  rows={visibleRows(resourceRid)}
                  resource={chosenResource}
                  highlighted={params.get('field')}
                />
              )}
              {affected.length > 0 && (
                <details className="review-impact">
                  <summary>{reviewText.affected(affected.length)}</summary>
                  <ul>
                    {affected.map(rid => (
                      <li key={rid}>{documentFor(rid)?.displayName ?? <code>{rid}</code>}</li>
                    ))}
                  </ul>
                </details>
              )}
              <details className="raw-diff">
                <summary>{historical ? copy.historicalDiff : copy.c294}</summary>
                <pre>
                  {JSON.stringify(
                    historical
                      ? {
                          candidate: report?.candidate,
                          diff: diff.diff.filter(item => item.resourceRid === resourceRid),
                        }
                      : { operation: chosen, diff: diff.diff.filter(item => item.resourceRid === resourceRid) },
                    null,
                    2,
                  )}
                </pre>
              </details>
              {canEdit && chosen && (
                <Button
                  small
                  variant="minimal"
                  icon="undo"
                  onClick={event => {
                    setRemoveId(chosen.opId);
                    openDialog('remove', event.currentTarget);
                  }}
                >
                  {copy.c295}
                </Button>
              )}
            </>
          ) : (
            <State title={copy.c296} description={copy.c297} />
          )}
        </section>
        <aside className="review-conditions">
          <div className="panel-heading">
            <h2>{copy.c298}</h2>
          </div>
          <div className="conditions-body">
            {report ? (
              <>
                {report.bindingChecks
                  ?.filter(check => check.bindingRid === resourceRid)
                  .map(check => (
                    <BindingReport
                      compact
                      key={check.bindingRid}
                      check={check}
                      binding={chosenResource as unknown as Binding}
                      target={report.candidate.find(
                        doc => doc.apiName === (chosenResource as unknown as Binding)?.target,
                      )}
                    />
                  ))}
                <LedgerGroup
                  severity="Error"
                  label={copy.c299}
                  ledger={report.ledger}
                  documents={report.candidate}
                  findingAction={findingAction}
                />
                <LedgerGroup
                  severity="Warning"
                  label={copy.c300}
                  ledger={report.ledger}
                  documents={report.candidate}
                  acks={acks}
                  onAck={(key, checked) =>
                    setAcks(values => (checked ? [...values, key] : values.filter(value => value !== key)))
                  }
                  canAcknowledge={canReview}
                />
                <LedgerGroup
                  severity="Advisory"
                  label={copy.c301}
                  ledger={report.ledger}
                  documents={report.candidate}
                />
                <details className="ledger-details">
                  <summary>
                    {copy.c302}
                    {report.ledger.length} {copy.c303}
                  </summary>
                  {report.ledger.map(rule => (
                    <div key={rule.id}>
                      <code>{rule.id}</code>
                      <span>
                        {(
                          {
                            passed: copy.c304,
                            failed: copy.c305,
                            skipped: copy.c306,
                            not_implemented: copy.c307,
                          } as Record<string, string>
                        )[rule.status] ?? rule.status}
                      </span>
                      <small>{rule.reason}</small>
                    </div>
                  ))}
                </details>
              </>
            ) : (
              <p className="muted">{copy.c308}</p>
            )}
            {proposal?.reviews?.length ? (
              <section className="review-records">
                <h2>{copy.c309}</h2>
                {proposal.reviews.map(review => (
                  <div key={review.id}>
                    <Status value={review.decision === 'approve' ? 'approved' : 'rejected'} />
                    <span>
                      {date(review.reviewedAt)} · <Actor id={review.reviewerId} role="reviewer" />
                    </span>
                    <p>{review.comment || copy.c310}</p>
                  </div>
                ))}
              </section>
            ) : null}
            {canReview && (
              <FormGroup
                label={copy.c311}
                labelFor="review-comment"
                intent={rejectError ? 'danger' : 'none'}
                helperText={rejectError ? copy.c312 : undefined}
              >
                <TextArea
                  id="review-comment"
                  rows={3}
                  maxLength={2000}
                  fill
                  value={comment}
                  onChange={event => {
                    setComment(event.target.value);
                    setRejectError(false);
                  }}
                />
              </FormGroup>
            )}
          </div>
          {active && (
            <div className="review-decision">
              {!saveDirectly && <p>{ui.approveNote}</p>}
              {warningMissing && canReview && <p className="warning-text">{copy.c313}</p>}
              {stale && !isAuthor && <p className="muted">{copy.staleReviewHint}</p>}
              {primary}
              {canReview && (
                <Button
                  disabled={busy}
                  onClick={event => {
                    if (!comment.trim()) {
                      setRejectError(true);
                      document.getElementById('review-comment')?.focus();
                    } else openDialog('reject', event.currentTarget);
                  }}
                >
                  {copy.c314}
                </Button>
              )}
              {isAuthor && active && !stale && ['in_review', 'approved'].includes(cs.state) && (
                <Button disabled={busy} onClick={event => openDialog('withdraw', event.currentTarget)}>
                  {copy.c315}
                </Button>
              )}
              {isAuthor && active && (
                <Button variant="minimal" disabled={busy} onClick={event => openDialog('close', event.currentTarget)}>
                  {copy.c316}
                </Button>
              )}
              {!primary && !isAuthor && active && cs.state !== 'in_review' && cs.state !== 'approved' && (
                <p className="muted">{copy.c317}</p>
              )}
              {!primary && isAuthor && ['in_review', 'approved'].includes(cs.state) && !stale && (
                <p className="muted">{copy.c318}</p>
              )}
            </div>
          )}
        </aside>
      </div>
      {confirm && (
        <Dialog
          isOpen
          title={confirm === 'close' ? copy.c316 : confirm === 'withdraw' ? copy.c319 : copy.c320}
          onClose={dismissDialog}
          canEscapeKeyClose={!busy}
          canOutsideClickClose={!busy}
          isCloseButtonShown={false}
        >
          <DialogBody>
            <p>{confirm === 'close' ? copy.c321 : confirm === 'withdraw' ? copy.c322 : copy.c323}</p>
            {error && <DialogActionError error={error} />}
          </DialogBody>
          <DialogFooter
            actions={
              <>
                <Button disabled={busy} onClick={dismissDialog}>
                  {copy.c175}
                </Button>
                <Button
                  intent={confirm === 'close' ? 'danger' : 'primary'}
                  loading={busy}
                  onClick={() => {
                    if (confirm === 'remove')
                      void run(
                        '/changesets/' + cs.id,
                        {
                          ...base,
                          revision: cs.revision,
                          summary: cs.summary,
                          observations: cs.observations,
                          operations: cs.operations.filter(op => op.opId !== removeId),
                        },
                        copy.c327,
                        'PUT',
                      );
                    else
                      void run(
                        '/changesets/' + cs.id + '/' + (confirm === 'close' ? 'close' : 'withdraw'),
                        base,
                        confirm === 'close' ? copy.c328 : copy.c329,
                      );
                  }}
                >
                  {confirm === 'close' ? copy.c316 : confirm === 'withdraw' ? copy.c315 : copy.c330}
                </Button>
              </>
            }
          />
        </Dialog>
      )}
      {rejecting && (
        <Dialog
          isOpen
          title={copy.c332}
          onClose={dismissDialog}
          canEscapeKeyClose={!busy}
          canOutsideClickClose={!busy}
          isCloseButtonShown={false}
        >
          <DialogBody>
            <p>{comment}</p>
            <p className="muted">{copy.c333}</p>
            {error && <DialogActionError error={error} />}
          </DialogBody>
          <DialogFooter
            actions={
              <>
                <Button disabled={busy} onClick={dismissDialog}>
                  {copy.c175}
                </Button>
                <Button
                  intent="primary"
                  loading={busy}
                  disabled={!canReview}
                  onClick={() =>
                    void run(
                      '/proposals/' + cs.activeProposal + '/reviews',
                      { ...base, digest: cs.digest, decision: 'reject', comment, acknowledgedWarnings: [] },
                      copy.c334,
                    )
                  }
                >
                  {copy.c314}
                </Button>
              </>
            }
          />
        </Dialog>
      )}
    </>
  );
}

function DialogActionError({ error }: { error: ApiError }) {
  const forbidden = error.status === 403;
  return (
    <Callout
      role="alert"
      intent={forbidden ? 'warning' : 'danger'}
      title={forbidden ? ui.noPermission : copy.c357}
      className="error-view"
    >
      <p>{errors[error.code] ?? error.message}</p>
      <div className="error-reference">
        <code>{error.code}</code>
        <span>requestId：{error.requestId}</span>
      </div>
    </Callout>
  );
}

function Actor({ id, role }: { id: string; role?: string }) {
  const { profile, identity } = useWorkspace();
  const known = Object.values(readSessions()[profile]?.grants ?? {}).find(grant => grant.actorId === id)?.role;
  const label = roles[role ?? known ?? (identity.actorId === id ? identity.role : '')];
  return (
    <span className="actor-label" title={id}>
      {label && <span>{label} · </span>}
      <code>{id.slice(0, 8)}</code>
    </span>
  );
}

function publication(commit: HistoryRow['commit']) {
  return (commit.publication ?? {}) as { policy?: 'direct' | 'reviewed'; comment?: string };
}

function operationLabel(op: Operation) {
  return op.op.startsWith('create') ? copy.c338 : op.op.startsWith('delete') ? copy.c131 : copy.c339;
}
function History() {
  const { profile, token, params } = useWorkspace();
  const loader = useCallback(
    (signal: AbortSignal) => listAll<HistoryRow>(prefix(profile) + '/history', token, signal),
    [profile, token],
  );
  const load = useLoad('history', loader);
  useQueueFocus(params.get('focus'), !!load.data, 'review-history-commits');
  // 每个资源最多选一个历史版本，预览后生成新的恢复改动单。
  const [picks, setPicks] = useState<RestorePick[]>([]);
  const [previewing, setPreviewing] = useState<RestorePick[] | number | null>(null);
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  const items = load.data.data;
  const commits = [...new Map(items.map(item => [item.commit.ontologyVersion, item.commit])).values()].sort(
    (a, b) => b.ontologyVersion - a.ontologyVersion,
  );
  const mode = params.get('mode') ?? 'commits';
  const selected = items.find(
    item => item.document.rid === params.get('rid') && String(item.version) === params.get('version'),
  );
  // 资源版本很多时按名称、API 名筛选，免得翻页找。
  const historyQuery = (params.get('historyQ') ?? '').trim().toLocaleLowerCase();
  const shownItems = historyQuery
    ? items.filter(item =>
        [item.document.displayName, item.document.apiName].some(value =>
          value?.toLocaleLowerCase().includes(historyQuery),
        ),
      )
    : items;
  const picked = (row: HistoryRow) => picks.some(pick => pick.rid === row.document.rid && pick.version === row.version);
  const togglePick = (row: HistoryRow, checked: boolean) =>
    setPicks(previous =>
      checked
        ? [...previous.filter(pick => pick.rid !== row.document.rid), { rid: row.document.rid, version: row.version }]
        : previous.filter(pick => !(pick.rid === row.document.rid && pick.version === row.version)),
    );
  const columns: ColumnDef<HistoryRow>[] = [
    {
      id: 'pick',
      header: () => <span className="visually-hidden">{historyRestoreText.select}</span>,
      cell: ({ row }) => (
        <Checkbox
          className="history-pick"
          checked={picked(row.original)}
          aria-label={`${historyRestoreText.select}：${row.original.document.displayName} 修订 ${row.original.version}`}
          onChange={event => togglePick(row.original, event.currentTarget.checked)}
        />
      ),
    },
    {
      accessorKey: 'document',
      header: copy.c343,
      cell: ({ row }) => (
        <a
          href={route(profile, 'reviews', {
            tab: 'history',
            mode: 'resources',
            rid: row.original.document.rid,
            version: String(row.original.version),
          })}
        >
          {row.original.document.displayName}
        </a>
      ),
    },
    { id: 'apiName', header: copy.c079, cell: ({ row }) => <code>{row.original.document.apiName}</code> },
    {
      accessorKey: 'version',
      header: copy.c344,
      cell: ({ row }) => <span className="history-number">{historyRestoreText.revision(row.original.version)}</span>,
    },
    {
      id: 'commit',
      header: copy.c048,
      cell: ({ row }) => (
        <span className="history-number">{historyRestoreText.ontology(row.original.commit.ontologyVersion)}</span>
      ),
    },
    { accessorKey: 'deleted', header: copy.c080, cell: ({ row }) => (row.original.deleted ? copy.c345 : copy.c346) },
  ];
  return (
    <>
      <div className="catalog-tools">
        <Button
          id="review-history-commits"
          variant={mode === 'commits' ? 'solid' : 'minimal'}
          onClick={() =>
            updateParams(params, { mode: 'commits', rid: undefined, version: undefined }, profile, 'reviews')
          }
        >
          {copy.c347}
        </Button>
        <Button
          variant={mode === 'resources' ? 'solid' : 'minimal'}
          onClick={() => updateParams(params, { mode: 'resources' }, profile, 'reviews')}
        >
          {copy.c348}
        </Button>
        {mode === 'resources' ? (
          <>
            <InputGroup
              className="history-filter"
              type="search"
              leftIcon="search"
              aria-label={historyRestoreText.filter}
              placeholder={historyRestoreText.filter}
              value={params.get('historyQ') ?? ''}
              onChange={event =>
                updateParams(
                  params,
                  { historyQ: event.target.value || undefined, page: undefined },
                  profile,
                  'reviews',
                  true,
                )
              }
            />
            {picks.length > 0 && (
              <>
                <Button small intent="primary" icon="history" onClick={() => setPreviewing(picks)}>
                  {historyRestoreText.previewSelected(picks.length)}
                </Button>
                <Button
                  small
                  variant="minimal"
                  onClick={() => {
                    setPicks([]);
                    setPreviewing(null);
                  }}
                >
                  {historyRestoreText.clearSelection}
                </Button>
              </>
            )}
          </>
        ) : (
          <>
            <span className="muted">{historyRestoreText.commitsHint}</span>
            <Button
              className="history-choose-revisions"
              small
              icon="history"
              endIcon="arrow-right"
              onClick={() => {
                if (!updateParams(params, { mode: 'resources', id: undefined }, profile, 'reviews')) return;
                requestAnimationFrame(() => document.getElementById('history-pick-hint')?.focus());
              }}
            >
              {historyRestoreText.chooseRevisions}
            </Button>
          </>
        )}
      </div>
      {mode === 'resources' && (
        <p id="history-pick-hint" className="history-pick-hint" tabIndex={-1}>
          <Icon icon="tick-circle" size={14} />
          {historyRestoreText.hint}
          {picks.length > 0 && <strong>{historyRestoreText.picked(picks.length)}</strong>}
        </p>
      )}
      {previewing && (
        <RestorePreview
          key={JSON.stringify(previewing)}
          target={previewing}
          history={items}
          onClose={() => setPreviewing(null)}
        />
      )}
      {mode === 'commits' ? (
        <Table
          data={commits}
          label={copy.c350}
          rowClass={() => 'history-commit-row'}
          columns={[
            {
              accessorKey: 'ontologyVersion',
              header: copy.c048,
              cell: info => (
                <span className="history-number">{historyRestoreText.ontology(Number(info.getValue()))}</span>
              ),
            },
            {
              id: 'summary',
              header: copy.c351,
              cell: ({ row }) => publication(row.original).comment || String(row.original.summary ?? copy.c352),
            },
            {
              id: 'policy',
              header: reviewText.policy,
              cell: ({ row }) => {
                const { policy } = publication(row.original);
                return policy ? reviewText.policies[policy] : '—';
              },
            },
            {
              id: 'author',
              header: copy.c353,
              cell: ({ row }) => (
                <Actor
                  id={String(row.original.mergedBy ?? row.original.actorId ?? '—')}
                  role={row.original.mergedBy ? 'reviewer' : undefined}
                />
              ),
            },
            {
              id: 'resources',
              header: historyRestoreText.changedResources,
              cell: ({ row }) =>
                historyRestoreText.resourceCount(
                  items.filter(item => item.commit.ontologyVersion === row.original.ontologyVersion).length,
                ),
            },
            {
              id: 'actions',
              header: () => <span className="visually-hidden">{historyRestoreText.rowActions}</span>,
              // 行尾操作悬停或聚焦时从右侧滑出；只放已经能执行的操作。
              cell: ({ row }) => (
                <div className="history-row-actions">
                  <a
                    id={reviewEntryId(String(row.original.changeSetId))}
                    className="history-row-action"
                    aria-label={historyRestoreText.viewDiff(row.original.ontologyVersion)}
                    href={route(profile, 'reviews', {
                      tab: 'history',
                      mode: 'commits',
                      id: String(row.original.changeSetId),
                      focus: String(row.original.changeSetId),
                    })}
                  >
                    <Icon icon="comparison" size={12} />
                    {copy.c354}
                  </a>
                  <button
                    type="button"
                    className="history-row-action"
                    aria-label={historyRestoreText.revertLabel(row.original.ontologyVersion)}
                    onClick={() => setPreviewing(row.original.ontologyVersion)}
                  >
                    <Icon icon="undo" size={12} />
                    {historyRestoreText.revert}
                  </button>
                </div>
              ),
            },
          ]}
          empty={<State title={copy.c355} description={copy.c356} />}
        />
      ) : (
        <Table
          data={shownItems}
          columns={columns}
          label={copy.c348}
          page={Number(params.get('page') ?? 0)}
          onPage={page => updateParams(params, { page: String(page) }, profile, 'reviews')}
        />
      )}
      {selected && (
        <section className="history-resource">
          <Heading
            title={selected.document.displayName}
            status={selected.deleted ? undefined : selected.document.status}
          />
          <div className="history-resource-actions">
            <CopyValue value={selected.document.rid} label="rid" />
            <code>{historyRestoreText.pick(selected.version, selected.commit.ontologyVersion)}</code>
            <Button
              small
              icon="history"
              onClick={() => {
                const pick = { rid: selected.document.rid, version: selected.version };
                setPicks([pick]);
                setPreviewing([pick]);
              }}
            >
              {historyRestoreText.restoreThis}
            </Button>
          </div>
          <details>
            <summary>{historyRestoreText.raw}</summary>
            <pre>{JSON.stringify(selected.document, null, 2)}</pre>
          </details>
        </section>
      )}
    </>
  );
}

function bindingBefore(rid: string, differences: Difference[], after: Binding): Binding | undefined {
  const diff = differences.filter(row => row.resourceRid === rid);
  const root = diff.find(row => row.path === '/');
  if (root) return root.before as Binding | undefined;
  const document = structuredClone(after) as unknown as Record<string, unknown>;
  for (const row of diff) {
    const parts = row.path
      .split('/')
      .slice(1)
      .map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'));
    let parent = document;
    for (const part of parts.slice(0, -1)) {
      if (!parent[part] || typeof parent[part] !== 'object') parent[part] = {};
      parent = parent[part] as Record<string, unknown>;
    }
    parent[parts.at(-1)!] = row.before;
  }
  return document as unknown as Binding;
}
