import { Icon, type IconName } from '@blueprintjs/core';
import { TypeMark } from '@/kit/TypeMark';
import { typeColor } from '@/lib/model/typeColor';
import type { Resource } from '@/lib/model/types';
import { appearanceText as text } from '@/lib/text/uiText';

const typeIcons = [
  'cube',
  'box',
  'truck',
  'shop',
  'office',
  'map-marker',
  'route',
  'person',
  'people',
  'document',
  'clipboard',
  'book',
  'barcode',
  'tag',
  'inbox',
  'calendar',
  'time',
  'timeline-events',
  'cog',
  'wrench',
  'predictive-analysis',
  'endorsed',
  'issue',
  'flag',
] as const satisfies readonly IconName[];
const colors = ['#2f6fb5', '#c2662d', '#1f8a67', '#7a57b0', '#a8456f', '#8a6d1f', '#27808f', '#5a6fae'];

/** 对象类型的图标和颜色。不选颜色时跟随所属分组。 */
export function TypeAppearance({
  value,
  others,
  onChange,
}: {
  value: Resource;
  others: Resource[];
  onChange: (patch: Partial<Resource>) => void;
}) {
  const followed = typeColor(
    value.apiName,
    others.filter(doc => doc.rid !== value.rid),
  );
  return (
    <div className="type-appearance">
      <TypeMark large color={value.color ?? followed} icon={value.icon} />
      <div className="appearance-options">
        <div role="radiogroup" aria-label={text.icon}>
          {typeIcons.map(icon => (
            <button
              key={icon}
              type="button"
              role="radio"
              className="appearance-icon"
              aria-checked={(value.icon ?? 'cube') === icon}
              aria-label={text.icons[icon]}
              title={text.icons[icon]}
              onClick={() => onChange({ icon: icon === 'cube' ? undefined : icon })}
            >
              <Icon icon={icon} size={14} />
            </button>
          ))}
        </div>
        <div role="radiogroup" aria-label={text.color}>
          <button
            type="button"
            role="radio"
            className="appearance-follow"
            aria-checked={!value.color}
            onClick={() => onChange({ color: undefined })}
          >
            {text.follow}
          </button>
          {colors.map((color, index) => (
            <button
              key={color}
              type="button"
              role="radio"
              className="appearance-color"
              aria-checked={value.color?.toLowerCase() === color}
              aria-label={text.colorName(index + 1)}
              style={{ background: color }}
              onClick={() => onChange({ color })}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
