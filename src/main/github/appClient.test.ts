import { afterEach, describe, expect, it } from 'vitest';
import { createPrivateKey } from 'node:crypto';
import { startFakeGithubApp, type FakeGithubApp } from '../../host/testGithubApp.js';
import { createGithubAppClient, createRevoker, GithubAppNotInstalledError, REDISCOVER_MS } from './appClient.js';

let gh: FakeGithubApp | null = null;
afterEach(async () => {
  await gh?.close();
  gh = null;
});

const WRITE = { contents: 'write', metadata: 'read' } as const;

async function rig() {
  gh = await startFakeGithubApp({ appId: '42', installationId: '777', account: 'Acme', repos: ['api', 'claude-fleet-loadouts'] });
  gh.more.push({ id: 901, account: 'SumerSports', repos: ['claude-fleet-loadouts', 'web'] });
  let now = 1_000_000;
  const client = createGithubAppClient({ appId: '42', key: createPrivateKey(gh.privatePem), apiBase: gh.url, now: () => now });
  return { gh, client, tick: (ms: number) => (now += ms) };
}

const tokenPosts = (g: FakeGithubApp) => g.requests.filter((r) => r.method === 'POST').map((r) => r.path);

describe('createGithubAppClient', () => {
  it("mints through the owner's installation, one repo, fresh every time", async () => {
    const { gh, client } = await rig();
    const a = await client.mint('acme/api', { ...WRITE });
    const b = await client.mint('acme/api', { ...WRITE });
    expect(a.token).not.toBe(b.token);
    await client.mint('sumersports/web', { ...WRITE });
    expect(tokenPosts(gh)).toEqual(['/app/installations/777/access_tokens', '/app/installations/777/access_tokens', '/app/installations/901/access_tokens']);
    expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['web'], permissions: WRITE });
    expect(client.installations()).toEqual([{ owner: 'Acme', id: 777 }, { owner: 'SumerSports', id: 901 }]);
  });

  it('an unknown owner re-lists at most once a minute, then is not installed', async () => {
    const { gh, client, tick } = await rig();
    await client.refresh();
    const lists = () => gh.requests.filter((r) => r.path.startsWith('/app/installations?')).length;
    await expect(client.mint('other/x', { ...WRITE })).rejects.toBeInstanceOf(GithubAppNotInstalledError);
    expect(lists()).toBe(1);
    tick(REDISCOVER_MS);
    gh.more.push({ id: 902, account: 'Other', repos: ['x'] });
    expect((await client.mint('other/x', { ...WRITE })).repositories).toEqual(['x']);
    expect(lists()).toBe(2);
  });

  it("clamps SumerSports/claude-fleet-loadouts to read, not another owner's repo of that name (D168)", async () => {
    const { gh, client } = await rig();
    await client.mint('SumerSports/claude-fleet-loadouts', { contents: 'write', workflows: 'write', metadata: 'read' });
    expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts'], permissions: { contents: 'read', metadata: 'read' } });
    await client.mint('acme/claude-fleet-loadouts', { ...WRITE });
    expect(gh.requests.at(-1)!.body).toEqual({ repositories: ['claude-fleet-loadouts'], permissions: WRITE });
  });

  it('createRevoker revokes with the token alone', async () => {
    const { gh, client } = await rig();
    const t = await client.mint('acme/api', { ...WRITE });
    const revoke = createRevoker({ apiBase: gh.url });
    expect(await revoke(t.token)).toBe(true);
    expect(await revoke(t.token)).toBe(false);
  });
});
