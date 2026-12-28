// DockerProxy against a real daemon (CI; DOCKER_PROXY_IT=1). Objects carry a
// random test workspace id and are removed afterwards.
import Docker from 'dockerode';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OWNER_LABEL, networkCreateSpec, workspaceNetworkName } from '../workspaceNetwork';
import { ImageStore } from './images';
import { removeOwnedObjects, type OwnedDocker } from './lifecycle';
import { PORTS_WARNING } from './policy';
import { DockerProxy } from './server';
import { ensureCa, ensureServerCert, issueClientCert, type CertPair } from './certs';
import { DockerTlsListener } from './tls';
import type { AddressInfo } from 'node:net';
import '../gateway/networks.dockerIt';
import '../gateway/proxy.dockerIt';

const RUN = process.env.DOCKER_PROXY_IT === '1';
const WS = `01JIT${randomBytes(8).toString('hex').toUpperCase()}`;
const IMAGE = 'busybox:1.36';
const docker = new Docker();
let dir: string;
let sock: string;
let proxy: DockerProxy;
let store: ImageStore;
const foreign: string[] = [];

function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      { socketPath: sock, method, path, headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* progress stream */
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function execOut(container: string, cmd: string[]): Promise<string> {
  const exec = await docker.getContainer(container).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: true, stdin: false });
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer) => chunks.push(c));
  await new Promise((r) => stream.on('end', r));
  return Buffer.concat(chunks).toString('utf8');
}

/** A Windows-style mTLS listener in front of the proxy, with the CLI env that reaches it. */
async function withTls(fn: (t: { listener: DockerTlsListener; ca: CertPair; env: NodeJS.ProcessEnv }) => Promise<void>): Promise<void> {
  const certDir = mkdtempSync(join(dir, 'certs-'));
  const caDir = join(dir, 'docker-ca');
  const ca = await ensureCa(caDir);
  const server = await ensureServerCert(caDir, ca);
  const client = await issueClientCert(ca, WS);
  writeFileSync(join(certDir, 'ca.pem'), ca.certPem);
  writeFileSync(join(certDir, 'cert.pem'), client.certPem);
  writeFileSync(join(certDir, 'key.pem'), client.keyPem, { mode: 0o600 });
  const listener = new DockerTlsListener({ route: (id) => (id === WS ? proxy : undefined) });
  await listener.start({ host: '127.0.0.1', port: 0, server, caPem: ca.certPem });
  listener.pin(WS, client.fingerprint);
  try {
    const port = (listener.address() as AddressInfo).port;
    await fn({ listener, ca, env: { ...process.env, DOCKER_HOST: `tcp://127.0.0.1:${port}`, DOCKER_TLS_VERIFY: '1', DOCKER_CERT_PATH: certDir, DOCKER_BUILDKIT: '0' } });
  } finally {
    listener.close();
  }
}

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

