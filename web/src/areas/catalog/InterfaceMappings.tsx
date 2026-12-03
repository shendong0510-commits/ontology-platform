import { Button, Callout, Dialog, DialogBody, DialogFooter, FormGroup, HTMLSelect } from '@blueprintjs/core';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '@/lib/api/api';
import { ErrorView, State, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { compatibleDirections, compatibleProperties, effectiveInterface, interfaceDefinitions } from './interfaceModel';
import { navigate, route, updateParams, useDirty } from '@/lib/state/router';
import type { InterfaceImplementation, Resource } from '@/lib/model/types';
import { interfaceText as text, ui } from '@/lib/text/uiText';

export function InterfaceMappings({ type, all, editable }: { type: Resource; all: Resource[]; editable: boolean }) {
  const { profile, params, selectedDraft, identity } = useWorkspace();
  const entries = type.implements ?? [];
  const definitions = interfaceDefinitions(all);
  const mapping = params.get('mapping');
  const edit = (name: string) => updateParams(params, { mapping: name, field: undefined }, profile, 'catalog');
  const close = () => updateParams(params, { mapping: undefined, field: undefined }, profile, 'catalog');
  return (
    <section className="interface-mappings" id="interface-mapping-table" tabIndex={-1}>
      {editable && definitions.length > entries.length && (
        <div className="inline-toolbar interface-mapping-toolbar">
          <Button small icon="add" intent="primary" onClick={() => edit('new')}>
            {text.addMapping}
          </Button>
        </div>
      )}
      <Table
        data={entries}
        label={text.mappings}
        columns={[
          {
            accessorKey: 'interfaceType',
            header: text.kind,
            cell: ({ row }) => {
              const definition = definitions.find(doc => doc.apiName === row.original.interfaceType);
              return definition ? (
                <a
                  href={route(profile, 'catalog', {
                    kind: 'interfaceType',
                    rid: definition.rid,
                    cs: selectedDraft?.id ?? 'new',
                  })}
                >
                  {resourceLabel(definition)}
                </a>
              ) : (
                <code>{row.original.interfaceType}</code>
              );
            },
          },
          {
            id: 'properties',
            header: text.properties,
            cell: ({ row }) => Object.keys(row.original.propertyMapping).length,
          },
          { id: 'links', header: text.links, cell: ({ row }) => Object.keys(row.original.linkMapping ?? {}).length },
          ...(editable
            ? [
                {
                  id: 'edit',
                  header: text.mapping,
                  cell: ({ row }: { row: { original: InterfaceImplementation } }) => (
                    <Button small variant="minimal" onClick={() => edit(row.original.interfaceType)}>
                      {text.editMapping}
                    </Button>
                  ),
                },
              ]
            : []),
        ]}
        empty={
          <State
            icon="properties"
            title={identity.role === 'consumer' ? text.consumerMapping : text.noMappings}
            description={!definitions.length && editable ? text.createBeforeMapping : undefined}
            action={
              !definitions.length && editable ? (
                <a
                  href={route(profile, 'catalog', {
                    kind: 'interfaceType',
                    new: 'interfaceType',
                    cs: selectedDraft?.id ?? 'new',
                  })}
                >
                  {text.create}
                </a>
              ) : undefined
            }
          />
        }
      />
      {!!mapping && editable && <MappingDialog key={mapping} type={type} all={all} mapping={mapping} close={close} />}
    </section>
  );
}

function MappingDialog({
  type,
  all,
  mapping,
  close,
}: {
  type: Resource;
  all: Resource[];
  mapping: string;
  close: () => void;
}) {
  const { profile, params, stage, selectedDraft, version, resources } = useWorkspace();
  const definitions = interfaceDefinitions(all);
  const prior = type.implements?.find(item => item.interfaceType === mapping);
  const available = prior
    ? definitions.filter(doc => doc.apiName === mapping)
    : definitions.filter(doc => !type.implements?.some(item => item.interfaceType === doc.apiName));
  const [selection, setSelection] = useState(prior?.interfaceType ?? available[0]?.apiName ?? '');
  const [entries, setEntries] = useState<Record<string, InterfaceImplementation>>(() =>
    prior ? { [prior.interfaceType]: structuredClone(prior) } : {},
  );
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [baseline] = useState({ version, id: selectedDraft?.id, revision: selectedDraft?.revision });
  const root = useRef<HTMLDivElement>(null);
  const definition = available.find(doc => doc.apiName === selection);
  const compiled = definition && effectiveInterface(definition, all);
  const entry = entries[selection] ?? { interfaceType: selection, propertyMapping: {}, linkMapping: {} };
  const committedType = resources?.find(doc => doc.rid === type.rid);
  const stable =
    committedType?.status === 'active' && definition?.status === 'active'
      ? committedType.implements?.find(item => item.interfaceType === selection)
      : undefined;
  const dirty =
    remove ||
    JSON.stringify(entry) !==
      JSON.stringify(prior ?? { interfaceType: selection, propertyMapping: {}, linkMapping: {} }) ||
    (!prior && Object.keys(entries).length > 0);
  useDirty(dirty);
  const update = (group: 'propertyMapping' | 'linkMapping', alias: string, target: string) => {
    const next = { ...entry[group] };
    if (target) next[alias] = target;
    else delete next[alias];
    setEntries(previous => ({ ...previous, [selection]: { ...entry, [group]: next } }));
  };
  const missing = compiled
    ? [
        ...compiled.properties
          .filter(slot => slot.required && !entry.propertyMapping[slot.apiName])
          .map(slot => `propertyMapping/${slot.apiName}`),
        ...compiled.linkConstraints
          .filter(slot => slot.required && !entry.linkMapping?.[slot.apiName])
          .map(slot => `linkMapping/${slot.apiName}`),
      ]
    : [];
  const focus = (field: string) =>
    requestAnimationFrame(() =>
      root.current?.querySelector<HTMLElement>(`[data-mapping-field="${CSS.escape(field)}"]`)?.focus(),
    );
  const reportField = params.get('field')?.split('/').slice(3).join('/');
  useEffect(() => {
    if (reportField) focus(reportField);
  }, [reportField]);
  const submit = async () => {
    if (busy) return;
    setAttempted(true);
    if (!remove && (!definition || missing.length)) {
      focus(missing[0] ?? 'interfaceType');
      return;
    }
    if (
      version !== baseline.version ||
      selectedDraft?.id !== baseline.id ||
      selectedDraft?.revision !== baseline.revision
    ) {
      setError(new ApiError('RESOURCE_CONFLICT', text.stale, '—', 409));
      return;
    }
    const entries = (type.implements ?? []).filter(item => item.interfaceType !== selection);
    if (!remove) entries.push(entry);
    setBusy(true);
    setError(undefined);
    try {
      const cs = await stage({ ...type, implements: entries }, text.rationale);
      navigate(
        route(profile, 'catalog', { ...Object.fromEntries(params), mapping: undefined, field: undefined, cs: cs.id }),
        { permitDirty: true },
      );
      requestAnimationFrame(() => document.getElementById('interface-mapping-table')?.focus());
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', ui.stageAction, '—'));
    } finally {
      setBusy(false);
    }
  };
  const selectable = (options: { value: string; label: string }[], current: string) => [
    { value: '', label: text.notMapped },
    ...options,
    ...(current && !options.some(option => option.value === current)
      ? [{ value: current, label: `${current} · ${text.mappingUnavailable}` }]
      : []),
  ];
  return (
    <Dialog
      isOpen
      className="interface-mapping-dialog"
      title={prior ? text.editMapping : text.addMapping}
      onClose={close}
      canOutsideClickClose={false}
      canEscapeKeyClose={!busy}
      shouldReturnFocusOnClose
    >
      <DialogBody>
        <div ref={root}>
          <div className="interface-mapping-context">
            <span>{resourceLabel(type)}</span>
            <code>{type.apiName}</code>
          </div>
          <FormGroup label={text.kind} labelFor="interface-mapping-kind">
            <HTMLSelect
              id="interface-mapping-kind"
              data-mapping-field="interfaceType"
              value={selection}
              disabled={!!prior || busy}
              options={available.map(doc => ({ value: doc.apiName, label: `${resourceLabel(doc)} · ${doc.apiName}` }))}
              onChange={event => {
                setSelection(event.target.value);
                setAttempted(false);
              }}
            />
          </FormGroup>
          {remove ? (
            <Callout intent="warning">{text.removePending}</Callout>
          ) : (
            compiled && (
              <>
                {!!compiled.properties.length && (
                  <section className="interface-mapping-group">
                    <h2>{text.properties}</h2>
                    {compiled.properties.map((slot, index) => {
                      const path = `propertyMapping/${slot.apiName}`,
                        id = `mapping-property-${index}`;
                      const target = entry.propertyMapping[slot.apiName] ?? '';
                      const options = compatibleProperties(type, slot).map(prop => ({
                        value: prop.apiName,
                        label: `${resourceLabel(prop)} · ${prop.apiName}`,
                      }));
                      return (
                        <div className="interface-map-row" key={path}>
                          <div>
                            <strong>{resourceLabel(slot)}</strong>
                            <div className="muted">
                              <code>{slot.apiName}</code> · {slot.dataType.base}
                              {slot.dataType.array && '[]'} ·{' '}
                              {slot.required ? text.requiredMapping : text.optionalMapping}
                            </div>
                          </div>
                          <FormGroup
                            label={text.propertyTarget}
                            labelFor={id}
                            intent={attempted && missing.includes(path) ? 'danger' : 'none'}
                            helperText={attempted && missing.includes(path) ? text.mappingRequired : undefined}
                          >
                            <HTMLSelect
                              id={id}
                              data-mapping-field={path}
                              value={target}
                              disabled={!!stable?.propertyMapping[slot.apiName] || busy}
                              options={selectable(options, target)}
                              onChange={event => update('propertyMapping', slot.apiName, event.target.value)}
                            />
                          </FormGroup>
                        </div>
                      );
                    })}
                  </section>
                )}
                {!!compiled.linkConstraints.length && (
                  <section className="interface-mapping-group">
                    <h2>{text.links}</h2>
                    {compiled.linkConstraints.map((slot, index) => {
                      const path = `linkMapping/${slot.apiName}`,
                        id = `mapping-link-${index}`;
                      const target = entry.linkMapping?.[slot.apiName] ?? '';
                      const options = compatibleDirections(type, slot, all).map(dir => ({
                        value: dir.apiName,
                        label: `${dir.apiName} → ${dir.target}${dir.pending ? ` · ${text.pendingTarget}` : ''}`,
                      }));
                      return (
                        <div className="interface-map-row" key={path}>
                          <div>
                            <strong>{resourceLabel(slot)}</strong>
                            <div className="muted">
                              <code>{slot.apiName}</code> · {slot.cardinality === 'ONE' ? text.one : text.many} ·{' '}
                              <code>{slot.target}</code>
                            </div>
                          </div>
                          <FormGroup
                            label={text.directionTarget}
                            labelFor={id}
                            intent={attempted && missing.includes(path) ? 'danger' : 'none'}
                            helperText={attempted && missing.includes(path) ? text.mappingRequired : undefined}
                          >
                            <HTMLSelect
                              id={id}
                              data-mapping-field={path}
                              value={target}
                              disabled={!!stable?.linkMapping?.[slot.apiName] || busy}
                              options={selectable(options, target)}
                              onChange={event => update('linkMapping', slot.apiName, event.target.value)}
                            />
                          </FormGroup>
                        </div>
                      );
                    })}
                  </section>
                )}
              </>
            )
          )}
          {error && <ErrorView error={error} retry={() => void submit()} />}
        </div>
      </DialogBody>
      <DialogFooter
        actions={
          <>
            {prior && !stable && (
              <Button variant="minimal" disabled={busy} onClick={() => setRemove(!remove)}>
                {remove ? text.keepMapping : text.removeMapping}
              </Button>
            )}
            <Button disabled={busy} onClick={close}>
              {ui.cancel}
            </Button>
            <Button
              intent="primary"
              loading={busy}
              disabled={(!definition && !prior) || (!dirty && !!prior)}
              onClick={() => void submit()}
            >
              {ui.stageAction}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
