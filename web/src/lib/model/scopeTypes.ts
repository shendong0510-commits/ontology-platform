import type { Common, Grant } from './types';

export interface ConsumptionScope extends Common {
  kind: 'scope';
  objectTypes: string[];
  linkTypes: string[];
  actionTypes: string[];
  interfaceTypes: string[];
  functionSignatures: string[];
  /** 固定到某个已发布实现的函数，没写的跟随当前版本。 */
  functionVersions?: Record<string, string> | null;
  properties: Record<string, string[]>;
  operations: string[];
  versionPolicy: 'explicit';
}
export interface TokenReceipt {
  tokenId: string;
  scopeRid: string;
  scopeName: string;
  createdBy: string;
  createdAt: string;
  expiresAt?: string;
  revoked: boolean;
}
export interface ConsumerGrant extends Grant {
  scopeRid?: string;
  scopeName?: string;
}
export interface ScopeTokenImpact {
  tokenId: string;
  scopeRid: string;
  createdBy: string | null;
  creation: 'issue' | 'rotation';
  createdAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
  status: 'active' | 'expired' | 'revoked';
}
