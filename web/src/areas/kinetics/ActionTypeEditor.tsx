import { Button } from '@blueprintjs/core';
import { useState } from 'react';
import { ConditionRow, RuleRow } from './ActionRuleRow';
import { BasicFields, ParameterRows, ReviewSummary, Wizard } from './KineticForm';
import { lowerName } from './kineticModel';
import { nameError } from '@/lib/model/model';
import { useDirty } from '@/lib/state/router';
import { useStage } from './useStage';
import type { ActionTypeDefinition } from '@/lib/api/actionsApi';
import type { Resource } from '@/lib/model/types';
import { actionText, editorText as text } from '@/lib/text/uiText';

export function ActionTypeEditor({
  initial,
  editing,
  others,
  onClose,
}: {
  initial: ActionTypeDefinition;
  editing: boolean;
  others: Resource[];
  onClose: () => void;
}) {
  const [value, setValue] = useState<ActionTypeDefinition>(() => structuredClone(initial));
  const [step, setStep] = useState(0);
  const dirty = JSON.stringify(value) !== JSON.stringify(initial);
  useDirty(dirty);
  const { busy, error, run } = useStage(onClose);
  const objectTypes = others.filter(doc => doc.kind === 'objectType');
  const objectParams = value.parameters.filter(param => param.dataType.base === 'objectRef');
  const required = objectParams.filter(param => param.required);
  const steps = [text.stepBasics, actionText.parameters, actionText.rules, actionText.criteria, text.stepReview];
  const patch = (next: Partial<ActionTypeDefinition>) => setValue(previous => ({ ...previous, ...next }));
  const problem = actionProblem(value, step);
  const propertiesOf = (param: string) =>
    objectTypes
      .find(type => type.apiName === value.parameters.find(item => item.apiName === param)?.dataType.objectType)
      ?.properties?.filter(prop => 'rid' in prop) ?? [];
  return (
    <Wizard
      title={text.title(editing, actionText.actionTypes)}
      steps={steps}
      step={step}
      setStep={setStep}
      busy={busy}
      dirty={dirty}
      error={error}
      onClose={onClose}
      onStage={() =>
        void run({ ...value, parameterOrder: value.parameters.map(param => param.apiName) } as Resource, editing)
      }
      nextBlocked={problem}
    >
      {step === 0 && (
        <BasicFields value={value} editing={editing} onChange={next => patch(next as Partial<ActionTypeDefinition>)} />
      )}
      {step === 1 && (
        <>
          <p className="kinetic-hint">{text.actionParamsHint}</p>
          <ParameterRows
            parameters={value.parameters}
            objectTypes={objectTypes}
            onChange={parameters => patch({ parameters })}
          />
        </>
      )}
      {step === 2 && (
        <div className="kinetic-rows">
          <p className="kinetic-hint">{text.rulesHint}</p>
          {value.rules.map((rule, index) => (
            <RuleRow
              key={index}
              rule={rule}
              objectParams={objectParams}
              parameters={value.parameters}
              others={others}
              propertiesOfParam={param => propertiesOf(param).filter(prop => !prop.derived)}
              onChange={next =>
                patch({
                  rules: next.kind === 'function' ? [next] : value.rules.map((item, i) => (i === index ? next : item)),
                })
              }
              onRemove={() => patch({ rules: value.rules.filter((_, i) => i !== index) })}
            />
          ))}
          <Button
            icon="add"
            variant="minimal"
            disabled={!objectParams.length || value.rules.some(rule => rule.kind === 'function')}
            onClick={() =>
              patch({
                rules: [
                  ...value.rules,
                  { kind: 'modifyObject', targetParameter: (required[0] ?? objectParams[0])?.apiName ?? '', set: {} },
                ],
              })
            }
          >
            {text.addRule}
          </Button>
          {value.rules.some(rule => rule.kind === 'function') && (
            <p className="kinetic-hint">{text.functionExclusive}</p>
          )}
          {!objectParams.length && <p className="muted">{text.needObjectParam}</p>}
        </div>
      )}
      {step === 3 && (
        <div className="kinetic-rows">
          <p className="kinetic-hint">{text.criteriaHint}</p>
          {value.submissionCriteria.all.map((condition, index) => (
            <ConditionRow
              key={index}
              condition={condition}
              parameters={value.parameters}
              propertiesOf={propertiesOf}
              onChange={next =>
                patch({
                  submissionCriteria: {
                    all: value.submissionCriteria.all.map((item, i) => (i === index ? next : item)),
                  },
                })
              }
              onRemove={() =>
                patch({ submissionCriteria: { all: value.submissionCriteria.all.filter((_, i) => i !== index) } })
              }
            />
          ))}
          <Button
            icon="add"
            variant="minimal"
            onClick={() =>
              patch({
                submissionCriteria: {
                  all: [
                    ...value.submissionCriteria.all,
                    {
                      op: 'eq',
                      left: { context: 'role' },
                      right: { literal: 'operator' },
                      failureMessage: text.defaultFailure,
                    },
                  ],
                },
              })
            }
          >
            {text.addCondition}
          </Button>
        </div>
      )}
      {step === 4 && (
        <ReviewSummary
          rows={[
            [text.displayName, value.displayName || '—'],
            [text.apiName, value.apiName || '—'],
            [actionText.parameters, String(value.parameters.length)],
            [actionText.rules, String(value.rules.length)],
            [actionText.criteria, String(value.submissionCriteria.all.length)],
          ]}
          value={value}
        />
      )}
    </Wizard>
  );
}

function actionProblem(value: ActionTypeDefinition, step: number): string | undefined {
  if (step >= 0 && (!value.displayName.trim() || nameError(value.apiName, true)))
    return step > 0 || value.apiName ? text.needBasics : undefined;
  if (step >= 1) {
    if (value.parameters.some(param => !lowerName.test(param.apiName))) return text.lowerName;
    if (new Set(value.parameters.map(param => param.apiName)).size !== value.parameters.length)
      return text.duplicateParam;
    if (value.parameters.some(param => param.dataType.base === 'objectRef' && !param.dataType.objectType))
      return text.needObjectType;
  }
  if (step >= 2 && value.rules.some(rule => rule.kind === 'modifyObject' && !Object.keys(rule.set).length))
    return text.emptyRule;
  if (
    step >= 2 &&
    value.rules.some(
      rule =>
        rule.kind === 'createObject' &&
        rule.generatedPrimaryKey &&
        !/^[\w-]{1,64}$/.test(rule.generatedPrimaryKey.prefix),
    )
  )
    return text.keyPrefixRule;
  if (
    step >= 2 &&
    value.rules.some(
      rule => rule.kind === 'function' && (!rule.function || !rule.implementationVersion || !rule.property),
    )
  )
    return text.functionIncomplete;
  if (step >= 3 && value.submissionCriteria.all.some(condition => !condition.failureMessage.trim()))
    return text.needFailure;
  return undefined;
}
