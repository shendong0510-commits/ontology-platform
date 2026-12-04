import { copy } from '@/lib/text/uiText';
import { semanticRoleText } from '@/lib/text/semanticRoleText';
import { resourceLabel } from '@/lib/text/displayLabels';
import {
  Button,
  Callout,
  Checkbox,
  Classes,
  Drawer,
  FormGroup,
  HTMLSelect,
  InputGroup,
  Tab,
  Tabs,
  TextArea,
} from '@blueprintjs/core';
import type { ColumnDef } from '@tanstack/react-table';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '@/lib/api/api';
import { CopyValue, ErrorView, Heading, State, Status, Table } from '@/kit/components';
import { BindingStatus } from '@/areas/data/BindingReports';
import { TypeDependents } from './TypeDependents';
import { Exchange, ExchangeActions } from '@/areas/exchange/Exchange';
import { compareNames } from '@/lib/model/explorerModel';
import {
  explorerText,
  propertyVisibilityLabel,
  propertyVisibilityOptions,
  propertyVisibilityText,
} from '@/lib/text/explorerText';
import { useWorkspace } from '@/lib/state/context';
import { InterfaceDetails } from './InterfaceDetails';
import { InterfaceMappings } from './InterfaceMappings';
import { CatalogList } from './CatalogList';
import {
  duplicateResource,
  mutableStates,
  nameError,
  newProperty,
  newResource,
  project,
  ridPrefix,
} from '@/lib/model/model';
import { ResourceEditor } from './ResourceEditor';
import { ResourceDeletion } from './ResourceDeletion';
import { TypeWorkspace } from './TypeWorkspace';
import { ResourceHeader } from './ResourceHeader';
import { LinkTypeDetails } from './LinkTypeDetails';
import { isActionType } from '@/lib/api/actionsApi';
import { isFunction } from '@/lib/api/functionsApi';
import { ActionTypeDetails, FunctionDetails } from '@/areas/kinetics/KineticDetails';
import { ImpactPanel } from './ImpactPanel';
import { ActionTypeEditor } from '@/areas/kinetics/ActionTypeEditor';
import { FunctionEditor } from '@/areas/kinetics/FunctionEditor';
import { newActionType, newFunction } from '@/areas/kinetics/kineticModel';
import { rememberResource } from '@/lib/state/recentResources';
import { navigate, route, updateParams, useDirty } from '@/lib/state/router';
import { SharedPropertyDetails, SharedPropertyLink, SharedPropertyPicker } from './SharedProperties';
import { propertyBases, sharedProperties, sharedPropertyIssues } from '@/lib/model/sharedPropertyModel';
import {
  isInterfaceDefinition,
  objectProperties,
  type Property,
  type Resource,
  type SharedProperty,
} from '@/lib/model/types';
import { ValueTypeDetails, ValueTypeLink, ValueVersionPicker } from './ValueTypes';
import { isValueType, referenceProblem } from '@/lib/model/valueTypeModel';
import { catalogText, kinds, sharedPropertyText as shared, ui, valueTypeText } from '@/lib/text/uiText';
import '@/areas/catalog/sharedProperties.css';
import '@/areas/catalog/valueTypes.css';
import '@/areas/catalog/interfaces.css';

