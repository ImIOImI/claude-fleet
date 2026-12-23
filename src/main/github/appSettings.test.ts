import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { startFakeGithubApp, type FakeGithubApp } from '../../host/testGithubApp.js';
import { createGithubAppClient } from './appClient.js';
import { GithubAppSettings, parseAppPrivateKey } from './appSettings.js';

let gh: FakeGithubApp | null = null;
afterEach(async () => {
  await gh?.close();
  gh = null;
});

async function rig(o: { vaultAvailable?: boolean } = {}) {
  gh = await startFakeGithubApp({ appId: '42', installationId: '777', account: 'Acme', repos: ['api'] });
  const bags = new Map<string, Map<string, string>>();
  let appId: string | null = null;
  const onCleared = vi.fn(async () => undefined);
  const changes: string[] = [];
  const vault = {
    isVaultAvailable: async () => o.vaultAvailable ?? true,
    getSecret: async (s: string, k: string) => bags.get(s)?.get(k) ?? null,
    setSecret: async (s: string, k: string, v: string) => void bags.set(s, new Map([...(bags.get(s) ?? []), [k, v]])),
    deleteAllForWorkspace: async (s: string) => void bags.delete(s)
  };
  const svc = new GithubAppSettings({
    vault,
    getAppId: async () => appId,
    setAppId: async (v) => void (appId = v),
    createClient: (id, key) => createGithubAppClient({ appId: id, key, apiBase: gh!.url }),
    onCleared,
    onChanged: (c) => changes.push(c.cause)
  });
  return { gh, svc, bags, onCleared, changes, pem: gh.privatePem };
}

describe('GithubAppSettings', () => {
  it('starts unconfigured', async () => {
    const { svc } = await rig();
    expect(await svc.status()).toEqual({ configured: false, appId: null, installations: [], notice: null });
    expect(await svc.minter()).toBeNull();
  });

  it('saves the key in identity:github-app, lists installations, and never returns the key', async () => {
    const { svc, bags, pem, changes } = await rig();
    const st = await svc.putSettings({ appId: '42', privateKeyPem: pem });
    expect(st).toEqual({ configured: true, appId: '42', installations: [{ owner: 'Acme', id: 777 }], notice: null });
    expect(JSON.stringify(st)).not.toContain('PRIVATE KEY');
    expect(bags.get('identity:github-app')?.get('PRIVATE_KEY')).toContain('BEGIN RSA PRIVATE KEY');
    expect(changes).toEqual(['settings']);
    expect(await svc.minter()).not.toBeNull();
  });

  it('keeps the saved key when the edit leaves it out, and needs one the first time', async () => {
    const { svc, pem } = await rig();
    await expect(svc.putSettings({ appId: '42' })).rejects.toThrow(/private key/);
    await svc.putSettings({ appId: '42', privateKeyPem: pem });
    expect((await svc.putSettings({ appId: '42' })).configured).toBe(true);
  });

  it('validates the App ID and the key without echoing the key', async () => {
    const { svc, pem } = await rig();
    for (const appId of ['', 'abc', '0', '1234567890123']) await expect(svc.putSettings({ appId, privateKeyPem: pem })).rejects.toThrow(/App ID/);
    const bad = '-----BEGIN PRIVATE KEY-----\nnotakeySECRET\n-----END PRIVATE KEY-----';
    await expect(svc.putSettings({ appId: '42', privateKeyPem: bad })).rejects.toThrow(/isn't a PEM private key/);
    await svc.putSettings({ appId: '42', privateKeyPem: bad }).catch((e: Error) => expect(e.message).not.toContain('SECRET'));
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => parseAppPrivateKey(ec)).toThrow(/RSA/);
  });

  it('refuses to save without the vault', async () => {
    const { svc, pem } = await rig({ vaultAvailable: false });
    await expect(svc.putSettings({ appId: '42', privateKeyPem: pem })).rejects.toThrow(/vault is unavailable/);
  });

  it('a rejected App ID shows as a notice, not an error, and status does not retry it', async () => {
    const { svc, pem, gh } = await rig();
    const st = await svc.putSettings({ appId: '43', privateKeyPem: pem });
    expect(st.configured).toBe(true);
    expect(st.installations).toEqual([]);
    expect(st.notice).toMatch(/rejected the App ID or private key \(401\)/);
    const lists = () => gh.requests.filter((r) => r.path.startsWith('/app/installations?')).length;
    const before = lists();
    expect((await svc.status()).notice).toMatch(/401/);
    expect(lists()).toBe(before);
  });

  it('refreshInstallations picks up a new installation', async () => {
    const { svc, pem, gh } = await rig();
    await svc.putSettings({ appId: '42', privateKeyPem: pem });
    gh.more.push({ id: 900, account: 'Other', repos: [] });
    expect((await svc.refreshInstallations()).installations).toEqual([{ owner: 'Acme', id: 777 }, { owner: 'Other', id: 900 }]);
  });

  it('clear revokes outstanding tokens, then forgets the ID and key', async () => {
    const { svc, pem, bags, onCleared, changes } = await rig();
    await svc.putSettings({ appId: '42', privateKeyPem: pem });
    expect(await svc.clear()).toEqual({ configured: false, appId: null, installations: [], notice: null });
    expect(onCleared).toHaveBeenCalledTimes(1);
    expect(bags.has('identity:github-app')).toBe(false);
    expect(await svc.minter()).toBeNull();
    expect(changes).toEqual(['settings', 'cleared']);
  });

  it('clear stops minting before it revokes, so no token is issued after the revoke-all', async () => {
    const { svc, pem, onCleared } = await rig();
    await svc.putSettings({ appId: '42', privateKeyPem: pem });
    let minterDuringRevoke: unknown = 'unset';
    onCleared.mockImplementation(async () => {
      minterDuringRevoke = await svc.minter();
    });
    await svc.clear();
    expect(minterDuringRevoke).toBeNull();
  });
});
