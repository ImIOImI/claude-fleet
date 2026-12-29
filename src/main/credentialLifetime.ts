// Short credential lifetimes for testing expiry (set_credential_lifetime). An
// agent can only ever lower a lifetime, only for its own container workspace,
// and only for a window that lapses by itself. Each provider declares what a
// short lifetime really tests: GitHub tokens are revoked at the provider; AWS
// role credentials can't be shortened below STS's 15 minutes or revoked, so only
// the expiry reported to the SDK changes (its refresh path).

export interface CredentialProviderCaps {
  /** The shortest lifetime an override can set. */
  minSeconds: number;
  /** The longest lifetime the provider issues; an override can't exceed it. */
  maxSeconds: number;
  /** A short lifetime ends access at the provider (not just the reported expiry). */
  serverExpiry: boolean;
  /** Credentials already issued can be ended early. */
  revoke: boolean;
  /** The provider's own floor, when shorter overrides only change the reported expiry. */
  serverMinSeconds?: number;
}

export const CREDENTIAL_PROVIDERS = {
  github: { minSeconds: 10, maxSeconds: 480 * 60, serverExpiry: true, revoke: true },
  aws: { minSeconds: 10, maxSeconds: 60 * 60, serverExpiry: false, revoke: false, serverMinSeconds: 900 }
} as const satisfies Record<string, CredentialProviderCaps>;

export type CredentialProvider = keyof typeof CREDENTIAL_PROVIDERS;
const PROVIDERS = Object.keys(CREDENTIAL_PROVIDERS) as CredentialProvider[];

export const DEFAULT_OVERRIDE_MINUTES = 30;
export const MAX_OVERRIDE_MINUTES = 120;

export interface CredentialLifetimeOverride {
  provider: CredentialProvider;
  seconds: number;
  /** ISO: when the override lapses. */
  until: string;
  serverExpiry: boolean;
  /** What a test with this override exercises. */
  note: string;
}

export interface CredentialLifetimeDeps {
  now?: () => number;
  /** The workspace's kind; null when it doesn't exist. */
  kind: (workspaceId: string) => Promise<string | null>;
  /** An override was set, cleared or lapsed for the workspace. */
  onChanged?: (workspaceId: string) => void;
}

const NOT_CONTAINER = 'claude-fleet: short credential lifetimes are only available in container workspaces.';

function provider(v: unknown): CredentialProvider {
  if (typeof v === 'string' && (PROVIDERS as string[]).includes(v)) return v as CredentialProvider;
  throw new Error(`claude-fleet: provider must be one of ${PROVIDERS.join(', ')}.`);
}

function noteFor(p: CredentialProvider, seconds: number): string {
  const caps: CredentialProviderCaps = CREDENTIAL_PROVIDERS[p];
  if (caps.serverExpiry) {
    return `Server-side: ${p} credentials issued while this lasts are revoked ${seconds} s after issue, so a command still using one fails and the helper says why.`;
  }
  const floor = caps.serverMinSeconds ? ` ${p} keeps them valid for at least ${Math.round(caps.serverMinSeconds / 60)} min` : '';
  return `Client-side only: the expiry reported to the SDK is ${seconds} s, so it refreshes early; the credentials themselves still work.${floor ? `${floor} and they can't be revoked.` : ''}`;
}

export function createCredentialLifetimes(deps: CredentialLifetimeDeps) {
  const now = deps.now ?? Date.now;
  const overrides = new Map<string, { seconds: number; until: number }>();
  const key = (ws: string, p: CredentialProvider): string => `${ws}\n${p}`;
  const live = (ws: string, p: CredentialProvider): { seconds: number; until: number } | null => {
    const o = overrides.get(key(ws, p));
    if (!o) return null;
    if (o.until > now()) return o;
    overrides.delete(key(ws, p));
    deps.onChanged?.(ws);
    return null;
  };
  const view = (p: CredentialProvider, o: { seconds: number; until: number }): CredentialLifetimeOverride => ({
    provider: p,
    seconds: o.seconds,
    until: new Date(o.until).toISOString(),
    serverExpiry: CREDENTIAL_PROVIDERS[p].serverExpiry,
    note: noteFor(p, o.seconds)
  });

  return {
    /** set_credential_lifetime: lower-only, temporary. */
    async set(workspaceId: string, args: { provider?: unknown; seconds?: unknown; for_minutes?: unknown }): Promise<CredentialLifetimeOverride> {
      const p = provider(args.provider);
      if ((await deps.kind(workspaceId)) !== 'container') throw new Error(NOT_CONTAINER);
      const caps: CredentialProviderCaps = CREDENTIAL_PROVIDERS[p];
      if (typeof args.seconds !== 'number' || !Number.isInteger(args.seconds) || args.seconds < 1) {
        throw new Error('claude-fleet: seconds must be a whole number of seconds.');
      }
      if (args.seconds > caps.maxSeconds) throw new Error(`claude-fleet: ${p} credentials last at most ${caps.maxSeconds} s; this tool only shortens them.`);
      const minutes = args.for_minutes === undefined ? DEFAULT_OVERRIDE_MINUTES : args.for_minutes;
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_OVERRIDE_MINUTES) {
        throw new Error(`claude-fleet: for_minutes must be 1–${MAX_OVERRIDE_MINUTES}.`);
      }
      const o = { seconds: Math.max(args.seconds, caps.minSeconds), until: now() + minutes * 60_000 };
      overrides.set(key(workspaceId, p), o);
      deps.onChanged?.(workspaceId);
      return view(p, o);
    },

    /** clear_credential_lifetime, or the app banner's Clear. */
    clear(workspaceId: string, p?: unknown): { cleared: CredentialProvider[] } {
      const which = p === undefined || p === null ? PROVIDERS : [provider(p)];
      const cleared = which.filter((x) => overrides.delete(key(workspaceId, x)));
      if (cleared.length) deps.onChanged?.(workspaceId);
      return { cleared };
    },

    /** The active override for `provider` in seconds, or null. */
    seconds(workspaceId: string, p: CredentialProvider): number | null {
      return live(workspaceId, p)?.seconds ?? null;
    },

    list(workspaceId: string): CredentialLifetimeOverride[] {
      return PROVIDERS.flatMap((p) => {
        const o = live(workspaceId, p);
        return o ? [view(p, o)] : [];
      });
    },

    /** Every workspace with an active override (the app banner). */
    all(): Array<{ workspaceId: string; overrides: CredentialLifetimeOverride[] }> {
      const ids = new Set([...overrides.keys()].map((k) => k.slice(0, k.indexOf('\n'))));
      return [...ids].map((workspaceId) => ({ workspaceId, overrides: this.list(workspaceId) })).filter((x) => x.overrides.length);
    },

    forgetWorkspace(workspaceId: string): void {
      for (const p of PROVIDERS) overrides.delete(key(workspaceId, p));
    }
  };
}

export type CredentialLifetimes = ReturnType<typeof createCredentialLifetimes>;
