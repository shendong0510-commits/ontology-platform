import { AnchorButton, Button, Icon, Spinner, type IconName } from '@blueprintjs/core';
import { forwardRef, useEffect, useState } from 'react';
import { failureKind, type AgentEvidence, type AgentReply, type AgentStep } from '@/lib/api/agentChatApi';
import { agentText as text } from '@/lib/text/agentText';
import { errors } from '@/lib/text/uiText';
import { evidenceFor, messageParts, showAt, zoneName } from './answerText';
import type { ChatModel, Turn, TurnError } from './conversation';

/**
 * 右侧打开的内容：哪一轮、哪几个引用号；refs 为空表示这一轮全部凭证。
 * view 为 replay 时打开回放，call 是要定位的调用编号。
 */
export interface OpenEvidence {
  turnId: string;
  refs?: string[];
  view?: 'replay';
  call?: string;
}

interface TurnProps {
  turn: Turn;
  number: number;
  last: boolean;
  busy: boolean;
  open?: OpenEvidence;
  onEvidence: (refs: string[] | undefined, trigger: HTMLElement) => void;
  onReplay: (trigger: HTMLElement) => void;
  onChoose: (index: number) => void;
  onRetry: () => void;
}

/** 一问一答：问题靠右，回答不加气泡；引用号可点，凭证在右侧打开。 */
export const TurnView = forwardRef<HTMLElement, TurnProps>(function TurnView(
  { turn, number, last, busy, open, onEvidence, onReplay, onChoose, onRetry },
  ref,
) {
  return (
    <article ref={ref} className="assistant-turn" aria-label={`第 ${number} 轮`} data-turn={number}>
      <div className="turn-question">
        <p className="question-text">{turn.question}</p>
        <small>
          {turn.askedAt
            ? text.history.askedAt(showAt(turn.askedAt).slice(0, 16))
            : turn.asOf
              ? `${text.askedAt(showAt(turn.asOf))}（${text.beijing}）`
              : turn.inherited
                ? text.askedInherited
                : text.askedNow}
        </small>
      </div>
      <div className="turn-answer">
        {turn.state === 'pending' ? (
          <Pending startedAt={turn.startedAt} steps={turn.progress ?? []} />
        ) : turn.state === 'answered' && turn.reply ? (
          <Answer
            reply={turn.reply}
            number={number}
            seconds={turn.seconds}
            asked={turn.model}
            open={open?.turnId === turn.id ? open : undefined}
            canChoose={last && !busy}
            onEvidence={onEvidence}
            onReplay={onReplay}
            onChoose={onChoose}
          />
        ) : turn.state === 'failed' && turn.error ? (
          <Failure
            error={turn.error}
            model={turn.model}
            restored={turn.restored}
            canRetry={last && !busy}
            onRetry={onRetry}
          />
        ) : (
          <p className="answer-stopped">
            <Icon icon="disable" size={14} />
            {turn.restored ? text.stoppedRestored : text.stopped}
          </p>
        )}
      </div>
    </article>
  );
});

/** 进行中只列最近几步，前面的折成一行计数，答完后完整过程在“查询过程”里。 */
const recentSteps = 5;

function Pending({ startedAt, steps }: { startedAt: number; steps: AgentStep[] }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const hidden = Math.max(0, steps.length - recentSteps);
  return (
    <div className="answer-pending">
      <p className="pending-status" role="status">
        <Spinner size={14} />
        <span>{steps.length ? text.pendingSteps(steps.length) : text.pending}</span>
        <span className="pending-time">{text.elapsed(seconds)}</span>
      </p>
      {steps.length > 0 && (
        <ol className="answer-steps is-live" aria-label={text.liveSteps}>
          {hidden > 0 && <li className="steps-earlier">{text.earlierSteps(hidden)}</li>}
          {steps.slice(hidden).map((step, index) => (
            <li key={hidden + index} className={step.failed ? 'is-failed' : undefined}>
              <Icon icon={step.failed ? 'cross' : 'tick'} size={12} />
              <span>{step.label}</span>
              {step.summary && <small>{step.summary}</small>}
              {step.failed && <small className="step-failed">{text.stepFailed}</small>}
            </li>
          ))}
        </ol>
      )}
      {seconds >= 8 && <small className="pending-hint">{text.pendingHint}</small>}
    </div>
  );
}

const outcomeIcon: Record<AgentReply['outcome'], IconName> = {
  conversation: 'chat',
  verified: 'tick-circle',
  clarification: 'help',
  unverified: 'warning-sign',
};

