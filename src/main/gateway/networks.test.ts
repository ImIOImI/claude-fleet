import { describe, expect, it } from 'vitest';
import { FakeDocker } from './__fixtures__/fakeDocker';
import {
  ensureBackNetwork,
  ensureGatewayNetwork,
  ensureWorkspaceGatewayNetwork,
  gatewayNetworkSpec,
  isBehindGateway,
  removeWorkspaceGatewayNetworks,
  reconnectGatewayWithAliases,
  setDirectEgress
} from './networks';

const ID = '01KW0000000000000000000000';

describe('gateway network naming and specs', () => {
  it('names and labels ws, back and egress networks', () => {
    expect(gatewayNetworkSpec('ws', ID)).toEqual({
      Name: `ws-${ID}`, Driver: 'bridge', CheckDuplicate: true, Internal: true,
      Labels: { 'claude-fleet.role': 'ws', 'com.claude-fleet.managed': 'true', 'claude-fleet.network-of': ID }
    });
    expect(gatewayNetworkSpec('back', ID).Name).toBe(`back-${ID}`);
    expect(gatewayNetworkSpec('back', ID).Internal).toBe(true);
    const egress = gatewayNetworkSpec('egress', null, '172.29.9.0/24');
    expect(egress).toMatchObject({ Name: 'fleet-egress', Internal: false, IPAM: { Config: [{ Subnet: '172.29.9.0/24' }] } });
    expect(egress.Labels['claude-fleet.network-of']).toBeUndefined();
  });

  it('never carries the owner label the Docker proxy treats as attachable', () => {
    expect(gatewayNetworkSpec('ws', ID).Labels['claude-fleet.owner']).toBeUndefined();
    expect(gatewayNetworkSpec('back', ID).Labels['claude-fleet.owner']).toBeUndefined();
  });
});

describe('ensureGatewayNetwork', () => {
  it('creates with a fleet-pool subnet, then reuses', async () => {
    const d = new FakeDocker();
    expect(await ensureGatewayNetwork(d, 'ws', ID)).toBe(`ws-${ID}`);
    expect(d.networks.get(`ws-${ID}`)?.Subnet).toMatch(/^172\.29\.\d+\.0\/24$/);
    await ensureGatewayNetwork(d, 'ws', ID);
    expect(d.calls.filter((c) => c.startsWith('createNetwork'))).toHaveLength(1);
  });

  it('allocates distinct subnets', async () => {
    const d = new FakeDocker();
    await ensureGatewayNetwork(d, 'ws', ID);
    await ensureGatewayNetwork(d, 'back', ID);
    await ensureGatewayNetwork(d, 'egress', null);
    const subnets = [...d.networks.values()].map((n) => n.Subnet);
    expect(new Set(subnets).size).toBe(3);
  });

  it('refuses a same-named network that is not internal or not ours', async () => {
    const d = new FakeDocker();
    await d.createNetwork({ ...gatewayNetworkSpec('ws', ID), Internal: false });
    await expect(ensureGatewayNetwork(d, 'ws', ID)).rejects.toThrow(/not internal/);
    const e = new FakeDocker();
    await e.createNetwork({ ...gatewayNetworkSpec('ws', ID), Labels: {} });
    await expect(ensureGatewayNetwork(e, 'ws', ID)).rejects.toThrow(/not created by claude-fleet/);
  });
});

