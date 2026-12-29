// The errors-table row for one workspace token event: who (login), which
// workspace, repo and level, and when it was issued and revoked. Never a token.

import type { TokenBrokerLogEntry } from './tokenBroker.js';
import type { AccessAuditEntry } from './accessRequests.js';
import { accessRow } from '../access/audit.js';

export interface GithubAuditRow {
  source: 'main';
  type: 'github-token' | 'github-access';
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
    githubMessage: e.githubMessage,
    attempt: e.attempt === undefined ? undefined : String(e.attempt),
    lifetimeMinutes: e.lifetimeMinutes === undefined ? undefined : String(e.lifetimeMinutes),
    lifetimeSeconds: e.lifetimeSeconds === undefined ? undefined : String(e.lifetimeSeconds),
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

/** The errors-table row for one access request, approval, denial, timeout, grant expiry or revoke. */
export function accessAuditRow(e: AccessAuditEntry): GithubAuditRow {
  const fields: Record<string, string | undefined> = {
    repo: e.repo,
    outcome: e.outcome,
    level: e.level,
    duration: e.duration,
    pattern: e.pattern,
    toggles: e.toggles,
    visibility: e.visibility,
    op: e.op,
    reason: e.reason,
    login: e.login,
    expiresAt: iso(e.expiresAt),
    by: e.by,
    code: e.code,
    lifetimeMinutes: e.lifetimeMinutes === undefined ? undefined : String(e.lifetimeMinutes)
  };
  const message = `github access ${e.outcome} for ${e.repo}${e.pattern && e.pattern !== e.repo ? ` (${e.pattern})` : ''}${e.duration ? ` for ${e.duration}` : ''}${e.login ? ` by ${e.login}` : ''}`;
  return accessRow('github', e.outcome === 'refused' || e.outcome === 'denied' ? 'warn' : 'info', message, e.workspaceId, fields) as GithubAuditRow;
}
