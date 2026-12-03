import { Button, Checkbox, FormGroup, HTMLSelect, InputGroup } from '@blueprintjs/core';
import type { ReactNode } from 'react';
import { resourceLabel } from '@/lib/text/displayLabels';
import { isFunction, runnableVersions } from '@/lib/api/functionsApi';
import { RuleAssignments } from './RuleAssignments';
import type { ActionCondition, ActionOperand, ActionParameter, ActionRule, RuleKind } from '@/lib/api/actionsApi';
import type { Resource } from '@/lib/model/types';
import { actionText, editorText as text, functionText } from '@/lib/text/uiText';

type Props = { apiName: string; displayName: string }[];
export function RuleRow({
  rule,
  objectParams,
  parameters,
  others,
  propertiesOfParam,
  onChange,
  onRemove,
}: {
  rule: ActionRule;
  objectParams: ActionParameter[];
  parameters: ActionParameter[];
  others: Resource[];
  propertiesOfParam: (param: string) => Props;
  onChange: (rule: ActionRule) => void;
  onRemove: () => void;
}) {
  const links = others.filter(doc => doc.kind === 'linkType');
  // 改外键只适用于有“一”侧的链接（外键在多的一侧）；增删关联只适用于多对多链接。按种类先筛，免得配出必被拒绝的规则。
  const linkOf = (apiName: string) => links.find(link => link.apiName === apiName);
  const fkEnds = (link?: Resource) => {
    const owner = link?.targetToSource?.cardinality === 'ONE' ? link.target : link?.source;
    return { owner, other: owner === link?.target ? link?.source : link?.target };
  };
  // 两端都已有对应对象参数的链接排在前面，新规则默认选它。
  const fits = (a?: string, b?: string) =>
    Number(objectParams.some(param => param.dataType.objectType === a)) +
    Number(objectParams.some(param => param.dataType.objectType === b));
  const fkLinks = links
    .filter(link => link.sourceToTarget?.cardinality === 'ONE' || link.targetToSource?.cardinality === 'ONE')
    .sort((x, y) => fits(y.source, y.target) - fits(x.source, x.target));
  const manyLinks = links
    .filter(link => link.sourceToTarget?.cardinality === 'MANY' && link.targetToSource?.cardinality === 'MANY')
    .sort((x, y) => fits(y.source, y.target) - fits(x.source, x.target));
  const functions = others.filter(isFunction);
  // 可选的对象参数只能用在关系规则里，为空时跳过那条规则。
  const required = objectParams.filter(param => param.required);
  const firstObject = required[0]?.apiName ?? objectParams[0]?.apiName ?? '';
  const secondObject = objectParams.find(param => param.apiName !== firstObject)?.apiName ?? firstObject;
  // 只给端点类型相符的对象参数；一个都没有时退回全部，让人看到问题而不是空下拉。
  const paramsOf = (type?: string) => {
    const list = objectParams.filter(param => param.dataType.objectType === type);
    return list.length ? list : objectParams;
  };
  const paramOptions = (list: ActionParameter[]) =>
    list.map(param => ({
      value: param.apiName,
      label:
        (param.displayName || param.apiName) +
        (param.dataType.base === 'objectRef' && !param.required ? text.optionalMark : ''),
    }));
  const skipHint = (...names: (string | null)[]) =>
    names.some(name => parameters.some(param => param.apiName === name && !param.required)) ? text.skipHint : undefined;
  const linkOptions = (list: Resource[]) =>
    list.map(link => ({ value: link.apiName, label: `${resourceLabel(link)} · ${link.source} → ${link.target}` }));
  // 换规则种类时给出该种类的空白骨架，字段名与后端契约一致。
  const blank = (kind: RuleKind, targetParameter = firstObject): ActionRule => {
    switch (kind) {
      case 'modifyObject':
      case 'createObject':
        return { kind, targetParameter, set: {} };
      case 'deleteObject':
        return { kind, targetParameter: firstObject };
      case 'setForeignKey': {
        const link = fkLinks[0];
        const ends = fkEnds(link);
        return {
          kind,
          linkType: link?.apiName ?? '',
          ownerParameter: paramsOf(ends.owner)[0]?.apiName ?? firstObject,
          targetParameter: paramsOf(ends.other)[0]?.apiName ?? secondObject,
        };
      }
      case 'addLink':
      case 'removeLink': {
        const link = manyLinks[0];
        return {
          kind,
          linkType: link?.apiName ?? '',
          sourceParameter: paramsOf(link?.source)[0]?.apiName ?? firstObject,
          targetParameter: paramsOf(link?.target)[0]?.apiName ?? secondObject,
        };
      }
      case 'function': {
        const fn = functions[0];
        return {
          kind,
          function: fn?.apiName ?? '',
          implementationVersion: fn ? (runnableVersions(fn)[0]?.implementationVersion ?? '') : '',
          arguments: {},
          targetParameter: firstObject,
          property: '',
        };
      }
    }
  };
  const kindSelect = (
    <FormGroup label={text.ruleKind}>
      <HTMLSelect
        value={rule.kind}
        onChange={event => onChange(blank(event.target.value as RuleKind))}
        options={(
          [
            'modifyObject',
            'createObject',
            'deleteObject',
            'setForeignKey',
            'addLink',
            'removeLink',
            'function',
          ] as RuleKind[]
        ).map(kind => ({ value: kind, label: actionText.ruleKinds[kind] }))}
      />
    </FormGroup>
  );
  let body: ReactNode;
  if (rule.kind === 'modifyObject' || rule.kind === 'createObject') {
    body = (
      <>
        <FormGroup label={text.ruleTarget}>
          <HTMLSelect
            value={rule.targetParameter}
            onChange={event => onChange(blank(rule.kind, event.target.value))}
            options={paramOptions(rule.kind === 'createObject' ? objectParams : required)}
          />
        </FormGroup>
        <RuleAssignments rule={rule} parameters={parameters} others={others} onChange={onChange} />
      </>
    );
  } else if (rule.kind === 'deleteObject') {
    body = (
      <FormGroup label={text.ruleTarget} helperText={text.deleteHint}>
        <HTMLSelect
          value={rule.targetParameter}
          onChange={event => onChange({ ...rule, targetParameter: event.target.value })}
          options={paramOptions(required)}
        />
      </FormGroup>
    );
  } else if (rule.kind === 'setForeignKey') {
    const ends = fkEnds(linkOf(rule.linkType));
    body = (
      <>
        <FormGroup label={text.linkType} helperText={fkLinks.length ? text.fkHelp : text.noFkLinks}>
          <HTMLSelect
            value={rule.linkType}
            onChange={event => {
              const next = fkEnds(linkOf(event.target.value));
              onChange({
                ...rule,
                linkType: event.target.value,
                ownerParameter: paramsOf(next.owner)[0]?.apiName ?? rule.ownerParameter,
                targetParameter: paramsOf(next.other)[0]?.apiName ?? rule.targetParameter,
              });
            }}
            options={linkOptions(fkLinks)}
          />
        </FormGroup>
        <div className="form-pair">
          <FormGroup label={text.ownerParameter} helperText={text.ownerHelp}>
            <HTMLSelect
              value={rule.ownerParameter}
              onChange={event => onChange({ ...rule, ownerParameter: event.target.value })}
              options={paramOptions(paramsOf(ends.owner))}
            />
          </FormGroup>
          <FormGroup label={text.targetParameter}>
            <HTMLSelect
              value={rule.targetParameter ?? ''}
              onChange={event => onChange({ ...rule, targetParameter: event.target.value || null })}
              options={[{ value: '', label: actionText.clearTarget }, ...paramOptions(paramsOf(ends.other))]}
            />
          </FormGroup>
        </div>
        {skipHint(rule.ownerParameter, rule.targetParameter) && <p className="kinetic-hint">{text.skipHint}</p>}
      </>
    );
  } else if (rule.kind === 'addLink' || rule.kind === 'removeLink') {
    const link = linkOf(rule.linkType);
    body = (
      <>
        <FormGroup label={text.linkType} helperText={manyLinks.length ? text.manyHelp : text.noManyLinks}>
          <HTMLSelect
            value={rule.linkType}
            onChange={event => {
              const next = linkOf(event.target.value);
              onChange({
                ...rule,
                linkType: event.target.value,
                sourceParameter: paramsOf(next?.source)[0]?.apiName ?? rule.sourceParameter,
                targetParameter: paramsOf(next?.target)[0]?.apiName ?? rule.targetParameter,
              });
            }}
            options={linkOptions(manyLinks)}
          />
        </FormGroup>
        <div className="form-pair">
          <FormGroup label={text.sourceParameter}>
            <HTMLSelect
              value={rule.sourceParameter}
              onChange={event => onChange({ ...rule, sourceParameter: event.target.value })}
              options={paramOptions(paramsOf(link?.source))}
            />
          </FormGroup>
          <FormGroup label={text.targetParameter}>
            <HTMLSelect
              value={rule.targetParameter}
              onChange={event => onChange({ ...rule, targetParameter: event.target.value })}
              options={paramOptions(paramsOf(link?.target))}
            />
          </FormGroup>
        </div>
        {rule.kind === 'addLink' && skipHint(rule.sourceParameter, rule.targetParameter) && (
          <p className="kinetic-hint">{text.skipHint}</p>
        )}
      </>
    );
  } else {
    const fn = functions.find(item => item.apiName === rule.function);
    const versions = fn ? runnableVersions(fn) : [];
    const properties = propertiesOfParam(rule.targetParameter);
    body = (
      <>
        <div className="form-pair">
          <FormGroup label={text.functionName}>
            <HTMLSelect
              value={rule.function}
              onChange={event => {
                const next = functions.find(item => item.apiName === event.target.value);
                onChange({
                  ...rule,
                  function: event.target.value,
                  implementationVersion: next ? (runnableVersions(next)[0]?.implementationVersion ?? '') : '',
                  arguments: {},
                });
              }}
              options={functions.map(item => ({
                value: item.apiName,
                label: `${resourceLabel(item)} · ${item.apiName}`,
              }))}
            />
          </FormGroup>
          <FormGroup label={functionText.implementationVersion}>
            <HTMLSelect
              value={rule.implementationVersion}
              onChange={event => onChange({ ...rule, implementationVersion: event.target.value })}
              options={versions.map(item => ({
                value: item.implementationVersion!,
                label: item.implementationVersion!,
              }))}
            />
          </FormGroup>
        </div>
        {fn && (
          <table className="kinetic-assign-editor">
            <thead>
              <tr>
                <th>{text.functionParameter}</th>
                <th>{text.boundParameter}</th>
              </tr>
            </thead>
            <tbody>
              {fn.parameters.map(param => (
                <tr key={param.apiName}>
                  <td>
                    <code>{param.apiName}</code>{' '}
                    <small className="muted">
                      {param.dataType.objectType ?? param.dataType.base}
                      {param.required ? ` · ${actionText.required}` : ''}
                    </small>
                  </td>
                  <td>
                    <HTMLSelect
                      value={rule.arguments[param.apiName] ?? ''}
                      onChange={event =>
                        onChange({
                          ...rule,
                          arguments: event.target.value
                            ? { ...rule.arguments, [param.apiName]: event.target.value }
                            : Object.fromEntries(
                                Object.entries(rule.arguments).filter(([key]) => key !== param.apiName),
                              ),
                        })
                      }
                      options={[
                        { value: '', label: '—' },
                        ...paramOptions(
                          parameters.filter(item =>
                            param.dataType.base === 'objectRef'
                              ? item.dataType.objectType === param.dataType.objectType
                              : item.dataType.base !== 'objectRef',
                          ),
                        ),
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="form-pair">
          <FormGroup label={text.ruleTarget}>
            <HTMLSelect
              value={rule.targetParameter}
              onChange={event => onChange({ ...rule, targetParameter: event.target.value, property: '' })}
              options={paramOptions(required)}
            />
          </FormGroup>
          <FormGroup label={text.writeProperty}>
            <HTMLSelect
              value={rule.property}
              onChange={event => onChange({ ...rule, property: event.target.value })}
              options={[
                { value: '', label: '—' },
                ...properties.map(prop => ({ value: prop.apiName, label: `${prop.displayName} · ${prop.apiName}` })),
              ]}
            />
          </FormGroup>
        </div>
        <Checkbox
          checked={!!rule.booleanValues}
          onChange={event =>
            onChange(
              event.currentTarget.checked
                ? { ...rule, booleanValues: { onTrue: '', onFalse: '' } }
                : (({ booleanValues: _drop, ...rest }) => {
                    void _drop;
                    return rest;
                  })(rule),
            )
          }
        >
          {text.booleanMapping}
        </Checkbox>
        {rule.booleanValues && (
          <div className="form-pair">
            <FormGroup label={text.onTrue}>
              <InputGroup
                value={String(rule.booleanValues.onTrue ?? '')}
                onChange={event =>
                  onChange({ ...rule, booleanValues: { ...rule.booleanValues!, onTrue: event.target.value } })
                }
              />
            </FormGroup>
            <FormGroup label={text.onFalse}>
              <InputGroup
                value={String(rule.booleanValues.onFalse ?? '')}
                onChange={event =>
                  onChange({ ...rule, booleanValues: { ...rule.booleanValues!, onFalse: event.target.value } })
                }
              />
            </FormGroup>
          </div>
        )}
      </>
    );
  }
  return (
    <div className="kinetic-row">
      <div className="kinetic-row-fields">
        {kindSelect}
        {body}
      </div>
      <Button variant="minimal" icon="trash" aria-label={text.removeRow} onClick={onRemove} />
    </div>
  );
}

function OperandEditor({
  operand,
  parameters,
  propertiesOf,
  onChange,
}: {
  operand: ActionOperand;
  parameters: ActionParameter[];
  propertiesOf: (param: string) => { apiName: string; displayName: string }[];
  onChange: (operand: ActionOperand) => void;
}) {
  const kind =
    'literal' in operand
      ? 'literal'
      : 'parameter' in operand
        ? 'parameter'
        : 'context' in operand
          ? 'context'
          : 'objectProperty';
  const objectParams = parameters.filter(param => param.dataType.base === 'objectRef');
  return (
    <div className="kinetic-operand">
      <HTMLSelect
        value={kind}
        onChange={event => {
          const next = event.target.value;
          onChange(
            next === 'literal'
              ? { literal: '' }
              : next === 'parameter'
                ? { parameter: parameters[0]?.apiName ?? '' }
                : next === 'context'
                  ? { context: 'role' }
                  : {
                      objectProperty: {
                        parameter: objectParams[0]?.apiName ?? '',
                        property: propertiesOf(objectParams[0]?.apiName ?? '')[0]?.apiName ?? '',
                      },
                    },
          );
        }}
        options={[
          { value: 'parameter', label: text.fromParameter },
          { value: 'objectProperty', label: text.fromObjectProperty },
          { value: 'context', label: text.fromContext },
          { value: 'literal', label: text.fromLiteral },
        ]}
      />
      {kind === 'literal' && (
        <InputGroup
          value={String((operand as { literal: unknown }).literal ?? '')}
          onChange={event =>
            onChange({
              literal:
                event.target.value === 'true'
                  ? true
                  : event.target.value === 'false'
                    ? false
                    : /^-?\d+(\.\d+)?$/.test(event.target.value)
                      ? Number(event.target.value)
                      : event.target.value,
            })
          }
        />
      )}
      {kind === 'parameter' && (
        <HTMLSelect
          value={(operand as { parameter: string }).parameter}
          onChange={event => onChange({ parameter: event.target.value })}
          options={parameters.map(param => ({ value: param.apiName, label: param.displayName || param.apiName }))}
        />
      )}
      {kind === 'context' && (
        <HTMLSelect
          value={(operand as { context: string }).context}
          onChange={event => onChange({ context: event.target.value as 'role' })}
          options={Object.entries(actionText.operandContext).map(([value, label]) => ({ value, label }))}
        />
      )}
      {kind === 'objectProperty' && (
        <>
          {(() => {
            const ref = (operand as { objectProperty: { parameter: string; property: string } }).objectProperty;
            return (
              <>
                <HTMLSelect
                  value={ref.parameter}
                  onChange={event =>
                    onChange({
                      objectProperty: {
                        parameter: event.target.value,
                        property: propertiesOf(event.target.value)[0]?.apiName ?? '',
                      },
                    })
                  }
                  options={objectParams.map(param => ({
                    value: param.apiName,
                    label: param.displayName || param.apiName,
                  }))}
                />
                <HTMLSelect
                  value={ref.property}
                  onChange={event => onChange({ objectProperty: { ...ref, property: event.target.value } })}
                  options={propertiesOf(ref.parameter).map(prop => ({
                    value: prop.apiName,
                    label: `${prop.displayName} · ${prop.apiName}`,
                  }))}
                />
              </>
            );
          })()}
        </>
      )}
    </div>
  );
}

export function ConditionRow({
  condition,
  parameters,
  propertiesOf,
  onChange,
  onRemove,
}: {
  condition: ActionCondition;
  parameters: ActionParameter[];
  propertiesOf: (param: string) => { apiName: string; displayName: string }[];
  onChange: (condition: ActionCondition) => void;
  onRemove: () => void;
}) {
  return (
    <div className="kinetic-row">
      <div className="kinetic-row-fields">
        <div className="kinetic-condition-editor">
          <OperandEditor
            operand={condition.left}
            parameters={parameters}
            propertiesOf={propertiesOf}
            onChange={left => onChange({ ...condition, left })}
          />
          <HTMLSelect
            value={condition.op}
            onChange={event => onChange({ ...condition, op: event.target.value as ActionCondition['op'] })}
            options={Object.entries(actionText.operators).map(([value, label]) => ({ value, label }))}
          />
          <OperandEditor
            operand={condition.right}
            parameters={parameters}
            propertiesOf={propertiesOf}
            onChange={right => onChange({ ...condition, right })}
          />
        </div>
        <FormGroup label={text.failureMessage} helperText={text.failureHelp}>
          <InputGroup
            value={condition.failureMessage}
            maxLength={500}
            onChange={event => onChange({ ...condition, failureMessage: event.target.value })}
          />
        </FormGroup>
      </div>
      <Button variant="minimal" icon="trash" aria-label={text.removeRow} onClick={onRemove} />
    </div>
  );
}
