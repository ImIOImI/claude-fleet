// Pure rules for a workspace's AWS roles: the form picker, the rail's AWS
// section and the AWS signed-out banner. Index 0 of a role list is the default.
import type { AwsRoleView, AwsStatus, AwsWorkspaceRoleView } from '../../preload/awsTypes';
import { timeLeft } from './awsAccountView';

export function addRole(roles: readonly string[], name: string): string[] {
  return roles.includes(name) ? [...roles] : [...roles, name];
}

export function removeRole(roles: readonly string[], name: string): string[] {
  return roles.filter((r) => r !== name);
}

export function makeDefault(roles: readonly string[], name: string): string[] {
  if (!roles.includes(name)) return [...roles];
  return [name, ...roles.filter((r) => r !== name)];
}

/** Drag `from` onto the slot of `to`; out-of-range indexes leave the list as is. */
export function moveRole(roles: readonly string[], from: number, to: number): string[] {
  const out = [...roles];
  if (from === to || from < 0 || to < 0 || from >= out.length || to >= out.length) return out;
  const [r] = out.splice(from, 1);
  out.splice(to, 0, r);
  return out;
}

export function sameRoles(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((r, i) => r === y[i]);
}

/**
 * The form's `awsRoles` to save. Edit forms send them only when the user changed
 * them, so an unchanged form can't revert a write made while it was open.
 */
export function formAwsRoles(mode: 'create' | 'edit', opened: readonly string[], current: readonly string[]): string[] | undefined {
  return mode === 'create' || !sameRoles(opened, current) ? [...current] : undefined;
}

/** The rail's current assignment, or null until rows for `workspaceId` have loaded. */
export function railNames(loaded: { workspaceId: string; rows: readonly Pick<AwsWorkspaceRoleView, 'name'>[] } | null, workspaceId: string): string[] | null {
  return loaded?.workspaceId === workspaceId ? loaded.rows.map((r) => r.name) : null;
}

/** Catalog entries not yet assigned, in catalog order. */
export function availableRoles<R extends Pick<AwsRoleView, 'name'>>(catalog: readonly R[], assigned: readonly string[]): R[] {
  const set = new Set(assigned);
  return catalog.filter((r) => !set.has(r.name));
}

/** The 12-digit account in a role ARN, or ''. */
export function arnAccount(arn: string): string {
  return /^arn:[^:]+:iam::(\d{12}):role\//.exec(arn)?.[1] ?? '';
}

export function ago(at: number, now: number): string {
  const m = Math.floor((now - at) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

/** The right-hand line of a rail row. `stale`: signed out, so new requests fail. */
export function roleWhen(r: Pick<AwsWorkspaceRoleView, 'lastUsedAt' | 'credsExpireAt'>, signedIn: boolean, now: number): { text: string; stale: boolean } {
  if (signedIn) return { text: r.lastUsedAt !== null ? `used ${ago(r.lastUsedAt, now)}` : 'not used yet', stale: false };
  if (r.credsExpireAt !== null && r.credsExpireAt > now) return { text: `creds ${timeLeft(r.credsExpireAt, now)} left`, stale: true };
  return { text: r.credsExpireAt !== null || r.lastUsedAt !== null ? 'expired' : 'not used yet', stale: true };
}

/** The rail header's session state. */
export function railSession(s: Pick<AwsStatus, 'configured' | 'signedIn' | 'sessionExpiresAt'> | null, now: number): { text: string; signedIn: boolean } | null {
  if (!s) return null;
  if (!s.signedIn) return { text: s.configured ? 'signed out' : 'not set up', signedIn: false };
  if (s.sessionExpiresAt === null || s.sessionExpiresAt <= now) return { text: 'signed in', signedIn: true };
  return { text: timeLeft(s.sessionExpiresAt, now), signedIn: true };
}

type RolesWorkspace = { kind: string; state: string; awsRoles?: string[] };

export function hasAwsRoles(w: RolesWorkspace | null | undefined): boolean {
  return !!w && w.kind === 'container' && (w.awsRoles?.length ?? 0) > 0;
}

/** Banner text, or null: AWS is set up but signed out and a non-deleted container workspace has roles. */
export function awsSignedOutBanner(s: Pick<AwsStatus, 'configured' | 'signedIn'> | null, workspaces: readonly RolesWorkspace[]): string | null {
  if (!s?.configured || s.signedIn) return null;
  const n = workspaces.filter((w) => w.state !== 'deleted' && hasAwsRoles(w)).length;
  if (n === 0) return null;
  return `AWS session ended. ${n === 1 ? '1 workspace uses' : `${n} workspaces use`} AWS roles.`;
}

export const RAIL_REFRESH_MS = 30_000;
