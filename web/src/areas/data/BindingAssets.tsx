import { AssetUploadButton, DeleteUploadedAsset } from './AssetUpload';
import { Button, Callout, InputGroup, Tab, Tabs, Tag } from '@blueprintjs/core';
import type { ColumnDef } from '@tanstack/react-table';
import { useCallback } from 'react';
import { prefix, request, useLoad } from '@/lib/api/api';
import { createExplorerReader } from '@/lib/api/explorerApi';
import { createCandidateReader, type CandidateIdentity } from '@/lib/api/candidateReader';
import { CopyValue, ErrorView, Loading, State, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { assetLabel, resourceLabel } from '@/lib/text/displayLabels';
import { route, updateParams } from '@/lib/state/router';

import { timeLabel, typeLabel, usesAsset } from './bindingModel';
import { BindingStatus } from './BindingReports';
import type { Asset, AssetPreview } from '@/lib/model/bindingTypes';
import type { Binding, Resource } from '@/lib/model/types';
import { AssetSemantics } from './AssetSemantics';
import { bindingText as text, warehouseText as warehouse, assetImportText } from '@/lib/text/uiText';

export function AssetNotice({ asset }: { asset: Asset }) {
  const observedAt = asset.observedAt ?? asset.asOf ?? asset.updatedAt;
  return (
    <div className="binding-asset-meta">
      <span>
        {asset.availability?.state === 'unavailable' ? '状态检查时点' : text.observation} ·{' '}
        {observedAt ? (
          <time dateTime={observedAt} title={observedAt}>
            {timeLabel(observedAt)}
          </time>
        ) : (
          '—'
        )}
      </span>
      <span>
        {asset.availability?.state === 'unavailable' ? '目录记录的结构版本' : '结构版本'}{' '}
        <code>{asset.schemaVersion}</code>
        {asset.dataVersion != null && (
          <>
            {' '}
            · 数据版本 <code>{asset.dataVersion}</code>
          </>
        )}
      </span>
    </div>
  );
}
export function NoAssets() {
  const { profile } = useWorkspace();
  return (
    <>
      <State title={text.noAssets} description={text.noAssetsNext} icon="folder-open" />
      <a href={route(profile, 'bindings', { tab: 'sources' })}>{warehouse.sources} →</a>
    </>
  );
}
export function BindingAssets({
  assets,
  bindings,
  resources,
  canEditSemantics,
  onAssetSaved,
  onCatalogChange,
}: {
  assets: Asset[];
  bindings: Binding[];
  resources: Resource[];
  canEditSemantics: boolean;
  onAssetSaved: (asset: Asset) => void;
  onCatalogChange?: () => void;
}) {
  const { profile, params, diagnostics } = useWorkspace();
  const query = params.get('assetQ') ?? '';
  const sourceFilter = params.get('sourceFilter');
  const selected = assets.find(asset => asset.assetId === params.get('asset'));
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'bindings');
  const matching = assets.filter(asset => !sourceFilter || asset.sourceId === sourceFilter);
  const items = matching.filter(asset => {
    const names = [asset.assetId, asset.displayName, assetLabel(asset), asset.locator?.schema, asset.locator?.table];
    return names.some(name => name?.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  });
  const activeTab = params.get('assetTab') ?? (selected?.sourceId ? 'semantics' : 'columns');
  if (selected)
    return (
      <>
        <div className="breadcrumb">
          <a
            href={route(profile, 'bindings', {
              ...Object.fromEntries(params),
              asset: undefined,
              assetTab: undefined,
              columnQ: undefined,
              columnPage: undefined,
              samplePage: undefined,
            })}
          >
            {text.assets}
          </a>
          <span>/</span>
          <CopyValue label={text.assets} value={selected.assetId} />
        </div>
        <h2 className="binding-asset-name" title={assetLabel(selected)}>
          {assetLabel(selected)}
        </h2>
        {selected.sourceKind === 'uploadedFile' && (
          <div className="asset-upload-actions">
            <AssetUploadButton
              initialAssetId={selected.assetId}
              label={assetImportText.reuploadButton}
              onDone={() => onCatalogChange?.()}
            />
            <DeleteUploadedAsset
              assetId={selected.assetId}
              usedBy={bindings.filter(binding => usesAsset(binding, selected.assetId, bindings)).length}
              onDeleted={() => {
                update({ asset: undefined, assetTab: undefined });
                onCatalogChange?.();
              }}
            />
          </div>
        )}
        <AssetNotice asset={selected} />
        {selected.availability?.state === 'unavailable' && (
          <Callout className="warehouse-unavailable" intent="warning" title={warehouse.assetUnavailable}>
            {selected.availability.message}
            <p>以下列信息来自目录记录。恢复来源后，请刷新目录再核对实际结构。</p>
          </Callout>
        )}
        <Tabs
          id="asset-detail-tabs"
          selectedTabId={activeTab}
          onChange={id => update({ assetTab: String(id), samplePage: undefined })}
        >
          <Tab id="columns" title={text.columns} />
          <Tab id="semantics" title={warehouse.semantics} />
          <Tab id="samples" title={text.samples} />
          <Tab id="consumers" title={text.consumers} />
        </Tabs>
        {activeTab === 'semantics' ? (
          <AssetSemantics key={selected.assetId} asset={selected} canWrite={canEditSemantics} onSaved={onAssetSaved} />
        ) : activeTab === 'samples' ? (
          <SampleTable asset={selected} />
        ) : activeTab === 'consumers' ? (
          <Table
            label={text.related}
            data={bindings.filter(binding => usesAsset(binding, selected.assetId, bindings))}
            columns={[
              {
                accessorKey: 'displayName',
                header: text.target,
                cell: ({ row }) => {
                  const target = resources.find(doc => doc.apiName === row.original.target);
                  return (
                    <a href={route(profile, 'bindings', { target: row.original.target })}>
                      {target ? resourceLabel(target) : row.original.target}
                    </a>
                  );
                },
              },
              { accessorKey: 'target', header: 'API 名', cell: info => <code>{String(info.getValue())}</code> },
              {
                id: 'state',
                header: text.status,
                cell: ({ row }) => (
                  <BindingStatus
                    value={diagnostics?.types.find(doc => doc.apiName === row.original.target)?.state ?? 'unknown'}
                  />
                ),
              },
            ]}
            empty={<State title={text.noConsumers} />}
          />
        ) : (
          <AssetColumns asset={selected} />
        )}
      </>
    );

  const external = matching.some(asset => asset.sourceId);
  const semanticsColumns: ColumnDef<Asset>[] = external
    ? [
        {
          id: 'layer',
          header: warehouse.layer,
          cell: ({ row }) => <Tag minimal>{warehouse.layerLabels[row.original.layer ?? 'unknown']}</Tag>,
        },
        {
          id: 'grain',
          header: warehouse.grain,
          cell: ({ row }) => <span title={row.original.grain}>{row.original.grain || warehouse.unknown}</span>,
        },
        {
          id: 'model',
          header: warehouse.state,
          cell: ({ row }) => warehouse.stateLabels[row.original.stateModel ?? 'unknown'],
        },
      ]
    : [];
  return (
    <>
      <div className="catalog-tools">
        <InputGroup
          aria-label={text.assetSearch}
          placeholder={text.searchPlaceholder}
          leftIcon="search"
          value={query}
          onChange={event => update({ assetQ: event.target.value, assetPage: undefined })}
          rightElement={
            query ? (
              <Button
                small
                variant="minimal"
                icon="cross"
                aria-label={text.clear}
                onClick={() => update({ assetQ: undefined })}
              />
            ) : undefined
          }
        />
        {sourceFilter && (
          <Button small icon="filter-remove" onClick={() => update({ sourceFilter: undefined, assetPage: undefined })}>
            {warehouse.anySource}
          </Button>
        )}
      </div>
      {sourceFilter && (
        <p className="warehouse-filter-note">
          {warehouse.resourcesFrom} ·{' '}
          <a href={route(profile, 'bindings', { ...Object.fromEntries(params), tab: 'sources', source: sourceFilter })}>
            {warehouse.viewSource} →
          </a>
        </p>
      )}
      <div className={external ? 'warehouse-asset-catalog' : undefined}>
        <Table
          label={text.assets}
          data={items}
          page={Number(params.get('assetPage') ?? 0)}
          onPage={page => update({ assetPage: String(page) })}
          columns={[
            {
              accessorKey: 'displayName',
              header: text.source,
              cell: ({ row }) => {
                const label = assetLabel(row.original);
                return (
                  <span className="warehouse-asset-name">
                    <a
                      className="resource-name"
                      title={label}
                      href={route(profile, 'bindings', {
                        ...Object.fromEntries(params),
                        asset: row.original.assetId,
                        assetTab: undefined,
                        samplePage: undefined,
                      })}
                    >
                      {label}
                    </a>
                    {row.original.availability?.state === 'unavailable' && (
                      <Tag minimal intent="warning" title={row.original.availability.message}>
                        {warehouse.assetUnavailable}
                      </Tag>
                    )}
                  </span>
                );
              },
            },
            {
              accessorKey: 'assetId',
              header: 'API 名',
              cell: info => <code title={String(info.getValue())}>{String(info.getValue())}</code>,
            },
            ...semanticsColumns,
            {
              id: 'columns',
              header: text.columns,
              cell: ({ row }) => row.original.columns?.length ?? row.original.columnCount,
            },
            { accessorKey: 'rowCount', header: warehouse.rows, cell: ({ row }) => row.original.rowCount ?? '—' },
            {
              id: 'asOf',
              header: text.observation,
              cell: ({ row }) =>
                timeLabel(row.original.observedAt ?? row.original.asOf ?? row.original.updatedAt ?? undefined),
            },
          ]}
        />
      </div>
    </>
  );
}
function AssetColumns({ asset }: { asset: Asset }) {
  const { params, profile } = useWorkspace();
  const query = params.get('columnQ') ?? '';
  return (
    <>
      <div className="catalog-tools">
        <InputGroup
          aria-label={text.columnSearch}
          placeholder={text.columnSearch + '…'}
          leftIcon="search"
          value={query}
          onChange={event =>
            updateParams(params, { columnQ: event.target.value, columnPage: undefined }, profile, 'bindings')
          }
        />
      </div>
      <Table
        label={text.columns}
        data={(asset.columns ?? []).filter(column => column.name.includes(query))}
        page={Number(params.get('columnPage') ?? 0)}
        onPage={page => updateParams(params, { columnPage: String(page) }, profile, 'bindings')}
        columns={[
          {
            accessorKey: 'name',
            header: text.sourceColumn,
            cell: info => <CopyValue label={text.sourceColumn} value={String(info.getValue())} />,
          },
          {
            id: 'type',
            header: text.sourceType,
            cell: ({ row }) => (
              <code>
                {row.original.dataType ? typeLabel(row.original.dataType) : (row.original.physicalType ?? '—')}
              </code>
            ),
          },
          { accessorKey: 'nullable', header: text.nullable, cell: info => (info.getValue() ? text.yes : text.no) },
        ]}
      />
    </>
  );
}
export function SampleTable({
  asset,
  mapping,
  target,
  candidate,
}: {
  asset: Asset;
  mapping?: Binding;
  target?: Resource;
  candidate?: CandidateIdentity;
}) {
  const { profile, token, params, identity } = useWorkspace();
  const composed = !!mapping?.columnSources?.length && !!target;
  const candidateId = candidate?.changeSetId,
    revision = candidate?.revision;
  const loader = useCallback(
    async (signal: AbortSignal) => {
      if (composed && target) {
        const reader =
          candidateId && revision !== undefined
            ? createCandidateReader(profile, token, identity.operations, { changeSetId: candidateId, revision })
            : createExplorerReader(profile, token, identity.operations);
        const select = (target.properties ?? []).filter(prop => !prop.derived).map(prop => prop.apiName);
        const page = await reader.search(target.apiName, { pageSize: 50, select }, signal);
        return {
          items: page.items.map(item => item.properties),
          names: select,
          total: page.total,
          truncated: !!page.nextCursor,
        };
      }
      const { data } = await request<AssetPreview>(
        prefix(profile) + '/assets/' + encodeURIComponent(asset.assetId) + '/preview',
        token,
        'GET',
        undefined,
        signal,
      );
      return {
        items: data.items,
        names: (data.columns ?? []).map(col => col.name),
        total: data.total,
        truncated: data.truncated,
      };
    },
    [profile, token, asset.assetId, composed, candidateId, revision, identity.operations, target],
  );
  const load = useLoad(
    JSON.stringify([
      asset.assetId,
      asset.schemaVersion,
      asset.dataVersion,
      asset.observedSourceVersion,
      mapping?.version,
      composed,
      candidateId,
      revision,
    ]),
    loader,
  );
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  const preview = load.data;
  const object = !!mapping && !!target;
  const names = object && !composed ? target.properties!.map(prop => prop.apiName) : preview.names;
  const items =
    object && !composed
      ? preview.items.map(row =>
          Object.fromEntries(
            names.map(name => [name, mapping.propertyMappings?.[name] ? row[mapping.propertyMappings[name]] : null]),
          ),
        )
      : preview.items;
  const page = Math.min(Number(params.get('samplePage') ?? 0), Math.max(0, Math.ceil(items.length / 20) - 1));
  return (
    <section className="binding-samples">
      <div className="binding-preview-label">
        <strong>{composed ? '按主键合并的对象' : object ? text.localPreview : text.samples}</strong>
        {object && !composed && <span>{text.localPreviewNote}</span>}
      </div>
      <div className="binding-sample-scroll">
        <table className="sample-table" aria-label={object ? text.preview : text.samples}>
          <thead>
            <tr>
              {names.map(name => (
                <th key={name} title={name}>
                  <code>{name}</code>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.slice(page * 20, (page + 1) * 20).map((row, i) => (
              <tr key={i}>
                {names.map(name => (
                  <td key={name} title={JSON.stringify(row[name])}>
                    {row[name] == null
                      ? '—'
                      : typeof row[name] === 'object'
                        ? JSON.stringify(row[name])
                        : String(row[name])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {items.length === 0 && <State title={text.noRows} description={text.noRowsNext} />}
      <footer className="list-footer">
        <span>
          {items.length} / {preview.total} 行{preview.truncated && ` · ${text.truncated}`}
        </span>
        <div>
          <Button
            small
            disabled={!page}
            onClick={() => updateParams(params, { samplePage: String(page - 1) }, profile, 'bindings', true)}
          >
            {text.previousPage}
          </Button>
          <span>
            {page + 1}/{Math.max(1, Math.ceil(items.length / 20))}
          </span>
          <Button
            small
            disabled={(page + 1) * 20 >= items.length}
            onClick={() => updateParams(params, { samplePage: String(page + 1) }, profile, 'bindings', true)}
          >
            {text.nextPage}
          </Button>
        </div>
      </footer>
    </section>
  );
}
