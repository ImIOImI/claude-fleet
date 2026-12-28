// Ahead-of-time check that the GitHub App's installations grant what the
// workspaces' access rules will ask for: GET /user/installations (user token)
// returns each installation's `permissions`, compared per owner with
// levelPermissions of the highest live rule level for that owner.

import { githubLevelRank, liveRules, type GithubAccess, type GithubAccessLevel, type GithubPermissionWarning } from '../../preload/githubTokenTypes.js';
import { GITHUB_API, GithubScopeError, type UserTokenHttp } from './userTokens.js';
import { levelPermissions } from './tokenBroker.js';

const TIMEOUT_MS = 30_000;
const PER_PAGE = 100;
const MAX_PAGES = 10;
/** A fetched installation list is reused this long. */
export const PERMISSIONS_TTL_MS = 5 * 60_000;
/** After a failed fetch, wait this long before asking again. */
export const PERMISSIONS_RETRY_MS = 60_000;

export interface InstallationPermissions {
  /** The account (user or org) login the App is installed on. */
  account: string;
  permissions: Record<string, string>;
}

const RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

/** The App's installations the signed-in user can see, with their granted permissions. */
export async function fetchUserInstallations(baseToken: string, o: UserTokenHttp = {}): Promise<InstallationPermissions[]> {
  const out: InstallationPermissions[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await (o.fetch ?? fetch)(`${o.apiBase ?? GITHUB_API}/user/installations?per_page=${PER_PAGE}&page=${page}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'claude-fleet',
        Authorization: `Bearer ${baseToken}`
      },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (res.status !== 200) throw new GithubScopeError(res.status, 'the installation listing');
    let body: { installations?: unknown };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new GithubScopeError(res.status, 'the installation listing with a non-JSON body');
    }
    if (!Array.isArray(body?.installations)) throw new GithubScopeError(res.status, 'the installation listing with an unexpected body');
    for (const raw of body.installations as Array<Record<string, unknown>>) {
      const account = (raw?.account as { login?: unknown } | null)?.login;
      const perms = raw?.permissions;
      if (typeof account !== 'string' || !perms || typeof perms !== 'object') continue;
      const permissions = Object.fromEntries(Object.entries(perms as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
      out.push({ account, permissions });
    }
    if (body.installations.length < PER_PAGE) break;
  }
  return out;
}

/** The highest live rule level per lowercased owner, across every workspace. */
export function ownerLevels(accesses: ReadonlyArray<GithubAccess | undefined | null>, now: number): Map<string, GithubAccessLevel> {
  const m = new Map<string, GithubAccessLevel>();
  for (const a of accesses) {
    for (const r of liveRules(a, now)) {
      const owner = r.pattern.slice(0, r.pattern.indexOf('/')).toLowerCase();
      const cur = m.get(owner);
      if (!cur || githubLevelRank(r.level) > githubLevelRank(cur)) m.set(owner, r.level);
    }
  }
  return m;
}

export const permissionFix = (missing: GithubPermissionWarning['missing']): string =>
  `Add ${missing.map((p) => `${p.permission}: ${p.level}`).join(', ')} to the App, then accept the change on the installation.`;

/** One warning per installation whose owner has rules needing permissions it lacks. Installations no rule names are skipped. */
export function missingPermissions(installations: readonly InstallationPermissions[], levels: ReadonlyMap<string, GithubAccessLevel>): GithubPermissionWarning[] {
  const out: GithubPermissionWarning[] = [];
  for (const inst of installations) {
    const level = levels.get(inst.account.toLowerCase());
    if (!level) continue;
    const missing: GithubPermissionWarning['missing'] = [];
    for (const [permission, need] of Object.entries(levelPermissions(level))) {
      // Every GitHub App has metadata: read.
      if (permission === 'metadata') continue;
      if ((RANK[inst.permissions[permission] ?? ''] ?? 0) < (RANK[need] ?? 0)) missing.push({ permission, level: need as 'read' | 'write' });
    }
    if (!missing.length) continue;
    out.push({
      account: inst.account,
      level,
      missing,
      message: `The GitHub App installation on ${inst.account} doesn't grant ${missing.map((p) => `${p.permission}: ${p.level}`).join(', ')}, which ${level} rules for ${inst.account} need. ${permissionFix(missing)}`
    });
  }
  return out;
}

export interface AppPermissionCheckDeps {
  /** Fetches with the signed-in user's base token; throws when there is none. */
  installations(): Promise<InstallationPermissions[]>;
  accesses(): Promise<ReadonlyArray<GithubAccess | undefined | null>>;
  /** A background fetch finished with a different result. */
  onUpdated(): void;
  /** Never given a token. */
  onError?(err: unknown): void;
  now?: () => number;
}

type Cached = { at: number; ok: true; installations: InstallationPermissions[] } | { at: number; ok: false };

/** Cached installation permissions. `warnings` never waits on GitHub: a stale or missing cache starts a background fetch. */
export function createAppPermissionCheck(deps: AppPermissionCheckDeps) {
  const now = deps.now ?? Date.now;
  let cached: Cached | null = null;
  let inflight: Promise<void> | null = null;
  let generation = 0;

  const fresh = (c: Cached | null): boolean => !!c && now() - c.at < (c.ok ? PERMISSIONS_TTL_MS : PERMISSIONS_RETRY_MS);

  function refresh(): Promise<void> {
    if (inflight) return inflight;
    const gen = generation;
    const p: Promise<void> = deps
      .installations()
      .then(
        (installations): Cached => ({ at: now(), ok: true, installations }),
        (err: unknown): Cached => {
          deps.onError?.(err);
          return { at: now(), ok: false };
        }
      )
      .then((next) => {
        if (gen !== generation) return;
        const changed = JSON.stringify(next.ok ? next.installations : null) !== JSON.stringify(cached?.ok ? cached.installations : null);
        cached = next;
        if (changed) deps.onUpdated();
      })
      .finally(() => {
        if (inflight === p) inflight = null;
      });
    inflight = p;
    return p;
  }

  return {
    /** Warnings from the cached installations and the rules as they are now; [] until the first fetch lands. */
    async warnings(): Promise<GithubPermissionWarning[]> {
      if (!fresh(cached)) void refresh();
      const c = cached;
      if (!c?.ok) return [];
      return missingPermissions(c.installations, ownerLevels(await deps.accesses(), now()));
    },
    /** The sign-in, client ID or secret changed: drop the cache and any fetch in flight. */
    invalidate(): void {
      generation++;
      cached = null;
      inflight = null;
    },
    refresh
  };
}

export type AppPermissionCheck = ReturnType<typeof createAppPermissionCheck>;
