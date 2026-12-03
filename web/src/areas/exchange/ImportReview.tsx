import { Button, Callout, InputGroup } from '@blueprintjs/core';
import { useMemo, useState } from 'react';
import { CopyValue, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { FieldDifferences, LedgerGroup } from '@/areas/changes/ReviewParts';
import { expandDifference } from '@/areas/changes/reviewDiffModel';
import { updateParams } from '@/lib/state/router';
import type { ChangeSet, Difference, Finding, Operation, Report, Resource } from '@/lib/model/types';
import { copy, exchangeText as text, reviewText } from '@/lib/text/uiText';

type Change = 'added' | 'modified' | 'deleted' | 'unchanged';
type ImportResource = { resource: Resource; change: Change };

export interface ImportResult {
  changeSet: ChangeSet | null;
  noOp: boolean;
  sourceHash: string;
  previewHash: string;
  candidateSummary: { baseVersion: number; ontologyVersion: number; operationCount: number; operationsHash: string };
}

/** 跨档案迁移的诊断。成功预览里的业务问题按四组返回，可定位到资源、字段与发布键。 */
export interface MigrationIssue {
  category: string;
  code: string;
  message: string;
  resourceRid?: string;
  apiName?: string;
  path?: string;
  suggestedFix?: string;
  implementationVersion?: string;
  registrationId?: string;
  releaseKey?: string;
  targetKind?: string;
  targetApiName?: string;
  targetVersion?: string;
  relatedRids?: string[];
}
export type MigrationIssues = Record<
  'conflicts' | 'missingDependencies' | 'unsupportedImplementations' | 'otherErrors',
  MigrationIssue[]
>;
export interface ImportPreview extends ImportResult {
  persisted: false;
  migrationIssues?: MigrationIssues;
  counts: Record<Change, number>;
  resources: ImportResource[];
  operations: Operation[];
  diff: Difference[];
  validation: Report | null;
}

const resourcePageSize = 50;
const structuralFields = /\/(version|rid|kind)$/;
const firstFields = ['/displayName', '/apiName', '/description'];

function visibleDiff(differences: Difference[], change?: Change) {
  const rows = differences.flatMap(expandDifference);
  return rows.filter(row => {
    if (structuralFields.test(row.path)) return false;
    if (change !== 'added' && change !== 'deleted') return true;
    const value = change === 'added' ? row.after : row.before;
    return value !== null && (!Array.isArray(value) || value.length > 0);
  });
}

function Evidence({
  preview,
  resource,
  differences,
}: {
  preview: ImportPreview;
  resource: ImportResource;
  differences: Difference[];
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="import-evidence" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{text.fullDiff}</summary>
      {expanded && (
        <>
          <div className="import-hash">
            <span>{text.previewFingerprint}</span>
            <CopyValue label={text.previewFingerprint} value={preview.previewHash} />
          </div>
          <pre>
            {JSON.stringify(
              {
                operations: preview.operations.filter(
                  operation => (operation.targetRid ?? operation.value?.rid) === resource.resource.rid,
                ),
                diff: differences,
              },
              null,
              2,
            )}
          </pre>
        </>
      )}
    </details>
  );
}

export function ImportReview({
  preview,
  stale,
  creating,
  onCreate,
  onRepreview,
  onFixInput,
}: {
  preview: ImportPreview;
  stale: boolean;
  creating: boolean;
  onCreate: () => void;
  onRepreview: () => void;
  onFixInput: () => void;
}) {
  const { profile, params } = useWorkspace();
  const ordered = useMemo(
    () =>
      [...preview.resources].sort(
        (first, second) => Number(first.change === 'unchanged') - Number(second.change === 'unchanged'),
      ),
    [preview.resources],
  );
  const search = params.get('importQ') ?? '';
  const query = search.trim().toLocaleLowerCase();
  const items = ordered.filter(
    ({ resource }) =>
      !query || [resource.displayName, resource.apiName].some(value => value.toLocaleLowerCase().includes(query)),
  );
  const pageCount = Math.ceil(items.length / resourcePageSize);
  const requested = Number(params.get('importPage') ?? 0);
  const page = Number.isSafeInteger(requested) ? Math.min(Math.max(0, requested), Math.max(0, pageCount - 1)) : 0;
  const pageRows = items.slice(page * resourcePageSize, (page + 1) * resourcePageSize);
  const chosen = pageRows.find(row => row.resource.rid === params.get('importResource')) ?? pageRows[0];
  const differences = preview.diff.filter(row => row.resourceRid === chosen?.resource.rid);
  const rows = visibleDiff(differences, chosen?.change);
  const orderedRows = [
    ...rows.filter(row => firstFields.includes(row.path)),
    ...rows.filter(row => !firstFields.includes(row.path)),
  ];
  const field = params.get('importField');
  const invalid = preview.validation?.valid === false;
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'catalog', true);

  function locating(finding: Finding) {
    const index = ordered.findIndex(
      row =>
        row.resource.rid === finding.resourceRid ||
        row.resource.properties?.some(property => property.rid === finding.resourceRid),
    );
    if (index < 0) return;
    const {
      resource: { rid },
      change,
    } = ordered[index];
    const match = visibleDiff(
      preview.diff.filter(row => row.resourceRid === rid),
      change,
    ).find(row => row.path === finding.path);
    return {
      label: match ? copy.c335 : reviewText.openDifference,
      run: () => {
        update({
          importQ: undefined,
          importPage: String(Math.floor(index / resourcePageSize)),
          importResource: rid,
          importField: match?.path,
        });
        const target = match ? 'field-' + encodeURIComponent(match.path) : 'import-resource-heading';
        requestAnimationFrame(() => document.getElementById(target)?.focus());
      },
    };
  }

  function changePage(next: number) {
    update({ importPage: String(next), importResource: undefined, importField: undefined });
  }

  return (
    <>
      <div className="import-preview-summary" id="import-preview-summary" role="status" tabIndex={-1}>
        <strong>{text.previewState}</strong>
        {(Object.keys(preview.counts) as Change[]).map(change => (
          <span key={change} data-change={change}>
            {text[change]} <b>{preview.counts[change]}</b>
          </span>
        ))}
        <code>{text.ops(preview.candidateSummary.operationCount)}</code>
      </div>
      {preview.migrationIssues && <MigrationChecks issues={preview.migrationIssues} />}
      {stale && (
        <Callout intent="warning" className="import-stale">
          <span>{text.changedBase}</span>
          <Button small intent="primary" onClick={onRepreview}>
            {text.retryPreview}
          </Button>
        </Callout>
      )}
      {preview.noOp ? (
        <State title={text.noChanges} description={text.noChangesHint} />
      ) : (
        <div className="review-grid import-preview-grid">
          <aside className="review-resources">
            <div className="panel-heading">
              <h2>{text.resources}</h2>
            </div>
            <InputGroup
              aria-label={text.searchResources}
              placeholder={text.searchPlaceholder}
              value={search}
              onChange={event =>
                update({
                  importQ: event.target.value,
                  importPage: undefined,
                  importResource: undefined,
                  importField: undefined,
                })
              }
            />
            <div className="import-resource-list">
              {!pageRows.length && (
                <State
                  icon="search"
                  title={text.noMatches}
                  action={
                    <Button small onClick={() => update({ importQ: undefined, importPage: undefined })}>
                      {copy.c118}
                    </Button>
                  }
                />
              )}
              {pageRows.map(row => {
                const rid = row.resource.rid;
                const selected = chosen?.resource.rid === rid;
                return (
                  <button
                    key={rid}
                    type="button"
                    data-change={row.change}
                    aria-pressed={selected}
                    className={'review-resource' + (selected ? ' selected' : '')}
                    onClick={() => update({ importResource: rid, importField: undefined })}
                  >
                    <strong title={row.resource.displayName}>{row.resource.displayName}</strong>
                    <code title={row.resource.apiName}>{row.resource.apiName}</code>
                    <span className="operation-label">{text[row.change]}</span>
                  </button>
                );
              })}
            </div>
            {pageCount > 1 && (
              <div className="import-pagination">
                <Button small disabled={page === 0} onClick={() => changePage(page - 1)}>
                  {copy.c367}
                </Button>
                <span>
                  {page + 1}/{pageCount}
                </span>
                <Button small disabled={page + 1 >= pageCount} onClick={() => changePage(page + 1)}>
                  {copy.c368}
                </Button>
              </div>
            )}
          </aside>
          <section className="review-diff">
            <div className="panel-heading">
              <h2>{copy.c288}</h2>
            </div>
            {chosen && (
              <>
                <div className="diff-resource-heading" id="import-resource-heading" tabIndex={-1}>
                  <strong>{chosen.resource.displayName}</strong>
                  <code>{chosen.resource.apiName}</code>
                </div>
                {orderedRows.length ? (
                  <FieldDifferences
                    rows={orderedRows}
                    resource={chosen.resource}
                    highlighted={field}
                    only={chosen.change === 'added' ? 'after' : chosen.change === 'deleted' ? 'before' : undefined}
                  />
                ) : (
                  <State title={text.noFields} description={text.noFieldsHint} />
                )}
                <Evidence key={chosen.resource.rid} preview={preview} resource={chosen} differences={differences} />
              </>
            )}
          </section>
          <aside className="review-conditions">
            <div className="panel-heading">
              <h2>{text.preflight}</h2>
            </div>
            <div className="conditions-body">
              {preview.validation && (
                <>
                  <LedgerGroup
                    severity="Error"
                    label={copy.c299}
                    ledger={preview.validation.ledger}
                    documents={preview.validation.candidate}
                    findingAction={locating}
                  />
                  <LedgerGroup
                    severity="Warning"
                    label={copy.c300}
                    ledger={preview.validation.ledger}
                    documents={preview.validation.candidate}
                  />
                  <LedgerGroup
                    severity="Advisory"
                    label={copy.c301}
                    ledger={preview.validation.ledger}
                    documents={preview.validation.candidate}
                  />
                  <details className="ledger-details">
                    <summary>
                      {text.fullLedger} · {preview.validation.ledger.length}
                    </summary>
                    {preview.validation.ledger.map(rule => (
                      <div key={rule.id}>
                        <code>{rule.id}</code>
                        <span>{text[rule.status as 'passed'] ?? rule.status}</span>
                        <small>{rule.reason}</small>
                      </div>
                    ))}
                  </details>
                </>
              )}
            </div>
          </aside>
        </div>
      )}
      <footer className="exchange-footer">
        {invalid && (
          <>
            <span className="warning-text">{text.preflightInvalid}</span>
            <Button variant="minimal" onClick={onFixInput} disabled={creating}>
              {text.fixYaml}
            </Button>
          </>
        )}
        <Button
          intent={stale ? 'none' : 'primary'}
          loading={creating}
          disabled={preview.noOp || stale}
          onClick={onCreate}
        >
          {text.create}
        </Button>
      </footer>
    </>
  );
}

