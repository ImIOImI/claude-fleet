// Repository visibility for rule toggles, and per-owner listings for the form's
// "Covers now": GitHub reads with the signed-in user's base token (never a
// scoped token, never sent to the renderer), cached for VISIBILITY_TTL_MS. A
// refresh that finds a different visibility is reported so outstanding tokens
// it no longer allows can be revoked.

import { githubPatternMatches, type GithubRuleCoverage, type RepoVisibility } from '../../preload/githubTokenTypes.js';
import { GITHUB_API, GithubScopeError, type UserTokenHttp } from './userTokens.js';

export const VISIBILITY_TTL_MS = 10 * 60_000;
/** A failed lookup (403/404/5xx/rate limit/network) is replayed this long, so a looping agent can't spend the user's API quota. */
export const VISIBILITY_FAILURE_TTL_MS = 60_000;
export const MAX_OWNER_REPOS = 1000;
const TIMEOUT_MS = 15_000;

function bearer(baseToken: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'claude-fleet',
    Authorization: `Bearer ${baseToken}`
  };
}

function visibilityOf(j: { visibility?: unknown; private?: unknown }): RepoVisibility | null {
  if (j.visibility === 'public' || j.visibility === 'private' || j.visibility === 'internal') return j.visibility;
  return typeof j.private === 'boolean' ? (j.private ? 'private' : 'public') : null;
}

/** Throws GithubScopeError on anything but a 200 with a readable body; the message never carries the token. */
export async function fetchRepoVisibility(baseToken: string, repo: string, o: UserTokenHttp = {}): Promise<RepoVisibility> {
  const slash = repo.indexOf('/');
  const path = `/repos/${encodeURIComponent(repo.slice(0, slash))}/${encodeURIComponent(repo.slice(slash + 1))}`;
  const res = await (o.fetch ?? fetch)(`${o.apiBase ?? GITHUB_API}${path}`, { headers: bearer(baseToken), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status !== 200) throw new GithubScopeError(res.status, 'the repository visibility request');
  let j: { visibility?: unknown; private?: unknown };
  try {
    j = (await res.json()) as typeof j;
  } catch {
    throw new GithubScopeError(res.status, 'the repository visibility request with a non-JSON body');
  }
  const vis = visibilityOf(j);
  if (!vis) throw new GithubScopeError(res.status, 'the repository visibility request without a visibility');
  return vis;
}

export interface OwnerRepos {
  repos: Array<{ name: string; visibility: RepoVisibility }>;
  truncated: boolean;
}

/**
 * The owner's repositories the signed-in user can see, up to MAX_OWNER_REPOS:
 * their own via /user/repos (includes private), an org's via /orgs/{o}/repos,
 * another user's via /users/{o}/repos.
 */
export async function listOwnerRepos(baseToken: string, owner: string, login: string | null, o: UserTokenHttp = {}): Promise<OwnerRepos> {
  const api = o.apiBase ?? GITHUB_API;
  const get = (url: string): Promise<Response> => (o.fetch ?? fetch)(url, { headers: bearer(baseToken), signal: AbortSignal.timeout(TIMEOUT_MS) });
  const e = encodeURIComponent(owner);
  let url: string | null =
    login && login.toLowerCase() === owner.toLowerCase() ? `${api}/user/repos?affiliation=owner&per_page=100` : `${api}/orgs/${e}/repos?type=all&per_page=100`;
  let res = await get(url);
  if (res.status === 404 && url.includes('/orgs/')) {
    url = `${api}/users/${e}/repos?type=all&per_page=100`;
    res = await get(url);
  }
  const repos: OwnerRepos['repos'] = [];
  for (;;) {
    if (res.status !== 200) throw new GithubScopeError(res.status, 'the repository listing');
    let items: unknown;
    try {
      items = await res.json();
    } catch {
      throw new GithubScopeError(res.status, 'the repository listing with a non-JSON body');
    }
    if (!Array.isArray(items)) throw new GithubScopeError(res.status, 'the repository listing with an unexpected body');
    for (const it of items as Array<{ full_name?: unknown; visibility?: unknown; private?: unknown }>) {
      const vis = visibilityOf(it);
      if (typeof it.full_name === 'string' && vis) repos.push({ name: it.full_name, visibility: vis });
    }
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1] ?? null;
    if (repos.length >= MAX_OWNER_REPOS) return { repos: repos.slice(0, MAX_OWNER_REPOS), truncated: repos.length > MAX_OWNER_REPOS || next !== null };
    if (!next || !next.startsWith(api)) return { repos, truncated: false };
    res = await get(next);
  }
}

