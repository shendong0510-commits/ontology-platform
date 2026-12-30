// 对象与分组共用同一套图形。对象可跟随分组颜色，也可单独覆盖。
import type { ReactElement } from 'react';
import type { DomainIcon, ObjectIcon } from '../api/generated';
import { domainColor, entityColors, hueToCssColor, type DomainColorTarget } from '../domainColor';
import { IconCheck } from '../ui/icons';
import { groups, shapes } from './shapes';
import styles from './visuals.module.css';

export interface VisualStyle {
  icon?: ObjectIcon;
  colorHue?: number;
}

interface MarkProps extends VisualStyle {
  domain?: DomainColorTarget | null;
  size?: number;
  color?: string;
}

function Glyph({ icon, size }: { icon: ObjectIcon; size: number }): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.85}
      strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true">
      <path d={(shapes[icon] ?? shapes.box)[1]} />
    </svg>
  );
}

export function VisualMark({ icon, colorHue, size = 24, color, domain }: MarkProps): ReactElement {
  const background = colorHue == null ? (color ?? domainColor(domain)) : hueToCssColor(colorHue);
  return (
    <span className={styles.mark} aria-hidden="true" style={{ backgroundColor: background, width: size, height: size, borderRadius: Math.max(3, Math.round(size * .24)) }}>
      <Glyph icon={icon ?? 'box'} size={Math.round(size * .71)} />
    </span>
  );
}

export function GroupMark({ domain, size = 18 }: {domain: DomainColorTarget | null; size?: number}): ReactElement {
  if (!domain?.icon) {
    return <span aria-hidden="true" data-domain-swatch="" className={styles.swatch} style={{ backgroundColor: domainColor(domain) }} />;
  }
  return (
    <span data-domain-swatch="" className={styles.mark} style={{ backgroundColor: domainColor(domain), width: size, height: size }} aria-hidden="true">
      <Glyph icon={domain.icon} size={Math.round(size * .74)} />
    </span>
  );
}

type PickerProps = {
  domain?: DomainColorTarget | null;
  disabled?: boolean;
} & (
  { kind: 'group'; value: {icon?: DomainIcon; colorHue?: number}; onChange: (next: {icon?: DomainIcon; colorHue?: number}) => void } |
  { kind?: 'object'; value: VisualStyle; onChange: (next: VisualStyle) => void }
);

export function VisualPicker(props: PickerProps): ReactElement {
  const {domain, value, disabled} = props;
  const group = props.kind === 'group';
  const entries = Object.entries(group ? groups : shapes);
  const selectedIcon = value.icon ?? (group ? undefined : 'box');
  const background = group && !domain ? 'var(--ui-text-muted)' : domainColor(domain);
  function chooseColor(colorHue?: number): void {
    if (props.kind === 'group') props.onChange({ ...props.value, colorHue });
    else props.onChange({ ...props.value, colorHue });
  }
  const autoLabel = group ? '自动配色' : '跟随分组';
  return (
    <div className={styles.picker}>
      {selectedIcon ? (
        <VisualMark {...value} icon={selectedIcon} color={background} size={40} />
      ) : (
        <span className={styles.preview} aria-hidden="true"><span style={{ backgroundColor: value.colorHue == null ? background : hueToCssColor(value.colorHue) }}/></span>
      )}
      <div className={styles.options}>
        <div className={styles.buttons} role="group" aria-label={group ? '分组图标' : '对象图标'}>
          {props.kind === 'group' && (
            <button type="button" disabled={disabled} className={styles.icon} aria-label="仅显示色标"
              aria-pressed={!selectedIcon} title="仅显示色标"
              onClick={() => props.onChange({ colorHue: props.value.colorHue })}>
              <span className={styles.swatch} style={{ backgroundColor: 'currentColor' }} />
            </button>
          )}
          {entries.map(([key, [label]]) => (
            <button type="button" key={key} disabled={disabled} className={styles.icon}
              aria-pressed={selectedIcon === key} aria-label={label + '图标'} title={label}
              onClick={() => {
                if (props.kind === 'group') props.onChange({...props.value, icon: key as DomainIcon});
                else props.onChange({...props.value, icon: key as ObjectIcon});
              }}>
              <Glyph icon={key as ObjectIcon} size={16} />
            </button>
          ))}
        </div>
        <div className={styles.buttons} role="group" aria-label={group ? '分组颜色' : '对象颜色'}>
          <button type="button" className={styles.auto} title={autoLabel} aria-label={autoLabel} disabled={disabled}
            aria-pressed={value.colorHue == null}
            onClick={() => chooseColor()}>
            {group ? '自动' : '随组'}
          </button>
          {entityColors.map(([hue, label, color]) => (
            <button type="button" className={styles.tone} key={hue} title={label} aria-label={label} disabled={disabled}
              aria-pressed={value.colorHue === hue}
              onClick={() => chooseColor(hue)}>
              <span style={{ backgroundColor: color }}>{value.colorHue === hue && <IconCheck size={13} strokeWidth={2.2} />}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
