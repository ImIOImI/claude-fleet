// The Docker proxy behind the gateway against a real daemon (D248, D256). An
// alpine/socat container stands in for the gateway and forwards one service.
// Imported by dockerProxy/proxy.docker.test.ts (DOCKER_PROXY_IT=1).
import Docker from 'dockerode';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ImageStore } from '../dockerProxy/images';
import { removeOwnedObjects, type OwnedDocker } from '../dockerProxy/lifecycle';
import { DockerProxy } from '../dockerProxy/server';
import { EGRESS_NETWORK, ROLE_LABEL, backNetworkName, wsNetworkName } from './constants';
import {
  attachGateway,
  ensureBackNetwork,
  ensureGatewayNetwork,
  reconnectGatewayWithAliases,
  removeWorkspaceGatewayNetworks,
  type GatewayNetworkDocker
} from './networks';
import { deriveServices, gatewayAliases, type OwnedContainerInfo } from './services';

const RUN = process.env.GATEWAY_IT === '1' || process.env.DOCKER_PROXY_IT === '1';
const WS = `01JGP${randomBytes(8).toString('hex').toUpperCase()}`;
const BUSYBOX = 'busybox:1.36';
const SOCAT = 'alpine/socat:1.8.0.1';
const docker = new Docker();
const direct: string[] = [];

const d: GatewayNetworkDocker = {
  listNetworks: () => docker.listNetworks(),
  inspectNetwork: (name) => docker.getNetwork(name).inspect(),
  createNetwork: (spec) => docker.createNetwork(spec),
  connectNetwork: (name, id, opts) =>
    docker.getNetwork(name).connect({
      Container: id,
      EndpointConfig: { ...(opts?.aliases ? { Aliases: opts.aliases } : {}), ...(opts?.ipv4 ? { IPAMConfig: { IPv4Address: opts.ipv4 } } : {}) }
    }),
  disconnectNetwork: (name, id) => docker.getNetwork(name).disconnect({ Container: id, Force: true }),
  removeNetwork: (name) => docker.getNetwork(name).remove()
};

const owned: OwnedDocker = {
  listContainers: (o) => docker.listContainers(o),
  stopContainer: (id) => docker.getContainer(id).stop({ t: 1 }),
  removeContainer: (id) => docker.getContainer(id).remove({ force: true, v: true }),
  listNetworks: (o) => docker.listNetworks(o),
  removeNetwork: (id) => docker.getNetwork(id).remove(),
  listVolumes: (o) => docker.listVolumes(o),
  removeVolume: (n) => docker.getVolume(n).remove(),
  removeImage: (id) => docker.getImage(id).remove()
};

async function pull(ref: string): Promise<void> {
  const stream = (await docker.pull(ref)) as NodeJS.ReadableStream;
  await new Promise<void>((resolve, reject) => docker.modem.followProgress(stream, (e: Error | null) => (e ? reject(e) : resolve())));
}

async function exec(id: string, cmd: string[], detach = false): Promise<{ code: number; out: string }> {
  const e = await docker.getContainer(id).exec({ Cmd: cmd, AttachStdout: !detach, AttachStderr: !detach });
  if (detach) {
    await e.start({ Detach: true });
    return { code: 0, out: '' };
  }
  const stream = await e.start({ hijack: true, stdin: false });
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  docker.modem.demuxStream(stream, out, out);
  await new Promise((r) => stream.on('end', r));
  return { code: (await e.inspect()).ExitCode ?? -1, out: Buffer.concat(chunks).toString('utf8') };
}

