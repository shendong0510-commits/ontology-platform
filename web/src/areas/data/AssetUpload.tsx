import { fromLocalInput } from '@/lib/text/time';
import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  FileInput,
  FormGroup,
  HTMLSelect,
  InputGroup,
  Tag,
} from '@blueprintjs/core';
import { useRef, useState } from 'react';
import { ApiError, prefix, request } from '@/lib/api/api';
import {
  assetIdPattern,
  confirmImport,
  discardImport,
  importTypes,
  previewImport,
  suggestAssetId,
  type ImportPreview,
  type ImportResult,
} from './assetImportApi';
import { ErrorView } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { navigate, route } from '@/lib/state/router';
import { assetImportText as text } from '@/lib/text/uiText';
import '@/areas/data/assetImport.css';

type Step = { kind: 'choose' } | { kind: 'preview'; preview: ImportPreview } | { kind: 'done'; result: ImportResult };

/**
 * 把一个 CSV 或 Excel 文件登记为本档案的只读资产：先预览（推断类型、空值、候选键），
 * 可改个别列的类型或排除列，确认后登记；同 ID 重传会推进数据版本，列变化时推进结构版本。
 */
export function AssetUploadButton({
  onDone,
  initialAssetId,
  label,
}: {
  onDone: () => void;
  initialAssetId?: string;
  label?: string;
}) {
  const { identity } = useWorkspace();
  const [open, setOpen] = useState(false);
  const allowed = identity.operations.includes('assets:read') && identity.operations.includes('models:propose');
  return (
    <>
      <Button
        icon="upload"
        disabled={!allowed}
        title={allowed ? undefined : text.noRight}
        onClick={() => setOpen(true)}
      >
        {label ?? text.button}
      </Button>
      {open && (
        <UploadDialog
          initialAssetId={initialAssetId}
          onClose={changed => {
            setOpen(false);
            if (changed) onDone();
          }}
        />
      )}
    </>
  );
}

