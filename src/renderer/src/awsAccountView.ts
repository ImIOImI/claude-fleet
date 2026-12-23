// Pure copy and draft handling for Settings → Account → AWS.
import type { AwsSignInSettings, AwsSignInStart } from '../../preload/awsTypes';

export const EMPTY_AWS_DRAFT: AwsSignInSettings = { startUrl: '', ssoRegion: '', baseAccountId: '', basePermissionSet: '' };

/** "7h 42m", "12m", or "less than a minute". */
export function timeLeft(expiresAt: number, now: number): string {
  const m = Math.floor((expiresAt - now) / 60_000);
  if (m < 1) return 'less than a minute';
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}h ${m % 60}m` : `${m}m`;
}

export function sessionLine(sessionExpiresAt: number | null, now: number): string {
  if (sessionExpiresAt === null) return 'session renews until Identity Center ends it';
  return sessionExpiresAt > now ? `session ends in ${timeLeft(sessionExpiresAt, now)}` : 'session ended';
}

export function trimDraft(d: AwsSignInSettings): AwsSignInSettings {
  return {
    startUrl: d.startUrl.trim(),
    ssoRegion: d.ssoRegion.trim(),
    baseAccountId: d.baseAccountId.trim(),
    basePermissionSet: d.basePermissionSet.trim()
  };
}

/** Save is offered when every field is filled and something changed. Main validates. */
export function canSaveDraft(draft: AwsSignInSettings, saved: AwsSignInSettings): boolean {
  const d = trimDraft(draft);
  const s = trimDraft(saved);
  const filled = Object.values(d).every((v) => v !== '');
  const changed = (Object.keys(d) as (keyof AwsSignInSettings)[]).some((k) => d[k] !== s[k]);
  return filled && changed;
}

/** A new start URL or region ends the current sign-in. */
export function draftSignsOut(draft: AwsSignInSettings, saved: AwsSignInSettings): boolean {
  const d = trimDraft(draft);
  const s = trimDraft(saved);
  return d.startUrl !== s.startUrl || d.ssoRegion !== s.ssoRegion;
}

export function signInPage(f: Pick<AwsSignInStart, 'verificationUri' | 'verificationUriComplete'>): string {
  return f.verificationUriComplete ?? f.verificationUri;
}
