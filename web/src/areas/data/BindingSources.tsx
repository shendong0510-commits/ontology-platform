import { Button, HTMLSelect, InputGroup } from '@blueprintjs/core';
import type { Asset } from '@/lib/model/bindingTypes';
import { resourceLabel } from '@/lib/text/displayLabels';
import { objectProperties, type Binding, type ColumnSource, type Resource } from '@/lib/model/types';
import { columnSourceText as text } from '@/lib/text/uiText';
import { compatible, syncObjectKeys, typeLabel } from './bindingModel';
import { BindingSourceState } from './BindingSourceState';

export function ColumnSources({
  value,
  target,
  assets,
  readonly,
  onChange,
}: {
  value: Binding;
  target: Resource;
  assets: Asset[];
  readonly: boolean;
  onChange: (value: Binding) => void;
}) {
  const sources = value.columnSources ?? [];
  const sharedKey = value.sourceMode === 'sharedPrimaryKey' || !sources.length;
  const keyType = target.properties?.find(prop => prop.apiName === target.primaryKey)?.dataType;
  const properties = objectProperties(target).filter(prop => !prop.derived && prop.apiName !== target.primaryKey);
  const candidates = assets.filter(asset => asset.assetId !== value.assetId);
  const available = candidates.filter(item => !sources.some(source => source.assetId === item.assetId));
  const change = (next: ColumnSource[]) =>
    onChange(
      syncObjectKeys(
        {
          ...value,
          ...(sharedKey ? { sourceMode: 'sharedPrimaryKey' as const } : {}),
          columnSources: next,
        },
        target,
      ),
    );
  const set = (index: number, patch: Partial<ColumnSource>) =>
    change(sources.map((source, i) => (i === index ? { ...source, ...patch } : source)));
  const remove = (index: number) => change(sources.filter((_, i) => i !== index));
  function add() {
    const asset = available[0];
    if (!asset) return;
    change([
      ...sources,
      {
        assetId: asset.assetId,
        expectedSchemaVersion: asset.schemaVersion,
        keyColumn: '',
        propertyMappings: {},
        ...(sharedKey
          ? {}
          : {
              priority: Math.max(0, ...sources.map(source => source.priority ?? 0)) + 10,
              missingRow: 'skip',
              nullValue: 'fallback',
            }),
      },
    ]);
  }
  return (
    <section className="column-sources" aria-labelledby="column-sources-title">
      <header>
        <h3 id="column-sources-title">{sharedKey ? text.sharedTitle : text.title}</h3>
        <span className="muted">{sharedKey ? text.sharedNote : text.note}</span>
        <Button small icon="add" disabled={readonly || !value.assetId || !available.length} onClick={add}>
          {sharedKey ? text.sharedAdd : text.add}
        </Button>
      </header>
      {sources.map((source, index) => {
        const asset = assets.find(item => item.assetId === source.assetId);
        const columns = asset?.columns ?? [];
        const mapped = Object.keys(source.propertyMappings).length;
        return (
          <article key={index} className="column-source" aria-label={text.sourceLabel(index + 2)}>
            <div className="column-source-head">
              <label>
                {text.asset}
                <HTMLSelect
                  aria-label={text.asset}
                  value={source.assetId}
                  disabled={readonly}
                  onChange={event => {
                    const next = assets.find(item => item.assetId === event.target.value);
                    set(index, {
                      assetId: event.target.value,
                      expectedSchemaVersion: next?.schemaVersion ?? 1,
                      keyColumn: '',
                      propertyMappings: {},
                    });
                  }}
                  options={candidates.map(item => ({
                    value: item.assetId,
                    label: `${item.displayName} · ${item.assetId}`,
                    disabled: item.assetId !== source.assetId && !available.includes(item),
                  }))}
                />
              </label>
              <label>
                {text.keyColumn}
                <HTMLSelect
                  aria-label={text.keyColumn}
                  value={source.keyColumn}
                  disabled={readonly}
                  onChange={event => set(index, { keyColumn: event.target.value })}
                  options={[
                    { value: '', label: text.chooseColumn },
                    ...columns.filter(col => typeLabel(col.dataType) === typeLabel(keyType)).map(col => col.name),
                  ]}
                />
              </label>
              {!sharedKey && (
                <>
                  <label>
                    {text.priority}
                    <InputGroup
                      type="number"
                      min={1}
                      value={String(source.priority)}
                      disabled={readonly}
                      onChange={event =>
                        set(index, { priority: Math.max(1, Math.floor(Number(event.target.value) || 1)) })
                      }
                    />
                  </label>
                  <label>
                    {text.missingRow}
                    <HTMLSelect
                      value={source.missingRow}
                      disabled={readonly}
                      onChange={event => set(index, { missingRow: event.target.value as ColumnSource['missingRow'] })}
                      options={[
                        { value: 'skip', label: text.skip },
                        { value: 'error', label: text.require },
                      ]}
                    />
                  </label>
                  <label>
                    {text.nullValue}
                    <HTMLSelect
                      value={source.nullValue}
                      disabled={readonly}
                      onChange={event => set(index, { nullValue: event.target.value as ColumnSource['nullValue'] })}
                      options={[
                        { value: 'fallback', label: text.fallback },
                        { value: 'keep', label: text.keep },
                      ]}
                    />
                  </label>
                </>
              )}
              <Button
                variant="minimal"
                icon="trash"
                disabled={readonly}
                aria-label={text.remove(index + 2)}
                onClick={() => remove(index)}
              />
            </div>
            {asset && (
              <BindingSourceState
                asset={asset}
                binding={{ ...value, expectedSchemaVersion: source.expectedSchemaVersion }}
                canAccept={!readonly}
                accept={() => set(index, { expectedSchemaVersion: asset.schemaVersion })}
              />
            )}
            <details open={!readonly || !mapped}>
              <summary>{text.mappings(mapped)}</summary>
              <table className="mapping-table">
                <thead>
                  <tr>
                    <th>{text.property}</th>
                    <th>{text.column}</th>
                    {!sharedKey && <th>{text.primaryColumn}</th>}
                  </tr>
                </thead>
                <tbody>
                  {properties.map(prop => (
                    <tr key={prop.rid}>
                      <td>
                        {resourceLabel(prop)} <code>{prop.apiName}</code>
                      </td>
                      <td>
                        <HTMLSelect
                          aria-label={`${prop.apiName} ${text.column}`}
                          value={source.propertyMappings[prop.apiName] ?? ''}
                          disabled={
                            readonly ||
                            (sharedKey &&
                              !source.propertyMappings[prop.apiName] &&
                              (!!value.propertyMappings?.[prop.apiName] ||
                                sources.some((s, i) => i !== index && !!s.propertyMappings[prop.apiName])))
                          }
                          onChange={event =>
                            set(index, {
                              propertyMappings: event.target.value
                                ? { ...source.propertyMappings, [prop.apiName]: event.target.value }
                                : Object.fromEntries(
                                    Object.entries(source.propertyMappings).filter(([key]) => key !== prop.apiName),
                                  ),
                            })
                          }
                          options={[
                            { value: '', label: text.notProvided },
                            ...columns.filter(col => compatible(col.dataType, prop.dataType)).map(col => col.name),
                          ]}
                        />
                      </td>
                      {!sharedKey && (
                        <td>
                          {value.propertyMappings?.[prop.apiName] ? (
                            <code>{value.propertyMappings[prop.apiName]}</code>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          </article>
        );
      })}
    </section>
  );
}