export function Catalog() {
  const { profile, resources, catalogError, refresh, identity, params, selectedDraft } = useWorkspace();
  const [deleting, setDeleting] = useState<Resource>();
  const projected = useMemo(() => project(resources ?? [], selectedDraft), [resources, selectedDraft]);
  const kind =
    params.get('kind') ?? kinds.find(item => params.get('rid')?.startsWith(ridPrefix(item.id)))?.id ?? 'objectType';
  const selected = projected.find(doc => doc.rid === params.get('rid'));
  const detail = params.has('rid');
  const newKind = params.get('new');
  const editing = params.get('edit') === '1';
  // Workspace refreshes preserve the canvas now. Each new wizard must therefore
  // own a fresh identity instead of relying on a page unmount to reset it.
  const copied = projected.find(doc => doc.rid === params.get('copy'));
  const newValue = useMemo(
    () =>
      copied && copied.kind === newKind
        ? duplicateResource(copied, catalogText.copyName(resourceLabel(copied)))
        : newResource(
            newKind &&
              ['objectType', 'linkType', 'typeGroup', 'sharedPropertyType', 'valueType', 'interfaceType'].includes(
                newKind,
              )
              ? newKind
              : 'objectType',
          ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [newKind, copied?.rid],
  );
  const editable =
    identity.operations.includes('models:propose') && (!selectedDraft || mutableStates.has(selectedDraft.state));
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'catalog');
  const selectedKind = kinds.find(value => value.id === kind);
  const back = () => {
    const usageSource = params.get('sharedReturn');
    if (usageSource && ['objectType', 'interfaceType'].includes(kind)) {
      const entry = params.get('sharedProp') ?? params.get('prop');
      if (
        !update({
          kind: 'sharedPropertyType',
          rid: usageSource,
          prop: undefined,
          tab: undefined,
          field: undefined,
          cs: params.get('sharedDraft') ?? undefined,
          sharedReturn: undefined,
          sharedDraft: undefined,
          sharedProp: undefined,
        })
      )
        return;
      if (entry) requestAnimationFrame(() => document.getElementById(`shared-usage-${entry}`)?.focus());
      return;
    }
    const entry = kind === 'property' ? params.get('prop') : params.get('rid');
    if (
      !update({
        rid: undefined,
        prop: undefined,
        tab: undefined,
        edit: undefined,
        mapping: undefined,
        field: undefined,
        valueRelease: undefined,
        valuePage: undefined,
      })
    )
      return;
    if (entry) requestAnimationFrame(() => document.getElementById(`catalog-entry-${entry}`)?.focus());
  };
  const closeEditor = () =>
    update({
      new: undefined,
      copy: undefined,
      edit: undefined,
      step: undefined,
      field: undefined,
      publishValue: undefined,
    });
  if (['import', 'export'].includes(params.get('exchange') ?? '')) return <Exchange key={params.get('exchange')} />;
  if (catalogError)
    return (
      <>
        <Heading title={copy.c087} layer={copy.c088} actions={<ExchangeActions />} />
        <ErrorView error={catalogError} retry={refresh} />
      </>
    );
  if (!identity.operations.includes('metadata:read'))
    return (
      <>
        <Heading title={copy.c087} layer={copy.c088} actions={<ExchangeActions />} />
        <State
          icon="lock"
          title={ui.noPermission}
          description={copy.c089}
          action={<a href={route(profile, 'reviews')}>{copy.c090}</a>}
        />
      </>
    );
  const requestedKind = kinds.find(item => item.id === newKind);
  if ((newKind && !requestedKind) || (detail && !selectedKind))
    return (
      <>
        <Heading title={requestedKind?.label ?? selectedKind?.label ?? copy.c087} layer={copy.c088} />
        <State
          icon="help"
          title={copy.c097}
          description={copy.c098}
          action={<a href={route(profile, 'catalog')}>{copy.c094}</a>}
        />
      </>
    );
  return (
    <>
      {detail && selected ? (
        <ResourceDetail
          key={selected.rid}
          resource={selected}
          all={projected}
          editable={editable}
          onBack={back}
          onDelete={() => setDeleting(selected)}
        />
      ) : detail ? (
        <>
          <Heading title={copy.c091} layer={copy.c088} />
          <State title={copy.c092} description={copy.c093} action={<Button onClick={back}>{copy.c094}</Button>} />
        </>
      ) : (
        <>
          {selectedKind ? (
            <CatalogList kind={kind} onDelete={setDeleting} />
          ) : (
            <>
              <Heading title={copy.c087} />
              <State
                title={copy.c097}
                icon="help"
                description={copy.c098}
                action={<a href={route(profile, 'catalog', { kind: 'objectType' })}>{copy.c094}</a>}
              />
            </>
          )}
        </>
      )}
      {(newKind || (editing && selected)) &&
        editable &&
        ((newKind ?? selected?.kind) === 'actionType' ? (
          <ActionTypeEditor
            key={'action:' + (selected?.rid ?? 'new')}
            initial={editing && isActionType(selected) ? selected : newActionType()}
            editing={editing}
            others={projected}
            onClose={closeEditor}
          />
        ) : (newKind ?? selected?.kind) === 'functionSignature' ? (
          <FunctionEditor
            key={'function:' + (selected?.rid ?? 'new')}
            initial={editing && isFunction(selected) ? selected : newFunction()}
            editing={editing}
            others={projected}
            onClose={closeEditor}
          />
        ) : (
          <ResourceEditor
            key={(newKind ?? 'edit') + (selected?.rid ?? '') + (params.get('publishValue') ?? '')}
            initial={editing && selected ? selected : newValue}
            editing={editing}
            others={projected}
            onClose={closeEditor}
          />
        ))}
      {deleting && (
        <ResourceDeletion
          resource={deleting}
          onCancel={() => setDeleting(undefined)}
          onStaged={() => {
            setDeleting(undefined);
            if (detail) back();
          }}
        />
      )}
    </>
  );
}

