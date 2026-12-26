import { describe, expect, it, vi } from 'vitest';
import { createRuleCoverage, fetchRepoVisibility, listOwnerRepos, MAX_OWNER_REPOS, OwnerReposCache, RepoVisibilityCache, VISIBILITY_FAILURE_TTL_MS, VISIBILITY_TTL_MS } from './repoVisibility.js';
import { GithubScopeError } from './userTokens.js';

const res = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('fetchRepoVisibility', () => {
  it('reads visibility with the base token as a bearer', async () => {
    const f = vi.fn(async (_u: string, _i?: RequestInit) => res(200, { visibility: 'internal', private: true }));
    await expect(fetchRepoVisibility('ghu_base', 'acme/api', { fetch: f as unknown as typeof fetch })).resolves.toBe('internal');
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://api.github.com/repos/acme/api');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer ghu_base');
    f.mockResolvedValueOnce(res(200, { visibility: 'public', private: false }));
    await expect(fetchRepoVisibility('t', 'acme/api', { fetch: f as unknown as typeof fetch })).resolves.toBe('public');
    f.mockResolvedValueOnce(res(200, { private: false }));
    await expect(fetchRepoVisibility('t', 'acme/api', { fetch: f as unknown as typeof fetch })).resolves.toBe('public');
  });

  it('throws a token-free GithubScopeError on 403/404', async () => {
    for (const status of [403, 404]) {
      const f = vi.fn(async () => res(status, { message: 'Not Found' }));
      const err = await fetchRepoVisibility('ghu_base', 'acme/api', { fetch: f as unknown as typeof fetch }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GithubScopeError);
      expect((err as GithubScopeError).githubStatus).toBe(status);
      expect(String((err as Error).message)).not.toContain('ghu_base');
    }
  });
});

