import { Button } from '@blueprintjs/core';
import { forwardRef } from 'react';
import { CopyValue } from '@/kit/components';
import type { AgentEvidence } from '@/lib/api/agentChatApi';
import { agentText } from '@/lib/text/agentText';
import { evidenceFor, showAt, zoneName } from './answerText';
import type { Turn } from './conversation';
import { callOf } from './replayModel';

const text = agentText.panel;

/** 右侧凭证：只看所点那一轮的记录，写清来源系统、原始记录号和接口给出的时间。 */
export const EvidencePanel = forwardRef<
  HTMLElement,
  { turn: Turn; number: number; refs?: string[]; onReplay?: (call: string) => void; onClose: () => void }
>(function EvidencePanel({ turn, number, refs, onReplay, onClose }, ref) {
  const reply = turn.reply;
  if (!reply) return null;
  const items = refs ? evidenceFor(reply.evidence, refs) : reply.evidence;
  const zone = reply.timeZone;
  return (
    <aside
      ref={ref}
      id="assistant-evidence"
      className="assistant-evidence"
      aria-labelledby="assistant-evidence-title"
      tabIndex={-1}
      onKeyDown={event => {
        if (event.key === 'Escape') onClose();
      }}
    >
      <header className="evidence-heading">
        <div>
          <h2 id="assistant-evidence-title">
            {text.title} {refs ? refs.join('、') : text.all}
          </h2>
          <small>
            {text.of(number)} · {agentText.basedOn(showAt(reply.asOf, zone))} {zoneName(zone)}
          </small>
        </div>
        <Button variant="minimal" icon="cross" aria-label={text.close} onClick={onClose} />
      </header>
      <p className="evidence-question">{turn.question}</p>
      <div className="evidence-list">
        {items.length ? (
          items.map(item => <EvidenceCard key={item.ref} item={item} zone={zone} onReplay={onReplay} />)
        ) : (
          <p className="evidence-empty">{text.empty}</p>
        )}
      </div>
    </aside>
  );
});

function EvidenceCard({
  item,
  zone,
  onReplay,
}: {
  item: AgentEvidence;
  zone?: string;
  onReplay?: (call: string) => void;
}) {
  const timed = item.sources.some(source => source.occurredAt || source.ingestedAt);
  return (
    <section className="evidence-card" aria-label={item.record}>
      <header>
        <span>{item.title}</span>
        <code>{item.ref}</code>
      </header>
      <h3>{item.record}</h3>
      {item.sources.length ? (
        <ul className="evidence-sources">
          {item.sources.map((source, index) => (
            <li key={index}>
              <dl>
                <dt>{text.system}</dt>
                <dd className="source-system">{source.system}</dd>
                <dt>{text.recordId}</dt>
                <dd>
                  <CopyValue value={source.recordId} label={text.copy} />
                </dd>
                {source.occurredAt && (
                  <>
                    <dt>{text.occurredAt}</dt>
                    <dd>{showAt(source.occurredAt, zone)}</dd>
                  </>
                )}
                {source.ingestedAt && (
                  <>
                    <dt>{text.ingestedAt}</dt>
                    <dd>{showAt(source.ingestedAt, zone)}</dd>
                  </>
                )}
              </dl>
            </li>
          ))}
        </ul>
      ) : (
        <p className="evidence-muted">{text.noSource}</p>
      )}
      {item.sources.length > 0 && !timed && <p className="evidence-muted">{text.noTime}</p>}
      {item.fields?.length ? (
        <details className="evidence-fields">
          <summary>{text.more(item.fields.length)}</summary>
          <dl>
            {item.fields.map((field, index) => (
              <div key={index}>
                <dt>{field.label}</dt>
                <dd>{field.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
      {(item.object?.href || onReplay) && (
        <p className="evidence-links">
          {item.object?.href && (
            <a className="evidence-object" href={item.object.href}>
              {text.open}
            </a>
          )}
          {onReplay && (
            <Button small variant="minimal" icon="gantt-chart" onClick={() => onReplay(callOf(item.ref))}>
              {text.inReplay}
            </Button>
          )}
        </p>
      )}
    </section>
  );
}
