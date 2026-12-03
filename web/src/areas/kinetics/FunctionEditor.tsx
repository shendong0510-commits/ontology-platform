import { FormGroup, HTMLSelect, InputGroup, TextArea } from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import { useLoad } from '@/lib/api/api';
import { ErrorView, Loading } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import {
  formatExpression,
  objectParameter,
  returnsLabel,
  trustedImplementations,
  type FunctionDefinition,
  type TrustedImplementation,
} from '@/lib/api/functionsApi';
import { FormulaError, parseFormula, toFormula } from './formula';
import { BasicFields, ParameterRows, ReviewSummary, Wizard } from './KineticForm';
import { lowerName, newFunction, valueBases } from './kineticModel';
import { nameError } from '@/lib/model/model';
import { useDirty } from '@/lib/state/router';
import { ReturnFields } from '@/kit/StructTable';
import type { Resource } from '@/lib/model/types';
import { DeclaredReads } from './DeclaredReads';
import { readsSummary } from './kineticReadable';
import { useStage } from './useStage';
import { actionText, editorText as text, functionText } from '@/lib/text/uiText';

type Step = 'basics' | 'signature' | 'formula' | 'trusted' | 'review';
/** 实现方式决定要走哪几步：可信实现的签名来自登记，不用再填。 */
const flows: Record<string, Step[]> = {
  expression: ['basics', 'signature', 'formula', 'review'],
  trusted: ['basics', 'trusted', 'review'],
  registeredOnly: ['basics', 'signature', 'review'],
};

