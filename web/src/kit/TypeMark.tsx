import { Icon, type IconName } from '@blueprintjs/core';
import { kindIcons } from '@/lib/state/content';

/** 列表、图和详情共用的类型标记，颜色只出现在这一小块上。 */
export function TypeMark({
  color,
  kind = 'objectType',
  icon: chosen,
  large,
}: {
  color?: string;
  kind?: string;
  icon?: string;
  large?: boolean;
}) {
  const icon: IconName = kind === 'objectType' && chosen ? (chosen as IconName) : (kindIcons[kind] ?? 'cube');
  return (
    <span
      className={`type-mark${large ? ' is-large' : ''}`}
      style={color ? { background: color } : undefined}
      aria-hidden="true"
    >
      <Icon icon={icon} size={large ? 18 : 12} />
    </span>
  );
}
