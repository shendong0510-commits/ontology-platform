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
  Tag,
  TextArea,
} from '@blueprintjs/core';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, prefix, request } from '@/lib/api/api';
import { timeLabel } from './bindingModel';
import type { Asset, AssetLayer, AssetSemanticsInput, AssetStateModel } from '@/lib/model/bindingTypes';
import { CopyValue, ErrorView } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { route, useDirty } from '@/lib/state/router';
import { ui, warehouseText as text } from '@/lib/text/uiText';

function editableFields(asset: Asset): AssetSemanticsInput {
  return {
    layer: asset.layer ?? 'unknown',
    grain: asset.grain ?? '',
    stateModel: asset.stateModel ?? 'unknown',
    candidateKeys: asset.candidateKeys ?? [],
    businessTime: asset.businessTime ?? '',
    owner: asset.owner ?? '',
    sourceUpdatedAt: asset.sourceUpdatedAt ?? null,
    ontologyReady: {
      confirmed: asset.ontologyReady?.confirmed ?? false,
      evidence: asset.ontologyReady?.evidence ?? '',
    },
  };
}

function ObservedTime({ value }: { value?: string | null }) {
  return value ? (
    <time dateTime={value} title={value}>
      {timeLabel(value)}
    </time>
  ) : (
    text.unknown
  );
}