describe('gateway attachment', () => {
  it('attaches the gateway with the cf-gateway alias on ws-* and reports its IP', async () => {
    const d = new FakeDocker();
    const gw = d.addContainer('cf-gateway');
    const r = await ensureWorkspaceGatewayNetwork(d, ID, { id: gw, name: 'cf-gateway' });
    expect(r.network).toBe(`ws-${ID}`);
    expect(r.gatewayIp).toMatch(/^172\.29\.\d+\.2$/);
    expect(d.calls).toContain(`connect ws-${ID} ${gw} cf-gateway`);
    const again = await ensureWorkspaceGatewayNetwork(d, ID, { id: gw, name: 'cf-gateway' });
    expect(again.gatewayIp).toBe(r.gatewayIp);
    expect(d.calls.filter((c) => c.startsWith('connect'))).toHaveLength(1);
  });

  it('attaches back-<id> with the cf-gateway alias', async () => {
    const d = new FakeDocker();
    const gw = d.addContainer('cf-gateway');
    const r = await ensureBackNetwork(d, ID, { id: gw, name: 'cf-gateway' });
    expect(r.network).toBe(`back-${ID}`);
    expect((await d.inspectNetwork(r.network)).Internal).toBe(true);
    expect(d.calls).toContain(`connect back-${ID} ${gw} cf-gateway`);
  });

  it('reconnects with a new alias set and keeps the same IP', async () => {
    const d = new FakeDocker();
    const gw = d.addContainer('cf-gateway');
    const { gatewayIp } = await ensureWorkspaceGatewayNetwork(d, ID, { id: gw, name: 'cf-gateway' });
    const ip = await reconnectGatewayWithAliases(d, `ws-${ID}`, gw, 'cf-gateway', ['cf-gateway', 'app', 'db']);
    expect(ip).toBe(gatewayIp);
    expect(d.calls.slice(-2)).toEqual([`disconnect ws-${ID} ${gw}`, `connect ws-${ID} ${gw} cf-gateway,app,db @${gatewayIp}`]);
  });

  it('falls back to any address when the old one is taken', async () => {
    const d = new FakeDocker();
    const gw = d.addContainer('cf-gateway');
    const { gatewayIp } = await ensureWorkspaceGatewayNetwork(d, ID, { id: gw, name: 'cf-gateway' });
    const orig = d.disconnectNetwork.bind(d);
    d.disconnectNetwork = async (name, id) => {
      await orig(name, id);
      await d.connectNetwork(name, d.addContainer('squatter'), { ipv4: gatewayIp! });
    };
    const ip = await reconnectGatewayWithAliases(d, `ws-${ID}`, gw, 'cf-gateway', ['cf-gateway', 'app']);
    expect(ip).not.toBe(gatewayIp);
    expect(ip).toMatch(/^172\.29\./);
  });

  it('removal detaches the gateway before removing both networks', async () => {
    const d = new FakeDocker();
    const gw = d.addContainer('cf-gateway');
    await ensureWorkspaceGatewayNetwork(d, ID, { id: gw, name: 'cf-gateway' });
    await ensureBackNetwork(d, ID, { id: gw, name: 'cf-gateway' });
    await removeWorkspaceGatewayNetworks(d, ID, gw);
    expect(d.networks.size).toBe(0);
    const order = d.calls.filter((c) => /^(disconnect|removeNetwork) ws-/.test(c));
    expect(order).toEqual([`disconnect ws-${ID} ${gw}`, `removeNetwork ws-${ID}`]);
    await removeWorkspaceGatewayNetworks(d, ID, gw);
  });
});

describe('direct mode (D258)', () => {
  it('connects and disconnects fleet-egress live', async () => {
    const d = new FakeDocker();
    const c = d.addContainer('cf-ws');
    const nets = () => d.containers.get('cf-ws')!.NetworkSettings!.Networks!;
    expect(await setDirectEgress(d, { id: c, networks: nets() }, true)).toBe(true);
    expect('fleet-egress' in nets()).toBe(true);
    expect(await setDirectEgress(d, { id: c, networks: nets() }, true)).toBe(false);
    expect(await setDirectEgress(d, { id: c, networks: nets() }, false)).toBe(true);
    expect('fleet-egress' in nets()).toBe(false);
    expect(await setDirectEgress(d, { id: c, networks: nets() }, false)).toBe(false);
  });
});

describe('isBehindGateway', () => {
  it('is true only on its own ws-<id>', () => {
    expect(isBehindGateway(ID, { [`ws-${ID}`]: {} })).toBe(true);
    expect(isBehindGateway(ID, { [`fleet-${ID}`]: {} })).toBe(false);
    expect(isBehindGateway(ID, { 'ws-OTHER': {} })).toBe(false);
    expect(isBehindGateway(ID, null)).toBe(false);
  });
});