describe.skipIf(!RUN)('Docker proxy behind the gateway (real Docker)', () => {
  let dir: string;
  let sock: string;
  let proxy: DockerProxy;
  let store: ImageStore;
  let gw: string;
  let ws: string;
  const gwName = `cf-gw-pit-${WS.toLowerCase()}`;
  const net = `it_${WS.toLowerCase()}`;
  let app: string;

  function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        { socketPath: sock, method, path, headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            let json: unknown = null;
            try {
              json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              /* stream */
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
        }
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  beforeAll(async () => {
    await Promise.all([pull(BUSYBOX), pull(SOCAT)]);
    dir = mkdtempSync(join(tmpdir(), 'gw-proxy-it-'));
    sock = join(dir, 'docker.sock');
    store = new ImageStore(join(dir, 'images.json'));
    await ensureGatewayNetwork(d, 'egress', null);
    const g = await docker.createContainer({
      name: gwName,
      Image: SOCAT,
      Entrypoint: ['sleep', '600'],
      Labels: { [ROLE_LABEL]: 'gateway' },
      HostConfig: { NetworkMode: EGRESS_NETWORK }
    });
    gw = g.id;
    direct.push(gw);
    await g.start();
    await ensureGatewayNetwork(d, 'ws', WS);
    await attachGateway(d, wsNetworkName(WS), gw, gwName);
    const w = await docker.createContainer({
      name: `cf-${WS}`,
      Image: BUSYBOX,
      Cmd: ['sh', '-c', 'mkdir -p /www && echo workspace > /www/index.html && exec httpd -f -p 8080 -h /www'],
      HostConfig: { NetworkMode: wsNetworkName(WS) }
    });
    ws = w.id;
    direct.push(ws);
    await w.start();
    proxy = new DockerProxy({
      workspaceId: WS,
      upstreamSocket: '/var/run/docker.sock',
      images: store,
      workspaceContainer: `cf-${WS}`,
      gateway: {
        backNetwork: async () => (await ensureBackNetwork(d, WS, { id: gw, name: gwName })).network,
        containersChanged: () => {}
      }
    });
    await proxy.listen(sock);
  }, 180_000);

  afterAll(async () => {
    proxy?.close();
    for (const id of direct) await docker.getContainer(id).remove({ force: true }).catch(() => undefined);
    const errors = await removeOwnedObjects(owned, WS, await store.list());
    await removeWorkspaceGatewayNetworks(d, WS, null).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    expect(errors).toEqual([]);
  }, 120_000);

  it('creates compose networks internal and puts launched containers on back-<id>, never the workspace', async () => {
    expect((await call('POST', '/v1.43/networks/create', { Name: net, Driver: 'bridge', IPAM: { Driver: 'default', Config: [] }, Options: {} })).status).toBe(201);
    expect((await docker.getNetwork(net).inspect()).Internal).toBe(true);

    const r = await call('POST', `/v1.43/containers/create?name=app-${WS.toLowerCase()}`, {
      Image: BUSYBOX,
      Cmd: ['httpd', '-f', '-p', '3000', '-h', '/etc'],
      ExposedPorts: { '3000/tcp': {} },
      HostConfig: { NetworkMode: net },
      NetworkingConfig: { EndpointsConfig: { [net]: { Aliases: ['app'] } } }
    });
    expect(r.status).toBe(201);
    app = r.json.Id;
    expect((await call('POST', `/v1.43/containers/${app}/start`)).status).toBe(204);
    const info = await docker.getContainer(app).inspect();
    expect(Object.keys(info.NetworkSettings.Networks).sort()).toEqual([backNetworkName(WS), net].sort());
    expect(info.Config.Env).toContain('HTTPS_PROXY=http://cf-gateway:3128');
    expect(Object.keys((await docker.getContainer(ws).inspect()).NetworkSettings.Networks)).toEqual([wsNetworkName(WS)]);

    const plain = await call('POST', '/v1.43/containers/create', { Image: BUSYBOX, Cmd: ['sleep', '300'], HostConfig: { NetworkMode: 'default' } });
    expect(plain.status).toBe(201);
    expect(Object.keys((await docker.getContainer(plain.json.Id).inspect()).NetworkSettings.Networks)).toEqual([backNetworkName(WS)]);
  }, 120_000);

  it('a launched container reaches neither the workspace nor the internet', async () => {
    const wsIp = (await docker.getContainer(ws).inspect()).NetworkSettings.Networks[wsNetworkName(WS)].IPAddress;
    for (const target of [`cf-${WS}`, wsIp]) {
      const r = await exec(app, ['wget', '-Y', 'off', '-T', '3', '-q', '-O-', `http://${target}:8080/`]);
      expect(r.code, target).not.toBe(0);
      expect(r.out).not.toContain('workspace');
    }
    expect((await exec(app, ['wget', '-Y', 'off', '-T', '3', '-q', '-O-', 'http://1.1.1.1/'])).code).not.toBe(0);
    // TCP, not ping: the proxy drops NET_RAW from launched containers.
    await exec(gw, ['socat', 'TCP-LISTEN:3128,fork,reuseaddr', 'SYSTEM:echo gateway'], true);
    let out = '';
    for (let i = 0; i < 10 && !out.includes('gateway'); i++) {
      out = (await exec(app, ['sh', '-c', 'nc -w 2 cf-gateway 3128 </dev/null'])).out;
      if (!out.includes('gateway')) await new Promise((r) => setTimeout(r, 500));
    }
    expect(out).toContain('gateway');
  }, 60_000);

  it('the workspace reaches the service by name through the gateway alias', async () => {
    const info = (await docker.getContainer(app).inspect()) as unknown as OwnedContainerInfo;
    const derived = deriveServices([info], backNetworkName(WS), [3128]);
    expect(derived.services).toHaveLength(1);
    expect(derived.aliases).toContain('app');
    const before = (await docker.getContainer(gw).inspect()).NetworkSettings.Networks[wsNetworkName(WS)].IPAddress;
    const ip = await reconnectGatewayWithAliases(d, wsNetworkName(WS), gw, gwName, gatewayAliases(derived.aliases));
    expect(ip).toBe(before);
    const s = derived.services[0];
    await exec(gw, ['socat', `TCP-LISTEN:${s.port},fork,reuseaddr`, `TCP:${s.target}`], true);
    let out = '';
    for (let i = 0; i < 10 && !out; i++) {
      out = (await exec(ws, ['wget', '-T', '3', '-q', '-O-', 'http://app:3000/hostname'])).out.trim();
      if (!out) await new Promise((r) => setTimeout(r, 500));
    }
    expect(out).not.toBe('');
  }, 60_000);

  it('runs build steps on back-<id>: no direct route to the host or the internet, the injected proxy reaches the gateway', async () => {
    let hostHits = 0;
    const listener = http.createServer((_q, r) => r.end('host'));
    listener.on('connection', () => hostHits++);
    await new Promise<void>((r) => listener.listen(0, '0.0.0.0', r));
    try {
      const port = (listener.address() as AddressInfo).port;
      const hostIp = (await docker.getNetwork('bridge').inspect()).IPAM?.Config?.[0]?.Gateway as string;
      // Control: the default bridge, where classic builds ran before, reaches the listener.
      const control = await docker.createContainer({ Image: BUSYBOX, Cmd: ['nc', '-w', '3', hostIp, String(port)], HostConfig: { NetworkMode: 'bridge' } });
      direct.push(control.id);
      await control.start();
      expect((await control.wait()).StatusCode).toBe(0);
      expect(hostHits).toBeGreaterThan(0);
      hostHits = 0;

      // Replaces the reachability listener on 3128 with one that records proxy requests.
      await exec(gw, ['pkill', '-f', 'TCP-LISTEN:3128']);
      await exec(gw, ['socat', 'TCP-LISTEN:3128,fork,reuseaddr', 'SYSTEM:cat >> /tmp/proxied'], true);
      const ctx = join(dir, 'build-probe');
      mkdirSync(ctx, { recursive: true });
      const reached = (what: string, target: string) => `RUN if nc -w 3 ${target} </dev/null; then echo REACHED-${what}; exit 1; fi`;
      writeFileSync(
        join(ctx, 'Dockerfile'),
        [`FROM ${BUSYBOX}`, 'RUN wget -T 3 -q -O- http://proxied.invalid/probe; true', reached('HOST', `${hostIp} ${port}`), reached('INTERNET', '1.1.1.1 443'), ''].join('\n')
      );
      const tag = `it-${WS.toLowerCase()}-probe:1`;
      const env = { ...process.env, DOCKER_HOST: `unix://${sock}`, DOCKER_BUILDKIT: '0' };
      const out = await promisify(execFile)('docker', ['build', '--no-cache', '-t', tag, '.'], { cwd: ctx, env, timeout: 120_000 });
      expect(out.stdout).not.toMatch(/^REACHED-/m);
      expect(hostHits).toBe(0);
      expect((await exec(gw, ['grep', '-q', 'proxied.invalid/probe', '/tmp/proxied'])).code).toBe(0);

      // Predefined proxy args stay out of the image's history and config.
      const img = docker.getImage(tag);
      const history = (await img.history()) as { CreatedBy: string }[];
      expect(history.map((h) => h.CreatedBy).join('\n')).not.toMatch(/cf-gateway|_PROXY|_proxy/);
      expect(((await img.inspect()).Config.Env ?? []).join('\n')).not.toMatch(/cf-gateway/);
    } finally {
      listener.close();
    }
  }, 180_000);

  it('refuses the gateway and gateway networks', async () => {
    expect((await call('GET', `/v1.43/containers/${gw}/json`)).json.message).toMatch(/network gateway/);
    expect((await call('POST', `/v1.43/networks/${wsNetworkName(WS)}/connect`, { Container: app })).status).toBe(403);
    expect((await call('POST', `/v1.43/networks/${EGRESS_NETWORK}/connect`, { Container: app })).status).toBe(403);
    expect((await call('POST', `/v1.43/networks/${backNetworkName(WS)}/connect`, { Container: `cf-${WS}` })).status).toBe(403);
    const mode = await call('POST', '/v1.43/containers/create', { Image: BUSYBOX, HostConfig: { NetworkMode: `container:cf-${WS}` } });
    expect(mode.status).toBe(400);
  }, 30_000);
});
