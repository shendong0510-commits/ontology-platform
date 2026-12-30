// 行动记录与站内通知领域模型：安全外链校验、带时区时间换算、通知进度摘要、站内相对路径解析与记录导出。
import type {
  ActionNotificationRecipient,
  ActionOrigin,
  ActionRecord,
  NotificationProgress,
} from '../../../shared/api/actionHistory';
import { buildDefinitionNavigationPath, getDefinition } from '../../../shared/api/definitions';
import type { RequestClient } from '../../../shared/api/requests';
import type { StatusTone } from '../../../shared/ui';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
const SCHEME_PREFIX_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const LOCAL_DATETIME_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const GMT_OFFSET_REGEX = /^GMT([+-]\d{2}:\d{2})$/;

export const ACTION_ORIGIN_LABELS: Readonly<Record<ActionOrigin, string>> = {
  browse: '对象浏览',
  api: '业务应用',
  agent: 'Agent',
};

export const RECIPIENT_STATUS_META: Readonly<
  Record<ActionNotificationRecipient['status'], { readonly label: string; readonly tone: StatusTone }>
> = {
  pending: { label: '待发', tone: 'info' },
  delivered: { label: '已送达', tone: 'ok' },
  read: { label: '已读', tone: 'ok' },
  failed: { label: '失败', tone: 'bad' },
  cancelled: { label: '已取消', tone: 'idle' },
};

export const DEFINITION_KIND_ROUTES: Readonly<Record<string, string>> = {
  objectType: '/object-types',
  linkType: '/link-types',
  actionType: '/action-types',
  function: '/rules',
  interface: '/reusable',
  sharedProperty: '/reusable',
  valueType: '/reusable',
};

export type ParsedPlatformNotificationLink =
  | { readonly kind: 'actionOperation'; readonly operationId: string }
  | {
      readonly kind: 'changeSubmission';
      readonly changeId: string;
      readonly version: string;
      readonly taskId?: string;
    }
  | { readonly kind: 'release'; readonly release: string }
  | { readonly kind: 'definition'; readonly definitionId: string; readonly propertyId?: string };

export interface NotificationProgressSummary {
  readonly label: string;
  readonly tone: StatusTone;
  readonly detail: string;
}

/** 仅放行 http/https 协议的外部链接（用于 Agent 运行记录 runUrl），拒绝其余协议。 */
export function resolveSafeExternalHttpUrl(raw: string | undefined | null): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/** 列表用紧凑时间格式（同年 MM-DD HH:mm，跨年 YYYY-MM-DD HH:mm），与原型保持一致。 */
export function formatCompactTimestamp(
  iso: string | undefined | null,
  businessTimezone: string | null,
): string {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const tzOptions = businessTimezone ? { timeZone: businessTimezone } : {};
  try {
    const nowYear = new Intl.DateTimeFormat('en-CA', { ...tzOptions, year: 'numeric' }).format(
      new Date(),
    );
    const parts = new Intl.DateTimeFormat('en-CA', {
      ...tzOptions,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const map = new Map(parts.map((part) => [part.type, part.value]));
    const year = map.get('year') ?? '';
    const month = map.get('month') ?? '';
    const day = map.get('day') ?? '';
    const rawHour = map.get('hour') ?? '00';
    const hour = rawHour === '24' ? '00' : rawHour;
    const minute = map.get('minute') ?? '00';
    if (!month || !day) {
      return iso;
    }
    return year && year !== nowYear ? `${year}-${month}-${day} ${hour}:${minute}` : `${month}-${day} ${hour}:${minute}`;
  } catch {
    return iso;
  }
}

/** 详情与悬浮提示用完整时间格式（YYYY-MM-DD HH:mm:ss）。 */
export function formatFullTimestamp(
  iso: string | undefined | null,
  businessTimezone: string | null,
): string {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      ...(businessTimezone ? { timeZone: businessTimezone } : {}),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const map = new Map(parts.map((part) => [part.type, part.value]));
    const year = map.get('year') ?? '';
    const month = map.get('month') ?? '';
    const day = map.get('day') ?? '';
    const rawHour = map.get('hour') ?? '00';
    const hour = rawHour === '24' ? '00' : rawHour;
    const minute = map.get('minute') ?? '00';
    const second = map.get('second') ?? '00';
    if (!year || !month || !day) {
      return iso;
    }
    return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
  } catch {
    return iso;
  }
}

function parseOffsetStringToMinutes(offset: string): number | null {
  if (offset === 'Z' || offset === '+00:00' || offset === '-00:00') {
    return 0;
  }
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  if (!match) {
    return null;
  }
  const sign = match[1] === '-' ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  return sign * (hours * 60 + minutes);
}

function formatOffsetMinutes(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

function readIanaOffsetAtInstant(instant: Date, timeZone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'longOffset',
    }).formatToParts(instant);
    const tzPart = parts.find((part) => part.type === 'timeZoneName')?.value;
    if (!tzPart) {
      return null;
    }
    if (tzPart === 'GMT' || tzPart === 'UTC') {
      return '+00:00';
    }
    const matched = GMT_OFFSET_REGEX.exec(tzPart);
    return matched ? matched[1] : null;
  } catch {
    return null;
  }
}