describe.skipIf(!RUN)('Docker proxy on a real daemon', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dproxy-it-'));
    sock = join(dir, 'docker.sock');
    store = new ImageStore(join(dir, 'images.json'));
    await docker.createNetwork(networkCreateSpec(WS));
    proxy = new DockerProxy({ workspaceId: WS, upstreamSocket: '/var/run/docker.sock', images: store, workspaceContainer: `cf-${WS}` });
    await proxy.listen(sock);
    const pull = await call('POST', `/images/create?fromImage=busybox&tag=1.36`);
    expect(pull.status).toBe(200);
    // The workspace stand-in: created directly, like the app does.
    const ws = await docker.createContainer({
      name: `cf-${WS}`, Image: IMAGE, Cmd: ['sleep', '300'],
      HostConfig: { NetworkMode: workspaceNetworkName(WS) }
    });
    await ws.start();
    foreign.push(ws.id);
  }, 180_000);

  afterAll(async () => {
    proxy?.close();
    // As in removeWorkspace: the workspace container goes first, then what it owns.
    for (const id of foreign) await docker.getContainer(id).remove({ force: true }).catch(() => undefined);
    const errors = await removeOwnedObjects(owned, WS, await store.list());
    await docker.getNetwork(workspaceNetworkName(WS)).remove().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    expect(errors).toEqual([]);
  }, 120_000);

  it('runs a two-service stack on an owned network reachable by name from the workspace', async () => {
    const net = await call('POST', '/v1.43/networks/create', { Name: `it_${WS.toLowerCase()}`, Driver: 'bridge', IPAM: { Driver: 'default', Config: [] }, Options: {} });
    expect(net.status).toBe(201);
    const netName = `it_${WS.toLowerCase()}`;
    expect((await docker.getNetwork(netName).inspect()).Labels?.[OWNER_LABEL]).toBe(WS);

    const app = await call('POST', '/v1.43/containers/create?name=' + `app-${WS.toLowerCase()}`, {
      Image: IMAGE,
      Cmd: ['httpd', '-f', '-p', '3000', '-h', '/etc'],
      ExposedPorts: { '3000/tcp': {} },
      HostConfig: { NetworkMode: netName, PortBindings: { '3000/tcp': [{ HostPort: '0' }] } },
      NetworkingConfig: { EndpointsConfig: { [netName]: { Aliases: ['app'] } } }
    });
    expect(app.status).toBe(201);
    expect(app.json.Warnings).toContain(PORTS_WARNING);
    expect((await call('POST', `/v1.43/containers/${app.json.Id}/start`)).status).toBe(204);

    const db = await call('POST', '/v1.43/containers/create', { Image: IMAGE, Cmd: ['sleep', '300'], HostConfig: { NetworkMode: 'default' } });
    expect(db.status).toBe(201);
    const dbInfo = await docker.getContainer(db.json.Id).inspect();
    expect(Object.keys(dbInfo.NetworkSettings.Networks)).toEqual([workspaceNetworkName(WS)]);
    expect(dbInfo.HostConfig.PortBindings ?? {}).toEqual({});

    await new Promise((r) => setTimeout(r, 1000));
    const ws = await docker.getContainer(`cf-${WS}`).inspect();
    expect(Object.keys(ws.NetworkSettings.Networks)).toContain(netName);
    expect(await execOut(`cf-${WS}`, ['wget', '-qO-', 'http://app:3000/hostname'])).not.toBe('');

    const list = await call('GET', '/v1.43/containers/json?all=1');
    expect(list.json.map((c: { Id: string }) => c.Id).sort()).toEqual([app.json.Id, db.json.Id].sort());
  }, 120_000);

  it('drops NET_RAW from launched containers and keeps a client CapDrop ALL', async () => {
    const capEff = async (hc: Record<string, unknown>): Promise<bigint> => {
      const r = await call('POST', '/v1.43/containers/create', { Image: IMAGE, Cmd: ['sleep', '300'], HostConfig: hc });
      expect(r.status).toBe(201);
      expect((await call('POST', `/v1.43/containers/${r.json.Id}/start`)).status).toBe(204);
      const line = (await execOut(r.json.Id, ['grep', 'CapEff', '/proc/self/status'])).match(/CapEff:\s*([0-9a-f]+)/);
      expect(line).not.toBeNull();
      return BigInt(`0x${line![1]}`);
    };
    const NET_RAW = 1n << 13n;
    const dflt = await capEff({});
    expect(dflt & NET_RAW).toBe(0n);
    expect(dflt).not.toBe(0n);
    expect((await capEff({ CapDrop: ['MKNOD'] })) & (NET_RAW | (1n << 27n))).toBe(0n);
    expect(await capEff({ CapDrop: ['ALL'] })).toBe(0n);
  }, 120_000);

  it('builds with docker compose and docker build through the classic builder and records the images', async () => {
    const ctx = join(dir, 'ctx');
    mkdirSync(ctx, { recursive: true });
    writeFileSync(join(ctx, 'Dockerfile'), `FROM ${IMAGE}\nRUN echo hi > /hi\n`);
    const tag = `it-${WS.toLowerCase()}`;
    writeFileSync(join(ctx, 'compose.yaml'), `services:\n  app:\n    build: .\n    image: ${tag}-compose:1\n`);
    const env = { ...process.env, DOCKER_HOST: `unix://${sock}`, DOCKER_BUILDKIT: '0' };
    // Async: the CLI talks to the proxy served by this same process.
    const run = (args: string[]) => promisify(execFile)('docker', args, { cwd: ctx, env, timeout: 120_000 });

    await run(['compose', '-p', tag, 'build']);
    await run(['build', '-t', `${tag}-cli:1`, '.']);
    const built = await store.list();
    const composeId = (await docker.getImage(`${tag}-compose:1`).inspect()).Id;
    const cliId = (await docker.getImage(`${tag}-cli:1`).inspect()).Id;
    expect(built).toEqual(expect.arrayContaining([{ id: composeId, source: 'build' }, { id: cliId, source: 'build' }]));

    let refused = '';
    try {
      await run(['buildx', 'build', '--builder', 'default', '-t', `${tag}-bk:1`, '.']);
    } catch (e) {
      refused = String((e as { stderr?: string }).stderr ?? e);
    }
    expect(refused).not.toBe('');
  }, 180_000);

  it('serves the docker CLI over the Windows mTLS transport: run, build and exec', async () => {
    await withTls(async ({ listener, ca, env }) => {
      const ctx = join(dir, 'tls-ctx');
      mkdirSync(ctx, { recursive: true });
      writeFileSync(join(ctx, 'Dockerfile'), `FROM ${IMAGE}\nRUN echo tls > /tls\n`);
      // Per-command timeout, so a hang names its command instead of timing out the whole test.
      const run = async (args: string[]) => (await promisify(execFile)('docker', args, { cwd: ctx, env, timeout: 60_000 })).stdout;

      expect(await run(['run', '--rm', IMAGE, 'echo', 'over-tls'])).toContain('over-tls');
      const tag = `it-${WS.toLowerCase()}-tls:1`;
      await run(['build', '-t', tag, '.']);
      const id = (await docker.getImage(tag).inspect()).Id;
      expect(await store.list()).toEqual(expect.arrayContaining([{ id, source: 'build' }]));
      const name = `tls-${WS.toLowerCase()}`;
      await run(['run', '-d', '--name', name, IMAGE, 'sleep', '300']);
      expect(await run(['exec', name, 'cat', '/etc/hostname'])).not.toBe('');

      listener.pin(WS, (await issueClientCert(ca, WS)).fingerprint);
      await expect(run(['ps'])).rejects.toThrow();
    });
  }, 240_000);

  it('prints run and exec output though the CLI half-closes the hijacked stream (no stdin)', async () => {
    const name = `hc-${WS.toLowerCase()}`;
    await call('POST', `/v1.43/containers/create?name=${name}`, { Image: IMAGE, Cmd: ['sleep', '300'] });
    expect((await call('POST', `/v1.43/containers/${name}/start`)).status).toBe(204);
    const check = async (transport: string, env: NodeJS.ProcessEnv) => {
      const run = async (args: string[]) => (await promisify(execFile)('docker', args, { env, timeout: 60_000 })).stdout;
      for (let i = 0; i < 10; i++) {
        expect(await run(['run', '--rm', IMAGE, 'echo', `run-${i}`]), `${transport} run #${i}`).toBe(`run-${i}\n`);
        expect(await run(['exec', name, 'echo', `exec-${i}`]), `${transport} exec #${i}`).toBe(`exec-${i}\n`);
      }
    };
    await check('unix', { ...process.env, DOCKER_HOST: `unix://${sock}` });
    await withTls(({ env }) => check('tls', env));
  }, 300_000);

  it('refuses the known escapes', async () => {
    const refused = async (body: Record<string, unknown>) => {
      const r = await call('POST', '/v1.43/containers/create', { Image: IMAGE, ...body });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.message).toMatch(/^claude-fleet: /);
    };
    await refused({ HostConfig: { Privileged: true } });
    await refused({ HostConfig: { Binds: ['/:/host'] } });
    await refused({ HostConfig: { Mounts: [{ Type: 'bind', Source: '/', Target: '/host' }] } });
    await refused({ HostConfig: { PidMode: 'host' } });
    await refused({ HostConfig: { NetworkMode: 'host' } });
    await refused({ HostConfig: { NetworkMode: `container:cf-${WS}` } });
    expect((await call('POST', '/v1.43/volumes/create', { Name: `root_${WS.toLowerCase()}`, DriverOpts: { type: 'none', o: 'bind', device: '/' } })).status).toBe(400);
    expect((await call('GET', `/v1.43/containers/cf-${WS}/json`)).status).toBe(403);
    expect((await call('POST', `/v1.43/containers/cf-${WS}/exec`, { Cmd: ['id'] })).status).toBe(403);
    expect((await call('DELETE', '/v1.43/images/ghcr.io/imioimi/claude-fleet/runner:latest')).status).toBe(403);
    expect((await call('POST', '/v1.43/build?networkmode=host&t=x:1')).status).toBe(400);
  }, 60_000);
});
