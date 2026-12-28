// The errors-table row for one network access request, approval, denial, timeout, grant expiry or revoke.

import { accessRow, isoOf, type AccessAuditRow } from '../access/audit.js';
import type { NetworkAuditEntry } from './accessRequests.js';

export function networkAuditRow(e: NetworkAuditEntry): AccessAuditRow {
  const fields: Record<string, string | undefined> = {
    destination: e.destination,
    subject: e.subject,
    outcome: e.outcome,
    category: e.category,
    duration: e.duration,
    patterns: e.patterns?.join(' '),
    reason: e.reason,
    login: e.login,
    expiresAt: isoOf(e.expiresAt),
    by: e.by,
    source: e.source,
    code: e.code
  };
  const forWhom = e.subject === 'containers' ? ' for containers' : '';
  const scope = e.patterns && e.patterns.join(', ') !== e.destination ? ` (${e.patterns.join(', ')})` : '';
  const message = `network access ${e.outcome} for ${e.destination}${forWhom}${scope}${e.duration ? ` for ${e.duration}` : ''}${e.login ? ` by ${e.login}` : ''}`;
  return accessRow('network', e.outcome === 'refused' || e.outcome === 'denied' ? 'warn' : 'info', message, e.workspaceId, fields);
}