function ResourceDetail({
  resource,
  all,
  editable,
  onBack,
  onDelete,
}: {
  resource: Resource;
  all: Resource[];
  editable: boolean;
  onBack: () => void;
  onDelete: () => void;
}) {
  const { profile, params, selectedDraft, diagnostics, resources } = useWorkspace();
  useEffect(() => {
    rememberResource(profile, resource.rid);
  }, [profile, resource.rid]);
  const tab = params.get('tab') ?? 'properties';
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'catalog');
  const propId = params.get('prop');
  const properties = objectProperties(resource);
  const prop = properties.find(value => value.rid === propId);
  const newProp = useMemo(() => (propId === 'new' ? newProperty() : undefined), [propId]);
  const links = all.filter(doc => doc.kind === 'linkType' && [doc.source, doc.target].includes(resource.apiName));
  const sharedSources = sharedProperties(all);
  const committed = resources?.find(item => item.rid === resource.rid);
  const touched =
    selectedDraft?.operations.some(op => (op.targetRid ?? op.objectTypeRid ?? op.value?.rid) === resource.rid) ||
    !!(
      committed &&
      resource.kind === 'objectType' &&
      JSON.stringify(committed.properties) !== JSON.stringify(resource.properties)
    );
  const columns: ColumnDef<Property>[] = [
    {
      accessorKey: 'displayName',
      header: copy.c125,
      cell: ({ row }) => {
        const source = sharedSources.find(item => item.apiName === row.original.sharedPropertyType);
        const label = resourceLabel(row.original);
        return (
          <>
            <a
              title={label}
              href={route(profile, 'catalog', { ...Object.fromEntries(params), prop: row.original.rid })}
            >
              {label}
            </a>
            {source ? (
              <SharedPropertyLink source={source} className="shared-property-origin" />
            ) : (
              row.original.valueType && <ValueTypeLink reference={row.original.valueType} resources={all} />
            )}
          </>
        );
      },
    },
    {
      accessorKey: 'apiName',
      header: copy.c079,
      cell: ({ row }) => (
        <code className="ellipsis" title={row.original.apiName}>
          {row.original.apiName}
        </code>
      ),
    },
    {
      id: 'dataType',
      header: copy.c126,
      cell: ({ row }) => (
        <code>
          {row.original.dataType.base}
          {row.original.dataType.array ? '[]' : ''}
        </code>
      ),
    },
    {
      id: 'roles',
      header: copy.c127,
      cell: ({ row }) => (
        <span className="constraint-tags">
          {resource.primaryKey === row.original.apiName && <span>{copy.c128}</span>}
          {resource.titleProperty === row.original.apiName && <span>{copy.c129}</span>}
          {row.original.required && <span>{copy.c130}</span>}
          {row.original.semanticRole && <span>{semanticRoleText.roles[row.original.semanticRole]}</span>}
          {row.original.searchable && <span>{semanticRoleText.searchable.label}</span>}
        </span>
      ),
    },
    { accessorKey: 'status', header: copy.c080, cell: ({ row }) => <Status value={row.original.status} /> },
    {
      accessorKey: 'visibility',
      header: propertyVisibilityLabel,
      cell: ({ row }) => propertyVisibilityText[row.original.visibility] ?? propertyVisibilityText.normal,
    },
  ];
  if (resource.kind === 'objectType')
    return (
      <TypeWorkspace
        resource={resource}
        all={all}
        links={links}
        editable={editable}
        touched={touched}
        backLabel={params.has('sharedReturn') ? shared.kind : copy.c087}
        onBack={onBack}
        onDelete={onDelete}
        onEdit={() => update({ edit: '1', step: '0', prop: undefined })}
        onSection={section =>
          update({ tab: section, prop: undefined, field: undefined, mapping: undefined, usageScope: undefined })
        }
        sections={{
          properties: (
            <>
              <div className="tw-section-toolbar">
                <div className="key-summary">
                  <span>
                    {copy.c142}
                    <code>{resource.primaryKey}</code>
                  </span>
                  <span>
                    {copy.c143}
                    <code>{resource.titleProperty}</code>
                  </span>
                </div>
                {editable && !propId && (
                  <Button small icon="add" onClick={() => update({ tab: 'properties', prop: 'new' })}>
                    {copy.c141}
                  </Button>
                )}
              </div>
              <Table data={properties} columns={columns} label={copy.c144} />
            </>
          ),
          links: <Table data={links} columns={linkColumns(profile, params)} label={copy.c145} />,
          interfaces: <InterfaceMappings type={resource} all={all} editable={editable} />,
          dependents: <TypeDependents resource={resource} />,
        }}
        drawer={
          propId && (propId === 'new' || prop) ? (
            <PropertyDrawer
              key={propId}
              property={propId === 'new' ? newProp! : prop!}
              resource={resource}
              sharedResources={all}
              editable={editable}
              isNew={propId === 'new'}
              onClose={() => update({ tab: 'properties', prop: undefined, field: undefined })}
            />
          ) : undefined
        }
      />
    );
  return (
    <>
      <ResourceHeader
        resource={resource}
        all={all}
        status={touched ? 'draft' : resource.status}
        onBack={onBack}
        backLabel={
          params.has('sharedReturn') && ['objectType', 'interfaceType'].includes(resource.kind)
            ? shared.kind
            : copy.c087
        }
        actions={
          editable ? (
            <>
              {isValueType(resource) && committed && !touched && (
                <Button
                  intent="primary"
                  icon="add"
                  onClick={() => update({ edit: '1', step: '0', publishValue: '1', prop: undefined })}
                >
                  {valueTypeText.newRelease}
                </Button>
              )}
              <Button icon="edit" onClick={() => update({ edit: '1', step: '0', prop: undefined })}>
                {copy.c132}
              </Button>
              <Button variant="minimal" icon="trash" onClick={onDelete} aria-label={copy.c131} title={copy.c131} />
            </>
          ) : undefined
        }
      />
      {['objectType', 'linkType'].includes(resource.kind) && !resource.objectBacking && (
        <div className="binding-entry">
          <span>{copy.c083}</span>
          <a href={route(profile, 'bindings', { target: resource.apiName, cs: selectedDraft?.id ?? 'new' })}>
            <BindingStatus
              value={
                diagnostics
                  ? (diagnostics.types.find(type => type.rid === resource.rid)?.state ?? 'unbound')
                  : 'unknown'
              }
            />{' '}
            · {copy.c137} →
          </a>
          {resource.kind === 'objectType' && (
            <a href={route(profile, 'objects', { type: resource.apiName })}>{explorerText.viewInstances} →</a>
          )}
        </div>
      )}
      <details className="resource-identifiers">
        <summary>{copy.c135}</summary>
        <CopyValue value={resource.rid} label="rid" />
        {['objectType', 'linkType', 'typeGroup'].includes(resource.kind) && (
          <>
            <a href={route(profile, 'graph', { centerRid: resource.rid })}>{copy.c136}</a>
            <a href={route(profile, 'bindings', { target: resource.apiName, cs: selectedDraft?.id ?? 'new' })}>
              {copy.c137}
            </a>
          </>
        )}
      </details>
      {resource.kind === 'objectType' ? (
        <>
          <div className="detail-tabs">
            <Tabs
              id="type-detail-tabs"
              selectedTabId={tab}
              onChange={value => update({ tab: String(value), prop: undefined, mapping: undefined, field: undefined })}
            >
              <Tab id="properties" title={copy.c138(resource.properties?.length ?? 0)} />
              <Tab id="links" title={copy.c139(links.length)} />
              <Tab id="interfaces" title={copy.c140} />
            </Tabs>
            {tab === 'properties' && editable && !propId && (
              <Button small icon="add" onClick={() => update({ prop: 'new' })}>
                {copy.c141}
              </Button>
            )}
          </div>
          <div className={propId ? 'type-content with-drawer' : 'type-content'}>
            {tab === 'properties' ? (
              <>
                <div className="key-summary">
                  <span>
                    {copy.c142}
                    <code>{resource.primaryKey}</code>
                  </span>
                  <span>
                    {copy.c143}
                    <code>{resource.titleProperty}</code>
                  </span>
                </div>
                <Table data={properties} columns={columns} label={copy.c144} />
              </>
            ) : tab === 'links' ? (
              <Table data={links} columns={linkColumns(profile, params)} label={copy.c145} />
            ) : (
              <InterfaceMappings type={resource} all={all} editable={editable} />
            )}
          </div>
          <div className={propId ? 'type-content with-drawer' : 'type-content'}>
            <ImpactPanel rid={resource.rid} />
            <TypeDependents resource={resource} />
          </div>
          {propId && (propId === 'new' || prop) && (
            <PropertyDrawer
              key={propId}
              property={propId === 'new' ? newProp! : prop!}
              resource={resource}
              sharedResources={all}
              editable={editable}
              isNew={propId === 'new'}
              onClose={() => update({ prop: undefined, field: undefined })}
            />
          )}
        </>
      ) : resource.kind === 'linkType' ? (
        <>
          <LinkTypeDetails resource={resource} all={all} />
          <ImpactPanel rid={resource.rid} />
        </>
      ) : resource.kind === 'sharedPropertyType' ? (
        <>
          <SharedPropertyDetails definition={resource as SharedProperty} projected={all} />
          <ImpactPanel rid={resource.rid} />
        </>
      ) : isValueType(resource) ? (
        <>
          <ValueTypeDetails definition={resource} resources={all} />
          <ImpactPanel rid={resource.rid} />
        </>
      ) : isInterfaceDefinition(resource) ? (
        <>
          <InterfaceDetails definition={resource} all={all} />
          <ImpactPanel rid={resource.rid} />
        </>
      ) : isActionType(resource) ? (
        <>
          <ActionTypeDetails definition={resource} all={all} />
          <ImpactPanel rid={resource.rid} />
        </>
      ) : isFunction(resource) ? (
        <>
          <FunctionDetails definition={resource} all={all} />
          <ImpactPanel rid={resource.rid} />
        </>
      ) : (
        <Table
          data={all.filter(doc => resource.members?.includes(doc.apiName)).sort(compareNames)}
          columns={[
            {
              accessorKey: 'displayName',
              header: copy.c156,
              cell: ({ row }) => (
                <a href={route(profile, 'catalog', { rid: row.original.rid })}>{resourceLabel(row.original)}</a>
              ),
            },
            { accessorKey: 'apiName', header: copy.c079, cell: info => <code>{String(info.getValue())}</code> },
          ]}
          label={copy.c157}
        />
      )}
    </>
  );
}

