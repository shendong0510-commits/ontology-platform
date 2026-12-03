import { McpToolCatalog } from './McpToolCatalog';
import { AnchorButton, Button, Callout, FormGroup, InputGroup, Tag } from '@blueprintjs/core';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '@/lib/api/api';
import { consumerConfiguration, consumptionTools, diagnoseConsumer, type DiagnosticResult } from './consumerAccessApi';
import { route } from '@/lib/state/router';
import { consumerAccessText as text, scopeText } from '@/lib/text/uiText';
import '@/areas/agent/consumerAccess.css';

export function ConsumerAccess({ profile, canManageScope }: { profile: string; canManageScope: boolean }) {
  const config = consumerConfiguration(location.origin, profile);
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');

  async function copyConfig() {
    try {
      await navigator.clipboard.writeText(config);
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
  }

  return (
    <section className="consumer-access" aria-labelledby="consumer-access-title">
      <header className="consumer-access-heading">
        <div>
          <h2 id="consumer-access-title">{text.title}</h2>
          <Tag minimal>{text.readOnly}</Tag>
        </div>
        <AnchorButton
          href="/api/docs"
          role="link"
          target="_blank"
          rel="noreferrer"
          variant="minimal"
          icon="document-open"
        >
          {text.rest}
        </AnchorButton>
      </header>
      <div className="consumer-access-layout">
        <section aria-labelledby="consumer-config-title">
          <div className="consumer-section-heading">
            <h3 id="consumer-config-title">{text.config}</h3>
            <Button
              icon={copied === 'copied' ? 'tick' : 'duplicate'}
              variant="minimal"
              onClick={() => void copyConfig()}
            >
              {text.copyConfig}
            </Button>
          </div>
          <pre aria-label={text.config}>
            <code>{config}</code>
          </pre>
          <div className="consumer-copy-status" role="status">
            {copied === 'copied' ? text.copied : copied === 'failed' ? text.copyFailed : ''}
          </div>
          <p className="consumer-scope-link">
            {canManageScope ? (
              <>
                <a href={route(profile, 'integrations', { tab: 'scopes' })}>{scopeText.tab}</a>{' '}
                <span>{text.issue}</span>
              </>
            ) : (
              text.contactOwner
            )}
          </p>
          <details className="consumer-sample">
            <summary>{text.sample}</summary>
            <p>{text.sampleNote}</p>
            <pre>
              <code>{text.sampleCommand}</code>
            </pre>
            <p>{text.sampleNext}</p>
          </details>
        </section>
        <ConsumerDiagnostic profile={profile} />
      </div>
      <McpToolCatalog />
      <div className="consumer-policy">
        <strong>{text.policy}</strong>
        <span>{text.boundary}</span>
      </div>
    </section>
  );
}

function ConsumerDiagnostic({ profile }: { profile: string }) {
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController>();
  const [secret, setSecret] = useState('');
  const [runState, setRunState] = useState<'idle' | 'running' | 'cancelled'>('idle');
  const [invalid, setInvalid] = useState(false);
  const [outcome, setOutcome] = useState<DiagnosticResult | ApiError>();
  useEffect(() => () => pending.current?.abort(), []);

  function resetDiagnostic(state: 'idle' | 'cancelled') {
    pending.current?.abort();
    pending.current = undefined;
    setRunState(state);
    setOutcome(undefined);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const token = secret.trim();
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(token)) {
      setInvalid(true);
      input.current?.focus();
      return;
    }
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setRunState('running');
    setOutcome(undefined);
    try {
      const result = await diagnoseConsumer(profile, token, controller.signal);
      if (!controller.signal.aborted) {
        setOutcome(result);
        setSecret('');
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setOutcome(error instanceof ApiError ? error : new ApiError('MCP_RESULT_INVALID', text.protocolError, '—'));
      }
    } finally {
      if (pending.current === controller && !controller.signal.aborted) {
        pending.current = undefined;
        setRunState('idle');
      }
    }
  }

  const busy = runState === 'running';
  return (
    <section className="consumer-diagnostic" aria-labelledby="consumer-diagnosis-title">
      <div className="consumer-section-heading">
        <h3 id="consumer-diagnosis-title">{text.diagnosis}</h3>
      </div>
      <form onSubmit={event => void submit(event)}>
        <FormGroup
          label={text.token}
          labelFor="consumer-diagnosis-token"
          helperText={<span id="consumer-diagnosis-token-help">{invalid ? text.tokenNeeded : text.tokenHelp}</span>}
          intent={invalid ? 'danger' : 'none'}
        >
          <InputGroup
            id="consumer-diagnosis-token"
            inputRef={input}
            type="password"
            value={secret}
            maxLength={512}
            autoComplete="off"
            spellCheck={false}
            placeholder={text.tokenPlaceholder}
            aria-invalid={invalid}
            aria-describedby="consumer-diagnosis-token-help"
            onChange={event => {
              setSecret(event.target.value);
              setInvalid(false);
              resetDiagnostic('idle');
            }}
          />
        </FormGroup>
        <div className="consumer-diagnostic-actions">
          <Button type="submit" id="run-consumer-diagnosis" icon="pulse" intent="primary" loading={busy}>
            {busy ? text.running : text.run}
          </Button>
          {busy && (
            <Button
              variant="minimal"
              onClick={() => {
                resetDiagnostic('cancelled');
                input.current?.focus();
              }}
            >
              {text.stop}
            </Button>
          )}
        </div>
      </form>
      <div className="consumer-diagnostic-result" role="status">
        {outcome instanceof ApiError ? (
          <Callout compact intent="danger" title={text.failed}>
            <p>{outcome.message}</p>
            <small>
              <code>{outcome.code}</code>
              {outcome.requestId !== '—' && (
                <>
                  {' '}
                  · {text.requestId} <code>{outcome.requestId}</code>
                </>
              )}
            </small>
          </Callout>
        ) : outcome ? (
          <ConnectionResult result={outcome} />
        ) : (
          <span className="muted">
            {busy ? text.running : runState === 'cancelled' ? text.cancelled : text.unverified}
          </span>
        )}
      </div>
      <p className="consumer-diagnostic-limit">{text.limits}</p>
    </section>
  );
}

function ConnectionResult({ result }: { result: DiagnosticResult }) {
  const missing = consumptionTools.filter(name => !result.tools.includes(name));
  return (
    <>
      <strong className="consumer-connected">{text.verified(result.tools.length)}</strong>
      <dl className="consumer-result-fields">
        <dt>{text.protocol}</dt>
        <dd>
          <code>{result.version}</code>
        </dd>
        {result.tools.length > 0 && (
          <>
            <dt>{text.toolList}</dt>
            <dd>
              {result.tools.map(tool => (
                <code key={tool}>{tool}</code>
              ))}
            </dd>
          </>
        )}
        {missing.length > 0 && (
          <>
            <dt>{text.missing}</dt>
            <dd>
              {missing.map(tool => (
                <code key={tool}>{tool}</code>
              ))}
            </dd>
          </>
        )}
      </dl>
      {!result.tools.length && <p>{text.noTools}</p>}
    </>
  );
}