function MigrationChecks({ issues }: { issues: MigrationIssues }) {
  const groups = (['conflicts', 'missingDependencies', 'unsupportedImplementations', 'otherErrors'] as const).filter(
    key => issues[key]?.length,
  );
  if (!groups.length)
    return (
      <p className="migration-clear">
        <span aria-hidden="true">✓</span>
        {text.migration.clear}
      </p>
    );
  return (
    <section className="migration-checks" aria-label={text.migration.title}>
      <h2>{text.migration.title}</h2>
      {groups.map(key => (
        <section key={key}>
          <h3>
            {text.migration.groups[key]} <small>{issues[key].length}</small>
          </h3>
          <ul>
            {issues[key].map((issue, index) => (
              <li key={index}>
                <div>
                  <code>{issue.code}</code>
                  {issue.apiName && <strong>{issue.apiName}</strong>}
                  {issue.path && <code>{issue.path}</code>}
                  {issue.implementationVersion && <span>{text.migration.version(issue.implementationVersion)}</span>}
                  {issue.registrationId && <span>{text.migration.registration(issue.registrationId)}</span>}
                  {issue.releaseKey && <span>{issue.releaseKey}</span>}
                  {issue.targetApiName && (
                    <span>
                      {text.migration.target(issue.targetKind ?? '', issue.targetApiName, issue.targetVersion)}
                    </span>
                  )}
                </div>
                <p>{issue.message}</p>
                {issue.suggestedFix && (
                  <p className="muted">
                    {text.migration.fix}：{issue.suggestedFix}
                  </p>
                )}
                {issue.relatedRids?.length ? (
                  <p className="muted">{text.migration.related(issue.relatedRids.length)}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}
