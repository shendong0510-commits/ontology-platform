import { Button, Callout, HTMLSelect, InputGroup, Tab, Tabs } from '@blueprintjs/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, listAll, prefix, request, useLoad } from '@/lib/api/api';
import { AssetUploadButton } from './AssetUpload';
import { BindingAssets, NoAssets } from './BindingAssets';
import { BindingEditor } from './BindingEditor';
import { BindingNotices, RetryRead } from './BindingNotices';
import { bindingReadNotice, diagnosticNotice } from './bindingNoticesModel';
import { BindingStatus } from './BindingReports';
import { BulkBinding } from './BulkBinding';
import { timeLabel, bindingFor, bindingsIn, bindingTargetGroups } from './bindingModel';
import type { Asset, MergedBinding, ReadModelStatus } from '@/lib/model/bindingTypes';
import { ErrorView, Heading, Loading, State, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { assetLabel, resourceLabel } from '@/lib/text/displayLabels';
import { mutableStates, project } from '@/lib/model/model';
import { readModelCanRead, readModelTypeState } from '@/lib/text/readModelText';
import { navigate, route, updateParams } from '@/lib/state/router';
import type { Binding, Diagnostics, Resource } from '@/lib/model/types';
import { backingText, bindingText as text, bulkText, warehouseText as warehouse } from '@/lib/text/uiText';
import { WarehouseSources } from './WarehouseSources';
import '@/areas/data/bindings.css';
import '@/areas/data/warehouse.css';

export function Bindings() {
  const workspace = useWorkspace();
  const {
    profile,
    token,
    params,
    identity,
    resources,
    selectedDraft,
    changesets,
    catalogError,
    workError,
    diagnostics,
    diagnosticsError,
    refresh,
    updateDiagnostics,
  } = workspace;
  const [generation, setGeneration] = useState(0);
  const assetDetails = useRef(new Map<string, Asset>());
  const canReadAssets = identity.operations.includes('assets:read');
  const canRead = canReadAssets && ['metadata:read', 'models:read'].every(cap => identity.operations.includes(cap));
  const canWriteCatalog =
    canReadAssets &&
    identity.role === 'operator' &&
    identity.source === 'human' &&
    identity.operations.includes('models:propose');
  const tab = params.get('tab') ?? (canRead ? 'targets' : 'sources');
  const showingSources = tab === 'sources' || (!canRead && tab !== 'assets');
  const loadAssets = canReadAssets && !showingSources;
  // Preferences are shared across tabs. Pin this page's chosen candidate so an
  // unrelated tab cannot switch its form context and discard local input.
  useEffect(() => {
    if (canRead && changesets && !workError && !params.has('cs'))
      navigate(route(profile, 'bindings', { ...Object.fromEntries(params), cs: selectedDraft?.id ?? 'new' }), {
        replace: true,
        permitDirty: true,
      });
  }, [canRead, changesets, workError, params, profile, selectedDraft?.id]);
  const loader = useCallback(
    async (signal: AbortSignal) => {
      if (!loadAssets) return undefined;
      const [bindings, assets] = await Promise.allSettled([
        canRead ? listAll<MergedBinding>(prefix(profile) + '/bindings', token, signal) : undefined,
        listAll<Asset>(prefix(profile) + '/assets', token, signal),
      ]);
      if (bindings.status === 'rejected') throw bindings.reason;
      const noAssets =
        assets.status === 'rejected' &&
        assets.reason instanceof ApiError &&
        assets.reason.code === 'ASSET_CATALOG_UNINITIALIZED';
      const assetError: ApiError | undefined = assets.status === 'rejected' && !noAssets ? assets.reason : undefined;
      const tables =
        assets.status === 'fulfilled'
          ? await Promise.all(
              assets.value.data.map(async asset => {
                const cached = assetDetails.current.get(asset.assetId);
                if (
                  cached?.schemaHash === asset.schemaHash &&
                  cached?.dataHash === asset.dataHash &&
                  cached?.schemaVersion === asset.schemaVersion &&
                  cached?.dataVersion === asset.dataVersion &&
                  cached?.observedSourceVersion === asset.observedSourceVersion
                ) {
                  // The summary can carry newer semantic labels without a new physical schema or data version.
                  return { ...cached, ...asset, columns: asset.columns ?? cached.columns };
                }
                const detail = (
                  await request<Asset>(
                    prefix(profile) + '/assets/' + encodeURIComponent(asset.assetId),
                    token,
                    'GET',
                    undefined,
                    signal,
                  )
                ).data;
                assetDetails.current.set(asset.assetId, detail);
                return detail;
              }),
            )
          : [];
      return { bindings: bindings.value?.data ?? [], assets: tables, noAssets, assetError };
    },
    [profile, token, canRead, loadAssets],
  );
  const load = useLoad(
    profile +
      ':' +
      token +
      ':' +
      workspace.version +
      ':' +
      (selectedDraft?.revision ?? '') +
      ':' +
      generation +
      ':' +
      loadAssets,
    loader,
    true,
    true,
  );
  const acceptAsset = (asset: Asset) => {
    assetDetails.current.set(asset.assetId, asset);
    load.updateData(
      previous =>
        previous && {
          ...previous,
          assets: previous.assets.map(item => (item.assetId === asset.assetId ? asset : item)),
        },
    );
  };
  const reload = () => {
    setGeneration(n => n + 1);
    refresh();
  };
  const syncReadModel = async (binding: MergedBinding, published?: ReadModelStatus) => {
    const showModel = (snapshot: Diagnostics | undefined, observed: MergedBinding, model: ReadModelStatus) => {
      if (
        !snapshot?.bindings?.some(
          check => check.bindingRid === observed.rid && check.bindingVersion === observed.version,
        )
      )
        return snapshot;
      return {
        ...snapshot,
        bindings: snapshot.bindings.map(check =>
          check.bindingRid === observed.rid ? { ...check, readModel: model } : check,
        ),
        types: snapshot.types.map(row =>
          row.bindingRid === observed.rid
            ? { ...row, state: readModelTypeState(model), code: readModelCanRead(model) ? null : (model.code ?? null) }
            : row,
        ),
      };
    };
    if (published) {
      load.updateData(
        previous =>
          previous && {
            ...previous,
            bindings: previous.bindings.map(item =>
              item.rid === binding.rid && item.version === binding.version
                ? { ...item, health: { ...item.health, readModel: published } }
                : item,
            ),
          },
      );
      updateDiagnostics(previous => showModel(previous, binding, published));
    }
    const [diagnosticsResult] = await Promise.allSettled([
      identity.operations.includes('rules:read')
        ? request<Diagnostics>(prefix(profile) + '/diagnostics', token)
        : undefined,
    ]);
    const [bindingResult] = await Promise.allSettled([
      request<MergedBinding>(prefix(profile) + '/bindings/' + encodeURIComponent(binding.rid), token),
    ]);
    const current = bindingResult.status === 'fulfilled' ? bindingResult.value.data : undefined;
    const fresh = diagnosticsResult.status === 'fulfilled' ? diagnosticsResult.value?.data : undefined;
    if (current || fresh) {
      load.updateData(
        previous =>
          previous && {
            ...previous,
            bindings: previous.bindings.map(item => {
              if (current && item.rid === current.rid && item.version <= current.version) return current;
              const check = fresh?.bindings?.find(
                report => report.bindingRid === item.rid && report.bindingVersion === item.version && report.readModel,
              );
              return check ? { ...item, health: check } : item;
            }),
          },
      );
      const model = current?.health.readModel;
      updateDiagnostics(
        previous => (current && model ? showModel(fresh ?? previous, current, model) : (fresh ?? previous)),
        !!fresh,
      );
    }
    const failure =
      bindingResult.status === 'rejected'
        ? bindingResult.reason
        : diagnosticsResult.status === 'rejected'
          ? diagnosticsResult.reason
          : undefined;
    if (failure) throw failure;
  };
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  });
  useEffect(() => {
    const check = () => {
      if (document.visibilityState === 'visible') reloadRef.current();
    };
    const timer = window.setInterval(check, 8000);
    window.addEventListener('focus', check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [profile, token]);
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'bindings');
  const all = project(resources ?? [], selectedDraft);
  const targets = all.filter(doc => ['objectType', 'linkType'].includes(doc.kind));
  const target = targets.find(doc => [doc.apiName, doc.rid].includes(params.get('target') ?? ''));
  const selectedRecord = changesets?.find(cs => cs.id === params.get('cs')) ?? selectedDraft;
  const ended = !!selectedRecord && ['merged', 'closed'].includes(selectedRecord.state);
  const editorKey =
    profile + ':' + (params.get('target') ?? '') + ':' + (params.get('cs') ?? selectedDraft?.id ?? 'new');
  const targetSnapshot = target && JSON.stringify(target);
  const [previousTarget, setPreviousTarget] = useState<{ key: string; value: Resource; content: string }>();
  if (target && (previousTarget?.key !== editorKey || previousTarget.content !== targetSnapshot))
    setPreviousTarget({ key: editorKey, value: target, content: targetSnapshot! });
  // Ending a candidate in another tab must not unmount its dirty local form.
  // A draft-only type may disappear; retain it strictly as an ended-form snapshot.
  const editorTarget = target ?? (ended && previousTarget?.key === editorKey ? previousTarget.value : undefined);
  const [busy, setBusy] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [error, setError] = useState<ApiError>();
  const runAll = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await request<import('@/lib/model/types').Diagnostics>(
        prefix(profile) + '/checks',
        token,
        'POST',
        {},
      );
      reload();
      workspace.notify(
        text.checkResult(
          result.data.bindings?.length ?? 0,
          result.data.bindings?.filter(check => check.state === 'invalid').length ?? 0,
        ),
      );
    } catch (caught) {
      setError(caught as ApiError);
    } finally {
      setBusy(false);
    }
  };
  const readError = workspace.readError ?? catalogError ?? workError ?? load.error ?? load.data?.assetError;
  if (!canReadAssets)
    return (
      <>
        <Heading title={text.title} layer={text.layer} />
        <State
          title={text.noPermission}
          description={text.permissionNext}
          icon="lock"
          action={<a href={route(profile, 'reviews')}>{text.review}</a>}
        />
      </>
    );
  const tabs = (
    <Tabs
      id="binding-workspace-tabs"
      selectedTabId={showingSources ? 'sources' : 'assets'}
      onChange={id => update({ tab: String(id), target: undefined })}
    >
      <Tab id="assets" title={text.assets} />
      <Tab id="sources" title={warehouse.sources} />
    </Tabs>
  );
  if (showingSources)
    return (
      <div className="bindings-workspace">
        <Heading title={text.assetsTitle} />
        {tabs}
        <WarehouseSources canWrite={canWriteCatalog} onCatalogChange={reload} />
      </div>
    );
  if (!canRead)
    return (
      <div className="bindings-workspace">
        <Heading title={text.assetsTitle} />
        {tabs}
        {load.error || load.data?.assetError ? (
          <ErrorView error={(load.error ?? load.data?.assetError)!} retry={reload} />
        ) : !load.data ? (
          <Loading />
        ) : (
          <>
            <div className="asset-toolbar">
              <AssetUploadButton onDone={reload} />
            </div>
            {load.data.noAssets ? (
              <NoAssets />
            ) : (
              <BindingAssets
                assets={load.data.assets}
                bindings={[]}
                resources={[]}
                canEditSemantics={canWriteCatalog}
                onAssetSaved={acceptAsset}
                onCatalogChange={reload}
              />
            )}
          </>
        )}
      </div>
    );
  if (readError && (!load.data || !resources))
    return (
      <>
        <Heading title={text.title} layer={text.layer} />
        <ErrorView error={readError} retry={reload} />
      </>
    );
  if (!load.data)
    return (
      <>
        <Heading title={text.title} layer={text.layer} />
        <Loading />
      </>
    );
  const data = load.data;
  const projectedBindings = bindingsIn(resources ?? [], selectedDraft);
  const rawBindings = data.bindings;
  const unboundTargets = targets.filter(
    doc => !doc.objectBacking && !projectedBindings.some(item => item.target === doc.apiName),
  );
  const canBulk =
    identity.operations.includes('models:propose') &&
    !data.noAssets &&
    unboundTargets.length > 1 &&
    (!selectedDraft || mutableStates.has(selectedDraft.state));
  return (
    <div className="bindings-workspace">
      {params.has('target') && tab !== 'assets' ? (
        <>
          <div className="breadcrumb">
            <a
              href={route(profile, 'bindings', {
                ...Object.fromEntries(params),
                target: undefined,
                tab: 'targets',
                field: undefined,
                panel: undefined,
              })}
            >
              {text.back}
            </a>
          </div>
          {editorTarget?.objectBacking ? (
            <>
              <Heading title={resourceLabel(editorTarget)} />
              <State
                icon="link"
                title={backingText.noBinding}
                description={backingText.carriedNext}
                action={
                  <a href={route(profile, 'bindings', { target: editorTarget.objectBacking.objectType })}>
                    {backingText.openMiddle}
                  </a>
                }
              />
            </>
          ) : editorTarget ? (
            <BindingEditor
              key={editorTarget.rid + ':' + (params.get('cs') ?? selectedDraft?.id ?? 'new')}
              readError={readError}
              noAssets={data.noAssets}
              targetUnavailable={!target}
              target={editorTarget}
              all={all}
              bindings={projectedBindings}
              assets={data.assets}
              mergedBindings={rawBindings}
              reload={reload}
              syncReadModel={syncReadModel}
            />
          ) : (
            <>
              <Heading title={text.title} layer={text.layer} />
              <State title={text.notFound} description={text.notFoundNext} />
            </>
          )}
        </>
      ) : (
        <>
          <BindingNotices
            notices={[
              ...(readError ? [bindingReadNotice(readError)] : []),
              ...(diagnosticsError || !diagnostics
                ? [diagnosticNotice(diagnosticsError, identity.operations.includes('rules:read'))]
                : []),
            ]}
            actions={<RetryRead retry={reload} />}
          />
          <Heading
            title={tab === 'assets' ? text.assetsTitle : text.title}
            actions={
              tab === 'assets' ? (
                <AssetUploadButton onDone={reload} />
              ) : (
                <>
                  <Button icon="refresh" variant="minimal" onClick={reload}>
                    {text.reload}
                  </Button>
                  {canBulk && (
                    <Button icon="add-column-right" onClick={() => setBulk(true)}>
                      {bulkText.button}
                    </Button>
                  )}
                  {(!identity.operations.includes('rules:run') || !rawBindings.length) && (
                    <span className="binding-check-reason">
                      {!identity.operations.includes('rules:run') ? text.noCheckPermission : text.noMergedChecks}
                    </span>
                  )}
                  <Button
                    icon="tick"
                    loading={busy}
                    disabled={!!readError || !identity.operations.includes('rules:run') || !rawBindings.length}
                    onClick={() => void runAll()}
                  >
                    {text.checkAll}
                  </Button>
                </>
              )
            }
          />
          {tab === 'assets' && tabs}
          {error && <ErrorView error={error} retry={() => void runAll()} />}
          {data.noAssets && !['assets', 'sources'].includes(tab) && (
            <Callout className="partial-notice" title={text.noAssets}>
              {text.noAssetsNext} <a href={route(profile, 'bindings', { tab: 'assets' })}>{text.assetsTitle} →</a>
            </Callout>
          )}
          {tab === 'assets' ? (
            <>
              {data.noAssets ? (
                <NoAssets />
              ) : (
                <BindingAssets
                  assets={data.assets}
                  bindings={rawBindings}
                  resources={resources ?? []}
                  canEditSemantics={canWriteCatalog}
                  onAssetSaved={acceptAsset}
                  onCatalogChange={reload}
                />
              )}
            </>
          ) : (
            <>
              {bulk && (
                <BulkBinding
                  targets={unboundTargets}
                  all={all}
                  assets={data.assets}
                  bindings={projectedBindings}
                  onClose={() => setBulk(false)}
                  baseline={{ version: workspace.version, csId: selectedDraft?.id, revision: selectedDraft?.revision }}
                  onDone={csId => {
                    setBulk(false);
                    navigate(route(profile, 'bindings', { cs: csId }), { permitDirty: true });
                    reload();
                  }}
                />
              )}
              <TargetList
                targets={targets}
                all={all}
                assets={data.assets}
                bindings={rawBindings}
                projected={projectedBindings}
              />
            </>
          )}
        </>
      )}
    </div>
  );
}

