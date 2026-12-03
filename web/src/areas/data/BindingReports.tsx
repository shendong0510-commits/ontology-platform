import { Button, Tag } from '@blueprintjs/core';
import { fieldSources, timeLabel, typeLabel } from './bindingModel';
import type { BindingCheck } from '@/lib/model/bindingTypes';
import type { Binding, Resource } from '@/lib/model/types';
import { readModeLabels } from '@/lib/text/readModelText';
import { bindingText as text } from '@/lib/text/uiText';

const repairHints: Record<string, string> = {
  ASSET_REFERENCE_VALID:
    '核对当前来源列；列已删除或改名时，选择实际存在的替代列，再完成修复。来源不可用时先恢复文件或表。',
  MAPPING_TYPE_COMPATIBLE: '选择逻辑类型兼容的来源列，或在来源提供转换后的只读视图。映射不会隐式改写本体属性类型。',
  PRIMARY_KEY_UNIQUE: '来源一行必须对应唯一对象。请修正重复记录；历史表需先明确当前版本或独立行身份。',
  PRIMARY_KEY_NON_NULL: '修正来源的空主键；不能用忽略坏行的方式发布不完整对象。',
  REQUIRED_VALUE_COMPLETE: '修正必需列中的空值，或经本体改动单重新确认属性是否必需。',
  REQUIRED_MAPPING_COMPLETE: '补齐必需属性、主键和标题的列映射，再保存。',
  LINK_REFERENCE_COVERAGE: '核对两端对象和外键／关联列，先修复端点挂接再检查链接。',
  PAIR_UNIQUE: '来源关联表应保持键对唯一，请修正重复关系记录。',
};

export function BindingStatus({ value }: { value: string }) {
  return (
    <Tag
      minimal
      intent={
        ['invalid', 'readModelFailed', 'readModelRefreshFailed', 'readModelSource', 'readModelInterrupted'].includes(
          value,
        )
          ? 'danger'
          : ['stale', 'unavailable', 'readModelStale'].includes(value)
            ? 'warning'
            : value === 'healthy'
              ? 'success'
              : 'none'
      }
    >
      {value === 'unavailable' ? '来源不可读' : (text.states[value] ?? value)}
    </Tag>
  );
}
import { resourceLabel } from '@/lib/text/displayLabels';

export function BindingReport({
  check,
  binding,
  target,
  onLocate,
  compact = false,
  hideHeader = false,
}: {
  check: BindingCheck;
  binding?: Binding;
  target?: Resource;
  onLocate?: (field: string) => void;
  compact?: boolean;
  hideHeader?: boolean;
}) {
  const fields = check.coverage.fields,
    values = check.coverage.values,
    links = check.coverage.links;
  const ratio = (value: number | null) => (value === null ? text.noSamples : `${Math.round(value * 100)}%`);
  const findings = check.state === 'stale' ? (check.currentFindings ?? []) : check.findings;
  const structuralFields = new Set(
    findings
      .filter(
        item =>
          ['ASSET_REFERENCE_VALID', 'MAPPING_TYPE_COMPATIBLE'].includes(item.ruleId) &&
          item.path.startsWith('/propertyMappings/'),
      )
      .map(item => item.path.split('/')[2]),
  );
  const derived = findings.filter(
    item =>
      item.ruleId === 'REQUIRED_VALUE_COMPLETE' &&
      item.path.startsWith('/rows/') &&
      structuralFields.has(item.path.split('/')[3]),
  );
  const errors = findings.filter(item => item.severity === 'Error' && !derived.includes(item));
  const warnings = findings.filter(item => item.severity !== 'Error');
  const coverage = (
    <dl className="binding-coverage">
      <dt>{text.checkedRows}</dt>
      <dd>{check.rowCount ?? '—'}</dd>
      {fields && (
        <>
          <dt>{text.fieldsCoverage}</dt>
          <dd>
            {fields.mapped}/{fields.total}
          </dd>
        </>
      )}
      {values && (
        <>
          <dt>{text.valuesCoverage}</dt>
          <dd>{ratio(values.requiredRatio)}</dd>
          <dt>{text.titleCoverage}</dt>
          <dd>{ratio(values.titleRatio)}</dd>
        </>
      )}
      {links && (
        <>
          <dt>{text.linksCoverage}</dt>
          <dd>
            {links.matched}/{links.nonNullKeys} · {ratio(links.ratio)}
          </dd>
        </>
      )}
      <dt>{text.checkedAt}</dt>
      <dd>{timeLabel(check.checkedAt)}</dd>
    </dl>
  );
  return (
    <section className={`binding-report${compact ? ' is-compact' : ''}`} aria-label={text.reportTitle}>
      {!hideHeader && (
        <div className="panel-heading">
          <h2>{target ? resourceLabel(target) : binding ? resourceLabel(binding) : text.reportTitle}</h2>
          <BindingStatus value={check.state} />
        </div>
      )}
      {check.state === 'stale' ? (
        <p className="binding-check-caption">
          当前问题来自本次观察{check.observedAt && <>（{timeLabel(check.observedAt)}）</>}。修复后重新检查。
        </p>
      ) : (
        coverage
      )}
      <div className="binding-findings">
        <h3 className={errors.length ? 'danger-text' : 'muted'}>
          {errors.length
            ? `${text.reportError} · ${errors.length}`
            : check.state === 'stale'
              ? text.noCurrentCheck
              : text.noBlock}
        </h3>
        {errors.map((item, index) => {
          const pieces = item.path.split('/');
          const field =
            pieces[1] === 'propertyMappings'
              ? pieces[2]
              : pieces[1] === 'rows'
                ? (pieces[3] ??
                  (binding?.bindingKind === 'object'
                    ? binding.primaryKey?.property
                    : binding?.mode === 'foreignKey'
                      ? 'foreignKey'
                      : 'sourceColumn'))
                : pieces[1];
          const column =
            binding?.propertyMappings?.[field] ??
            (['primaryKey', 'rows'].includes(field)
              ? binding?.primaryKey?.column
              : field === 'title'
                ? binding?.title?.column
                : undefined);
          return (
            <div className="binding-finding" key={item.path + index}>
              <p>{item.message}</p>
              {repairHints[item.ruleId] && <p className="muted">{repairHints[item.ruleId]}</p>}
              <small>
                <code>{item.ruleId}</code> · <code>{item.path}</code>
                {column && (
                  <>
                    {' '}
                    · {text.column} <code>{column}</code>
                  </>
                )}
              </small>
              {onLocate && (
                <Button small variant="minimal" icon="locate" onClick={() => onLocate(field ?? 'asset')}>
                  {text.focusIssue}
                </Button>
              )}
            </div>
          );
        })}
        {warnings.length > 0 && (
          <details className="binding-warnings">
            <summary>
              {text.reportWarning} · {warnings.length}
            </summary>
            {warnings.map((item, index) => (
              <p key={item.path + index}>
                {item.message} <code>{item.path}</code>
              </p>
            ))}
          </details>
        )}
      </div>
      {!!derived.length && (
        <details className="binding-previous-check">
          <summary>受字段问题影响的行证据 · {derived.length}</summary>
          <p>先修复上述字段映射；这些行的值尚不能按目标属性解释。</p>
          {derived.map((item, index) => (
            <p key={index}>
              {item.message} <code>{item.path}</code>
            </p>
          ))}
        </details>
      )}
      {check.state === 'stale' && (
        <details className="binding-previous-check">
          <summary>上次检查 · {timeLabel(check.checkedAt)}</summary>
          {coverage}
        </details>
      )}
      {!compact && (
        <details className="binding-evidence">
          <summary>{text.details}</summary>
          <code>{check.dependencyFingerprint}</code>
          <span>
            {text.observation}：{check.asOf ?? '—'}
          </span>
          {Object.entries(check.dependencies.assets).map(([name, asset]) => (
            <span key={name}>
              <code>{name}</code> · schema {asset?.schemaVersion ?? '—'} / data {asset?.dataVersion ?? '—'}
            </span>
          ))}
        </details>
      )}
    </section>
  );
}

