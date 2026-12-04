import { Button, Checkbox, Dialog, DialogFooter, FormGroup, HTMLSelect, InputGroup, TextArea } from '@blueprintjs/core';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '@/lib/api/api';
import { ErrorView } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { memberships, orderedGroups } from '@/lib/model/explorerModel';
import { interfaceDefinitions } from '@/areas/catalog/interfaceModel';
import { isFunction, runnableVersions } from '@/lib/api/functionsApi';
import { common, validateResource } from '@/lib/model/model';
import { navigate, route, useDirty } from '@/lib/state/router';
import type { ConsumptionScope } from '@/lib/model/scopeTypes';
import { objectProperties, type Resource } from '@/lib/model/types';
import { interfaceText, scopeText as text, ui } from '@/lib/text/uiText';

/** 服务端对范围说明（即 Agent 指引）的上限。 */
const guidanceMax = 4000;
/** 每一步要校验的字段；保存时按第一个出错字段跳回对应步骤。 */
const stepFields = [['displayName', 'apiName', 'owner', 'operations'], ['objectTypes'], [], []];
const stepOf = (field: string) =>
  Math.max(
    0,
    stepFields.findIndex(fields => fields.includes(field)),
  );
const lastStep = stepFields.length - 1;

function emptyScope(): ConsumptionScope {
  return {
    ...common('scope'),
    kind: 'scope',
    objectTypes: [],
    linkTypes: [],
    properties: {},
    actionTypes: [],
    interfaceTypes: [],
    functionSignatures: [],
    operations: ['metadata:read', 'instances:read'],
    versionPolicy: 'explicit',
  };
}
export function ScopeEditor({
  initial: provided,
  others,
  onClose,
}: {
  initial?: ConsumptionScope;
  others: Resource[];
  onClose: () => void;
}) {
  const { profile, version, params, stageScope, selectedDraft } = useWorkspace();
  const [initial] = useState(() => provided ?? emptyScope()),
    [value, setValue] = useState<ConsumptionScope>(() => structuredClone(initial));
  const [baseline] = useState({ version, cs: selectedDraft?.id, revision: selectedDraft?.revision });
  const [step, setStep] = useState(() => {
      const pointer = params.get('field') ?? '';
      if (pointer === '/description') return 3;
      if (pointer.startsWith('/properties/')) return 2;
      return pointer.startsWith('/interfaceTypes') ? 1 : 0;
    }),
    [attempted, setAttempted] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<ApiError>();
  const [query, setQuery] = useState(''),
    [group, setGroup] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const dirty = JSON.stringify(initial) !== JSON.stringify(value);
  useDirty(dirty);
  const patch = (next: Partial<ConsumptionScope>) => setValue(previous => ({ ...previous, ...next }));
  const errors: Record<string, string> = validateResource({ ...value, properties: undefined }, others);
  if (!value.objectTypes.length) errors.objectTypes = text.selectTypes;
  if (!value.operations.length) errors.operations = text.selectOperations;
  const guidanceUsed = [...(value.description ?? '')].length;
  const objects = others.filter(doc => doc.kind === 'objectType');
  const groups = orderedGroups(others);
  const filtered = objects.filter(
    doc =>
      (!query ||
        [doc.displayName, doc.apiName].some(name => name.toLocaleLowerCase().includes(query.toLocaleLowerCase()))) &&
      (!group ||
        (group === '__ungrouped'
          ? !memberships(doc.apiName, others).length
          : memberships(doc.apiName, others).some(item => item.apiName === group))),
  );
  const grouped = [
    ...groups.map(item => ({
      label: resourceLabel(item),
      key: item.rid,
      items: filtered.filter(doc => item.members?.includes(doc.apiName)),
    })),
    {
      label: text.ungrouped,
      key: '__ungrouped',
      items: filtered.filter(doc => !memberships(doc.apiName, others).length),
    },
  ].filter(item => item.items.length);
  const links = others.filter(doc => doc.kind === 'linkType');
  const interfaces = interfaceDefinitions(others);
  const functions = others.filter(isFunction).filter(fn => runnableVersions(fn).length > 0);
  const canRunFunctions = ['functions:run', 'instances:read'].every(op => value.operations.includes(op));
  const withVersion = (name: string, version?: string) => {
    const rest = Object.entries(value.functionVersions ?? {}).filter(([key]) => key !== name);
    const next = version ? [...rest, [name, version] as const] : rest;
    return next.length ? Object.fromEntries(next) : undefined;
  };
  const pinFunction = (name: string, version: string) => patch({ functionVersions: withVersion(name, version) });
  const chooseFunction = (name: string, checked: boolean) =>
    patch({
      functionSignatures: checked
        ? [...value.functionSignatures, name]
        : value.functionSignatures.filter(item => item !== name),
      functionVersions: withVersion(name),
    });
  const chooseType = (doc: Resource, checked: boolean) => {
    const objectTypes = checked
      ? [...value.objectTypes, doc.apiName]
      : value.objectTypes.filter(name => name !== doc.apiName);
    const properties = { ...value.properties };
    if (checked)
      properties[doc.apiName] = objectProperties(doc)
        .filter(prop => prop.visibility !== 'hidden' || prop.apiName === doc.primaryKey)
        .map(prop => prop.apiName);
    else delete properties[doc.apiName];
    patch({
      objectTypes,
      properties,
      linkTypes: value.linkTypes.filter(name => {
        const link = links.find(item => item.apiName === name);
        return link && objectTypes.includes(link.source!) && objectTypes.includes(link.target!);
      }),
    });
  };
  const focusError = (field: string) =>
    requestAnimationFrame(() =>
      root.current
        ?.querySelector<HTMLElement>(
          `[data-scope-field="${field}"] input, input[data-scope-field="${field}"], textarea[data-scope-field="${field}"]`,
        )
        ?.focus(),
    );
  const submit = async () => {
    if (busy) return;
    setAttempted(true);
    const first = Object.keys(errors)[0];
    if (first) {
      setStep(stepOf(first));
      focusError(first);
      return;
    }
    if (
      version !== baseline.version ||
      selectedDraft?.id !== baseline.cs ||
      selectedDraft?.revision !== baseline.revision
    ) {
      setError(new ApiError('RESOURCE_CONFLICT', text.stale, '—', 409));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const cs = await stageScope(value);
      navigate(route(profile, 'integrations', { tab: 'scopes', cs: cs.id }), { permitDirty: true });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', ui.stageAction, '—'));
    } finally {
      setBusy(false);
    }
  };
  const submitRef = useRef(submit);
  useEffect(() => {
    submitRef.current = submit;
  });
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void submitRef.current();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  const field = (key: 'displayName' | 'apiName' | 'owner', label: string) => (
    <FormGroup
      label={label}
      labelFor={'scope-' + key}
      helperText={attempted ? errors[key] : key === 'apiName' ? 'A–Z · a–z · 0–9 · 1–100' : undefined}
      intent={attempted && errors[key] ? 'danger' : 'none'}
    >
      <InputGroup
        id={'scope-' + key}
        data-scope-field={key}
        name={key}
        autoComplete="off"
        spellCheck={false}
        maxLength={key === 'displayName' ? 120 : 100}
        value={value[key]}
        onChange={event => patch({ [key]: event.target.value })}
      />
    </FormGroup>
  );
  const selected = objects.filter(doc => value.objectTypes.includes(doc.apiName));
  return (
    <Dialog
      isOpen
      title={provided ? text.edit : text.create}
      className="resource-wizard scope-editor"
      canOutsideClickClose={false}
      canEscapeKeyClose={!busy}
      isCloseButtonShown={false}
      onClose={onClose}
    >
      <div className="wizard-layout" ref={root}>
        <aside className="wizard-steps">
          <ol>
            {text.steps.map((name, index) => (
              <li key={name} className={step === index ? 'current-step' : ''}>
                <button disabled={busy || index > step} onClick={() => setStep(index)}>
                  <span>{index + 1}</span>
                  {name}
                </button>
              </li>
            ))}
          </ol>
          <p className="wizard-note">{dirty ? ui.dirty : text.draftNote}</p>
        </aside>
        <section className="wizard-content">
          <h2>{text.steps[step]}</h2>
          {step === 0 && (
            <>
              {field('displayName', text.name)}
              {field('apiName', text.apiName)}
              {field('owner', text.owner)}
              <FormGroup
                label={text.operations}
                helperText={attempted ? errors.operations : undefined}
                intent={attempted && errors.operations ? 'danger' : 'none'}
              >
                <div data-scope-field="operations">
                  {[
                    ['metadata:read', text.metadata],
                    ['instances:read', text.instances],
                    ['functions:run', text.runFunctions],
                  ].map(([op, name]) => (
                    <Checkbox
                      key={op}
                      checked={value.operations.includes(op)}
                      onChange={event =>
                        patch({
                          operations: event.currentTarget.checked
                            ? [...value.operations, op]
                            : value.operations.filter(item => item !== op),
                        })
                      }
                    >
                      {name}
                    </Checkbox>
                  ))}
                </div>
              </FormGroup>
              <p className="scope-limit">{text.limit}</p>
            </>
          )}
          {step === 1 && (
            <>
              <div className="scope-type-tools">
                <InputGroup
                  type="search"
                  aria-label={text.typeSearch}
                  placeholder={text.searchPlaceholder}
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                  leftIcon="search"
                />
                <HTMLSelect
                  aria-label={text.group}
                  value={group}
                  onChange={event => setGroup(event.target.value)}
                  options={[
                    { value: '', label: text.allGroups },
                    ...groups.map(item => ({ value: item.apiName, label: resourceLabel(item) })),
                    { value: '__ungrouped', label: text.ungrouped },
                  ]}
                />
              </div>
              <div data-scope-field="objectTypes" className="scope-type-options">
                {grouped.map(section => (
                  <section key={section.key}>
                    <h3>{section.label}</h3>
                    {section.items.map(doc => (
                      <Checkbox
                        key={doc.rid}
                        checked={value.objectTypes.includes(doc.apiName)}
                        onChange={event => chooseType(doc, event.currentTarget.checked)}
                      >
                        {resourceLabel(doc)} <code>{doc.apiName}</code>
                      </Checkbox>
                    ))}
                  </section>
                ))}
                {!objects.length && <p>{text.noTypes}</p>}
                {!!objects.length && !filtered.length && <p>{text.noMatch}</p>}
              </div>
              {attempted && errors.objectTypes && (
                <p className="scope-inline-error" role="alert">
                  {errors.objectTypes}
                </p>
              )}
              <h3>{text.links}</h3>
              <p className="muted">{text.closure}</p>
              {links.map(link => {
                const eligible = value.objectTypes.includes(link.source!) && value.objectTypes.includes(link.target!);
                return (
                  <div className="scope-link-option" key={link.rid}>
                    <Checkbox
                      disabled={!eligible}
                      checked={eligible && value.linkTypes.includes(link.apiName)}
                      onChange={event =>
                        patch({
                          linkTypes: event.currentTarget.checked
                            ? [...value.linkTypes, link.apiName]
                            : value.linkTypes.filter(name => name !== link.apiName),
                        })
                      }
                    >
                      {link.displayName} <code>{link.apiName}</code>
                    </Checkbox>
                    <small>
                      {link.source} → {link.target}
                      {!eligible && ` · ${text.endpointsRequired}`}
                    </small>
                  </div>
                );
              })}
              {functions.length > 0 && (
                <section data-scope-field="functionSignatures">
                  <h3>{text.functions}</h3>
                  <p className="muted">{canRunFunctions ? text.functionsNote : text.functionsNeedOperation}</p>
                  {functions.map(fn => {
                    const chosen = value.functionSignatures.includes(fn.apiName);
                    return (
                      <div className="scope-function-option" key={fn.rid}>
                        <Checkbox
                          disabled={!canRunFunctions && !chosen}
                          checked={chosen}
                          onChange={event => chooseFunction(fn.apiName, event.currentTarget.checked)}
                        >
                          {resourceLabel(fn)} <code>{fn.apiName}</code>
                        </Checkbox>
                        {chosen && (
                          <HTMLSelect
                            aria-label={resourceLabel(fn)}
                            value={value.functionVersions?.[fn.apiName] ?? ''}
                            onChange={event => pinFunction(fn.apiName, event.target.value)}
                            options={[
                              { value: '', label: text.followCurrent },
                              ...runnableVersions(fn).map(item => ({
                                value: item.implementationVersion!,
                                label: text.pinned(item.implementationVersion!),
                              })),
                            ]}
                          />
                        )}
                      </div>
                    );
                  })}
                </section>
              )}
              {!!interfaces.length && (
                <section data-scope-field="interfaceTypes">
                  <h3>{interfaceText.scope}</h3>
                  <p className="muted">{interfaceText.scopeFields}</p>
                  {interfaces.map(doc => (
                    <Checkbox
                      key={doc.rid}
                      checked={value.interfaceTypes.includes(doc.apiName)}
                      onChange={event =>
                        patch({
                          interfaceTypes: event.currentTarget.checked
                            ? [...value.interfaceTypes, doc.apiName]
                            : value.interfaceTypes.filter(name => name !== doc.apiName),
                        })
                      }
                    >
                      {resourceLabel(doc)} <code>{doc.apiName}</code>
                    </Checkbox>
                  ))}
                </section>
              )}
            </>
          )}
          {step === 2 && (
            <>
              <p className="muted">{text.fieldDefaults}</p>
              {selected.map(doc => (
                <section className="scope-property-options" key={doc.rid}>
                  <h3>
                    {resourceLabel(doc)} <code>{doc.apiName}</code>
                  </h3>
                  {objectProperties(doc).map(prop => (
                    <Checkbox
                      key={prop.rid}
                      disabled={prop.apiName === doc.primaryKey}
                      checked={value.properties[doc.apiName]?.includes(prop.apiName)}
                      onChange={event => {
                        const before = value.properties[doc.apiName] ?? [];
                        patch({
                          properties: {
                            ...value.properties,
                            [doc.apiName]: event.currentTarget.checked
                              ? [...before, prop.apiName]
                              : before.filter(name => name !== prop.apiName),
                          },
                        });
                      }}
                    >
                      {resourceLabel(prop)} <code>{prop.apiName}</code>
                      {prop.apiName === doc.primaryKey && <small>{text.keyRequired}</small>}
                      {prop.visibility === 'hidden' && <small>{text.hidden}</small>}
                    </Checkbox>
                  ))}
                </section>
              ))}
              <p className="scope-limit">
                {text.counts(value.objectTypes.length, value.linkTypes.length)} · {text.draftNote}
              </p>
            </>
          )}
          {step === 3 && (
            <FormGroup
              className="scope-guidance"
              helperText={
                <span className="scope-guidance-count" aria-live="polite">
                  {text.guidanceCount(guidanceUsed, guidanceMax)}
                </span>
              }
            >
              <p className="muted" id="scope-guidance-hint">
                {text.guidanceHint}
              </p>
              <TextArea
                id="scope-description"
                aria-label={text.guidance}
                aria-describedby="scope-guidance-hint"
                data-scope-field="description"
                fill
                rows={12}
                maxLength={guidanceMax}
                value={value.description ?? ''}
                placeholder={text.guidancePlaceholder}
                onChange={event => patch({ description: event.target.value })}
              />
            </FormGroup>
          )}
          {error && <ErrorView error={error} retry={() => void submit()} />}
        </section>
      </div>
      <DialogFooter
        className="wizard-footer"
        actions={
          <>
            <span className="form-state">{dirty ? ui.dirty : text.draftNote}</span>
            <Button disabled={busy} onClick={onClose}>
              {ui.cancel}
            </Button>
            <Button
              disabled={busy || !dirty}
              onClick={() => {
                if (window.confirm(text.resetConfirm)) {
                  setValue(structuredClone(initial));
                  setAttempted(false);
                  setError(undefined);
                  setStep(0);
                }
              }}
            >
              {text.reset}
            </Button>
            {step > 0 && (
              <Button disabled={busy} onClick={() => setStep(step - 1)}>
                {text.previous}
              </Button>
            )}
            {step < lastStep ? (
              <Button
                intent="primary"
                onClick={() => {
                  setAttempted(true);
                  const first = Object.keys(errors).find(field => stepFields[step].includes(field));
                  if (first) focusError(first);
                  else {
                    setStep(step + 1);
                    setAttempted(false);
                  }
                }}
              >
                {text.next}
              </Button>
            ) : (
              <Button intent="primary" loading={busy} onClick={() => void submit()}>
                {ui.stageAction}
              </Button>
            )}
          </>
        }
      />
    </Dialog>
  );
}
