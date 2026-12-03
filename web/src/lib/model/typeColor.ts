import { orderedGroups } from './explorerModel';
import type { Resource } from './types';

const hues = 8;
const defaultGroupColor = '#607d8b';

/** 类型自己选了颜色就用它；没选就取所属第一个分组的颜色，分组未改过默认色时按分组顺序分配。 */
export function typeColor(apiName: string, all: Resource[]): string {
  const own = all.find(doc => doc.kind === 'objectType' && doc.apiName === apiName)?.color;
  if (own) return own;
  const groups = orderedGroups(all);
  const index = groups.findIndex(group => group.members?.includes(apiName));
  if (index < 0) return 'var(--type-none)';
  const color = groups[index].color;
  return color && color.toLowerCase() !== defaultGroupColor ? color : `var(--type-${(index % hues) + 1})`;
}