export function BindingDifference({
  before,
  after,
  resources,
}: {
  before?: Binding;
  after?: Binding;
  resources: Resource[];
}) {
  const target = resources.find(
    doc => doc.apiName === (after?.target ?? before?.target) && ['objectType', 'linkType'].includes(doc.kind),
  );
  const object = (after ?? before)?.bindingKind === 'object';
  const mapped = (b?: Binding) =>
    [b?.propertyMappings, ...(b?.columnSources ?? []).map(s => s.propertyMappings)].flatMap(m => Object.keys(m ?? {}));
  const origin = (b: Binding | undefined, name: string) =>
    fieldSources(b, name)
      .map(s => `${s.assetId}.${s.column}`)
      .join(', ') || undefined;
  const rows = object
    ? [...new Set([...mapped(before), ...mapped(after)])].map(name => ({
        key: name,
        label: target?.properties?.find(prop => prop.apiName === name)?.displayName ?? name,
        type: typeLabel(target?.properties?.find(prop => prop.apiName === name)?.dataType),
        before: origin(before, name),
        after: origin(after, name),
      }))
    : [
        {
          key: 'mode',
          label: text.mode,
          before: before?.mode === 'foreignKey' ? text.foreign : before?.mode ? text.association : undefined,
          after: after?.mode === 'foreignKey' ? text.foreign : after?.mode ? text.association : undefined,
        },
        {
          key: 'foreignKey',
          label: text.foreignProperty,
          before: before?.foreignKey ? `${before.foreignKey.objectType}.${before.foreignKey.property}` : undefined,
          after: after?.foreignKey ? `${after.foreignKey.objectType}.${after.foreignKey.property}` : undefined,
        },
        { key: 'sourceColumn', label: text.sourceKey, before: before?.sourceColumn, after: after?.sourceColumn },
        { key: 'targetColumn', label: text.targetKey, before: before?.targetColumn, after: after?.targetColumn },
      ].filter(row => row.before || row.after);
  return (
    <div className="binding-difference">
      <table className="diff-table" aria-label={text.mapping}>
        <thead>
          <tr>
            <th>{text.property}</th>
            <th>{text.before}</th>
            <th aria-hidden="true">→</th>
            <th>{text.after}</th>
          </tr>
        </thead>
        <tbody>
          {[
            { key: 'assetId', label: text.source, before: before?.assetId, after: after?.assetId },
            {
              key: 'expectedSchemaVersion',
              label: text.schema,
              before: before?.expectedSchemaVersion,
              after: after?.expectedSchemaVersion,
            },
            {
              key: 'readMode',
              label: '读取方式',
              before: before && readModeLabels[before.readMode],
              after: after && readModeLabels[after.readMode],
            },
            {
              key: 'enabled',
              label: text.enableSetting,
              before: before ? (before.enabled ? text.enabled : text.states.disabled) : undefined,
              after: after ? (after.enabled ? text.enabled : text.states.disabled) : undefined,
            },
            ...rows,
          ].map(row => (
            <tr key={row.key}>
              <th>
                {row.label}
                <small>{row.key}</small>
              </th>
              <td className="before-value">
                <code>{row.before ?? '—'}</code>
              </td>
              <td aria-hidden="true">→</td>
              <td className="after-value">
                <code>{row.after ?? '—'}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
