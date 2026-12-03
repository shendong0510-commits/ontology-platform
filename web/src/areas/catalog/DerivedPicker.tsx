import { Checkbox, FormGroup, HTMLSelect, InputGroup } from '@blueprintjs/core';
import { resourceLabel } from '@/lib/text/displayLabels';
import { isFunction, objectParameter, runnableVersions, type FunctionDefinition } from '@/lib/api/functionsApi';
import {
  objectProperties,
  type DerivedConfig,
  type DerivedInput,
  type Property,
  type Resource,
} from '@/lib/model/types';
import { derivedText as text } from '@/lib/text/uiText';
import '@/areas/catalog/derived.css';

/**
 * 属性编辑里的“由函数计算”：只列返回类型与属性一致、对象参数正是本类型的已发布函数。
 * 对象参数固定绑定当前对象；标量参数可取同对象的普通属性或常量。保存仍走改动单与人审。
 */
export function DerivedPicker({
  prop,
  owner,
  others,
  issue,
  locked,
  onChange,
}: {
  prop: Property;
  owner: Resource;
  others: Resource[];
  issue?: string;
  locked: boolean;
  onChange: (value: Property) => void;
}) {
  const functions = others
    .filter(isFunction)
    .filter(
      fn =>
        fn.returns?.base === prop.dataType.base &&
        !!fn.returns?.array === !!prop.dataType.array &&
        objectParameter(fn)?.dataType.objectType === owner.apiName &&
        runnableVersions(fn).length > 0,
    );
  const config = prop.derived ?? null;
  const fn = functions.find(item => item.apiName === config?.function);
  const scalars = objectProperties(owner).filter(item => item.rid !== prop.rid && !item.derived);
  const blank = (definition?: FunctionDefinition): DerivedConfig | null =>
    definition
      ? {
          function: definition.apiName,
          implementationVersion: runnableVersions(definition)[0]?.implementationVersion ?? '',
          inputs: Object.fromEntries(
            definition.parameters.flatMap(param => {
              if (param.dataType.base === 'objectRef') return [[param.apiName, { object: true } as DerivedInput]];
              const match = scalars.find(
                item => item.dataType.base === param.dataType.base && !!item.dataType.array === !!param.dataType.array,
              );
              return param.required && match ? [[param.apiName, { property: match.apiName } as DerivedInput]] : [];
            }),
          ),
        }
      : null;
  const setInput = (name: string, input?: DerivedInput) =>
    config &&
    onChange({
      ...prop,
      derived: {
        ...config,
        inputs: input
          ? { ...config.inputs, [name]: input }
          : Object.fromEntries(Object.entries(config.inputs).filter(([key]) => key !== name)),
      },
    });
  return (
    <div className="derived-picker" data-field={`properties/${prop.rid}/derived`}>
      <Checkbox
        checked={!!config}
        disabled={locked || (!config && !functions.length)}
        onChange={event => onChange({ ...prop, derived: event.currentTarget.checked ? blank(functions[0]) : null })}
      >
        {text.toggle}
      </Checkbox>
      {!config && !functions.length && <small>{text.noFunctions}</small>}
      {config && (
        <>
          <div className="form-pair">
            <FormGroup label={text.function}>
              <HTMLSelect
                value={config.function}
                disabled={locked}
                onChange={event =>
                  onChange({ ...prop, derived: blank(functions.find(item => item.apiName === event.target.value)) })
                }
                options={[
                  ...(fn ? [] : [{ value: config.function, label: config.function }]),
                  ...functions.map(item => ({
                    value: item.apiName,
                    label: `${resourceLabel(item)} · ${item.apiName}`,
                  })),
                ]}
              />
            </FormGroup>
            <FormGroup label={text.version}>
              <HTMLSelect
                value={config.implementationVersion}
                disabled={locked || !fn}
                onChange={event =>
                  onChange({ ...prop, derived: { ...config, implementationVersion: event.target.value } })
                }
                options={(fn ? runnableVersions(fn) : [{ implementationVersion: config.implementationVersion }]).map(
                  item => ({ value: item.implementationVersion!, label: item.implementationVersion! }),
                )}
              />
            </FormGroup>
          </div>
          {fn && (
            <table aria-label={text.binding}>
              <tbody>
                {fn.parameters.map(param => {
                  const input = config.inputs[param.apiName];
                  if (param.dataType.base === 'objectRef')
                    return (
                      <tr key={param.apiName}>
                        <td>
                          <code>{param.apiName}</code>
                        </td>
                        <td colSpan={2} className="muted">
                          {text.fixedObject}
                        </td>
                      </tr>
                    );
                  const mode = input && 'literal' in input ? 'literal' : input && 'property' in input ? 'property' : '';
                  const candidates = scalars.filter(
                    item =>
                      item.dataType.base === param.dataType.base && !!item.dataType.array === !!param.dataType.array,
                  );
                  return (
                    <tr key={param.apiName}>
                      <td>
                        <code>{param.apiName}</code>{' '}
                        <small>
                          {param.dataType.base}
                          {param.required ? '' : ' · 可选'}
                        </small>
                      </td>
                      <td>
                        <HTMLSelect
                          value={mode}
                          disabled={locked}
                          onChange={event =>
                            setInput(
                              param.apiName,
                              event.target.value === 'property'
                                ? { property: candidates[0]?.apiName ?? '' }
                                : event.target.value === 'literal'
                                  ? { literal: '' }
                                  : undefined,
                            )
                          }
                          options={[
                            ...(param.required ? [] : [{ value: '', label: '—' }]),
                            { value: 'property', label: text.fromProperty },
                            { value: 'literal', label: text.fromLiteral },
                          ]}
                        />
                      </td>
                      <td>
                        {mode === 'property' ? (
                          <HTMLSelect
                            value={(input as { property: string }).property}
                            disabled={locked}
                            onChange={event => setInput(param.apiName, { property: event.target.value })}
                            options={candidates.map(item => ({
                              value: item.apiName,
                              label: `${resourceLabel(item)} · ${item.apiName}`,
                            }))}
                          />
                        ) : mode === 'literal' ? (
                          <InputGroup
                            value={String((input as { literal: unknown }).literal ?? '')}
                            disabled={locked}
                            onChange={event => setInput(param.apiName, { literal: event.target.value })}
                          />
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          <small>{text.readOnlyNote}</small>
        </>
      )}
      {issue && (
        <small className="derived-reason" role="alert">
          {issue}
        </small>
      )}
    </div>
  );
}
