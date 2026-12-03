import { FormGroup, HTMLSelect } from '@blueprintjs/core';
import { State, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { propertyVisibilityLabel, propertyVisibilityText } from '@/lib/text/explorerText';
import { route, updateParams } from '@/lib/state/router';
import {
  applySharedProperty,
  sameDataType,
  sharedProperties,
  sharedPropertyUsage,
} from '@/lib/model/sharedPropertyModel';
import type { Property, Resource, SharedProperty } from '@/lib/model/types';
import { sharedPropertyText as text, valueTypeText } from '@/lib/text/uiText';
import { ValueTypeLink } from './ValueTypes';

export function SharedPropertyLink({ source, className }: { source: SharedProperty; className?: string }) {
  const { profile, params, resources, selectedDraft } = useWorkspace();
  const committed = resources?.find(item => item.rid === source.rid);
  const staged = selectedDraft?.operations.some(op => (op.targetRid ?? op.value?.rid) === source.rid);
  const version = committed && !staged ? ` · v${committed.version}` : '';
  return (
    <a
      className={className}
      title={resourceLabel(source)}
      href={route(profile, 'catalog', {
        ...Object.fromEntries(params),
        kind: 'sharedPropertyType',
        rid: source.rid,
        tab: undefined,
        new: undefined,
        step: undefined,
        edit: undefined,
        prop: undefined,
        field: undefined,
        sharedReturn: undefined,
        sharedDraft: undefined,
        sharedProp: undefined,
      })}
    >
      {resourceLabel(source)}
      {version}
    </a>
  );
}

export function SharedPropertyPicker({
  property,
  resources,
  siblings,
  selectId,
  field,
  disabled,
  contractLocked,
  fresh,
  issue,
  onChange,
  showSourceLink = true,
}: {
  property: Property;
  resources: Resource[];
  siblings: Property[];
  selectId: string;
  field: string;
  disabled?: boolean;
  contractLocked?: boolean;
  fresh?: boolean;
  issue?: string;
  showSourceLink?: boolean;
  onChange: (updated: Property) => void;
}) {
  const sources = sharedProperties(resources);
  const source = sources.find(item => item.apiName === property.sharedPropertyType);
  const available = sources.filter(
    item =>
      item === source ||
      (item.status !== 'deprecated' &&
        (fresh || sameDataType(property, item)) &&
        !siblings.some(sibling => sibling.rid !== property.rid && sibling.sharedPropertyType === item.apiName)),
  );
  const missing = property.sharedPropertyType && !source ? property.sharedPropertyType : null;
  const helper =
    issue ??
    (contractLocked
      ? text.sourceLocked
      : missing
        ? text.unavailable
        : source
          ? text.follows
          : !available.length
            ? text.noCompatible
            : undefined);
  return (
    <FormGroup
      className="shared-property-picker"
      label={text.reference}
      labelFor={selectId}
      helperText={helper}
      intent={issue || missing ? 'danger' : 'none'}
    >
      <HTMLSelect
        id={selectId}
        name="sharedPropertyType"
        data-field={field}
        value={property.sharedPropertyType ?? ''}
        disabled={disabled || contractLocked}
        options={[
          { value: '', label: text.local },
          ...(missing ? [{ value: missing, label: missing + ' · ' + text.unavailable, disabled: true }] : []),
          ...available.map(item => ({ value: item.apiName, label: resourceLabel(item) + ' · ' + item.apiName })),
        ]}
        onChange={event =>
          onChange(
            applySharedProperty(
              property,
              sources.find(item => item.apiName === event.target.value),
            ),
          )
        }
      />
      {source && showSourceLink && <SharedPropertyLink source={source} className="shared-property-origin" />}
    </FormGroup>
  );
}

export function SharedPropertyDetails({
  definition,
  projected,
}: {
  definition: SharedProperty;
  projected: Resource[];
}) {
  const { profile, params, resources, selectedDraft } = useWorkspace();
  const original = resources?.find(item => item.rid === definition.rid);
  const committed = sharedPropertyUsage(original?.apiName ?? '', resources ?? []);
  const current = sharedPropertyUsage(definition.apiName, projected);
  const committedIds = new Set(committed.map(item => item.key));
  const currentIds = new Set(current.map(item => item.key));
  const detached = committed.filter(item => !currentIds.has(item.key));
  const rows = [
    ...current.map(item => ({ ...item, state: committedIds.has(item.key) ? text.merged : text.stagedReference })),
    ...detached.map(item => ({ ...item, state: text.stagedDetach })),
  ];
  const stagedCount = current.filter(item => !committedIds.has(item.key)).length;
  const summary = [text.usageCount(text.merged, committed.length)];
  if (stagedCount) summary.push(text.usageCount(text.stagedReference, stagedCount));
  if (detached.length) summary.push(text.usageCount(text.stagedDetach, detached.length));
  return (
    <section className="shared-property-details" aria-label={text.definition}>
      <dl className="definition-list">
        <dt>{text.baseType}</dt>
        <dd>
          <code>
            {definition.dataType.base}
            {definition.dataType.array ? '[]' : ''}
          </code>
        </dd>
        <dt>{propertyVisibilityLabel}</dt>
        <dd>{propertyVisibilityText[definition.visibility] ?? propertyVisibilityText.normal}</dd>
        {definition.valueType && (
          <>
            <dt>{valueTypeText.pinnedVersion}</dt>
            <dd>
              <ValueTypeLink reference={definition.valueType} resources={projected} />
            </dd>
          </>
        )}
      </dl>
      <div className="shared-use-heading">
        <h2>{text.useList}</h2>
        <span className="muted">{summary.join(' · ')}</span>
      </div>
      <Table
        label={text.useList}
        data={rows}
        page={Number(params.get('sharedPage') ?? 0)}
        onPage={page => updateParams(params, { sharedPage: String(page) }, profile, 'catalog')}
        columns={[
          {
            id: 'type',
            header: text.type,
            cell: ({ row }) => (
              <a
                id={`shared-usage-${row.original.key}`}
                href={route(profile, 'catalog', {
                  ...Object.fromEntries(params),
                  kind: row.original.type.kind,
                  rid: row.original.type.rid,
                  tab: 'properties',
                  prop: row.original.property.rid,
                  cs: row.original.state === text.stagedDetach ? 'new' : (selectedDraft?.id ?? 'new'),
                  sharedReturn: definition.rid,
                  sharedDraft: selectedDraft?.id ?? params.get('cs') ?? 'new',
                  sharedProp: row.original.key,
                })}
              >
                {resourceLabel(row.original.type)}
              </a>
            ),
          },
          { id: 'property', header: text.property, cell: ({ row }) => <code>{row.original.property.apiName}</code> },
          {
            id: 'domains',
            header: '分组',
            cell: ({ row }) =>
              projected
                .filter(doc => doc.kind === 'typeGroup' && doc.members?.includes(row.original.type.apiName))
                .map(resourceLabel)
                .join('、') || '—',
          },
          { accessorKey: 'state', header: '状态' },
        ]}
        empty={<State icon="folder-open" title={text.noUses} />}
      />
    </section>
  );
}
