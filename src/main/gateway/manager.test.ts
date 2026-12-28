import { describe, expect, it, vi } from 'vitest';
import { normalizeNetwork, type WorkspaceNetwork } from '../../preload/networkPolicy';
import { FakeDocker } from './__fixtures__/fakeDocker';
import { GATEWAY_IMAGE } from './constants';
import type { GatekeeperEvent } from './control';
import { GatewayManager, type GatewayManagerDeps, type GatewayWorkspaceRef } from './manager';
import type { OwnedContainerInfo } from './services';
import type { GatewayState } from './state';

const A = '01KWAAAAAAAAAAAAAAAAAAAAAA';

function setup(over: Partial<GatewayManagerDeps> = {}) {
  const d = new FakeDocker();
  d.pullResult = 'sha256:gw';
  const pushed: GatewayState[] = [];
  const decisions: { askId: string; decision: string }[] = [];
  let emit: (e: GatekeeperEvent) => void = () => {};
  const workspaces: GatewayWorkspaceRef[] = [{ id: A, dockerEnabled: true }];
  const logs: string[] = [];
  const owned: OwnedContainerInfo[] = [];
  const client = {
    health: vi.fn(async () => ({ ok: true, stateRevision: pushed.at(-1)?.revision ?? 0 })),
    putState: vi.fn(async (s: GatewayState) => {
      pushed.push(s);
      return { stateRevision: s.revision };
    }),
    decideAsk: vi.fn(async (askId: string, decision: string) => {
      decisions.push({ askId, decision });
    }),
    openEvents: vi.fn(async (onEvent: (e: GatekeeperEvent) => void) => {
      emit = onEvent;
      return { close: () => {} };
    })
  };
  const m = new GatewayManager({
    docker: d,
    windows: false,
    linux: true,
    uid: 1000,
    gid: 1000,
    runDir: '/ud/gateway/run',
    tlsDir: '/ud/gateway/tls',
    listWorkspaces: async () => workspaces,
    workspaceContainer: async (id) => {
      const c = await d.inspectContainer(`cf-${id}`);
      return c ? { id: c.Id, name: `cf-${id}`, networks: c.NetworkSettings?.Networks ?? null } : null;
    },
    makeClient: async () => client,
    listOwnedContainers: async () => structuredClone(owned),
    servicesDebounceMs: 0,
    daemonInfo: async () => ({ operatingSystem: 'Docker Desktop' }),
    resolveHostIps: async () => ['192.168.65.254'],
    mcpPort: 7071,
    dockerPort: 7072,
    log: (level, type, message) => logs.push(`${level} ${type} ${message}`),
    sleep: async () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    ...over
  });
  return { d, m, pushed, decisions, emit: (e: GatekeeperEvent) => emit(e), workspaces, logs, client, owned };
}

async function createWorkspace(t: ReturnType<typeof setup>, id: string) {
  const prep = await t.m.prepareWorkspace(id);
  const cid = t.d.addContainer(`cf-${id}`);
  await t.d.connectNetwork(prep.network, cid);
  return { prep, cid };
}

