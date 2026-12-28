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
    onApplyError: vi.fn()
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
