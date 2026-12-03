import { Button, Callout, FileInput, FormGroup, Tab, Tabs, TextArea } from '@blueprintjs/core';
import { useEffect, useRef, useState } from 'react';
import { ApiError, prefix, request } from '@/lib/api/api';
import { Loading } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { ImportReview, type ImportPreview, type ImportResult } from './ImportReview';
import { navigate, route, updateParams, useDirty } from '@/lib/state/router';
import { copy, errors, exchangeText as text } from '@/lib/text/uiText';

type Source = 'file' | 'paste';
type Input = { yaml: string; label?: string; editable?: boolean };
type ReadKind = 'file' | 'preview';
type Failure = { error: ApiError; kind: ReadKind | 'create' };
type Ready = { value: ImportPreview; yaml: string; confirmation: string };
type Position = { line: number; column: number };

const editableErrorCodes = [
  'SCHEMA_INVALID',
  'IMPORT_BASE_REQUIRED',
  'IMPORT_BASE_MISMATCH',
  'RID_IMMUTABLE',
  'RESOURCE_KIND_DISABLED',
  'CAPACITY_LIMIT',
];
const emptyInput: Input = { yaml: '' };
const previewSelection = { importResource: undefined, importPage: undefined, importField: undefined };

function asApiError(error: unknown) {
  return error instanceof ApiError ? error : new ApiError('UNEXPECTED', copy.c001, copy.c002);
}

function errorPosition(error: ApiError | undefined): Position | undefined {
  const detail = error?.details.find(value => typeof value.line === 'number' && value.line > 0);
  if (typeof detail?.line !== 'number') return;
  return { line: detail.line, column: typeof detail.column === 'number' ? detail.column : 1 };
}

function focusYaml(position?: Position) {
  const editor = document.getElementById('yaml-input');
  if (!(editor instanceof HTMLTextAreaElement)) return;
  if (position) {
    const parts = editor.value.split(/(\r\n|[\n\r\u0085\u2028\u2029])/);
    const at = Math.min((position.line - 1) * 2, parts.length - 1);
    const start = parts.slice(0, at).join('').length;
    const offset =
      start +
      Array.from(parts[at])
        .slice(0, Math.max(0, position.column - 1))
        .join('').length;
    editor.setSelectionRange(offset, offset);
  }
  // Focusing after selection lets the native textarea reveal the target line.
  editor.focus();
}

export function YamlImport() {
  const { params } = useWorkspace();
  const source: Source = params.get('importSource') === 'paste' ? 'paste' : 'file';
  const [inputs, setInputs] = useState<Partial<Record<Source, Input>>>({});
  useDirty(Object.values(inputs).some(input => !!input.yaml));
  return (
    <ImportSource
      key={source}
      source={source}
      input={inputs[source] ?? emptyInput}
      setInput={input => setInputs(previous => ({ ...previous, [source]: input }))}
    />
  );
}