/** 按空行分段、按换行分行，正文里的 [c4/0] 变成可点的凭证。 */
function Cited({
  value,
  evidence,
  number,
  openKey,
  onEvidence,
}: {
  value: string;
  evidence: AgentEvidence[];
  number: number;
  openKey?: string;
  onEvidence: TurnProps['onEvidence'];
}) {
  return value
    .split(/\n{2,}/)
    .filter(part => part.trim())
    .map((paragraph, index) => (
      <p key={index}>
        {paragraph.split('\n').map((line, row) => (
          <span key={row} className="answer-line">
            {messageParts(line).map((part, at) => {
              if ('text' in part) return <span key={at}>{part.text}</span>;
              const chip = evidenceFor(evidence, part.refs).length ? (
                <button
                  type="button"
                  className="cite-chip"
                  aria-label={text.cite(number, part.refs.join('、'))}
                  aria-expanded={openKey === part.refs.join(',')}
                  aria-controls="assistant-evidence"
                  onClick={event => onEvidence(part.refs, event.currentTarget)}
                >
                  {part.refs.join('、')}
                </button>
              ) : (
                <span className="cite-chip is-missing" title={text.citeMissing(part.refs.join('、'))}>
                  {part.refs.join('、')}
                </span>
              );
              return (
                <span key={at} className="cite-tail">
                  {chip}
                  {part.tail}
                </span>
              );
            })}
          </span>
        ))}
      </p>
    ));
}

function Answer({
  reply,
  number,
  seconds,
  asked,
  open,
  canChoose,
  onEvidence,
  onReplay,
  onChoose,
}: {
  reply: AgentReply;
  number: number;
  seconds?: number;
  /** 发问时选的模型，用来核对服务端实际用的模型。 */
  asked?: ChatModel;
  open?: OpenEvidence;
  canChoose: boolean;
  onEvidence: TurnProps['onEvidence'];
  onReplay: TurnProps['onReplay'];
  onChoose: TurnProps['onChoose'];
}) {
  const zone = reply.timeZone;
  const replaying = open?.view === 'replay';
  // 普通对话没有业务查询，不给回放入口。
  const replayable = !!reply.receiptId && reply.outcome !== 'conversation';
  const openKey = replaying ? undefined : open?.refs?.join(',');
  const cite = { evidence: reply.evidence, number, openKey, onEvidence };
  // 模型名只取服务端返回的实际值；老回答没有这个字段就不显示。
  const used = reply.effectiveModel;
  const usedName = used ? (used.label ?? used.modelId) : undefined;
  const mismatch = !!asked && !!used?.ref && used.ref !== asked.ref;
  return (
    <div className={`answer is-${reply.outcome}`}>
      <p className="answer-status">
        <Icon icon={outcomeIcon[reply.outcome]} size={14} />
        <strong>{text.outcome[reply.outcome]}</strong>
        {reply.outcome !== 'conversation' && (
          <span>
            {text.basedOn(showAt(reply.asOf, zone))} {zoneName(zone)}
          </span>
        )}
        {used && (
          <span className="answer-model" title={[used.provider, used.modelId].filter(Boolean).join(' · ')}>
            <Icon icon="cube" size={12} />
            <span className="assistant-sr">{text.model.answeredBy('')}</span>
            <span className="answer-model-name">{usedName}</span>
            {used.reasoningEffort && <span>{text.reasoning.current(text.reasoning.levels[used.reasoningEffort])}</span>}
          </span>
        )}
      </p>
      {mismatch && usedName && (
        <p className="answer-note is-model">
          <Icon icon="warning-sign" size={12} />
          {text.model.mismatch(asked.label, usedName)}
        </p>
      )}
      {reply.contextReset && (
        <p className="answer-note">
          <Icon icon="refresh" size={12} />
          {text.history.contextReset}
        </p>
      )}
      {reply.outcome === 'unverified' && <p className="answer-note">{text.unverifiedNote}</p>}
      <div className="answer-text">
        <Cited value={reply.message} {...cite} />
      </div>
      {(reply.basis || reply.details) && (
        <div className="answer-basis">
          {reply.basis && <Cited value={reply.basis} {...cite} />}
          {reply.details && <Cited value={reply.details} {...cite} />}
        </div>
      )}
      {reply.outcome === 'clarification' && reply.candidates?.length ? (
        <div className="answer-candidates" role="group" aria-label={text.chooseCandidate}>
          <span>{text.chooseCandidate}</span>
          {reply.candidates.map(candidate => (
            <Button
              key={candidate.index}
              small
              disabled={!canChoose}
              aria-label={text.candidateLabel(candidate.index, candidate.label)}
              onClick={() => onChoose(candidate.index)}
            >
              <span className="candidate-index">{candidate.index}</span>
              {candidate.label}
              {candidate.detail && <small>{candidate.detail}</small>}
            </Button>
          ))}
        </div>
      ) : null}
      {reply.action && (
        <div className="answer-action" role="group" aria-label={text.action.lead(reply.action.label)}>
          <Icon icon="take-action" size={16} />
          <div>
            <strong>{text.action.lead(reply.action.label)}</strong>
            <p>
              {text.action.note}
              {reply.action.unprefilled.length > 0 && text.action.missing(reply.action.unprefilled.length)}
            </p>
            <AnchorButton small intent="primary" variant="outlined" endIcon="arrow-right" href={reply.action.href}>
              {text.action.open}
            </AnchorButton>
          </div>
        </div>
      )}
      {(reply.evidence.length > 0 || reply.steps?.length || replayable) && (
        <div className="answer-footer">
          {reply.evidence.length > 0 && (
            <Button
              small
              variant="minimal"
              icon="document"
              aria-expanded={!!open && !replaying && !open.refs}
              aria-controls="assistant-evidence"
              onClick={event => onEvidence(undefined, event.currentTarget)}
            >
              {text.evidenceCount(reply.evidence.length)}
            </Button>
          )}
          {replayable && (
            <Button
              small
              variant="minimal"
              icon="gantt-chart"
              aria-label={text.replay.openLabel(number)}
              aria-expanded={replaying}
              aria-controls="assistant-evidence"
              onClick={event => onReplay(event.currentTarget)}
            >
              {text.replay.open}
            </Button>
          )}
          {reply.steps?.length ? (
            <details className="answer-steps">
              <summary>{text.steps(reply.steps.length, seconds)}</summary>
              <ol>
                {reply.steps.map((step, index) => (
                  <li key={index} className={step.failed ? 'is-failed' : undefined}>
                    <Icon icon={step.failed ? 'cross' : 'tick'} size={12} />
                    <span>{step.label}</span>
                    {step.summary && <small>{step.summary}</small>}
                    {step.failed && <small className="step-failed">{text.stepFailed}</small>}
                  </li>
                ))}
              </ol>
            </details>
          ) : null}
        </div>
      )}
    </div>
  );
}

