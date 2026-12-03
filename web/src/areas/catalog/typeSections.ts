/**
 * 对象类型的资源工作区：按 Ontology Manager 的做法，选中类型后进入它自己的分区导航，
 * 默认落在概览。分区由 URL 的 tab 决定，旧链接里只带 prop / mapping / usageScope 的
 * 仍落到原来所在的分区，不会因为默认页改成概览而打不开原位置。
 */
export const typeSections = ['overview', 'properties', 'links', 'interfaces', 'data', 'dependents'] as const;
export type TypeSection = (typeof typeSections)[number];

export function typeSection(params: URLSearchParams): TypeSection {
  const tab = params.get('tab');
  if (tab && (typeSections as readonly string[]).includes(tab)) return tab as TypeSection;
  if (params.has('prop')) return 'properties';
  if (params.has('mapping')) return 'interfaces';
  if (params.has('usageScope')) return 'dependents';
  return 'overview';
}
