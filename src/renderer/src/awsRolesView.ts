// Pure display and draft handling for the Settings → Account → AWS roles table.
import type { AwsRoleView } from '../../preload/awsTypes';

export interface RoleDraft {
  name: string;
  roleArn: string;
  region: string;
  /** As typed: "1h", "45m", or minutes. */
  duration: string;
}

export const EMPTY_ROLE_DRAFT: RoleDraft = { name: '', roleArn: '', region: 'us-east-1', duration: '1h' };

/** 3600 → "1h", 2700 → "45m", 5400 → "1h 30m". */
export function formatDuration(sec: number): string {
  const m = Math.round(sec / 60);
  const h = Math.floor(m / 60);
  if (h && m % 60) return `${h}h ${m % 60}m`;
  return h ? `${h}h` : `${m}m`;
}

/** "1h", "45m", "45" (minutes), "1h 30m" → seconds; null when unparseable. */
export function parseDuration(raw: string): number | null {
  const s = raw.trim().toLowerCase();
  const m = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?$/.exec(s);
  if (m && (m[1] || m[2])) return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60;
  if (/^\d+$/.test(s)) return Number(s) * 60;
  return null;
}

export function draftFromRole(r: AwsRoleView): RoleDraft {
  return { name: r.name, roleArn: r.roleArn, region: r.region, duration: formatDuration(r.durationSec) };
}

/** The role to send, or an error for the duration (main validates the rest). */
export function roleFromDraft(d: RoleDraft): { role: AwsRoleView } | { error: string } {
  const durationSec = parseDuration(d.duration);
  if (durationSec === null) return { error: 'Enter a duration like 1h or 45m.' };
  return { role: { name: d.name.trim(), roleArn: d.roleArn.trim(), region: d.region.trim(), durationSec } };
}

export function usedByLabel(n: number): string {
  if (n === 0) return 'unused';
  return n === 1 ? '1 workspace' : `${n} workspaces`;
}

/** Splits an ARN around its 12-digit account so the account can be emphasized. */
export function arnParts(arn: string): { before: string; account: string; after: string } {
  const m = /^(arn:[^:]+:iam::)(\d{12})(:.*)$/.exec(arn);
  return m ? { before: m[1], account: m[2], after: m[3] } : { before: arn, account: '', after: '' };
}