export function FunctionEditor({
  initial,
  editing,
  others,
  onClose,
}: {
  initial: FunctionDefinition;
  editing: boolean;
  others: Resource[];
  onClose: () => void;
}) {
  const [value, setValue] = useState<FunctionDefinition>(() => structuredClone(initial));
  const [formula, setFormula] = useState(() => toFormula(initial.expression));
  const [index, setIndex] = useState(0);
  const { busy, error, run } = useStage(onClose);
  const mode = flows[value.implementationState] ? value.implementationState : 'registeredOnly';
  const flow = flows[mode];
  const step = flow[Math.min(index, flow.length - 1)];
  const objectTypes = others.filter(doc => doc.kind === 'objectType');
  const target = objectParameter(value);
  const targetType = objectTypes.find(type => type.apiName === target?.dataType.objectType);
  const properties = targetType?.properties?.filter(prop => 'rid' in prop) ?? [];
  // 关系聚合按链接侧解析：从起点类型出发，找以它为一端的链接，侧名取对应方向。
  const linkTypes = others.filter(doc => doc.kind === 'linkType');
  const resolveSide = (fromType: string, side: string) => {
    for (const link of linkTypes) {
      if (link.source === fromType && link.sourceToTarget?.apiName === side)
        return { linkType: link.apiName, side, targetType: link.target! };
      if (link.target === fromType && link.targetToSource?.apiName === side)
        return { linkType: link.apiName, side, targetType: link.source! };
    }
    return undefined;
  };
  const propertiesOf = (type: string) =>
    (objectTypes.find(doc => doc.apiName === type)?.properties ?? [])
      .filter(prop => 'rid' in prop)
      .map(prop => prop.apiName);
  const root = target?.dataType.objectType;
  const sides = root
    ? linkTypes
        .flatMap(link =>
          link.source === root
            ? [link.sourceToTarget?.apiName]
            : link.target === root
              ? [link.targetToSource?.apiName]
              : [],
        )
        .filter((side): side is string => !!side)
    : [];
  const scope = {
    parameters: value.parameters.filter(param => param !== target).map(param => param.apiName),
    properties: properties.map(prop => prop.apiName),
    rootType: root || undefined,
    resolveSide,
    propertiesOf,
  };
  // 公式很短，每次渲染直接解析，不需要记忆化。
  const parsed = parseSafely(formula, scope, mode === 'expression');
  const candidate = candidateOf(value, mode, parsed.tree);
  const dirty = JSON.stringify(candidate) !== JSON.stringify(initial);
  useDirty(dirty);
  const patch = (next: Partial<FunctionDefinition>) => setValue(previous => ({ ...previous, ...next }));
  const signatureChanged =
    editing &&
    JSON.stringify([initial.parameters, initial.returns]) !== JSON.stringify([value.parameters, value.returns]);
  const implementationChanged = editing && JSON.stringify(initial.expression) !== JSON.stringify(parsed.tree);
  const versionWarning =
    signatureChanged && value.signatureVersion === initial.signatureVersion
      ? text.bumpSignature
      : mode === 'expression' && implementationChanged && value.implementationVersion === initial.implementationVersion
        ? text.bumpImplementation
        : undefined;
  const at = flow.indexOf(step);
  const past = (name: Step) => flow.includes(name) && at >= flow.indexOf(name);
  const problem =
    !value.displayName.trim() || nameError(value.apiName, true)
      ? at > 0
        ? text.needBasics
        : undefined
      : past('signature') && !root
        ? text.needObjectType
        : past('signature') && value.parameters.some(param => !lowerName.test(param.apiName))
          ? text.lowerName
          : past('formula') && parsed.problem
            ? parsed.problem
            : past('trusted') && !value.trustedImplementation
              ? text.needTrusted
              : step === 'review'
                ? versionWarning
                : undefined;
  const label = (kind: 'parameter' | 'property', name: string) =>
    kind === 'parameter'
      ? value.parameters.find(param => param.apiName === name)?.displayName || name
      : properties.find(prop => prop.apiName === name)?.displayName || name;
  const insert = (piece: string) =>
    setFormula(previous => `${previous}${previous && !previous.endsWith(' ') ? ' ' : ''}${piece}`);

  function chooseMode(next: string) {
    const blank = newFunction();
    // 可信实现的签名可能是清单或没有对象参数，改用公式时换回公式能用的签名。
    const usable = objectParameter(value) ? value.parameters : blank.parameters;
    patch({
      implementationState: next,
      implementationVersion: next === 'registeredOnly' ? undefined : (value.implementationVersion ?? '1.0.0'),
      ...(next === 'trusted'
        ? {}
        : {
            parameters: usable,
            returns: value.returns.base === 'struct' ? blank.returns : value.returns,
            trustedImplementation: undefined,
          }),
    });
  }

  return (
    <Wizard
      title={text.title(editing, functionText.kind)}
      steps={flow.map(name => text.functionSteps[name])}
      step={at}
      setStep={setIndex}
      busy={busy}
      dirty={dirty}
      error={error}
      onClose={onClose}
      onStage={() => void run(candidate as Resource, editing)}
      nextBlocked={problem}
    >
      {step === 'basics' && (
        <>
          <BasicFields value={value} editing={editing} onChange={next => patch(next as Partial<FunctionDefinition>)} />
          <FormGroup label={text.implementationKind} labelFor="function-mode" helperText={text.kindNote[mode]}>
            <HTMLSelect
              id="function-mode"
              value={mode}
              onChange={event => chooseMode(event.target.value)}
              options={[
                { value: 'expression', label: text.kindExpression },
                { value: 'trusted', label: text.kindTrusted },
                { value: 'registeredOnly', label: functionText.registeredOnly },
              ]}
            />
          </FormGroup>
        </>
      )}
      {step === 'signature' && (
        <>
          <p className="kinetic-hint">{text.functionSignatureHint}</p>
          <ParameterRows
            parameters={value.parameters}
            objectTypes={objectTypes}
            plain
            fixedFirst
            onChange={parameters => patch({ parameters })}
          />
          <div className="form-pair">
            <FormGroup label={functionText.returns}>
              <HTMLSelect
                value={value.returns.base}
                onChange={event => patch({ returns: { base: event.target.value, array: value.returns.array } })}
                options={valueBases.map(base => ({
                  value: base,
                  label: `${actionText.parameterTypes[base] ?? base} · ${base}`,
                }))}
              />
            </FormGroup>
            <FormGroup label={functionText.signatureVersion} helperText={text.versionHelp}>
              <InputGroup
                value={value.signatureVersion}
                onChange={event => patch({ signatureVersion: event.target.value })}
              />
            </FormGroup>
          </div>
        </>
      )}
      {step === 'trusted' && (
        <TrustedPicker
          value={value}
          all={others}
          onPick={item =>
            patch({
              signatureVersion: item.signatureVersion,
              implementationVersion: item.implementationVersion,
              parameters: item.parameters,
              returns: item.returns,
              trustedImplementation: {
                id: item.id,
                digest: item.digest,
                ...(item.inputs ? { inputs: item.inputs } : {}),
              },
            })
          }
        />
      )}
      {step === 'formula' && (
        <>
          <FormGroup label={functionText.implementationVersion} helperText={text.versionHelp}>
            <InputGroup
              value={value.implementationVersion ?? ''}
              onChange={event => patch({ implementationVersion: event.target.value })}
            />
          </FormGroup>
          <FormGroup
            label={text.formula}
            labelFor="kinetic-formula"
            helperText={parsed.problem ?? text.formulaHelp}
            intent={parsed.problem && formula ? 'danger' : 'none'}
          >
            <TextArea
              id="kinetic-formula"
              className="kinetic-formula-input"
              fill
              rows={3}
              value={formula}
              spellCheck={false}
              onChange={event => setFormula(event.target.value)}
            />
          </FormGroup>
          <div className="kinetic-chips">
            <span>{text.insert}</span>
            {properties.map(prop => (
              <button type="button" key={prop.apiName} onClick={() => insert(prop.apiName)} title={prop.displayName}>
                {prop.apiName}
              </button>
            ))}
            {scope.parameters.map(name => (
              <button type="button" className="is-parameter" key={name} onClick={() => insert(name)}>
                {name}
              </button>
            ))}
            {sides.map(side => (
              <button
                type="button"
                className="is-relation"
                key={side}
                title={text.relationChip}
                onClick={() => insert(`count(${side})`)}
              >{`count(${side})`}</button>
            ))}
          </div>
          {sides.length > 0 && <p className="kinetic-hint">{text.relationHelp}</p>}
          {parsed.tree && (
            <p className="kinetic-readback">
              <span>{text.readback}</span>
              <code>{formatExpression(parsed.tree, label)}</code>
            </p>
          )}
        </>
      )}
      {step === 'review' && (
        <ReviewSummary
          rows={[
            [text.displayName, value.displayName || '—'],
            [text.apiName, value.apiName || '—'],
            [
              functionText.signature,
              text.signatureSummary(value.parameters.length, returnsLabel(value.returns), value.signatureVersion),
            ],
            [
              functionText.expression,
              mode === 'expression'
                ? `${value.implementationVersion} · ${parsed.tree ? formatExpression(parsed.tree, label) : '—'}`
                : mode === 'trusted'
                  ? `${value.implementationVersion} · ${value.trustedImplementation?.id ?? '—'}`
                  : functionText.registeredOnly,
            ],
          ]}
          value={candidate}
        />
      )}
    </Wizard>
  );
}

