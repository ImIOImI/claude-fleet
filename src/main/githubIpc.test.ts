import { describe, expect, it, vi } from 'vitest';
import { GITHUB_CHANNELS, registerGithubIpc, type GithubAccessIpcApi, type GithubAccountIpcApi } from './githubIpc.js';
import { createClientSecretStore } from './github/clientSecret.js';

const SECRET = '0123456789abcdef0123456789abcdef01234567';

function rig(account?: GithubAccountIpcApi) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const access: GithubAccessIpcApi = {
    setWorkspaceAccess: vi.fn(async () => undefined),
    workspaceAccess: vi.fn(async () => null),
    accessRequests: vi.fn(() => []),
    answerAccessRequest: vi.fn(async () => undefined),
    revokeGrant: vi.fn(async () => undefined),
    ruleCoverage: vi.fn(async () => ({ ok: true as const, repos: [], truncated: false, checkedAt: 0 })),
    setWorkspaceTokenLifetime: vi.fn(async () => undefined),
    workspaceTokenLifetime: vi.fn(async () => null)
  };
  const acct: GithubAccountIpcApi = account ?? {
    readiness: vi.fn(async () => ({ ok: true, reason: 'ready' as const, login: 'octocat', message: null })),
    clientSecretStatus: vi.fn(async () => ({ saved: false, forCurrentClientId: false })),
    setClientSecret: vi.fn(async () => ({ saved: true, forCurrentClientId: true })),
    clearClientSecret: vi.fn(async () => ({ saved: false, forCurrentClientId: false })),
    tokenLifetime: vi.fn(async () => ({ global: {}, effective: { minutes: 15, agentMaxMinutes: 120 } })),
    setTokenLifetime: vi.fn(async () => ({ global: {}, effective: { minutes: 15, agentMaxMinutes: 120 } }))
  };
  registerGithubIpc({ handle: (ch, fn) => void handlers.set(ch, fn as (...args: unknown[]) => unknown) }, access, acct);
  const call = (ch: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(ch)!({}, ...args));
  return { handlers, access, acct, call };
}

describe('token lifetime channels', () => {
  it('validates the workspace id and the minutes before the service sees them', async () => {
    const r = rig();
    await r.call('github:setWorkspaceTokenLifetime', 'ws1', { minutes: 30, agentMaxMinutes: 60 });
    expect(r.access.setWorkspaceTokenLifetime).toHaveBeenCalledWith('ws1', { minutes: 30, agentMaxMinutes: 60 });
    await r.call('github:setWorkspaceTokenLifetime', 'ws1', null);
    expect(r.access.setWorkspaceTokenLifetime).toHaveBeenLastCalledWith('ws1', null);
    await expect(r.call('github:setWorkspaceTokenLifetime', 'ws1', { minutes: 0 })).rejects.toThrow(/1.480/);
    await expect(r.call('github:setWorkspaceTokenLifetime', 'app:env', null)).rejects.toThrow(/workspace id/);
    await expect(r.call('github:workspaceTokenLifetime', '')).rejects.toThrow(/workspace id/);
    expect(r.access.setWorkspaceTokenLifetime).toHaveBeenCalledTimes(2);
    await r.call('github:setTokenLifetime', { minutes: 5 });
    expect(r.acct.setTokenLifetime).toHaveBeenCalledWith({ minutes: 5 });
    await expect(r.call('github:setTokenLifetime', { agentMaxMinutes: 481 })).rejects.toThrow(/1.480/);
    expect(r.acct.setTokenLifetime).toHaveBeenCalledTimes(1);
  });
});

describe('registerGithubIpc', () => {
  it('registers every channel and no githubApp:*', () => {
    const keys = [...rig().handlers.keys()];
    expect(keys.sort()).toEqual([...GITHUB_CHANNELS].sort());
    expect(keys.some((k) => k.startsWith('githubApp:'))).toBe(false);
  });

  it('validates the workspace id and the access before the service sees them', async () => {
    const r = rig();
    const rule = (pattern: string, o: Record<string, unknown> = {}) => ({ pattern, public: true, private: true, level: 'write', expiresAt: null, ...o });
    await r.call('github:setWorkspaceAccess', 'ws1', { rules: [rule('Acme/*'), rule('acme/api', { private: false })] });
    expect(r.access.setWorkspaceAccess).toHaveBeenCalledWith('ws1', { rules: [rule('acme/*'), rule('acme/api', { private: false })] }, undefined);
    await r.call('github:setWorkspaceAccess', 'ws1', null);
    expect(r.access.setWorkspaceAccess).toHaveBeenLastCalledWith('ws1', null, undefined);
    await expect(r.call('github:setWorkspaceAccess', 'identity:github-client', null)).rejects.toThrow(/workspace id/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { rules: [rule('a*/x')] })).rejects.toThrow(/owner\/\*/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { rules: [rule('o/*', { public: false, private: false })] })).rejects.toThrow('Turn on Public or Private for o/*');
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { rules: [] })).rejects.toThrow(/Add a rule/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { rules: [rule('acme/api', { level: 'admin' })] })).rejects.toThrow(/level/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { rules: Array.from({ length: 101 }, (_, i) => rule(`a/r${i}`)) })).rejects.toThrow(/At most 100/);
    expect(r.access.setWorkspaceAccess).toHaveBeenCalledTimes(2);
    await r.call('github:setWorkspaceAccess', 'ws1', { rules: [rule('acme/new')] }, { rules: [rule('Acme/API')] });
    expect(r.access.setWorkspaceAccess).toHaveBeenLastCalledWith('ws1', { rules: [rule('acme/new')] }, { rules: [rule('acme/api')] });
    await r.call('github:setWorkspaceAccess', 'ws1', null, null);
    expect(r.access.setWorkspaceAccess).toHaveBeenLastCalledWith('ws1', null, null);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', null, { rules: [rule('a*/x')] })).rejects.toThrow(/owner\/\*/);
    expect(r.access.setWorkspaceAccess).toHaveBeenCalledTimes(4);
    await expect(r.call('github:workspaceAccess', '')).rejects.toThrow(/workspace id/);
  });

  it('validates request ids, grant ids and coverage patterns', async () => {
    const r = rig();
    await r.call('github:answerAccessRequest', 'req-1', { allow: false });
    expect(r.access.answerAccessRequest).toHaveBeenCalledWith('req-1', { allow: false });
    await expect(r.call('github:answerAccessRequest', 'bad id!', { allow: false })).rejects.toThrow(/request id/);
    await r.call('github:revokeGrant', 'ws1', 'g-1');
    expect(r.access.revokeGrant).toHaveBeenCalledWith('ws1', 'g-1');
    await expect(r.call('github:revokeGrant', 'identity:github-client', 'g-1')).rejects.toThrow(/workspace id/);
    await expect(r.call('github:revokeGrant', 'ws1', '../x')).rejects.toThrow(/grant id/);
    await r.call('github:ruleCoverage', 'ImIOImI/*');
    expect(r.access.ruleCoverage).toHaveBeenCalledWith('imioimi/*');
    await expect(r.call('github:ruleCoverage', '*/x')).rejects.toThrow(/pattern/);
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
      clearClientSecret: () => store.clear(),
      tokenLifetime: async () => ({ global: {}, effective: { minutes: 15, agentMaxMinutes: 120 } }),
      setTokenLifetime: async () => ({ global: {}, effective: { minutes: 15, agentMaxMinutes: 120 } })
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
