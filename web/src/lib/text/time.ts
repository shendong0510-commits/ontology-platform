/**
 * 时间在接口和数据里一律是 UTC，界面统一按一个时区显示和填写，与业务名称里的时间对得上。
 * 不跟随浏览器所在时区，换一台电脑看到的也一样。
 */
const zone = { timeZone: 'Asia/Shanghai', offset: '+08:00' };
const parts = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' } as const;
const short = new Intl.DateTimeFormat('zh-CN', { ...parts, hourCycle: 'h23', timeZone: zone.timeZone });
const full = new Intl.DateTimeFormat('zh-CN', {
  ...parts,
  second: '2-digit',
  hourCycle: 'h23',
  timeZone: zone.timeZone,
});

/** 整分的不写秒。解析不了就原样返回。 */
export function showTime(value: string | number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return (date.getUTCSeconds() ? full : short).format(date);
}

/** 只写日期。 */
export function showDay(value: string): string {
  return short.format(new Date(value)).split(' ')[0];
}

/** 存的 UTC 时间转成时间选择框里的写法。 */
export function toLocalInput(value: string): string {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return '';
  const at = Object.fromEntries(full.formatToParts(date).map(part => [part.type, part.value]));
  return `${at.year}-${at.month}-${at.day}T${at.hour}:${at.minute}:${at.second}`;
}

/** 时间选择框里填的时间转回 UTC。 */
export function fromLocalInput(value: string): string {
  const date = new Date(value + zone.offset);
  return value && !Number.isNaN(date.getTime()) ? date.toISOString() : '';
}