function linkColumns(profile: string, params: URLSearchParams): ColumnDef<Resource>[] {
  return [
    {
      accessorKey: 'displayName',
      header: copy.c158,
      cell: ({ row }) => (
        <a href={route(profile, 'catalog', { ...Object.fromEntries(params), rid: row.original.rid, tab: undefined })}>
          {resourceLabel(row.original)}
        </a>
      ),
    },
    { accessorKey: 'source', header: copy.c150 },
    { accessorKey: 'target', header: copy.c153 },
    {
      id: 'sides',
      header: copy.c159,
      cell: ({ row }) => (
        <code>
          {row.original.sourceToTarget?.apiName} / {row.original.targetToSource?.apiName}
        </code>
      ),
    },
    {
      id: 'cardinality',
      header: copy.c154,
      cell: ({ row }) => (
        <code>
          {row.original.sourceToTarget?.cardinality} / {row.original.targetToSource?.cardinality}
        </code>
      ),
    },
  ];
}

function PropertyDrawer({
  property,
  resource,
  sharedResources,
  isNew,
  editable,
  onClose,
}: {
  property: Property;
  resource: Resource;
  sharedResources: Resource[];
  isNew: boolean;
  editable: boolean;
  onClose: () => void;
}) {
  const { stage, profile, params, resources } = useWorkspace();
  const [value, setValue] = useState(() => structuredClone(property));
  const [key, setKey] = useState(resource.primaryKey === property.apiName);
  const [title, setTitle] = useState(resource.titleProperty === property.apiName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [attempted, setAttempted] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const dirty =
    JSON.stringify(value) !== JSON.stringify(property) ||
    key !== (resource.primaryKey === property.apiName) ||
    title !== (resource.titleProperty === property.apiName);
  useDirty(dirty);
  const sharedSources = sharedProperties(sharedResources);
  const sharedSource = sharedSources.find(source => source.apiName === value.sharedPropertyType);
  const sharedIssue = sharedPropertyIssues(value, sharedSources, objectProperties(resource));
  const valueIssue = referenceProblem(value.valueType, value.dataType.base, sharedResources);
  const committed = resources?.find(item => item.rid === resource.rid);
  const prior = objectProperties(committed).find(item => item.rid === property.rid);
  const sourceLocked = !!prior && (committed?.status === 'active' || prior.status === 'active');
  const inherits = value.sharedPropertyType !== null;
  const validation =
    sharedIssue ||
    valueIssue ||
    (!value.displayName.trim()
      ? copy.c160
      : nameError(value.apiName, false) ||
        (resource.properties?.some(item => item.rid !== value.rid && item.apiName === value.apiName)
          ? copy.c161
          : key && (!value.required || value.dataType.array || !['string', 'integer'].includes(value.dataType.base))
            ? copy.c162
            : title && (value.dataType.array || value.dataType.base !== 'string')
              ? copy.c163
              : ''));
  const submit = async () => {
    setAttempted(true);
    if (validation) {
      root.current
        ?.querySelector<HTMLElement>(
          sharedIssue ? '#prop-shared-source' : valueIssue ? '#prop-value-version' : 'input:not(:disabled)',
        )
        ?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    const rename = (name: string | undefined) => (name === property.apiName ? value.apiName : name);
    try {
      const cs = await stage(
        {
          ...resource,
          primaryKey: key ? value.apiName : rename(resource.primaryKey),
          titleProperty: title ? value.apiName : rename(resource.titleProperty),
          properties: isNew
            ? [...resource.properties!, value]
            : resource.properties!.map(item => (item.rid === value.rid ? value : item)),
        },
        copy.c164,
      );
      navigate(
        route(profile, 'catalog', {
          ...Object.fromEntries(params),
          tab: 'properties',
          prop: undefined,
          field: undefined,
          cs: cs.id,
        }),
        { permitDirty: true },
      );
    } catch (caught) {
      setError(caught as ApiError);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (editable) void submit();
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });
  useEffect(() => {
    const field = params.get('field')?.split('/').at(-1);
    if (field)
      requestAnimationFrame(() => root.current?.querySelector<HTMLElement>(`[name="${CSS.escape(field)}"]`)?.focus());
  }, [params]);
  return (
    <Drawer
      isOpen
      title={isNew ? copy.c141 : copy.c165}
      size="var(--drawer-width)"
      className="property-drawer"
      hasBackdrop={false}
      enforceFocus={false}
      canOutsideClickClose={false}
      isCloseButtonShown={false}
      onClose={onClose}
      shouldReturnFocusOnClose
    >
      <div className="property-drawer-content" ref={root} role="dialog" aria-label={copy.c165} aria-modal="false">
        <div className={Classes.DRAWER_BODY}>
          <div className="drawer-topline">
            <span>{dirty ? ui.dirty : copy.c166}</span>
            <Button variant="minimal" small icon="cross" aria-label={copy.c167} onClick={onClose} />
          </div>
          <form
            onSubmit={event => {
              event.preventDefault();
              if (editable) void submit();
            }}
          >
            <fieldset disabled={!editable || busy}>
              <SharedPropertyPicker
                property={value}
                resources={sharedResources}
                siblings={objectProperties(resource)}
                selectId="prop-shared-source"
                field="sharedPropertyType"
                fresh={isNew}
                contractLocked={sourceLocked}
                issue={attempted ? sharedIssue : undefined}
                onChange={setValue}
              />
              <FormGroup label={copy.c125} labelFor="prop-name">
                <InputGroup
                  id="prop-name"
                  name="displayName"
                  readOnly={inherits}
                  autoComplete="off"
                  maxLength={120}
                  value={value.displayName}
                  onChange={event => setValue({ ...value, displayName: event.target.value })}
                />
              </FormGroup>
              <FormGroup label={copy.c079} labelFor="prop-api" helperText={copy.c168}>
                <InputGroup
                  id="prop-api"
                  name="apiName"
                  autoComplete="off"
                  maxLength={100}
                  value={value.apiName}
                  onChange={event => setValue({ ...value, apiName: event.target.value })}
                />
              </FormGroup>
              <FormGroup label={copy.c169} labelFor="prop-description">
                <TextArea
                  id="prop-description"
                  name="description"
                  readOnly={inherits}
                  fill
                  rows={3}
                  maxLength={4000}
                  value={value.description}
                  onChange={event => setValue({ ...value, description: event.target.value })}
                />
              </FormGroup>
              <FormGroup label={copy.c126} labelFor="prop-type">
                <HTMLSelect
                  id="prop-type"
                  disabled={inherits}
                  value={value.dataType.base}
                  options={propertyBases}
                  onChange={event => setValue({ ...value, dataType: { ...value.dataType, base: event.target.value } })}
                />
              </FormGroup>
              <ValueVersionPicker
                reference={value.valueType}
                dataType={value.dataType}
                resources={sharedResources}
                id="prop-value-version"
                field="valueType"
                locked={sourceLocked}
                inherited={!!sharedSource?.valueType}
                issue={attempted ? valueIssue : undefined}
                onChange={valueType => setValue({ ...value, valueType })}
              />
              <FormGroup
                label={propertyVisibilityLabel}
                labelFor="prop-visibility"
                helperText={explorerText.propertyVisibilityHelp}
              >
                <HTMLSelect
                  id="prop-visibility"
                  name="visibility"
                  disabled={inherits}
                  value={value.visibility}
                  options={propertyVisibilityOptions}
                  onChange={event => setValue({ ...value, visibility: event.target.value })}
                />
              </FormGroup>
              <Checkbox
                disabled={inherits}
                checked={value.dataType.array}
                onChange={event =>
                  setValue({ ...value, dataType: { ...value.dataType, array: event.currentTarget.checked } })
                }
              >
                {copy.c170}
              </Checkbox>
              <Checkbox
                checked={value.required}
                onChange={event => setValue({ ...value, required: event.currentTarget.checked })}
              >
                {copy.c130}
              </Checkbox>
              <Checkbox
                checked={key}
                disabled={resource.primaryKey === property.apiName}
                onChange={event => setKey(event.currentTarget.checked)}
              >
                {copy.c128}
                {resource.primaryKey === property.apiName ? copy.c171 : ''}
              </Checkbox>
              <Checkbox
                checked={title}
                disabled={resource.titleProperty === property.apiName}
                onChange={event => setTitle(event.currentTarget.checked)}
              >
                {copy.c172}
                {resource.titleProperty === property.apiName ? copy.c171 : ''}
              </Checkbox>
            </fieldset>
            {attempted && validation && <Callout intent="danger">{validation}</Callout>}
            {error && <ErrorView error={error} retry={() => void submit()} />}
          </form>
          <details className="resource-identifiers">
            <summary>{copy.c173}</summary>
            <CopyValue value={value.rid} label={copy.c174} />
          </details>
        </div>
        <div className={`${Classes.DRAWER_FOOTER} property-footer`}>
          <Button onClick={onClose}>{copy.c175}</Button>
          {dirty && (
            <Button
              onClick={() => {
                setValue(structuredClone(property));
                setKey(resource.primaryKey === property.apiName);
                setTitle(resource.titleProperty === property.apiName);
              }}
            >
              {copy.c176}
            </Button>
          )}
          {editable && (
            <Button intent="primary" loading={busy} onClick={() => void submit()}>
              {copy.c177}
            </Button>
          )}
        </div>
      </div>
    </Drawer>
  );
}