/** 将 datetime-local 墙钟值按业务时区（无配置时取本机时区）换算为带时区偏移的 RFC 3339 文本。 */
export function formatWallTimeToRfc3339(
  localValue: string,
  businessTimezone: string | null,
): string | null {
  const trimmed = localValue.trim();
  if (!trimmed) {
    return null;
  }
  const match = LOCAL_DATETIME_REGEX.exec(trimmed);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;

  let offset: string | null = null;
  if (businessTimezone) {
    const roughUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    const initialOffset = readIanaOffsetAtInstant(roughUtc, businessTimezone);
    if (initialOffset) {
      const initialMinutes = parseOffsetStringToMinutes(initialOffset);
      if (initialMinutes !== null) {
        const refinedUtc = new Date(roughUtc.getTime() - initialMinutes * 60_000);
        offset = readIanaOffsetAtInstant(refinedUtc, businessTimezone) ?? initialOffset;
      } else {
        offset = initialOffset;
      }
    }
  }

  if (!offset) {
    const localDate = new Date(year, month - 1, day, hour, minute, second);
    if (Number.isNaN(localDate.getTime())) {
      return null;
    }
    offset = formatOffsetMinutes(-localDate.getTimezoneOffset());
  }

  const secStr = String(second).padStart(2, '0');
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${secStr}${offset}`;
}

/** 将行动记录的通知互斥计数格式化为独立状态摘要，不与行动执行结果混淆。 */
export function summarizeNotificationProgress(
  progress: NotificationProgress,
): NotificationProgressSummary {
  const { total, pending, delivered, read, failed, cancelled } = progress;
  if (total <= 0) {
    return { label: '无需通知', tone: 'idle', detail: '无需通知' };
  }

  const detailParts: string[] = [];
  if (read > 0) detailParts.push(`已读 ${read}`);
  if (delivered > 0) detailParts.push(`已送达 ${delivered}`);
  if (pending > 0) detailParts.push(`待发 ${pending}`);
  if (failed > 0) detailParts.push(`失败 ${failed}`);
  if (cancelled > 0) detailParts.push(`已取消 ${cancelled}`);
  const detail = `共 ${total} 条：${detailParts.join('，')}`;

  if (failed > 0) {
    return { label: `失败 ${failed}/${total}`, tone: 'bad', detail };
  }
  if (pending > 0) {
    return { label: `待发 ${pending}/${total}`, tone: 'info', detail };
  }
  if (cancelled === total) {
    return { label: `已取消 ${cancelled}`, tone: 'idle', detail };
  }
  if (read === total) {
    return { label: `全部已读 (${total})`, tone: 'ok', detail };
  }
  const reached = delivered + read;
  if (reached === total) {
    return {
      label: read > 0 ? `已送达 ${reached}（已读 ${read}）` : `已送达 ${reached}/${total}`,
      tone: 'ok',
      detail,
    };
  }
  return {
    label: `已送达 ${reached}/${total}`,
    tone: cancelled > 0 ? 'warn' : 'ok',
    detail,
  };
}

/**
 * 仅解析平台自身支持的四类站内相对路径，未知路径或外部协议一律返回 null，绝不按外链处理：
 * - action-operations/{uuid}
 * - changes/{uuid}/submissions/{version}[?task={uuid}]
 * - releases/{release}
 * - definitions/{uuid}[?property={uuid}]
 */
export function parsePlatformNotificationLink(rawLink: string): ParsedPlatformNotificationLink | null {
  const trimmed = rawLink.trim();
  if (
    !trimmed ||
    trimmed.includes('://') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('//') ||
    SCHEME_PREFIX_REGEX.test(trimmed)
  ) {
    return null;
  }

  const hashIdx = trimmed.indexOf('#');
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const queryIdx = withoutHash.indexOf('?');
  const rawPath = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
  const rawQuery = queryIdx >= 0 ? withoutHash.slice(queryIdx + 1) : '';
  const search = new URLSearchParams(rawQuery);

  let normalizedPath = rawPath.startsWith('/') ? rawPath.slice(1) : rawPath;
  if (normalizedPath.startsWith('api/v1/')) {
    normalizedPath = normalizedPath.slice('api/v1/'.length);
  }
  normalizedPath = normalizedPath.replace(/\/+$/, '');
  const segments = normalizedPath.split('/');

  if (segments.length === 2 && segments[0] === 'action-operations') {
    const operationId = segments[1] ?? '';
    if (!UUID_REGEX.test(operationId)) {
      return null;
    }
    return { kind: 'actionOperation', operationId };
  }

  if (
    segments.length === 4 &&
    segments[0] === 'changes' &&
    segments[2] === 'submissions'
  ) {
    const changeId = segments[1] ?? '';
    const version = segments[3] ?? '';
    if (!UUID_REGEX.test(changeId) || !POSITIVE_INT_REGEX.test(version)) {
      return null;
    }
    const rawTask = search.get('task')?.trim() || '';
    if (rawTask && !UUID_REGEX.test(rawTask)) {
      return null;
    }
    return {
      kind: 'changeSubmission',
      changeId,
      version,
      ...(rawTask ? { taskId: rawTask } : {}),
    };
  }

  if (segments.length === 2 && segments[0] === 'releases') {
    const release = segments[1] ?? '';
    if (!POSITIVE_INT_REGEX.test(release)) {
      return null;
    }
    return { kind: 'release', release };
  }

  if (segments.length === 2 && segments[0] === 'definitions') {
    const definitionId = segments[1] ?? '';
    if (!UUID_REGEX.test(definitionId)) {
      return null;
    }
    const rawProperty = search.get('property')?.trim() || '';
    if (rawProperty && !UUID_REGEX.test(rawProperty)) {
      return null;
    }
    return {
      kind: 'definition',
      definitionId,
      ...(rawProperty ? { propertyId: rawProperty } : {}),
    };
  }

  return null;
}

/** 返回已识别站内通知目标的简短资源类型标签。 */
export function describeNotificationLinkKind(parsed: ParsedPlatformNotificationLink | null): string | null {
  if (!parsed) {
    return null;
  }
  switch (parsed.kind) {
    case 'actionOperation':
      return '行动记录';
    case 'changeSubmission':
      return '审批与发布';
    case 'release':
      return '发布记录';
    case 'definition':
      return '本体定义';
  }
}

function readDefinitionKindAndDomain(
  document: unknown,
): { readonly kind: string; readonly domainId: string } | null {
  if (!document || typeof document !== 'object') {
    return null;
  }
  const record = document as Record<string, unknown>;
  const kind = typeof record.kind === 'string' ? record.kind.trim() : '';
  const domainId = typeof record.domainId === 'string' ? record.domainId.trim() : '';
  if (!kind) {
    return null;
  }
  return { kind, domainId };
}

function stripChangeQueryParam(path: string): string {
  const hashIndex = path.indexOf('#');
  const beforeHash = hashIndex >= 0 ? path.slice(0, hashIndex) : path;
  const hashSuffix = hashIndex >= 0 ? path.slice(hashIndex) : '';
  const queryIndex = beforeHash.indexOf('?');
  if (queryIndex < 0) {
    return path;
  }
  const pathname = beforeHash.slice(0, queryIndex);
  const query = new URLSearchParams(beforeHash.slice(queryIndex + 1));
  query.delete('change');
  const search = query.toString();
  return `${pathname}${search ? `?${search}` : ''}${hashSuffix}`;
}

/**
 * 将已解析的站内相对路径转换为工作台路由目标。
 * - actionOperation 与 changeSubmission 保持当前工作台上下文；
 * - release 与 definitions/{uuid} 指向正式发布事实，绝不混入当前标签页未发布的改动单 ?change=；
 * - definitions/{uuid} 会先通过 shared/api/definitions.ts 的 getDefinition 核实当前可见种类与所属域。
 */
export async function resolveNotificationRouteTarget(
  requestClient: RequestClient,
  parsed: ParsedPlatformNotificationLink,
  buildPathWithDomain: (target: string) => string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (parsed.kind === 'actionOperation') {
    const search = new URLSearchParams();
    search.set('operation', parsed.operationId);
    return buildPathWithDomain(`/action-logs?${search.toString()}`);
  }

  if (parsed.kind === 'changeSubmission') {
    const search = new URLSearchParams();
    search.set('review', parsed.changeId);
    search.set('version', parsed.version);
    if (parsed.taskId) {
      search.set('task', parsed.taskId);
    }
    return buildPathWithDomain(`/releases?${search.toString()}`);
  }

  if (parsed.kind === 'release') {
    const search = new URLSearchParams();
    search.set('release', parsed.release);
    return stripChangeQueryParam(buildPathWithDomain(`/releases?${search.toString()}`));
  }

  const detail = await getDefinition(requestClient, parsed.definitionId, { signal });
  const meta = readDefinitionKindAndDomain(detail.data?.document);
  if (!meta) {
    return null;
  }
  const resolvedPath = buildDefinitionNavigationPath({
    kind: meta.kind,
    id: parsed.definitionId,
    domainId: meta.domainId || null,
    changeId: null,
    propertyId: parsed.propertyId,
  });
  if (!resolvedPath) {
    return null;
  }
  return meta.domainId
    ? resolvedPath
    : stripChangeQueryParam(buildPathWithDomain(resolvedPath));
}

/** 导出单条行动记录 JSON 文件，文件名为 action-operation-{operationId}.json。 */
export function downloadActionRecordJson(record: ActionRecord): void {
  const safeId = record.operation.operationId.replace(/[^a-zA-Z0-9_-]/g, '');
  const filename = `action-operation-${safeId || 'record'}.json`;
  const payload = JSON.stringify(record, null, 2);
  const blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}
