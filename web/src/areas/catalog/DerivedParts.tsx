import { Icon, Tag } from '@blueprintjs/core';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import type { DerivedValue, ObjectRecord } from '@/lib/api/explorerApi';
import { formatValue } from '@/lib/model/explorerModel';
import { RelationReads } from '@/areas/kinetics/RelationReads';
import { route } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';
import { derivedText as text } from '@/lib/text/uiText';
import '@/areas/catalog/derived.css';

/** 派生属性标记：列头、属性表、类型工作区共用。 */
export function DerivedMark() {
  return (
    <Tag minimal className="derived-mark" title={text.markTitle}>
      <Icon icon="function" size={10} />
      {text.mark}
    </Tag>
  );
}

/** 算不出值时的简短原因；完整说明放在 title 与详情的计算依据里。 */
export function DerivedFailure({ value }: { value?: DerivedValue }) {
  const code = value?.error?.code ?? '';
  // 空集合是函数约定的正常结果（例如没有待处理订单），灰字说明即可，不当作故障。
  if (code === 'FUNCTION_EMPTY_SET')
    return (
      <span className="derived-empty" title={value?.error?.message ?? code}>
        {text.errors[code]}
      </span>
    );
  return (
    <span className="derived-failure" title={value?.error?.message ?? code}>
      <Icon icon="warning-sign" size={11} />
      {text.errors[code] ?? text.noValue}
    </span>
  );
}

/** 对象详情里的计算依据：精确实现、计算时间、实际输入与关系读取明细。 */
export function DerivedEvidence({ object, meta }: { object: ObjectRecord; meta?: Resource }) {
  const { profile, resources } = useWorkspace();
  const order = (meta?.properties ?? []).map(prop => prop.apiName);
  const entries = Object.entries(object.derived ?? {}).sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
  if (!entries.length) return null;
  const propOf = (name: string) => meta?.properties?.find(prop => prop.apiName === name);
  const fnOf = (apiName?: string) =>
    resources?.find(doc => doc.kind === 'functionSignature' && doc.apiName === apiName);
  return (
    <section className="derived-evidence" aria-labelledby="derived-evidence-title">
      <h2 id="derived-evidence-title">
        {text.evidence} <small>{entries.length}</small>
      </h2>
      {entries.map(([name, value]) => {
        const prop = propOf(name);
        const fn = fnOf(value.implementation?.apiName);
        const inputs = Object.entries(value.inputs?.properties ?? {});
        return (
          <article key={name}>
            <header>
              <strong>{prop ? resourceLabel(prop) : name}</strong>
              <code>{name}</code>
              <span className="derived-result">
                {value.status === 'error' ? <DerivedFailure value={value} /> : formatValue(value.value, prop)}
              </span>
            </header>
            {value.implementation && (
              <p className="derived-implementation">
                <Icon icon="function" size={12} />
                {fn ? (
                  <a href={route(profile, 'catalog', { kind: 'functionSignature', rid: fn.rid })}>
                    {resourceLabel(fn)}
                  </a>
                ) : (
                  <span>{value.implementation.apiName}</span>
                )}
                <code>
                  {value.implementation.signatureVersion} / {value.implementation.implementationVersion}
                </code>
                {value.implementation.trustedImplementation && (
                  <code title={value.implementation.trustedImplementation.digest}>
                    {text.trusted} {value.implementation.trustedImplementation.id}
                  </code>
                )}
                {value.computedAt && (
                  <span className="muted">
                    {text.computedAt}{' '}
                    {formatValue(value.computedAt, {
                      apiName: '',
                      displayName: '',
                      description: '',
                      dataType: { base: 'timestamp', array: false },
                      required: false,
                      visibility: 'normal',
                      sharedPropertyType: null,
                      valueType: null,
                    })}
                  </span>
                )}
              </p>
            )}
            {inputs.length > 0 && (
              <p className="derived-inputs">
                {text.inputs}：
                {inputs
                  .map(
                    ([input, raw]) =>
                      `${propOf(input) ? resourceLabel(propOf(input)!) : input} ${formatValue(raw, propOf(input))}`,
                  )
                  .join('，')}
              </p>
            )}
            {value.status === 'error' && value.error?.message && (
              <p className="derived-reason">
                {text.reason}：{value.error.message}
              </p>
            )}
            {value.relationReads && value.relationReads.length > 0 && <RelationReads reads={value.relationReads} />}
          </article>
        );
      })}
    </section>
  );
}
