// The errors-table row shape for access-request audit events of either kind.

import type { AccessKind } from '../../preload/accessRequests.js';

export interface AccessAuditRow<T extends string = `${AccessKind}-access`> {
  source: 'main';
  type: T;
  level: 'warn' | 'info';
  message: string;
  workspaceId: string;
  extra: Record<string, string>;
}

export const isoOf = (ms: number | undefined | null): string | undefined => (ms === undefined || ms === null ? undefined : new Date(ms).toISOString());

/** `extra` without the undefined fields. */
export function auditExtra(fields: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(fields).filter((x): x is [string, string] => x[1] !== undefined));
}

export function accessRow(kind: AccessKind, level: 'warn' | 'info', message: string, workspaceId: string, fields: Record<string, string | undefined>): AccessAuditRow {
  return { source: 'main', type: `${kind}-access`, level, message, workspaceId, extra: auditExtra(fields) };
}
