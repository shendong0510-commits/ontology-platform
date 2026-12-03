import { ColumnSources } from './BindingSources';
import {
  Button,
  Callout,
  Dialog,
  DialogBody,
  DialogFooter,
  HTMLSelect,
  InputGroup,
  Tab,
  Tabs,
} from '@blueprintjs/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, prefix, request, useLoad } from '@/lib/api/api';
import { AssetNotice, SampleTable } from './BindingAssets';
import { BindingReport, BindingStatus } from './BindingReports';
import { BindingReadModel } from './BindingReadModel';
import { BindingSourceState } from './BindingSourceState';
import { BindingRemoval } from './BindingRemoval';
import { BindingNotices, RetryRead, type BindingNotice } from './BindingNotices';
import { bindingReadNotice, diagnosticNotice } from './bindingNoticesModel';
import {
  timeLabel,
  associationSupported,
  bindingFor,
  blockers,
  compatible,
  createBinding,
  foreignOwner,
  fieldSources,
  mapProperty,
  materializedIssue,
  oneToOne,
  suggested,
  typeLabel,
} from './bindingModel';
import type { Asset, BindingCheck, MergedBinding, ReadModelStatus } from '@/lib/model/bindingTypes';
import { CandidateLink } from '@/areas/changes/CandidateWorkspace';
import { CopyValue, ErrorView, Heading, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { assetLabel, resourceLabel } from '@/lib/text/displayLabels';
import { mutableStates } from '@/lib/model/model';
import { navigate, route, updateParams, useDirty } from '@/lib/state/router';
import { readModeLabels, readModelCanRead, readModelTypeState } from '@/lib/text/readModelText';
import type { Binding, Report, Resource } from '@/lib/model/types';
import { relationForm } from '@/lib/model/relationForm';
import { bindingText as text, relationText, statuses, ui, derivedText, columnSourceText } from '@/lib/text/uiText';
import { explorerText } from '@/lib/text/explorerText';

const encoded = (value: unknown) => JSON.stringify(value);
const assetStamp = (asset?: Asset) =>
  asset
    ? JSON.stringify([asset.assetId, asset.schemaHash, asset.dataHash, asset.observedSourceVersion, asset.availability])
    : '';
const sourceId = (binding: Binding, bindings: Binding[]) => {
  const fk = binding.foreignKey;
  return fk ? fieldSources(bindingFor(bindings, fk.objectType), fk.property)[0]?.assetId : binding.assetId;
};

export function BindingEditor({
  target,
  all,
  bindings,
  assets,
  mergedBindings,
  reload,
  syncReadModel,
  readError,
  noAssets,
  targetUnavailable,
}: {
  target: Resource;
  all: Resource[];
  bindings: Binding[];
  assets: Asset[];
  mergedBindings: MergedBinding[];
  reload: () => void;
  syncReadModel: (binding: MergedBinding, published?: ReadModelStatus) => Promise<void>;
  readError?: ApiError;
  noAssets: boolean;
  targetUnavailable: boolean;
}) {
  const {
    profile,
    token,
    params,
    identity,
    version,
    selectedDraft,
    changesets,
    diagnostics,
    diagnosticsError,
    notify,
    stageBindings,
    selectDraft,
    openSave,
  } = useWorkspace();
  const selectedRecord = changesets?.find(cs => cs.id === params.get('cs')) ?? selectedDraft;
  const ended = !!selectedRecord && ['merged', 'closed'].includes(selectedRecord.state);
  const initial = bindingFor(bindings, target.apiName);
  const [original, setOriginal] = useState(() => initial ?? createBinding(target));
  const [value, setValue] = useState<Binding>(() => structuredClone(original));
  const [base, setBase] = useState(() => ({ version, revision: selectedDraft?.revision, csId: selectedDraft?.id }));
  const [acceptedAsset, setAcceptedAsset] = useState(() =>
    assetStamp(assets.find(asset => asset.assetId === sourceId(original, bindings))),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [suggestions, setSuggestions] = useState<Binding>();
  const [disable, setDisable] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const dirty = encoded(value) !== encoded(original);
  useDirty(dirty);
  const sourceAsset = assets.find(asset => asset.assetId === sourceId(value, bindings));
  const assetChanged = dirty && !!sourceAsset && !!acceptedAsset && acceptedAsset !== assetStamp(sourceAsset);
  const concurrent =
    base.version !== version ||
    base.revision !== selectedDraft?.revision ||
    (!!initial && encoded(initial) !== encoded(original));
  const baselineStale = !!selectedDraft && selectedDraft.base_version !== version;
  const locked =
    !identity.operations.includes('models:propose') || (!!selectedDraft && !mutableStates.has(selectedDraft.state));
  const unavailable = !!readError;
  const reason = unavailable
    ? text.readFailed
    : targetUnavailable
      ? text.endedTargetMissing
      : ended
        ? text.endedMapping(statuses[selectedRecord!.state])
        : baselineStale
          ? text.staleBase
          : !identity.operations.includes('models:propose')
            ? text.noEdit
            : locked
              ? text.locked
              : '';
  const readonly = !!reason || busy;
  const panel = params.get('panel') ?? 'mapping';
  const projected = useMemo(
    () => bindings.map(binding => (binding.rid === value.rid ? value : binding)),
    [bindings, value],
  );
  const localBlocks = blockers(value, target, sourceAsset, all, projected, assets);
  const materializationBlocked = materializedIssue(target, projected);
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'bindings', true);
  const saved =
    mergedBindings.find(binding => binding.target === target.apiName && binding.enabled) ??
    mergedBindings.find(binding => binding.target === target.apiName);
  const health = diagnostics?.bindings?.find(check => check.bindingRid === saved?.rid) ?? saved?.health;
  const readModel = saved?.enabled && saved.readMode === 'materialized' ? saved.health.readModel : undefined;
  const activeState = readModel
    ? readModelTypeState(readModel)
    : diagnostics?.types.find(doc => doc.rid === target.rid)?.state;
  const readSource = saved ? assets.find(asset => asset.assetId === sourceId(saved, mergedBindings)) : undefined;
  const recoveryRoute = { ...Object.fromEntries(params), target: undefined };
  const reviewSource =
    readSource &&
    (readModel?.code === 'READ_MODEL_SOURCE_UNAVAILABLE' && readSource.sourceId
      ? {
          href: route(profile, 'bindings', { ...recoveryRoute, tab: 'sources', source: readSource.sourceId }),
          label: '查看来源连接',
        }
      : readModel?.failedAt
        ? {
            href: route(profile, 'bindings', {
              ...recoveryRoute,
              tab: 'assets',
              asset: readSource.assetId,
              assetTab:
                readModel.code === 'READ_MODEL_SOURCE_CHANGED' && readModel.failureCode !== 'SOURCE_DATA_CHANGED'
                  ? 'columns'
                  : 'samples',
            }),
            label: '核对来源',
          }
        : undefined);
  const touched = selectedDraft?.operations.some(op => (op.targetRid ?? op.value?.rid) === value.rid);
  const validationRun = selectedDraft?.validationRun;
  const reportLoader = useCallback(
    async (signal: AbortSignal) =>
      validationRun
        ? (await request<Report>(prefix(profile) + '/validations/' + validationRun, token, 'GET', undefined, signal))
            .data
        : undefined,
    [profile, token, validationRun],
  );
  const report = useLoad(selectedDraft?.validationRun ?? 'none', reportLoader);
  const check: BindingCheck | undefined = touched
    ? report.data?.bindingChecks?.find(check => check.bindingRid === value.rid)
    : health;
  const locate = (field: string) => {
    update({ panel: 'mapping', field, propertyQ: undefined, onlyBlocks: undefined, propertyPage: undefined });
    requestAnimationFrame(() => {
      const fieldElement =
        root.current?.querySelector<HTMLElement>(`[data-binding-field="${CSS.escape(field)}"]`) ??
        root.current?.querySelector<HTMLElement>('[data-binding-field="asset"]');
      fieldElement?.focus();
      fieldElement?.scrollIntoView({ block: 'center' });
    });
  };
  const reset = (ask = true) => {
    if (ask && dirty && !window.confirm(text.resetConfirm)) return;
    const next = initial ?? createBinding(target);
    setOriginal(next);
    setValue(structuredClone(next));
    setBase({ version, revision: selectedDraft?.revision, csId: selectedDraft?.id });
    setAcceptedAsset(assetStamp(assets.find(asset => asset.assetId === sourceId(next, bindings))));
    setError(undefined);
    setSuggestions(undefined);
  };
  // Background reads update diagnostics and source schemas, never discard a dirty form.
  useEffect(() => {
    if (!dirty && !busy && concurrent && !ended && !targetUnavailable) {
      const task = requestAnimationFrame(() => reset(false));
      return () => cancelAnimationFrame(task);
    }
  });
  useEffect(() => {
    if (!dirty && sourceAsset && acceptedAsset !== assetStamp(sourceAsset)) {
      const task = requestAnimationFrame(() => setAcceptedAsset(assetStamp(sourceAsset)));
      return () => cancelAnimationFrame(task);
    }
  }, [dirty, sourceAsset, acceptedAsset]);
  useEffect(() => {
    if (params.get('field'))
      requestAnimationFrame(() =>
        root.current?.querySelector<HTMLElement>(`[data-binding-field="${CSS.escape(params.get('field')!)}"]`)?.focus(),
      );
  }, [params]);
  const stage = async (values = [value]) => {
    if (reason || busy) return;
    if (values[0].enabled && localBlocks.length) {
      locate(localBlocks[0].field);
      return;
    }
    if (assetChanged || concurrent) {
      setError(new ApiError('RESOURCE_CONFLICT', text.concurrent, '客户端保护'));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      if (sourceAsset && value.enabled) {
        const inputs = [
          sourceAsset,
          ...assets.filter(asset => value.columnSources?.some(s => s.assetId === asset.assetId)),
        ];
        const changed = await Promise.all(
          inputs.map(async asset => {
            const { data } = await request<Asset>(
              prefix(profile) + '/assets/' + encodeURIComponent(asset.assetId),
              token,
            );
            return data.availability?.state === 'unavailable' || assetStamp(data) !== assetStamp(asset);
          }),
        );
        if (changed.some(Boolean)) {
          reload();
          throw new ApiError('ASSET_EDIT_STALE', text.assetChanged, '客户端保护');
        }
      }
      const cs = await stageBindings(values, base);
      if (!mounted.current) return;
      setOriginal(structuredClone(value));
      setDisable(false);
      notify(ui.staged);
      navigate(route(profile, 'bindings', { ...Object.fromEntries(params), cs: cs.id, field: undefined }), {
        permitDirty: true,
      });
      reload();
    } catch (caught) {
      setError(caught as ApiError);
    } finally {
      setBusy(false);
    }
  };
  const recheck = async () => {
    if (!saved || dirty || unavailable) return;
    setBusy(true);
    setError(undefined);
    update({ panel: 'checks' });
    try {
      await request(prefix(profile) + '/bindings/' + encodeURIComponent(saved.rid) + '/checks', token, 'POST', {});
      reload();
    } catch (caught) {
      setError(caught as ApiError);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void stage();
      }
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('.bp6-dialog, .bp6-popover')) {
        event.preventDefault();
        if (suggestions) setSuggestions(undefined);
        else if (dirty) reset();
        else root.current?.querySelector<HTMLElement>('[data-binding-field="asset"]')?.focus();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const removalDependencies =
    target.kind === 'objectType'
      ? all
          .filter(doc => doc.kind === 'linkType' && [doc.source, doc.target].includes(target.apiName))
          .flatMap(link =>
            bindings.filter(binding => binding.target === link.apiName).map(binding => ({ binding, link })),
          )
      : [];
  const dependencies = removalDependencies.filter(item => item.binding.enabled);
  const doDisable = () =>
    void stage([{ ...value, enabled: false }, ...dependencies.map(item => ({ ...item.binding, enabled: false }))]);
  const notices: BindingNotice[] = [];
  if (readError) notices.push(bindingReadNotice(readError));
  if (reason) notices.push({ key: 'locked', className: 'binding-lock', message: reason });
  if (concurrent && dirty && !reason)
    notices.push({ key: 'concurrent', className: 'binding-concurrent', message: text.concurrent });
  if (assetChanged) notices.push({ key: 'asset', className: 'binding-asset-changed', message: text.assetChanged });
  if (error && error.code !== readError?.code) notices.push({ ...bindingReadNotice(error), key: 'edit-error' });
  if (diagnosticsError || !diagnostics)
    notices.push(diagnosticNotice(diagnosticsError, identity.operations.includes('rules:read')));
  if (noAssets)
    notices.push({
      key: 'assets-empty',
      message: (
        <>
          {text.noAssetsNext} <a href={route(profile, 'bindings', { tab: 'assets' })}>{text.assetsTitle} →</a>
        </>
      ),
    });
  const blockMessage = localBlocks[0];
  const checkReport = check && (
    <BindingReport check={check} binding={value} target={target} onLocate={locate} hideHeader />
  );
  return (
    <div className="binding-editor" ref={root} data-operation-busy={busy} data-local-state={dirty ? 'dirty' : 'clean'}>
      <BindingNotices
        notices={notices}
        actions={
          <>
            {(readError || error) && (
              <RetryRead
                retry={() => {
                  setError(undefined);
                  reload();
                }}
              />
            )}
            {reason && <a href={route(profile, 'reviews', { id: selectedRecord?.id })}>{text.review} →</a>}
            {assetChanged && (
              <Button
                small
                onClick={() => {
                  setAcceptedAsset(assetStamp(sourceAsset));
                  if (value.mode !== 'foreignKey')
                    setValue({ ...value, expectedSchemaVersion: sourceAsset!.schemaVersion });
                  setError(undefined);
                }}
              >
                {text.acceptAsset}
              </Button>
            )}
          </>
        }
      />
      <Heading
        title={resourceLabel(target)}
        layer={text.layer}
        actions={
          <>
            <Button variant="minimal" icon="refresh" onClick={reload}>
              {text.reload}
            </Button>
            <Button onClick={() => reset()} disabled={!dirty && !concurrent}>
              {text.reset}
            </Button>
            <Button
              intent="primary"
              loading={busy}
              disabled={readonly || !dirty || assetChanged || concurrent || localBlocks.length > 0}
              onClick={() => void stage()}
            >
              {text.stage}
            </Button>
          </>
        }
      />
      <div className="binding-editor-context">
        <CopyValue label="API 名" value={target.apiName} />
        <span>{text.readonlyDefinition}</span>
        {activeState && <BindingStatus value={activeState} />}
        <span className={dirty ? 'dirty-mark' : 'muted'} role="status">
          {dirty ? text.local : ended ? text.endedForm : touched ? text.staged : saved ? text.merged : text.notChecked}
        </span>
        <label>
          {text.draft}
          <HTMLSelect
            aria-label={text.draft}
            value={selectedRecord?.id ?? 'new'}
            onChange={event => {
              if (updateParams(params, { cs: event.target.value }, profile, 'bindings'))
                selectDraft(event.target.value);
            }}
            options={[
              { value: 'new', label: text.current },
              ...(changesets ?? [])
                .filter(cs => !['merged', 'closed'].includes(cs.state) || cs.id === selectedRecord?.id)
                .map(cs => ({
                  value: cs.id,
                  label: `${cs.summary} · ${statuses[cs.state]}${['merged', 'closed'].includes(cs.state) ? ` · ${text.readonlyForm}` : ''}`,
                })),
            ]}
          />
        </label>
        <CandidateLink
          changeSet={selectedRecord}
          type={target.kind === 'objectType' ? target.apiName : undefined}
          disabled={dirty}
        />
      </div>
      <div className="binding-source-row">
        {value.bindingKind === 'object' || value.mode === 'associationTable' ? (
          <label>
            {text.source}
            <HTMLSelect
              data-binding-field="asset"
              aria-label={text.source}
              value={value.assetId ?? ''}
              disabled={readonly || !value.enabled}
              onChange={event => {
                const asset = assets.find(asset => asset.assetId === event.target.value);
                setValue({ ...value, assetId: event.target.value, expectedSchemaVersion: asset?.schemaVersion ?? 1 });
                setAcceptedAsset(assetStamp(asset));
                setSuggestions(undefined);
              }}
              options={[
                { value: '', label: text.chooseAsset },
                ...assets.map(asset => ({
                  value: asset.assetId,
                  label: text.assetInfo(assetLabel(asset), asset.columns?.length ?? asset.columnCount, asset.rowCount),
                  disabled: !!value.columnSources?.some(source => source.assetId === asset.assetId),
                })),
              ]}
            />
          </label>
        ) : (
          <div>
            <span>{text.foreignOrigin}</span>
            <strong>{foreignOwner(target, value.foreignKey?.end) ?? '—'}</strong>
            <code>{sourceAsset?.assetId ?? '—'}</code>
          </div>
        )}
        <label className="binding-read-mode">
          读取方式
          <HTMLSelect
            data-binding-field="readMode"
            aria-label="读取方式"
            aria-describedby={
              materializationBlocked || value.readMode === 'materialized' ? 'binding-mode-hint' : undefined
            }
            disabled={readonly || !value.enabled}
            value={value.readMode}
            onChange={event => setValue({ ...value, readMode: event.target.value as Binding['readMode'] })}
            options={[
              { value: 'virtual', label: readModeLabels.virtual },
              { value: 'materialized', label: readModeLabels.materialized, disabled: !!materializationBlocked },
            ]}
          />
        </label>
      </div>
      {(materializationBlocked || value.readMode === 'materialized') && (
        <p className="binding-mode-hint" id="binding-mode-hint">
          {materializationBlocked ?? '保存后在此索引到对象库。就绪前，依赖此挂接的实例和关联暂不可读。'}
        </p>
      )}
      {sourceAsset && (
        <>
          <AssetNotice asset={sourceAsset} />
          <BindingSourceState
            asset={sourceAsset}
            binding={value}
            canAccept={!readonly && !concurrent}
            accept={() => {
              setAcceptedAsset(assetStamp(sourceAsset));
              setValue({ ...value, expectedSchemaVersion: sourceAsset.schemaVersion });
              setError(undefined);
            }}
          />
        </>
      )}
      {saved?.enabled && saved.readMode === 'materialized' && (
        <BindingReadModel
          key={saved.rid + ':' + saved.version}
          binding={saved}
          sync={syncReadModel}
          reviewSource={reviewSource}
        />
      )}
      <div className="binding-panel-tabs">
        <Tabs
          id="binding-editor-tabs"
          selectedTabId={panel}
          onChange={id => update({ panel: String(id), samplePage: undefined })}
        >
          <Tab id="mapping" title={text.mapping} disabled={busy} />
          <Tab id="preview" title={text.preview} disabled={busy || value.bindingKind !== 'object' || !sourceAsset} />
          <Tab id="samples" title={text.samples} disabled={busy || !sourceAsset} />
          <Tab id="checks" title={text.checks} disabled={busy} />
        </Tabs>
        {/* 索引到对象库的挂接以索引是否可读为准：刷新失败但旧索引仍在时照常能看对象。 */}
        {!targetUnavailable &&
          target.kind === 'objectType' &&
          (readModel ? readModelCanRead(readModel) : ['healthy', 'empty'].includes(activeState ?? '')) && (
            <a href={route(profile, 'objects', { type: target.apiName })}>{explorerText.viewInstances} →</a>
          )}
        {targetUnavailable ? (
          <span className="muted">{text.noCurrentDefinition}</span>
        ) : (
          <a href={route(profile, 'catalog', { rid: target.rid })}>{text.definition} →</a>
        )}
      </div>
      <div
        className="binding-block-bar"
        aria-live="polite"
        data-block-count={panel === 'mapping' ? localBlocks.length : 0}
      >
        <div className="binding-block-summary">
          {panel === 'mapping' ? (
            <>
              <strong className={localBlocks.length ? 'danger-text' : ''}>
                {localBlocks.length
                  ? text.blockTitle(localBlocks.length)
                  : !value.enabled
                    ? text.states.disabled
                    : text.noLocalBlock}
              </strong>
              {blockMessage && (
                <span className="binding-block-items">
                  <button type="button" title={blockMessage.message} onClick={() => locate(blockMessage.field)}>
                    {blockMessage.message}
                  </button>
                </span>
              )}
            </>
          ) : (
            <span>
              {readModelCanRead(readModel)
                ? readModel?.state === 'failed'
                  ? '本次刷新失败，实例查询仍使用上次发布的数据'
                  : '实例查询使用对象库里已发布的数据'
                : activeState
                  ? text.stateNext[activeState]
                  : text.stageHint}
            </span>
          )}
        </div>
        <div className="binding-check-actions">
          {saved && (
            <Button
              small
              disabled={
                busy || dirty || unavailable || targetUnavailable || !identity.operations.includes('models:validate')
              }
              loading={busy}
              onClick={() => void recheck()}
            >
              {text.recheck}
            </Button>
          )}
          {selectedRecord &&
            (mutableStates.has(selectedRecord.state) ? (
              <Button small variant="minimal" disabled={dirty} onClick={() => openSave('save')}>
                {text.validate}
              </Button>
            ) : (
              <a href={route(profile, 'reviews', { id: selectedRecord.id })}>{text.review} →</a>
            ))}
        </div>
      </div>
      <div className="binding-primary-region" tabIndex={0} aria-label={text.mappingContent}>
        {panel === 'mapping' ? (
          <>
            {value.bindingKind === 'object' ? (
              <>
                <ObjectMapping
                  value={value}
                  target={target}
                  asset={sourceAsset}
                  assets={assets}
                  readonly={readonly || !value.enabled}
                  blocks={localBlocks}
                  onChange={setValue}
                  onSuggest={() => setSuggestions(sourceAsset ? suggested(value, target, sourceAsset) : undefined)}
                />
                <ColumnSources
                  value={value}
                  target={target}
                  assets={assets}
                  readonly={readonly || !value.enabled}
                  onChange={setValue}
                />
              </>
            ) : (
              <LinkMapping
                value={value}
                target={target}
                all={all}
                bindings={bindings}
                asset={sourceAsset}
                readonly={readonly || !value.enabled}
                onChange={setValue}
              />
            )}
            {suggestions && (
              <div className="binding-suggestions">
                <p>{text.suggestionsNote}</p>
                {encoded(suggestions) === encoded(value) ? (
                  <p>{text.noSuggestions}</p>
                ) : (
                  <ul>
                    {Object.entries(suggestions.propertyMappings ?? {})
                      .filter(([name, column]) => column !== value.propertyMappings?.[name])
                      .map(([name, column]) => (
                        <li key={name}>
                          <code>{name}</code> → <code>{column}</code>
                        </li>
                      ))}
                  </ul>
                )}
                <Button
                  small
                  disabled={readonly || encoded(suggestions) === encoded(value)}
                  onClick={() => {
                    setValue(suggestions);
                    setSuggestions(undefined);
                  }}
                >
                  {text.applySuggestions}
                </Button>
                <Button small variant="minimal" onClick={() => setSuggestions(undefined)}>
                  {ui.cancel}
                </Button>
              </div>
            )}
          </>
        ) : panel === 'preview' || panel === 'samples' ? (
          sourceAsset ? (
            panel === 'preview' && value.columnSources?.length && (dirty || !initial) ? (
              <State title="暂存映射后可预览合并的对象" />
            ) : (
              <SampleTable
                asset={sourceAsset}
                target={target}
                mapping={panel === 'preview' ? value : undefined}
                candidate={
                  !ended && selectedRecord
                    ? { changeSetId: selectedRecord.id, revision: selectedRecord.revision }
                    : undefined
                }
              />
            )
          ) : (
            <State title={text.chooseAsset} />
          )
        ) : (
          <>
            {dirty && <Callout intent="warning">{text.dirtyChecks}</Callout>}
            {report.error && <ErrorView error={report.error} retry={report.retry} />}
            {selectedDraft?.validationRun && !report.data && !report.error ? (
              <Loading />
            ) : checkReport ? (
              readModel && !readModelCanRead(readModel) && !touched && check?.valid ? (
                <details className="binding-previous-check">
                  <summary>查看挂接检查记录</summary>
                  {checkReport}
                </details>
              ) : (
                checkReport
              )
            ) : (
              <State title={touched ? text.pendingCheck : text.noCheck} />
            )}
            <DriftAlerts binding={saved} reload={reload} />
          </>
        )}
      </div>
      <div className="binding-secondary-actions">
        <span>{text.stageHint}</span>
        {initial && (
          <>
            <Button
              variant="minimal"
              disabled={readonly}
              onClick={() => {
                if (value.enabled) setDisable(true);
                else setValue({ ...value, enabled: true });
              }}
            >
              {value.enabled ? text.disable : text.enable}
            </Button>
            <BindingRemoval
              binding={initial}
              target={target}
              dependencies={removalDependencies}
              disabled={readonly || dirty || concurrent}
              baseline={base}
            />
          </>
        )}
      </div>
      <Dialog
        isOpen={disable}
        shouldReturnFocusOnClose
        title={text.disableTitle}
        onClose={() => setDisable(false)}
        isCloseButtonShown={false}
      >
        <DialogBody>
          <p>{text.disableNote}</p>
          <ul>
            <li>{resourceLabel(target)}</li>
            {target.kind === 'objectType' &&
              dependencies.map(item => (
                <li key={item.binding.rid}>
                  {resourceLabel(item.link)} <code>{item.link.apiName}</code>
                </li>
              ))}
          </ul>
          {!dependencies.length && <p>{text.noDependents}</p>}
          {error && <ErrorView error={error} retry={() => setError(undefined)} />}
        </DialogBody>
        <DialogFooter
          actions={
            <>
              <Button disabled={busy} onClick={() => setDisable(false)}>
                {ui.cancel}
              </Button>
              <Button intent="danger" loading={busy} onClick={doDisable}>
                {text.disableAction}
              </Button>
            </>
          }
        />
      </Dialog>
    </div>
  );
}

function ObjectMapping({
  value,
  target,
  asset,
  assets = [],
  readonly,
  blocks,
  onChange,
  onSuggest,
}: {
  value: Binding;
  target: Resource;
  asset?: Asset;
  assets?: Asset[];
  readonly: boolean;
  blocks: { field: string; message: string }[];
  onChange: (value: Binding) => void;
  onSuggest: () => void;
}) {
  const { params, profile } = useWorkspace();
  const query = params.get('propertyQ') ?? '',
    sourceQuery = params.get('sourceQ') ?? '';
  const derivedCount = target.properties?.filter(prop => prop.derived).length ?? 0;
  const supplementOf = (name: string) => {
    const source = fieldSources(value, name).find(item => item.assetId !== value.assetId);
    return source
      ? `${assets.find(item => item.assetId === source.assetId)?.displayName ?? source.assetId} · ${source.column}`
      : undefined;
  };
  const props =
    target.properties?.filter(
      prop =>
        !prop.derived &&
        (!query || (prop.apiName + prop.displayName).toLocaleLowerCase().includes(query.toLocaleLowerCase())) &&
        (params.get('onlyBlocks') !== '1' || blocks.some(block => block.field === prop.apiName)),
    ) ?? [];
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'bindings', true);
  return (
    <>
      <div className="binding-mapping-tools">
        <InputGroup
          aria-label={text.filterProperties}
          placeholder={text.filterProperties + '…'}
          leftIcon="search"
          value={query}
          onChange={event => update({ propertyQ: event.target.value, propertyPage: undefined })}
        />
        <InputGroup
          aria-label={text.columnSearch}
          placeholder={text.columnSearch + '…'}
          value={sourceQuery}
          onChange={event => update({ sourceQ: event.target.value })}
        />
        <Button
          small
          active={params.get('onlyBlocks') === '1'}
          onClick={() => update({ onlyBlocks: params.get('onlyBlocks') === '1' ? undefined : '1' })}
        >
          {text.blockingOnly}
        </Button>
        <Button small icon="predictive-analysis" disabled={readonly || !asset} onClick={onSuggest}>
          {text.suggest}
        </Button>
      </div>
      <div className="binding-mapping-scroll">
        <table className="mapping-table" aria-label={text.mapping}>
          <thead>
            <tr>
              <th>{text.property}</th>
              <th>{text.dataType}</th>
              <th>{text.sourceColumn}</th>
              <th>{text.compatibility}</th>
            </tr>
          </thead>
          <tbody>
            {props.map(prop => {
              const column = asset?.columns?.find(col => col.name === value.propertyMappings?.[prop.apiName]);
              const mapped = value.propertyMappings?.[prop.apiName];
              const okay = column && compatible(column.dataType, prop.dataType);
              return (
                <tr
                  key={prop.rid}
                  className={blocks.some(block => block.field === prop.apiName) ? 'mapping-blocked' : ''}
                >
                  <td>
                    <strong title={resourceLabel(prop)}>{resourceLabel(prop)}</strong>
                    <div className="mapping-property-meta">
                      <code title={prop.apiName}>{prop.apiName}</code>
                      <span className="constraint-tags">
                        {target.primaryKey === prop.apiName && <span>{text.pk}</span>}
                        {target.titleProperty === prop.apiName && <span>{text.titleProperty}</span>}
                        {prop.required && <span>{text.required}</span>}
                      </span>
                    </div>
                  </td>
                  <td>
                    <code>{typeLabel(prop.dataType)}</code>
                  </td>
                  <td>
                    <HTMLSelect
                      data-binding-field={prop.apiName}
                      id={'mapping-' + prop.rid}
                      aria-label={`${prop.apiName} ${text.sourceColumn}`}
                      value={mapped ?? ''}
                      disabled={
                        readonly ||
                        !asset ||
                        (!!value.sourceMode &&
                          prop.apiName !== target.primaryKey &&
                          !mapped &&
                          !!supplementOf(prop.apiName))
                      }
                      onChange={event => onChange(mapProperty(value, target, prop.apiName, event.target.value))}
                      options={[
                        { value: '', label: text.chooseColumn },
                        ...(mapped && !column ? [{ value: mapped, label: text.missingColumn(mapped) }] : []),
                        ...(asset?.columns ?? [])
                          .filter(
                            col =>
                              col.name === mapped ||
                              !sourceQuery ||
                              col.name.toLocaleLowerCase().includes(sourceQuery.toLocaleLowerCase()),
                          )
                          .map(col => ({ value: col.name, label: `${col.name} · ${typeLabel(col.dataType)}` })),
                      ]}
                    />
                  </td>
                  <td>
                    <span className={mapped && !okay ? 'danger-text' : 'muted'}>
                      {mapped
                        ? okay
                          ? text.compatible
                          : column
                            ? text.incompatible
                            : text.missingColumn(mapped)
                        : supplementOf(prop.apiName)
                          ? columnSourceText.provided(supplementOf(prop.apiName)!)
                          : prop.required || [target.primaryKey, target.titleProperty].includes(prop.apiName)
                            ? text.unmapped
                            : text.optional}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!props.length && (
          <State
            title={text.emptyFilter}
            action={
              <Button onClick={() => update({ propertyQ: undefined, onlyBlocks: undefined })}>{text.clear}</Button>
            }
          />
        )}
      </div>
      <div className="list-footer">
        <span>{text.propertyCount(props.length)}</span>
        {derivedCount > 0 && <span className="muted">{derivedText.skippedInMapping(derivedCount)}</span>}
      </div>
    </>
  );
}

function LinkMapping({
  value,
  target,
  all,
  bindings,
  asset,
  readonly,
  onChange,
}: {
  value: Binding;
  target: Resource;
  all: Resource[];
  bindings: Binding[];
  asset?: Asset;
  readonly: boolean;
  onChange: (value: Binding) => void;
}) {
  const single = oneToOne(target);
  const owner = foreignOwner(target, value.foreignKey?.end);
  const obj = all.find(doc => doc.kind === 'objectType' && doc.apiName === owner);
  const mapping = owner ? bindingFor(bindings, owner) : undefined;
  const source = fieldSources(mapping, value.foreignKey?.property ?? '')[0];
  return (
    <div className="binding-link-mapping">
      <div className="binding-link-endpoints">
        <code>{target.source}</code>
        <span>{relationText.forms[relationForm(target)].name}</span>
        <code>{target.target}</code>
      </div>
      <label className="select-field">
        {text.mode}
        <HTMLSelect
          data-binding-field="mode"
          aria-label={text.mode}
          value={value.mode ?? ''}
          disabled={readonly}
          onChange={event => {
            const {
              assetId: _assetId,
              expectedSchemaVersion: _expected,
              sourceColumn: _source,
              targetColumn: _target,
              foreignKey: _foreign,
              ...common
            } = value;
            void _assetId;
            void _expected;
            void _source;
            void _target;
            void _foreign;
            onChange(
              event.target.value === 'foreignKey'
                ? {
                    ...common,
                    mode: 'foreignKey',
                    foreignKey: { objectType: owner!, property: '', ...(single ? { end: 'source' as const } : {}) },
                  }
                : {
                    ...common,
                    mode: 'associationTable',
                    assetId: '',
                    expectedSchemaVersion: 1,
                    sourceColumn: '',
                    targetColumn: '',
                  },
            );
          }}
          options={[
            {
              value: 'foreignKey',
              label: owner ? text.foreign : `${text.foreign} · ${text.foreignUnsupported}`,
              disabled: !owner,
            },
            {
              value: 'associationTable',
              label: associationSupported(target)
                ? text.association
                : `${text.association} · ${text.associationUnsupported}`,
              disabled: !associationSupported(target),
            },
          ]}
        />
      </label>
      {value.mode === 'foreignKey' && single && (
        <label className="select-field">
          {text.foreignEnd}
          <HTMLSelect
            data-binding-field="foreignEnd"
            aria-label={text.foreignEnd}
            value={value.foreignKey?.end ?? 'source'}
            disabled={readonly}
            onChange={event => {
              const end = event.target.value as 'source' | 'target';
              onChange({ ...value, foreignKey: { objectType: foreignOwner(target, end)!, property: '', end } });
            }}
            options={(['source', 'target'] as const).map(end => {
              const name = target[end];
              const type = all.find(doc => doc.kind === 'objectType' && doc.apiName === name);
              return {
                value: end,
                label: `${end === 'source' ? text.sourceSide : text.targetSide} · ${type ? resourceLabel(type) : name}`,
              };
            })}
          />
        </label>
      )}
      {value.mode === 'foreignKey' ? (
        <>
          <p>{single ? text.foreignExplanationOne(owner ?? '—') : text.foreignExplanation(owner ?? '—')}</p>
          <label className="select-field">
            {single ? text.foreignPropertyOne : text.foreignProperty}
            <HTMLSelect
              data-binding-field="foreignKey"
              aria-label={single ? text.foreignPropertyOne : text.foreignProperty}
              value={value.foreignKey?.property ?? ''}
              disabled={readonly || !owner}
              onChange={event =>
                onChange({
                  ...value,
                  foreignKey: { ...value.foreignKey, objectType: owner!, property: event.target.value },
                })
              }
              options={[
                { value: '', label: text.chooseForeign },
                ...(obj?.properties ?? [])
                  .filter(prop => fieldSources(mapping, prop.apiName).length)
                  .map(prop => ({
                    value: prop.apiName,
                    label: `${resourceLabel(prop)} · ${prop.apiName} · ${typeLabel(prop.dataType)}`,
                  })),
              ]}
            />
          </label>
          <dl className="definition-list">
            <dt>{text.foreignOrigin}</dt>
            <dd>
              <code>
                {source?.assetId ?? '—'}.{source?.column ?? '—'}
              </code>
            </dd>
          </dl>
        </>
      ) : (
        <div className="form-pair">
          {(['sourceColumn', 'targetColumn'] as const).map(field => (
            <label key={field} className="select-field">
              {field === 'sourceColumn'
                ? `${text.sourceKey} · ${target.source}`
                : `${text.targetKey} · ${target.target}`}
              <HTMLSelect
                data-binding-field={field}
                aria-label={field === 'sourceColumn' ? text.sourceKey : text.targetKey}
                value={value[field] ?? ''}
                disabled={readonly || !asset}
                onChange={event => onChange({ ...value, [field]: event.target.value })}
                options={[
                  { value: '', label: text.chooseColumn },
                  ...(asset?.columns ?? []).map(col => ({
                    value: col.name,
                    label: `${col.name} · ${typeLabel(col.dataType)}`,
                  })),
                ]}
              />
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function DriftAlerts({ binding, reload }: { binding?: Binding; reload: () => void }) {
  const { diagnostics, profile, token, identity } = useWorkspace();
  const alerts = diagnostics?.alerts?.filter(alert => alert.bindingRid === binding?.rid) ?? [];
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<ApiError>();
  if (!alerts.length) return null;
  return (
    <section className="binding-alerts">
      <h2>{text.drift}</h2>
      <p className="muted">{text.acknowledgeNote}</p>
      {error && <ErrorView error={error} retry={() => setError(undefined)} />}
      {alerts
        .slice()
        .reverse()
        .map(alert => (
          <details key={alert.id} className="binding-alert">
            <summary>
              {timeLabel(alert.detectedAt)} · {alert.changes.map(change => change.assetId).join('、') || text.drift} ·{' '}
              {alert.acknowledgedAt ? text.acknowledged : text.notChecked}
            </summary>
            <p>{alert.resolution}</p>
            <table className="diff-table">
              <thead>
                <tr>
                  <th>{text.source}</th>
                  <th>{text.before}</th>
                  <th>{text.after}</th>
                </tr>
              </thead>
              <tbody>
                {alert.changes.map(change => (
                  <tr key={change.assetId}>
                    <th>
                      <code>{change.assetId}</code>
                    </th>
                    <td>
                      schema {change.previous?.schemaVersion ?? '—'} / data {change.previous?.dataVersion ?? '—'}
                    </td>
                    <td>
                      schema {change.current?.schemaVersion ?? '—'} / data {change.current?.dataVersion ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!alert.acknowledgedAt && (
              <Button
                small
                disabled={!identity.operations.includes('models:validate')}
                loading={busy === alert.id}
                onClick={async () => {
                  setBusy(alert.id);
                  try {
                    await request(
                      prefix(profile) + '/diagnostics/alerts/' + alert.id + '/acknowledgement',
                      token,
                      'POST',
                      {},
                    );
                    reload();
                  } catch (caught) {
                    setError(caught as ApiError);
                  } finally {
                    setBusy(undefined);
                  }
                }}
              >
                {text.acknowledge}
              </Button>
            )}
          </details>
        ))}
    </section>
  );
}
