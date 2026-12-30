// 会话契约扩展：兼容 01 缺少 domains 与 02 已提供 domains 的 SessionResponse 结构。
import type {
  SessionDomain as GeneratedSessionDomain,
  SessionResponse,
} from '../generated';

export type DomainRole = GeneratedSessionDomain['role'];

/** 会话中的分组信息：兼容后端新增可选 colorHue（0..359），旧响应省略时按稳定标识兜底配色。 */
export type SessionDomain = Omit<GeneratedSessionDomain, 'colorHue'> & {
  colorHue?: number;
};

export type RawSessionDomain = Omit<GeneratedSessionDomain, 'colorHue'> & {
  colorHue?: number | null;
};

export interface SessionInitialization {
  settings: boolean;
  domains: boolean;
  plants: boolean;
  members: boolean;
}

/** 规范化函数入参：基于生成的 SessionResponse，同时兼容 01 阶段省略 domains 的响应。 */
export type RawSessionResponse = Omit<SessionResponse, 'domains'> & {
  domains?: RawSessionDomain[];
  initialization?: SessionInitialization;
};

export interface WorkbenchSession extends Omit<SessionResponse, 'domains'> {
  domains: SessionDomain[];
  initialization?: SessionInitialization;
}

export interface SessionSnapshot {
  memberId: string;
  authzGeneration: number;
  csrfToken: string;
  sessionEpoch: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseColorHue(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw >= 360) {
    return undefined;
  }
  return Math.floor(raw);
}

function parseSessionDomain(raw: unknown): SessionDomain | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string') {
    return null;
  }
  const role: DomainRole =
    raw.role === 'modeler' || raw.role === 'reader' || raw.role === 'reference' ? raw.role : null;
  const operations = Array.isArray(raw.operations)
    ? raw.operations.filter((item): item is string => typeof item === 'string')
    : [];
  const colorHue = parseColorHue(raw.colorHue);

  return {
    id: raw.id,
    name: raw.name,
    isPublic: Boolean(raw.isPublic),
    isOwner: Boolean(raw.isOwner),
    role,
    operations,
    ...(typeof raw.icon === 'string' ? { icon: raw.icon as SessionDomain['icon'] } : {}),
    ...(colorHue !== undefined ? { colorHue } : {}),
  };
}

function parseInitialization(raw: unknown): SessionInitialization | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  if (
    typeof raw.settings !== 'boolean' ||
    typeof raw.domains !== 'boolean' ||
    typeof raw.plants !== 'boolean' ||
    typeof raw.members !== 'boolean'
  ) {
    return undefined;
  }
  return {
    settings: raw.settings,
    domains: raw.domains,
    plants: raw.plants,
    members: raw.members,
  };
}

/** 规范化 GET /api/v1/session 响应；缺少 domains 时按空列表处理，不捏造业务域。 */
export function normalizeSessionResponse(raw: RawSessionResponse): WorkbenchSession {
  const domains: SessionDomain[] = [];
  if (Array.isArray(raw.domains)) {
    for (const entry of raw.domains) {
      const parsed = parseSessionDomain(entry);
      if (parsed) {
        domains.push(parsed);
      }
    }
  }

  const ontology =
    typeof raw.settings.ontology === 'string' && raw.settings.ontology.trim()
      ? raw.settings.ontology.trim()
      : undefined;

  return {
    member: {
      id: raw.member.id,
      name: raw.member.name,
      isAdmin: Boolean(raw.member.isAdmin),
    },
    authzGeneration: raw.authzGeneration,
    csrfToken: raw.csrfToken,
    settings: {
      productName: raw.settings.productName || 'Ontology Platform',
      businessTimezone: raw.settings.businessTimezone ?? null,
      agentUrl: raw.settings.agentUrl ?? null,
      ...(ontology !== undefined ? { ontology } : {}),
    },
    domains,
    initialization: parseInitialization(raw.initialization),
  };
}
