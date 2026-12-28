import { describe, expect, it, vi } from 'vitest';
import {
  PERMISSIONS_RETRY_MS,
  PERMISSIONS_TTL_MS,
  createAppPermissionCheck,
  fetchUserInstallations,
  missingPermissions,
  ownerLevels,
  type InstallationPermissions
} from './appPermissions.js';
import type { GithubAccess, GithubAccessLevel } from '../../preload/githubTokenTypes.js';

const rule = (pattern: string, level: GithubAccessLevel, expiresAt: number | null = null) => ({ pattern, public: true, private: true, level, expiresAt });
const FULL_PRS = { contents: 'write', issues: 'write', metadata: 'read', pull_requests: 'write', checks: 'read', actions: 'read', statuses: 'read' };

function fakeFetch(pages: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, auth: (init.headers as Record<string, string>).Authorization });
    const p = pages.shift();
    if (!p) throw new Error('unexpected request');
    return new Response(typeof p.body === 'string' ? p.body : JSON.stringify(p.body), { status: p.status ?? 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe('fetchUserInstallations', () => {
  it('reads each installation account and permissions with the user token', async () => {
    const f = fakeFetch([
      {
        body: {
          total_count: 2,
          installations: [
            { id: 1, account: { login: 'ImIOImI' }, permissions: { contents: 'write', metadata: 'read' } },
            { id: 2, account: { login: 'acme' }, permissions: { contents: 'read', checks: 7 } },
            { id: 3, account: null, permissions: {} }
          ]
        }
      }
    ]);
    expect(await fetchUserInstallations('ghu_base', { fetch: f.fetch, apiBase: 'https://gh.test' })).toEqual([
      { account: 'ImIOImI', permissions: { contents: 'write', metadata: 'read' } },
      { account: 'acme', permissions: { contents: 'read' } }
    ]);
    expect(f.calls).toEqual([{ url: 'https://gh.test/user/installations?per_page=100&page=1', auth: 'Bearer ghu_base' }]);
  });

  it('follows full pages', async () => {
    const page = (n: number, from: number) => ({
      body: { installations: Array.from({ length: n }, (_, i) => ({ account: { login: `o${from + i}` }, permissions: {} })) }
    });
    const f = fakeFetch([page(100, 0), page(3, 100)]);
    expect(await fetchUserInstallations('ghu_base', { fetch: f.fetch, apiBase: 'https://gh.test' })).toHaveLength(103);
    expect(f.calls.map((c) => c.url)).toEqual(['https://gh.test/user/installations?per_page=100&page=1', 'https://gh.test/user/installations?per_page=100&page=2']);
  });

  it('throws a token-free GithubScopeError on a non-200 or an odd body', async () => {
    for (const p of [{ status: 401, body: { message: 'Bad credentials ghu_base' } }, { body: 'not json' }, { body: { nope: true } }]) {
      const f = fakeFetch([p]);
      const err = await fetchUserInstallations('ghu_base', { fetch: f.fetch }).catch((e: Error) => e);
      expect(err).toMatchObject({ name: 'GithubScopeError' });
      expect(String((err as Error).message)).not.toContain('ghu_base');
    }
  });
});

describe('ownerLevels', () => {
  it('keeps the highest live level per lowercased owner across workspaces', () => {
    const a: GithubAccess = { rules: [rule('acme/api', 'write'), rule('ImIOImI/*', 'read'), rule('old/x', 'write-ci', 5)] };
    const b: GithubAccess = { rules: [rule('acme/*', 'write-prs'), rule('imioimi/fleet', 'write')] };
    const m = ownerLevels([a, b, undefined], 10);
    expect(Object.fromEntries(m)).toEqual({ acme: 'write-prs', imioimi: 'write' });
  });
});

describe('missingPermissions', () => {
  const inst = (account: string, permissions: Record<string, string>): InstallationPermissions => ({ account, permissions });

  it('names an installation lacking statuses: read for write-prs rules, with the fix', () => {
    const { statuses: _drop, ...noStatuses } = FULL_PRS;
    const w = missingPermissions([inst('acme', noStatuses)], new Map([['acme', 'write-prs']]));
    expect(w).toEqual([
      {
        account: 'acme',
        level: 'write-prs',
        missing: [{ permission: 'statuses', level: 'read' }],
        message:
          "The GitHub App installation on acme doesn't grant statuses: read, which write-prs rules for acme need. " +
          'Add statuses: read to the App, then accept the change on the installation.'
      }
    ]);
  });

  it('counts a lower level as missing and a higher one as enough; metadata is implied', () => {
    const w = missingPermissions([inst('acme', { contents: 'read', issues: 'admin', pull_requests: 'read' })], new Map([['acme', 'write']]));
    expect(w[0].missing).toEqual([{ permission: 'contents', level: 'write' }]);
  });

  it('warns about nothing when the installation grants enough or no rule names its account', () => {
    expect(missingPermissions([inst('acme', FULL_PRS), inst('other', {})], new Map([['acme', 'write-prs']]))).toEqual([]);
  });

  it('matches the account case-insensitively and asks write-ci for workflows and actions: write', () => {
    const w = missingPermissions([inst('ImIOImI', FULL_PRS)], new Map([['imioimi', 'write-ci']]));
    expect(w[0].missing).toEqual([
      { permission: 'actions', level: 'write' },
      { permission: 'workflows', level: 'write' }
    ]);
  });
});

describe('createAppPermissionCheck', () => {
  function rig(results: Array<InstallationPermissions[] | Error>) {
    let t = 0;
    const installations = vi.fn(async () => {
      const r = results.shift();
      if (!r) throw new Error('unexpected fetch');
      if (r instanceof Error) throw r;
      return r;
    });
    const onUpdated = vi.fn();
    const onError = vi.fn();
    const access: GithubAccess = { rules: [rule('acme/*', 'write-prs')] };
    const check = createAppPermissionCheck({ installations, accesses: async () => [access], onUpdated, onError, now: () => t });
    return { check, installations, onUpdated, onError, advance: (ms: number) => (t += ms) };
  }
  const LACKING = [{ account: 'acme', permissions: { ...FULL_PRS, statuses: '' } }];

  it('never waits on GitHub: the first call starts a fetch, the next one reports it', async () => {
    const r = rig([LACKING]);
    expect(await r.check.warnings()).toEqual([]);
    await vi.waitFor(() => expect(r.onUpdated).toHaveBeenCalledTimes(1));
    expect((await r.check.warnings()).map((w) => w.account)).toEqual(['acme']);
    expect(r.installations).toHaveBeenCalledTimes(1);
  });

  it('reuses the result for the TTL, then fetches again and only notifies on change', async () => {
    const r = rig([LACKING, LACKING]);
    await r.check.refresh();
    r.advance(PERMISSIONS_TTL_MS - 1);
    await r.check.warnings();
    expect(r.installations).toHaveBeenCalledTimes(1);
    r.advance(1);
    await r.check.warnings();
    await vi.waitFor(() => expect(r.installations).toHaveBeenCalledTimes(2));
    await new Promise((res) => setTimeout(res, 0));
    expect(r.onUpdated).toHaveBeenCalledTimes(1);
    expect(r.onError).not.toHaveBeenCalled();
  });

  it('a failed fetch warns about nothing and waits before retrying', async () => {
    const r = rig([new Error('offline'), LACKING]);
    await r.check.refresh();
    expect(r.onError).toHaveBeenCalledTimes(1);
    expect(await r.check.warnings()).toEqual([]);
    expect(r.installations).toHaveBeenCalledTimes(1);
    r.advance(PERMISSIONS_RETRY_MS);
    await r.check.warnings();
    await vi.waitFor(() => expect(r.onUpdated).toHaveBeenCalledTimes(1));
  });

  it('invalidate drops the cache and ignores a fetch already in flight', async () => {
    let release: (v: InstallationPermissions[]) => void = () => undefined;
    const installations = vi
      .fn<() => Promise<InstallationPermissions[]>>()
      .mockImplementationOnce(() => new Promise((res) => (release = res)))
      .mockResolvedValueOnce([]);
    const onUpdated = vi.fn();
    const check = createAppPermissionCheck({ installations, accesses: async () => [{ rules: [rule('acme/*', 'write-prs')] }], onUpdated });
    const first = check.refresh();
    check.invalidate();
    release(LACKING);
    await first;
    expect(await check.warnings()).toEqual([]);
    await vi.waitFor(() => expect(installations).toHaveBeenCalledTimes(2));
  });
});