export function AssetSemantics({
  asset,
  canWrite,
  onSaved,
}: {
  asset: Asset;
  canWrite: boolean;
  onSaved: (updated: Asset) => void;
}) {
  const { profile, params, notify } = useWorkspace();
  const [editing, setEditing] = useState(false);
  const details = editableFields(asset);
  const ready = asset.ontologyReady;
  const close = () => {
    setEditing(false);
    requestAnimationFrame(() => document.getElementById('warehouse-edit-semantics')?.focus({ preventScroll: true }));
  };
  return (
    <section className="warehouse-semantics" aria-label={text.semantics}>
      <div className="warehouse-toolbar">
        <h3>{text.semantics}</h3>
        {canWrite && asset.sourceId && (
          <Button id="warehouse-edit-semantics" small icon="edit" intent="primary" onClick={() => setEditing(true)}>
            {text.editSemantics}
          </Button>
        )}
      </div>
      <p className="muted">{text.layerNote}</p>
      <div className="warehouse-asset-details">
        <dl className="warehouse-facts">
          <dt>{text.layer}</dt>
          <dd>
            <Tag minimal>{text.layerLabels[details.layer]}</Tag>
          </dd>
          <dt>{text.grain}</dt>
          <dd>{details.grain || text.unknown}</dd>
          <dt>{text.state}</dt>
          <dd>{text.stateLabels[details.stateModel]}</dd>
          <dt>{text.keys}</dt>
          <dd>{details.candidateKeys.length ? <code>{details.candidateKeys.join('、')}</code> : text.emptyKeys}</dd>
          <dt>{text.businessTime}</dt>
          <dd>{details.businessTime || text.unknown}</dd>
          <dt>{text.owner}</dt>
          <dd>{details.owner || text.unknown}</dd>
        </dl>
        <dl className="warehouse-facts">
          <dt>{text.ready}</dt>
          <dd>
            <Tag minimal intent={ready?.confirmed ? 'success' : 'none'}>
              {ready?.confirmed ? text.confirmed : text.notConfirmed}
            </Tag>
          </dd>
          <dt>{text.evidence}</dt>
          <dd>{ready?.evidence || text.none}</dd>
          {ready?.confirmedBy && (
            <>
              <dt>{text.confirmedBy}</dt>
              <dd>
                <CopyValue value={ready.confirmedBy} label={text.confirmedBy} />
              </dd>
            </>
          )}
          {ready?.confirmedAt && (
            <>
              <dt>{text.confirmedAt}</dt>
              <dd>
                <ObservedTime value={ready.confirmedAt} />
              </dd>
            </>
          )}
          <dt>{text.sourceUpdatedAt}</dt>
          <dd>
            <ObservedTime value={asset.sourceUpdatedAt} />
          </dd>
          <dt>{text.syncedAt}</dt>
          <dd>
            <ObservedTime value={asset.syncedAt} />
          </dd>
          <dt>{text.observedAt}</dt>
          <dd>
            <ObservedTime value={asset.observedAt ?? asset.asOf} />
          </dd>
        </dl>
      </div>
      {!!asset.semanticWarnings?.length && (
        <Callout
          intent={details.stateModel === 'mixed' || details.stateModel === 'history' ? 'warning' : 'none'}
          title={text.warnings}
        >
          <ul>
            {asset.semanticWarnings.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </Callout>
      )}
      {asset.sourceId && (
        <details className="warehouse-source-capabilities">
          <summary>{text.sourceAndSchema}</summary>
          <dl className="warehouse-facts">
            <dt>{text.sources}</dt>
            <dd>
              <a
                href={route(profile, 'bindings', {
                  ...Object.fromEntries(params),
                  tab: 'sources',
                  source: asset.sourceId,
                  target: undefined,
                })}
              >
                {text.viewSource} →
              </a>
            </dd>
            {asset.connectionRef && (
              <>
                <dt>{text.connection}</dt>
                <dd>
                  <CopyValue value={asset.connectionRef} label={text.connection} />
                </dd>
              </>
            )}
            {asset.locator && (
              <>
                <dt>{text.sourceTable}</dt>
                <dd>
                  <code>
                    {asset.locator.schema}.{asset.locator.table}
                  </code>
                </dd>
              </>
            )}
            <dt>{text.schemaFingerprint}</dt>
            <dd>
              {asset.physicalSchemaFingerprint ? (
                <CopyValue value={asset.physicalSchemaFingerprint} label={text.schemaFingerprint} />
              ) : (
                text.unknown
              )}
            </dd>
          </dl>
        </details>
      )}
      {editing && canWrite && (
        <AssetSemanticsEditor
          asset={asset}
          onClose={close}
          onSaved={updated => {
            onSaved(updated);
            close();
            notify(text.persisted);
          }}
        />
      )}
    </section>
  );
}

type Field = 'grain' | 'stateModel' | 'candidateKeys' | 'sourceUpdatedAt' | 'evidence';

function inputIssues(value: AssetSemanticsInput, columns: Set<string>): Partial<Record<Field, string>> {
  const issues: Partial<Record<Field, string>> = {};
  if (value.ontologyReady.confirmed) {
    if (!value.grain.trim()) issues.grain = text.readyNeedsGrain;
    if (value.stateModel === 'unknown') issues.stateModel = text.readyNeedsState;
    if (!value.ontologyReady.evidence.trim()) issues.evidence = text.readyNeedsEvidence;
  }
  if (value.candidateKeys.some(key => !columns.has(key))) issues.candidateKeys = text.invalidKeys;
  const time = value.sourceUpdatedAt?.trim();
  if (time) {
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?Z$/.exec(time);
    if (
      !match ||
      !Number.isFinite(Date.parse(time)) ||
      new Date(time).toISOString() !== match[1] + '.' + (match[2] ?? '').padEnd(3, '0') + 'Z'
    ) {
      issues.sourceUpdatedAt = text.invalidTime;
    }
  }
  return issues;
}

function AssetSemanticsEditor({
  asset,
  onClose,
  onSaved,
}: {
  asset: Asset;
  onClose: () => void;
  onSaved: (updated: Asset) => void;
}) {
  const { profile, token } = useWorkspace();
  const [baseline, setBaseline] = useState(() => editableFields(asset));
  const [fields, setFields] = useState(baseline);
  const [saving, setSaving] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [error, setError] = useState<ApiError>();
  const dirty = JSON.stringify(fields) !== JSON.stringify(baseline);
  const latest = editableFields(asset);
  const stale = JSON.stringify(latest) !== JSON.stringify(baseline);
  const columns = new Set((asset.columns ?? []).map(column => column.name));
  const missingKeys = fields.candidateKeys.filter(key => !columns.has(key));
  const issues = inputIssues(fields, columns);
  const message = (field: Field) => (attempted ? issues[field] : undefined);
  useDirty(dirty || saving);
  const replace = (change: Partial<AssetSemanticsInput>) => setFields(previous => ({ ...previous, ...change }));
  const close = () => {
    if (!saving && (!dirty || window.confirm(text.discard))) onClose();
  };
  const reload = () => {
    if (dirty && !window.confirm(text.discard)) return;
    setFields(latest);
    setBaseline(latest);
    setAttempted(false);
    setError(undefined);
  };
  const toggleKey = (key: string) =>
    setFields(previous => ({
      ...previous,
      candidateKeys: previous.candidateKeys.includes(key)
        ? previous.candidateKeys.filter(value => value !== key)
        : [...previous.candidateKeys, key],
    }));
  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving || stale) return;
    setAttempted(true);
    const first = Object.keys(issues)[0];
    if (first) {
      document.getElementById('warehouse-semantics-' + first)?.focus();
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const result = (
        await request<Asset>(
          prefix(profile) + '/assets/' + encodeURIComponent(asset.assetId) + '/semantics',
          token,
          'PUT',
          {
            ...fields,
            grain: fields.grain.trim(),
            businessTime: fields.businessTime.trim(),
            owner: fields.owner.trim(),
            sourceUpdatedAt: fields.sourceUpdatedAt?.trim() || null,
            ontologyReady: { ...fields.ontologyReady, evidence: fields.ontologyReady.evidence.trim() },
          },
        )
      ).data;
      onSaved(result);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.labelFailed, '—'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      isOpen
      title={text.editSemantics}
      onClose={close}
      canOutsideClickClose={false}
      canEscapeKeyClose={!saving}
      isCloseButtonShown={!saving}
      className="warehouse-dialog"
    >
      <DialogBody>
        <p className="muted">{text.instruction}</p>
        {stale && (
          <Callout intent="warning">
            <p>{text.labelStale}</p>
            <Button small disabled={saving} onClick={reload}>
              {text.loadLatest}
            </Button>
          </Callout>
        )}
        <form id="warehouse-semantic-form" onSubmit={event => void save(event)}>
          <div className="warehouse-form-grid">
            <FormGroup label={text.layer} labelFor="warehouse-semantics-layer">
              <HTMLSelect
                id="warehouse-semantics-layer"
                value={fields.layer}
                disabled={saving}
                options={Object.entries(text.layerLabels).map(([value, label]) => ({ value, label }))}
                onChange={event => replace({ layer: event.target.value as AssetLayer })}
              />
            </FormGroup>
            <FormGroup
              label={text.state}
              labelFor="warehouse-semantics-stateModel"
              helperText={message('stateModel')}
              intent={message('stateModel') ? 'danger' : 'none'}
            >
              <HTMLSelect
                id="warehouse-semantics-stateModel"
                value={fields.stateModel}
                disabled={saving}
                aria-invalid={!!message('stateModel')}
                options={Object.entries(text.stateLabels).map(([value, label]) => ({ value, label }))}
                onChange={event => replace({ stateModel: event.target.value as AssetStateModel })}
              />
            </FormGroup>
            <FormGroup
              className="warehouse-field-wide"
              label={text.grain}
              labelFor="warehouse-semantics-grain"
              helperText={message('grain')}
              intent={message('grain') ? 'danger' : 'none'}
            >
              <InputGroup
                id="warehouse-semantics-grain"
                aria-invalid={!!message('grain')}
                value={fields.grain}
                disabled={saving}
                onChange={event => replace({ grain: event.target.value })}
              />
            </FormGroup>
            <FormGroup label={text.businessTime} labelFor="warehouse-semantics-businessTime">
              <InputGroup
                id="warehouse-semantics-businessTime"
                value={fields.businessTime}
                disabled={saving}
                onChange={event => replace({ businessTime: event.target.value })}
              />
            </FormGroup>
            <FormGroup label={text.owner} labelFor="warehouse-semantics-owner">
              <InputGroup
                id="warehouse-semantics-owner"
                value={fields.owner}
                disabled={saving}
                onChange={event => replace({ owner: event.target.value })}
              />
            </FormGroup>
            <FormGroup
              className="warehouse-field-wide"
              label={text.sourceUpdatedAt}
              labelFor="warehouse-semantics-sourceUpdatedAt"
              helperText={message('sourceUpdatedAt') ?? text.sourceUpdatedHelp}
              intent={message('sourceUpdatedAt') ? 'danger' : 'none'}
            >
              <InputGroup
                id="warehouse-semantics-sourceUpdatedAt"
                spellCheck={false}
                aria-invalid={!!message('sourceUpdatedAt')}
                value={fields.sourceUpdatedAt ?? ''}
                disabled={saving}
                onChange={event => replace({ sourceUpdatedAt: event.target.value })}
              />
            </FormGroup>
          </div>
          <fieldset
            className="warehouse-key-fieldset"
            id="warehouse-semantics-candidateKeys"
            tabIndex={-1}
            disabled={saving}
          >
            <legend>{text.keys}</legend>
            {message('candidateKeys') && (
              <p className="warehouse-field-error" role="alert">
                {message('candidateKeys')}
              </p>
            )}
            {!!missingKeys.length && <p className="warehouse-field-error">{text.keyWarnings}</p>}
            <div className="warehouse-key-options">
              {[...missingKeys, ...columns].map(key => (
                <Checkbox
                  key={key}
                  labelElement={<code>{key}</code>}
                  checked={fields.candidateKeys.includes(key)}
                  onChange={() => toggleKey(key)}
                />
              ))}
            </div>
          </fieldset>
          <Checkbox
            label={text.readyCheck}
            checked={fields.ontologyReady.confirmed}
            disabled={saving}
            onChange={event => replace({ ontologyReady: { ...fields.ontologyReady, confirmed: event.target.checked } })}
          />
          <FormGroup
            label={text.evidence}
            labelFor="warehouse-semantics-evidence"
            helperText={message('evidence')}
            intent={message('evidence') ? 'danger' : 'none'}
          >
            <TextArea
              id="warehouse-semantics-evidence"
              fill
              rows={2}
              value={fields.ontologyReady.evidence}
              disabled={saving}
              aria-invalid={!!message('evidence')}
              onChange={event => replace({ ontologyReady: { ...fields.ontologyReady, evidence: event.target.value } })}
            />
          </FormGroup>
        </form>
        {error && <ErrorView error={error} retry={() => void save()} />}
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button onClick={close} disabled={saving}>
              {ui.cancel}
            </Button>
            <Button form="warehouse-semantic-form" type="submit" intent="primary" loading={saving} disabled={stale}>
              {text.saveSemantics}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