/** GitHub answered with an error or couldn't be reached; not a local "not signed in". */
function isGithubFailure(err: unknown): boolean {
  if (err instanceof GithubScopeError) return true;
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'TypeError' || name === 'AbortError' || name === 'TimeoutError';
}

export class RepoVisibilityCache {
  private readonly cache = new Map<string, { vis: RepoVisibility; at: number }>();
  private readonly inFlight = new Map<string, Promise<RepoVisibility>>();
  private readonly failed = new Map<string, { err: unknown; at: number }>();
  private readonly now: () => number;

  constructor(private readonly o: { now?: () => number; onChange?: (repo: string, prev: RepoVisibility, next: RepoVisibility) => void } = {}) {
    this.now = o.now ?? Date.now;
  }

  /** Records a visibility learned elsewhere (an owner listing). */
  put(repo: string, vis: RepoVisibility): void {
    this.record(repo.toLowerCase(), vis);
  }

  /** The cached visibility while fresh, else null. */
  peek(repo: string): RepoVisibility | null {
    const c = this.cache.get(repo.toLowerCase());
    return c && this.now() - c.at < VISIBILITY_TTL_MS ? c.vis : null;
  }

  get(repo: string, lookup: () => Promise<RepoVisibility>): Promise<RepoVisibility> {
    const key = repo.toLowerCase();
    const fresh = this.peek(key);
    if (fresh) return Promise.resolve(fresh);
    const f = this.failed.get(key);
    if (f && this.now() - f.at < VISIBILITY_FAILURE_TTL_MS) return Promise.reject(f.err);
    const running = this.inFlight.get(key);
    if (running) return running;
    const p = lookup()
      .then(
        (vis) => (this.record(key, vis), vis),
        (err: unknown) => {
          if (isGithubFailure(err)) this.failed.set(key, { err, at: this.now() });
          throw err;
        }
      )
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }

  private record(key: string, vis: RepoVisibility): void {
    this.failed.delete(key);
    const prev = this.cache.get(key)?.vis;
    this.cache.set(key, { vis, at: this.now() });
    if (!prev || prev === vis) return;
    try {
      this.o.onChange?.(key, prev, vis);
    } catch {
      /* a listener never fails a lookup */
    }
  }
}

/** Owner listings, cached per owner; every listed repo also refreshes the visibility cache. */
export class OwnerReposCache {
  private readonly cache = new Map<string, OwnerRepos & { checkedAt: number }>();
  private readonly inFlight = new Map<string, Promise<OwnerRepos & { checkedAt: number }>>();
  private readonly now: () => number;

  constructor(private readonly o: { now?: () => number; visibility?: RepoVisibilityCache }) {
    this.now = o.now ?? Date.now;
  }

  get(owner: string, list: () => Promise<OwnerRepos>): Promise<OwnerRepos & { checkedAt: number }> {
    const key = owner.toLowerCase();
    const c = this.cache.get(key);
    if (c && this.now() - c.checkedAt < VISIBILITY_TTL_MS) return Promise.resolve(c);
    const running = this.inFlight.get(key);
    if (running) return running;
    const p = list()
      .then((r) => {
        const entry = { ...r, checkedAt: this.now() };
        this.cache.set(key, entry);
        for (const x of r.repos) this.o.visibility?.put(x.name, x.visibility);
        return entry;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }
}

/** github:ruleCoverage: the cached owner listing filtered to `pattern`; failures become a message, never a token. */
export function createRuleCoverage(o: { cache: OwnerReposCache; list: (owner: string) => Promise<OwnerRepos> }) {
  return async (pattern: string): Promise<GithubRuleCoverage> => {
    const owner = pattern.slice(0, pattern.indexOf('/'));
    try {
      const r = await o.cache.get(owner, () => o.list(owner));
      return { ok: true, repos: r.repos.filter((x) => githubPatternMatches(pattern, x.name)), truncated: r.truncated, checkedAt: r.checkedAt };
    } catch (err) {
      const status = (err as { githubStatus?: unknown })?.githubStatus;
      const message =
        typeof status === 'number'
          ? `GitHub answered ${status} listing ${owner}'s repositories.`
          : err instanceof Error && !/gh[a-z]_/i.test(err.message)
            ? err.message.slice(0, 200)
            : `Couldn't list ${owner}'s repositories.`;
      return { ok: false, message };
    }
  };
}
