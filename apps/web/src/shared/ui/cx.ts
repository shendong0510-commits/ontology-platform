// 轻量样式类名拼接工具，过滤空值与假值。

/** 合并多个可选 CSS 类名，忽略 false、null 与 undefined。 */
export function cx(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(' ');
}
