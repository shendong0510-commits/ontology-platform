// 共享 IANA 时区名称校验与输入建议：供平台业务时区（必填）与数据连接源端时区（可选）共用，不以候选列表限制合法别名。

const FALLBACK_TIMEZONES: readonly string[] = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Los_Angeles',
  'UTC',
];

let cachedTimezones: readonly string[] | null = null;

/** 严格校验字符串是否为合法的 IANA 时区名称，拒绝空值、固定偏移量（如 +08:00、UTC+8）与非标准简写，允许合法 IANA 别名。 */
export function isValidIanaTimezone(raw: string): boolean {
  const value = raw.trim();
  if (!value) {
    return false;
  }
  if (/^[+-]/.test(value) || /^(UTC|GMT)[+-]/i.test(value)) {
    return false;
  }
  if (value !== 'UTC' && !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** 返回运行环境支持的 IANA 时区建议列表（含 UTC），仅作输入自动补全，不限制合法别名校验。 */
export function getIanaTimezoneSuggestions(): readonly string[] {
  if (cachedTimezones) {
    return cachedTimezones;
  }

  try {
    const intlWithValues = Intl as typeof Intl & {
      supportedValuesOf?: (key: string) => string[];
    };
    if (typeof intlWithValues.supportedValuesOf === 'function') {
      const supported = intlWithValues.supportedValuesOf('timeZone');
      const set = new Set<string>(supported);
      set.add('UTC');
      cachedTimezones = Array.from(set);
      return cachedTimezones;
    }
  } catch {
    // 退回常用列表
  }

  cachedTimezones = FALLBACK_TIMEZONES;
  return cachedTimezones;
}
