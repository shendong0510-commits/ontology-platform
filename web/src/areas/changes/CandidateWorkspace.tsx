import { Button, Callout, Tag } from '@blueprintjs/core';
import { useCallback, type ReactNode } from 'react';
import { prefix, request, useLoad } from '@/lib/api/api';
import { ErrorView, Loading } from '@/kit/components';
import { useWorkspace, WorkspaceContext } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import type { ReadContext } from '@/lib/api/explorerApi';
import { route } from '@/lib/state/router';
import type { ChangeSet, Report, Resource } from '@/lib/model/types';
import { candidateText } from '@/lib/text/uiText';
import '@/areas/changes/candidate.css';

interface Preview {
  summary: string;
  changeSetId: string;
  revision: number;
  resources: Resource[];
  validation: Report;
  readContext: ReadContext;
}

export function CandidateLink({
  changeSet,
  type,
  disabled,
}: {
  changeSet?: ChangeSet;
  type?: string;
  disabled?: boolean;
}) {
  const { profile, identity } = useWorkspace();
  if (!changeSet || ['closed', 'merged'].includes(changeSet.state)) return null;
  // 缺权限时不静默隐藏入口：告诉审阅者为什么不能试读，缺的是哪几项。
  const missing = ['models:read', 'models:validate', 'assets:read', 'instances:read'].filter(
    cap => !identity.operations.includes(cap),
  );
  if (missing.length)
    return (
      <span
        className="muted"
        title={candidateText.needs(missing.map(cap => candidateText.capabilityLabels[cap] ?? cap))}
      >
        {candidateText.needsShort}
      </span>
    );
  const href = route(profile, 'objects', { candidate: changeSet.id, revision: String(changeSet.revision), type });
  return disabled ? (
    <span className="muted" title="请先完成当前修改">
      完成后试读
    </span>
  ) : (
    <a href={href}>候选试读 →</a>
  );
}

export function CandidateWorkspace({ children }: { children: ReactNode }) {
  const workspace = useWorkspace();
  const { profile, token, params } = workspace;
  const id = params.get('candidate')!;
  const revision = params.get('revision') ?? '';
  const loader = useCallback(
    (signal: AbortSignal) =>
      request<Preview>(
        prefix(profile) + '/changesets/' + encodeURIComponent(id) + '/preview?' + new URLSearchParams({ revision }),
        token,
        'GET',
        undefined,
        signal,
      ).then(result => result.data),
    [profile, token, id, revision],
  );
  const load = useLoad(id + ':' + revision, loader);
  const preview = load.data;
  const failed = preview?.validation.ledger.filter(rule => rule.status === 'failed' && rule.severity === 'Error') ?? [];
  const returnDraft = route(profile, 'reviews', { id });
  const formalType = workspace.resources?.find(
    doc => doc.kind === 'objectType' && doc.apiName === params.get('type'),
  )?.apiName;
  return (
    <div className="candidate-workspace">
      <section className="candidate-context" aria-label="候选试读上下文">
        <div className="candidate-context-title">
          <Tag minimal>候选试读</Tag>
          <strong>{preview?.summary ?? '未保存的改动'}</strong>
          <span>
            修订 {revision || '未指定'}
            {preview && ` · 基线 v${preview.readContext.ontologyVersion}`}
          </span>
        </div>
        <div className="candidate-context-actions">
          <a href={returnDraft}>返回改动单</a>
          <a href={route(profile, 'objects', { type: formalType })}>查看当前生效版</a>
          <Button small variant="minimal" icon="refresh" onClick={load.retry}>
            重读候选
          </Button>
        </div>
        <p>试读未保存的映射 · 不执行行动</p>
        {preview && (
          <details className="candidate-checks">
            <summary>{failed.length ? `${failed.length} 项检查未通过` : '候选检查已通过'} · 查看检查</summary>
            {failed.length ? (
              <ul>
                {failed.flatMap(rule =>
                  rule.findings.map((finding, index) => (
                    <li key={rule.id + index}>
                      <strong>
                        {resourceLabel(
                          preview.resources.find(doc => doc.rid === finding.resourceRid) ?? {
                            displayName: '',
                            apiName: rule.id,
                          },
                        )}
                      </strong>
                      ：{finding.message} <code>{finding.path}</code>
                    </li>
                  )),
                )}
              </ul>
            ) : (
              <p>本次候选检查没有阻断项。实际查询会重新检查所用来源。</p>
            )}
            <a href={returnDraft}>在改动单中查看和修复 →</a>
          </details>
        )}
      </section>
      {load.error && ['RESOURCE_CONFLICT', 'CANDIDATE_BASE_STALE', 'CANDIDATE_CLOSED'].includes(load.error.code) ? (
        <Callout
          intent="warning"
          className="candidate-stale"
          title={load.error.code === 'CANDIDATE_CLOSED' ? candidateText.closedTitle : candidateText.staleTitle}
        >
          <p>{load.error.code === 'CANDIDATE_CLOSED' ? candidateText.closedBody : candidateText.staleBody}</p>
          <div className="candidate-stale-actions">
            {load.error.code === 'CANDIDATE_CLOSED' ? (
              <a
                className="bp6-button bp6-intent-primary bp6-small"
                href={route(profile, 'objects', { type: formalType })}
              >
                {candidateText.viewMerged}
              </a>
            ) : (
              <a className="bp6-button bp6-intent-primary bp6-small" href={returnDraft}>
                {candidateText.backToDraft}
              </a>
            )}
          </div>
          <small>
            <code>{load.error.code}</code> · requestId：{load.error.requestId}
          </small>
        </Callout>
      ) : load.error ? (
        <ErrorView error={load.error} retry={load.retry} />
      ) : !preview ? (
        <Loading />
      ) : (
        <WorkspaceContext.Provider
          value={{
            ...workspace,
            resources: preview.resources,
            catalogError: undefined,
            diagnostics: undefined,
            diagnosticsError: undefined,
            version: preview.readContext.ontologyVersion,
            refresh: load.retry,
          }}
        >
          <div className="candidate-content" key={id + ':' + revision}>
            {children}
          </div>
        </WorkspaceContext.Provider>
      )}
    </div>
  );
}
