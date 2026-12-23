// config.json `aws` block: parsing (untrusted JSON on disk) and validation of
// the sign-in fields. Pure.

import type { AwsRoleEntry, AwsSettings } from './types.js';
import type { AwsSignInSettings } from '../../preload/awsTypes.js';

export const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
export const AWS_ACCOUNT_RE = /^\d{12}$/;
/** IAM Identity Center permission set names. */
export const AWS_PERMISSION_SET_RE = /^[\w+=,.@-]{1,32}$/;
const MAX_URL = 512;

export function emptyAwsSettings(): AwsSettings {
  return { startUrl: '', ssoRegion: '', baseAccountId: '', basePermissionSet: '', roles: [] };
}

function startUrlError(v: string): string | null {
  if (!v) return 'Enter the AWS access portal URL.';
  if (v.length > MAX_URL) return 'The AWS access portal URL is too long.';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return 'The AWS access portal URL is not a valid URL.';
  }
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return 'The AWS access portal URL must be an https:// URL.';
  return null;
}

/** Field → message for every invalid field; empty when valid. */
export function awsSignInSettingsErrors(s: AwsSignInSettings): Partial<Record<keyof AwsSignInSettings, string>> {
  const out: Partial<Record<keyof AwsSignInSettings, string>> = {};
  const url = startUrlError(s.startUrl);
  if (url) out.startUrl = url;
  if (!AWS_REGION_RE.test(s.ssoRegion)) out.ssoRegion = 'Enter an AWS region, like us-east-1.';
  if (!AWS_ACCOUNT_RE.test(s.baseAccountId)) out.baseAccountId = 'Enter a 12-digit AWS account ID.';
  if (!AWS_PERMISSION_SET_RE.test(s.basePermissionSet)) {
    out.basePermissionSet = "Enter a permission set name: 1-32 letters, digits or + = , . @ _ -.";
  }
  return out;
}

export function isAwsConfigured(s: AwsSignInSettings | null): s is AwsSignInSettings {
  return !!s && Object.keys(awsSignInSettingsErrors(s)).length === 0;
}

/** Throws on a non-object or any invalid field; trims strings. */
export function validateAwsSignInSettings(raw: unknown): AwsSignInSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid AWS settings');
  const o = raw as Record<string, unknown>;
  const str = (k: keyof AwsSignInSettings): string => {
    const v = o[k];
    if (typeof v !== 'string') throw new Error('invalid AWS settings');
    return v.trim();
  };
  const s: AwsSignInSettings = {
    startUrl: str('startUrl'),
    ssoRegion: str('ssoRegion'),
    baseAccountId: str('baseAccountId'),
    basePermissionSet: str('basePermissionSet')
  };
  const errs = Object.values(awsSignInSettingsErrors(s));
  if (errs.length) throw new Error(errs[0]);
  return s;
}

function parseRole(v: unknown): AwsRoleEntry | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.name !== 'string' || typeof r.roleArn !== 'string' || typeof r.region !== 'string') return null;
  if (typeof r.durationSec !== 'number' || !Number.isFinite(r.durationSec)) return null;
  return { name: r.name, roleArn: r.roleArn, region: r.region, durationSec: r.durationSec };
}

/** Keeps each sign-in field only if it's a string (validity is checked where it's used). */
export function parseAwsConfig(v: unknown): AwsSettings | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const s = (x: unknown): string => (typeof x === 'string' ? x.trim() : '');
  return {
    startUrl: s(o.startUrl),
    ssoRegion: s(o.ssoRegion),
    baseAccountId: s(o.baseAccountId),
    basePermissionSet: s(o.basePermissionSet),
    roles: Array.isArray(o.roles) ? o.roles.map(parseRole).filter((r): r is AwsRoleEntry => r !== null) : []
  };
}
