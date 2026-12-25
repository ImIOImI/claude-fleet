import { describe, expect, it, vi } from 'vitest';
import {
  OWNER_LABEL,
  FLEET_SUBNET_POOL,
  connectWorkspaceNetwork,
  createWithFleetSubnet,
  ensureWorkspaceNetwork,
  isPoolOverlap,
  pickSubnet,
  usedSubnets,
  networkCreateSpec,
  onDefaultBridge,
  removeWorkspaceNetwork,
  workspaceNetworkName,
  type NetworkDocker
} from './workspaceNetwork';

const ID = '01JTESTWORKSPACE000000000A';
const err = (statusCode: number) => Object.assign(new Error(`status ${statusCode}`), { statusCode });

function fakeDocker(networks: Record<string, Record<string, string>> = {}, subnets: string[] = []) {
  const d: NetworkDocker & { calls: string[]; specs: unknown[] } = {
    calls: [],
    specs: [],
    listNetworks: vi.fn(async () => subnets.map((Subnet) => ({ IPAM: { Config: [{ Subnet }] } }))),
    inspectNetwork: vi.fn(async (name: string) => {
      if (!(name in networks)) throw err(404);
      return { Labels: networks[name] };
    }),
    createNetwork: vi.fn(async (spec) => {
      d.calls.push(`create ${spec.Name}`);
      d.specs.push(spec);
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
    expect(networkCreateSpec(ID, '172.29.3.0/24').IPAM).toEqual({ Driver: 'default', Config: [{ Subnet: '172.29.3.0/24' }] });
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

describe('pickSubnet', () => {
  it('takes the first /24 of the fleet pool that overlaps nothing', () => {
    expect(FLEET_SUBNET_POOL).toBe('172.29.0.0/16');
    expect(pickSubnet([])).toBe('172.29.0.0/24');
    expect(pickSubnet(['172.17.0.0/16', '172.29.0.0/24', '172.29.1.0/24'])).toBe('172.29.2.0/24');
    expect(pickSubnet(['172.29.0.0/23', '172.29.2.128/25'])).toBe('172.29.3.0/24');
    expect(pickSubnet(['fd00::/64', 'garbage', '172.29.0.0/24'])).toBe('172.29.1.0/24');
  });

  it('returns null when a wider network covers the pool or every /24 is used', () => {
    expect(pickSubnet(['172.16.0.0/12'])).toBeNull();
    expect(pickSubnet(['172.29.0.0/16'])).toBeNull();
    const all = Array.from({ length: 256 }, (_, i) => `172.29.${i}.0/24`);
    expect(pickSubnet(all)).toBeNull();
    expect(pickSubnet(all.slice(0, 255))).toBe('172.29.255.0/24');
    expect(pickSubnet([], '10.9.0.0/23')).toBe('10.9.0.0/24');
  });

  it('reads every IPAM subnet from a network listing', () => {
    expect(usedSubnets([{ IPAM: { Config: [{ Subnet: '172.17.0.0/16' }, {}] } }, { IPAM: null }, {}])).toEqual(['172.17.0.0/16']);
  });
});

describe('createWithFleetSubnet', () => {
  const overlap = Object.assign(new Error('(HTTP code 403) Pool overlaps with other one on this address space'), { statusCode: 403 });

  it('retries the next free subnet when the daemon reports an overlap', async () => {
    const tried: (string | undefined)[] = [];
    const out = await createWithFleetSubnet(async () => [], async (s) => {
      tried.push(s);
      if (tried.length < 3) throw overlap;
      return s;
    });
    expect(tried).toEqual(['172.29.0.0/24', '172.29.1.0/24', '172.29.2.0/24']);
    expect(out).toBe('172.29.2.0/24');
  });

  it('gives up after a few overlaps and rethrows anything else at once', async () => {
    let n = 0;
    await expect(createWithFleetSubnet(async () => [], async () => { n++; throw overlap; })).rejects.toBe(overlap);
    expect(n).toBe(6);
    n = 0;
    await expect(createWithFleetSubnet(async () => [], async () => { n++; throw err(500); })).rejects.toThrow('status 500');
    expect(n).toBe(1);
  });

  it('lets Docker choose when the pool is full', async () => {
    const out = await createWithFleetSubnet(async () => [{ IPAM: { Config: [{ Subnet: '172.29.0.0/16' }] } }], async (s) => s ?? 'docker');
    expect(out).toBe('docker');
  });

  it('recognises the overlap refusal only', () => {
    expect(isPoolOverlap(overlap)).toBe(true);
    expect(isPoolOverlap({ statusCode: 400, json: { message: 'invalid pool request: Pool overlaps with other one on this address space' } })).toBe(true);
    expect(isPoolOverlap(err(409))).toBe(false);
    expect(isPoolOverlap(err(500))).toBe(false);
  });
});

describe('ensureWorkspaceNetwork', () => {
  it('creates the network on a free fleet /24 when missing and is idempotent', async () => {
    const d = fakeDocker({}, ['172.17.0.0/16', '172.29.0.0/24']);
    await ensureWorkspaceNetwork(d, ID);
    await ensureWorkspaceNetwork(d, ID);
    expect(d.calls).toEqual([`create fleet-${ID}`]);
    expect((d.specs[0] as { IPAM: unknown }).IPAM).toEqual({ Driver: 'default', Config: [{ Subnet: '172.29.1.0/24' }] });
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