/** 按实现方式去掉用不上的字段。 */
function candidateOf(
  value: FunctionDefinition,
  mode: string,
  expression: FunctionDefinition['expression'],
): FunctionDefinition {
  const next: FunctionDefinition = {
    ...value,
    parameters: value.parameters.map(({ apiName, dataType, required, displayName, description, valueLabels }) => ({
      apiName,
      dataType,
      required,
      ...(displayName ? { displayName } : {}),
      ...(description ? { description } : {}),
      ...(valueLabels ? { valueLabels } : {}),
    })),
  };
  if (mode === 'expression') {
    delete next.trustedImplementation;
    next.expression = expression;
  } else delete next.expression;
  if (mode === 'registeredOnly') {
    delete next.implementationVersion;
    delete next.trustedImplementation;
  }
  return next;
}

function parseSafely(formula: string, scope: Parameters<typeof parseFormula>[1], expressionMode: boolean) {
  if (!expressionMode) return { tree: undefined, problem: undefined };
  try {
    return { tree: parseFormula(formula, scope), problem: undefined };
  } catch (caught) {
    return {
      tree: undefined,
      problem: caught instanceof FormulaError ? text.formulaError(caught.message, caught.position + 1) : String(caught),
    };
  }
}

/** 可信实现只能从本机登记目录里选：选中后签名按登记项填入，读取声明一并展示给审阅者。 */
function TrustedPicker({
  value,
  all,
  onPick,
}: {
  value: FunctionDefinition;
  all: Resource[];
  onPick: (item: TrustedImplementation) => void;
}) {
  const { profile, token } = useWorkspace();
  const loader = useCallback((signal: AbortSignal) => trustedImplementations(profile, token, signal), [profile, token]);
  const load = useLoad(`trusted-registry:${profile}`, loader);
  const selected = value.trustedImplementation;
  const objectLabel = (apiName?: string) =>
    apiName && (all.find(doc => doc.kind === 'objectType' && doc.apiName === apiName)?.displayName || apiName);
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  const rejected = load.data.rejected ?? [];
  if (!load.data.items.length && !rejected.length) return <p className="muted">{text.noTrusted}</p>;
  return (
    <div className="kinetic-trusted">
      <p className="kinetic-hint">{text.trustedHelp}</p>
      {load.data.items.map(item => {
        const current = selected?.id === item.id && value.implementationVersion === item.implementationVersion;
        return (
          <div key={item.id + item.implementationVersion}>
            <label className={current ? 'is-current' : undefined}>
              <input type="radio" name="trusted-implementation" checked={current} onChange={() => onPick(item)} />
              <span>
                <strong>{item.id}</strong>
                <code>
                  {item.signatureVersion} / {item.implementationVersion}
                </code>
              </span>
              <small>
                {item.parameters
                  .map(
                    param =>
                      `${param.displayName || param.apiName}（${objectLabel(param.dataType.objectType) ?? actionText.parameterTypes[param.dataType.base] ?? param.dataType.base}）`,
                  )
                  .join('、') || functionText.noParameters}{' '}
                → {returnsLabel(item.returns)}
              </small>
              {item.inputs && <small>{readsSummary(item.inputs, all)}</small>}
              <small className="kinetic-digest" title={item.digest}>
                {text.digest} {item.digest.slice(0, 16)}
              </small>
            </label>
            {current && item.inputs && (
              <DeclaredReads
                inputs={item.inputs}
                all={all}
                parameter={name => item.parameters.find(param => param.apiName === name)?.displayName || name}
              />
            )}
            {current && item.returns.fields && <ReturnFields fields={item.returns.fields} all={all} />}
          </div>
        );
      })}
      {rejected.length > 0 && (
        <div className="kinetic-rejected">
          <h3>{text.rejectedTrusted(rejected.length)}</h3>
          <ul>
            {rejected.map(item => (
              <li key={`${item.id}@${item.implementationVersion}`}>
                <strong>{item.id}</strong>
                {item.implementationVersion && <code>{item.implementationVersion}</code>}
                <span>{item.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
