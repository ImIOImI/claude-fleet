import { describe, expect, it, vi } from 'vitest';
import { GITHUB_ACCESS_CHANNELS, GITHUB_APP_CHANNELS, registerGithubIpc, type GithubAccessIpcApi, type GithubAppIpcApi } from './githubIpc.js';

const STATUS = { configured: false, appId: null, installations: [], notice: null };

function rig() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const app: GithubAppIpcApi = {
    status: vi.fn(async () => STATUS),
    putSettings: vi.fn(async () => STATUS),
    clear: vi.fn(async () => STATUS),
    refreshInstallations: vi.fn(async () => STATUS)
  };
  const access: GithubAccessIpcApi = { setWorkspaceAccess: vi.fn(async () => undefined), workspaceAccess: vi.fn(async () => null) };
  registerGithubIpc({ handle: (ch, fn) => void handlers.set(ch, fn as (...args: unknown[]) => unknown) }, app, access);
  const call = (ch: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(ch)!({}, ...args));
  return { handlers, app, access, call };
}

describe('registerGithubIpc', () => {
  it('registers every channel', () => {
    expect([...rig().handlers.keys()].sort()).toEqual([...GITHUB_APP_CHANNELS, ...GITHUB_ACCESS_CHANNELS].sort());
  });

  it('forwards only appId and a non-blank PEM', async () => {
    const r = rig();
    await r.call('githubApp:putSettings', { appId: '42', privateKeyPem: 'PEM', extra: 1 });
    await r.call('githubApp:putSettings', { appId: '42', privateKeyPem: '  ' });
    expect(r.app.putSettings).toHaveBeenNthCalledWith(1, { appId: '42', privateKeyPem: 'PEM' });
    expect(r.app.putSettings).toHaveBeenNthCalledWith(2, { appId: '42' });
    await expect(r.call('githubApp:putSettings', null)).rejects.toThrow(/invalid/);
    await expect(r.call('githubApp:putSettings', { appId: 42 })).rejects.toThrow(/App ID/);
    await expect(r.call('githubApp:putSettings', { appId: '42', privateKeyPem: 'x'.repeat(20_000) })).rejects.toThrow(/PEM/);
  });

  it('validates the workspace id and the access before the service sees them', async () => {
    const r = rig();
    await r.call('github:setWorkspaceAccess', 'ws1', { repositories: ['Acme/API', 'acme/api'], level: 'write' });
    expect(r.access.setWorkspaceAccess).toHaveBeenCalledWith('ws1', { repositories: ['acme/api'], level: 'write' });
    await r.call('github:setWorkspaceAccess', 'ws1', null);
    expect(r.access.setWorkspaceAccess).toHaveBeenLastCalledWith('ws1', null);
    await expect(r.call('github:setWorkspaceAccess', 'identity:github-app', null)).rejects.toThrow(/workspace id/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: ['acme/*'], level: 'write' })).rejects.toThrow(/Wildcards/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: [], level: 'write' })).rejects.toThrow(/1 to 100/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: ['acme/api'], level: 'admin' })).rejects.toThrow(/level/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: ['acme'], level: 'read' })).rejects.toThrow(/owner\/repo/);
    await expect(r.call('github:setWorkspaceAccess', 'ws1', { repositories: Array.from({ length: 101 }, (_, i) => `a/r${i}`), level: 'read' })).rejects.toThrow(/1 to 100/);
    expect(r.access.setWorkspaceAccess).toHaveBeenCalledTimes(2);
    await expect(r.call('github:workspaceAccess', '')).rejects.toThrow(/workspace id/);
  });
});