describe('RepoVisibilityCache', () => {
  it('caches per repo for 10 minutes, then refetches', async () => {
    let now = 0;
    const c = new RepoVisibilityCache({ now: () => now });
    const fetch = vi.fn(async () => 'public' as const);
    await c.get('acme/api', fetch);
    await c.get('ACME/api', fetch);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(c.peek('acme/api')).toBe('public');
    now += VISIBILITY_TTL_MS - 1;
    await c.get('acme/api', fetch);
    expect(fetch).toHaveBeenCalledTimes(1);
    now += 1;
    expect(c.peek('acme/api')).toBeNull();
    await c.get('acme/api', fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('replays a GitHub failure for 60 s per repo, then asks again; local errors are not cached', async () => {
    let now = 0;
    const c = new RepoVisibilityCache({ now: () => now });
    const failing = vi.fn(async () => { throw new GithubScopeError(404, 'x'); });
    for (let i = 0; i < 5; i++) await expect(c.get('o/gone', failing)).rejects.toThrow(GithubScopeError);
    expect(failing).toHaveBeenCalledTimes(1);
    const network = vi.fn(async () => { throw new TypeError('fetch failed'); });
    await expect(c.get('o/net', network)).rejects.toThrow(/fetch failed/);
    await expect(c.get('o/net', network)).rejects.toThrow(/fetch failed/);
    expect(network).toHaveBeenCalledTimes(1);
    const signedOut = vi.fn(async () => { throw new Error('Sign in to GitHub'); });
    await expect(c.get('o/x', signedOut)).rejects.toThrow();
    await expect(c.get('o/x', signedOut)).rejects.toThrow();
    expect(signedOut).toHaveBeenCalledTimes(2);
    now += VISIBILITY_FAILURE_TTL_MS;
    await expect(c.get('o/gone', async () => 'private')).resolves.toBe('private');
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight lookup', async () => {
    const c = new RepoVisibilityCache({ now: () => 0 });
    let release!: (v: 'private') => void;
    const fetch = vi.fn(() => new Promise<'private'>((r) => (release = r)));
    const a = c.get('o/r', fetch);
    const b = c.get('o/r', fetch);
    release('private');
    await expect(Promise.all([a, b])).resolves.toEqual(['private', 'private']);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports a changed visibility on refresh', async () => {
    let now = 0;
    const onChange = vi.fn();
    const c = new RepoVisibilityCache({ now: () => now, onChange });
    await c.get('o/r', async () => 'public');
    now += VISIBILITY_TTL_MS;
    await c.get('o/r', async () => 'public');
    expect(onChange).not.toHaveBeenCalled();
    now += VISIBILITY_TTL_MS;
    await c.get('o/r', async () => 'private');
    expect(onChange).toHaveBeenCalledWith('o/r', 'public', 'private');
  });
});

const page = (n: number, from: number, vis: string, next: string | null): Response =>
  new Response(JSON.stringify(Array.from({ length: n }, (_, i) => ({ full_name: `Org/r${from + i}`, visibility: vis, private: vis !== 'public' }))), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...(next ? { Link: `<${next}>; rel="next", <https://api.github.com/x?page=9>; rel="last"` } : {}) }
  });

describe('listOwnerRepos', () => {
  it('pages an org listing with the base token and returns names and visibility only', async () => {
    const f = vi.fn(async (u: string, _i?: RequestInit) =>
      u.includes('page=2') ? page(1, 100, 'internal', null) : page(100, 0, 'private', 'https://api.github.com/orgs/Org/repos?type=all&per_page=100&page=2')
    );
    const out = await listOwnerRepos('ghu_base', 'Org', 'octocat', { fetch: f as unknown as typeof fetch });
    expect(f.mock.calls[0][0]).toBe('https://api.github.com/orgs/Org/repos?type=all&per_page=100');
    expect((f.mock.calls[0][1]!.headers as Record<string, string>).Authorization).toBe('Bearer ghu_base');
    expect(out.truncated).toBe(false);
    expect(out.repos).toHaveLength(101);
    expect(out.repos[100]).toEqual({ name: 'Org/r100', visibility: 'internal' });
    expect(JSON.stringify(out)).not.toContain('ghu_base');
  });

  it("uses /user/repos for the signed-in user's own repos and /users for another user", async () => {
    const f = vi.fn(async (u: string) => (u.includes('/orgs/') ? res(404, {}) : page(1, 0, 'public', null)));
    await listOwnerRepos('t', 'OctoCat', 'octocat', { fetch: f as unknown as typeof fetch });
    expect(f.mock.calls.map((c) => c[0])).toEqual(['https://api.github.com/user/repos?affiliation=owner&per_page=100']);
    f.mockClear();
    await listOwnerRepos('t', 'someone', 'octocat', { fetch: f as unknown as typeof fetch });
    expect(f.mock.calls.map((c) => c[0])).toEqual(['https://api.github.com/orgs/someone/repos?type=all&per_page=100', 'https://api.github.com/users/someone/repos?type=all&per_page=100']);
  });

  it(`stops at ${MAX_OWNER_REPOS} repos and says it was truncated`, async () => {
    let n = 0;
    const f = vi.fn(async () => page(100, 100 * n++, 'public', `https://api.github.com/orgs/Org/repos?page=${n + 1}`));
    const out = await listOwnerRepos('t', 'Org', null, { fetch: f as unknown as typeof fetch });
    expect(out.repos).toHaveLength(MAX_OWNER_REPOS);
    expect(out.truncated).toBe(true);
    expect(f).toHaveBeenCalledTimes(10);
  });

  it('throws on a failed page', async () => {
    const f = vi.fn(async () => res(500, {}));
    await expect(listOwnerRepos('t', 'Org', null, { fetch: f as unknown as typeof fetch })).rejects.toThrow(GithubScopeError);
  });
});

describe('OwnerReposCache', () => {
  it('caches per owner for 10 minutes and feeds the visibility cache', async () => {
    let now = 0;
    const vis = new RepoVisibilityCache({ now: () => now });
    const c = new OwnerReposCache({ now: () => now, visibility: vis });
    const list = vi.fn(async () => ({ repos: [{ name: 'Org/A', visibility: 'private' as const }], truncated: false }));
    const first = await c.get('Org', list);
    expect(first.checkedAt).toBe(0);
    now = VISIBILITY_TTL_MS - 1;
    await c.get('org', list);
    expect(list).toHaveBeenCalledTimes(1);
    expect(vis.peek('org/a')).toBe('private');
    now = VISIBILITY_TTL_MS;
    expect((await c.get('org', list)).checkedAt).toBe(VISIBILITY_TTL_MS);
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe('createRuleCoverage', () => {
  it('filters the cached owner listing to the pattern and lists each owner once per TTL', async () => {
    const cache = new OwnerReposCache({ now: () => 0 });
    const list = vi.fn(async () => ({
      repos: [{ name: 'Org/svc-a', visibility: 'public' as const }, { name: 'Org/svc-b', visibility: 'internal' as const }, { name: 'Org/web', visibility: 'private' as const }],
      truncated: true
    }));
    const cover = createRuleCoverage({ cache, list });
    await expect(cover('org/svc-*')).resolves.toEqual({
      ok: true,
      repos: [{ name: 'Org/svc-a', visibility: 'public' }, { name: 'Org/svc-b', visibility: 'internal' }],
      truncated: true,
      checkedAt: 0
    });
    await expect(cover('org/*')).resolves.toMatchObject({ ok: true, repos: { length: 3 } });
    await expect(cover('org/web')).resolves.toMatchObject({ ok: true, repos: [{ name: 'Org/web' }] });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('org');
  });

  it('turns failures into a token-free message', async () => {
    const cover = createRuleCoverage({ cache: new OwnerReposCache({}), list: async () => { throw new GithubScopeError(403, 'x'); } });
    await expect(cover('o/*')).resolves.toEqual({ ok: false, message: "GitHub answered 403 listing o's repositories." });
    const leaky = createRuleCoverage({ cache: new OwnerReposCache({}), list: async () => { throw new Error('bad ghu_SECRET'); } });
    expect(JSON.stringify(await leaky('o/*'))).not.toContain('ghu_SECRET');
  });
});
