import { Button, ButtonGroup } from '@blueprintjs/core';
import { SelectField } from '@/kit/components';
import { resourceLabel } from '@/lib/text/displayLabels';
import { defaultBacking, legsTo, middleTypes } from './objectBacking';
import type { Resource } from '@/lib/model/types';
import { backingText as text } from '@/lib/text/uiText';

/** 多对多的两种存法：关联表只存两端主键；中间对象让关系自己也能有属性。 */
export function ObjectBackingFields({
  value,
  others,
  issue,
  onChange,
}: {
  value: Resource;
  others: Resource[];
  issue?: string;
  onChange: (backing: Resource['objectBacking']) => void;
}) {
  const backing = value.objectBacking;
  const middles = middleTypes(others, value.source, value.target);
  const legOptions = (end?: string) =>
    legsTo(others, backing?.objectType ?? '', end).map(link => ({ value: link.apiName, label: resourceLabel(link) }));
  const name = (apiName?: string) => {
    const type = others.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
    return type ? resourceLabel(type) : (apiName ?? '');
  };
  return (
    <div className="rel-backing" data-field="objectBacking" tabIndex={-1}>
      <div className="rel-many-end">
        <span>{text.storage}</span>
        <ButtonGroup>
          <Button small active={!backing} onClick={() => onChange(undefined)}>
            {text.table}
          </Button>
          <Button
            small
            active={!!backing}
            onClick={() => {
              if (!backing)
                onChange(
                  middles[0]
                    ? defaultBacking(others, middles[0].apiName, value.source, value.target)
                    : { objectType: '', sourceLink: '', targetLink: '' },
                );
            }}
          >
            {text.object}
          </Button>
        </ButtonGroup>
      </div>
      {backing &&
        (middles.length === 0 ? (
          <p className="rel-backing-hint">{text.none(name(value.source), name(value.target))}</p>
        ) : (
          <div className="form-trio">
            <SelectField
              id="backing-type"
              label={text.middle}
              value={backing.objectType}
              options={[
                { value: '', label: text.choose },
                ...middles.map(type => ({ value: type.apiName, label: resourceLabel(type) })),
              ]}
              onChange={middle => onChange(defaultBacking(others, middle, value.source, value.target))}
            />
            <SelectField
              id="backing-source"
              label={text.leg(name(value.source))}
              value={backing.sourceLink}
              options={[{ value: '', label: text.choose }, ...legOptions(value.source)]}
              onChange={sourceLink => onChange({ ...backing, sourceLink })}
            />
            <SelectField
              id="backing-target"
              label={text.leg(name(value.target))}
              value={backing.targetLink}
              options={[{ value: '', label: text.choose }, ...legOptions(value.target)]}
              onChange={targetLink => onChange({ ...backing, targetLink })}
            />
          </div>
        ))}
      {issue && (
        <p className="field-error" role="alert">
          {issue}
        </p>
      )}
    </div>
  );
}
