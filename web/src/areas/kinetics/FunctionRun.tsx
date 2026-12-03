import { showTime } from '@/lib/text/time';
import { Button, FormGroup, HTMLSelect, Icon, Tag } from '@blueprintjs/core';
import { useState } from 'react';
import { ApiError } from '@/lib/api/api';
import { BindingStatus } from '@/areas/data/BindingReports';
import { ErrorView } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { propertyLabel, resourceLabel } from '@/lib/text/displayLabels';
import {
  formatExpression,
  isFunction,
  objectParameter,
  returnsLabel,
  runFunction,
  runnableVersions,
  showValue,
  type FunctionDefinition,
  type FunctionRun as RunResult,
} from '@/lib/api/functionsApi';
import { ObjectPicker } from '@/kit/ObjectPicker';
import { ValueInput } from '@/kit/ParameterInput';
import { convertValue } from '@/kit/parameterValue';
import { RelationReads } from './RelationReads';
import { StructTable } from '@/kit/StructTable';
import type { Resource } from '@/lib/model/types';
import { actionText, functionText as text } from '@/lib/text/uiText';
import '@/areas/kinetics/functions.css';

/**
 * 在对象上运行函数。只读计算：显式选择实现版本，不取默认最新；
 * 结果旁边列出实际读取的属性和传入参数，改了参数或对象后旧结果标成历史结果。
 */
export function ObjectFunctions({ type, primaryKey }: { type: string; primaryKey: string | number }) {
  const { resources, identity } = useWorkspace();
  const functions = (resources ?? [])
    .filter(isFunction)
    .filter(fn => objectParameter(fn)?.dataType.objectType === type);
  if (!functions.length) return <p className="muted">{text.noFunctionsForType}</p>;
  const canRun = identity.operations.includes('functions:run') && identity.operations.includes('instances:read');
  return (
    <ul className="object-kinetic-list object-functions">
      {functions.map(fn => (
        <li key={fn.rid}>
          <FunctionRunner definition={fn} objectKey={primaryKey} canRun={canRun} />
        </li>
      ))}
    </ul>
  );
}

