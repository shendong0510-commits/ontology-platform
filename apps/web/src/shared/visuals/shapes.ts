import type { DomainIcon, ObjectIcon } from '../api/generated';

export const groups = {
  folder: ['文件夹', 'M2 6V4h7l2 2h11v13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V6Zm0 3h20'],
  layers: ['图层', 'm2 7 10-5 10 5-10 5L2 7Zm0 5 10 5 10-5M2 17l10 5 10-5'],
  box: ['物品', 'm3 7 9-5 9 5v10l-9 5-9-5V7Zm0 0 9 5 9-5M12 12v10M7.5 4.5l9 5'],
  truck: ['运输', 'M3 17H1V5h13v12H8m6-9h4l4 5v4h-2m-6 0h1M6 15a2.4 2.4 0 1 0 0 4.8A2.4 2.4 0 1 0 6 15Zm11.5 0a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 1 0 0-4.8Z'],
  factory: ['生产', 'M2 21V4h4l1 9 7-5v5l8-5v13H2Zm4-4h1m4 0h1m4 0h1'],
  store: ['门店', 'M3 10V8l2-5h14l2 5v2c0 4-6 4-6 0 0 4-6 4-6 0 0 4-6 4-6 0Zm2 3v8h14v-8M9 21v-5h6v5M3 8h18'],
  users: ['团队', 'M2 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2M9 3a4 4 0 1 0 0 8 4 4 0 1 0 0-8Zm7 1a3.7 3.7 0 0 1 0 7m2 3a5 5 0 0 1 4 5v2'],
  chart: ['统计', 'M3 3v18h18M8 16v-5m5 5V5m5 11V9'],
  globe: ['全球', 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20Zm0 0c-5 5-5 15 0 20 5-5 5-15 0-20ZM2 12h20'],
  briefcase: ['业务', 'M4 7h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm4 0V3h8v4m-8 0v14m8-14v14'],
  tag: ['标签', 'M3 3h9l10 10-9 9L3 12V3Zm5 4a1 1 0 1 0 0 2 1 1 0 1 0 0-2Z'],
  network: ['组织', 'M9 2h6v6H9V2Zm-7 14h6v6H2v-6Zm14 0h6v6h-6v-6ZM5 16v-4h14v4m-7-4V8'],
} as const satisfies Record<DomainIcon, readonly [string,string]>;

export const shapes = {
  ...groups,
  file: ['单据', 'M5 2h9l5 5v15H5V2Zm9 0v6h5m-10 4h6m-6 4h6'],
  person: ['人员', 'M12 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 1 0 0-9ZM4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1'],
  barcode: ['条码', 'M3 5v14M7 5v14M10 5v14M15 5v14M17 5v14M21 5v14'],
  pin: ['地点', 'M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Zm-8-3a3 3 0 1 0 0 6 3 3 0 1 0 0-6Z'],
  calendar: ['日期', 'M3 5h18v16H3V5Zm5-3v6m8-6v6M3 10h18m-14 5h2m4 0h2'],
  cart: ['采购', 'M2 3h3l3 13h10l3-9H6m3 12a1 1 0 1 0 0 2 1 1 0 1 0 0-2Zm8 0a1 1 0 1 0 0 2 1 1 0 1 0 0-2Z'],
  clock: ['时间', 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20ZM12 6v6l4 2'],
  settings: ['设备', 'M14 2v3a7 7 0 0 1 3 2l3-1 2 4-3 2v1l3 2-2 4-3-1a7 7 0 0 1-3 1v3h-4v-3l-3-1-3 1-2-4 3-2v-1l-3-2 2-4 3 1a7 7 0 0 1 3-2V2h4Zm-2 7a3 3 0 1 0 0 6 3 3 0 1 0 0-6Z'],
} as const satisfies Record<ObjectIcon, readonly [string,string]>;
