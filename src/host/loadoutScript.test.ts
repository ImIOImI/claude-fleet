import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TokenMinter } from './appToken.js';
import { loadoutScripts, loadoutScriptSettings, loadoutScriptToken, type LoadoutScripts } from './loadoutScript.js';
import { loadoutFiles, sha, startFakeGithubRepo, type FakeGithubRepo } from './testGithubRepo.js';

const SCRIPT = 'automations/git-sync/fleet-git-sync.sh';
const REPO = { owner: 'SumerSports', repo: 'claude-fleet-loadouts' };
let gh: FakeGithubRepo;
let s: LoadoutScripts;
let tokens = 0;

beforeEach(async () => {
  gh = await startFakeGithubRepo(REPO);
  tokens = 0;
  s = loadoutScripts({ settings: () => ({ api: gh.url, repo: REPO }), token: async () => { tokens++; return gh.token; } });
});
afterEach(() => gh.close());

const tag = (files: Record<string, string>, extra: Partial<{ onMain: boolean }> = {}) =>
  gh.tags.set('git-sync/v1.0.0', { commit: sha(7), files: loadoutFiles('git-sync', '1.0.0', files), ...extra });
const fail = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a rejection'); }, (e: Error) => e.message);
const tarballs = () => gh.requests.filter((r) => r.path.includes('/tarball/')).length;

describe('loadoutScripts (D179)', () => {
  it('fetches a pinned file, verifies the version, and caches by pin', async () => {
    tag({ [`loadouts/git-sync/${SCRIPT}`]: '#!/usr/bin/env bash\necho hi\n' });
    const [a, b] = await Promise.all([s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }), s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT })]);
    expect(a).toEqual({ commit: sha(7), text: '#!/usr/bin/env bash\necho hi\n', label: `git-sync@1.0.0 ${sha(7).slice(0, 12)} ${SCRIPT}` });
    expect(b).toBe(a);
    await s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT });
    expect(tokens).toBe(1);
    expect(tarballs()).toBe(1);
  });
  it('keys the cache by file and by repo', async () => {
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'a', 'loadouts/git-sync/other.sh': 'b' });
    expect((await s.get({ loadout: 'git-sync@1.0.0', file: 'other.sh' })).text).toBe('b');
    expect((await s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT })).text).toBe('a');
    expect(tarballs()).toBe(2);
    let repo = REPO;
    const r = loadoutScripts({ settings: () => ({ api: gh.url, repo }), token: async () => gh.token });
    await r.get({ loadout: 'git-sync@1.0.0', file: SCRIPT });
    repo = { owner: 'SumerSports', repo: 'other' };
    expect(await fail(r.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toMatch(/^git-sync@1\.0\.0: resolve: /);
  });
  it('refuses a version mismatch, a missing or non-regular file, an oversize file, a NUL, bad UTF-8 and a tag off main', async () => {
    gh.tags.set('git-sync/v1.0.0', { commit: sha(8), files: loadoutFiles('git-sync', '1.0.1', { [`loadouts/git-sync/${SCRIPT}`]: 'x' }) });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe('git-sync@1.0.0: verify: loadout.md version is 1.0.1, not 1.0.0');
    tag({});
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe(`git-sync@1.0.0: verify: ${SCRIPT} is not in the loadout`);
    gh.tags.set('git-sync/v1.0.0', { commit: sha(9), files: { ...loadoutFiles('git-sync', '1.0.0'), [`loadouts/git-sync/${SCRIPT}`]: { type: '2', linkname: '/etc/passwd' } } });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe(`git-sync@1.0.0: verify: ${SCRIPT} is not a regular file`);
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'é'.repeat(32_769) });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe(`git-sync@1.0.0: verify: ${SCRIPT} is over 65536 bytes`);
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'é'.repeat(32_768) });
    expect((await s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT })).text).toHaveLength(32_768);
    s = loadoutScripts({ settings: () => ({ api: gh.url, repo: REPO }), token: async () => gh.token });
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'a\0b' });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe(`git-sync@1.0.0: verify: ${SCRIPT} is not UTF-8 text`);
    gh.tags.set('git-sync/v1.0.0', { commit: sha(10), files: { ...loadoutFiles('git-sync', '1.0.0'), [`loadouts/git-sync/${SCRIPT}`]: { body: Buffer.from([0xff, 0xfe]) } } });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe(`git-sync@1.0.0: verify: ${SCRIPT} is not UTF-8 text`);
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'x' }, { onMain: false });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe('git-sync@1.0.0: resolve: tag git-sync/v1.0.0 is not on main');
  });
  it('does not cache a failure, and reports token and config failures by stage', async () => {
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe('git-sync@1.0.0: resolve: tag git-sync/v1.0.0 → HTTP 404');
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'ok' });
    expect((await s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT })).text).toBe('ok');
    const noApp = loadoutScripts({ settings: () => ({ api: gh.url, repo: REPO }), token: loadoutScriptToken(() => null) });
    expect(await fail(noApp.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe('git-sync@1.0.0: token: the host has no GitHub App');
    const badCfg = loadoutScripts({ settings: () => loadoutScriptSettings({ FLEET_LOADOUTS_REPO: 'x' }), token: async () => gh.token });
    expect(await fail(badCfg.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toMatch(/^git-sync@1\.0\.0: config: FLEET_LOADOUTS_REPO/);
  });
  it('never puts the token in an error', async () => {
    const bad = loadoutScripts({ settings: () => ({ api: gh.url, repo: REPO }), token: async () => `ghs_${'x'.repeat(36)}` });
    const msg = await fail(bad.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }));
    expect(msg).toMatch(/^git-sync@1\.0\.0: resolve: /);
    expect(msg).not.toContain('ghs_');
  });
});

describe('loadoutScriptToken and settings', () => {
  it('mints a read-only token for exactly the loadouts repo', async () => {
    const reqs: unknown[] = [];
    const minter: TokenMinter = { account: async () => 'SumerSports', mint: async (r) => { reqs.push(r); return { token: 'tok', expiresAt: 0, repositories: [] }; }, revoke: async () => true };
    expect(await loadoutScriptToken(() => minter)('SumerSports', 'claude-fleet-loadouts')).toBe('tok');
    expect(reqs).toEqual([{ owner: 'SumerSports', repositories: ['claude-fleet-loadouts'], permissions: { contents: 'read' } }]);
  });
  it('defaults the repo and API like the pinned-loadout sync', () => {
    expect(loadoutScriptSettings({})).toEqual({ api: 'https://api.github.com', repo: { owner: 'SumerSports', repo: 'claude-fleet-loadouts' } });
  });
});