function TargetList({
  targets,
  all,
  assets,
  bindings,
  projected,
}: {
  targets: Resource[];
  all: Resource[];
  assets: Asset[];
  bindings: Binding[];
  projected: Binding[];
}) {
  const { params, profile, diagnostics, diagnosticsError, selectedDraft } = useWorkspace();
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'bindings');
  const query = params.get('q') ?? '';
  const group = params.get('group') ?? '';
  const groups = all
    .filter(doc => doc.kind === 'typeGroup')
    .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.apiName.localeCompare(b.apiName));
  const memberships = new Map(targets.map(doc => [doc.rid, bindingTargetGroups(doc, groups)]));
  const state = (doc: Resource) =>
    doc.objectBacking
      ? 'carried'
      : diagnosticsError || !diagnostics
        ? undefined
        : (diagnostics.types.find(item => item.rid === doc.rid)?.state ?? 'unbound');
  const refreshing = (doc: Resource) => {
    const rid = diagnostics?.types.find(item => item.rid === doc.rid)?.bindingRid;
    return !!rid && diagnostics?.bindings?.find(check => check.bindingRid === rid)?.readModel?.state === 'refreshing';
  };
  const items = targets
    .filter(
      doc =>
        (!query || (doc.apiName + doc.displayName).toLocaleLowerCase().includes(query.toLocaleLowerCase())) &&
        (!params.get('state') || state(doc) === params.get('state')) &&
        (!params.get('kind') || doc.kind === params.get('kind')) &&
        (!group || memberships.get(doc.rid)?.groups.some(member => member.apiName === group)),
    )
    .sort(
      (a, b) =>
        (a.kind === b.kind ? 0 : a.kind === 'objectType' ? -1 : 1) ||
        a.displayName.localeCompare(b.displayName, 'zh-CN') ||
        a.apiName.localeCompare(b.apiName),
    );
  const states = items.map(state);
  const compactGroups = (values: Resource[]) =>
    values.length ? resourceLabel(values[0]) + (values.length > 1 ? ` +${values.length - 1}` : '') : text.ungrouped;
  const groupLabel = (doc: Resource) => {
    const info = memberships.get(doc.rid)!;
    return doc.kind === 'objectType'
      ? compactGroups(info.source)
      : `${compactGroups(info.source)} → ${compactGroups(info.destination)}`;
  };
  const groupDetail = (doc: Resource) => {
    const info = memberships.get(doc.rid)!;
    const names = (values: Resource[]) => values.map(resourceLabel).join('、') || text.ungrouped;
    return doc.kind === 'objectType'
      ? names(info.source)
      : `${doc.source}：${names(info.source)} → ${doc.target}：${names(info.destination)}${info.crossGroup ? ` · ${text.crossGroup}` : ''}`;
  };
  const next = (doc: Resource) =>
    doc.objectBacking
      ? backingText.noBinding
      : doc.kind === 'linkType' && state(doc) === 'unbound'
        ? text.linkUnbound
        : (text.stateNext[state(doc) ?? ''] ?? text.checks);
  const assetName = (binding?: Binding): string => {
    if (binding?.assetId) {
      const asset = assets.find(item => item.assetId === binding.assetId);
      return asset ? assetLabel(asset) : binding.assetId;
    }
    const owner = binding?.foreignKey?.objectType;
    const object = owner && bindingFor(bindings, owner);
    return object ? `${owner} · ${object.assetId}` : '—';
  };
  return (
    <>
      <div className="catalog-tools binding-target-tools">
        <InputGroup
          aria-label={text.search}
          leftIcon="search"
          placeholder={text.searchPlaceholder}
          value={query}
          onChange={event => update({ q: event.target.value, page: undefined })}
          rightElement={
            query ? (
              <Button
                small
                icon="cross"
                variant="minimal"
                aria-label={text.clear}
                onClick={() => update({ q: undefined })}
              />
            ) : undefined
          }
        />
        <HTMLSelect
          aria-label={text.groupFilter}
          value={group}
          onChange={event => update({ group: event.target.value, page: undefined })}
          options={[
            { value: '', label: text.allGroups },
            ...groups.map(value => ({ value: value.apiName, label: resourceLabel(value) })),
          ]}
        />
        <HTMLSelect
          aria-label={text.stateFilter}
          value={params.get('state') ?? ''}
          onChange={event => update({ state: event.target.value, page: undefined })}
          options={[
            { value: '', label: text.allStates },
            ...Object.entries(text.states)
              .filter(([value]) => value !== 'unknown')
              .map(([value, label]) => ({ value, label })),
          ]}
        />
        <HTMLSelect
          aria-label={text.kindFilter}
          value={params.get('kind') ?? ''}
          onChange={event => update({ kind: event.target.value, page: undefined })}
          options={[
            { value: '', label: text.allKinds },
            { value: 'objectType', label: text.object },
            { value: 'linkType', label: text.link },
          ]}
        />
        {(query || params.get('state') || params.get('kind') || group) && (
          <Button
            variant="minimal"
            onClick={() =>
              update({ q: undefined, state: undefined, kind: undefined, group: undefined, page: undefined })
            }
          >
            {text.clear}
          </Button>
        )}
      </div>
      <p className="binding-target-summary" aria-live="polite">
        {text.targetSummary(
          items.length,
          states.filter(value => value === 'unbound').length,
          states.filter(value => value === 'healthy').length,
          states.filter(value => value && !['unbound', 'healthy', 'carried'].includes(value)).length,
          states.filter(value => !value).length,
        )}
      </p>
      <div className="binding-target-list">
        <Table
          label={text.targets}
          data={items}
          page={Number(params.get('page') ?? 0)}
          onPage={page => update({ page: String(page) })}
          preferenceKey={`columns.${profile}.bindingTargets`}
          columns={[
            {
              id: 'name',
              header: text.target,
              enableHiding: false,
              cell: ({ row }) => (
                <a
                  className="resource-name"
                  title={resourceLabel(row.original)}
                  href={route(profile, 'bindings', {
                    ...Object.fromEntries(params),
                    target: row.original.apiName,
                    panel: undefined,
                  })}
                >
                  {resourceLabel(row.original)}
                </a>
              ),
            },
            { accessorKey: 'apiName', header: 'API 名', cell: info => <code>{String(info.getValue())}</code> },
            {
              id: 'group',
              header: text.group,
              cell: ({ row }) => (
                <span
                  className="binding-target-group"
                  title={groupDetail(row.original)}
                  data-cross-group={memberships.get(row.original.rid)?.crossGroup}
                >
                  <span>{groupLabel(row.original)}</span>
                  {memberships.get(row.original.rid)?.crossGroup && <small> · {text.crossGroup}</small>}
                </span>
              ),
            },
            {
              id: 'state',
              header: text.status,
              cell: ({ row }) => (
                <span className="status-cell">
                  {row.original.objectBacking ? (
                    <span className="muted">{backingText.state}</span>
                  ) : state(row.original) ? (
                    <BindingStatus value={state(row.original)!} />
                  ) : (
                    text.notChecked
                  )}
                  {refreshing(row.original) && (
                    <span className="refresh-label" title="正在重新索引，当前查询使用已发布版本">
                      刷新中
                    </span>
                  )}
                  {selectedDraft?.operations.some(
                    op => op.value?.rid === bindingFor(projected, row.original.apiName)?.rid,
                  ) && <span className="draft-label">草稿</span>}
                </span>
              ),
            },
            {
              id: 'asset',
              header: text.asset,
              cell: ({ row }) => (
                <span title={assetName(bindingFor(bindings, row.original.apiName))}>
                  {assetName(bindingFor(bindings, row.original.apiName))}
                </span>
              ),
            },
            {
              id: 'problems',
              header: text.problems,
              cell: ({ row }) =>
                diagnostics?.bindings?.find(
                  check => check.bindingRid === bindingFor(bindings, row.original.apiName)?.rid,
                )?.findings.length ?? '—',
            },
            {
              id: 'time',
              header: text.checkedAt,
              cell: ({ row }) =>
                timeLabel(
                  diagnostics?.bindings?.find(
                    check => check.bindingRid === bindingFor(bindings, row.original.apiName)?.rid,
                  )?.checkedAt,
                ),
            },
            {
              id: 'next',
              header: text.next,
              cell: ({ row }) => (
                <a
                  title={next(row.original)}
                  href={route(profile, 'bindings', {
                    ...Object.fromEntries(params),
                    target: row.original.apiName,
                    panel: state(row.original) === 'unbound' ? 'mapping' : 'checks',
                  })}
                >
                  {next(row.original)}
                </a>
              ),
            },
          ]}
          empty={
            targets.length ? (
              <State
                title={text.emptyFilter}
                action={
                  <Button
                    onClick={() =>
                      update({ q: undefined, state: undefined, kind: undefined, group: undefined, page: undefined })
                    }
                  >
                    {text.clear}
                  </Button>
                }
              />
            ) : (
              <State
                title={text.noTargets}
                description={text.noTargetsNext}
                action={<a href={route(profile, 'catalog', { new: 'objectType' })}>{text.create}</a>}
              />
            )
          }
        />
      </div>
    </>
  );
}