function UploadDialog({ onClose, initialAssetId }: { onClose: (changed: boolean) => void; initialAssetId?: string }) {
  const { profile, token, notify } = useWorkspace();
  const [step, setStep] = useState<Step>({ kind: 'choose' });
  const [file, setFile] = useState<File>();
  const [assetId, setAssetId] = useState(initialAssetId ?? '');
  const [displayName, setDisplayName] = useState('');
  const [sheet, setSheet] = useState('');
  const [sourceTime, setSourceTime] = useState('');
  const [types, setTypes] = useState<Record<string, string>>({});
  const [excluded, setExcluded] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const attempt = useRef<{ signature: string; key: string } | undefined>(undefined);
  const xlsx = !!file && /\.xlsx$/i.test(file.name);
  const idValid = assetIdPattern.test(assetId);
  const fail = (caught: unknown) =>
    setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));

  function pick(next?: File) {
    setFile(next);
    setError(undefined);
    if (next) {
      if (!assetId) setAssetId(suggestAssetId(next.name));
      if (!displayName) setDisplayName(next.name.replace(/\.[^.]+$/, ''));
    }
  }
  async function runPreview() {
    if (!file || !idValid) return;
    setBusy(true);
    setError(undefined);
    const form = new FormData();
    form.append('file', file);
    form.append('assetId', assetId);
    if (displayName.trim()) form.append('displayName', displayName.trim());
    if (xlsx && sheet.trim()) form.append('sheet', sheet.trim());
    if (sourceTime) form.append('sourceUpdatedAt', fromLocalInput(sourceTime));
    try {
      const preview = await previewImport(profile, token, form);
      setTypes(Object.fromEntries(preview.columns.map(column => [column.name, column.dataType.base])));
      setExcluded([]);
      setStep({ kind: 'preview', preview });
    } catch (caught) {
      fail(caught);
    } finally {
      setBusy(false);
    }
  }
  async function confirm(preview: ImportPreview) {
    const columnTypes = Object.fromEntries(
      preview.columns
        .filter(column => types[column.name] !== column.dataType.base && !excluded.includes(column.name))
        .map(column => [column.name, types[column.name]]),
    );
    const body = {
      ...(Object.keys(columnTypes).length ? { columnTypes } : {}),
      ...(excluded.length ? { excludeColumns: excluded } : {}),
    };
    const signature = preview.previewId + JSON.stringify(body);
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: crypto.randomUUID() };
    setBusy(true);
    setError(undefined);
    try {
      const result = await confirmImport(profile, token, preview.previewId, body, attempt.current.key);
      notify(text.registered(result.assetId));
      setStep({ kind: 'done', result });
    } catch (caught) {
      fail(caught);
    } finally {
      setBusy(false);
    }
  }
  async function back(preview: ImportPreview) {
    await discardImport(profile, token, preview.previewId);
    setStep({ kind: 'choose' });
    setError(undefined);
  }
  async function close() {
    if (step.kind === 'preview') await discardImport(profile, token, step.preview.previewId);
    onClose(step.kind === 'done');
  }

  return (
    <Dialog
      isOpen
      title={text.title}
      onClose={() => void close()}
      canOutsideClickClose={false}
      className="asset-upload-dialog"
    >
      <DialogBody>
        {step.kind === 'choose' && (
          <>
            <p className="muted">{text.intro}</p>
            <FormGroup label={text.file} helperText={text.limits}>
              <FileInput
                fill
                hasSelection={!!file}
                text={file?.name ?? text.choose}
                buttonText={text.browse}
                inputProps={{ accept: '.csv,.xlsx', 'aria-label': text.file }}
                onInputChange={event => pick(event.currentTarget.files?.[0])}
              />
            </FormGroup>
            <div className="form-pair">
              <FormGroup
                label={text.assetId}
                intent={assetId && !idValid ? 'danger' : 'none'}
                helperText={assetId && !idValid ? text.idInvalid : text.idHelp}
              >
                <InputGroup
                  value={assetId}
                  intent={assetId && !idValid ? 'danger' : 'none'}
                  onChange={event => setAssetId(event.target.value)}
                />
              </FormGroup>
              <FormGroup label={text.displayName}>
                <InputGroup value={displayName} onChange={event => setDisplayName(event.target.value)} />
              </FormGroup>
            </div>
            <div className="form-pair">
              {xlsx && (
                <FormGroup label={text.sheet} helperText={text.sheetHelp}>
                  <InputGroup value={sheet} onChange={event => setSheet(event.target.value)} />
                </FormGroup>
              )}
              <FormGroup label={text.sourceTime} helperText={text.sourceTimeHelp}>
                <InputGroup
                  type="datetime-local"
                  value={sourceTime}
                  onChange={event => setSourceTime(event.target.value)}
                />
              </FormGroup>
            </div>
          </>
        )}
        {step.kind === 'preview' && (
          <PreviewStep
            preview={step.preview}
            types={types}
            excluded={excluded}
            onType={(name, value) => setTypes(previous => ({ ...previous, [name]: value }))}
            onExclude={(name, out) =>
              setExcluded(previous => (out ? [...previous, name] : previous.filter(item => item !== name)))
            }
          />
        )}
        {step.kind === 'done' && (
          <Callout intent="success" icon="tick-circle" title={text.doneTitle(step.result.assetId)}>
            <p>
              {text.versions(step.result.schemaVersion, step.result.dataVersion)}
              {step.result.schemaChanged && step.result.schemaVersion > 1 ? ` · ${text.schemaChanged}` : ''}
            </p>
            {step.result.usedBy.length > 0 && <p>{text.usedByAfter(step.result.usedBy.length)}</p>}
            <p className="muted">{text.next}</p>
          </Callout>
        )}
        {error && (
          <ErrorView
            error={error}
            retry={() => void (step.kind === 'preview' ? confirm(step.preview) : runPreview())}
          />
        )}
      </DialogBody>
      <DialogFooter
        actions={
          step.kind === 'choose' ? (
            <>
              <Button onClick={() => void close()}>{text.cancel}</Button>
              <Button
                intent="primary"
                icon="eye-open"
                loading={busy}
                disabled={busy || !file || !idValid}
                onClick={() => void runPreview()}
              >
                {text.preview}
              </Button>
            </>
          ) : step.kind === 'preview' ? (
            <>
              <Button variant="minimal" onClick={() => void back(step.preview)}>
                {text.back}
              </Button>
              <Button onClick={() => void close()}>{text.cancel}</Button>
              <Button
                intent="primary"
                icon="tick"
                loading={busy}
                disabled={busy || excluded.length >= step.preview.columns.length}
                onClick={() => void confirm(step.preview)}
              >
                {text.confirm}
              </Button>
            </>
          ) : (
            <>
              <Button onClick={() => onClose(true)}>{text.finish}</Button>
              <Button
                intent="primary"
                icon="data-connection"
                onClick={() => {
                  onClose(true);
                  navigate(route(profile, 'bindings', { tab: 'targets' }));
                }}
              >
                {text.toBindings}
              </Button>
            </>
          )
        }
      />
    </Dialog>
  );
}

