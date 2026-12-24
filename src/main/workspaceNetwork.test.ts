import { describe, expect, it, vi } from 'vitest';
import {
  OWNER_LABEL,
  connectWorkspaceNetwork,
  ensureWorkspaceNetwork,
  networkCreateSpec,
  onDefaultBridge,
  removeWorkspaceNetwork,
  workspaceNetworkName,
  type NetworkDocker
} from './workspaceNetwork';

const ID = '01JTESTWORKSPACE000000000A';
const err = (statusCode: number) => Object.assign(new Error(`status ${statusCode}`), { statusCode });

function fakeDocker(networks: Record<string, Record<string, string>> = {}) {
  const d: NetworkDocker & { calls: string[] } = {
    calls: [],
    inspectNetwork: vi.fn(async (name: string) => {
      if (!(name in networks)) throw err(404);
      return { Labels: networks[name] };
    }),
    createNetwork: vi.fn(async (spec) => {
      d.calls.push(`create ${spec.Name}`);
      networks[spec.Name] = spec.Labels;
    }),
    connectNetwork: vi.fn(async (name: string, c: string) => { d.calls.push(`connect ${name} ${c}`); }),
    removeNetwork: vi.fn(async (name: string) => { d.calls.push(`remove ${name}`); delete networks[name]; })
  };
  return d;
}

describe('networkCreateSpec', () => {
  it('is a labelled user-defined bridge named fleet-<id>', () => {
    expect(workspaceNetworkName(ID)).toBe(`fleet-${ID}`);
    expect(networkCreateSpec(ID)).toEqual({
      Name: `fleet-${ID}`,
      Driver: 'bridge',
      CheckDuplicate: true,
      Labels: { [OWNER_LABEL]: ID, 'com.claude-fleet.managed': 'true' }
    });
  });
});

describe('onDefaultBridge', () => {
  it('reads attached networks first, then NetworkMode', () => {
    expect(onDefaultBridge({ networks: { bridge: {} } })).toBe(true);
    expect(onDefaultBridge({ networks: { bridge: {}, [`fleet-${ID}`]: {} } })).toBe(true);
    expect(onDefaultBridge({ networks: { [`fleet-${ID}`]: {} }, networkMode: 'default' })).toBe(false);
    expect(onDefaultBridge({ networks: {}, networkMode: 'default' })).toBe(true);
    expect(onDefaultBridge({ networkMode: 'bridge' })).toBe(true);
    expect(onDefaultBridge({ networkMode: `fleet-${ID}` })).toBe(false);
    expect(onDefaultBridge({})).toBe(false);
  });
});

describe('ensureWorkspaceNetwork', () => {
  it('creates the network when missing and is idempotent', async () => {
    const d = fakeDocker();
    await ensureWorkspaceNetwork(d, ID);
    await ensureWorkspaceNetwork(d, ID);
    expect(d.calls).toEqual([`create fleet-${ID}`]);
  });

  it('refuses a same-named network another owner created', async () => {
    const d = fakeDocker({ [`fleet-${ID}`]: { [OWNER_LABEL]: 'someone-else' } });
    await expect(ensureWorkspaceNetwork(d, ID)).rejects.toThrow(/not owned/);
  });

  it('accepts losing a create race to its own network', async () => {
    const d = fakeDocker();
    d.createNetwork = vi.fn(async () => {
      (d.inspectNetwork as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ Labels: { [OWNER_LABEL]: ID } });
      throw err(409);
    });
    await expect(ensureWorkspaceNetwork(d, ID)).resolves.toBe(`fleet-${ID}`);
  });
});

describe('connectWorkspaceNetwork', () => {
  it('connects a container still on the default bridge', async () => {
    const d = fakeDocker();
    expect(await connectWorkspaceNetwork(d, ID, { id: 'c1', networks: { bridge: {} } })).toBe(true);
    expect(d.calls).toEqual([`create fleet-${ID}`, `connect fleet-${ID} c1`]);
  });

  it('skips a container already attached', async () => {
    const d = fakeDocker({ [`fleet-${ID}`]: { [OWNER_LABEL]: ID } });
    expect(await connectWorkspaceNetwork(d, ID, { id: 'c1', networks: { [`fleet-${ID}`]: {} } })).toBe(false);
    expect(d.calls).toEqual([]);
  });

  it('treats the daemon\'s already-attached 403 as done and rethrows anything else', async () => {
    const d = fakeDocker({ [`fleet-${ID}`]: { [OWNER_LABEL]: ID } });
    d.connectNetwork = vi.fn(async () => { throw err(403); });
    expect(await connectWorkspaceNetwork(d, ID, { id: 'c1' })).toBe(false);
    d.connectNetwork = vi.fn(async () => { throw err(500); });
    await expect(connectWorkspaceNetwork(d, ID, { id: 'c1' })).rejects.toThrow('status 500');
  });
});

describe('removeWorkspaceNetwork', () => {
  it('removes an owned network', async () => {
    const d = fakeDocker({ [`fleet-${ID}`]: { [OWNER_LABEL]: ID } });
    await removeWorkspaceNetwork(d, ID);
    expect(d.calls).toEqual([`remove fleet-${ID}`]);
  });

  it('leaves a missing or foreign network alone', async () => {
    const missing = fakeDocker();
    await removeWorkspaceNetwork(missing, ID);
    const foreign = fakeDocker({ [`fleet-${ID}`]: { [OWNER_LABEL]: 'other' } });
    await removeWorkspaceNetwork(foreign, ID);
    expect([...missing.calls, ...foreign.calls]).toEqual([]);
  });
});
