// Pure rules for the token lifetime fields (Settings → Account → GitHub and the
// workspace form): text drafts to a validated override, and minute labels.
import { validateGithubTokenLifetime, type GithubTokenLifetimeOverride } from '../../preload/githubTokenTypes';

export interface LifetimeDraft {
  minutes: string;
  agentMaxMinutes: string;
}

export type LifetimeParse = { ok: true; value: GithubTokenLifetimeOverride } | { ok: false; error: string };

const field = (s: string): number | undefined | null => {
  const t = s.trim();
  if (!t) return undefined;
  return /^\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

/** Empty fields inherit; the rest must pass the same validation main applies. */
export function lifetimeFromDraft(d: LifetimeDraft): LifetimeParse {
  const minutes = field(d.minutes);
  const agentMaxMinutes = field(d.agentMaxMinutes);
  if (minutes === null || agentMaxMinutes === null) return { ok: false, error: 'Token lifetimes are whole minutes' };
  try {
    return { ok: true, value: validateGithubTokenLifetime({ minutes, agentMaxMinutes }) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export function draftFromLifetime(v: GithubTokenLifetimeOverride | undefined | null): LifetimeDraft {
  return { minutes: v?.minutes !== undefined ? String(v.minutes) : '', agentMaxMinutes: v?.agentMaxMinutes !== undefined ? String(v.agentMaxMinutes) : '' };
}

export function sameLifetime(a: GithubTokenLifetimeOverride | undefined | null, b: GithubTokenLifetimeOverride | undefined | null): boolean {
  return a?.minutes === b?.minutes && a?.agentMaxMinutes === b?.agentMaxMinutes;
}

export function minutesLabel(m: number): string {
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (!h) return `${m} min`;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}
