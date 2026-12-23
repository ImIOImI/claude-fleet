import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appJwt, AppTokenError, createTokenMinter, DEFAULT_PERMISSIONS, listAppInstallations, loadAppCredentials, REFRESH_BEFORE_MS, revokeInstallationToken } from './appToken.js';
import { startFakeGithubApp, type FakeGithubApp } from './testGithubApp.js';

const APP = '5612251';
const INST = '777';
let gh: FakeGithubApp | null = null;
afterEach(async () => {
  await gh?.close();
  gh = null;
});

async function rig(repos = ['fleet-reviews', 'fleet-expertise', 'claude-fleet']) {
  gh = await startFakeGithubApp({ appId: APP, installationId: INST, account: 'SumerSports', repos });
  const keyFile = join(mkdtempSync(join(tmpdir(), 'app-')), 'key.pem');
  writeFileSync(keyFile, gh.privatePem, { mode: 0o400 });
  return { gh, creds: await loadAppCredentials({ appId: APP, installationId: INST, keyFile }) };
}

const posts = (g: FakeGithubApp) => g.requests.filter((r) => r.method === 'POST').length;

describe('createTokenMinter', () => {
  it('signs an RS256 JWT the API accepts: iss = app id, iat −60 s, lifetime under 10 min', async () => {
    const { gh, creds } = await rig();
    const m = createTokenMinter({ creds, apiBase: gh.url });
    expect(await m.account()).toBe('SumerSports');
    expect(gh.requests[0].jwt.iss).toBe(APP);
    const now = Date.UTC(2026, 10, 5, 12, 0, 0);
    const body = JSON.parse(Buffer.from(appJwt(creds, now).split('.')[1], 'base64url').toString());
    expect(body.iat).toBe(now / 1000 - 60);
    expect(body.exp - body.iat).toBeLessThan(600);
    expect(body.exp).toBeGreaterThan(now / 1000);
  });

  it('scopes each token to exactly the requested repositories', async () => {
    const { gh, creds } = await rig();
    const m = createTokenMinter({ creds, apiBase: gh.url });
    const t = await m.mint({ repositories: ['Fleet-Reviews'] });
    expect(t.repositories).toEqual(['fleet-reviews']);
    expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['fleet-reviews'], permissions: DEFAULT_PERMISSIONS });
  });

  it('without config, every token carries the built-in permission set and nothing beyond it', async () => {
    const { gh, creds } = await rig();
    const m = createTokenMinter({ creds, apiBase: gh.url });
    expect(DEFAULT_PERMISSIONS).toEqual({
      contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', actions: 'read', statuses: 'read', metadata: 'read'
    });
    await m.mint({ repositories: ['fleet-reviews'] });
    expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['fleet-reviews'], permissions: DEFAULT_PERMISSIONS });
    await expect(m.mint({ repositories: ['fleet-reviews'], permissions: { administration: 'write' } })).rejects.toMatchObject({ status: 403 });
    await expect(m.mint({ repositories: ['fleet-reviews'], permissions: { checks: 'write' } })).rejects.toMatchObject({ status: 403 });
    expect(posts(gh)).toBe(1);
  });

  it('github.permissions is the default and the ceiling; write implies read', async () => {
    const { gh, creds } = await rig();
    const m = createTokenMinter({ creds, apiBase: gh.url, permissions: () => ({ contents: 'write', pull_requests: 'read' }) });
    await m.mint({ repositories: ['fleet-reviews'] });
    expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['fleet-reviews'], permissions: { contents: 'write', pull_requests: 'read' } });
    await m.mint({ repositories: ['fleet-reviews'], permissions: { contents: 'read' } });
    expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['fleet-reviews'], permissions: { contents: 'read' } });
    await expect(m.mint({ repositories: ['fleet-reviews'], permissions: { pull_requests: 'write' } })).rejects.toMatchObject({ status: 403 });
    await expect(m.mint({ repositories: ['fleet-reviews'], permissions: { issues: 'read' } })).rejects.toMatchObject({ status: 403 });
    expect(posts(gh)).toBe(2);
  });

  it('refuses, and does not cache, a token GitHub granted wider permissions than asked', async () => {
    const { gh, creds } = await rig();
    const m = createTokenMinter({ creds, apiBase: gh.url });
    gh.grantPermissions = { ...DEFAULT_PERMISSIONS, administration: 'write' };
    await expect(m.mint({ repositories: ['fleet-reviews'] })).rejects.toThrow(/wider permissions/);
    gh.grantPermissions = { contents: 'write' };
    await expect(m.mint({ repositories: ['fleet-reviews'], permissions: { contents: 'read' } })).rejects.toThrow(/wider permissions/);
    gh.grantPermissions = null;
    await m.mint({ repositories: ['fleet-reviews'] });
    expect(posts(gh)).toBe(3);
  });

  it('a missing installation is a 502 naming github.installationId', async () => {
    const { gh, creds } = await rig();
    const m = createTokenMinter({ creds: { ...creds, installationId: '999' }, apiBase: gh.url });
    await expect(m.account()).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/check github.installationId/) });
    await expect(m.mint({ repositories: ['fleet-reviews'] })).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/check github.installationId/) });
  });

  it.each([
    ['retry-after', { 'retry-after': '30' }, 30_000],
    ['x-ratelimit-reset', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': 'RESET' }, 20_000],
    ['an over-long retry-after (capped at 60 s)', { 'retry-after': '3600' }, 60_000]
  ])('a rate limit (%s) refuses mints for a short window without calling GitHub', async (_l, headers, windowMs) => {
    const { gh, creds } = await rig();
    let now = Date.now();
    const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v === 'RESET' ? String(Math.ceil((now + windowMs) / 1000)) : v]));
    const m = createTokenMinter({ creds, apiBase: gh.url, now: () => now });
    gh.rateLimitOnce = { status: 'retry-after' in h ? 429 : 403, headers: h };
    await expect(m.mint({ repositories: ['fleet-reviews'] })).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/rate limit/) });
    const before = gh.requests.length;
    now += windowMs - 2_000;
    await expect(m.mint({ repositories: ['claude-fleet'] })).rejects.toMatchObject({ status: 503 });
    expect(gh.requests.length).toBe(before);
    now += 3_000;
    expect((await m.mint({ repositories: ['claude-fleet'] })).repositories).toEqual(['claude-fleet']);
  });

  it('runs at most 4 distinct GitHub mints at once and queues the rest', async () => {
    const { gh, creds } = await rig();
    const m = createTokenMinter({ creds, apiBase: gh.url });
    gh.delayMs = 40;
    const sets = [['fleet-reviews'], ['fleet-expertise'], ['claude-fleet'], ['fleet-reviews', 'claude-fleet'], ['fleet-expertise', 'claude-fleet'], ['fleet-reviews', 'fleet-expertise']];
    const toks = await Promise.all(sets.map((repositories) => m.mint({ repositories })));
    expect(new Set(toks.map((t) => t.token)).size).toBe(6);
    expect(gh.maxConcurrent).toBe(4);
  });

  it('refuses a token GitHub scoped wider than asked', async () => {
    const { gh, creds } = await rig();
    gh.widen = true;
    await expect(createTokenMinter({ creds, apiBase: gh.url }).mint({ repositories: ['fleet-reviews'] })).rejects.toThrow(/other repositories/);
  });

  it('caches per scope until 5 min before expiry; concurrent requests share one call', async () => {
    const { gh, creds } = await rig();
    let now = Date.now();
    const m = createTokenMinter({ creds, apiBase: gh.url, now: () => now });
    gh.delayMs = 50;
    const [a, b] = await Promise.all([m.mint({ repositories: ['fleet-reviews'] }), m.mint({ repositories: ['fleet-reviews'] })]);
    expect(a.token).toBe(b.token);
    expect(posts(gh)).toBe(1);
    expect((await m.mint({ repositories: ['claude-fleet'] })).token).not.toBe(a.token);
    expect(posts(gh)).toBe(2);
    now = a.expiresAt - REFRESH_BEFORE_MS - 1;
    expect((await m.mint({ repositories: ['fleet-reviews'] })).token).toBe(a.token);
    now = a.expiresAt - REFRESH_BEFORE_MS + 1;
    expect((await m.mint({ repositories: ['fleet-reviews'] })).token).not.toBe(a.token);
    expect(posts(gh)).toBe(3);
  });

  describe('github.readOnlyRepositories (D168)', () => {
    const READ_ALL = { actions: 'read', checks: 'read', contents: 'read', issues: 'read', metadata: 'read', pull_requests: 'read', statuses: 'read' };
    const ro = () => ['SumerSports/claude-fleet-loadouts'];

    it('clamps the default permissions to read for a read-only repo', async () => {
      const { gh, creds } = await rig(['claude-fleet-loadouts', 'fleet-reviews']);
      const m = createTokenMinter({ creds, apiBase: gh.url, readOnly: ro });
      await m.mint({ owner: 'SumerSports', repositories: ['Claude-Fleet-Loadouts'] });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts'], permissions: READ_ALL });
    });

    it('keeps only the read-capable ceiling keys', async () => {
      const { gh, creds } = await rig(['claude-fleet-loadouts']);
      const m = createTokenMinter({ creds, apiBase: gh.url, readOnly: ro, permissions: () => ({ contents: 'write', workflows: 'write', checks: 'read' }) });
      await m.mint({ repositories: ['claude-fleet-loadouts'] });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts'], permissions: { checks: 'read', contents: 'read' } });
    });

    it('passes explicit read permissions and refuses any write before calling GitHub', async () => {
      const { gh, creds } = await rig(['claude-fleet-loadouts', 'fleet-reviews']);
      const m = createTokenMinter({ creds, apiBase: gh.url, readOnly: ro });
      await m.mint({ repositories: ['claude-fleet-loadouts'], permissions: { contents: 'read' } });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts'], permissions: { contents: 'read' } });
      for (const permissions of [{ contents: 'write' }, { contents: 'read', issues: 'write' }]) {
        await expect(m.mint({ repositories: ['claude-fleet-loadouts'], permissions })).rejects.toMatchObject({
          status: 403,
          message: 'claude-fleet-loadouts is read-only (github.readOnlyRepositories)'
        });
      }
      await expect(m.mint({ repositories: ['claude-fleet-loadouts'], permissions: { contents: 'admin' } })).rejects.toMatchObject({ status: 400 });
      expect(posts(gh)).toBe(1);
    });

    it('clamps the whole request when it mixes a read-only repo with others', async () => {
      const { gh, creds } = await rig(['claude-fleet-loadouts', 'fleet-reviews']);
      const m = createTokenMinter({ creds, apiBase: gh.url, readOnly: ro });
      await m.mint({ repositories: ['fleet-reviews', 'claude-fleet-loadouts'] });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts', 'fleet-reviews'], permissions: READ_ALL });
      await expect(m.mint({ repositories: ['fleet-reviews', 'claude-fleet-loadouts'], permissions: { contents: 'write' } })).rejects.toMatchObject({ status: 403 });
      expect(posts(gh)).toBe(1);
    });

    it('leaves other repositories and a cached write token alone', async () => {
      const { gh, creds } = await rig(['claude-fleet-loadouts', 'fleet-reviews']);
      const m = createTokenMinter({ creds, apiBase: gh.url, readOnly: ro });
      await m.mint({ repositories: ['fleet-reviews'] });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['fleet-reviews'], permissions: DEFAULT_PERMISSIONS });
      await m.mint({ repositories: ['fleet-reviews'], permissions: { contents: 'write' } });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['fleet-reviews'], permissions: { contents: 'write' } });
      await m.mint({ repositories: ['claude-fleet-loadouts'] });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts'], permissions: READ_ALL });
      expect(posts(gh)).toBe(3);
    });

    it('applies a reloaded list on the next request', async () => {
      const { gh, creds } = await rig(['claude-fleet-loadouts']);
      let list: string[] | null = null;
      const m = createTokenMinter({ creds, apiBase: gh.url, readOnly: () => list });
      await m.mint({ repositories: ['claude-fleet-loadouts'] });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts'], permissions: DEFAULT_PERMISSIONS });
      list = ['SumerSports/Claude-Fleet-Loadouts'];
      await m.mint({ repositories: ['claude-fleet-loadouts'] });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts'], permissions: READ_ALL });
    });
  });

  it('refuses repos outside github.repositories, unscoped requests and another owner, without minting', async () => {
    const { gh, creds } = await rig();
    const m = createTokenMinter({ creds, apiBase: gh.url, allow: () => ['fleet-reviews'] });
    await expect(m.mint({ repositories: ['claude-fleet'] })).rejects.toMatchObject({ status: 403 });
    await expect(m.mint({ repositories: [] })).rejects.toMatchObject({ status: 400 });
    await expect(m.mint({ repositories: ['../x'] })).rejects.toMatchObject({ status: 400 });
    await expect(m.mint({ repositories: ['fleet-reviews'], permissions: {} })).rejects.toMatchObject({ status: 400, message: 'permissions must not be empty' });
    await expect(m.mint({ owner: 'someone-else', repositories: ['fleet-reviews'] })).rejects.toMatchObject({ status: 403 });
    expect(posts(gh)).toBe(0);
    expect((await m.mint({ owner: 'sumersports', repositories: ['fleet-reviews'] })).repositories).toEqual(['fleet-reviews']);
  });

  it('a repo the installation cannot reach is a 400 carrying GitHub’s reason', async () => {
    const { gh, creds } = await rig(['fleet-reviews']);
    await expect(createTokenMinter({ creds, apiBase: gh.url }).mint({ repositories: ['secret-repo'] }))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/not accessible/) });
  });

  it('never puts the key, a JWT or a token in an error', async () => {
    const { gh, creds } = await rig();
    const m = createTokenMinter({ creds, apiBase: gh.url });
    const t = await m.mint({ repositories: ['fleet-reviews'] });
    const errs: string[] = [];
    for (const bad of [{ repositories: ['nope'] }, { repositories: 'x' }]) {
      await m.mint(bad).catch((e: Error) => errs.push(`${e.message} ${e.stack}`));
    }
    await createTokenMinter({ creds, apiBase: 'http://127.0.0.1:1' }).mint({ repositories: ['fleet-reviews'] })
      .catch((e: Error) => errs.push(`${e.message} ${e.stack}`));
    expect(errs).toHaveLength(3);
    const keyLine = gh.privatePem.split('\n')[1];
    for (const e of errs) {
      expect(e).not.toContain(t.token);
      expect(e).not.toContain(keyLine);
      expect(e).not.toMatch(/eyJ/);
    }
  });

  it('a bad or unreadable key fails without echoing the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'app-'));
    writeFileSync(join(dir, 'k'), '-----BEGIN PRIVATE KEY-----\nnotakey\n-----END PRIVATE KEY-----\n');
    await expect(loadAppCredentials({ appId: APP, installationId: INST, keyFile: join(dir, 'k') }))
      .rejects.toThrow(/^github.keyFile is not a PEM private key$/);
    await expect(loadAppCredentials({ appId: APP, installationId: INST, keyFile: join(dir, 'missing') })).rejects.toThrow(/^cannot read github.keyFile: ENOENT$/);
  });

  describe('cache: false (desktop, one token per operation)', () => {
    it('mints a fresh token for every request, concurrent ones included', async () => {
      const { gh, creds } = await rig();
      const m = createTokenMinter({ creds, apiBase: gh.url, cache: false });
      gh.delayMs = 30;
      const [a, b] = await Promise.all([m.mint({ repositories: ['fleet-reviews'] }), m.mint({ repositories: ['fleet-reviews'] })]);
      const c = await m.mint({ repositories: ['fleet-reviews'] });
      expect(new Set([a.token, b.token, c.token]).size).toBe(3);
      expect(posts(gh)).toBe(3);
    });

    it('keeps the read-only clamp', async () => {
      const { gh, creds } = await rig(['claude-fleet-loadouts']);
      const m = createTokenMinter({ creds, apiBase: gh.url, cache: false, readOnly: () => ['SumerSports/claude-fleet-loadouts'] });
      await expect(m.mint({ repositories: ['claude-fleet-loadouts'], permissions: { contents: 'write' } })).rejects.toMatchObject({ status: 403 });
      await m.mint({ repositories: ['claude-fleet-loadouts'], permissions: { contents: 'read' } });
      expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts'], permissions: { contents: 'read' } });
    });

    it('carries GitHub’s status on a refusal', async () => {
      const { gh, creds } = await rig(['fleet-reviews']);
      const m = createTokenMinter({ creds, apiBase: gh.url, cache: false });
      await expect(m.mint({ repositories: ['secret-repo'] })).rejects.toMatchObject({ status: 400, githubStatus: 422 });
    });
  });

  describe('revoke', () => {
    it('revokes with the token itself; a second revoke reports it already invalid', async () => {
      const { gh, creds } = await rig();
      const m = createTokenMinter({ creds, apiBase: gh.url, cache: false });
      const t = await m.mint({ repositories: ['fleet-reviews'] });
      expect(gh.live.has(t.token)).toBe(true);
      expect(await m.revoke(t.token)).toBe(true);
      expect(gh.revoked).toEqual([t.token]);
      expect(await revokeInstallationToken(t.token, { apiBase: gh.url })).toBe(false);
    });

    it('drops a revoked token from the cache', async () => {
      const { gh, creds } = await rig();
      const m = createTokenMinter({ creds, apiBase: gh.url });
      const t = await m.mint({ repositories: ['fleet-reviews'] });
      await m.revoke(t.token);
      expect((await m.mint({ repositories: ['fleet-reviews'] })).token).not.toBe(t.token);
    });

    it('never puts the token in an error', async () => {
      const errs: unknown[] = [];
      await revokeInstallationToken('ghs_secret', { apiBase: 'http://127.0.0.1:1' }).catch((e) => errs.push(e));
      const fail = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
      await revokeInstallationToken('ghs_secret', { fetch: fail }).catch((e) => errs.push(e));
      expect(errs).toHaveLength(2);
      for (const e of errs) {
        expect(e).toBeInstanceOf(AppTokenError);
        expect(`${(e as Error).message} ${(e as Error).stack}`).not.toContain('ghs_secret');
      }
      expect((errs[1] as AppTokenError).githubStatus).toBe(500);
    });
  });

  describe('listAppInstallations', () => {
    it('lists every installation with its account', async () => {
      const { gh, creds } = await rig();
      gh.more.push({ id: 901, account: 'ImIOImI', repos: ['claude-fleet'] });
      expect(await listAppInstallations(creds, { apiBase: gh.url })).toEqual([
        { owner: 'SumerSports', id: 777 },
        { owner: 'ImIOImI', id: 901 }
      ]);
      expect(gh.requests.at(-1)!.jwt.iss).toBe(APP);
    });

    it('a rejected JWT is an error with GitHub’s status', async () => {
      const { gh } = await rig();
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      await expect(listAppInstallations({ appId: APP, key: privateKey }, { apiBase: gh.url })).rejects.toMatchObject({ githubStatus: 401 });
    });
  });
});
