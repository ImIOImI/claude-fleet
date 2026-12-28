import { describe, expect, it, vi } from 'vitest';
import { normalizeNetwork, type WorkspaceNetwork } from '../preload/networkPolicy';
import { NETWORK_CHANNELS, registerNetworkIpc, type NetworkAccessIpcApi, type NetworkIpcDeps } from './networkIpc';

const ID = '01KW0000000000000000000000';

function setup(kind: 'container' | 'local' | null = 'container') {
  const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  let stored: WorkspaceNetwork | undefined;
  const deps: NetworkIpcDeps = {
    readKind: async () => kind,
    readNetwork: async () => stored,
    writeNetwork: vi.fn(async (_id, n) => {
      stored = n;
    }),
    apply: vi.fn(async () => {}),
    broadcast: vi.fn(),
    onApplyError: vi.fn(),
    login: vi.fn(async () => 'troy'),
    audit: vi.fn(),
    now: () => 1000
  };
  const access: NetworkAccessIpcApi = {
    accessRequests: vi.fn(() => []),
    answerAccessRequest: vi.fn(async () => undefined),
    grants: vi.fn(async () => []),
    revokeGrant: vi.fn(async () => undefined)
  };
  registerNetworkIpc({ handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => handlers.set(ch, fn) } as never, deps, access);
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a);
  return { deps, call, access, handlers };
}

describe('network IPC', () => {
  it('returns defaults when nothing is stored', async () => {
    const { call } = setup();
    expect(await call('network:get', ID)).toEqual(normalizeNetwork(undefined));
  });

  it('saves, applies live and broadcasts', async () => {
    const { call, deps } = setup();
    const n = await call('network:set', ID, { mode: 'direct', allow: [{ pattern: 'PyPI.org:443' }] });
    expect(n).toMatchObject({ mode: 'direct', allow: [{ pattern: 'pypi.org:443' }] });
    expect(deps.writeNetwork).toHaveBeenCalledWith(ID, n);
    expect(deps.apply).toHaveBeenCalledWith(ID, n);
    expect(deps.broadcast).toHaveBeenCalledWith({ workspaceId: ID, network: n });
    expect(await call('network:get', ID)).toEqual(n);
  });

  it('keeps the saved policy when the live apply fails', async () => {
    const { call, deps } = setup();
    vi.mocked(deps.apply).mockRejectedValueOnce(new Error('gateway down'));
    await call('network:set', ID, {});
    expect(deps.onApplyError).toHaveBeenCalled();
    expect(deps.broadcast).toHaveBeenCalled();
  });

  it('rejects invalid patterns, bad ids and non-container workspaces', async () => {
    await expect(setup().call('network:set', ID, { allow: [{ pattern: 'not a host' }] })).rejects.toThrow(/Invalid network pattern/);
    await expect(setup().call('network:get', 42)).rejects.toThrow();
    await expect(setup('local').call('network:get', ID)).rejects.toThrow(/container workspaces only/);
    await expect(setup(null).call('network:set', ID, {})).rejects.toThrow(/no workspace/);
  });

  it('registers every channel and validates access-request ids and workspace kinds', async () => {
    const { handlers, call, access } = setup();
    expect([...handlers.keys()].sort()).toEqual([...NETWORK_CHANNELS].sort());
    await expect(Promise.resolve().then(() => call('network:answerAccessRequest', 'bad id!', { allow: false }))).rejects.toThrow(/Bad request id/);
    await call('network:answerAccessRequest', 'req-1', { allow: false });
    expect(access.answerAccessRequest).toHaveBeenCalledWith('req-1', { allow: false });
    await expect(call('network:revokeGrant', ID, '../x')).rejects.toThrow(/Bad grant id/);
    await call('network:revokeGrant', ID, 'g1');
    expect(access.revokeGrant).toHaveBeenCalledWith(ID, 'g1');
    await expect(setup('local').call('network:grants', ID)).rejects.toThrow(/container workspaces only/);
    expect(await call('network:grants', ID)).toEqual([]);
  });
});

describe('Require TLS exemptions over network:set (D290)', () => {
  it('stamps new exemptions with login and time, keeps existing metadata, and audits adds and removes', async () => {
    const { call, deps } = setup();
    const first = (await call('network:set', ID, { containers: { tls: 'require', tlsExempt: [{ pattern: 'Deb.Debian.org:80', note: 'apt', addedBy: 'spoofed', addedAt: 5 }] } })) as WorkspaceNetwork;
    expect(first.containers.tls).toBe('require');
    expect(first.containers.tlsExempt).toEqual([{ pattern: 'deb.debian.org:80', note: 'apt', addedBy: 'troy', addedAt: 1000 }]);
    expect(vi.mocked(deps.audit!).mock.calls.map(([r]) => [r.extra.outcome, r.extra.pattern, r.extra.subject, r.extra.login])).toEqual([
      ['tls-exempt-added', 'deb.debian.org:80', 'containers', 'troy']
    ]);
    deps.now = () => 2000;
    const second = (await call('network:set', ID, {
      containers: { tls: 'require', tlsExempt: [{ pattern: 'deb.debian.org:80', addedAt: 9 }, { pattern: '*.corp.example:80', addedAt: 9 }] }
    })) as WorkspaceNetwork;
    expect(second.containers.tlsExempt).toEqual([
      { pattern: 'deb.debian.org:80', note: 'apt', addedBy: 'troy', addedAt: 1000 },
      { pattern: '*.corp.example:80', addedBy: 'troy', addedAt: 2000 }
    ]);
    await call('network:set', ID, { containers: { tls: 'require', tlsExempt: [{ pattern: '*.corp.example:80' }] } });
    const outcomes = vi.mocked(deps.audit!).mock.calls.map(([r]) => `${r.extra.outcome} ${r.extra.pattern}`);
    expect(outcomes).toEqual(['tls-exempt-added deb.debian.org:80', 'tls-exempt-added *.corp.example:80', 'tls-exempt-removed deb.debian.org:80']);
    expect(vi.mocked(deps.audit!).mock.calls.at(-1)![0]).toMatchObject({ type: 'network-access', level: 'info', message: 'plain HTTP exemption deb.debian.org:80 removed for containers by troy' });
  });

  it('rejects an invalid exemption without writing', async () => {
    const { call, deps } = setup();
    await expect(call('network:set', ID, { workspace: { tlsExempt: [{ pattern: 'nope nope' }] } })).rejects.toThrow('Invalid exemption pattern');
    expect(deps.writeNetwork).not.toHaveBeenCalled();
  });

  it('does not ask for the login when exemptions are unchanged', async () => {
    const { call, deps } = setup();
    await call('network:set', ID, { workspace: { tls: 'require' } });
    expect(deps.login).not.toHaveBeenCalled();
    expect(deps.audit).not.toHaveBeenCalled();
  });
});
