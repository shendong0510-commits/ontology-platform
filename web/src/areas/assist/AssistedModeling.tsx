import { showTime } from '@/lib/text/time';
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
  NumericInput,
  Tab,
  Tabs,
  Tag,
  TextArea,
  type Intent,
} from '@blueprintjs/core';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, listAll, prefix, useLoad } from '@/lib/api/api';
import type { Asset } from '@/lib/model/bindingTypes';
import { ErrorView, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import {
  createAssistApi,
  type InputRef,
  type JobState,
  type ModelJob,
  type ModelOperation,
  type Provider,
  type SourceRef,
  type TaskType,
} from './assistApi';
import { route, updateParams } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';
import { DeleteButton } from '@/kit/DeleteButton';
import { assistText as text, deleteText, ui } from '@/lib/text/uiText';
import '@/areas/assist/assist.css';

/**
 * 模型根据输入提出草稿，用户可以检查每项建议的出处。草稿沿用平台的送审和合并流程。
 */
const blankParameters: Provider['parameters'] = { temperature: null, top_p: null, max_output_tokens: null, seed: null };

export function AssistedModeling() {
  const { identity, params, profile } = useWorkspace();
  const view = params.get('assistView') === 'providers' ? 'providers' : 'jobs';
  const canJobs = ['jobs:manage', 'models:read', 'models:propose', 'models:validate'].every(op =>
    identity.operations.includes(op),
  );
  const canProviders = identity.operations.includes('providers:manage');
  if (!canJobs && !canProviders) return <State icon="lock" title={ui.noPermission} description={text.noPermission} />;
  return (
    <div className="assist">
      <div className="assist-switch" role="tablist" aria-label={text.title}>
        <Tabs
          id="assist-tabs"
          selectedTabId={view}
          onChange={id =>
            updateParams(
              params,
              { assistView: id === 'providers' ? 'providers' : undefined, job: undefined },
              profile,
              'integrations',
            )
          }
        >
          <Tab id="jobs" title={text.jobsTab} disabled={!canJobs} />
          <Tab id="providers" title={text.providersTab} disabled={!canProviders} />
        </Tabs>
        <span className="assist-principle">
          <Icon icon="shield" size={12} />
          {text.principle}
        </span>
      </div>
      {view === 'providers' ? <ProvidersView /> : <JobsView />}
    </div>
  );
}

const taskTypes: TaskType[] = ['draftFromTable', 'extractFromDocument', 'improveMetadata', 'reviewOntology'];

function JobsView() {
  const { profile, token, params } = useWorkspace();
  const api = useMemo(() => createAssistApi(profile, token), [profile, token]);
  const [generation, setGeneration] = useState(0);
  const loader = useCallback((signal: AbortSignal) => api.jobs(null, signal), [api]);
  const list = useLoad(`assist-jobs:${generation}`, loader, true);
  const selected = params.get('job');
  const open = (id: string) => updateParams(params, { job: id }, profile, 'integrations');
  return (
    <div className={selected ? 'assist-columns has-detail' : 'assist-columns'}>
      <div className="assist-main">
        <NewJob
          onCreated={job => {
            setGeneration(n => n + 1);
            open(job.id);
          }}
        />
        <section className="assist-panel">
          <header>
            <h3>{text.jobs}</h3>
            {list.data && <span className="assist-count">{list.data.total}</span>}
            <Button
              small
              variant="minimal"
              icon="refresh"
              onClick={() => setGeneration(n => n + 1)}
              aria-label={text.refresh}
            />
          </header>
          {list.error ? (
            <ErrorView error={list.error} retry={list.retry} />
          ) : !list.data ? (
            <Loading />
          ) : !list.data.items.length ? (
            <p className="assist-empty">{text.noJobs}</p>
          ) : (
            <table className="data-table assist-job-table" aria-label={text.jobs}>
              <thead>
                <tr>
                  <th>{text.columns.task}</th>
                  <th>{text.columns.state}</th>
                  <th>{text.columns.provider}</th>
                  <th>{text.columns.result}</th>
                  <th>{text.columns.createdAt}</th>
                  <th aria-label={deleteText.action} />
                </tr>
              </thead>
              <tbody>
                {list.data.items.map(job => (
                  <tr key={job.id} className={job.id === selected ? 'is-selected' : undefined}>
                    <td>
                      <a
                        href={route(profile, 'integrations', { tab: 'assist', job: job.id })}
                        onClick={event => {
                          if (event.button !== 0 || event.metaKey || event.ctrlKey) return;
                          event.preventDefault();
                          open(job.id);
                        }}
                      >
                        {text.tasks[job.taskType]?.label ?? job.taskType}
                      </a>
                    </td>
                    <td>
                      <JobStateTag state={job.state} />
                    </td>
                    <td>
                      <code>{job.providerId}</code>
                    </td>
                    <td>{resultSummary(job)}</td>
                    <td>{when(job.createdAt)}</td>
                    <td className="row-delete">
                      {['completed', 'failed', 'cancelled'].includes(job.state) && (
                        <DeleteButton
                          icon
                          path={'/model-jobs/' + encodeURIComponent(job.id)}
                          name={text.tasks[job.taskType]?.label ?? job.taskType}
                          note={deleteText.job}
                          onDone={() => {
                            setGeneration(n => n + 1);
                            if (job.id === selected) updateParams(params, { job: undefined }, profile, 'integrations');
                          }}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
      {selected && (
        <JobDetail
          key={selected}
          id={selected}
          onChanged={() => setGeneration(n => n + 1)}
          onClose={() => updateParams(params, { job: undefined }, profile, 'integrations')}
        />
      )}
    </div>
  );
}

function resultSummary(job: ModelJob) {
  if (job.state !== 'completed' || !job.output) return job.state === 'failed' ? (job.error?.code ?? text.failed) : '—';
  const parts = [
    text.operationsCount(job.output.operations.length),
    text.observationsCount(job.output.observations.length),
  ];
  if (job.proposalId) parts.push(text.proposed);
  return parts.join(' · ');
}

const stateIntent: Record<JobState, Intent> = {
  queued: 'none',
  running: 'primary',
  completed: 'success',
  failed: 'danger',
  cancelled: 'none',
};
function JobStateTag({ state }: { state: JobState }) {
  return (
    <Tag minimal intent={stateIntent[state] ?? 'none'}>
      {text.states[state] ?? state}
    </Tag>
  );
}
function when(value?: string) {
  return value ? showTime(value) : '—';
}

function NewJob({ onCreated }: { onCreated: (job: ModelJob) => void }) {
  const { profile, token, resources, params } = useWorkspace();
  const api = useMemo(() => createAssistApi(profile, token), [profile, token]);
  const [open, setOpen] = useState(params.has('task'));
  const [taskType, setTaskType] = useState<TaskType>(() =>
    (taskTypes as string[]).includes(params.get('task') ?? '') ? (params.get('task') as TaskType) : 'improveMetadata',
  );
  const [providerId, setProviderId] = useState('mock');
  const [selected, setSelected] = useState<string[]>(() => (params.get('rids') ?? '').split(',').filter(Boolean));
  const [tables, setTables] = useState<string[]>([]);
  const [sampleLimit, setSampleLimit] = useState(3);
  const [documentText, setDocumentText] = useState('');
  const [question, setQuestion] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [attempt, setAttempt] = useState<{ signature: string; key: string }>();
  const providersLoader = useCallback((signal: AbortSignal) => api.providers(signal), [api]);
  const providers = useLoad('assist-providers', providersLoader);
  const assetsLoader = useCallback(
    (signal: AbortSignal) =>
      open && taskType === 'draftFromTable'
        ? listAll<Asset>(prefix(profile) + '/assets', token, signal).then(result => result.data)
        : Promise.resolve(undefined),
    [open, taskType, profile, token],
  );
  const assets = useLoad(`assist-assets:${open}:${taskType}`, assetsLoader);
  const kindOrder = ['objectType', 'linkType', 'typeGroup'];
  const candidates = (resources ?? [])
    .filter(doc => kindOrder.includes(doc.kind))
    .sort(
      (a, b) =>
        kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) ||
        resourceLabel(a).localeCompare(resourceLabel(b), 'zh-CN'),
    );
  const q = query.trim().toLocaleLowerCase();
  const shown = candidates
    .filter(doc => !q || [doc.displayName, doc.apiName].some(value => value.toLocaleLowerCase().includes(q)))
    .slice(0, 60);
  const needsResources = taskType === 'improveMetadata' || taskType === 'reviewOntology';
  const problem =
    taskType === 'draftFromTable' && !tables.length
      ? text.needTable
      : taskType === 'extractFromDocument' && !documentText.trim()
        ? text.needDocument
        : needsResources && !selected.length
          ? text.needResources
          : undefined;

  function inputRefs(): InputRef[] {
    if (taskType === 'draftFromTable')
      return tables.map((assetId, index) => ({ kind: 'table', sourceId: `table${index + 1}`, assetId, sampleLimit }));
    if (taskType === 'extractFromDocument') return [{ kind: 'document', sourceId: 'doc1', text: documentText }];
    if (taskType === 'reviewOntology' && question.trim())
      return [{ kind: 'question', sourceId: 'question1', text: question.trim() }];
    return [];
  }
  async function submit() {
    if (problem) return;
    const body = { taskType, inputRefs: inputRefs(), selectedResourceRids: selected, providerId };
    const signature = JSON.stringify(body);
    // 同一份输入重试时复用幂等键，避免网络抖动造出第二个任务；输入一改就是新任务。
    const key = attempt?.signature === signature ? attempt.key : crypto.randomUUID();
    setAttempt({ signature, key });
    setBusy(true);
    setError(undefined);
    try {
      const job = await api.create(body, key);
      setAttempt(undefined);
      onCreated(job);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(false);
    }
  }
  const toggle = (list: string[], value: string) =>
    list.includes(value) ? list.filter(item => item !== value) : [...list, value];
  if (!open)
    return (
      <div className="assist-start">
        <Button intent="primary" icon="predictive-analysis" onClick={() => setOpen(true)}>
          {text.newJob}
        </Button>
        <span>{text.newJobHint}</span>
      </div>
    );
  return (
    <section className="assist-panel assist-new" aria-label={text.newJob}>
      <header>
        <h3>{text.newJob}</h3>
        <Button small variant="minimal" icon="cross" aria-label={ui.cancel} onClick={() => setOpen(false)} />
      </header>
      <div className="assist-new-body">
        <div className="assist-task-types" role="radiogroup" aria-label={text.columns.task}>
          {taskTypes.map(type => (
            <label key={type} className={type === taskType ? 'is-current' : undefined}>
              <input type="radio" name="assist-task" checked={type === taskType} onChange={() => setTaskType(type)} />
              <strong>{text.tasks[type].label}</strong>
              <small>{text.tasks[type].hint}</small>
            </label>
          ))}
        </div>
        <div className="assist-inputs">
          {taskType === 'draftFromTable' && (
            <FormGroup label={text.tables} helperText={text.tablesHelp}>
              {assets.error ? (
                <ErrorView error={assets.error} retry={assets.retry} />
              ) : !assets.data ? (
                <Loading />
              ) : (
                <div className="assist-checklist">
                  {assets.data.map(asset => (
                    <Checkbox
                      key={asset.assetId}
                      checked={tables.includes(asset.assetId)}
                      onChange={() => setTables(previous => toggle(previous, asset.assetId))}
                    >
                      {asset.displayName}
                      <code>{asset.assetId}</code>
                      <small>{text.columnCount(asset.columnCount)}</small>
                    </Checkbox>
                  ))}
                </div>
              )}
              <div className="assist-inline">
                <span>{text.sampleLimit}</span>
                <NumericInput
                  min={0}
                  max={5}
                  value={sampleLimit}
                  onValueChange={value => setSampleLimit(Math.max(0, Math.min(5, Number.isFinite(value) ? value : 0)))}
                  buttonPosition="none"
                />
                <small>{text.redacted}</small>
              </div>
            </FormGroup>
          )}
          {taskType === 'extractFromDocument' && (
            <FormGroup
              label={text.document}
              labelFor="assist-document"
              helperText={text.documentHelp(documentText.length)}
            >
              <TextArea
                id="assist-document"
                fill
                rows={6}
                maxLength={64000}
                value={documentText}
                placeholder={text.documentPlaceholder}
                onChange={event => setDocumentText(event.target.value)}
              />
            </FormGroup>
          )}
          <FormGroup
            label={needsResources ? text.resourcesRequired : text.resourcesOptional}
            helperText={text.resourcesHelp(selected.length)}
          >
            <InputGroup
              leftIcon="search"
              small
              placeholder={text.searchResources}
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
            <div className="assist-checklist assist-resources">
              {shown.map(doc => (
                <Checkbox
                  key={doc.rid}
                  checked={selected.includes(doc.rid)}
                  onChange={() => setSelected(previous => toggle(previous, doc.rid))}
                >
                  {resourceLabel(doc)}
                  <code>{doc.apiName}</code>
                  <small>{text.kinds[doc.kind] ?? doc.kind}</small>
                </Checkbox>
              ))}
            </div>
          </FormGroup>
          {taskType === 'reviewOntology' && (
            <FormGroup label={text.question} labelFor="assist-question" helperText={text.questionHelp}>
              <TextArea
                id="assist-question"
                fill
                rows={2}
                maxLength={64000}
                value={question}
                onChange={event => setQuestion(event.target.value)}
              />
            </FormGroup>
          )}
          <div className="assist-submit">
            <FormGroup label={text.provider} inline>
              <HTMLSelect
                value={providerId}
                onChange={event => setProviderId(event.target.value)}
                options={(providers.data?.items ?? [{ id: 'mock' } as Provider]).map(provider => ({
                  value: provider.id,
                  label: provider.id === 'mock' ? `mock · ${text.fixedExamples}` : `${provider.id} · ${provider.model}`,
                }))}
              />
            </FormGroup>
            {problem && <small className="assist-problem">{problem}</small>}
            <Button intent="primary" icon="send-to" loading={busy} disabled={!!problem} onClick={() => void submit()}>
              {text.start}
            </Button>
          </div>
          {error && <ErrorView error={error} retry={() => void submit()} />}
        </div>
      </div>
    </section>
  );
}

function JobDetail({ id, onChanged, onClose }: { id: string; onChanged: () => void; onClose: () => void }) {
  const { profile, token, resources, notify } = useWorkspace();
  const api = useMemo(() => createAssistApi(profile, token), [profile, token]);
  const [generation, setGeneration] = useState(0);
  const loader = useCallback((signal: AbortSignal) => api.job(id, signal), [api, id]);
  const load = useLoad(`assist-job:${id}:${generation}`, loader, true);
  const [busy, setBusy] = useState<'cancel' | 'propose'>();
  const [error, setError] = useState<ApiError>();
  const [proposeKey, setProposeKey] = useState<string>();
  const job = load.data;
  // 排队与运行中自动刷新；到终态就停。
  useEffect(() => {
    if (!job || !['queued', 'running'].includes(job.state)) return;
    const timer = window.setTimeout(() => setGeneration(n => n + 1), 1000);
    return () => window.clearTimeout(timer);
  }, [job]);
  const byRid = useMemo(() => new Map((resources ?? []).map(doc => [doc.rid, doc])), [resources]);

  async function cancel() {
    setBusy('cancel');
    setError(undefined);
    try {
      await api.cancel(id);
      notify(text.cancelled);
      onChanged();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(undefined);
      setGeneration(n => n + 1);
    }
  }
  async function propose() {
    const key = proposeKey ?? crypto.randomUUID();
    setProposeKey(key);
    setBusy('propose');
    setError(undefined);
    try {
      await api.propose(id, key);
      setProposeKey(undefined);
      notify(text.proposedNotice);
      onChanged();
    } catch (caught) {
      const failure = caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—');
      if (failure.status !== 0) setProposeKey(undefined);
      setError(failure);
    } finally {
      setBusy(undefined);
      setGeneration(n => n + 1);
    }
  }

  const evidence = (ref: SourceRef) => {
    if (ref.sourceId.startsWith('resource:')) {
      const doc = byRid.get(ref.sourceId.slice('resource:'.length));
      return doc ? `${text.kinds[doc.kind] ?? doc.kind} · ${resourceLabel(doc)}` : ref.sourceId;
    }
    const line = /^line:(\d+)$/.exec(ref.locator);
    if (line) return `${ref.sourceId} · ${text.lineOf(Number(line[1]))}`;
    return `${ref.sourceId} · ${ref.locator.replace(/^column:/, text.column)}`;
  };
  const failedRules = job?.ruleResults?.filter(rule => rule.status === 'failed') ?? [];
  return (
    <aside className="assist-detail" aria-label={text.detail}>
      <header>
        <h3>{text.detail}</h3>
        <Button small variant="minimal" icon="cross" aria-label={ui.cancel} onClick={onClose} />
      </header>
      {load.error ? (
        <ErrorView error={load.error} retry={load.retry} />
      ) : !job ? (
        <Loading />
      ) : (
        <div className="assist-detail-body">
          <div className="assist-detail-title">
            <strong>{text.tasks[job.taskType]?.label ?? job.taskType}</strong>
            <JobStateTag state={job.state} />
          </div>
          <div className="assist-meta">
            <code>{job.providerId}</code>
            <span>{job.model}</span>
            <span>{job.adapterVersion}</span>
            <span>{when(job.createdAt)}</span>
            {job.durationMs != null && <span>{job.durationMs} ms</span>}
          </div>
          {job.providerKind === 'mock' && (
            <Callout intent="warning" icon="info-sign" className="assist-mock">
              {job.notice ?? text.mockNotice}
            </Callout>
          )}
          <section>
            <h4>{text.inputs}</h4>
            <ul className="assist-inputs-list">
              {job.inputRefs.map(ref => (
                <li key={ref.sourceId}>
                  <Tag minimal>{text.inputKinds[ref.kind] ?? ref.kind}</Tag>
                  <span>
                    {ref.rid && byRid.get(ref.rid) ? resourceLabel(byRid.get(ref.rid)!) : (ref.assetId ?? ref.sourceId)}
                  </span>
                  {ref.hash && <code title={ref.hash}>{ref.hash.slice(0, 8)}</code>}
                </li>
              ))}
            </ul>
          </section>
          {job.warnings.length > 0 && (
            <Callout intent="warning" title={text.warnings}>
              {job.warnings.map((warning, index) => (
                <p key={index}>
                  {warning.message ?? warning.code}
                  {warning.omittedCount ? ` · ${text.omitted(warning.omittedCount)}` : ''}{' '}
                  <a href={route(profile, 'bindings')}>{text.toBindings}</a>
                </p>
              ))}
            </Callout>
          )}
          {job.state === 'failed' && (
            <Callout intent="danger" title={text.failed}>
              <p>{job.error?.message}</p>
              <code>{job.error?.code}</code>
              {job.parseResult?.path && (
                <p className="assist-path">
                  {job.parseResult.ruleId} · {job.parseResult.path}
                </p>
              )}
            </Callout>
          )}
          {job.output && (
            <>
              {job.output.summary && job.output.summary !== job.notice && (
                <p className="assist-summary">{job.output.summary}</p>
              )}
              <section>
                <h4>
                  {text.operations}
                  <small>{job.output.operations.length}</small>
                </h4>
                {job.output.operations.length ? (
                  <ol className="assist-operations">
                    {job.output.operations.map(operation => (
                      <OperationView
                        key={operation.opId}
                        operation={operation}
                        current={operation.targetRid ? byRid.get(operation.targetRid) : undefined}
                        evidence={evidence}
                      />
                    ))}
                  </ol>
                ) : (
                  <p className="muted">{text.noOperations}</p>
                )}
              </section>
              {job.output.observations.length > 0 && (
                <section>
                  <h4>
                    {text.observations}
                    <small>{job.output.observations.length}</small>
                  </h4>
                  <ul className="assist-observations">
                    {job.output.observations.map((observation, index) => (
                      <li key={index}>
                        <Tag minimal intent={observation.severity === 'Warning' ? 'warning' : 'none'}>
                          {observation.severity === 'Warning' ? text.warning : text.advisory}
                        </Tag>
                        <span>{observation.message}</span>
                        <small>
                          {observation.resourceRid && byRid.get(observation.resourceRid)
                            ? resourceLabel(byRid.get(observation.resourceRid)!) + ' · '
                            : ''}
                          {observation.sourceRefs.map(evidence).join('；')}
                        </small>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}
          {job.ruleResults && job.ruleResults.length > 0 && (
            <section>
              <h4>{text.checks}</h4>
              <p className={failedRules.length ? 'assist-checks failed' : 'assist-checks'}>
                <Icon icon={failedRules.length ? 'error' : 'tick-circle'} size={14} />
                {failedRules.length ? text.checksFailed(failedRules.length) : text.checksPassed(job.ruleResults.length)}
              </p>
              {failedRules.map(rule => (
                <div key={rule.id} className="assist-rule">
                  <strong>{rule.description}</strong>
                  <code>{rule.id}</code>
                  {rule.findings.map((finding, index) => (
                    <small key={index}>
                      {finding.message}
                      {finding.path ? ` · ${finding.path}` : ''}
                    </small>
                  ))}
                </div>
              ))}
            </section>
          )}
          <footer className="assist-actions">
            <p>{text.reviewNote}</p>
            <div>
              {['queued', 'running'].includes(job.state) && (
                <Button loading={busy === 'cancel'} disabled={!!busy} onClick={() => void cancel()}>
                  {text.cancel}
                </Button>
              )}
              {job.changeSetId && (
                <a className="bp6-button" href={route(profile, 'reviews', { id: job.changeSetId })}>
                  {job.proposalId ? text.openProposal : text.openDraft}
                </a>
              )}
              {job.state === 'completed' && !job.proposalId && !!job.output?.operations.length && job.changeSetId && (
                <Button
                  intent="primary"
                  icon="send-message"
                  loading={busy === 'propose'}
                  disabled={!!busy}
                  onClick={() => void propose()}
                >
                  {text.propose}
                </Button>
              )}
            </div>
          </footer>
          {error && <ErrorView error={error} retry={() => setGeneration(n => n + 1)} />}
        </div>
      )}
    </aside>
  );
}

function OperationView({
  operation,
  current,
  evidence,
}: {
  operation: ModelOperation;
  current?: Resource;
  evidence: (ref: SourceRef) => string;
}) {
  const value = operation.value;
  const changes = current ? fieldChanges(current, value) : [];
  return (
    <li className="assist-operation">
      <div className="assist-operation-head">
        <Tag minimal intent={operation.op === 'createResource' ? 'success' : 'primary'}>
          {operation.op === 'createResource' ? text.create : text.replace}
        </Tag>
        <span className="assist-kind">{text.kinds[operation.resourceKind] ?? operation.resourceKind}</span>
        <strong>{resourceLabel(value)}</strong>
        <code>{value.apiName}</code>
      </div>
      <p className="assist-rationale">{operation.rationale}</p>
      {operation.op === 'replaceResource' ? (
        changes.length ? (
          <table className="assist-diff">
            <tbody>
              {changes.map(change => (
                <tr key={change.field}>
                  <th>{change.field}</th>
                  <td className="before-value">{change.before || '—'}</td>
                  <td className="value-arrow" aria-hidden="true">
                    →
                  </td>
                  <td className="after-value">{change.after || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted">{text.noFieldChange}</p>
        )
      ) : (
        <p className="assist-created">{createdSummary(value)}</p>
      )}
      <small className="assist-evidence">
        {text.evidence}：{operation.sourceRefs.map(evidence).join('；')}
      </small>
    </li>
  );
}

/** 与当前定义比较元数据字段：显示名、说明、别名，以及属性层的显示名与说明。 */
function fieldChanges(current: Resource, next: Resource) {
  const rows: { field: string; before: string; after: string }[] = [];
  const add = (field: string, before: unknown, after: unknown) => {
    const a = Array.isArray(before) ? before.join('、') : String(before ?? '');
    const b = Array.isArray(after) ? after.join('、') : String(after ?? '');
    if (a !== b) rows.push({ field, before: a, after: b });
  };
  add(text.fields.displayName, current.displayName, next.displayName);
  add(text.fields.description, current.description, next.description);
  add(text.fields.aliases, current.aliases, next.aliases);
  for (const prop of next.properties ?? []) {
    const old = current.properties?.find(item => item.apiName === prop.apiName);
    if (!old) {
      rows.push({ field: `${text.fields.property} ${prop.apiName}`, before: '', after: text.added });
      continue;
    }
    add(`${prop.apiName} · ${text.fields.displayName}`, old.displayName, prop.displayName);
    add(`${prop.apiName} · ${text.fields.description}`, old.description, prop.description);
  }
  return rows;
}
function createdSummary(value: Resource) {
  if (value.kind === 'linkType') return `${value.source ?? '—'} → ${value.target ?? '—'}`;
  if (value.kind === 'objectType') return text.createdObject(value.properties?.length ?? 0, value.primaryKey ?? '—');
  return value.description || '—';
}

function ProvidersView() {
  const { profile, token, notify } = useWorkspace();
  const api = useMemo(() => createAssistApi(profile, token), [profile, token]);
  const [generation, setGeneration] = useState(0);
  const loader = useCallback((signal: AbortSignal) => api.providers(signal), [api]);
  const list = useLoad(`assist-providers:${generation}`, loader, true);
  const [editing, setEditing] = useState<Provider>();
  const blank: Provider = {
    id: '',
    kind: 'httpJson',
    base_url: '',
    model: '',
    api_key_env: '',
    local_secret_ref: null,
    timeoutSeconds: 60,
    parameters: { ...blankParameters },
    adapterVersion: 'http-json-v1',
    secretStatus: 'missing',
  };
  return (
    <div className="assist-columns has-detail">
      <section className="assist-panel">
        <header>
          <h3>{text.providers}</h3>
          <Button small icon="add" onClick={() => setEditing(blank)}>
            {text.newProvider}
          </Button>
        </header>
        <p className="assist-note">{text.providerNote}</p>
        {list.error ? (
          <ErrorView error={list.error} retry={list.retry} />
        ) : !list.data ? (
          <Loading />
        ) : (
          <table className="data-table" aria-label={text.providers}>
            <thead>
              <tr>
                <th>ID</th>
                <th>{text.columns.kind}</th>
                <th>{text.columns.model}</th>
                <th>{text.columns.secret}</th>
                <th>{text.columns.generation}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.items.map(provider => (
                <tr key={provider.id} className={editing?.id === provider.id ? 'is-selected' : undefined}>
                  <td>
                    <a
                      href="#"
                      onClick={event => {
                        event.preventDefault();
                        setEditing(provider);
                      }}
                    >
                      <code>{provider.id}</code>
                    </a>
                  </td>
                  <td>{provider.kind === 'mock' ? text.fixedExamples : 'HTTP JSON'}</td>
                  <td>{provider.model}</td>
                  <td>{text.secretStatus[provider.secretStatus] ?? provider.secretStatus}</td>
                  <td>{provider.generationEnabled ? text.enabled : text.disabledGeneration}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {editing ? (
        <ProviderEditor
          key={editing.id || 'new'}
          initial={editing}
          isNew={!editing.id}
          onSaved={provider => {
            notify(text.saved);
            setEditing(provider);
            setGeneration(n => n + 1);
          }}
          onClose={() => setEditing(undefined)}
          onRemoved={() => {
            setEditing(undefined);
            setGeneration(n => n + 1);
          }}
        />
      ) : (
        <aside className="assist-detail">
          <State icon="settings" title={text.pickProvider} description={text.pickProviderHint} />
        </aside>
      )}
    </div>
  );
}

function ProviderEditor({
  initial,
  isNew,
  onSaved,
  onClose,
  onRemoved,
}: {
  initial: Provider;
  isNew: boolean;
  onSaved: (provider: Provider) => void;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const [removing, setRemoving] = useState(false);
  const { profile, token } = useWorkspace();
  const api = useMemo(() => createAssistApi(profile, token), [profile, token]);
  // 服务端对没设过的参数可能只回空对象；先补齐四个键，输入框才不会显示 undefined。
  const [value, setValue] = useState<Provider>(() => ({
    ...structuredClone(initial),
    parameters: { ...blankParameters, ...(initial.parameters as Partial<Provider['parameters']> | undefined) },
  }));
  const [secretMode, setSecretMode] = useState<'env' | 'file'>(initial.local_secret_ref ? 'file' : 'env');
  const [allowNetwork, setAllowNetwork] = useState(false);
  const [busy, setBusy] = useState<'save' | 'test'>();
  const [error, setError] = useState<ApiError>();
  const [testResult, setTestResult] = useState<string>();
  const builtIn = initial.id === 'mock';
  const patch = (next: Partial<Provider>) => setValue(previous => ({ ...previous, ...next }));
  const param = (key: keyof Provider['parameters'], raw: string) =>
    patch({ parameters: { ...value.parameters, [key]: raw === '' ? null : Number(raw) } });
  async function save() {
    setBusy('save');
    setError(undefined);
    const body = {
      ...value,
      adapterVersion: value.kind === 'mock' ? 'mock-v1' : 'http-json-v1',
      api_key_env: secretMode === 'env' ? value.api_key_env || null : null,
      local_secret_ref: secretMode === 'file' ? value.local_secret_ref || null : null,
      parameters: Object.fromEntries(Object.entries(value.parameters).filter(([, item]) => item != null)),
    } as Partial<Provider> & { id: string };
    delete (body as Partial<Provider>).secretStatus;
    delete (body as Partial<Provider>).generationEnabled;
    delete (body as Partial<Provider>).notice;
    if (body.api_key_env === '***') delete body.api_key_env;
    if (body.local_secret_ref === '***') delete body.local_secret_ref;
    try {
      const saved = await api.saveProvider(body);
      onSaved(saved);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(undefined);
    }
  }
  async function test() {
    setBusy('test');
    setError(undefined);
    setTestResult(undefined);
    try {
      const result = await api.testProvider(value.id, value.kind === 'httpJson' && allowNetwork);
      setTestResult(JSON.stringify(result));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(undefined);
    }
  }
  return (
    <aside className="assist-detail assist-provider" aria-label={text.providerEditor}>
      <header>
        <h3>{isNew ? text.newProvider : value.id}</h3>
        <Button small variant="minimal" icon="cross" aria-label={ui.cancel} onClick={onClose} />
      </header>
      <div className="assist-detail-body">
        {builtIn ? (
          <Callout icon="lock">{text.builtIn}</Callout>
        ) : (
          <>
            <FormGroup label="ID" helperText={isNew ? text.idHelp : text.idLocked}>
              <InputGroup value={value.id} readOnly={!isNew} onChange={event => patch({ id: event.target.value })} />
            </FormGroup>
            <FormGroup label={text.columns.kind}>
              <HTMLSelect
                value={value.kind}
                onChange={event => patch({ kind: event.target.value as Provider['kind'] })}
                options={[
                  { value: 'httpJson', label: 'HTTP JSON' },
                  { value: 'mock', label: text.fixedExamples },
                ]}
              />
            </FormGroup>
            <FormGroup label={text.columns.model}>
              <InputGroup
                value={value.model}
                maxLength={150}
                onChange={event => patch({ model: event.target.value })}
              />
            </FormGroup>
            {value.kind === 'httpJson' && (
              <>
                <FormGroup label={text.endpoint} helperText={text.endpointHelp}>
                  <InputGroup
                    value={value.base_url ?? ''}
                    placeholder="https://…"
                    onChange={event => patch({ base_url: event.target.value })}
                  />
                </FormGroup>
                <FormGroup label={text.secretSource} helperText={text.secretHelp}>
                  <HTMLSelect
                    value={secretMode}
                    onChange={event => setSecretMode(event.target.value as 'env' | 'file')}
                    options={[
                      { value: 'env', label: text.secretEnv },
                      { value: 'file', label: text.secretFile },
                    ]}
                  />
                  {secretMode === 'env' ? (
                    <InputGroup
                      value={value.api_key_env ?? ''}
                      placeholder="MY_MODEL_KEY"
                      onChange={event => patch({ api_key_env: event.target.value })}
                    />
                  ) : (
                    <InputGroup
                      value={value.local_secret_ref ?? ''}
                      placeholder="credentials.json#key"
                      onChange={event => patch({ local_secret_ref: event.target.value })}
                    />
                  )}
                </FormGroup>
              </>
            )}
            <div className="form-pair">
              <FormGroup label={text.timeout}>
                <InputGroup
                  value={String(value.timeoutSeconds)}
                  onChange={event => patch({ timeoutSeconds: Number(event.target.value) || 60 })}
                />
              </FormGroup>
              <FormGroup label="temperature">
                <InputGroup
                  value={value.parameters.temperature == null ? '' : String(value.parameters.temperature)}
                  onChange={event => param('temperature', event.target.value)}
                />
              </FormGroup>
            </div>
            <div className="form-pair">
              <FormGroup label="top_p">
                <InputGroup
                  value={value.parameters.top_p == null ? '' : String(value.parameters.top_p)}
                  onChange={event => param('top_p', event.target.value)}
                />
              </FormGroup>
              <FormGroup label="max_output_tokens">
                <InputGroup
                  value={value.parameters.max_output_tokens == null ? '' : String(value.parameters.max_output_tokens)}
                  onChange={event => param('max_output_tokens', event.target.value)}
                />
              </FormGroup>
            </div>
            <p className="assist-note">{text.saveNote}</p>
            <div className="assist-provider-actions">
              <Button
                intent="primary"
                loading={busy === 'save'}
                disabled={!!busy || !value.id || !value.model}
                onClick={() => void save()}
              >
                {text.save}
              </Button>
            </div>
          </>
        )}
        {!isNew && (
          <section className="assist-test">
            <h4>{text.test}</h4>
            {value.kind === 'httpJson' && (
              <Checkbox checked={allowNetwork} onChange={event => setAllowNetwork(event.currentTarget.checked)}>
                {text.allowNetwork}
              </Checkbox>
            )}
            <Button
              loading={busy === 'test'}
              disabled={!!busy || (value.kind === 'httpJson' && !allowNetwork)}
              onClick={() => void test()}
            >
              {text.runTest}
            </Button>
            {testResult && (
              <p className="assist-test-result">
                <Icon icon="tick-circle" size={14} />
                {text.testOk}
                <code>{testResult}</code>
              </p>
            )}
            <small>{text.testNote}</small>
          </section>
        )}
        {error && <ErrorView error={error} retry={() => setError(undefined)} />}
        {!builtIn && !isNew && (
          <div className="assist-remove">
            <Button variant="minimal" intent="danger" icon="trash" onClick={() => setRemoving(true)}>
              {text.remove}
            </Button>
          </div>
        )}
      </div>
      {removing && (
        <RemoveProvider
          id={value.id}
          onCancel={() => setRemoving(false)}
          onRemoved={() => {
            setRemoving(false);
            onRemoved();
          }}
        />
      )}
    </aside>
  );
}

/** 移除确认：先读引用影响；有进行中任务或内置时不可确认；确认时带上刚读到的配置版本，防止误删已被改过的配置。 */
function RemoveProvider({ id, onCancel, onRemoved }: { id: string; onCancel: () => void; onRemoved: () => void }) {
  const { profile, token, notify } = useWorkspace();
  const api = useMemo(() => createAssistApi(profile, token), [profile, token]);
  const loader = useCallback((signal: AbortSignal) => api.removalImpact(id, signal), [api, id]);
  const [generation, setGeneration] = useState(0);
  const impact = useLoad(`removal-impact:${id}:${generation}`, loader);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  async function remove() {
    if (!impact.data) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.removeProvider(id, impact.data.configVersion);
      notify(text.removed(id));
      onRemoved();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
      setGeneration(n => n + 1);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      isOpen
      title={text.removeTitle(id)}
      onClose={onCancel}
      canEscapeKeyClose={!busy}
      canOutsideClickClose={!busy}
    >
      <DialogBody>
        {impact.error ? (
          <ErrorView error={impact.error} retry={impact.retry} />
        ) : !impact.data ? (
          <Loading />
        ) : (
          <>
            <p>{text.removeExplain(impact.data.historicalJobCount)}</p>
            <dl className="assist-impact">
              <dt>{text.referencedJobs}</dt>
              <dd>{impact.data.referencedJobCount}</dd>
              <dt>{text.activeJobs}</dt>
              <dd>{impact.data.activeJobCount}</dd>
            </dl>
            {!impact.data.canRemove && (
              <Callout intent="warning">{impact.data.blockedReason ?? text.cannotRemove}</Callout>
            )}
          </>
        )}
        {error && <ErrorView error={error} retry={() => void remove()} />}
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button disabled={busy} onClick={onCancel}>
              {ui.cancel}
            </Button>
            <Button intent="danger" loading={busy} disabled={!impact.data?.canRemove} onClick={() => void remove()}>
              {text.confirmRemove}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
