import { Button, Icon, Spinner } from '@blueprintjs/core';
import { forwardRef, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { CopyValue } from '@/kit/components';
import { useLoad } from '@/lib/api/api';
import type { AgentEvidence } from '@/lib/api/agentChatApi';
import { loadAgentTrace } from '@/lib/api/agentTraceApi';
import { useWorkspace } from '@/lib/state/context';
import { agentText } from '@/lib/text/agentText';
import type { Turn } from './conversation';
import { buildReplay, callOf, citedFrom, type Replay, type ReplayRow } from './replayModel';

const text = agentText.replay;

interface ReplayProps {
  turn: Turn;
  number: number;
  /** 要定位的调用编号。从引用 c4/0 进来时是 c4。 */
  call?: string;
  onEvidence: (refs: string[]) => void;
  onClose: () => void;
}

/**
 * 右侧回放：按时间线列出这一轮的模型请求、工具调用和平台处理。
 * 只显示运行元数据；问题、参数和返回行仍以回答和凭证为准。
 */
export const ReplayPanel = forwardRef<HTMLElement, ReplayProps>(function ReplayPanel(
  { turn, number, call, onEvidence, onClose },
  ref,
) {
  const { profile, token } = useWorkspace();
  const receiptId = turn.reply?.receiptId ?? '';
  const loader = useCallback(
    (signal: AbortSignal) => loadAgentTrace(profile, token, receiptId, signal),
    [profile, token, receiptId],
  );
  const load = useLoad(`agent-trace:${profile}:${receiptId}`, loader);
  const replay = useMemo(() => (load.data ? buildReplay(load.data.spans) : undefined), [load.data]);
  const target = replay?.rows.find(row => !!call && row.callId === call && row.kind !== 'model');
  // 手动展开或收起以手动为准；从另一个引用号进来时，改为展开它对应的调用。
  const [choice, setChoice] = useState<{ call?: string; id?: string }>({});
  const expanded = choice.call === call ? choice.id : target?.id;

  useEffect(() => {
    if (target) document.getElementById(`replay-row-${target.id}`)?.scrollIntoView({ block: 'nearest' });
  }, [target]);

  return (
    <aside
      ref={ref}
      id="assistant-evidence"
      className="assistant-evidence assistant-replay"
      aria-labelledby="assistant-replay-title"
      tabIndex={-1}
      onKeyDown={event => {
        if (event.key === 'Escape') onClose();
      }}
    >
      <header className="evidence-heading">
        <div>
          <h2 id="assistant-replay-title">{text.title}</h2>
          <small>{text.of(number)}</small>
        </div>
        <Button variant="minimal" icon="cross" aria-label={text.close} onClick={onClose} />
      </header>
      <p className="evidence-question">{turn.question}</p>
      {load.error ? (
        <div className="replay-message" role="alert">
          {load.error.code === 'TRACE_UNAVAILABLE' ? (
            <p>{text.unavailable}</p>
          ) : load.error.code === 'TRACE_NOT_FOUND' ? (
            <p>{text.notFound}</p>
          ) : (
            <>
              <p>
                <strong>{text.failed}</strong> {load.error.message}
              </p>
              <small>
                <code>{load.error.code}</code> {agentText.requestId(load.error.requestId)}
              </small>
              <Button small icon="refresh" onClick={load.retry}>
                {text.retry}
              </Button>
            </>
          )}
        </div>
      ) : !replay ? (
        <p className="replay-message" role="status">
          <Spinner size={14} />
          {text.loading}
        </p>
      ) : (
        <div className="replay-body">
          <Summary replay={replay} />
          {replay.rows.length ? (
            <ol className="replay-rows" aria-label={text.timeline}>
              {replay.rows.map(row => (
                <Row
                  key={row.id}
                  row={row}
                  total={replay.total}
                  open={expanded === row.id}
                  target={row === target}
                  evidence={turn.reply?.evidence ?? []}
                  onToggle={() => setChoice({ call, id: expanded === row.id ? undefined : row.id })}
                  onEvidence={onEvidence}
                />
              ))}
            </ol>
          ) : (
            <p className="replay-message">{text.empty}</p>
          )}
          {load.data && (
            <p className="replay-trace">
              <span>{text.trace}</span>
              <CopyValue value={load.data.traceId} label={text.trace} />
            </p>
          )}
        </div>
      )}
    </aside>
  );
});

function Summary({ replay }: { replay: Replay }) {
  const counts = [
    `${text.models} ${text.times(replay.models)}`,
    `${text.tools} ${text.times(replay.tools)}`,
    ...(replay.reads ? [`${text.reads} ${text.times(replay.reads)}`] : []),
  ];
  return (
    <dl className="replay-summary">
      <div>
        <dt>{text.total}</dt>
        <dd>{text.duration(replay.total)}</dd>
      </div>
      {replay.agent !== undefined && (
        <div>
          <dt>{text.agent}</dt>
          <dd>{text.duration(replay.agent)}</dd>
        </div>
      )}
      <div>
        <dt>{text.tokens}</dt>
        <dd>
          {replay.inputTokens.toLocaleString()} / {replay.outputTokens.toLocaleString()}
        </dd>
      </div>
      {replay.result && (
        <div>
          <dt>{text.result}</dt>
          <dd>{text.outcome[replay.result] ?? replay.result}</dd>
        </div>
      )}
      <p className="replay-counts">{counts.join(' · ')}</p>
    </dl>
  );
}

/** 业务函数的工具名是 fn_<函数名>：优先用这次调用返回行的标题，即函数的显示名。 */
function toolName(row: ReplayRow, evidence: AgentEvidence[]) {
  if (!row.name.startsWith('fn_')) return text.tool[row.name] ?? row.name;
  const title = row.callId ? evidence.find(item => callOf(item.ref) === row.callId)?.title : undefined;
  return title ?? text.function(row.name.slice(3));
}

function label(row: ReplayRow, evidence: AgentEvidence[]) {
  if (row.kind === 'model') return `${text.kind.model} · ${row.name}`;
  if (row.kind === 'read') return `${text.kind.read} · ${toolName(row, evidence)}`;
  if (row.kind === 'submit') {
    const result = row.attributes['ontology.verification.result'];
    return typeof result === 'string' ? `${text.kind.submit} · ${text.outcome[result] ?? result}` : text.kind.submit;
  }
  return row.kind === 'tool' ? toolName(row, evidence) : row.name;
}

const share = (value: number, total: number) => `${total > 0 ? (value / total) * 100 : 0}%`;

function Row({
  row,
  total,
  open,
  target,
  evidence,
  onToggle,
  onEvidence,
}: {
  row: ReplayRow;
  total: number;
  open: boolean;
  target: boolean;
  evidence: AgentEvidence[];
  onToggle: () => void;
  onEvidence: (refs: string[]) => void;
}) {
  const rejected = row.kind === 'submit' && row.attributes['ontology.verification.result'] === 'rejected';
  const failed = row.status === 'error' || row.platform?.status === 'error';
  const classes = [
    'replay-row',
    `is-${row.kind}`,
    rejected ? 'is-rejected' : '',
    failed ? 'is-error' : '',
    target ? 'is-target' : '',
  ].filter(Boolean);
  return (
    <li id={`replay-row-${row.id}`} className={classes.join(' ')}>
      <button type="button" className="replay-row-head" aria-expanded={open} onClick={onToggle}>
        <span className="replay-row-label">
          {row.callId && <code>{row.callId}</code>}
          <span>{label(row, evidence)}</span>
          {failed && <Icon className="replay-error" icon="error" size={12} />}
        </span>
        <span className="replay-row-time">{text.duration(row.duration)}</span>
        <span className="replay-track" aria-hidden="true">
          <span className="replay-bar" style={{ left: share(row.start, total), width: share(row.duration, total) }} />
          {row.platform && (
            <span
              className="replay-bar is-platform"
              style={{ left: share(row.platform.start, total), width: share(row.platform.duration, total) }}
            />
          )}
        </span>
      </button>
      {open && <Details row={row} evidence={evidence} onEvidence={onEvidence} />}
    </li>
  );
}

function Details({
  row,
  evidence,
  onEvidence,
}: {
  row: ReplayRow;
  evidence: AgentEvidence[];
  onEvidence: (refs: string[]) => void;
}) {
  const a = row.attributes;
  const field = text.field;
  const items: [string, ReactNode][] = [];
  const add = (name: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== '') items.push([name, String(value)]);
  };
  if (row.kind === 'model') {
    add(field.requestModel, a['gen_ai.request.model']);
    add(field.responseModel, a['gen_ai.response.model']);
    add(field.input, a['gen_ai.usage.input_tokens']);
    if (Number(a['gen_ai.usage.cache_read.input_tokens']) > 0)
      add(field.cacheRead, a['gen_ai.usage.cache_read.input_tokens']);
    add(field.output, a['gen_ai.usage.output_tokens']);
  } else if (row.kind === 'submit') {
    const reasons = a['ontology.verification.reasonCodes'];
    if (Array.isArray(reasons) && reasons.length)
      items.push([field.reasons, reasons.map(code => text.reasons[code] ?? code).join('；')]);
  } else {
    if (row.kind !== 'other') items.push([field.tool, <code key="tool">{row.name}</code>]);
    add(field.rows, a['ontology.rowCount']);
    if (row.platform) add(field.platform, text.duration(row.platform.duration));
    const requestId = a['ontology.requestId'];
    if (typeof requestId === 'string')
      items.push([field.requestId, <CopyValue key="request" value={requestId} label={field.requestId} />]);
    add(field.version, a['ontology.ontologyVersion']);
    const scope = a['ontology.scopeFingerprint'];
    if (typeof scope === 'string')
      items.push([
        field.scope,
        <code key="scope" title={scope}>
          {scope.slice(0, 12)}
        </code>,
      ]);
  }
  const error = row.errorCode ?? row.platform?.errorCode;
  if (error) items.push([field.error, <code key="error">{error}</code>]);
  const cited = citedFrom(evidence, row.kind === 'model' ? undefined : row.callId);
  return (
    <div className="replay-details">
      {items.length > 0 && (
        <dl>
          {items.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {cited.length > 0 && (
        <p className="replay-cited">
          <span>{field.cited}</span>
          {cited.map(ref => (
            <code key={ref}>{ref}</code>
          ))}
          <Button small variant="minimal" icon="document" onClick={() => onEvidence(cited)}>
            {text.showEvidence}
          </Button>
        </p>
      )}
    </div>
  );
}
