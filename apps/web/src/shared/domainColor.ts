import type { DomainIcon } from './api/generated';

export interface DomainColorTarget {
  id: string;
  isPublic: boolean;
  colorHue?: number;
  icon?: DomainIcon;
}

/** 全部分组色标（深中性炭灰），与公共分组中性灰及彩色具体分组均可区分。 */
const ALL_GROUPS_COLOR = '#3a3a3c';

/** 公共分组色标（中性灰），与彩色普通分组区分。 */
const PUBLIC_GROUP_COLOR = '#8a8a84';

/** 旧响应缺少 colorHue 时的兜底分离色相表（12 个视觉间隔清晰的色相）。 */
const FALLBACK_HUES: readonly number[] = [
  211, 23, 160, 265, 336, 189, 44, 232, 132, 6, 292, 174,
];

/** 校验并规范化 0..359 有效色相；非法或缺失时返回 null。 */
function normalizeHue(hue: number | undefined): number | null {
  if (typeof hue !== 'number' || !Number.isFinite(hue) || hue < 0 || hue >= 360) {
    return null;
  }
  return Math.floor(hue);
}

/** 按稳定分组标识做 FNV-1a 哈希，映射为确定的兜底色相。 */
function fallbackHueFromId(id: string): number {
  const trimmed = id.trim();
  if (!trimmed) {
    return FALLBACK_HUES[0] ?? 211;
  }
  let hash = 2166136261;
  for (let i = 0; i < trimmed.length; i += 1) {
    hash ^= trimmed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return FALLBACK_HUES[(hash >>> 0) % FALLBACK_HUES.length] ?? 211;
}

// 分组与对象沿用同一色板。色相是持久化键，蓝色和石板灰的近似色相分别用 215 和 214 区分。
export const entityColors = [
  [215, '蓝色', '#2D72D2'], [200, '天蓝', '#147EB3'], [175, '青绿', '#00A396'],
  [148, '翠绿', '#238551'], [125, '绿色', '#29A634'], [75, '草绿', '#8EB125'],
  [43, '琥珀金', '#D1980B'], [32, '暖橙', '#C87619'], [12, '朱红', '#D33D17'],
  [337, '玫红', '#DB2C6F'], [300, '紫色', '#9D3F9D'], [252, '靛蓝', '#7961DB'],
  [30, '陶土棕', '#946638'], [214, '石板灰', '#5F6B7C'],
] as const;

/** 旧数据和自动分配的其他色相继续按 HSL 显示。 */
export function hueToCssColor(hue: number): string {
  const entry = entityColors.find(([key]) => key === hue);
  if (entry) return entry[2];
  const isBrightBand = hue >= 45 && hue <= 165;
  const saturation = isBrightBand ? 56 : 54;
  const lightness = isBrightBand ? 38 : 45;
  return `hsl(${hue}, ${saturation}%, ${lightness}%)`;
}

/**
 * 返回分组对应的 CSS 颜色：
 * - `null` / `undefined`（全部分组）：深中性炭灰；
 * - 公共分组未指定颜色时使用中性灰；
 * - 普通具体分组：优先使用 `colorHue`（0..359），缺少时按稳定 `id` 兜底。
 */
export function domainColor(domain: DomainColorTarget | null | undefined): string {
  if (!domain) {
    return ALL_GROUPS_COLOR;
  }
  if (domain.isPublic && normalizeHue(domain.colorHue) === null) {
    return PUBLIC_GROUP_COLOR;
  }
  const hue = normalizeHue(domain.colorHue) ?? fallbackHueFromId(domain.id);
  return hueToCssColor(hue);
}
