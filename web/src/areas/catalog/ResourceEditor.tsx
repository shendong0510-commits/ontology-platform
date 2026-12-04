import { ObjectBackingFields } from './ObjectBackingFields';
import type { Asset } from '@/lib/model/bindingTypes';
import { PropertyRows } from './PropertyRows';
import { TableStep } from './TableStep';
import { bindingFromTable, typeFromTable, unmappedErrors, type TableChoice } from './tableToType';
import { RelationDiagram, RelationFormPicker } from '@/kit/RelationDiagram';
import { TypeAppearance } from './TypeAppearance';
import { relationForm, withRelationForm } from '@/lib/model/relationForm';
import {
  copy,
  fields,
  interfaceText,
  kinds,
  sharedPropertyText as shared,
  tableStepText,
  ui,
  valueTypeText,
} from '@/lib/text/uiText';
import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  FormGroup,
  HTMLSelect,
  InputGroup,
  TagInput,
  TextArea,
} from '@blueprintjs/core';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '@/lib/api/api';
import { ErrorView, Loading, Status } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { InterfaceLinkFields, InterfacePropertyFields } from './InterfaceDefinitionFields';
import { interfaceDraftErrors } from './interfaceModel';
import { resourceLabel } from '@/lib/text/displayLabels';
import { propertyVisibilityLabel, propertyVisibilityOptions, propertyVisibilityText } from '@/lib/text/explorerText';
import { validateResource } from '@/lib/model/model';
import { navigate, route, updateParams, useDirty } from '@/lib/state/router';
import { findingNote } from '@/lib/state/editTarget';
import { isInterfaceDefinition, type Binding, type ChangeSet, type Resource } from '@/lib/model/types';
import { propertyBases } from '@/lib/model/sharedPropertyModel';
import { CodeLabelFields, ConstraintSummary, ValueConstraintFields, ValueVersionPicker } from './ValueTypes';
import {
  isValueType,
  newConstraints,
  parseConstraints,
  releasesOf,
  suggestedVersion,
  versionPattern,
} from '@/lib/model/valueTypeModel';