describe('GatewayManager', () => {
  it('starts the gateway once, pulls the pinned image and pushes state', async () => {
    const t = setup();
    await Promise.all([t.m.ensureRunning(), t.m.ensureRunning()]);
    expect(t.d.pulls).toEqual([GATEWAY_IMAGE]);
    expect(t.d.calls.filter((c) => c.startsWith('createContainer'))).toHaveLength(1);
    expect(t.pushed.length).toBeGreaterThanOrEqual(1);
    expect(t.pushed[0].egress.denyCidrs).toEqual(['192.168.65.0/24', '192.168.65.254/32']);
    expect(t.pushed[0].workspaces).toEqual([]);
  });

  it('prepares ws-<id> with the gateway attached and proxy env', async () => {
    const t = setup();
    const { prep } = await createWorkspace(t, A);
    expect(prep.network).toBe(`ws-${A}`);
    expect(prep.env.HTTPS_PROXY).toBe('http://cf-gateway:3128');
    await t.m.workspaceUp(A);
    const w = t.pushed.at(-1)!.workspaces[0];
    expect(w.id).toBe(A);
    expect(w.listeners.workspace.address).toMatch(/^172\.29\.\d+\.2$/);
    expect(w.appEndpoints).toEqual([]);
  });

  it('applies direct mode live and pushes a policy change without touching the container', async () => {
    const t = setup();
    const { cid } = await createWorkspace(t, A);
    const net: WorkspaceNetwork = normalizeNetwork({ mode: 'direct', workspace: { internet: 'deny', local: 'ask' }, containers: { internet: 'ask', local: 'deny' }, allow: [{ pattern: 'pypi.org:443' }] });
    t.workspaces[0].network = net;
    await t.m.applyNetwork(A, net);
    expect(t.d.calls).toContain(`connect fleet-egress ${cid}`);
    expect(t.d.calls.some((c) => c.startsWith(`removeContainer ${cid}`) || c === `start ${cid}`)).toBe(false);
    expect(t.pushed.at(-1)!.workspaces[0].policy).toMatchObject({ workspace: { internet: 'deny', local: 'ask' }, allow: [{ pattern: 'pypi.org:443' }] });
    const filtered = { ...net, mode: 'filtered' as const };
    t.workspaces[0].network = filtered;
    await t.m.applyNetwork(A, filtered);
    expect(t.d.calls).toContain(`disconnect fleet-egress ${cid}`);
  });

  it('never applies direct mode to a container that is not behind the gateway', async () => {
    const t = setup();
    await t.m.ensureRunning();
    const cid = t.d.addContainer(`cf-${A}`);
    await t.m.applyNetwork(A, normalizeNetwork({ mode: 'direct' }));
    expect(t.d.calls).not.toContain(`connect fleet-egress ${cid}`);
  });

  it('recreates a removed gateway, re-attaches workspace networks and replays state', async () => {
    const t = setup();
    await createWorkspace(t, A);
    await t.m.workspaceUp(A);
    const before = t.pushed.length;
    const gw = t.d.containers.get('cf-gateway')!.Id;
    await t.d.removeContainer(gw);
    await t.m.check();
    const newGw = t.d.containers.get('cf-gateway')!.Id;
    expect(newGw).not.toBe(gw);
    expect(t.d.calls).toContain(`connect ws-${A} ${newGw} cf-gateway`);
    expect(t.pushed.length).toBeGreaterThan(before);
    expect(t.pushed.at(-1)!.workspaces[0].listeners.workspace.address).toBeTruthy();
    expect(t.pushed.at(-1)!.revision).toBeGreaterThan(t.pushed[before - 1].revision);
  });

  it('denies asks by default with an audit log, and uses an injected handler', async () => {
    const t = setup();
    await t.m.ensureRunning();
    const ask = { type: 'ask' as const, askId: 'k1', workspaceId: A, subject: 'containers' as const, destination: 'pypi.org:443', category: 'internet' as const, at: 1 };
    t.emit(ask);
    await vi.waitFor(() => expect(t.decisions).toEqual([{ askId: 'k1', decision: 'deny' }]));
    expect(t.logs.some((l) => l.startsWith('info gateway-ask deny containers → pypi.org:443'))).toBe(true);
    t.m.setAskHandler(async () => 'allow');
    t.emit({ ...ask, askId: 'k2' });
    await vi.waitFor(() => expect(t.decisions.at(-1)).toEqual({ askId: 'k2', decision: 'allow' }));
  });

  it('removes the workspace networks and pushes', async () => {
    const t = setup();
    await createWorkspace(t, A);
    await t.d.removeContainer(t.d.containers.get(`cf-${A}`)!.Id);
    await t.m.workspaceRemoved(A);
    expect(t.d.networks.has(`ws-${A}`)).toBe(false);
  });

  it('a failed start is retried on the next call', async () => {
    const t = setup();
    t.d.pullResult = null;
    t.d.pullError = new Error('denied');
    await expect(t.m.ensureRunning()).rejects.toThrow('denied');
    t.d.pullError = null;
    t.d.pullResult = 'sha256:gw';
    await expect(t.m.ensureRunning()).resolves.toBeTruthy();
  });

  it('reports a gatekeeper that never becomes healthy', async () => {
    const t = setup({ readyAttempts: 3 });
    t.client.health.mockRejectedValue(new Error('ENOENT'));
    await expect(t.m.ensureRunning()).rejects.toThrow(/didn't become ready: Error: ENOENT/);
  });

  it('on Windows forwards MCP and the Docker proxy and targets the broker', async () => {
    const t = setup({ windows: true, linux: false });
    await createWorkspace(t, A);
    await t.m.workspaceUp(A);
    const s = t.pushed.at(-1)!;
    expect(s.broker).toEqual({ port: 7073 });
    expect(s.workspaces[0].appEndpoints.map((e) => e.port)).toEqual([7071, 7072]);
    expect(s.workspaces[0].brokerSni?.target).toMatch(/:7070$/);
  });

  it('creates back-<id> on first need with the gateway aliased cf-gateway, and pushes the containers listener', async () => {
    const t = setup();
    await createWorkspace(t, A);
    await t.m.workspaceUp(A);
    const gw = t.d.containers.get('cf-gateway')!.Id;
    expect(await t.m.backNetwork(A)).toBe(`back-${A}`);
    expect(t.d.networks.get(`back-${A}`)!.Internal).toBe(true);
    expect(t.d.calls).toContain(`connect back-${A} ${gw} cf-gateway`);
    expect(t.pushed.at(-1)!.workspaces[0].listeners.containers?.address).toMatch(/^172\.29\./);
    const pushes = t.pushed.length;
    await t.m.backNetwork(A);
    expect(t.pushed.length).toBe(pushes);
  });

  it('forwards launched services and rejoins ws-<id> with their names, keeping the gateway IP', async () => {
    const t = setup();
    const { cid } = await createWorkspace(t, A);
    await t.m.workspaceUp(A);
    await t.m.backNetwork(A);
    const gw = t.d.containers.get('cf-gateway')!.Id;
    const wsIp = t.pushed.at(-1)!.workspaces[0].listeners.workspace.address;
    t.owned.push({
      Id: 'app0123456789abcdef',
      Name: '/p-app-1',
      State: { Running: true },
      Config: { ExposedPorts: { '3000/tcp': {} } },
      NetworkSettings: { Networks: { p_default: { Aliases: ['app'] }, [`back-${A}`]: { IPAddress: '172.29.2.9' } } }
    });
    t.m.servicesChanged(A);
    t.m.servicesChanged(A);
    await vi.waitFor(() => expect(t.pushed.at(-1)!.workspaces[0].services).toHaveLength(1));
    await t.m.servicesIdle(A);
    const w = t.pushed.at(-1)!.workspaces[0];
    expect(w.services).toEqual([{ port: 3000, target: '172.29.2.9:3000', names: ['app', 'p-app-1'] }]);
    expect(w.listeners.workspace.address).toBe(wsIp);
    expect(t.d.calls.filter((c) => c.startsWith(`connect ws-${A} ${gw}`)).at(-1)).toBe(`connect ws-${A} ${gw} cf-gateway,app,p-app-1 @${wsIp}`);
    expect(t.d.calls.some((c) => c === `start ${cid}` || c.startsWith(`removeContainer ${cid}`))).toBe(false);

    const reconnects = t.d.calls.filter((c) => c.startsWith(`disconnect ws-${A}`)).length;
    t.m.servicesChanged(A);
    await vi.waitFor(() => expect(t.pushed.length).toBeGreaterThan(0));
    await t.m.servicesIdle(A);
    expect(t.d.calls.filter((c) => c.startsWith(`disconnect ws-${A}`)).length).toBe(reconnects);

    t.owned.length = 0;
    t.m.servicesChanged(A);
    await vi.waitFor(() => expect(t.pushed.at(-1)!.workspaces[0].services).toEqual([]));
    await t.m.servicesIdle(A);
    expect(t.d.calls.filter((c) => c.startsWith(`connect ws-${A} ${gw}`)).at(-1)).toBe(`connect ws-${A} ${gw} cf-gateway @${wsIp}`);
  });

  it('logs services it cannot forward once per change', async () => {
    const t = setup();
    await createWorkspace(t, A);
    await t.m.workspaceUp(A);
    await t.m.backNetwork(A);
    const svc = (name: string, ip: string): OwnedContainerInfo => ({
      Id: `${name}0123456789abcdef`,
      Name: `/${name}`,
      State: { Running: true },
      Config: { ExposedPorts: { '3000/tcp': {} } },
      NetworkSettings: { Networks: { [`back-${A}`]: { IPAddress: ip } } }
    });
    t.owned.push(svc('api', '172.29.2.9'), svc('web', '172.29.2.10'));
    await t.m.reconcileServices(A);
    await t.m.reconcileServices(A);
    expect(t.logs.filter((l) => l.includes('gateway-services not forwarded'))).toEqual(['warn gateway-services not forwarded: web:3000 conflicts with api:3000; one service per port']);
  });
});

describe('GatewayManager link mode (CONTRACT v2)', () => {
  function linkedSetup(contract: number | undefined) {
    const audits: unknown[] = [];
    const sweeps = vi.fn(async () => {});
    const prepared = vi.fn(async () => {});
    const t = setup({ audit: (r) => audits.push(r), sweepLinkCerts: sweeps, prepareLinkTls: prepared });
    t.client.health.mockImplementation(async () => ({ ok: true, stateRevision: 0, ...(contract === undefined ? {} : { contract }) }));
    return { ...t, audits, sweeps, prepared };
  }

  it('creates linked containers only when the gateway reports contract 2', async () => {
    const v2 = linkedSetup(2);
    const p = await v2.m.prepareWorkspace(A, { dockerEnabled: true });
    expect(p.link).toBe(true);
    expect(p.env.FLEET_SHIM_GATEWAY).toBe('cf-gateway:7443');
    expect(p.env.HTTPS_PROXY).toBe('http://127.0.0.1:3128');
    expect(v2.m.contract).toBe(2);
    expect(v2.prepared).toHaveBeenCalledTimes(1);
    expect(v2.sweeps).toHaveBeenCalledTimes(1);

    const v1 = linkedSetup(undefined);
    const q = await v1.m.prepareWorkspace(A);
    expect(q.link).toBe(false);
    expect(q.env.HTTPS_PROXY).toBe('http://cf-gateway:3128');
    expect(q.env.FLEET_SHIM_GATEWAY).toBeUndefined();
    expect(v1.m.contract).toBe(1);
  });

  it('pushes link for a labelled container under contract 2 and never under contract 1', async () => {
    for (const [contract, linked] of [[2, true], [1, false]] as const) {
      const t = linkedSetup(contract);
      const { cid } = await createWorkspace(t, A);
      const real = t.d.inspectContainer.bind(t.d);
      t.m['deps'].workspaceContainer = async (id: string) => {
        const c = await real(`cf-${id}`);
        return c ? { id: cid, name: `cf-${id}`, networks: c.NetworkSettings?.Networks ?? null, labels: { 'claude-fleet.link': '1' } } : null;
      };
      await t.m.workspaceUp(A);
      const w = t.pushed.at(-1)!.workspaces[0];
      expect(w.link !== undefined).toBe(linked);
      if (linked) expect(w.link).toEqual({ san: `spiffe://fleet/ws/${A.toLowerCase()}`, port: 7443 });
    }
  });

  it('writes Require TLS refusals and exemption use as network-access audit rows', async () => {
    const t = linkedSetup(2);
    await t.m.ensureRunning();
    t.emit({ type: 'decision', workspaceId: A, subject: 'containers', destination: 'deb.debian.org:80', decision: 'allow', source: 'policy', reason: 'tls-exempt', at: 1 });
    t.emit({ type: 'decision', workspaceId: A, subject: 'workspace', destination: 'example.com:80', decision: 'deny', source: 'policy', reason: 'require-tls', at: 2 });
    expect(t.audits).toMatchObject([
      { type: 'network-access', level: 'info', workspaceId: A, extra: { outcome: 'tls-exempt-used', subject: 'containers', destination: 'deb.debian.org:80' } },
      { type: 'network-access', level: 'warn', workspaceId: A, extra: { outcome: 'require-tls', subject: 'workspace', destination: 'example.com:80' } }
    ]);
    expect(t.logs.some((l) => l.includes('gateway-decision'))).toBe(false);
  });

  it('reserves the link port for services', () => {
    const t = setup();
    expect((t.m as unknown as { reservedPorts(): number[] }).reservedPorts()).toContain(7443);
  });
});