function ImportSource({ source, input, setInput }: { source: Source; input: Input; setInput: (input: Input) => void }) {
  const { profile, token, params, version, refresh, notify, adoptDraft, openSave } = useWorkspace();
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const [ready, setReady] = useState<Ready>();
  const [editing, setEditing] = useState(false);
  const [reading, setReading] = useState<ReadKind>();
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const [feedback, setFeedback] = useState('');
  const preview = ready?.yaml === input.yaml ? ready.value : undefined;
  const stale = !!preview && preview.candidateSummary.baseVersion < version;
  const previewVisible = !!preview && !editing;
  const canEdit = source === 'paste' || input.editable;
  const retryPreview =
    failure?.error.code === 'IMPORT_PREVIEW_STALE' ||
    (failure?.kind === 'preview' &&
      (failure.error.status === 0 || failure.error.status >= 500) &&
      failure.error.code !== 'YAML_EMPTY');
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'catalog', true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (failure) document.getElementById('import-error')?.focus();
  }, [failure]);

  function begin(kind: ReadKind) {
    controller.current?.abort();
    const active = new AbortController();
    controller.current = active;
    setReading(kind);
    setFailure(undefined);
    setFeedback('');
    return active;
  }

  function finish(active: AbortController) {
    if (controller.current !== active || active.signal.aborted) return;
    controller.current = null;
    setReading(undefined);
  }

  function edit(next: Input) {
    setInput(next);
    setReady(undefined);
    setFailure(undefined);
    setFeedback('');
  }

  function editYaml(position?: Position) {
    if (!canEdit) setInput({ ...input, editable: true });
    setEditing(true);
    requestAnimationFrame(() => focusYaml(position));
  }

  function focusPreview() {
    requestAnimationFrame(() => document.getElementById('import-preview-summary')?.focus());
  }

  async function runPreview(value = input, useHead = false) {
    if (!value.yaml.trim()) {
      setFailure({ kind: 'preview', error: new ApiError('YAML_EMPTY', text.emptyInput, '—') });
      return;
    }
    const active = begin('preview');
    setReady(undefined);
    try {
      const base = useHead
        ? (await request(prefix(profile) + '/whoami', token, 'GET', undefined, active.signal)).readContext
            .ontologyVersion
        : version;
      const { data } = await request<ImportPreview>(
        prefix(profile) + '/imports/preview',
        token,
        'POST',
        { base_version: base, yaml: value.yaml },
        active.signal,
      );
      if (active.signal.aborted) return;
      setReady({ value: data, yaml: value.yaml, confirmation: crypto.randomUUID() });
      setEditing(false);
      update(previewSelection);
      focusPreview();
    } catch (caught) {
      if (!active.signal.aborted) setFailure({ kind: 'preview', error: asApiError(caught) });
    } finally {
      finish(active);
    }
  }

  async function readFile(selected?: File) {
    if (!selected) return;
    const active = begin('file');
    try {
      if (selected.size > 2 * 1024 * 1024) throw new ApiError('FILE_TOO_LARGE', text.tooLarge, '—');
      const yaml = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer());
      if (!active.signal.aborted) edit({ yaml, label: selected.name });
    } catch (caught) {
      if (!active.signal.aborted)
        setFailure({
          kind: 'file',
          error: caught instanceof ApiError ? caught : new ApiError('FILE_READ_FAILED', text.sourceReadFailed, '—'),
        });
    } finally {
      finish(active);
    }
  }

  function cancelPreview() {
    controller.current?.abort();
    controller.current = null;
    setReading(undefined);
    setFeedback(text.previewCancelled);
    requestAnimationFrame(() => {
      document.getElementById('import-preview-button')?.focus();
    });
  }

  async function create() {
    if (!ready || !preview || preview.noOp || stale || creating) return;
    setCreating(true);
    setFailure(undefined);
    try {
      const { data } = await request<ImportResult>(
        prefix(profile) + '/imports',
        token,
        'POST',
        {
          base_version: preview.candidateSummary.baseVersion,
          yaml: ready.yaml,
          previewHash: preview.previewHash,
        },
        undefined,
        ready.confirmation,
      );
      if (!mounted.current) return;
      if (!data.changeSet) {
        setReady({ ...ready, value: { ...preview, noOp: true } });
        return;
      }
      adoptDraft(data.changeSet);
      notify(text.created);
      navigate(route(profile, 'catalog', { kind: 'objectType', cs: data.changeSet.id }), { permitDirty: true });
      openSave('save');
    } catch (caught) {
      if (!mounted.current) return;
      const error = asApiError(caught);
      if (error.code === 'IMPORT_PREVIEW_STALE') {
        setReady(undefined);
        refresh();
      }
      setFailure({ kind: 'create', error });
    } finally {
      if (mounted.current) setCreating(false);
    }
  }

  return (
    <>
      <div className="exchange-context">
        <span>{text.importNote}</span>
        <code>{text.baseline(preview?.candidateSummary.baseVersion ?? version)}</code>
      </div>
      {previewVisible ? (
        <section className="exchange-input import-source-summary">
          <Button small variant="minimal" icon="edit" disabled={creating} onClick={() => editYaml()}>
            {text.changeInput}
          </Button>
          {input.label && <code>{input.label}</code>}
        </section>
      ) : (
        <section className="exchange-input">
          <Tabs
            id="import-source"
            selectedTabId={source}
            onChange={value => update({ ...previewSelection, importSource: String(value) })}
          >
            <Tab id="file" title={text.file} />
            <Tab id="paste" title={text.paste} />
          </Tabs>
          {source === 'file' && (
            <>
              <FormGroup label={text.file} labelFor="yaml-file" helperText={canEdit ? undefined : text.limit}>
                <FileInput
                  inputProps={{
                    id: 'yaml-file',
                    name: 'yaml-file',
                    accept: '.yaml,.yml,text/yaml,application/yaml',
                    'aria-label': text.file,
                  }}
                  hasSelection={!!input.label}
                  text={input.label || text.chooseFile}
                  buttonText={text.fileButton}
                  disabled={!!reading}
                  onInputChange={event => {
                    const selected = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    void readFile(selected);
                  }}
                />
              </FormGroup>
              {input.yaml && !canEdit && (
                <p className="import-source-file muted">
                  <code>{input.label}</code> · {new TextEncoder().encode(input.yaml).length.toLocaleString()} B
                </p>
              )}
            </>
          )}
          {canEdit && (
            <FormGroup label={text.input} labelFor="yaml-input" helperText={text.limit}>
              <TextArea
                id="yaml-input"
                name="yaml"
                autoComplete="off"
                spellCheck={false}
                fill
                rows={10}
                value={input.yaml}
                disabled={!!reading}
                placeholder={text.inputHint}
                onChange={event => edit({ ...input, yaml: event.target.value })}
              />
            </FormGroup>
          )}
          <div className="import-actions">
            <Button
              id="import-preview-button"
              intent={preview && !stale ? 'none' : 'primary'}
              icon="comparison"
              loading={reading === 'preview'}
              disabled={!!reading}
              onClick={() => void runPreview(input, stale || failure?.error.code === 'IMPORT_PREVIEW_STALE')}
            >
              {retryPreview || stale ? text.retryPreview : text.preview}
            </Button>
            {preview && !stale && (
              <Button
                intent="primary"
                onClick={() => {
                  setEditing(false);
                  focusPreview();
                }}
              >
                {text.returnToPreview}
              </Button>
            )}
          </div>
        </section>
      )}
      {reading === 'file' && (
        <p role="status" className="import-feedback">
          {text.readingFile}
        </p>
      )}
      {reading === 'preview' && (
        <div className="import-progress">
          <Loading />
          <Button small onClick={cancelPreview}>
            {text.cancel}
          </Button>
        </div>
      )}
      {creating && (
        <p role="status" className="import-feedback">
          {text.creatingDraft}
        </p>
      )}
      {feedback && (
        <p role="status" className="import-feedback">
          {feedback}
        </p>
      )}
      {failure && (
        <ImportFailure
          failure={failure}
          onFix={
            input.yaml &&
            failure.kind === 'preview' &&
            (failure.error.code.startsWith('YAML_') || editableErrorCodes.includes(failure.error.code)) &&
            failure.error.code !== 'YAML_EMPTY'
              ? () => editYaml(errorPosition(failure.error))
              : undefined
          }
        />
      )}
      {previewVisible && (
        <ImportReview
          preview={preview}
          stale={stale}
          creating={creating}
          onFixInput={() => editYaml()}
          onCreate={() => void create()}
          onRepreview={() => void runPreview(input, true)}
        />
      )}
    </>
  );
}

