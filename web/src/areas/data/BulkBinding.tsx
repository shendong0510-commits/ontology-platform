import { Button, Checkbox, Dialog, DialogBody, DialogFooter } from '@blueprintjs/core';
import { useMemo, useState } from 'react';
import { ApiError } from '@/lib/api/api';
import type { Asset } from '@/lib/model/bindingTypes';
import { bulkRows, schemas } from './bulkBindingModel';
import { ErrorView, SelectField, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { assetLabel, resourceLabel } from '@/lib/text/displayLabels';
import { readModeLabels } from '@/lib/text/readModelText';
import { TypeMark } from '@/kit/TypeMark';
import { typeColor } from '@/lib/model/typeColor';
import type { Binding, Resource } from '@/lib/model/types';
import { bulkText as text, ui } from '@/lib/text/uiText';

/** 一次给多个类型和关系配好挂接。按名称对应，逐行核对后加入未保存的改动。 */
export function BulkBinding({
  targets,
  all,
  assets,
  bindings,
  baseline,
  onClose,
  onDone,
}: {
  targets: Resource[];
  all: Resource[];
  assets: Asset[];
  bindings: Binding[];
  baseline: { version: number; revision?: number; csId?: string };
  onClose: () => void;
  onDone: (csId: string) => void;
}) {
  const { stageBindings, notify } = useWorkspace();
  const layers = useMemo(() => schemas(assets, targets), [assets, targets]);
  const [schema, setSchema] = useState(layers[0]?.name ?? '');
  const [readMode, setReadMode] = useState<Binding['readMode']>('materialized');
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  // 每次打开只生成一次挂接标识，换层或换方式才重算，勾选时保持不变。
  const rows = useMemo(
    () => bulkRows({ targets, all, assets, bindings, schema, readMode, text, label: resourceLabel }),
    [targets, all, assets, bindings, schema, readMode],
  );
  // 取消勾选一个对象类型，依赖它的关系也不能挂。
  const dropped = (doc: Resource): boolean =>
    skipped.has(doc.rid) ||
    (doc.kind === 'linkType' &&
      rows.some(
        row =>
          row.target.kind === 'objectType' &&
          [doc.source, doc.target].includes(row.target.apiName) &&
          skipped.has(row.target.rid),
      ));
  const chosen = rows.filter(row => row.binding && !row.issue && !dropped(row.target));
  const usable = rows.filter(row => row.binding && !row.issue).length;
  async function confirm() {
    setBusy(true);
    setError(undefined);
    try {
      const change = await stageBindings(
        chosen.map(row => row.binding!),
        baseline,
      );
      notify(text.done(chosen.length));
      onDone(change.id);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.failed, '—'));
    } finally {
      setBusy(false);
    }
  }
  const group = (kind: string, title: string) => {
    const items = rows.filter(row => row.target.kind === kind);
    return (
      items.length > 0 && (
        <section className="bulk-group">
          <h3>
            {title}
            <span>
              {items.filter(row => row.binding && !row.issue).length} / {items.length}
            </span>
          </h3>
          <ul>
            {items.map(row => {
              const ok = !!row.binding && !row.issue;
              return (
                <li key={row.target.rid} className={ok ? undefined : 'is-blocked'}>
                  <Checkbox
                    checked={ok && !dropped(row.target)}
                    disabled={!ok || busy || (dropped(row.target) && !skipped.has(row.target.rid))}
                    aria-label={resourceLabel(row.target)}
                    onChange={event => {
                      const checked = event.currentTarget.checked;
                      setSkipped(previous => {
                        const next = new Set(previous);
                        if (checked) next.delete(row.target.rid);
                        else next.add(row.target.rid);
                        return next;
                      });
                    }}
                  />
                  <TypeMark
                    kind={kind}
                    icon={row.target.icon}
                    color={kind === 'objectType' ? typeColor(row.target.apiName, all) : undefined}
                  />
                  <strong>{resourceLabel(row.target)}</strong>
                  <code>{row.target.apiName}</code>
                  <span className="bulk-source">
                    {row.asset ? assetLabel(row.asset) : row.foreignKey ? text.foreignKey(row.foreignKey) : ''}
                  </span>
                  <span className="bulk-result">
                    {row.issue ?? (kind === 'objectType' ? text.columns(row.matched, row.total) : text.ready)}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )
    );
  };
  return (
    <Dialog
      isOpen
      className="bulk-dialog"
      title={text.title}
      onClose={() => {
        if (!busy) onClose();
      }}
      canOutsideClickClose={false}
    >
      <DialogBody>
        {!rows.length ? (
          <State icon="tick-circle" title={text.nothing} />
        ) : (
          <>
            <div className="bulk-options">
              <SelectField
                id="bulk-schema"
                label={text.schema}
                value={schema}
                options={layers.map(item => ({ value: item.name, label: text.schemaOption(item.name, item.hits) }))}
                onChange={setSchema}
              />
              <SelectField
                id="bulk-mode"
                label={text.readMode}
                value={readMode}
                options={(['materialized', 'virtual'] as const).map(value => ({ value, label: readModeLabels[value] }))}
                onChange={value => setReadMode(value as Binding['readMode'])}
              />
            </div>
            <div className="bulk-list">
              {group('objectType', text.objects)}
              {group('linkType', text.links)}
            </div>
            {usable < rows.length && <small className="muted">{text.blocked(rows.length - usable)}</small>}
          </>
        )}
        {error && <ErrorView error={error} retry={() => void confirm()} />}
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button disabled={busy} onClick={onClose}>
              {ui.cancel}
            </Button>
            <Button intent="primary" loading={busy} disabled={!chosen.length} onClick={() => void confirm()}>
              {text.confirm(chosen.length)}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
