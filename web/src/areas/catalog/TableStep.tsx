import { Button, InputGroup } from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import { ApiError, listAll, prefix, request, useLoad } from '@/lib/api/api';
import type { Asset } from '@/lib/model/bindingTypes';
import { ErrorView, Loading, SelectField, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { assetLabel } from '@/lib/text/displayLabels';
import { readModeLabels } from '@/lib/text/readModelText';
import { route } from '@/lib/state/router';
import type { TableChoice } from './tableToType';
import type { Binding } from '@/lib/model/types';
import { tableStepText as text } from '@/lib/text/uiText';

/** 新建对象类型的第一步：选一张表，每一行成为一个对象，每一列成为一个属性；也可以先不选。 */
export function TableStep({
  choice,
  skipped,
  used,
  onPick,
  onClear,
  onMode,
}: {
  choice?: TableChoice;
  skipped: string[];
  used: (assetId: string) => string | undefined;
  onPick: (asset: Asset) => void;
  onClear: () => void;
  onMode: (mode: Binding['readMode']) => void;
}) {
  const { profile, token } = useWorkspace();
  const loader = useCallback(
    async (signal: AbortSignal) => {
      try {
        return (await listAll<Asset>(prefix(profile) + '/assets', token, signal)).data;
      } catch (caught) {
        if (caught instanceof ApiError && caught.code === 'ASSET_CATALOG_UNINITIALIZED') return [];
        throw caught;
      }
    },
    [profile, token],
  );
  const load = useLoad(`table-step:${profile}:${token}`, loader);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState<ApiError>();
  async function pick(asset: Asset) {
    setBusy(asset.assetId);
    setError(undefined);
    try {
      onPick((await request<Asset>(prefix(profile) + '/assets/' + encodeURIComponent(asset.assetId), token)).data);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.failed, '—'));
    } finally {
      setBusy('');
    }
  }
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  const needle = query.trim().toLowerCase();
  const shown = load.data
    .filter(asset => !needle || (assetLabel(asset) + asset.assetId).toLowerCase().includes(needle))
    .sort(
      (a, b) => Number(!!used(a.assetId)) - Number(!!used(b.assetId)) || assetLabel(a).localeCompare(assetLabel(b)),
    );
  return (
    <div className="table-step">
      <p className="muted">{text.intro}</p>
      <div className="table-step-bar">
        <InputGroup
          leftIcon="search"
          aria-label={text.search}
          placeholder={text.search}
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
        <Button active={!choice} onClick={onClear}>
          {text.none}
        </Button>
      </div>
      {error && <ErrorView error={error} retry={() => setError(undefined)} />}
      {!load.data.length ? (
        <State
          icon="database"
          title={text.empty}
          description={text.emptyNext}
          action={<a href={route(profile, 'bindings', { tab: 'assets' })}>{text.toAssets}</a>}
        />
      ) : (
        <ul className="table-step-list" role="radiogroup" aria-label={text.title}>
          {shown.map(asset => {
            const owner = used(asset.assetId),
              selected = choice?.asset.assetId === asset.assetId;
            return (
              <li key={asset.assetId}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!!busy || asset.availability?.state === 'unavailable'}
                  onClick={() => void pick(asset)}
                >
                  <strong>{assetLabel(asset)}</strong>
                  <span>{text.size(asset.columns?.length ?? asset.columnCount, asset.rowCount)}</span>
                  <small>
                    {asset.availability?.state === 'unavailable'
                      ? asset.availability.message
                      : owner
                        ? text.used(owner)
                        : ''}
                  </small>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {choice && (
        <div className="table-step-picked">
          <span>
            {text.picked(assetLabel(choice.asset), Object.keys(choice.columns).length)}
            {skipped.length > 0 && <em>{text.skipped(skipped.join('、'))}</em>}
          </span>
          <SelectField
            id="table-mode"
            label={text.readMode}
            value={choice.readMode}
            options={(['materialized', 'virtual'] as const).map(value => ({ value, label: readModeLabels[value] }))}
            onChange={value => onMode(value as Binding['readMode'])}
          />
        </div>
      )}
    </div>
  );
}
