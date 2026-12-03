import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogFooter,
  FormGroup,
  HTMLSelect,
  InputGroup,
  TextArea,
} from '@blueprintjs/core';
import type { ReactNode } from 'react';
import type { ApiError } from '@/lib/api/api';
import { ErrorView } from '@/kit/components';
import { resourceLabel } from '@/lib/text/displayLabels';
import { literalFor, lowerName, valueBases, withoutKey } from './kineticModel';
import { nameError } from '@/lib/model/model';
import type { ActionParameter } from '@/lib/api/actionsApi';
import type { Resource } from '@/lib/model/types';
import { readCodes, writeCodes } from '@/lib/text/valueLabels';
import { actionText, editorText as text, ui } from '@/lib/text/uiText';
import '@/areas/kinetics/kinetics.css';

/** 行动类型与函数表单共用的部分：步骤框、基本信息、参数行、暂存和检查页。 */
export function Wizard({
  title,
  steps,
  step,
  setStep,
  busy,
  dirty,
  error,
  onClose,
  onStage,
  children,
  nextBlocked,
}: {
  title: string;
  steps: string[];
  step: number;
  setStep: (step: number) => void;
  busy: boolean;
  dirty: boolean;
  error?: ApiError;
  onClose: () => void;
  onStage: () => void;
  children: ReactNode;
  nextBlocked?: string;
}) {
  return (
    <Dialog
      isOpen
      title={title}
      onClose={onClose}
      className="resource-wizard"
      canOutsideClickClose={false}
      canEscapeKeyClose
      shouldReturnFocusOnClose
      isCloseButtonShown={false}
    >
      <div className="wizard-layout">
        <aside className="wizard-steps">
          <ol>
            {steps.map((label, index) => (
              <li key={label} className={index === step ? 'current-step' : ''}>
                <button type="button" onClick={() => setStep(index)} aria-current={index === step ? 'step' : undefined}>
                  <span>{index + 1}</span>
                  {label}
                </button>
              </li>
            ))}
          </ol>
          <div className="wizard-note">
            {dirty ? ui.dirty : text.notStaged}
            <br />
            {text.flow}
          </div>
        </aside>
        <section className="wizard-content">
          <div className="wizard-step-heading">
            <span className="eyebrow">{text.stepOf(step + 1, steps.length)}</span>
            <h2>{steps[step]}</h2>
          </div>
          {children}
          {nextBlocked && (
            <Callout intent="warning" className="kinetic-editor-block">
              {nextBlocked}
            </Callout>
          )}
          {error && <ErrorView error={error} retry={onStage} />}
        </section>
      </div>
      <DialogFooter
        className="wizard-footer"
        actions={
          <>
            <span className="form-state">{dirty ? ui.dirty : text.notStaged}</span>
            <Button disabled={busy} onClick={onClose}>
              {ui.cancel}
            </Button>
            {step > 0 && (
              <Button disabled={busy} onClick={() => setStep(step - 1)}>
                {text.previous}
              </Button>
            )}
            {step < steps.length - 1 ? (
              <Button intent="primary" disabled={!!nextBlocked} onClick={() => setStep(step + 1)}>
                {text.next}
              </Button>
            ) : (
              <Button intent="primary" loading={busy} disabled={!!nextBlocked} onClick={onStage}>
                {ui.stageAction}
              </Button>
            )}
          </>
        }
      />
    </Dialog>
  );
}

