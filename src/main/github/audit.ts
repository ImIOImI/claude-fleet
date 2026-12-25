// The errors-table row for one workspace token event: who (login), which
// workspace, repo and level, and when it was issued and revoked. Never a token.

import type { TokenBrokerLogEntry } from './tokenBroker.js';

export interface GithubAuditRow {
  source: 'main';
  type: 'github-token';
  level: 'warn' | 'info';
  message: string;
  workspaceId: string;
  extra: Record<string, string>;
}

const iso = (ms: number | undefined): string | undefined => (ms === undefined ? undefined : new Date(ms).toISOString());

export function auditRow(e: TokenBrokerLogEntry): GithubAuditRow {
  const warn = e.outcome === 'refused' || e.outcome === 'error' || e.outcome === 'revoke-failed';
  const fields: Record<string, string | undefined> = {
    repo: e.repo,
    outcome: e.outcome,
    code: e.code,
    login: e.login,
    level: e.level,
    issuedAt: iso(e.issuedAt),
    revokedAt: iso(e.revokedAt),
    expiresAt: iso(e.expiresAt),
    cause: e.cause,
    attempt: e.attempt === undefined ? undefined : String(e.attempt),
    retry: e.retry
  };
  return {
    source: 'main',
    type: 'github-token',
    level: warn ? 'warn' : 'info',
    message: `github token for ${e.repo}${e.login ? ` as ${e.login}` : ''}: ${e.outcome}${e.code ? ` (${e.code})` : ''}${e.cause ? ` [${e.cause}]` : ''}`,
    workspaceId: e.workspaceId,
    extra: Object.fromEntries(Object.entries(fields).filter((x): x is [string, string] => x[1] !== undefined))
  };
}
