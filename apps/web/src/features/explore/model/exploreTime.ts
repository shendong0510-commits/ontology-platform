// 对象浏览共用的业务时钟。只换算带明确偏移的时刻，精度和原始偏移留给详情与回执核对。
import { isValidIanaTimezone } from '../../../shared/timezone';

const stamp = /^(\d{4}-\d\d-\d\d)[Tt]((?:[01]\d|2[0-3]):[0-5]\d)(:[0-5]\d)?(\.\d{1,6})?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/;
let cachedClock: Intl.DateTimeFormat | undefined;
let cachedZone: string | null = null;

/** 缺少业务时区或环境不支持时，仅接受明确偏移。Intl 传 undefined 会悄悄改用设备时区。 */
export function businessClock(timeZone?: string | null): Intl.DateTimeFormat | undefined {
  if (!timeZone) return;
  if (cachedZone !== timeZone) {
    cachedZone = timeZone;
    cachedClock = isValidIanaTimezone(timeZone)
      ? new Intl.DateTimeFormat('en-GB', {
          timeZone: timeZone.trim(), year: 'numeric', month: '2-digit', day: '2-digit', era: 'short',
          hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
        })
      : undefined;
  }
  return cachedClock;
}

/** 日期只在 UTC 校验，拒绝引擎会自动进位的无效日期。 */
export function validCalendarDate(value: string): boolean {
  return /^\d{4}-\d\d-\d\d$/.test(value) && !value.startsWith('0000') &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

/** 按同一秒的完整日期和钟点计算偏移，覆盖跨日和非整小时的时区。 */
function zonedSecond(clock: Intl.DateTimeFormat, millis: number): string | undefined {
  const p = Object.fromEntries(clock.formatToParts(millis).map((part) => [part.type, part.value]));
  if (p.era !== 'AD' || p.year.length > 4) return;
  const local = `${p.year.padStart(4, '0')}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  const minutes = (Date.parse(local + 'Z') - millis) / 60000;
  if (!Number.isInteger(minutes) || Math.abs(minutes) >= 24 * 60) return;
  const hh = String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0');
  const mm = String(Math.abs(minutes) % 60).padStart(2, '0');
  return local + (minutes < 0 ? '-' : '+') + hh + ':' + mm;
}

/** 原文保留微秒及偏移。纯日期和无法确认的值不换日。 */
export function formatTimestampExact(raw: string): string {
  const value = raw.trim();
  const match = stamp.exec(value);
  if (!match) return value;
  const [, day, hm, seconds = '', fraction = '', offset] = match;
  return day + ' ' + hm + seconds + fraction + (offset ? ' ' + offset : '');
}

/** 选择器和业务显示使用同一时钟。整秒参与换算，微秒从原文保留。 */
export function businessTime(raw: string, timeZone?: string | null) {
  const match = stamp.exec(raw.trim());
  const clock = businessClock(timeZone);
  if (!match || !match[5] || !clock || !validCalendarDate(match[1])) return;
  const [, day, hm, seconds = ':00', fraction = '', offset] = match;
  const local = zonedSecond(clock, Date.parse(day + 'T' + hm + seconds + offset.toUpperCase()));
  if (!local) return;
  const localOffset = local.slice(19);
  const originalOffset = offset.toUpperCase() === 'Z' ? '+00:00' : offset;
  return { wall: local.slice(0, 19), fraction, offset: localOffset, offsetChanged: localOffset !== originalOffset };
}

/** 列表按需省略整分钟的秒数。详情传入精确值，只有业务偏移变化时才另列原时刻。 */
export function formatTimestampDisplay(raw: string, timeZone?: string | null, detailExact?: string): string {
  const local = businessTime(raw, timeZone);
  if (!local) return detailExact ?? formatTimestampExact(raw);
  if (detailExact && !local.offsetChanged) return detailExact;
  const short = local.wall.endsWith(':00') && !local.fraction;
  const wall = short ? local.wall.slice(0, 16) : local.wall;
  return wall.replace('T', ' ') + local.fraction + ' ' + local.offset;
}

/** 本地钟点逐个回算前后两侧偏移。重复时由用户选择，跳过的钟点不能自动挪到下一小时。 */
export function parseBusinessTime(raw: string, timeZone: string | null):
  | { ok: true; value: string; displayValue: string }
  | { ok: false; error: string; offsets?: string[] } {
  const match = stamp.exec(raw);
  if (!match || !validCalendarDate(match[1]) || (match[4] && !match[3])) {
    return { ok: false, error: '请填写有效的日期和时间。' };
  }
  const [, day, hm, seconds = ':00', fraction = '', explicit] = match;
  const wall = day + 'T' + hm + seconds;
  let offset = explicit;
  if (!offset) {
    const clock = businessClock(timeZone);
    if (!clock) return { ok: false, error: '请填写带 UTC 偏移的时间。' };
    const probe = Date.parse(wall + 'Z');
    const offsets = new Set([-1, 0, 1].map((d) => zonedSecond(clock, probe + d * 86400000)?.slice(-6)));
    const matches = [...offsets].filter((candidate): candidate is string =>
      !!candidate && zonedSecond(clock, Date.parse(wall + candidate)) === wall + candidate);
    if (matches.length > 1) {
      return { ok: false, error: '该时间出现两次，请选择偏移量。', offsets: matches };
    }
    if (!matches.length) {
      return { ok: false, error: offsets.has(undefined) ? '请填写带 UTC 偏移的时间。'
        : '该时间在业务时区不存在，请改选时间。' };
    }
    offset = matches[0];
  }
  const value = explicit && match[3] ? raw : wall + fraction + offset;
  return { ok: true, value, displayValue: formatTimestampDisplay(value, timeZone) };
}