export function BasicFields({
  value,
  onChange,
  editing,
}: {
  value: Resource;
  onChange: (patch: Partial<Resource>) => void;
  editing: boolean;
}) {
  const apiProblem = value.apiName ? nameError(value.apiName, true) : '';
  return (
    <>
      <FormGroup label={text.displayName} labelFor="kinetic-name">
        <InputGroup
          id="kinetic-name"
          value={value.displayName}
          maxLength={120}
          onChange={event => onChange({ displayName: event.target.value })}
        />
      </FormGroup>
      <FormGroup
        label={text.apiName}
        labelFor="kinetic-api"
        helperText={apiProblem || (editing ? text.apiLocked : text.apiHelp)}
        intent={apiProblem ? 'danger' : 'none'}
      >
        <InputGroup
          id="kinetic-api"
          value={value.apiName}
          maxLength={100}
          readOnly={editing}
          onChange={event => onChange({ apiName: event.target.value })}
        />
      </FormGroup>
      <FormGroup label={text.description} labelFor="kinetic-description">
        <TextArea
          id="kinetic-description"
          fill
          rows={3}
          maxLength={4000}
          value={value.description}
          onChange={event => onChange({ description: event.target.value })}
        />
      </FormGroup>
      <FormGroup label={text.status} labelFor="kinetic-status">
        <HTMLSelect
          id="kinetic-status"
          value={value.status}
          onChange={event => onChange({ status: event.target.value })}
          options={[
            { value: 'experimental', label: text.statuses.experimental },
            { value: 'active', label: text.statuses.active },
            { value: 'deprecated', label: text.statuses.deprecated },
          ]}
        />
      </FormGroup>
    </>
  );
}

