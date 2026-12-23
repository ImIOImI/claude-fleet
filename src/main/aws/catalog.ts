// The AWS role catalog (config.json `aws.roles`) and per-workspace assignments
// (manifest `awsRoles`): validation and the pure edits behind the aws:* IPC.

import {
  AWS_MAX_DURATION_SEC,
  AWS_MIN_DURATION_SEC,
  AWS_ROLE_NAME_RE,
  type AwsRoleEntry
} from './types.js';
import { AWS_REGION_RE } from './settings.js';

export const AWS_DEFAULT_DURATION_SEC = AWS_MAX_DURATION_SEC;
export const AWS_ROLE_ARN_RE = /^arn:aws(?:-[a-z]+)*:iam::(\d{12}):role\/(?:[\w+=,.@-]+\/)*([\w+=,.@-]{1,64})$/;

/** Validate one catalog entry from the renderer or disk; throws a user-facing message. */
export function validateRoleEntry(raw: unknown): AwsRoleEntry {
  if (!raw || typeof raw !== 'object') throw new Error('AWS role must be an object');
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name.trim() : '';
  if (!AWS_ROLE_NAME_RE.test(name)) {
    throw new Error(`Invalid AWS profile name "${name}": use 1-64 letters, digits, '_', '.' or '-', starting with a letter or digit`);
  }
  if (name.toLowerCase() === 'default') throw new Error('"default" is reserved: the first assigned role is written as [default]');
  const roleArn = typeof o.roleArn === 'string' ? o.roleArn.trim() : '';
  if (!AWS_ROLE_ARN_RE.test(roleArn)) {
    throw new Error(`Invalid role ARN for "${name}": expected arn:aws:iam::<12-digit account>:role/<name>`);
  }
  const region = typeof o.region === 'string' ? o.region.trim() : '';
  if (!AWS_REGION_RE.test(region)) throw new Error(`Invalid AWS region for "${name}": "${region}"`);
  const durationSec = o.durationSec === undefined || o.durationSec === null ? AWS_DEFAULT_DURATION_SEC : o.durationSec;
  if (
    typeof durationSec !== 'number' ||
    !Number.isInteger(durationSec) ||
    durationSec < AWS_MIN_DURATION_SEC ||
    durationSec > AWS_MAX_DURATION_SEC
  ) {
    throw new Error(`Invalid duration for "${name}": use ${AWS_MIN_DURATION_SEC}-${AWS_MAX_DURATION_SEC} seconds`);
  }
  return { name, roleArn, region, durationSec };
}

/** Parse `aws.roles` from disk: invalid and duplicate-name entries are dropped. */
export function sanitizeRoles(raw: unknown): AwsRoleEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AwsRoleEntry[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    try {
      const e = validateRoleEntry(r);
      if (seen.has(e.name)) continue;
      seen.add(e.name);
      out.push(e);
    } catch {
      /* dropped */
    }
  }
  return out;
}

/** Account id and role name for display (the rail, the catalog table). */
export function parseRoleArn(arn: string): { accountId: string; roleName: string } | null {
  const m = AWS_ROLE_ARN_RE.exec(arn);
  return m ? { accountId: m[1], roleName: m[2] } : null;
}

/** Manifest `awsRoles` from disk or IPC: strings matching the name rule, deduped, order kept. */
export function sanitizeAwsRoleNames(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const n of raw) {
    if (typeof n === 'string' && AWS_ROLE_NAME_RE.test(n) && !out.includes(n)) out.push(n);
  }
  return out.length ? out : undefined;
}

/** How many workspaces reference each catalog name. */
export function roleUsage(assignments: Array<{ awsRoles?: string[] }>): Map<string, number> {
  const usage = new Map<string, number>();
  for (const a of assignments) for (const n of a.awsRoles ?? []) usage.set(n, (usage.get(n) ?? 0) + 1);
  return usage;
}

export interface UpsertResult {
  roles: AwsRoleEntry[];
  /** Set when an existing entry changed its name; every manifest must follow. */
  rename: { from: string; to: string } | null;
}

/**
 * Add `raw`, or replace the entry named `previousName` (a rename when the names
 * differ). Keeps catalog order; a new entry goes last.
 */
export function upsertRole(roles: AwsRoleEntry[], raw: unknown, previousName?: string | null): UpsertResult {
  const entry = validateRoleEntry(raw);
  const prev = previousName ?? null;
  if (prev !== null && !roles.some((r) => r.name === prev)) throw new Error(`No AWS role named "${prev}"`);
  if (roles.some((r) => r.name === entry.name && r.name !== prev)) {
    throw new Error(`An AWS role named "${entry.name}" already exists`);
  }
  if (prev === null) return { roles: [...roles, entry], rename: null };
  return {
    roles: roles.map((r) => (r.name === prev ? entry : r)),
    rename: prev !== entry.name ? { from: prev, to: entry.name } : null
  };
}

/** Remove `name`; refused while any workspace uses it. */
export function removeRole(roles: AwsRoleEntry[], name: string, usage: Map<string, number>): AwsRoleEntry[] {
  if (!roles.some((r) => r.name === name)) throw new Error(`No AWS role named "${name}"`);
  const n = usage.get(name) ?? 0;
  if (n > 0) throw new Error(`AWS role "${name}" is used by ${n} workspace${n === 1 ? '' : 's'}; remove it from them first`);
  return roles.filter((r) => r.name !== name);
}

/** A manifest's `awsRoles` after a catalog rename; null when unaffected. */
export function renameInAssignment(awsRoles: string[] | undefined, from: string, to: string): string[] | null {
  if (!awsRoles?.includes(from)) return null;
  return awsRoles.map((n) => (n === from ? to : n));
}

/** Validate a workspace's new assignment against the catalog. */
export function validateAssignment(raw: unknown, roles: AwsRoleEntry[]): string[] {
  if (!Array.isArray(raw) || raw.some((n) => typeof n !== 'string')) throw new Error('AWS roles must be a list of names');
  const names = raw as string[];
  if (new Set(names).size !== names.length) throw new Error('AWS roles must not repeat');
  for (const n of names) {
    if (!roles.some((r) => r.name === n)) throw new Error(`No AWS role named "${n}" in the catalog`);
  }
  return names;
}

/** Catalog entries for a workspace's assignment, in assignment order; unknown names skipped. */
export function assignedEntries(awsRoles: string[] | undefined, roles: AwsRoleEntry[]): AwsRoleEntry[] {
  const out: AwsRoleEntry[] = [];
  for (const n of awsRoles ?? []) {
    const e = roles.find((r) => r.name === n);
    if (e) out.push(e);
  }
  return out;
}