function PreviewStep({
  preview,
  types,
  excluded,
  onType,
  onExclude,
}: {
  preview: ImportPreview;
  types: Record<string, string>;
  excluded: string[];
  onType: (name: string, value: string) => void;
  onExclude: (name: string, out: boolean) => void;
}) {
  const kept = preview.columns.filter(column => !excluded.includes(column.name));
  const previous = new Map(preview.previousColumns.map(column => [column.name, column.dataType.base]));
  const added = kept.filter(column => !previous.has(column.name)).map(column => column.name);
  const removed = [...previous.keys()].filter(name => !kept.some(column => column.name === name));
  const retyped = kept
    .filter(column => previous.has(column.name) && previous.get(column.name) !== types[column.name])
    .map(column => column.name);
  const reupload = preview.baseSchemaVersion > 0;
  return (
    <div className="asset-upload-preview">
      <p className="asset-upload-summary">
        <strong>{preview.assetId}</strong>
        <span>{text.counts(preview.rowCount, preview.columns.length)}</span>
        {preview.sheet && <span>{text.sheetName(preview.sheet)}</span>}
        {preview.candidateKeys.length > 0 && <span>{text.keyCount(preview.candidateKeys.length)}</span>}
      </p>
      {preview.normalizationChanged && <Callout icon="info-sign">{text.normalized}</Callout>}
      {reupload && (
        <Callout
          intent={removed.length || retyped.length ? 'warning' : 'none'}
          icon="refresh"
          title={text.reupload(preview.baseSchemaVersion, preview.baseDataVersion)}
        >
          {added.length > 0 && (
            <p>
              {text.added}：{added.join('、')}
            </p>
          )}
          {removed.length > 0 && (
            <p>
              {text.removed}：{removed.join('、')}
            </p>
          )}
          {retyped.length > 0 && (
            <p>
              {text.retyped}：{retyped.join('、')}
            </p>
          )}
          {!added.length && !removed.length && !retyped.length && <p>{text.sameColumns}</p>}
          {preview.usedBy.length > 0 && <p>{text.usedBy(preview.usedBy.length)}</p>}
        </Callout>
      )}
      <table className="asset-upload-columns" aria-label={text.columns}>
        <thead>
          <tr>
            <th>{text.include}</th>
            <th>{text.column}</th>
            <th>{text.type}</th>
            <th>{text.nulls}</th>
          </tr>
        </thead>
        <tbody>
          {preview.columns.map(column => {
            const out = excluded.includes(column.name);
            return (
              <tr key={column.name} className={out ? 'is-excluded' : undefined}>
                <td>
                  <Checkbox
                    checked={!out}
                    aria-label={`${text.include} ${column.name}`}
                    onChange={event => onExclude(column.name, !event.currentTarget.checked)}
                  />
                </td>
                <td>
                  <span>{preview.sourceHeaders[column.name] ?? column.name}</span>
                  {preview.sourceHeaders[column.name] && preview.sourceHeaders[column.name] !== column.name && (
                    <code>{column.name}</code>
                  )}
                  {preview.candidateKeys.includes(column.name) && (
                    <Tag minimal intent="primary">
                      {text.keyTag}
                    </Tag>
                  )}
                </td>
                <td>
                  <HTMLSelect
                    value={types[column.name] ?? column.dataType.base}
                    disabled={out}
                    onChange={event => onType(column.name, event.target.value)}
                    options={importTypes.map(base => ({
                      value: base,
                      label: `${text.types[base] ?? base}${base === column.dataType.base ? text.inferred : ''}`,
                    }))}
                  />
                </td>
                <td className="numeric-value">{preview.nullCounts[column.name] ?? 0}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <h4>{text.sample(Math.min(preview.items.length, 10))}</h4>
      <div className="asset-upload-sample">
        <table>
          <thead>
            <tr>
              {kept.map(column => (
                <th key={column.name}>{preview.sourceHeaders[column.name] ?? column.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.items.slice(0, 10).map((row, index) => (
              <tr key={index}>
                {kept.map(column => (
                  <td key={column.name}>
                    {row[column.name] === null || row[column.name] === undefined ? (
                      <span className="muted">—</span>
                    ) : (
                      String(row[column.name])
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 删除一份上传的资产。仍被挂接使用时服务端拒绝，并列出要先处理的挂接。 */
export function DeleteUploadedAsset({
  assetId,
  usedBy,
  onDeleted,
}: {
  assetId: string;
  usedBy: number;
  onDeleted: () => void;
}) {
  const { profile, token, identity, notify } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const allowed = identity.operations.includes('assets:read') && identity.operations.includes('models:propose');
  async function remove() {
    setBusy(true);
    setError(undefined);
    try {
      await request(`${prefix(profile)}/asset-imports/assets/${encodeURIComponent(assetId)}`, token, 'DELETE');
      notify(text.deleted(assetId));
      setOpen(false);
      onDeleted();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button variant="minimal" icon="trash" intent="danger" disabled={!allowed} onClick={() => setOpen(true)}>
        {text.delete}
      </Button>
      <Dialog isOpen={open} title={text.deleteTitle(assetId)} onClose={() => setOpen(false)}>
        <DialogBody>
          <p>{usedBy ? text.deleteInUse(usedBy) : text.deleteNote}</p>
          {error && <ErrorView error={error} retry={() => void remove()} />}
        </DialogBody>
        <DialogFooter
          actions={
            <>
              <Button onClick={() => setOpen(false)}>{text.cancel}</Button>
              <Button intent="danger" loading={busy} disabled={busy || usedBy > 0} onClick={() => void remove()}>
                {text.delete}
              </Button>
            </>
          }
        />
      </Dialog>
    </>
  );
}
