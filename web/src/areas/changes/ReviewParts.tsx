import { readableKinetic, type KineticLabels } from '@/areas/kinetics/kineticReadable';
import { resourceLabel } from '@/lib/text/displayLabels';
import { fieldLabel } from '@/lib/text/fieldLabel';
import { Button, Checkbox } from '@blueprintjs/core';
import { useWorkspace } from '@/lib/state/context';
import {
  objectProperties,
  propertyPath,
  type Difference,
  type Finding,
  type Resource,
  type Rule,
} from '@/lib/model/types';
import { isSemanticRole } from '@/lib/model/semanticRoles';
import { semanticRoleText } from '@/lib/text/semanticRoleText';
import { copy, reviewText } from '@/lib/text/uiText';

export function LedgerGroup({
  severity,
  label,
  ledger,
  onLocate,
  findingAction,
  acks = [],
  onAck,
  canAcknowledge,
  documents = [],
}: {
  severity: string;
  label: string;
  ledger: Rule[];
  documents?: Resource[];
  onLocate?: (rid: string | null, path: string) => void;
  findingAction?: (finding: Finding) => { label: string; run: () => void } | undefined;
  acks?: string[];
  onAck?: (key: string, checked: boolean) => void;
  canAcknowledge?: boolean;
}) {
  const { resources, selectedDraft } = useWorkspace();
  const resourceName = (rid: string | null) =>
    documents.find(resource => resource.rid === rid)?.displayName ??
    selectedDraft?.operations.find(op => op.value?.rid === rid)?.value?.displayName ??
    resources?.find(doc => doc.rid === rid)?.displayName ??
    rid?.slice(-12) ??
    reviewText.general;
  const failures = ledger.filter(rule => rule.severity === severity && rule.status === 'failed');
  const skipped = ledger.filter(
    rule => rule.severity === severity && ['skipped', 'not_implemented'].includes(rule.status),
  );
  return (
    <section className={'ledger-group severity-' + severity.toLowerCase()}>
      <h2>
        {label}
        <span>{failures.reduce((count, rule) => count + rule.findings.length, 0)}</span>
      </h2>
      {failures.length ? (
        failures.map(rule => (
          <div key={rule.id} className="ledger-rule" data-rule={rule.id}>
            {severity === 'Error' ? (
              <code>{rule.id}</code>
            ) : canAcknowledge ? (
              <Checkbox
                checked={acks.includes(rule.id)}
                onChange={event => onAck?.(rule.id, event.currentTarget.checked)}
              >
                {rule.id} · {rule.findings.length} {reviewText.findings}
              </Checkbox>
            ) : (
              <div className="rule-summary">
                <code>{rule.id}</code>
                <span>
                  {rule.findings.length} {reviewText.findings}
                </span>
              </div>
            )}
            {severity !== 'Error' && <p>{rule.findings[0]?.message ?? rule.description}</p>}
            {severity === 'Error' ? (
              rule.findings.map((finding, index) => {
                const action = findingAction
                  ? findingAction(finding)
                  : onLocate
                    ? { label: copy.c335, run: () => onLocate(finding.resourceRid, finding.path) }
                    : undefined;
                const resource = documents.find(doc => doc.rid === finding.resourceRid);
                return (
                  <div className="finding" key={finding.path + index}>
                    {findingAction && (
                      <small className="finding-context">
                        <strong>{resourceName(finding.resourceRid)}</strong>
                        <code>{compactPath(finding.path, resource)}</code>
                      </small>
                    )}
                    <p>{finding.message}</p>
                    {finding.suggestedFix && <small>{finding.suggestedFix}</small>}
                    {action && (
                      <Button small variant="minimal" icon="locate" onClick={action.run}>
                        {action.label}
                      </Button>
                    )}
                  </div>
                );
              })
            ) : (
              <details className="rule-findings">
                <summary>{reviewText.showResources}</summary>
                {rule.findings.map((finding, index) => (
                  <div className="finding" key={finding.path + index}>
                    <strong>{resourceName(finding.resourceRid)}</strong>
                    <code>{finding.path}</code>
                    <small>{finding.suggestedFix}</small>
                  </div>
                ))}
              </details>
            )}
          </div>
        ))
      ) : (
        <p className="muted">
          {copy.c336}
          {label}
        </p>
      )}
      {skipped.length > 0 && (
        <small>
          {skipped.length} {copy.c337}
        </small>
      )}
    </section>
  );
}

function compactPath(path: string, resource?: Resource) {
  let result = propertyPath(path, resource);
  for (const prop of objectProperties(resource)) result = result.replace(prop.rid, prop.apiName);
  return result;
}
function Value({ value, path, resource }: { value: unknown; path?: string; resource?: Resource }) {
  const { resources } = useWorkspace();
  // 行动、函数的结构化字段逐行说成人话：参数用本资源里的显示名，链接与函数用当前本体里的显示名。
  const labels: KineticLabels = {
    parameter: name => {
      const param = (
        resource as { parameters?: { apiName: string; displayName?: string }[] } | undefined
      )?.parameters?.find(item => item.apiName === name);
      return param?.displayName || name;
    },
    link: apiName => {
      const link = resources?.find(doc => doc.kind === 'linkType' && doc.apiName === apiName);
      return link ? resourceLabel(link) : apiName;
    },
    func: apiName => {
      const fn = resources?.find(doc => doc.kind === 'functionSignature' && doc.apiName === apiName);
      return fn ? resourceLabel(fn) : apiName;
    },
  };
  const lines = path ? readableKinetic(path, value, labels) : undefined;
  if (path?.endsWith('/semanticRole') && typeof value === 'string' && isSemanticRole(value))
    return <span className="diff-value">{`${semanticRoleText.roles[value]} · ${value}`}</span>;
  if (lines)
    return (
      <ul className="diff-lines">
        {lines.map((line, index) => (
          <li key={index}>{line}</li>
        ))}
      </ul>
    );
  return value === null || value === undefined ? (
    <span className="muted">—</span>
  ) : (
    <span className="diff-value">
      {typeof value === 'boolean'
        ? value
          ? copy.c340
          : copy.c341
        : typeof value === 'object'
          ? JSON.stringify(value)
          : String(value) || copy.c342}
    </span>
  );
}

export function FieldDifferences({
  rows,
  resource,
  highlighted,
  only,
}: {
  rows: Difference[];
  resource?: Resource;
  highlighted?: string | null;
  only?: 'before' | 'after';
}) {
  const showBefore = only !== 'after';
  const showAfter = only !== 'before';
  return (
    <div className="table-scroll">
      <table className="diff-table field-differences" aria-label={copy.c288}>
        <thead>
          <tr>
            <th>{copy.c291}</th>
            {showBefore && <th>{copy.c292}</th>}
            {!only && <th aria-hidden="true">→</th>}
            {showAfter && <th>{copy.c293}</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr
              key={row.path + index}
              id={'field-' + encodeURIComponent(row.path)}
              tabIndex={-1}
              className={highlighted === row.path ? 'highlighted-field' : ''}
            >
              <th>
                <span>{fieldLabel(row.path, resource)}</span>
                <small title={row.path}>{compactPath(row.path, resource)}</small>
              </th>
              {showBefore && (
                <td className="before-value">
                  <Value value={row.before} path={row.path} resource={resource} />
                </td>
              )}
              {!only && (
                <td className="value-arrow" aria-hidden="true">
                  →
                </td>
              )}
              {showAfter && (
                <td className="after-value">
                  <Value value={row.after} path={row.path} resource={resource} />
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
