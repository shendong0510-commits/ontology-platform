import type { Grant } from '@/lib/model/types';
export interface Session {
  profile: string;
  profiles?: string[];
  grants: Record<string, Grant>;
  active: string;
}
const key = 'ontology.sessions.v1';
export function readSessions(): Record<string, Session> {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? '{}');
  } catch {
    return {};
  }
}
export function writeSession(value: Session) {
  sessionStorage.setItem(key, JSON.stringify({ ...readSessions(), [value.profile]: value }));
}
export function forgetSession(profile: string) {
  const values = readSessions();
  delete values[profile];
  try {
    sessionStorage.removeItem('ontology.agent.chat.' + profile);
    sessionStorage.setItem(key, JSON.stringify(values));
  } catch {
    /* Logout also clears in-memory identity. */
  }
}
export function preference<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(`ontology.${key}`) ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
}
export function setPreference(key: string, value: unknown) {
  try {
    localStorage.setItem(`ontology.${key}`, JSON.stringify(value));
  } catch {
    /* Preferences are optional; secrets never use localStorage. */
  }
}
