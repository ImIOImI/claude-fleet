import { describe, expect, it, vi } from 'vitest';
import { GITHUB_CHANNELS, registerGithubIpc, type GithubAccessIpcApi, type GithubAccountIpcApi } from './githubIpc.js';
import { createClientSecretStore } from './github/clientSecret.js';

const SECRET = '0123456789abcdef0123456789abcdef01234567';

function rig(account?: GithubAccountIpcApi) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const access: GithubAccessIpcApi = { setWorkspaceAccess: vi.fn(async () => undefined), workspaceAccess: vi.fn(async () => null) };
  const acct: GithubAccountIpcApi = account ?? {
    readiness: vi.fn(async () => ({ ok: true, reason: 'ready' as const, login: 'octocat', message: null })),
    clientSecretStatus: vi.fn(async () => ({ saved: false, forCurrentClientId: false })),
    setClientSecret: vi.fn(async () => ({ saved: true, forCurrentClientId: true })),
    clearClientSecret: vi.fn(async () => ({ saved: false, forCurrentClientId: false }))
  };
  registerGithubIpc({ handle: (ch, fn) => void handlers.set(ch, fn as (...args: unknown[]) => unknown) }, access, acct);
  const call = (ch: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(ch)!({}, ...args));
  return { handlers, access, acct, call };
}

describe('registerGithubIpc', () => {
  it('registers every channel and no githubApp:*', () => {
    const keys = [...rig().handlers.keys()];
    expect(keys.sort()).toEqual([...GITHUB_CHANNELS].sort());
    expect(keys.some((k) => k.startsWith('githubApp:'))).toBe(false);
  });

  it('validates the workspace id and the access before the service sees them', async () => {
    const r = rig();
    await r.call('github:setWorkspaceAccess', 'ws1', { repositories: ['Acme/API', 'acme/api'], level: 'write' });
    expect(r.access.setWorkspaceAccess).toHaveBeenCalledWith('ws1', { repositories: ['acme/api'], level: 'write' });
    await r.call('github:setWorkspaceAccess', 'ws1', null);
    expect(r.access.setWorkspaceAccess).toHaveBeenLastCalledWith('ws1', null);
    await expect(r.call('github:setWorkspaceAccess', 'identity:github-client', null)).rejects.toThrow(/workspace id/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: ['acme/*'], level: 'write' })).rejects.toThrow(/Wildcards/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: [], level: 'write' })).rejects.toThrow(/1 to 100/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: ['acme/api'], level: 'admin' })).rejects.toThrow(/level/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: ['acme'], level: 'read' })).rejects.toThrow(/owner\/repo/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: Array.from({ length: 101 }, (_, i) => `a/r${i}`), level: 'read' })).rejects.toThrow(/1 to 100/);
    expect(r.access.setWorkspaceAccess).toHaveBeenCalledTimes(2);
    await expect(r.call('github:workspaceAccess', '')).rejects.toThrow(/workspace id/);
  });

  it('never returns the client secret from any channel', async () => {
    const bag = new Map<string, string>();
    const store = createClientSecretStore({
      vault: {
        isVaultAvailable: async () => true,
        getSecret: async (s, k) => bag.get(`${s}/${k}`) ?? null,
        setSecret: async (s, k, v) => void bag.set(`${s}/${k}`, v),
        deleteAllForWorkspace: async () => bag.clear()
      },
      clientId: async () => 'Iv23liAAZlpUnK5QwwCB',
      beforeChange: async () => undefined,
      onChanged: () => undefined
    });
    const r = rig({
      readiness: async () => ({ ok: true, reason: 'ready', login: 'octocat', message: null }),
      clientSecretStatus: () => store.status(),
      setClientSecret: (raw) => store.set(raw),
      clearClientSecret: () => store.clear()
    });
    const replies = [
      await r.call('github:setClientSecret', SECRET),
      await r.call('github:clientSecretStatus'),
      await r.call('github:readiness'),
      await r.call('github:setClientSecret', `x${SECRET}!`).catch((e: Error) => e.message)
    ];
    expect(replies[0]).toEqual({ saved: true, forCurrentClientId: true });
    expect(JSON.stringify(replies)).not.toContain(SECRET);
    expect(bag.size).toBe(1);
    expect(await r.call('github:clearClientSecret')).toEqual({ saved: false, forCurrentClientId: false });
  });
});
