import type { AgentEvidence } from '@/lib/api/agentChatApi';
import { agentText } from '@/lib/text/agentText';

/**
 * 正文按引用号切开：普通文字原样显示，[c4/0]、[c4]、[c4、c5] 变成可点的凭证。
 * 紧跟在引用号后的标点归到 tail，和引用号一起换行，句号不会单独落到下一行。
 */
export type MessagePart = { text: string } | { refs: string[]; raw: string; tail?: string };

const citation = /\[(c\d+(?:\/\d+)?(?:\s*[、,，]\s*c\d+(?:\/\d+)?)*)\]/g;
const closing = /^[。，、；：！？）」』,.;:!?)]+/;

export function messageParts(line: string): MessagePart[] {
  const parts: MessagePart[] = [];
  let last = 0;
  for (const match of line.matchAll(citation)) {
    const at = match.index ?? 0;
    if (at > last) parts.push({ text: line.slice(last, at) });
    const end = at + match[0].length;
    const tail = closing.exec(line.slice(end))?.[0];
    parts.push({ refs: match[1].split(/\s*[、,，]\s*/), raw: match[0], ...(tail && { tail }) });
    last = end + (tail?.length ?? 0);
  }
  if (last < line.length) parts.push({ text: line.slice(last) });
  return parts;
}

/** c4/0 只找这一行；c4 找这次查询的全部行。只在同一轮回答的凭证里找。 */
export function evidenceFor(evidence: AgentEvidence[], refs: string[]): AgentEvidence[] {
  return evidence.filter(item =>
    refs.some(ref => (ref.includes('/') ? item.ref === ref : item.ref === ref || item.ref.startsWith(ref + '/'))),
  );
}

const formats = new Map<string, Intl.DateTimeFormat>();

/** 按回答给出的时区显示服务端时间；整分不写秒。解析不了就原样返回。 */
export function showAt(value: string, timeZone = 'Asia/Shanghai'): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const key = timeZone + (date.getUTCSeconds() ? ':s' : '');
  let format = formats.get(key);
  if (!format) {
    try {
      format = new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        ...(date.getUTCSeconds() ? { second: '2-digit' } : {}),
        hourCycle: 'h23',
        timeZone,
      });
    } catch {
      return value;
    }
    formats.set(key, format);
  }
  return format.format(date);
}

export const zoneName = (timeZone = 'Asia/Shanghai') => (timeZone === 'Asia/Shanghai' ? agentText.beijing : timeZone);

/** 时间选择框写的是北京时间，发给服务端时带上 +08:00。 */
export function asOfFromInput(value: string): string | undefined {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?$/.test(value)) return undefined;
  const full = value.length === 16 ? value + ':00' : value;
  return Number.isNaN(new Date(full + '+08:00').getTime()) ? undefined : full + '+08:00';
}

/** 现在的北京时间，写成时间选择框的格式，精确到分。 */
export function nowInput(): string {
  const at = Object.fromEntries(
    new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: 'Asia/Shanghai',
    })
      .formatToParts(new Date())
      .map(part => [part.type, part.value]),
  );
  return `${at.year}-${at.month}-${at.day}T${at.hour}:${at.minute}`;
}
