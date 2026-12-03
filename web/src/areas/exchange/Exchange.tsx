import { Button, Callout, HTMLSelect } from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import { prefix, request, useLoad } from '@/lib/api/api';
import { CopyValue, ErrorView, Heading, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { artifactName, downloadBlob } from '@/lib/state/downloads';
import { YamlImport } from './YamlImport';
import { navigate, route, updateParams } from '@/lib/state/router';
import { copy, exchangeText as text, ui } from '@/lib/text/uiText';
import '@/areas/exchange/exchange.css';

interface Exported {
  yaml: string;
  manifest: {
    ontologyVersion: number;
    resourceHashes: Record<string, string>;
    contractHashes?: Record<string, Record<string, string>>;
  };
  ontologyVersion: number;
}
const importCapabilities = ['models:propose', 'models:validate', 'models:read'];

export function ExchangeActions() {
  const { identity, profile, params } = useWorkspace();
  return (
    <>
      {(['import', 'export'] as const).map(action => {
        const enabled =
          action === 'import'
            ? importCapabilities.every(cap => identity.operations.includes(cap))
            : identity.operations.includes('models:export');
        const reason = action === 'import' ? text.importPermission : text.exportPermission;
        return (
          <span className="exchange-action" key={action}>
            <Button
              icon={action === 'import' ? 'import' : 'export'}
              disabled={!enabled}
              title={enabled ? undefined : reason}
              onClick={() =>
                updateParams(
                  params,
                  { exchange: action, rid: undefined, new: undefined, edit: undefined },
                  profile,
                  'catalog',
                )
              }
            >
              {text[action]}
            </Button>
            {!enabled && <small>{reason}</small>}
          </span>
        );
      })}
    </>
  );
}

export function Exchange() {
  const { profile, identity, params } = useWorkspace();
  const exporting = params.get('exchange') === 'export';
  const allowed = exporting
    ? identity.operations.includes('models:export')
    : importCapabilities.every(cap => identity.operations.includes(cap));
  const back = (
    <Button
      icon="arrow-left"
      variant="minimal"
      onClick={() =>
        navigate(
          route(profile, 'catalog', {
            ...Object.fromEntries(params),
            exchange: undefined,
            importSource: undefined,
            seed: undefined,
            importResource: undefined,
            importQ: undefined,
            importPage: undefined,
            importField: undefined,
          }),
        )
      }
    >
      {text.back}
    </Button>
  );
  return (
    <section className="exchange-workspace">
      <Heading title={exporting ? text.export : text.import} layer={copy.c088} actions={back} />
      {!allowed ? (
        <State
          icon="lock"
          title={ui.noPermission}
          description={exporting ? text.exportPermission : text.importPermission}
        />
      ) : exporting ? (
        <YamlExport />
      ) : (
        <YamlImport key={identity.tokenId} />
      )}
    </section>
  );
}

function YamlExport() {
  const { profile, token, version, notify } = useWorkspace();
  // 可导出任一已合并的本体版本；历史版本连同当时的精确契约一起导出。
  const [chosen, setChosen] = useState<number | null>(null);
  const target = chosen ?? version;
  const loader = useCallback(
    async (signal: AbortSignal) => {
      const result = await request<Exported>(
        prefix(profile) + '/exports' + (target !== version ? `?version=${target}` : ''),
        token,
        'GET',
        undefined,
        signal,
      );
      const bytes = new TextEncoder().encode(result.data.yaml);
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
        .map(n => n.toString(16).padStart(2, '0'))
        .join('');
      return { ...result, hash };
    },
    [profile, token, target, version],
  );
  const load = useLoad('yaml-export:' + version + ':' + target, loader);
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  const { data, hash } = load.data;
  const filename = artifactName(profile, data.ontologyVersion, 'ontology', 'yaml');
  const counts = Object.keys(data.manifest.resourceHashes).reduce<Record<string, number>>((all, rid) => {
    const kind = rid.split('.')[2];
    all[kind] = (all[kind] ?? 0) + 1;
    return all;
  }, {});
  const contractCount = Object.values(data.manifest.contractHashes ?? {}).reduce(
    (sum, releases) => sum + Object.keys(releases).length,
    0,
  );
  return (
    <>
      <p className="muted">{text.exportNote}</p>
      <Callout className="exchange-note">{text.noDraftExport}</Callout>
      <label className="export-version">
        {text.exportVersion}
        <HTMLSelect
          value={String(target)}
          onChange={event => setChosen(Number(event.target.value))}
          options={Array.from({ length: version }, (_, index) => version - index).map(v => ({
            value: String(v),
            label: v === version ? text.currentVersion(v) : `v${v}`,
          }))}
        />
      </label>
      <section className="export-summary">
        <h2>{text.manifest}</h2>
        <dl>
          <dt>{text.version}</dt>
          <dd>
            <code>v{data.ontologyVersion}</code>
            <small>{text.contracts(contractCount)}</small>
          </dd>
          <dt>{text.resourceCounts}</dt>
          <dd>
            {text.count(Object.keys(data.manifest.resourceHashes).length)}
            <small>
              {Object.entries(counts)
                .map(([kind, count]) => `${text.collectionLabels[kind + 's'] ?? kind} ${count}`)
                .join(' · ')}
            </small>
          </dd>
          <dt>{text.fingerprint}</dt>
          <dd>
            <CopyValue value={hash} label={text.fingerprint} />
          </dd>
          <dt>{text.filename}</dt>
          <dd>
            <code>{filename}</code>
          </dd>
        </dl>
        <p className="muted export-boundary">{text.boundary}</p>
        <details>
          <summary>{text.inspectManifest}</summary>
          <pre>{JSON.stringify(data.manifest, null, 2)}</pre>
        </details>
      </section>
      <div className="exchange-footer">
        <Button
          intent="primary"
          icon="download"
          onClick={() => {
            downloadBlob(new Blob([data.yaml], { type: 'application/yaml;charset=utf-8' }), filename);
            notify(text.downloaded);
          }}
        >
          {text.download}
        </Button>
      </div>
    </>
  );
}
