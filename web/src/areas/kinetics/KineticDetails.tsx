import { Icon, Tag } from '@blueprintjs/core';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import {
  describeOperand,
  orderedParameters,
  type ActionParameter,
  type ActionRule,
  type ActionTypeDefinition,
} from '@/lib/api/actionsApi';
import {
  formatExpression,
  functionReleases,
  isFunction,
  objectParameter,
  returnsLabel,
  runnableVersions,
  type FunctionDefinition,
} from '@/lib/api/functionsApi';
import { DeclaredReads } from './DeclaredReads';
import { FunctionRunner } from './FunctionRun';
import { ReturnFields } from '@/kit/StructTable';
import { route } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';
import { actionText, functionText } from '@/lib/text/uiText';
import { relationLabel } from '@/lib/text/relationLabel';
import { codeOption } from '@/lib/text/valueLabels';
import '@/areas/kinetics/kinetics.css';

/** 资源目录里行动类型、函数的定义详情（只读）。编辑走“编辑定义”进入表单，再经草稿审阅合并。 */
export function ActionTypeDetails({ definition, all }: { definition: ActionTypeDefinition; all: Resource[] }) {
  const { profile } = useWorkspace();
  const params = orderedParameters(definition);
  const typeOf = (apiName?: string) => all.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
  const paramLabel = (name: string) => definition.parameters.find(param => param.apiName === name)?.displayName || name;
  const propLabel = (param: string, prop: string) => {
    const type = typeOf(definition.parameters.find(item => item.apiName === param)?.dataType.objectType);
    const property = type?.properties?.find(item => item.apiName === prop);
    return property ? resourceLabel(property) : prop;
  };
  const operand = (value: Parameters<typeof describeOperand>[0]) =>
    describeOperand(value, {
      parameter: paramLabel,
      property: (param, prop) => actionText.ofObject(paramLabel(param), propLabel(param, prop)),
      context: actionText.operandContext,
    });
  return (
    <div className="kinetic-details">
      <section className="kinetic-panel">
        <header>
          <h2>{actionText.parameters}</h2>
          <span className="tw-count">{params.length}</span>
          <a href={route(profile, 'actions', { action: definition.apiName })}>{actionText.start} →</a>
        </header>
        <table className="tw-mini-table">
          <thead>
            <tr>
              <th>{actionText.paramColumns.name}</th>
              <th>{actionText.paramColumns.api}</th>
              <th>{actionText.paramColumns.type}</th>
              <th>{actionText.paramColumns.constraints}</th>
            </tr>
          </thead>
          <tbody>
            {params.map(param => (
              <tr key={param.apiName}>
                <td>
                  {param.displayName || param.apiName}
                  {param.visibility === 'hidden' && (
                    <Tag minimal className="kinetic-tag">
                      {actionText.hidden}
                    </Tag>
                  )}
                </td>
                <td>
                  <code>{param.apiName}</code>
                </td>
                <td>{typeText(param, all)}</td>
                <td className="kinetic-constraints">{constraintText(param)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section className="kinetic-panel">
        <header>
          <h2>{actionText.rules}</h2>
          <span className="tw-count">{definition.rules.length}</span>
        </header>
        <ul className="kinetic-list">
          {definition.rules.map((rule, index) => (
            <li key={index}>
              <RuleView rule={rule} definition={definition} all={all} />
            </li>
          ))}
        </ul>
      </section>
      <section className="kinetic-panel">
        <header>
          <h2>{actionText.criteria}</h2>
          <span className="tw-count">{definition.submissionCriteria.all.length}</span>
        </header>
        {definition.submissionCriteria.all.length ? (
          <ul className="kinetic-list">
            {definition.submissionCriteria.all.map((condition, index) => (
              <li key={index} className="kinetic-condition">
                <span>
                  {operand(condition.left)} <strong>{actionText.operators[condition.op]}</strong>{' '}
                  {operand(condition.right)}
                </span>
                <small>{condition.failureMessage}</small>
              </li>
            ))}
          </ul>
        ) : (
          <p className="tw-empty">{actionText.noCriteria}</p>
        )}
      </section>
    </div>
  );
}

export function FunctionDetails({ definition, all }: { definition: FunctionDefinition; all: Resource[] }) {
  const { identity, resources } = useWorkspace();
  // 运行只针对已合并的定义：草稿里的新函数或新实现版本合并后才可调用。
  const committed = resources?.find(doc => doc.rid === definition.rid);
  const runnable = isFunction(committed) ? committed : undefined;
  const target = objectParameter(definition);
  const type = all.find(doc => doc.kind === 'objectType' && doc.apiName === target?.dataType.objectType);
  const label = (kind: 'parameter' | 'property', name: string) =>
    kind === 'parameter'
      ? definition.parameters.find(param => param.apiName === name)?.displayName || name
      : type?.properties?.find(prop => prop.apiName === name)
        ? resourceLabel(type.properties.find(prop => prop.apiName === name)!)
        : name;
  const versions = runnableVersions(definition);
  const history = functionReleases(definition);
  const canRun = identity.operations.includes('functions:run') && identity.operations.includes('instances:read');
  return (
    <div className="kinetic-details">
      <section className="kinetic-panel">
        <header>
          <h2>{functionText.signature}</h2>
          <code className="kinetic-version">{definition.signatureVersion}</code>
        </header>
        {definition.parameters.length > 0 ? (
          <table className="tw-mini-table">
            <thead>
              <tr>
                <th>{actionText.paramColumns.name}</th>
                <th>{actionText.paramColumns.api}</th>
                <th>{actionText.paramColumns.type}</th>
                <th>{actionText.paramColumns.constraints}</th>
                <th>{functionText.paramNote}</th>
              </tr>
            </thead>
            <tbody>
              {definition.parameters.map(param => (
                <tr key={param.apiName}>
                  <td>{param.displayName || param.apiName}</td>
                  <td>
                    <code>{param.apiName}</code>
                  </td>
                  <td>{typeText(param, all)}</td>
                  <td className="kinetic-constraints">{constraintText(param)}</td>
                  <td>{param.description || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="tw-empty">{functionText.noParameters}</p>
        )}
        <p className="kinetic-returns">
          {functionText.returns}
          <span>{returnsLabel(definition.returns)}</span>
        </p>
        {definition.returns.fields && <ReturnFields fields={definition.returns.fields} all={all} />}
      </section>
      <section className="kinetic-panel">
        <header>
          <h2>{functionText.expression}</h2>
          {definition.implementationVersion ? (
            <code className="kinetic-version">{definition.implementationVersion}</code>
          ) : (
            <Tag minimal>{functionText.registeredOnly}</Tag>
          )}
          {definition.implementationState === 'trusted' && (
            <Tag minimal intent="primary">
              {functionText.trusted}
            </Tag>
          )}
        </header>
        {definition.expression ? (
          <pre className="kinetic-formula">{formatExpression(definition.expression, label, relationLabel(all))}</pre>
        ) : definition.trustedImplementation ? (
          <dl className="kinetic-trusted-info">
            <dt>{functionText.trustedId}</dt>
            <dd>
              <code>{definition.trustedImplementation.id}</code>
              <span className="muted">{functionText.trustedNote}</span>
            </dd>
            <dt>{functionText.digest}</dt>
            <dd>
              <code title={definition.trustedImplementation.digest}>
                {definition.trustedImplementation.digest.slice(0, 24)}…
              </code>
            </dd>
            {definition.trustedImplementation.inputs && (
              <>
                <dt>{functionText.declaredReads}</dt>
                <dd className="kinetic-reads">
                  <DeclaredReads
                    inputs={definition.trustedImplementation.inputs}
                    all={all}
                    parameter={name => label('parameter', name)}
                  />
                </dd>
              </>
            )}
          </dl>
        ) : (
          <p className="tw-empty">{functionText.registeredOnly}</p>
        )}
        {history.length > 0 && (
          <table className="tw-mini-table">
            <thead>
              <tr>
                <th>{functionText.signatureVersion}</th>
                <th>{functionText.implementationVersion}</th>
                <th colSpan={2}>{functionText.expression}</th>
              </tr>
            </thead>
            <tbody>
              {history.map(release => (
                <tr key={`${release.signatureVersion}:${release.implementationVersion ?? '-'}`}>
                  <td>
                    <code>{release.signatureVersion}</code>
                  </td>
                  <td>
                    <code>{release.implementationVersion ?? '—'}</code>
                  </td>
                  <td colSpan={2} title={formatExpression(release.expression, label)}>
                    {formatExpression(release.expression, label)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {versions.length > 0 && (
        <section className="kinetic-panel">
          <header>
            <h2>{functionText.runTitle}</h2>
          </header>
          <div className="kinetic-run">
            {runnable ? (
              <FunctionRunner definition={runnable} canRun={canRun} initiallyOpen />
            ) : (
              <p className="muted">{functionText.mergeToRun}</p>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

function typeText(param: ActionParameter, all: Resource[]) {
  if (param.dataType.base === 'objectRef') {
    const type = all.find(doc => doc.kind === 'objectType' && doc.apiName === param.dataType.objectType);
    return (
      <span className="kinetic-object-type">
        <Icon icon="cube" size={12} />
        {type ? resourceLabel(type) : param.dataType.objectType}
      </span>
    );
  }
  return `${actionText.parameterTypes[param.dataType.base] ?? param.dataType.base}${param.dataType.array ? '[]' : ''}`;
}

function constraintText(param: ActionParameter) {
  const parts = [param.required ? actionText.required : actionText.optional];
  if (param.defaultValue) parts.push(actionText.defaultValue(JSON.stringify(param.defaultValue.literal)));
  const v = param.validation ?? {};
  if (v.allowedValues?.length)
    parts.push(
      actionText.constraint.allowed(v.allowedValues.map(code => codeOption(code, param.valueLabels).label).join('、')),
    );
  if (v.minimum !== undefined) parts.push(`≥ ${v.minimum}`);
  if (v.maximum !== undefined) parts.push(`≤ ${v.maximum}`);
  if (v.maxScale !== undefined) parts.push(actionText.constraint.maxScale(v.maxScale));
  if (v.minLength !== undefined) parts.push(actionText.constraint.minLength(v.minLength));
  if (v.maxLength !== undefined) parts.push(actionText.constraint.maxLength(v.maxLength));
  if (v.pattern) parts.push(actionText.constraint.pattern(v.pattern));
  return parts.join(' · ');
}

/** 一条规则的可读形式：按种类说清楚改哪个对象、哪个属性或关系，函数规则写明函数、版本、参数绑定与写入目标。 */
function RuleView({ rule, definition, all }: { rule: ActionRule; definition: ActionTypeDefinition; all: Resource[] }) {
  const { profile } = useWorkspace();
  const paramLabel = (name: string | null) =>
    name === null
      ? actionText.clearTarget
      : definition.parameters.find(param => param.apiName === name)?.displayName || name;
  const typeOfParam = (name: string) =>
    all.find(
      doc =>
        doc.kind === 'objectType' &&
        doc.apiName === definition.parameters.find(param => param.apiName === name)?.dataType.objectType,
    );
  const propLabel = (param: string, prop: string) => {
    const property = typeOfParam(param)?.properties?.find(item => item.apiName === prop);
    return property ? resourceLabel(property) : prop;
  };
  const linkLabel = (apiName: string) => {
    const link = all.find(doc => doc.kind === 'linkType' && doc.apiName === apiName);
    return link ? resourceLabel(link) : apiName;
  };
  const kindTag = <Tag minimal>{actionText.ruleKinds[rule.kind] ?? rule.kind}</Tag>;
  if (rule.kind === 'modifyObject' || rule.kind === 'createObject') {
    const type = typeOfParam(rule.targetParameter);
    return (
      <>
        <div className="kinetic-rule-head">
          {kindTag}
          <span>{paramLabel(rule.targetParameter)}</span>
          {type && <a href={route(profile, 'catalog', { kind: 'objectType', rid: type.rid })}>{resourceLabel(type)}</a>}
          {rule.kind === 'createObject' && rule.generatedPrimaryKey && (
            <span className="muted">{actionText.generatedKey(rule.generatedPrimaryKey.prefix)}</span>
          )}
        </div>
        {Object.keys(rule.set ?? {}).length > 0 && (
          <table className="kinetic-assignments">
            <tbody>
              {Object.entries(rule.set ?? {}).map(([prop, value]) => (
                <tr key={prop}>
                  <td>
                    {propLabel(rule.targetParameter, prop)}
                    <code>{prop}</code>
                  </td>
                  <td className="kinetic-arrow">{actionText.setTo}</td>
                  <td>
                    {'parameter' in value
                      ? actionText.fromParameter(paramLabel(value.parameter))
                      : 'literal' in value
                        ? actionText.literal(JSON.stringify(value.literal))
                        : describeOperand(value, {
                            parameter: paramLabel,
                            property: (param, prop) => actionText.ofObject(paramLabel(param), propLabel(param, prop)),
                            context: actionText.operandContext,
                          })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </>
    );
  }
  if (rule.kind === 'deleteObject')
    return (
      <div className="kinetic-rule-head">
        {kindTag}
        <span>{actionText.deleteTarget(paramLabel(rule.targetParameter))}</span>
      </div>
    );
  if (rule.kind === 'setForeignKey')
    return (
      <div className="kinetic-rule-head">
        {kindTag}
        <span>{linkLabel(rule.linkType)}</span>
        <span className="muted">
          {actionText.foreignKey(paramLabel(rule.ownerParameter), paramLabel(rule.targetParameter))}
        </span>
      </div>
    );
  if (rule.kind === 'addLink' || rule.kind === 'removeLink')
    return (
      <div className="kinetic-rule-head">
        {kindTag}
        <span>{linkLabel(rule.linkType)}</span>
        <span className="muted">
          {paramLabel(rule.sourceParameter)} ↔ {paramLabel(rule.targetParameter)}
        </span>
      </div>
    );
  const fn = all.find(doc => doc.kind === 'functionSignature' && doc.apiName === rule.function);
  return (
    <>
      <div className="kinetic-rule-head">
        {kindTag}
        {fn ? (
          <a href={route(profile, 'catalog', { kind: 'functionSignature', rid: fn.rid })}>{resourceLabel(fn)}</a>
        ) : (
          <code>{rule.function}</code>
        )}
        <code>{rule.implementationVersion}</code>
      </div>
      <table className="kinetic-assignments">
        <tbody>
          {Object.entries(rule.arguments).map(([fnParam, actionParam]) => (
            <tr key={fnParam}>
              <td>
                <code>{fnParam}</code>
              </td>
              <td className="kinetic-arrow">{actionText.boundTo}</td>
              <td>{paramLabel(actionParam)}</td>
            </tr>
          ))}
          <tr>
            <td>{actionText.writeTo}</td>
            <td className="kinetic-arrow">→</td>
            <td>
              {paramLabel(rule.targetParameter)} · {propLabel(rule.targetParameter, rule.property)}
              <code>{rule.property}</code>
            </td>
          </tr>
          {rule.booleanValues && (
            <tr>
              <td>{actionText.booleanMap}</td>
              <td className="kinetic-arrow" />
              <td>
                {actionText.booleanValues(
                  JSON.stringify(rule.booleanValues.onTrue),
                  JSON.stringify(rule.booleanValues.onFalse),
                )}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}
