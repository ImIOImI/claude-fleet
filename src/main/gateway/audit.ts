// The errors-table row for one network access request, approval, denial, timeout, grant expiry or revoke.

import { accessRow, isoOf, type AccessAuditRow } from '../access/audit.js';
import type { NetworkAuditEntry } from './accessRequests.js';
import type { NetworkSubject } from '../../preload/networkPolicy.js';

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

export type TlsAuditOutcome = 'tls-exempt-added' | 'tls-exempt-removed' | 'tls-exempt-used' | 'require-tls';

export interface TlsAuditEntry {
  workspaceId: string;
  outcome: TlsAuditOutcome;
  subject: NetworkSubject;
  /** The exemption (added/removed) or the destination (used/refused). */
  pattern?: string;
  destination?: string;
  note?: string;
  login?: string;
}

/** The errors-table row for a Require TLS exemption change, use, or refusal (D290). */
export function tlsAuditRow(e: TlsAuditEntry): AccessAuditRow {
  const forWhom = e.subject === 'containers' ? ' for containers' : '';
  const by = e.login ? ` by ${e.login}` : '';
  const message =
    e.outcome === 'tls-exempt-added'
      ? `plain HTTP exemption ${e.pattern} added${forWhom}${by}`
      : e.outcome === 'tls-exempt-removed'
        ? `plain HTTP exemption ${e.pattern} removed${forWhom}${by}`
        : e.outcome === 'tls-exempt-used'
          ? `plain traffic to ${e.destination} allowed${forWhom} by an exemption from Require TLS`
          : `plain traffic to ${e.destination} refused${forWhom}: Require TLS`;
  return accessRow('network', e.outcome === 'require-tls' ? 'warn' : 'info', message, e.workspaceId, {
    outcome: e.outcome,
    subject: e.subject,
    pattern: e.pattern,
    destination: e.destination,
    note: e.note,
    login: e.login
  });
}
