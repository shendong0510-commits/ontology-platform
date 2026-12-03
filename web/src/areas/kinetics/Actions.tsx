import { showTime } from '@/lib/text/time';
import { Button, Callout, FormGroup, Icon, InputGroup, Tab, Tabs, Tag, TextArea, type Intent } from '@blueprintjs/core';
import { useCallback, useMemo, useState } from 'react';
import { ApiError, useLoad } from '@/lib/api/api';
import { BindingStatus } from '@/areas/data/BindingReports';
import { ChangeTable } from './ActionChanges';
import { RelationReads } from './RelationReads';
import { isFunction, objectParameter } from '@/lib/api/functionsApi';
import { ErrorView, Heading, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import {
  createActionsApi,
  createTargets,
  describeOperand,
  generatedTargets,
  isActionType,
  orderedParameters,
  type ActionEvaluation,
  type ActionParameter,
  type ActionRequest,
  type ActionRequestSummary,
  type ActionTypeDefinition,
} from '@/lib/api/actionsApi';
import { ObjectPicker } from '@/kit/ObjectPicker';
import { ValueInput } from '@/kit/ParameterInput';
import { convertValue } from '@/kit/parameterValue';
import { navigate, route, updateParams } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';
import { DeleteButton } from '@/kit/DeleteButton';
import { actionText as text, copy, ui, deleteText } from '@/lib/text/uiText';
import '@/areas/kinetics/actions.css';

/**
 * 操作者先预览并提交行动请求，审阅者批准后可以执行。执行和撤销都留有日志。
 * 选中的行动、预填参数和请求编号保存在 URL 中，刷新后仍能回到同一处。
 */
export function Actions() {
  const { profile, params, refresh, identity } = useWorkspace();
  const tab = params.get('tab') === 'requests' ? 'requests' : 'start';
  if (!identity.operations.some(op => op.startsWith('actions:')))
    return (
      <>
        <Heading title={text.title} />
        <State icon="lock" title={ui.noPermission} description={text.noActionRight} />
      </>
    );
  return (
    <div className="actions-workspace">
      <Heading
        title={text.title}
        actions={
          <Button variant="minimal" icon="refresh" onClick={refresh}>
            {copy.c046}
          </Button>
        }
      />
      <Tabs
        id="actions-tabs"
        selectedTabId={tab}
        onChange={id =>
          updateParams(
            params,
            { tab: id === 'requests' ? 'requests' : undefined, request: undefined },
            profile,
            'actions',
          )
        }
      >
        <Tab id="start" title={text.tabStart} />
        <Tab id="requests" title={text.tabRequests} />
      </Tabs>
      {tab === 'start' ? <StartAction /> : <RequestsView />}
    </div>
  );
}

function StartAction() {
  const { profile, params, resources } = useWorkspace();
  const [query, setQuery] = useState('');
  const actions = (resources ?? []).filter(isActionType);
  const q = query.trim().toLocaleLowerCase();
  const shown = actions.filter(
    action =>
      !q ||
      [action.displayName, action.apiName, action.description].some(value => value?.toLocaleLowerCase().includes(q)),
  );
  const selected = actions.find(action => action.apiName === params.get('action'));
  // 按第一个对象参数的目标类型分组，和对象详情里“对这个对象发起”的找法一致。
  const groups = useMemo(() => {
    const map = new Map<string, ActionTypeDefinition[]>();
    for (const action of shown) {
      const target = action.parameters.find(param => param.dataType.base === 'objectRef')?.dataType.objectType ?? '';
      map.set(target, [...(map.get(target) ?? []), action]);
    }
    return [...map.entries()];
  }, [shown]);
  const typeLabel = (apiName: string) => {
    const type = resources?.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
    return type ? resourceLabel(type) : apiName || '—';
  };
  return (
    <div className="actions-columns">
      <aside className="actions-list" aria-label={text.actionTypes}>
        <div className="actions-list-tools">
          <InputGroup
            leftIcon="search"
            placeholder={text.searchTypes}
            aria-label={text.searchTypes}
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
        </div>
        {!actions.length ? (
          <p className="actions-empty">
            {text.noTypes}
            <br />
            <a href={route(profile, 'catalog', { kind: 'actionType' })}>{text.noTypesNext}</a>
          </p>
        ) : !shown.length ? (
          <p className="actions-empty">{text.noMatch}</p>
        ) : (
          groups.map(([target, items]) => (
            <section key={target}>
              <h3>{typeLabel(target)}</h3>
              <ul>
                {items.map(action => (
                  <li key={action.rid}>
                    <a
                      href={route(profile, 'actions', { action: action.apiName })}
                      aria-current={selected?.rid === action.rid ? 'true' : undefined}
                      className={selected?.rid === action.rid ? 'is-current' : undefined}
                    >
                      <Icon icon="flash" size={12} />
                      <span>{resourceLabel(action)}</span>
                      <code>{action.apiName}</code>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </aside>
      <div className="actions-main">
        {selected ? (
          <ActionForm key={selected.rid + ':' + selected.version} action={selected} />
        ) : (
          <State icon="flash" title={text.pickType} description={text.pickTypeHint} />
        )}
      </div>
    </div>
  );
}

/** 参数输入是字符串草稿；只有预览、校验时才转换成平台类型，失败也不丢用户输入。 */
type Drafts = Record<string, string>;

function initialDrafts(action: ActionTypeDefinition, params: URLSearchParams): Drafts {
  return Object.fromEntries(
    action.parameters.map(param => {
      // 必填又只有一个可选值，直接选上。
      const only =
        param.required && param.validation?.allowedValues?.length === 1 ? param.validation.allowedValues[0] : '';
      return [param.apiName, params.get('p.' + param.apiName) ?? String(only)];
    }),
  );
}

function ActionForm({ action }: { action: ActionTypeDefinition }) {
  const { profile, token, params, resources, identity, notify } = useWorkspace();
  const api = useMemo(() => createActionsApi(profile, token), [profile, token]);
  const [drafts, setDrafts] = useState<Drafts>(() => initialDrafts(action, params));
  const [evaluation, setEvaluation] = useState<{
    result: ActionEvaluation | ActionRequest;
    drafts: string;
    kind: 'validate' | 'preview';
  }>();
  const [error, setError] = useState<ApiError>();
  const [busy, setBusy] = useState<'validate' | 'preview' | 'submit'>();
  const generated = generatedTargets(action);
  const visible = orderedParameters(action).filter(
    param => param.visibility !== 'hidden' && !generated.has(param.apiName),
  );
  const creating = createTargets(action);
  const signature = JSON.stringify(drafts);
  const fresh = evaluation?.drafts === signature;
  const back = params.get('back');
  const canPreview = identity.operations.includes('actions:preview');
  const canSubmit = identity.operations.includes('actions:propose');

  function typed(): Record<string, unknown> {
    const values: Record<string, unknown> = {};
    for (const param of action.parameters) {
      const raw = generated.has(param.apiName) ? '' : (drafts[param.apiName]?.trim() ?? '');
      if (!raw) continue; // 留空交给服务端：可选参数取默认值或 null
      values[param.apiName] = convert(param, raw, resources ?? []);
    }
    return values;
  }

  async function run(kind: 'validate' | 'preview') {
    setBusy(kind);
    setError(undefined);
    try {
      const result =
        kind === 'preview' ? await api.preview(action.apiName, typed()) : await api.validate(action.apiName, typed());
      setEvaluation({ result, drafts: signature, kind });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(undefined);
    }
  }

  async function submit() {
    if (!evaluation || evaluation.kind !== 'preview' || !fresh) return;
    const preview = evaluation.result as ActionRequest;
    setBusy('submit');
    setError(undefined);
    try {
      const submitted = await api.submit(action.apiName, preview.previewId, preview.digest);
      notify(text.submitted);
      navigate(route(profile, 'actions', { tab: 'requests', request: submitted.id }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(undefined);
    }
  }

  const failingParam = error?.details
    .map(detail => String(detail.path ?? ''))
    .map(path => action.parameters.find(param => path.includes(param.apiName))?.apiName)
    .find(Boolean);
  const preview = evaluation?.result;
  return (
    <section className="action-form" aria-label={resourceLabel(action)}>
      <header className="action-form-header">
        <div>
          {back && (
            <a className="action-back" href={back}>
              <Icon icon="arrow-left" size={12} />
              {text.backToObject}
            </a>
          )}
          <h2>
            <Icon icon="flash" size={16} />
            {resourceLabel(action)}
          </h2>
          <div className="action-meta">
            <code>{action.apiName}</code>
            <span>{text.definitionVersion(action.version)}</span>
            <a href={route(profile, 'catalog', { kind: 'actionType', rid: action.rid })}>{copy.c088}</a>
          </div>
          {action.description && <p className="action-description">{action.description}</p>}
        </div>
      </header>

      <form
        className="action-parameters"
        onSubmit={event => {
          event.preventDefault();
          if (canPreview) void run('preview');
        }}
      >
        <h3>{text.parameters}</h3>
        {visible.map(param => (
          <ParameterField
            key={param.apiName}
            param={param}
            creating={creating.has(param.apiName)}
            value={drafts[param.apiName] ?? ''}
            invalid={failingParam === param.apiName}
            onChange={value => setDrafts(previous => ({ ...previous, [param.apiName]: value }))}
          />
        ))}
        {[...generated].map(([name, prefix]) => (
          <p key={name} className="action-generated">
            <Icon icon="key" size={12} />
            {text.generated(action.parameters.find(param => param.apiName === name)?.displayName || name, prefix)}
          </p>
        ))}
        <div className="action-buttons">
          <Button
            type="button"
            disabled={!!busy || !identity.operations.includes('actions:validate')}
            loading={busy === 'validate'}
            onClick={() => void run('validate')}
          >
            {text.validate}
          </Button>
          <Button
            type="submit"
            intent={fresh && evaluation?.kind === 'preview' ? 'none' : 'primary'}
            disabled={!!busy || !canPreview}
            loading={busy === 'preview'}
          >
            {text.preview}
          </Button>
        </div>
      </form>

      {error && <ErrorView error={error} retry={() => void run('preview')} />}

      {preview && (
        <section className={fresh ? 'action-preview' : 'action-preview is-stale'} aria-label={text.previewTitle}>
          <header>
            <h3>{text.previewTitle}</h3>
            {!fresh && (
              <Tag minimal intent="warning">
                {text.previewStale}
              </Tag>
            )}
            <span className="action-preview-meta">{text.definitionVersion(preview.definitionVersion)}</span>
          </header>
          <Evaluation evaluation={preview} action={action} />
          {evaluation.kind === 'preview' && (
            <footer className="action-submit">
              <p>{preview.submittable ? text.submitHint : text.cannotSubmit}</p>
              <Button
                intent="primary"
                icon="send-message"
                disabled={!fresh || !preview.submittable || !canSubmit || !!busy}
                loading={busy === 'submit'}
                onClick={() => void submit()}
              >
                {text.submit}
              </Button>
            </footer>
          )}
        </section>
      )}
    </section>
  );
}

function ParameterField({
  param,
  creating,
  value,
  invalid,
  onChange,
}: {
  param: ActionParameter;
  creating: boolean;
  value: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  const { resources } = useWorkspace();
  const id = 'action-param-' + param.apiName;
  const label = param.displayName || param.apiName;
  const base = param.dataType.base;
  const typeName = text.parameterTypes[base] ?? base;
  const objectType =
    base === 'objectRef'
      ? resources?.find(doc => doc.kind === 'objectType' && doc.apiName === param.dataType.objectType)
      : undefined;
  const helper = [
    creating ? text.createsObject : '',
    param.required ? text.required : text.optional,
    param.dataType.array ? `${typeName}[]` : objectType ? resourceLabel(objectType) : typeName,
    param.defaultValue ? text.defaultValue(JSON.stringify(param.defaultValue.literal)) : '',
    param.description ?? '',
  ]
    .filter(Boolean)
    .join(' · ');
  let control;
  // 新建目标只收新主键：从已有对象里选只会撞上“对象已存在”。
  if (base === 'objectRef' && creating)
    control = (
      <InputGroup
        id={id}
        value={value}
        onChange={event => onChange(event.target.value)}
        autoComplete="off"
        leftIcon="add"
        intent={invalid ? 'danger' : 'none'}
        placeholder={text.newObjectPlaceholder(objectType ? resourceLabel(objectType) : param.dataType.objectType!)}
      />
    );
  else if (base === 'objectRef')
    control = <ObjectPicker id={id} type={param.dataType.objectType!} value={value} onChange={onChange} />;
  else control = <ValueInput id={id} param={param} value={value} invalid={invalid} onChange={onChange} />;
  return (
    <FormGroup
      label={
        <span>
          {label}
          <code className="action-param-api">{param.apiName}</code>
        </span>
      }
      labelFor={id}
      helperText={helper}
      intent={invalid ? 'danger' : 'none'}
    >
      {control}
    </FormGroup>
  );
}

function convert(param: ActionParameter, raw: string, all: Resource[]): unknown {
  const base = param.dataType.base;
  if (base === 'objectRef') {
    const type = all.find(doc => doc.kind === 'objectType' && doc.apiName === param.dataType.objectType);
    const pk = type?.properties?.find(prop => prop.apiName === type.primaryKey);
    const numeric = pk?.dataType.base === 'integer' && /^-?\d+$/.test(raw);
    return { objectType: param.dataType.objectType, primaryKey: numeric ? Number(raw) : raw };
  }
  return convertValue(param, raw);
}

function Evaluation({ evaluation, action }: { evaluation: ActionEvaluation; action?: ActionTypeDefinition }) {
  const { profile, resources } = useWorkspace();
  const snapshot = evaluation.definitionSnapshot ?? undefined;
  const typeOf = (apiName: string) => resources?.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
  // 有快照用快照（提交时的原文），没有再回退到当前定义，最后才是 API 名。
  const typeLabel = (apiName: string) =>
    snapshot?.objectTypes[apiName]?.displayName ?? (typeOf(apiName) ? resourceLabel(typeOf(apiName)!) : apiName);
  const paramLabel = (name: string) =>
    snapshot?.parameters[name] ?? (action?.parameters.find(param => param.apiName === name)?.displayName || name);
  const functionDefinition = resources?.find(
    doc => doc.kind === 'functionSignature' && doc.apiName === evaluation.function?.implementation.apiName,
  );
  const functionLabel = (apiName: string) => (functionDefinition ? resourceLabel(functionDefinition) : apiName);
  const rootType = isFunction(functionDefinition)
    ? objectParameter(functionDefinition)?.dataType.objectType
    : undefined;
  const inputLabel = (prop: string) => {
    const property = typeOf(rootType ?? '')?.properties?.find(item => item.apiName === prop);
    return property ? resourceLabel(property) : prop;
  };
  const conditions = action?.submissionCriteria.all ?? [];
  const creating = createTargets(action);
  return (
    <div className="action-evaluation">
      <section>
        <h4>{text.objects}</h4>
        <ul className="action-objects">
          {evaluation.objects.map(ref => (
            <li key={ref.parameter}>
              <span className="action-param-name">{paramLabel(ref.parameter)}</span>
              {creating.has(ref.parameter) ? (
                <>
                  <span>
                    {typeLabel(ref.objectType)} · {String(ref.primaryKey)}
                  </span>
                  <Tag minimal intent="success">
                    {text.newObject}
                  </Tag>
                </>
              ) : (
                <>
                  <a
                    href={route(profile, 'objects', { type: ref.objectType, pk: String(ref.primaryKey), view: 'full' })}
                  >
                    {typeLabel(ref.objectType)} · {String(ref.primaryKey)}
                  </a>
                  <BindingStatus value={ref.sourceState.state} />
                </>
              )}
              <code title={ref.objectVersion}>
                {text.objectVersion} {ref.objectVersion.slice(0, 8)}
              </code>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h4>
          {text.changes}
          <small>{evaluation.changes.length}</small>
        </h4>
        {evaluation.changes.length ? (
          <ChangeTable changes={evaluation.changes} snapshot={snapshot} />
        ) : (
          <p className="muted">{text.noChanges}</p>
        )}
        {evaluation.skippedRules && evaluation.skippedRules.length > 0 && (
          <ul className="action-skipped">
            {evaluation.skippedRules.map(item => (
              <li key={item.index}>
                {text.skipped(text.ruleKinds[item.kind] ?? item.kind, item.parameters.map(paramLabel).join('、'))}
              </li>
            ))}
          </ul>
        )}
        {evaluation.submissionContext && (
          <p className="action-stamp">{text.stamp(stamp(evaluation.submissionContext.submittedAt))}</p>
        )}
      </section>
      {evaluation.function && (
        <section className="action-function">
          <h4>{text.functionEvidence}</h4>
          <p>
            <Icon icon="function" size={12} />
            <strong title={evaluation.function.implementation.apiName}>
              {functionLabel(evaluation.function.implementation.apiName)}
            </strong>
            <code>
              {evaluation.function.implementation.signatureVersion} /{' '}
              {evaluation.function.implementation.implementationVersion}
            </code>
            {evaluation.function.implementation.trustedImplementation && (
              <code title={evaluation.function.implementation.trustedImplementation.digest}>
                {evaluation.function.implementation.trustedImplementation.id}
              </code>
            )}
            <span>
              {text.functionResult} <strong>{show(evaluation.function.result)}</strong>
            </span>
          </p>
          {Object.keys(evaluation.function.inputs.properties).length > 0 && (
            <p className="action-function-inputs">
              {text.functionInputs}：
              {Object.entries(evaluation.function.inputs.properties)
                .map(([name, value]) => `${inputLabel(name)} ${show(value)}`)
                .join('，')}
            </p>
          )}
          {evaluation.function.relationReads.length > 0 && <RelationReads reads={evaluation.function.relationReads} />}
        </section>
      )}
      <section>
        <h4>
          {text.criteria}
          <small>{evaluation.criteria.length}</small>
        </h4>
        {evaluation.criteria.length ? (
          <ul className="action-criteria">
            {evaluation.criteria.map(criterion => {
              const condition = conditions[criterion.index];
              const described = snapshot?.criteria.find(item => item.index === criterion.index);
              return (
                <li key={criterion.index} className={criterion.passed ? 'passed' : 'failed'}>
                  <Icon icon={criterion.passed ? 'tick-circle' : 'error'} size={14} />
                  <span className="action-criterion-state">{criterion.passed ? text.passed : text.failed}</span>
                  <span>
                    {described
                      ? described.description
                      : condition
                        ? `${operand(condition.left, action, resources)} ${text.operators[condition.op] ?? condition.op} ${operand(condition.right, action, resources)}`
                        : `#${criterion.index + 1}`}
                  </span>
                  {!criterion.passed && (
                    <strong className="action-criterion-reason">
                      {criterion.reason ?? described?.failureMessage ?? condition?.failureMessage}
                    </strong>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="muted">{text.noCriteria}</p>
        )}
      </section>
    </div>
  );
}

function operand(
  value: Parameters<typeof describeOperand>[0],
  action: ActionTypeDefinition | undefined,
  resources: Resource[] | undefined,
) {
  return describeOperand(value, {
    parameter: name => action?.parameters.find(param => param.apiName === name)?.displayName || name,
    property: (param, prop) => {
      const type = action?.parameters.find(item => item.apiName === param)?.dataType.objectType;
      const property = resources
        ?.find(doc => doc.kind === 'objectType' && doc.apiName === type)
        ?.properties?.find(item => item.apiName === prop);
      return text.ofObject(
        action?.parameters.find(item => item.apiName === param)?.displayName || param,
        property ? resourceLabel(property) : prop,
      );
    },
    context: text.operandContext,
  });
}

function stamp(value: string) {
  return showTime(value);
}
function show(value: unknown) {
  return value === null || value === undefined ? '—' : typeof value === 'string' ? value : JSON.stringify(value);
}

const statusIntent: Record<string, Intent> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'danger',
  expired: 'none',
  previewed: 'none',
};
function RequestStatus({ status }: { status: string }) {
  return (
    <Tag minimal intent={statusIntent[status] ?? 'none'}>
      {text.statuses[status] ?? status}
    </Tag>
  );
}

function RequestsView() {
  const { profile, token, params, resources, identity } = useWorkspace();
  const api = useMemo(() => createActionsApi(profile, token), [profile, token]);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [generation, setGeneration] = useState(0);
  const cursor = cursors.at(-1) ?? null;
  const loader = useCallback((signal: AbortSignal) => api.list(cursor, signal), [api, cursor]);
  const load = useLoad(`action-requests:${cursor ?? ''}:${generation}`, loader, true);
  const selected = params.get('request');
  const label = (apiName: string) => {
    const action = resources?.find(doc => doc.kind === 'actionType' && doc.apiName === apiName);
    return action ? resourceLabel(action) : apiName;
  };
  const rows = load.data?.items ?? [];
  return (
    <div className={selected ? 'actions-requests has-detail' : 'actions-requests'}>
      <div className="actions-requests-list">
        {load.error ? (
          <ErrorView error={load.error} retry={load.retry} />
        ) : !load.data ? (
          <Loading />
        ) : !rows.length ? (
          <State icon="inbox" title={text.noRequests} description={text.noRequestsNext} />
        ) : (
          <>
            <table className="data-table action-request-table" aria-label={text.requests}>
              <thead>
                <tr>
                  <th>{text.columns.action}</th>
                  <th>{text.columns.status}</th>
                  <th>{text.columns.proposer}</th>
                  <th>{text.columns.submittedAt}</th>
                  <th>{text.columns.version}</th>
                  <th aria-label={deleteText.action} />
                </tr>
              </thead>
              <tbody>
                {rows.map((row: ActionRequestSummary) => (
                  <tr key={row.id} className={row.id === selected ? 'is-selected' : undefined}>
                    <td>
                      <a href={route(profile, 'actions', { tab: 'requests', request: row.id })}>
                        {row.actionDisplayName ?? label(row.actionType)}
                      </a>
                    </td>
                    <td>
                      <RequestStatus status={row.status} />
                    </td>
                    <td>{row.proposedBy === identity.actorId ? text.you : text.other}</td>
                    <td>{when(row.submittedAt)}</td>
                    <td>
                      <code>{row.definitionVersion}</code>
                    </td>
                    <td className="row-delete">
                      {!['executed', 'undone'].includes(row.status) && (
                        <DeleteButton
                          icon
                          path={'/action-proposals/' + encodeURIComponent(row.id)}
                          name={row.actionDisplayName ?? label(row.actionType)}
                          note={deleteText.request}
                          onDone={() => {
                            setGeneration(n => n + 1);
                            if (row.id === selected) updateParams(params, { request: undefined }, profile, 'actions');
                          }}
                        />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(cursors.length > 1 || load.data.nextCursor) && (
              <footer className="list-footer">
                <span>{load.data.total} 项</span>
                <div>
                  <Button
                    small
                    disabled={cursors.length < 2}
                    onClick={() => setCursors(previous => previous.slice(0, -1))}
                  >
                    {copy.c367}
                  </Button>
                  <Button
                    small
                    disabled={!load.data.nextCursor}
                    onClick={() => setCursors(previous => [...previous, load.data!.nextCursor])}
                  >
                    {copy.c368}
                  </Button>
                </div>
              </footer>
            )}
          </>
        )}
      </div>
      {selected && (
        <RequestDetail
          key={selected}
          id={selected}
          onChanged={() => setGeneration(n => n + 1)}
          onClose={() => updateParams(params, { request: undefined }, profile, 'actions')}
        />
      )}
    </div>
  );
}

function when(value?: string) {
  return value ? showTime(value) : '—';
}

function RequestDetail({ id, onChanged, onClose }: { id: string; onChanged: () => void; onClose: () => void }) {
  const { profile, token, identity, resources, notify } = useWorkspace();
  const api = useMemo(() => createActionsApi(profile, token), [profile, token]);
  const [generation, setGeneration] = useState(0);
  const loader = useCallback((signal: AbortSignal) => api.detail(id, signal), [api, id]);
  const load = useLoad(`action-request:${id}:${generation}`, loader);
  const [comment, setComment] = useState('');
  const [commentError, setCommentError] = useState(false);
  const [busy, setBusy] = useState<'approve' | 'reject' | 'execute' | 'undo'>();
  const [error, setError] = useState<ApiError>();
  // 执行、撤销的幂等键：网络结果未知时保留，重试沿用同一把键；得到明确结果后清除。
  const [pendingKey, setPendingKey] = useState<{ kind: 'execute' | 'undo'; key: string }>();
  const logsLoader = useCallback((signal: AbortSignal) => api.logs(id, signal), [api, id]);
  const logs = useLoad(`action-logs:${id}:${generation}`, logsLoader);
  const item = load.data;
  const action = resources?.find(doc => doc.kind === 'actionType' && doc.apiName === item?.actionType);
  const definition = isActionType(action) ? action : undefined;
  const canReview = identity.operations.includes('actions:approve');
  const own = item?.proposedBy === identity.actorId;

  async function review(decision: 'approve' | 'reject') {
    if (!item) return;
    if (decision === 'reject' && !comment.trim()) {
      setCommentError(true);
      document.getElementById('action-review-comment')?.focus();
      return;
    }
    setBusy(decision);
    setError(undefined);
    try {
      await api.review(id, decision, item.digest, comment.trim());
      notify(text.reviewed(decision));
      setComment('');
      setGeneration(n => n + 1);
      onChanged();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
      setGeneration(n => n + 1);
    } finally {
      setBusy(undefined);
    }
  }

  async function apply(kind: 'execute' | 'undo') {
    if (!item) return;
    const key = pendingKey?.kind === kind ? pendingKey.key : crypto.randomUUID();
    setPendingKey({ kind, key });
    setBusy(kind);
    setError(undefined);
    try {
      await (kind === 'execute' ? api.execute(id, item.digest, key) : api.undo(id, item.digest, key));
      setPendingKey(undefined);
      notify(kind === 'execute' ? text.executed : text.undone);
      onChanged();
    } catch (caught) {
      const failure = caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—');
      if (failure.status !== 0) setPendingKey(undefined); // 有明确答复就不再复用这把键
      setError(failure);
    } finally {
      setBusy(undefined);
      setGeneration(n => n + 1);
    }
  }

  const canExecute = identity.operations.includes('actions:execute') && identity.operations.includes('instances:read');
  const canUndo = identity.operations.includes('actions:undo') && identity.operations.includes('instances:read');
  const retryParams = item
    ? Object.fromEntries(
        Object.entries(item.parameters)
          .filter(([key]) => !generatedTargets(definition).has(key))
          .map(([key, value]) => [
            'p.' + key,
            typeof value === 'object' && value && 'primaryKey' in value
              ? String((value as { primaryKey: unknown }).primaryKey)
              : typeof value === 'string'
                ? value
                : JSON.stringify(value),
          ]),
      )
    : {};
  return (
    <aside className="action-request-detail" aria-label={text.detail}>
      <header>
        <h3>{text.detail}</h3>
        <Button small variant="minimal" icon="cross" aria-label={text.closeDetail} onClick={onClose} />
      </header>
      {load.error ? (
        <ErrorView error={load.error} retry={load.retry} />
      ) : !item ? (
        <Loading />
      ) : (
        <div className="action-request-body">
          <div className="action-request-title">
            <strong>
              {item.definitionSnapshot?.displayName ?? (action ? resourceLabel(action) : item.actionType)}
            </strong>
            <RequestStatus status={item.status} />
          </div>
          {item.definitionSnapshot?.description && (
            <p className="action-request-description">{item.definitionSnapshot.description}</p>
          )}
          <div className="action-meta">
            <span>{text.copyId}</span>
            <code title={item.id}>{item.id?.slice(0, 8)}</code>
            <span>{text.definitionVersion(item.definitionVersion)}</span>
          </div>
          {item.status === 'expired' && (
            <Callout intent="warning" title={text.staleReason}>
              <p>
                {item.staleReason?.message}
                <code className="action-code">{item.staleReason?.code}</code>
              </p>
              <a
                className="bp6-button bp6-small"
                href={route(profile, 'actions', { action: item.actionType, ...retryParams })}
              >
                {text.repreview}
              </a>
            </Callout>
          )}
          <Evaluation evaluation={item} action={definition} />
          <section className="action-timeline">
            <h4>{text.timeline}</h4>
            <dl>
              <dt>{text.previewedAt}</dt>
              <dd>
                {when(item.previewedAt)} · {own ? text.you : text.other}
              </dd>
              {item.submittedAt && (
                <>
                  <dt>{text.submittedAt}</dt>
                  <dd>{when(item.submittedAt)}</dd>
                </>
              )}
              {item.reviewedAt && (
                <>
                  <dt>{text.reviewedAt}</dt>
                  <dd>
                    {when(item.reviewedAt)} ·{' '}
                    {item.status === 'rejected' ? text.decisionRejected : text.decisionApproved}
                    {item.comment ? ` · ${item.comment}` : ''}
                  </dd>
                </>
              )}
              {item.expiredAt && (
                <>
                  <dt>{text.expiredAt}</dt>
                  <dd>{when(item.expiredAt)}</dd>
                </>
              )}
            </dl>
          </section>
          {logs.data && logs.data.items.length > 0 && (
            <section className="action-logs">
              <h4>
                {text.logs}
                <small>{logs.data.items.length}</small>
              </h4>
              <ol>
                {logs.data.items.map(entry => (
                  <li key={entry.id} className={entry.kind === 'undo' ? 'is-undo' : undefined}>
                    <div className="action-log-head">
                      <Tag minimal intent={entry.kind === 'undo' ? 'none' : 'success'}>
                        {entry.kind === 'undo' ? text.logUndo : text.logExecute}
                      </Tag>
                      <span>
                        {when(entry.createdAt)} · {entry.actorId === identity.actorId ? text.you : text.other}
                      </span>
                      <code>{text.batch(entry.batchId)}</code>
                    </div>
                    <ChangeTable changes={entry.changes} undo={entry.kind === 'undo'} />
                  </li>
                ))}
              </ol>
            </section>
          )}
          {item.status === 'pending' && (
            <section className="action-review">
              {!canReview ? (
                <p className="muted">{text.noReviewRight}</p>
              ) : own ? (
                <p className="muted">{text.ownRequest}</p>
              ) : (
                <>
                  <FormGroup
                    label={text.reviewComment}
                    labelFor="action-review-comment"
                    intent={commentError ? 'danger' : 'none'}
                    helperText={commentError ? text.rejectNeedsComment : undefined}
                  >
                    <TextArea
                      id="action-review-comment"
                      fill
                      rows={2}
                      value={comment}
                      placeholder={text.commentPlaceholder}
                      onChange={event => {
                        setComment(event.target.value);
                        setCommentError(false);
                      }}
                    />
                  </FormGroup>
                  <p className="action-approve-note">{text.approveNote}</p>
                  <div className="action-buttons">
                    <Button disabled={!!busy} loading={busy === 'reject'} onClick={() => void review('reject')}>
                      {text.reject}
                    </Button>
                    <Button
                      intent="primary"
                      disabled={!!busy}
                      loading={busy === 'approve'}
                      onClick={() => void review('approve')}
                    >
                      {text.approve}
                    </Button>
                  </div>
                </>
              )}
            </section>
          )}
          {item.status === 'approved' && (
            <section className="action-review">
              {!canExecute ? (
                <p className="muted">{text.noExecuteRight}</p>
              ) : (
                <>
                  <p className="action-approve-note">{text.executeNote}</p>
                  {pendingKey?.kind === 'execute' && (
                    <p className="warning-text action-approve-note">{text.retryPending}</p>
                  )}
                  <div className="action-buttons">
                    <Button
                      intent="primary"
                      icon="play"
                      loading={busy === 'execute'}
                      disabled={!!busy}
                      onClick={() => void apply('execute')}
                    >
                      {text.execute}
                    </Button>
                  </div>
                </>
              )}
            </section>
          )}
          {item.status === 'executed' && (
            <section className="action-review">
              <p className="action-approve-note">{text.undoNote}</p>
              {item.undoEligibility && !item.undoEligibility.allowed && (
                <p className="muted">
                  {text.undoBlocked}：{item.undoEligibility.reason}
                </p>
              )}
              {pendingKey?.kind === 'undo' && <p className="warning-text action-approve-note">{text.retryPending}</p>}
              {canUndo && item.undoEligibility?.allowed && (
                <div className="action-buttons">
                  <Button icon="undo" loading={busy === 'undo'} disabled={!!busy} onClick={() => void apply('undo')}>
                    {text.undo}
                  </Button>
                </div>
              )}
            </section>
          )}
          {error && <ErrorView error={error} retry={() => setGeneration(n => n + 1)} />}
        </div>
      )}
    </aside>
  );
}

/** 对象详情里“可对当前对象发起的行动”。 */
export function ObjectActions({ type, primaryKey }: { type: string; primaryKey: string | number }) {
  const { profile, resources, params } = useWorkspace();
  // 只列出把当前对象当作已有对象来用的行动；“新建这个类型”的行动不属于某个已有对象。
  const targetOf = (action: ActionTypeDefinition) => {
    const creating = createTargets(action);
    return action.parameters.find(
      param =>
        param.dataType.base === 'objectRef' && param.dataType.objectType === type && !creating.has(param.apiName),
    );
  };
  const actions = (resources ?? []).filter(isActionType).filter(action => targetOf(action));
  const back = route(profile, 'objects', Object.fromEntries(params));
  if (!actions.length) return <p className="muted">{text.noActionsForType}</p>;
  return (
    <ul className="object-kinetic-list">
      {actions.map(action => {
        const target = targetOf(action)!;
        return (
          <li key={action.rid}>
            <div>
              <Icon icon="flash" size={12} />
              <strong>{resourceLabel(action)}</strong>
              {action.description && <small>{action.description}</small>}
            </div>
            <a
              className="bp6-button bp6-small"
              href={route(profile, 'actions', {
                action: action.apiName,
                ['p.' + target.apiName]: String(primaryKey),
                back,
              })}
            >
              {text.start}
            </a>
          </li>
        );
      })}
    </ul>
  );
}
