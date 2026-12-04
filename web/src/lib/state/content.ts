import type { IconName } from '@blueprintjs/core';

export interface NavItem {
  id: string;
  label: string;
  icon: IconName;
  workspace: string;
  params?: Record<string, string>;
  /** 资源种类，用于计数和判断当前项。 */
  kind?: string;
}

const resource = (kind: string, label: string, icon: IconName): NavItem => ({
  id: 'catalog-' + kind,
  label,
  icon,
  workspace: 'catalog',
  params: { kind },
  kind,
});

export const kindIcons: Record<string, IconName> = {
  objectType: 'cube',
  linkType: 'arrow-right',
  actionType: 'flash',
  functionSignature: 'function',
  interfaceType: 'layers',
  sharedPropertyType: 'tag',
  valueType: 'numerical',
  typeGroup: 'folder-close',
  property: 'properties',
};

/**
 * 左栏按任务排列：看全貌、建本体、接数据、用本体。业务人员用到的入口都在“使用”里，
 * 提问排第一。底部放治理与管理：改动历史，以及给外部 Agent 发令牌和配范围的「接入 Agent」。
 */
export const navigation: { group?: string; items: NavItem[] }[] = [
  {
    items: [
      { id: 'home', label: '概览', icon: 'home', workspace: 'home' },
      { id: 'graph', label: '类型图', icon: 'graph', workspace: 'graph' },
    ],
  },
  {
    group: '本体',
    items: [
      resource('objectType', '对象类型', kindIcons.objectType),
      resource('linkType', '链接类型', kindIcons.linkType),
      resource('actionType', '行动类型', kindIcons.actionType),
      resource('functionSignature', '函数', kindIcons.functionSignature),
      resource('interfaceType', '接口', kindIcons.interfaceType),
      resource('sharedPropertyType', '共享属性', kindIcons.sharedPropertyType),
      resource('valueType', '值类型', kindIcons.valueType),
      resource('typeGroup', '分组', kindIcons.typeGroup),
    ],
  },
  {
    group: '数据',
    items: [
      { id: 'assets', label: '资产与来源', icon: 'database', workspace: 'bindings', params: { tab: 'assets' } },
      { id: 'bindings', label: '挂接', icon: 'data-connection', workspace: 'bindings' },
      { id: 'sync', label: '索引与导出', icon: 'refresh', workspace: 'sync' },
    ],
  },
  {
    group: '使用',
    items: [
      { id: 'assistant', label: 'Ontology Agent', icon: 'chat', workspace: 'assistant' },
      { id: 'objects', label: '对象浏览', icon: 'search', workspace: 'objects' },
      { id: 'actions', label: '行动请求', icon: 'play', workspace: 'actions' },
    ],
  },
];

export const footNavigation: NavItem[] = [
  { id: 'reviews', label: '改动与历史', icon: 'history', workspace: 'reviews' },
  { id: 'integrations', label: '接入 Agent', icon: 'code', workspace: 'integrations' },
];

/** 同一个工作区可能有多个入口，按地址里的种类或标签页判断当前项。 */
export function currentNavId(workspace: string, params: URLSearchParams): string {
  if (workspace === 'catalog') {
    const rid = params.get('rid') ?? '';
    const kind =
      params.get('kind') ?? /^ri\.ontology\.([A-Za-z]+)\./.exec(rid)?.[1] ?? params.get('new') ?? 'objectType';
    return 'catalog-' + (kind === 'property' ? 'objectType' : kind);
  }
  if (workspace === 'bindings') return ['assets', 'sources'].includes(params.get('tab') ?? '') ? 'assets' : 'bindings';
  return workspace;
}

export const navLabel = (id: string) =>
  [...navigation.flatMap(section => section.items), ...footNavigation].find(item => item.id === id)?.label ?? id;
