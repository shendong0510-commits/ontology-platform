import { FormGroup, HTMLSelect, InputGroup, TagInput } from '@blueprintjs/core';
import { State, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { route, updateParams } from '@/lib/state/router';
import type { Property, Resource, ValueConstraints, ValueReference, ValueType } from '@/lib/model/types';
import { valueTypeText as text } from '@/lib/text/uiText';
import {
  formatReference,
  isValueType,
  limitFields,
  patternDescription,
  patternTemplates,
  releasesOf,
  sameValueReference,
  type ConstraintDraft,
} from '@/lib/model/valueTypeModel';

import { resourceLabel } from '@/lib/text/displayLabels';
import { codeOption, type ValueLabels } from '@/lib/text/valueLabels';

export function ValueTypeLink({ reference, resources }: { reference: ValueReference; resources: Resource[] }) {
  const { profile, params } = useWorkspace();
  const definition = resources.find(item => item.kind === 'valueType' && item.apiName === reference.apiName);
  if (!definition) return <code>{formatReference(reference)}</code>;
  return (
    <a
      className="shared-property-origin"
      href={route(profile, 'catalog', {
        kind: 'valueType',
        rid: definition.rid,
        cs: params.get('cs') ?? undefined,
        valueRelease: reference.version,
      })}
    >
      {resourceLabel(definition)} · {reference.version}
    </a>
  );
}

export function ValueVersionPicker({
  reference,
  dataType,
  resources,
  id,
  field,
  locked,
  inherited,
  issue,
  onChange,
  linkSource = true,
}: {
  reference?: ValueReference | null;
  dataType: Property['dataType'];
  resources: Resource[];
  id: string;
  field: string;
  locked?: boolean;
  inherited?: boolean;
  issue?: string;
  onChange: (reference: ValueReference | null) => void;
  linkSource?: boolean;
}) {
  const choices = resources.filter(isValueType).flatMap(definition =>
    releasesOf(definition).flatMap(release => {
      const candidate = { apiName: definition.apiName, version: release.valueVersion };
      if (
        release.baseType !== dataType.base ||
        (definition.status === 'deprecated' && !sameValueReference(reference, candidate))
      )
        return [];
      return [
        {
          reference: candidate,
          value: formatReference(candidate),
          label: resourceLabel(definition) + ' · ' + release.valueVersion,
        },
      ];
    }),
  );
  if (!reference && !choices.length) return null;
  const selected = reference ? formatReference(reference) : '';
  const unavailable = !!reference && !choices.some(choice => choice.value === selected);
  return (
    <FormGroup
      className="shared-property-picker"
      label={text.pinnedVersion}
      labelFor={id}
      helperText={
        issue ?? (inherited ? text.sharedPin : locked ? text.stablePin : dataType.array ? text.arrayItems : undefined)
      }
      intent={issue ? 'danger' : 'none'}
    >
      <HTMLSelect
        id={id}
        name="valueType"
        data-field={field}
        value={selected}
        disabled={inherited || locked}
        options={[
          { value: '', label: text.noPin },
          ...(unavailable ? [{ value: selected, label: selected, disabled: true }] : []),
          ...choices.map(({ value, label }) => ({ value, label })),
        ]}
        onChange={event => onChange(choices.find(option => option.value === event.target.value)?.reference ?? null)}
      />
      {reference && linkSource && <ValueTypeLink reference={reference} resources={resources} />}
    </FormGroup>
  );
}

function PatternSummary({ expression }: { expression: string }) {
  const description = patternDescription(expression);
  return (
    <>
      <div>{description?.rule ?? text.patternCustom}</div>
      {description && <small className="muted">{text.patternExample(description.example)}</small>}
      <details className="value-pattern-expression">
        <summary>{text.patternExact}</summary>
        <code>{expression}</code>
      </details>
    </>
  );
}

export function ConstraintSummary({
  constraints,
  labels,
}: {
  constraints: ValueConstraints;
  labels?: ValueLabels | null;
}) {
  const entries = Object.entries(constraints);
  if (!entries.length) return <p className="muted">{text.noConstraints}</p>;
  return (
    <dl className="definition-list">
      {entries.map(([key, value]) => (
        <div className="value-constraint-detail" key={key}>
          <dt>{text.constraintNames[key] ?? key}</dt>
          <dd>
            {key === 'pattern' && typeof value === 'string' ? (
              <PatternSummary expression={value} />
            ) : (
              <code>
                {Array.isArray(value) ? value.map(code => codeOption(code, labels).label).join('、') : String(value)}
              </code>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** 给每个代码起一个显示名。不属于版本契约，已发布的版本也能改。 */
export function CodeLabelFields({
  codes,
  labels,
  onChange,
}: {
  codes: string[];
  labels: ValueLabels | null | undefined;
  onChange: (labels: ValueLabels | undefined) => void;
}) {
  if (!codes.length) return null;
  const set = (code: string, name: string) => {
    const next = { ...labels };
    if (name) next[code] = name;
    else delete next[code];
    onChange(Object.keys(next).length ? next : undefined);
  };
  return (
    <FormGroup label={text.codeLabels} helperText={text.codeLabelsHelp}>
      <div className="value-code-labels">
        {codes.map(code => (
          <label key={code}>
            <code>{code}</code>
            <InputGroup
              aria-label={text.codeLabel(code)}
              autoComplete="off"
              maxLength={50}
              value={labels?.[code] ?? ''}
              onChange={event => set(code, event.target.value)}
            />
          </label>
        ))}
      </div>
    </FormGroup>
  );
}

export function ValueConstraintFields({
  base,
  draft,
  errors,
  onChange,
}: {
  base: string;
  draft: ConstraintDraft;
  errors: Record<string, string>;
  onChange: (value: ConstraintDraft) => void;
}) {
  const enumError = errors['constraints/allowedValues'];
  const enumInputProps = { id: 'value-allowed', autoComplete: 'off', 'data-field': 'constraints/allowedValues' };
  return (
    <div className="value-constraint-fields">
      {limitFields(base).map(field => {
        const path = 'constraints/' + field;
        const problem = errors[path];
        const value = draft.limits[field] ?? '';
        const update = (next: string) => onChange({ ...draft, limits: { ...draft.limits, [field]: next } });
        const description = field === 'pattern' ? patternDescription(value) : undefined;
        const input = (
          <InputGroup
            id={'value-' + field}
            autoComplete="off"
            spellCheck={false}
            data-field={path}
            maxLength={field === 'pattern' ? 256 : undefined}
            value={value}
            onChange={event => update(event.target.value)}
          />
        );
        return (
          <FormGroup
            key={field}
            label={text.constraintNames[field]}
            labelFor={'value-' + field}
            intent={problem ? 'danger' : 'none'}
            helperText={
              problem ??
              (description
                ? description.rule + ' ' + text.patternExample(description.example)
                : field === 'pattern'
                  ? text.patternHelp
                  : undefined)
            }
          >
            {field === 'pattern' ? (
              <div className="value-pattern-editor">
                {input}
                <HTMLSelect
                  aria-label={text.patternTemplate}
                  value=""
                  options={[
                    { value: '', label: text.patternTemplate, disabled: true },
                    ...patternTemplates.map(item => ({ value: item.id, label: item.name })),
                  ]}
                  onChange={event => {
                    const selected = patternTemplates.find(item => item.id === event.target.value);
                    if (selected) update(selected.expression);
                  }}
                />
              </div>
            ) : (
              input
            )}
          </FormGroup>
        );
      })}
      <FormGroup
        label={text.constraintNames.allowedValues}
        labelFor="value-allowed"
        intent={enumError ? 'danger' : 'none'}
        helperText={enumError ?? text.enumEntry}
      >
        <TagInput
          fill
          addOnBlur
          separator={false}
          values={draft.choices}
          inputValue={draft.pending}
          inputProps={enumInputProps}
          onInputChange={event => onChange({ ...draft, pending: event.target.value })}
          onChange={choices => onChange({ ...draft, choices: choices.map(String), pending: '' })}
        />
      </FormGroup>
    </div>
  );
}

export function ValueTypeDetails({ definition, resources }: { definition: ValueType; resources: Resource[] }) {
  const { profile, params, selectedDraft, resources: committed } = useWorkspace();
  const versions = releasesOf(definition);
  const selected = versions.find(release => release.valueVersion === params.get('valueRelease')) ?? versions[0];
  const published = committed?.find(doc => doc.rid === definition.rid);
  const publishedRelease = isValueType(published)
    ? releasesOf(published).find(release => release.valueVersion === selected.valueVersion)
    : undefined;
  const isPublished =
    publishedRelease &&
    publishedRelease.baseType === selected.baseType &&
    Object.keys(publishedRelease.constraints).length === Object.keys(selected.constraints).length &&
    Object.entries(publishedRelease.constraints).every(
      ([key, value]) => JSON.stringify(value) === JSON.stringify(selected.constraints[key as keyof ValueConstraints]),
    );
  const version = { apiName: definition.apiName, version: selected.valueVersion };
  const usage = resources.flatMap<{ doc: Resource; property?: NonNullable<Resource['properties']>[number] }>(doc => {
    if (doc.kind === 'sharedPropertyType' && sameValueReference(doc.valueType, version)) {
      return [{ doc, property: undefined }];
    }
    return (Array.isArray(doc.properties) ? doc.properties : [])
      .filter(property => sameValueReference(property.valueType, version))
      .map(property => ({ doc, property }));
  });
  return (
    <section className="shared-property-details" aria-label={text.kind}>
      <div className="value-version-context">
        <FormGroup label={text.exactVersion} labelFor="value-selected-release">
          <HTMLSelect
            id="value-selected-release"
            value={selected.valueVersion}
            options={versions.map(release => release.valueVersion)}
            onChange={event =>
              updateParams(params, { valueRelease: event.target.value, valuePage: undefined }, profile, 'catalog')
            }
          />
        </FormGroup>
        <span className="muted">
          {isPublished ? text.published : text.staged} · {selected.baseType}
        </span>
      </div>
      <ConstraintSummary constraints={selected.constraints} labels={definition.valueLabels} />
      <div className="shared-use-heading">
        <h2>{text.uses}</h2>
      </div>
      <Table
        label={text.uses}
        data={usage}
        page={Number(params.get('valuePage') ?? 0)}
        onPage={page => updateParams(params, { valuePage: String(page) }, profile, 'catalog')}
        columns={[
          {
            id: 'definition',
            header: text.definition,
            cell: ({ row }) => (
              <a
                href={route(profile, 'catalog', {
                  rid: row.original.doc.rid,
                  prop: row.original.property?.rid,
                  tab: row.original.doc.kind === 'interfaceType' ? 'properties' : undefined,
                  cs: selectedDraft?.id ?? 'new',
                })}
              >
                {resourceLabel(row.original.doc)}
              </a>
            ),
          },
          {
            id: 'property',
            header: text.usingProperty,
            cell: ({ row }) => <code>{row.original.property?.apiName ?? row.original.doc.apiName}</code>,
          },
        ]}
        empty={<State icon="folder-open" title={text.noUses} />}
      />
    </section>
  );
}
