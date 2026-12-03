import { Button, Checkbox, FormGroup, HTMLSelect, InputGroup } from '@blueprintjs/core';
import { literalFor } from './kineticModel';
import { keyPrefix, operandKind, startOperand, type OperandKind } from './ruleModel';
import type { ActionOperand, ActionParameter, ActionRule } from '@/lib/api/actionsApi';
import type { Property, Resource } from '@/lib/model/types';
import { actionText, editorText as text } from '@/lib/text/uiText';
import { codeOption, labelsOf } from '@/lib/text/valueLabels';
import { allowedValuesOf } from '@/lib/model/valueTypeModel';

type Rule = Extract<ActionRule, { kind: 'modifyObject' | 'createObject' }>;

/** 修改或新建对象时逐个属性的取值：参数、已有对象的属性、提交信息或常量。 */
export function RuleAssignments({
  rule,
  parameters,
  others,
  onChange,
}: {
  rule: Rule;
  parameters: ActionParameter[];
  others: Resource[];
  onChange: (rule: Rule) => void;
}) {
  const typeOf = (param: string) =>
    others.find(
      doc =>
        doc.kind === 'objectType' &&
        doc.apiName === parameters.find(item => item.apiName === param)?.dataType.objectType,
    );
  const own = (type?: Resource) =>
    (type?.properties ?? []).filter((prop): prop is Property => !!prop.rid && !prop.derived);
  const target = typeOf(rule.targetParameter);
  // 新建时主键由目标参数或平台给出，不在这里赋值。
  const properties = own(target).filter(prop => prop.apiName !== target?.primaryKey);
  const set = rule.set ?? {};
  const entries = Object.entries(set);
  const free = properties.filter(prop => !(prop.apiName in set));
  const sources = parameters.filter(
    param =>
      (param.dataType.base === 'objectRef' && param.apiName !== rule.targetParameter) ||
      (rule.kind === 'modifyObject' && param.apiName === rule.targetParameter),
  );
  const same = (prop: Property | undefined, type: { base: string; array: boolean }) =>
    !prop || (prop.dataType.base === type.base && prop.dataType.array === type.array);
  const values = (prop?: Property) => {
    const all = parameters.filter(param => param.dataType.base !== 'objectRef');
    const fit = all.filter(param => same(prop, param.dataType));
    return fit.length ? fit : all;
  };
  const fields = (prop: Property | undefined, param: string) => {
    const all = own(typeOf(param));
    const fit = all.filter(item => same(prop, item.dataType));
    return fit.length ? fit : all;
  };
  const kinds = (prop?: Property): OperandKind[] => [
    ...(values(prop).length ? ['parameter' as const] : []),
    ...(sources.length ? ['objectProperty' as const] : []),
    ...(!prop || (prop.dataType.base === 'string' && !prop.dataType.array) ? ['actorId' as const] : []),
    ...(!prop || (prop.dataType.base === 'timestamp' && !prop.dataType.array) ? ['submittedAt' as const] : []),
    'literal',
  ];
  const start = (prop: Property | undefined, kind: OperandKind): ActionOperand =>
    startOperand(kind, {
      parameter: values(prop).find(param => param.apiName === prop?.apiName)?.apiName ?? values(prop)[0]?.apiName ?? '',
      source: sources[0]?.apiName ?? '',
      property: fields(prop, sources[0]?.apiName ?? '')[0]?.apiName ?? '',
      literal: prop ? literalFor(prop.dataType.base, '') : '',
    });
  const put = (index: number, name: string, operand: ActionOperand) =>
    onChange({
      ...rule,
      set: Object.fromEntries(entries.map(([key, value], i) => (i === index ? [name, operand] : [key, value]))),
    } as Rule);
  const add = (names: Property[]) =>
    onChange({
      ...rule,
      set: { ...set, ...Object.fromEntries(names.map(prop => [prop.apiName, start(prop, kinds(prop)[0])])) },
    } as Rule);
  const named = free.filter(prop =>
    parameters.some(param => param.apiName === prop.apiName && same(prop, param.dataType)),
  );
  return (
    <>
      {rule.kind === 'createObject' && <GeneratedKey rule={rule} target={target} onChange={onChange} />}
      {entries.length > 0 && (
        <table className="kinetic-assign-editor">
          <thead>
            <tr>
              <th>{actionText.property}</th>
              <th>{text.source}</th>
              <th>{text.sourceValue}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {entries.map(([name, operand], index) => {
              const prop = properties.find(item => item.apiName === name);
              const kind = operandKind(operand);
              return (
                <tr key={index}>
                  <td>
                    <HTMLSelect
                      aria-label={actionText.property}
                      value={name}
                      onChange={event => put(index, event.target.value, operand)}
                      options={[
                        { value: name, label: prop ? `${prop.displayName} · ${name}` : name },
                        ...free.map(item => ({ value: item.apiName, label: `${item.displayName} · ${item.apiName}` })),
                      ]}
                    />
                  </td>
                  <td>
                    <HTMLSelect
                      aria-label={text.source}
                      value={kind}
                      onChange={event => put(index, name, start(prop, event.target.value as OperandKind))}
                      options={[...new Set([...kinds(prop), kind])].map(item => ({
                        value: item,
                        label: text.operandKinds[item],
                      }))}
                    />
                  </td>
                  <td>
                    {'parameter' in operand ? (
                      <HTMLSelect
                        aria-label={text.sourceValue}
                        value={operand.parameter}
                        onChange={event => put(index, name, { parameter: event.target.value })}
                        options={options(values(prop))}
                      />
                    ) : 'objectProperty' in operand ? (
                      <div className="kinetic-pair">
                        <HTMLSelect
                          aria-label={text.fromObject}
                          value={operand.objectProperty.parameter}
                          onChange={event =>
                            put(index, name, {
                              objectProperty: {
                                parameter: event.target.value,
                                property: fields(prop, event.target.value)[0]?.apiName ?? '',
                              },
                            })
                          }
                          options={options(sources)}
                        />
                        <HTMLSelect
                          aria-label={text.fromObjectProperty}
                          value={operand.objectProperty.property}
                          onChange={event =>
                            put(index, name, {
                              objectProperty: { ...operand.objectProperty, property: event.target.value },
                            })
                          }
                          options={options(fields(prop, operand.objectProperty.parameter))}
                        />
                      </div>
                    ) : 'context' in operand ? (
                      <span className="muted">{text.contextNote[operand.context]}</span>
                    ) : (
                      <Literal
                        prop={prop}
                        others={others}
                        value={operand.literal}
                        onChange={literal => put(index, name, { literal })}
                      />
                    )}
                  </td>
                  <td>
                    <Button
                      small
                      variant="minimal"
                      icon="cross"
                      aria-label={text.removeRow}
                      onClick={() =>
                        onChange({ ...rule, set: Object.fromEntries(entries.filter((_, i) => i !== index)) } as Rule)
                      }
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="kinetic-add">
        <Button small icon="add" variant="minimal" disabled={!free.length} onClick={() => add(free.slice(0, 1))}>
          {text.addAssignment}
        </Button>
        {named.length > 1 && (
          <Button small variant="minimal" onClick={() => add(named)}>
            {text.addNamed(named.length)}
          </Button>
        )}
      </div>
    </>
  );
}

const options = (list: { apiName: string; displayName?: string | null }[]) =>
  list.map(item => ({ value: item.apiName, label: item.displayName || item.apiName }));

function Literal({
  prop,
  others,
  value,
  onChange,
}: {
  prop?: Property;
  others: Resource[];
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const base = prop?.dataType.base ?? 'string';
  const allowed = prop ? allowedValuesOf(prop, others) : [];
  if (base === 'boolean')
    return (
      <HTMLSelect
        aria-label={text.sourceValue}
        value={value === true ? 'true' : 'false'}
        onChange={event => onChange(event.target.value === 'true')}
        options={[
          { value: 'true', label: actionText.yes },
          { value: 'false', label: actionText.no },
        ]}
      />
    );
  if (allowed.length)
    return (
      <HTMLSelect
        aria-label={text.sourceValue}
        value={String(value ?? '')}
        onChange={event => onChange(allowed.find(item => String(item) === event.target.value) ?? '')}
        options={[{ value: '', label: '—' }, ...allowed.map(item => codeOption(item, labelsOf(prop)))]}
      />
    );
  return (
    <InputGroup
      aria-label={text.sourceValue}
      value={String(value ?? '')}
      onChange={event => onChange(literalFor(base, event.target.value))}
    />
  );
}

function GeneratedKey({
  rule,
  target,
  onChange,
}: {
  rule: Extract<Rule, { kind: 'createObject' }>;
  target?: Resource;
  onChange: (rule: Rule) => void;
}) {
  const key = target?.properties?.find(prop => prop.apiName === target.primaryKey);
  const possible = key?.dataType.base === 'string' && !key.dataType.array;
  const prefix = rule.generatedPrimaryKey?.prefix;
  const toggle = (on: boolean) => {
    const next = { ...rule };
    if (on) next.generatedPrimaryKey = { prefix: keyPrefix(target?.apiName ?? '') };
    else delete next.generatedPrimaryKey;
    onChange(next);
  };
  return (
    <div className="kinetic-key">
      <Checkbox
        checked={prefix !== undefined}
        disabled={!possible && prefix === undefined}
        onChange={event => toggle(event.currentTarget.checked)}
      >
        {text.generatedKey}
      </Checkbox>
      {prefix === undefined ? (
        <small className="muted">{possible || !target ? text.createHint : text.generatedNeedsString}</small>
      ) : (
        <FormGroup
          inline
          label={text.keyPrefix}
          helperText={/^[\w-]{1,64}$/.test(prefix) ? text.keyExample(prefix) : text.keyPrefixRule}
          intent={/^[\w-]{1,64}$/.test(prefix) ? 'none' : 'danger'}
        >
          <InputGroup
            value={prefix}
            maxLength={64}
            onChange={event => onChange({ ...rule, generatedPrimaryKey: { prefix: event.target.value } })}
          />
        </FormGroup>
      )}
    </div>
  );
}