export function ResourceEditor({
  initial,
  others,
  editing,
  onClose,
  workspaceId = 'catalog',
  onStaged,
}: {
  initial: Resource;
  others: Resource[];
  editing: boolean;
  onClose: () => void;
  workspaceId?: string;
  onStaged?: (value: Resource, cs: ChangeSet) => void;
}) {
  const workspace = useWorkspace();
  const { profile, params, stage, stageAll, selectedDraft, version, identity } = workspace;
  const [baseline] = useState({ version, draft: selectedDraft?.id, revision: selectedDraft?.revision });
  const publishing = params.get('publishValue') === '1';
  const [initialForm] = useState(() => {
    const form = structuredClone(initial);
    if (publishing && isValueType(form)) form.valueVersion = suggestedVersion(form);
    return form;
  });
  const [value, setValue] = useState(initialForm);
  const [initialConstraints] = useState(() => newConstraints(initialForm.constraints));
  const [constraintDraft, setConstraintDraft] = useState(initialConstraints);
  const [aliasInput, setAliasInput] = useState('');
  const dirty =
    JSON.stringify(value) !== JSON.stringify(initialForm) ||
    !!aliasInput.trim() ||
    JSON.stringify(constraintDraft) !== JSON.stringify(initialConstraints);
  useDirty(dirty);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const property = value.kind === 'objectType';
  const interfaceKind = isInterfaceDefinition(value);
  const group = value.kind === 'typeGroup';
  const relation = value.kind === 'linkType';
  const endName = (apiName?: string) => {
    const type = others.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
    return type && resourceLabel(type);
  };
  const sharedProperty = value.kind === 'sharedPropertyType';
  const committed = workspace.resources?.find(doc => doc.rid === value.rid);
  const valueKind = isValueType(value);
  const published = isValueType(committed) ? committed : undefined;
  const released = valueKind && !publishing && value.valueVersion === published?.valueVersion;
  const parsed = valueKind && !released ? parseConstraints(constraintDraft, value.baseType) : undefined;
  // 新建对象类型先选表，选了就把列带成属性；编辑和复制不走这一步。
  const tableStep =
    property &&
    !editing &&
    !params.has('copy') &&
    ['assets:read', 'models:propose'].every(op => identity.operations.includes(op));
  const offset = tableStep ? 1 : 0;
  const [choice, setChoice] = useState<TableChoice>();
  const [skippedColumns, setSkippedColumns] = useState<string[]>([]);
  const steps = interfaceKind
    ? [copy.c178, interfaceText.properties, interfaceText.links, copy.c181]
    : property
      ? [...(tableStep ? [tableStepText.step] : []), copy.c178, copy.c179, copy.c181]
      : group
        ? [copy.c178, copy.c182, copy.c181]
        : sharedProperty
          ? [copy.c178, shared.typeAndDisplay, copy.c181]
          : valueKind
            ? [copy.c178, valueTypeText.constraints, copy.c181]
            : [copy.c183, copy.c154, copy.c159, copy.c181];
  const requestedStep = Number(params.get('step') ?? (params.get('field')?.includes('/properties/') ? 1 : 0));
  const step = Math.min(steps.length - 1, Math.max(0, Number.isFinite(requestedStep) ? requestedStep : 0));
  // 其余判断都按去掉数据步骤后的页码算。
  const page = step - offset;
  const missingColumns = unmappedErrors(value, choice);
  const errors = validateResource(value, others);
  if (interfaceKind) Object.assign(errors, interfaceDraftErrors(value, others));
  if ((sharedProperty || valueKind || interfaceKind) && value.aliases.length > 20) errors.aliases = shared.aliasLimit;
  else if ((sharedProperty || valueKind || interfaceKind) && aliasInput.trim()) errors.aliases = shared.aliasEntry;
  if (valueKind && !versionPattern.test(value.valueVersion)) errors.valueVersion = valueTypeText.versionFormat;
  else if (
    valueKind &&
    publishing &&
    published &&
    releasesOf(published).some(release => release.valueVersion === value.valueVersion)
  ) {
    errors.valueVersion = valueTypeText.sameVersion;
  }
  Object.assign(errors, parsed?.errors);
  const root = useRef<HTMLDivElement>(null);
  const locatedField = params.get('field')?.replace(/^\//, '');
  const located = locatedField
    ? { field: locatedField, message: findingNote(profile, params.get('cs'), value, locatedField) }
    : undefined;
  const jump = (next: number) =>
    updateParams(params, { step: String(next), field: undefined }, profile, workspaceId, true);
  const pickTable = (asset: Asset) => {
    const made = typeFromTable(asset, value);
    setChoice({ asset, readMode: choice?.readMode ?? 'materialized', columns: made.columns });
    setSkippedColumns(made.skipped.map(column => column.name));
    patch({ ...made.patch, displayName: value.displayName || asset.tableComment?.trim() || '' });
  };
  const focus = (path: string) =>
    requestAnimationFrame(() => {
      const key = path.replace(/^\//, '');
      const field = key.startsWith('constraints/') ? key.split('/').slice(0, 2).join('/') : key;
      const exact = root.current?.querySelector<HTMLElement>(`[data-field="${CSS.escape(field)}"]`);
      const child = root.current?.querySelector<HTMLElement>(`[data-field^="${CSS.escape(field + '/')}"]`);
      (exact ?? child)?.focus();
    });
  useEffect(() => {
    const path = params.get('field');
    if (path) focus(path);
  }, [params]);
  const patch = (next: Partial<Resource>) => setValue(previous => ({ ...previous, ...next }));
  const submit = async () => {
    setAttempted(true);
    const first = Object.keys(errors)[0];
    if (first) {
      const targetStep =
        first.startsWith('properties/') ||
        first === 'extends' ||
        first === 'objectBacking' ||
        (property && ['primaryKey', 'titleProperty'].includes(first)) ||
        (sharedProperty && /^(dataType|visibility|valueType)/.test(first)) ||
        (valueKind && first.startsWith('constraints'))
          ? 1
          : ['primaryKey', 'titleProperty'].includes(first) ||
              first.includes('To') ||
              first.startsWith('linkConstraints/')
            ? 2
            : 0;
      if (targetStep !== page) jump(targetStep + offset);
      focus(first);
      return;
    }
    if (
      interfaceKind &&
      (version !== baseline.version ||
        selectedDraft?.id !== baseline.draft ||
        selectedDraft?.revision !== baseline.revision)
    ) {
      setError(new ApiError('RESOURCE_CONFLICT', interfaceText.stale, '—', 409));
      return;
    }
    if (Object.keys(missingColumns).length) {
      if (page !== 1) jump(1 + offset);
      return;
    }
    setBusy(true);
    setError(undefined);
    const staged = parsed ? { ...value, constraints: parsed.constraints } : value;
    try {
      const cs = choice
        ? await stageAll([staged, bindingFromTable(staged, choice)], copy.c185)
        : await stage(staged, editing ? copy.c184 : copy.c185);
      if (onStaged) onStaged(staged, cs);
      else
        navigate(
          route(profile, 'catalog', {
            ...Object.fromEntries(params),
            new: undefined,
            edit: undefined,
            step: undefined,
            field: undefined,
            publishValue: undefined,
            valueRelease: valueKind ? value.valueVersion : undefined,
            rid: value.rid,
            cs: cs.id,
          }),
          { permitDirty: true },
        );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', copy.c186, copy.c002));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void submit();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const field = (key: 'apiName' | 'displayName' | 'owner', label: string, helper?: string) => (
    <FormGroup
      label={label}
      labelFor={'resource-' + key}
      helperText={attempted && errors[key] ? errors[key] : helper}
      intent={attempted && errors[key] ? 'danger' : 'none'}
    >
      <InputGroup
        id={'resource-' + key}
        data-field={key}
        name={key}
        autoComplete="off"
        spellCheck={false}
        maxLength={key === 'displayName' ? 120 : 100}
        value={value[key]}
        readOnly={key === 'apiName' && !!published}
        onChange={event => patch({ [key]: event.target.value })}
        intent={attempted && errors[key] ? 'danger' : 'none'}
      />
    </FormGroup>
  );
  const aliasInputProps = { id: 'resource-aliases', autoComplete: 'off', 'data-field': 'aliases' };
  const metadata = (
    <>
      {field('displayName', copy.c078)}
      {field('apiName', copy.c079, editing ? copy.c187 : copy.c188)}
      <FormGroup label={copy.c169} labelFor="resource-description">
        <TextArea
          id="resource-description"
          data-field="description"
          name="description"
          autoComplete="off"
          fill
          maxLength={4000}
          rows={3}
          value={value.description}
          onChange={event => patch({ description: event.target.value })}
        />
      </FormGroup>
      <div className="form-pair">
        {field('owner', copy.c086)}
        <FormGroup label={copy.c080} labelFor="resource-status">
          <HTMLSelect
            id="resource-status"
            data-field="status"
            value={value.status}
            onChange={event => patch({ status: event.target.value })}
            options={[
              { value: 'experimental', label: copy.c189 },
              { value: 'active', label: copy.c190 },
              { value: 'deprecated', label: copy.c191 },
            ]}
          />
        </FormGroup>
      </div>
      {(sharedProperty || valueKind || interfaceKind) && (
        <FormGroup
          label={fields.aliases}
          labelFor="resource-aliases"
          helperText={attempted && errors.aliases ? errors.aliases : shared.aliasEntry}
          intent={attempted && errors.aliases ? 'danger' : 'none'}
        >
          <TagInput
            fill
            addOnBlur
            values={value.aliases}
            inputValue={aliasInput}
            onInputChange={event => setAliasInput(event.target.value)}
            inputProps={aliasInputProps}
            onChange={aliases => {
              patch({ aliases: aliases.map(String) });
              setAliasInput('');
            }}
          />
        </FormGroup>
      )}
      {valueKind && (
        <div className="form-pair">
          <FormGroup
            label={valueTypeText.exactVersion}
            labelFor="resource-value-version"
            intent={attempted && errors.valueVersion ? 'danger' : 'none'}
            helperText={attempted ? errors.valueVersion : undefined}
          >
            <InputGroup
              id="resource-value-version"
              data-field="valueVersion"
              autoComplete="off"
              maxLength={29}
              readOnly={released}
              value={value.valueVersion}
              onChange={event => patch({ valueVersion: event.target.value })}
            />
          </FormGroup>
          <FormGroup
            label={shared.baseType}
            labelFor="resource-value-base"
            helperText={published ? valueTypeText.baseStable : undefined}
          >
            <HTMLSelect
              id="resource-value-base"
              data-field="baseType"
              options={propertyBases}
              value={value.baseType}
              disabled={!!published}
              onChange={event => patch({ baseType: event.target.value })}
            />
          </FormGroup>
        </div>
      )}
    </>
  );
  const select = (key: 'source' | 'target', label: string, options: { value: string; label: string }[]) => (
    <FormGroup
      label={label}
      labelFor={key}
      helperText={attempted ? errors[key] : undefined}
      intent={attempted && errors[key] ? 'danger' : 'none'}
    >
      <HTMLSelect
        id={key}
        data-field={key}
        value={value[key]}
        options={[{ value: '', label: copy.c192 }, ...options]}
        onChange={event => patch({ [key]: event.target.value })}
      />
    </FormGroup>
  );
  return (
    <Dialog
      isOpen
      onOpened={() => {
        const path = params.get('field');
        if (path) focus(path);
      }}
      onClose={onClose}
      title={
        publishing
          ? valueTypeText.stageRelease
          : copy.c194(editing ? copy.c193 : copy.c095, kinds.find(kind => kind.id === value.kind)?.label ?? '')
      }
      className={`resource-wizard${choice ? ' is-wide' : ''}`}
      canOutsideClickClose={false}
      canEscapeKeyClose
      shouldReturnFocusOnClose
      isCloseButtonShown={false}
    >
      <div className="wizard-layout" ref={root}>
        <aside className="wizard-steps">
          <ol>
            {steps.map((label, index) => (
              <li key={label} className={index === step ? 'current-step' : ''}>
                <button
                  type="button"
                  onClick={() => {
                    if (editing || index <= step) jump(index);
                  }}
                  disabled={!editing && index > step}
                  aria-current={index === step ? 'step' : undefined}
                >
                  <span>{index + 1}</span>
                  {label}
                </button>
              </li>
            ))}
          </ol>
          <div className="wizard-note">
            {dirty ? ui.dirty : copy.c195}
            <br />
            {copy.c196}
          </div>
        </aside>
        <section className="wizard-content">
          <div className="wizard-step-heading">
            <span className="eyebrow">
              {copy.c197}
              {step + 1} {copy.c198}
              {steps.length}
            </span>
            <h2>{steps[step]}</h2>
          </div>
          {tableStep && step === 0 && (
            <TableStep
              choice={choice}
              skipped={skippedColumns}
              onPick={pickTable}
              onMode={readMode => setChoice(previous => previous && { ...previous, readMode })}
              used={assetId => {
                const owner = (others as unknown as Binding[]).find(
                  doc => doc.kind === 'binding' && doc.assetId === assetId && doc.bindingKind === 'object',
                );
                const type = owner && others.find(doc => doc.kind === 'objectType' && doc.apiName === owner.target);
                return type ? resourceLabel(type) : undefined;
              }}
              onClear={() => {
                setChoice(undefined);
                setSkippedColumns([]);
                patch({
                  apiName: initialForm.apiName,
                  properties: structuredClone(initialForm.properties),
                  primaryKey: initialForm.primaryKey,
                  titleProperty: initialForm.titleProperty,
                });
              }}
            />
          )}
          {page === 0 && (
            <>
              {property && <TypeAppearance value={value} others={others} onChange={patch} />}
              {metadata}
              {relation && (
                <div className="form-pair">
                  {select(
                    'source',
                    copy.c199,
                    others
                      .filter(doc => doc.kind === 'objectType')
                      .map(doc => ({ value: doc.apiName, label: `${resourceLabel(doc)} · ${doc.apiName}` })),
                  )}
                  {select(
                    'target',
                    copy.c200,
                    others
                      .filter(doc => doc.kind === 'objectType')
                      .map(doc => ({ value: doc.apiName, label: `${resourceLabel(doc)} · ${doc.apiName}` })),
                  )}
                </div>
              )}
            </>
          )}
          {interfaceKind && page === 1 && (
            <InterfacePropertyFields
              value={value}
              committed={isInterfaceDefinition(committed) ? committed : undefined}
              resources={others}
              errors={attempted ? errors : {}}
              onChange={patch}
            />
          )}
          {interfaceKind && page === 2 && (
            <InterfaceLinkFields
              value={value}
              committed={isInterfaceDefinition(committed) ? committed : undefined}
              resources={others}
              errors={attempted ? errors : {}}
              onChange={patch}
            />
          )}
          {property && page === 1 && (
            <PropertyRows
              value={value}
              committed={committed}
              others={others}
              errors={attempted ? errors : {}}
              issue={attempted ? (errors.primaryKey ?? errors.titleProperty) : undefined}
              located={located}
              isKnown={rid => editing && !!initial.properties?.some(item => item.rid === rid)}
              onChange={patch}
              source={
                choice && {
                  columns: choice.asset.columns ?? [],
                  mapping: choice.columns,
                  missing: attempted ? missingColumns : {},
                  onMap: (rid, column) =>
                    setChoice(previous => previous && { ...previous, columns: { ...previous.columns, [rid]: column } }),
                }
              }
            />
          )}
          {group && page === 1 && (
            <>
              <h2>{copy.c156}</h2>
              <div className="member-list" tabIndex={-1} data-field="members">
                {value.members
                  ?.filter(name => !others.some(doc => doc.kind === 'objectType' && doc.apiName === name))
                  .map(name => (
                    <Checkbox
                      key={name}
                      data-field={'members/' + name}
                      checked
                      onChange={() => patch({ members: value.members!.filter(member => member !== name) })}
                    >
                      {copy.missingMember(name)}
                    </Checkbox>
                  ))}
                {others
                  .filter(doc => doc.kind === 'objectType')
                  .map(doc => (
                    <Checkbox
                      key={doc.rid}
                      checked={value.members?.includes(doc.apiName)}
                      onChange={event =>
                        patch({
                          members: event.currentTarget.checked
                            ? [...value.members!, doc.apiName]
                            : value.members!.filter(name => name !== doc.apiName),
                        })
                      }
                    >
                      {doc.displayName}
                      <code>{doc.apiName}</code>
                    </Checkbox>
                  ))}
              </div>
              {!others.some(doc => doc.kind === 'objectType') && <p>{copy.c203}</p>}
              <FormGroup label={copy.c204} labelFor="group-order">
                <InputGroup
                  id="group-order"
                  type="number"
                  value={String(value.displayOrder)}
                  onChange={event =>
                    patch({ displayOrder: Math.max(-9999, Math.min(9999, Number(event.target.value) || 0)) })
                  }
                />
              </FormGroup>
            </>
          )}
          {valueKind &&
            page === 1 &&
            (released ? (
              <>
                <p className="muted">{valueTypeText.publishedContract}</p>
                <ConstraintSummary constraints={value.constraints} labels={value.valueLabels} />
              </>
            ) : (
              <ValueConstraintFields
                base={value.baseType}
                draft={constraintDraft}
                errors={attempted ? errors : {}}
                onChange={setConstraintDraft}
              />
            ))}
          {valueKind && page === 1 && (
            <CodeLabelFields
              codes={
                released ? (value.constraints.allowedValues ?? []).map(String) : constraintDraft.choices.map(String)
              }
              labels={value.valueLabels}
              onChange={valueLabels => patch({ valueLabels })}
            />
          )}
          {sharedProperty && page === 1 && value.dataType && (
            <>
              <FormGroup label={shared.baseType} labelFor="resource-data-type">
                <HTMLSelect
                  id="resource-data-type"
                  data-field="dataType/base"
                  options={propertyBases}
                  value={value.dataType.base}
                  onChange={event => patch({ dataType: { ...value.dataType!, base: event.target.value } })}
                />
              </FormGroup>
              <Checkbox
                data-field="dataType/array"
                checked={value.dataType.array}
                onChange={event => patch({ dataType: { ...value.dataType!, array: event.currentTarget.checked } })}
              >
                {shared.array}
              </Checkbox>
              <FormGroup label={propertyVisibilityLabel} labelFor="resource-visibility">
                <HTMLSelect
                  id="resource-visibility"
                  data-field="visibility"
                  value={value.visibility}
                  options={propertyVisibilityOptions}
                  onChange={event => patch({ visibility: event.target.value })}
                />
              </FormGroup>
              <ValueVersionPicker
                reference={value.valueType}
                dataType={value.dataType}
                resources={others}
                id="shared-value-version"
                field="valueType"
                locked={committed?.status === 'active'}
                issue={attempted ? errors.valueType : undefined}
                onChange={valueType => patch({ valueType })}
                linkSource={false}
              />
            </>
          )}
          {relation && (step === 1 || step === 2) && (
            <>
              {step === 1 && (
                <RelationFormPicker
                  value={relationForm(value)}
                  source={endName(value.source)}
                  target={endName(value.target)}
                  onChange={form =>
                    patch({
                      ...withRelationForm(value, form),
                      objectBacking: form === 'manyToMany' ? value.objectBacking : undefined,
                    })
                  }
                />
              )}
              {step === 1 && relationForm(value) === 'manyToMany' && (
                <ObjectBackingFields
                  value={value}
                  others={others}
                  issue={attempted ? errors.objectBacking : undefined}
                  onChange={objectBacking => patch({ objectBacking })}
                />
              )}
              <div className="rel-preview">
                <RelationDiagram link={value} all={others} />
              </div>
              {step === 2 &&
                (['sourceToTarget', 'targetToSource'] as const).map(side => (
                  <section className="link-side" key={side}>
                    <h2>{side === 'sourceToTarget' ? copy.c205 : copy.c206}</h2>
                    <div className="form-pair">
                      {(['displayName', 'apiName'] as const).map(key => (
                        <FormGroup
                          key={key}
                          label={key === 'apiName' ? copy.c152 : copy.c151}
                          labelFor={side + key}
                          helperText={attempted ? errors[side + '/' + key] : key === 'apiName' ? copy.c212 : undefined}
                          intent={attempted && errors[side + '/' + key] ? 'danger' : 'none'}
                        >
                          <InputGroup
                            id={side + key}
                            data-field={side + '/' + key}
                            name={side + key}
                            maxLength={key === 'apiName' ? 100 : 120}
                            autoComplete="off"
                            value={value[side]![key]}
                            onChange={event => patch({ [side]: { ...value[side], [key]: event.target.value } })}
                          />
                        </FormGroup>
                      ))}
                    </div>
                  </section>
                ))}
            </>
          )}
          {step === steps.length - 1 && (
            <>
              <div className="check-summary">
                <h2>{value.displayName || copy.c213}</h2>
                <code>{value.apiName}</code>
                <Status value={value.status} />
                <p>{value.description || copy.c214}</p>
              </div>
              <dl className="definition-list">
                <dt>{copy.c215}</dt>
                <dd>
                  <code>{value.rid}</code>
                </dd>
                <dt>{copy.c086}</dt>
                <dd>{value.owner}</dd>
                {property ? (
                  <>
                    <dt>{copy.c179}</dt>
                    <dd>{value.properties?.map(prop => prop.apiName).join('、')}</dd>
                    <dt>{copy.c216}</dt>
                    <dd>
                      <code>
                        {value.primaryKey} / {value.titleProperty}
                      </code>
                    </dd>
                  </>
                ) : group ? (
                  <>
                    <dt>{copy.c182}</dt>
                    <dd>{value.members?.join('、') || copy.c217}</dd>
                  </>
                ) : sharedProperty ? (
                  <>
                    <dt>{shared.baseType}</dt>
                    <dd>
                      <code>
                        {value.dataType?.base}
                        {value.dataType?.array ? '[]' : ''}
                      </code>
                    </dd>
                    <dt>{propertyVisibilityLabel}</dt>
                    <dd>{propertyVisibilityText[value.visibility ?? 'normal']}</dd>
                    {value.aliases.length > 0 && (
                      <>
                        <dt>{fields.aliases}</dt>
                        <dd>{value.aliases.join('、')}</dd>
                      </>
                    )}
                  </>
                ) : valueKind ? (
                  <>
                    <dt>{valueTypeText.exactVersion}</dt>
                    <dd>
                      <code>{value.valueVersion}</code>
                    </dd>
                    <dt>{shared.baseType}</dt>
                    <dd>
                      <code>{value.baseType}</code>
                    </dd>
                    <dt>{valueTypeText.constraints}</dt>
                    <dd>
                      <ConstraintSummary constraints={parsed?.constraints ?? value.constraints} />
                    </dd>
                  </>
                ) : interfaceKind ? (
                  <>
                    <dt>{interfaceText.properties}</dt>
                    <dd>{value.properties.map(slot => slot.apiName).join('、') || '—'}</dd>
                    <dt>{interfaceText.links}</dt>
                    <dd>{value.linkConstraints.map(slot => slot.apiName).join('、') || '—'}</dd>
                    {value.extends.length > 0 && (
                      <>
                        <dt>{interfaceText.parents}</dt>
                        <dd>{value.extends.join('、')}</dd>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <dt>{copy.c183}</dt>
                    <dd>
                      <code>
                        {value.source} → {value.target}
                      </code>
                    </dd>
                    <dt>{copy.c154}</dt>
                    <dd>
                      {value.sourceToTarget?.cardinality} / {value.targetToSource?.cardinality}
                    </dd>
                    <dt>{copy.c152}</dt>
                    <dd>
                      <code>
                        {value.sourceToTarget?.apiName} / {value.targetToSource?.apiName}
                      </code>
                    </dd>
                  </>
                )}
              </dl>
              <Callout intent={Object.keys(errors).length ? 'warning' : 'none'}>
                {Object.keys(errors).length ? copy.c218(Object.keys(errors).length) : copy.c219}
              </Callout>
            </>
          )}
          {error && <ErrorView error={error} retry={() => void submit()} />}
        </section>
      </div>
      <DialogFooter
        className="wizard-footer"
        actions={
          <>
            <span className="form-state" />
            <Button disabled={busy} onClick={onClose}>
              {ui.cancel}
            </Button>
            {dirty && editing && (
              <Button
                disabled={busy}
                onClick={() => {
                  if (window.confirm(copy.c221)) {
                    setValue(structuredClone(initialForm));
                    setConstraintDraft(initialConstraints);
                    setAliasInput('');
                  }
                }}
              >
                {copy.c176}
              </Button>
            )}
            {step > 0 && (
              <Button disabled={busy} onClick={() => jump(step - 1)}>
                {copy.c222}
              </Button>
            )}
            {step < steps.length - 1 ? (
              <Button
                intent="primary"
                onClick={() => {
                  setAttempted(true);
                  const blocking =
                    page < 0
                      ? undefined
                      : (Object.keys(errors).find(key =>
                          relation && step === 1
                            ? key === 'objectBacking'
                            : page === 0
                              ? [
                                  'apiName',
                                  'displayName',
                                  'owner',
                                  'source',
                                  'target',
                                  'aliases',
                                  'valueVersion',
                                ].includes(key)
                              : step === 1 && valueKind
                                ? key.startsWith('constraints/')
                                : step === 1 && sharedProperty
                                  ? key === 'valueType'
                                  : interfaceKind
                                    ? key.startsWith(step === 1 ? 'properties/' : 'linkConstraints/')
                                    : property && page === 1
                                      ? key.startsWith('properties/') || ['primaryKey', 'titleProperty'].includes(key)
                                      : step === 2,
                        ) ??
                        (page === 1 && Object.keys(missingColumns).length
                          ? 'properties/' + Object.keys(missingColumns)[0]
                          : undefined));
                  if (blocking) focus(blocking);
                  else {
                    setAttempted(false);
                    jump(step + 1);
                  }
                }}
              >
                {copy.c223}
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

export function DeleteConfirmation({
  resource,
  dependencies,
  lookup,
  blockReason,
  onCancel,
  onDelete,
}: {
  resource: Resource;
  dependencies: Pick<Resource, 'rid' | 'kind' | 'apiName' | 'displayName'>[];
  lookup: { loading: boolean; error?: ApiError; retry: () => void };
  blockReason?: string;
  onCancel: () => void;
  onDelete: () => Promise<void>;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  return (
    <Dialog isOpen title={copy.c229} onClose={onCancel} canOutsideClickClose={false} isCloseButtonShown={false}>
      <DialogBody>
        <p>
          {copy.c230}
          <strong>{resourceLabel(resource)}</strong>
          {copy.c231}
        </p>
        <h2 className="spaced">{copy.c232}</h2>
        {lookup.error ? (
          <ErrorView error={lookup.error} retry={lookup.retry} />
        ) : lookup.loading ? (
          <Loading />
        ) : dependencies.length ? (
          <ul>
            {dependencies.map(item => {
              const kind = kinds.find(entry => entry.id === item.kind)?.label;
              return (
                <li key={item.rid}>
                  {kind && `${kind} · `}
                  {resourceLabel(item)} · <code>{item.apiName}</code>
                </li>
              );
            })}
          </ul>
        ) : (
          <p>{copy.c233}</p>
        )}
        {blockReason ? (
          <Callout intent="warning">{blockReason}</Callout>
        ) : lookup.loading || lookup.error ? null : (
          <>
            <p className="muted">{copy.c234}</p>
            <Checkbox checked={confirmed} onChange={event => setConfirmed(event.currentTarget.checked)}>
              {copy.c235}
            </Checkbox>
          </>
        )}
        {error && <ErrorView error={error} retry={() => setError(undefined)} />}
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button onClick={onCancel} disabled={busy}>
              {copy.c175}
            </Button>
            <Button
              intent="danger"
              disabled={!!blockReason || lookup.loading || !!lookup.error || !confirmed}
              loading={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onDelete();
                } catch (caught) {
                  setError(caught as ApiError);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {copy.c236}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