/** plain 用于函数：参数只有 API 名、类型和是否必填。 */
export function ParameterRows({
  parameters,
  onChange,
  objectTypes,
  plain,
  fixedFirst,
}: {
  parameters: ActionParameter[];
  onChange: (next: ActionParameter[]) => void;
  objectTypes: Resource[];
  plain?: boolean;
  fixedFirst?: boolean;
}) {
  const update = (index: number, patch: Partial<ActionParameter>) =>
    onChange(parameters.map((param, i) => (i === index ? { ...param, ...patch } : param)));
  return (
    <div className="kinetic-rows">
      {parameters.map((param, index) => {
        const nameProblem = param.apiName && !lowerName.test(param.apiName) ? text.lowerName : '';
        const isObject = param.dataType.base === 'objectRef';
        const locked = fixedFirst && index === 0;
        return (
          <div className="kinetic-row" key={index}>
            <span className="kinetic-row-index">{index + 1}</span>
            <div className="kinetic-row-fields">
              <div className="form-pair">
                {!plain && (
                  <FormGroup label={text.displayName}>
                    <InputGroup
                      value={param.displayName ?? ''}
                      onChange={event => update(index, { displayName: event.target.value })}
                    />
                  </FormGroup>
                )}
                <FormGroup label={text.apiName} helperText={nameProblem} intent={nameProblem ? 'danger' : 'none'}>
                  <InputGroup
                    value={param.apiName}
                    onChange={event => update(index, { apiName: event.target.value })}
                  />
                </FormGroup>
              </div>
              <div className="form-pair">
                <FormGroup label={text.type}>
                  <HTMLSelect
                    value={param.dataType.base}
                    disabled={locked}
                    onChange={event =>
                      update(index, {
                        dataType:
                          event.target.value === 'objectRef'
                            ? { base: 'objectRef', array: false, objectType: objectTypes[0]?.apiName ?? '' }
                            : {
                                base: event.target.value,
                                array: param.dataType.array && event.target.value !== 'objectRef',
                              },
                      })
                    }
                    options={[
                      ...(plain && !locked ? [] : [{ value: 'objectRef', label: actionText.parameterTypes.objectRef }]),
                      ...valueBases.map(base => ({ value: base, label: actionText.parameterTypes[base] ?? base })),
                    ]}
                  />
                </FormGroup>
                {isObject ? (
                  <FormGroup label={text.objectType}>
                    <HTMLSelect
                      value={param.dataType.objectType ?? ''}
                      onChange={event =>
                        update(index, { dataType: { base: 'objectRef', array: false, objectType: event.target.value } })
                      }
                      options={[
                        { value: '', label: '—' },
                        ...objectTypes.map(type => ({
                          value: type.apiName,
                          label: `${resourceLabel(type)} · ${type.apiName}`,
                        })),
                      ]}
                    />
                  </FormGroup>
                ) : (
                  !plain && (
                    <FormGroup label={text.defaultValue} helperText={text.defaultHelp}>
                      <InputGroup
                        value={param.defaultValue ? String(param.defaultValue.literal ?? '') : ''}
                        onChange={event =>
                          update(index, {
                            defaultValue:
                              event.target.value === ''
                                ? null
                                : { literal: literalFor(param.dataType.base, event.target.value) },
                          })
                        }
                      />
                    </FormGroup>
                  )
                )}
              </div>
              {!plain && !isObject && param.dataType.base === 'string' && (
                <FormGroup label={text.allowedValues} helperText={text.allowedHelp}>
                  <InputGroup
                    key={`${index}-codes`}
                    defaultValue={writeCodes(param.validation?.allowedValues ?? [], param.valueLabels)}
                    onChange={event => {
                      const { codes, labels } = readCodes(event.target.value);
                      update(index, {
                        validation: codes.length
                          ? { ...param.validation, allowedValues: codes }
                          : withoutKey(param.validation, 'allowedValues'),
                        valueLabels: labels,
                      });
                    }}
                  />
                </FormGroup>
              )}
              {!plain && !isObject && ['integer', 'double', 'decimal'].includes(param.dataType.base) && (
                <div className="form-pair">
                  <FormGroup label={text.minimum}>
                    <InputGroup
                      value={param.validation?.minimum === undefined ? '' : String(param.validation.minimum)}
                      onChange={event =>
                        update(index, {
                          validation:
                            event.target.value === ''
                              ? withoutKey(param.validation, 'minimum')
                              : {
                                  ...param.validation,
                                  minimum: literalFor(param.dataType.base, event.target.value) as number,
                                },
                        })
                      }
                    />
                  </FormGroup>
                  <FormGroup label={text.maximum}>
                    <InputGroup
                      value={param.validation?.maximum === undefined ? '' : String(param.validation.maximum)}
                      onChange={event =>
                        update(index, {
                          validation:
                            event.target.value === ''
                              ? withoutKey(param.validation, 'maximum')
                              : {
                                  ...param.validation,
                                  maximum: literalFor(param.dataType.base, event.target.value) as number,
                                },
                        })
                      }
                    />
                  </FormGroup>
                </div>
              )}
              <div className="kinetic-row-checks">
                <Checkbox
                  checked={param.required}
                  disabled={locked}
                  onChange={event => update(index, { required: event.currentTarget.checked })}
                >
                  {actionText.required}
                </Checkbox>
                {!isObject && (
                  <Checkbox
                    checked={param.dataType.array}
                    onChange={event =>
                      update(index, { dataType: { ...param.dataType, array: event.currentTarget.checked } })
                    }
                  >
                    {text.array}
                  </Checkbox>
                )}
              </div>
            </div>
            {!locked && (
              <Button
                variant="minimal"
                icon="trash"
                aria-label={text.removeRow}
                onClick={() => onChange(parameters.filter((_, i) => i !== index))}
              />
            )}
          </div>
        );
      })}
      <Button
        icon="add"
        variant="minimal"
        onClick={() =>
          onChange([
            ...parameters,
            {
              apiName: `param${parameters.length + 1}`,
              ...(plain ? {} : { displayName: '' }),
              required: false,
              dataType: { base: 'string', array: false },
            },
          ])
        }
      >
        {text.addParameter}
      </Button>
    </div>
  );
}

export function ReviewSummary({ rows, value }: { rows: [string, string][]; value: Resource }) {
  return (
    <div className="kinetic-review">
      <dl>
        {rows.map(([label, content]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{content}</dd>
          </div>
        ))}
      </dl>
      <p className="kinetic-hint">{text.reviewHint}</p>
      <details>
        <summary>{text.definitionJson}</summary>
        <pre>{JSON.stringify(value, null, 2)}</pre>
      </details>
    </div>
  );
}