export function FunctionRunner({
  definition,
  objectKey,
  canRun,
  initiallyOpen = false,
}: {
  definition: FunctionDefinition;
  objectKey?: string | number;
  canRun: boolean;
  initiallyOpen?: boolean;
}) {
  const { profile, token, resources } = useWorkspace();
  const versions = runnableVersions(definition);
  // 从整类对象开始取数的函数没有对象参数。
  const target = objectParameter(definition);
  const others = definition.parameters.filter(
    param => param.apiName !== target?.apiName && param.visibility !== 'hidden',
  );
  const [open, setOpen] = useState(initiallyOpen);
  const [version, setVersion] = useState(versions[0]?.implementationVersion ?? '');
  const [key, setKey] = useState(objectKey === undefined ? '' : String(objectKey));
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [result, setResult] = useState<{ run: RunResult; signature: string }>();
  const [error, setError] = useState<ApiError>();
  const [busy, setBusy] = useState(false);
  const signature = JSON.stringify([version, key, drafts]);
  const objectType =
    target && resources?.find(doc => doc.kind === 'objectType' && doc.apiName === target.dataType.objectType);
  const label = (kind: 'parameter' | 'property', name: string) =>
    kind === 'parameter'
      ? definition.parameters.find(param => param.apiName === name)?.displayName || name
      : propertyLabel(objectType, name);
  const formula = formatExpression(
    versions.find(item => item.implementationVersion === version)?.expression ?? definition.expression,
    label,
  );

  async function run() {
    if (target && !key.trim()) {
      setError(new ApiError('SCHEMA_INVALID', text.pickObject, '—'));
      return;
    }
    const missing = others.filter(param => param.required && !drafts[param.apiName]?.trim());
    if (missing.length) {
      setError(
        new ApiError(
          'SCHEMA_INVALID',
          text.needParameters(missing.map(param => param.displayName || param.apiName).join('、')),
          '—',
        ),
      );
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const pkProperty = objectType?.properties?.find(prop => prop.apiName === objectType.primaryKey);
      const pk =
        pkProperty?.dataType.base === 'integer' && /^-?\d+$/.test(key.trim()) ? Number(key.trim()) : key.trim();
      const parameters: Record<string, unknown> = target
        ? { [target.apiName]: { objectType: target.dataType.objectType, primaryKey: pk } }
        : {};
      for (const param of others) {
        const raw = drafts[param.apiName]?.trim();
        if (raw) parameters[param.apiName] = convertValue(param, raw);
      }
      setResult({ run: await runFunction(profile, token, definition.apiName, version, parameters), signature });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(false);
    }
  }

  const field = (param: (typeof others)[number]) => (
    <FormGroup
      key={param.apiName}
      label={param.displayName || param.apiName}
      labelFor={`fn-${definition.rid}-${param.apiName}`}
      helperText={
        <>
          {param.description && <span className="function-param-note">{param.description}</span>}
          {[
            param.required ? actionText.required : actionText.optional,
            actionText.parameterTypes[param.dataType.base] ?? param.dataType.base,
          ].join(' · ')}
        </>
      }
    >
      <ValueInput
        id={`fn-${definition.rid}-${param.apiName}`}
        param={param}
        value={drafts[param.apiName] ?? ''}
        onChange={value => setDrafts(previous => ({ ...previous, [param.apiName]: value }))}
      />
    </FormGroup>
  );
  const stale = result && result.signature !== signature;
  return (
    <div className="function-runner">
      <div className="function-runner-head">
        <div>
          <Icon icon="function" size={12} />
          <strong>{resourceLabel(definition)}</strong>
          <code>{definition.apiName}</code>
          <span className="function-returns">→ {returnsLabel(definition.returns)}</span>
        </div>
        {!versions.length ? (
          <Tag minimal>{text.registeredOnly}</Tag>
        ) : (
          <Button
            small
            icon={open ? 'chevron-up' : 'play'}
            onClick={() => setOpen(value => !value)}
            aria-expanded={open}
          >
            {open ? text.fold : text.run}
          </Button>
        )}
      </div>
      {definition.description && <small>{definition.description}</small>}
      {open && versions.length > 0 && (
        <div className="function-runner-body">
          {!canRun ? (
            <p className="muted">{text.noRunRight}</p>
          ) : (
            <>
              {definition.implementationState === 'trusted' && definition.trustedImplementation ? (
                <p className="function-formula">
                  <span>{text.trusted}</span>
                  <code title={definition.trustedImplementation.digest}>{definition.trustedImplementation.id}</code>
                </p>
              ) : (
                <p className="function-formula">
                  <span>{text.expression}</span>
                  <code title={formula}>{formula}</code>
                </p>
              )}
              <form
                className="function-runner-form"
                onSubmit={event => {
                  event.preventDefault();
                  void run();
                }}
              >
                <FormGroup label={text.implementationVersion} labelFor={`fn-version-${definition.rid}`}>
                  <HTMLSelect
                    id={`fn-version-${definition.rid}`}
                    value={version}
                    onChange={event => setVersion(event.target.value)}
                    options={versions.map((item, index) => ({
                      value: item.implementationVersion!,
                      label: `${item.implementationVersion}${index === 0 ? ` · ${text.current}` : ''}`,
                    }))}
                  />
                </FormGroup>
                {target && objectKey === undefined && (
                  <FormGroup
                    label={objectType ? resourceLabel(objectType) : target.dataType.objectType}
                    labelFor={`fn-object-${definition.rid}`}
                  >
                    <ObjectPicker
                      id={`fn-object-${definition.rid}`}
                      type={target.dataType.objectType!}
                      value={key}
                      onChange={setKey}
                    />
                  </FormGroup>
                )}
                {others.filter(param => param.required).map(field)}
                <Button type="submit" intent="primary" loading={busy}>
                  {text.run}
                </Button>
                {others.some(param => !param.required) && (
                  <details className="function-more">
                    <summary>{text.more}</summary>
                    <div>{others.filter(param => !param.required).map(field)}</div>
                  </details>
                )}
              </form>
              {error && <ErrorView error={error} retry={() => void run()} />}
              {result && (
                <FunctionResult run={result.run} stale={!!stale} objectType={objectType} definition={definition} />
              )}
              <p className="function-note">{text.readOnly}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function FunctionResult({
  run,
  stale,
  objectType,
  definition,
}: {
  run: RunResult;
  stale: boolean;
  objectType?: Resource;
  definition: FunctionDefinition;
}) {
  const struct = run.returns.base === 'struct';
  const rows = struct && run.returns.array && Array.isArray(run.result) ? run.result.length : undefined;
  const value = struct
    ? rows === undefined
      ? ''
      : text.rowsRead(rows)
    : typeof run.result === 'string'
      ? run.result
      : JSON.stringify(run.result);
  const scalarInputs = Object.entries(run.inputs.parameters).filter(
    ([, input]) => !(input && typeof input === 'object' && 'primaryKey' in input),
  );
  const properties = Object.entries(run.inputs.properties ?? {});
  return (
    <div className={stale ? 'function-result is-stale' : 'function-result'} role="status">
      <div className="function-result-value">
        <span>{text.result}</span>
        <strong>{value}</strong>
        {!struct && <code>{returnsLabel(run.returns)}</code>}
        {stale && (
          <Tag minimal intent="warning">
            {text.stale}
          </Tag>
        )}
      </div>
      {struct && <StructTable returns={run.returns} value={run.result} />}
      <dl>
        {properties.length > 0 && (
          <>
            <dt>{text.inputProperties}</dt>
            <dd>
              {properties.map(([name, input]) => (
                <span key={name}>
                  {propertyLabel(objectType, name)} = <code>{showValue(input)}</code>
                </span>
              ))}
            </dd>
          </>
        )}
        {scalarInputs.length > 0 && (
          <>
            <dt>{text.inputParameters}</dt>
            <dd>
              {scalarInputs.map(([name, input]) => (
                <span key={name}>
                  {definition.parameters.find(param => param.apiName === name)?.displayName || name} ={' '}
                  <code>{showValue(input)}</code>
                </span>
              ))}
            </dd>
          </>
        )}
        <dt>{text.implementationVersion}</dt>
        <dd>
          <code>{run.implementation.signatureVersion}</code> / <code>{run.implementation.implementationVersion}</code>
          <span className="muted" title={run.implementation.digest}>
            {text.digest} {run.implementation.digest.slice(0, 10)}
          </span>
        </dd>
        {run.implementation.trustedImplementation && (
          <>
            <dt>{text.trusted}</dt>
            <dd>
              <code>{run.implementation.trustedImplementation.id}</code>
              <span className="muted" title={run.implementation.trustedImplementation.digest}>
                {text.digest} {run.implementation.trustedImplementation.digest.slice(0, 10)}
              </span>
            </dd>
          </>
        )}
        {run.sourceState && (
          <>
            <dt>{run.objectRef ? text.object : text.source}</dt>
            <dd>
              <BindingStatus value={run.sourceState.state} />
              {run.objectRef && <code>{String(run.objectRef.primaryKey)}</code>}
            </dd>
          </>
        )}
        {run.readContext?.observedAt && (
          <>
            <dt>{text.observedAt}</dt>
            <dd>
              {time(run.readContext.observedAt)}
              {run.readContext.asOf && (
                <span className="muted">
                  {' '}
                  · {text.sourceAsOf} {time(run.readContext.asOf)}
                </span>
              )}
            </dd>
          </>
        )}
      </dl>
      {run.relationReads && run.relationReads.length > 0 && <RelationReads reads={run.relationReads} />}
    </div>
  );
}

function time(value: string) {
  return showTime(value);
}
