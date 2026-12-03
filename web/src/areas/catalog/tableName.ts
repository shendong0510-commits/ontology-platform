import type { Asset } from '@/lib/model/bindingTypes';

// 数仓表名的写法是“层级_表名”，如 dwd_carrier。层级不属于业务名称，匹配和起名时去掉。
const layer = /^(ods|dim|dwd|dwm|dws|ads|ont|app|tmp)_(?=[A-Za-z])/i;

type Named = Pick<Asset, 'assetId' | 'locator'>;
const physical = (asset: Named) => asset.locator?.table ?? asset.assetId;

/** 去掉层级前缀的业务名，如 dwd_carrier 得 carrier。 */
export const businessName = (asset: Named) => physical(asset).replace(layer, '');

/** 所在层级：先看表名前缀，没有前缀再看库里的分组。默认分组 main 不算层级。 */
export function layerOf(asset: Named): string {
  const prefix = physical(asset).match(layer)?.[1].toLowerCase();
  const schema = asset.locator?.schema ?? '';
  return prefix ?? (schema === 'main' ? '' : schema);
}
