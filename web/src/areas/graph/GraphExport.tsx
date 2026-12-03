import { Button, Callout, Checkbox, Dialog, DialogBody, DialogFooter, FormGroup, HTMLSelect } from '@blueprintjs/core';
import { useEffect, useMemo, useState } from 'react';
import type { RelationEdge } from './GraphParts';
import { useWorkspace } from '@/lib/state/context';
import { artifactName, downloadBlob } from '@/lib/state/downloads';
import {
  currentScene,
  expandedScene,
  exportPalette,
  graphSvg,
  rasterizeSvg,
  type ExportNode,
  type ExportPalette,
  type ExportScope,
} from './graphExportModel';
import type { GraphSnapshot, LayoutPorts, Positions } from './graphModel';
import { updateParams } from '@/lib/state/router';
import { exchangeText as text, ui } from '@/lib/text/uiText';
import '@/areas/exchange/exchange.css';

import { resourceLabel } from '@/lib/text/displayLabels';

export function GraphExport({
  graph,
  visibleGraph,
  nodes,
  edges,
  positions,
  edgePorts,
  touched,
}: {
  graph: GraphSnapshot;
  visibleGraph: GraphSnapshot;
  nodes: ExportNode[];
  edges: RelationEdge[];
  positions: Positions;
  edgePorts: LayoutPorts;
  touched: Set<string>;
}) {
  const { profile, version, params, notify } = useWorkspace();
  const open = params.get('graphExport') === '1';
  const scope: ExportScope = ['expanded', 'groups'].includes(params.get('exportScope') ?? '')
    ? (params.get('exportScope') as ExportScope)
    : 'current';
  const format = params.get('exportFormat') === 'png' ? 'png' : 'svg';
  const groups = params.get('exportGroups') ?? '';
  const selected = useMemo(() => new Set(groups.split(',').filter(Boolean)), [groups]);
  const [palette, setPalette] = useState<ExportPalette>();
  const [observed, setObserved] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      setPalette(exportPalette());
      setObserved(new Date().toISOString());
      setError('');
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const scene = useMemo(
    () =>
      !open
        ? undefined
        : scope === 'current'
          ? currentScene(nodes, edges, visibleGraph, touched)
          : expandedScene(graph, positions, touched, scope === 'groups' ? selected : undefined, edgePorts),
    [open, scope, nodes, edges, graph, visibleGraph, positions, edgePorts, touched, selected],
  );
  const artifact = useMemo(
    () => (scene && palette ? graphSvg(scene, palette, profile, version, observed) : undefined),
    [scene, palette, profile, version, observed],
  );
  const update = (patch: Record<string, string | undefined>) => updateParams(params, patch, profile, 'graph');
  const close = () => {
    if (!busy) update({ graphExport: undefined });
  };
  const download = async () => {
    if (!artifact) return;
    setBusy(true);
    setError('');
    try {
      const blob =
        format === 'png'
          ? await rasterizeSvg(artifact.svg, artifact.width, artifact.height)
          : new Blob([artifact.svg], { type: 'image/svg+xml;charset=utf-8' });
      downloadBlob(blob, artifactName(profile, version, 'type-graph-' + scope, format));
      notify(text.downloaded);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : text.graphFailed);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button small variant="minimal" icon="export" onClick={() => update({ graphExport: '1' })}>
        {text.graphExport}
      </Button>
      {open && (
        <Dialog
          isOpen
          className="graph-export-dialog"
          title={text.graphExport}
          onClose={close}
          canEscapeKeyClose={!busy}
          canOutsideClickClose={false}
        >
          <DialogBody>
            <div className="graph-export-controls">
              <FormGroup label={text.graphScope} labelFor="graph-export-scope">
                <HTMLSelect
                  id="graph-export-scope"
                  value={scope}
                  disabled={busy}
                  onChange={event => update({ exportScope: event.target.value })}
                  options={[
                    { value: 'current', label: text.graphCurrent },
                    { value: 'expanded', label: text.graphAll },
                    { value: 'groups', label: text.graphGroups },
                  ]}
                />
              </FormGroup>
              <FormGroup label={text.graphFormat} labelFor="graph-export-format">
                <HTMLSelect
                  id="graph-export-format"
                  value={format}
                  disabled={busy}
                  onChange={event => update({ exportFormat: event.target.value })}
                  options={['svg', 'png'].map(value => ({ value, label: value.toUpperCase() }))}
                />
              </FormGroup>
            </div>
            <p className="muted">{text.graphNote}</p>
            {scope === 'groups' && (
              <div className="graph-export-groups">
                {graph.groups.map(group => (
                  <Checkbox
                    key={group.rid}
                    checked={selected.has(group.apiName)}
                    disabled={busy}
                    onChange={event => {
                      const next = new Set(selected);
                      if (event.currentTarget.checked) next.add(group.apiName);
                      else next.delete(group.apiName);
                      update({ exportGroups: [...next].sort().join(',') });
                    }}
                  >
                    {resourceLabel(group)}
                  </Checkbox>
                ))}
              </div>
            )}
            {!scene?.nodes.length ? (
              <Callout>{scope === 'groups' && !selected.size ? text.graphChoose : text.graphEmpty}</Callout>
            ) : (
              <>
                <div className="graph-export-metadata" aria-label={text.graphPreview}>
                  <span>{text.graphCounts(scene.nodes.length, scene.edges.length)}</span>
                  <span>{text.graphSource(scene.typeCount, scene.linkCount)}</span>
                  {artifact && <span>{text.graphSize(artifact.width, artifact.height)}</span>}
                </div>
                {artifact && (
                  <img
                    className="graph-export-preview"
                    src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(artifact.svg)}
                    width={artifact?.width}
                    height={artifact?.height}
                    alt={text.graphPreview}
                  />
                )}
              </>
            )}
            <small className="muted">{text.graphLocal}</small>
            {error && (
              <Callout intent="danger" role="alert">
                {error}
              </Callout>
            )}
          </DialogBody>
          <DialogFooter
            actions={
              <>
                <Button onClick={close} disabled={busy}>
                  {ui.cancel}
                </Button>
                <Button
                  intent="primary"
                  icon="download"
                  disabled={!scene?.nodes.length || !artifact}
                  loading={busy}
                  onClick={() => void download()}
                >
                  {text.graphDownload}
                </Button>
              </>
            }
          />
        </Dialog>
      )}
    </>
  );
}