function modelFailure(error: TurnError, model?: ChatModel) {
  const name = model?.label ?? text.model.fallbackName;
  if (error.code === 'AGENT_MODEL_UNAVAILABLE')
    return { title: text.model.unavailableTitle(name), description: text.model.unavailableHint, retry: false };
  if (error.code === 'AGENT_MODEL_NOT_CONFIGURED')
    return { title: text.model.notConfiguredTitle, description: text.model.notConfiguredHint, retry: false };
  return {
    title: text.model.failedTitle(name),
    description: error.message,
    hint: text.model.failedHint,
    retry: true,
  };
}

function Failure({
  error,
  model,
  restored,
  canRetry,
  onRetry,
}: {
  error: TurnError;
  model?: ChatModel;
  restored?: boolean;
  canRetry: boolean;
  onRetry: () => void;
}) {
  const kind = failureKind(error);
  const modelCase = kind === 'model' ? modelFailure(error, model) : undefined;
  const title =
    kind === 'permission'
      ? text.permission.title
      : kind === 'expired'
        ? text.expired.title
        : modelCase
          ? modelCase.title
          : kind === 'unavailable'
            ? text.unavailable.title
            : text.failed.title;
  const description =
    kind === 'permission'
      ? text.permission.description
      : kind === 'expired'
        ? text.expired.description
        : modelCase
          ? modelCase.description
          : kind === 'unavailable'
            ? text.unavailable.description
            : (errors[error.code] ?? error.message);
  const retryable = kind === 'model' ? !!modelCase?.retry : kind !== 'permission' && kind !== 'expired';
  return (
    <div className={`answer-failure is-${kind}`} role="alert">
      <Icon icon={kind === 'permission' ? 'lock' : kind === 'unavailable' ? 'offline' : 'error'} size={16} />
      <div>
        <strong>{title}</strong>
        <p>{description}</p>
        {modelCase?.hint && <p>{modelCase.hint}</p>}
        {restored && <p className="failure-restored">{text.restored}</p>}
        <small>
          <code>{error.code}</code> {text.requestId(error.requestId)}
        </small>
        {canRetry && retryable && (
          <Button small icon="refresh" onClick={onRetry}>
            {text.retry}
          </Button>
        )}
      </div>
    </div>
  );
}