function ImportFailure({ failure, onFix }: { failure: Failure; onFix?: () => void }) {
  const { error } = failure;
  const stale = error.code === 'IMPORT_PREVIEW_STALE';
  const createFailed = failure.kind === 'create' && !stale;
  const title = createFailed
    ? text.createUnconfirmed
    : failure.kind === 'file'
      ? text.sourceReadFailed
      : text.previewFailed;
  return (
    <div id="import-error" tabIndex={-1} className="import-error" role="alert">
      <Callout intent={error.status === 403 ? 'warning' : 'danger'} title={title}>
        <p>{errors[error.code] ?? error.message}</p>
        <div className="error-reference">
          <code>{error.code}</code>
          {error.requestId !== '—' && <span>requestId：{error.requestId}</span>}
        </div>
        {!!error.details.length && (
          <ul className="import-error-details">
            {error.details.map((detail, index) => (
              <li key={index}>
                {detail.line ? (
                  <code>{'L' + detail.line + ':' + (detail.column ?? 1)}</code>
                ) : detail.path ? (
                  <code>{String(detail.path)}</code>
                ) : null}
                {detail.key ? <code>{String(detail.key)}</code> : null}
                {detail.message ? <span>{String(detail.message)}</span> : null}
              </li>
            ))}
          </ul>
        )}
        {createFailed && <small>{text.retryCreate}</small>}
        {onFix && (
          <Button small variant="minimal" icon="locate" onClick={onFix}>
            {errorPosition(error) ? text.locateYaml : text.fixYaml}
          </Button>
        )}
      </Callout>
    </div>
  );
}
