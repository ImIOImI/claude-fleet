// DockerProxy against a fake daemon on a Unix socket.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ensureCa, ensureServerCert, issueClientCert, type CertPair } from './certs';
import { ImageStore } from './images';
import { DockerProxy } from './server';
import { PORTS_WARNING } from './policy';
import { DockerTlsListener } from './tls';

const WS = '01JWORKSPACEAAAAAAAAAAAAAA';
const OWN = { 'claude-fleet.owner': WS };
const OTHER = { 'claude-fleet.owner': 'someone-else' };
const IMG_MINE = `sha256:${'a'.repeat(64)}`;
const IMG_OTHER = `sha256:${'b'.repeat(64)}`;
const IMG_RUNNER = `sha256:${'c'.repeat(64)}`;

const containers: Record<string, unknown> = {
  mine1: { Id: 'mine1-id', Config: { Labels: OWN } },
  'mine1-id': { Id: 'mine1-id', Config: { Labels: OWN } },
  theirs1: { Id: 'theirs1-id', Config: { Labels: OTHER } }
};
const networks: Record<string, unknown> = {
  [`fleet-${WS}`]: { Id: 'own-net-id', Labels: OWN },
  'own-net-id': { Id: 'own-net-id', Labels: OWN },
  'mine-net': { Id: 'mine-net-id', Labels: OWN },
  'theirs-net': { Id: 'theirs-net-id', Labels: OTHER }
};
const images: Record<string, unknown> = {
  'app:1': { Id: IMG_MINE, RepoTags: ['app:1'] },
  [IMG_MINE]: { Id: IMG_MINE, RepoTags: ['app:1'] },
  'shared:1': { Id: IMG_OTHER, RepoTags: ['shared:1'] },
  'ghcr.io/imioimi/claude-fleet/runner:latest': { Id: IMG_RUNNER, RepoTags: ['ghcr.io/imioimi/claude-fleet/runner:latest'] },
  [IMG_RUNNER]: { Id: IMG_RUNNER, RepoTags: ['ghcr.io/imioimi/claude-fleet/runner:latest'] }
};
const execs: Record<string, string> = { 'e-mine': 'mine1-id', 'e-theirs': 'theirs1', 'e-gw': 'gw-id' };

// A second workspace, its container on ws-<id> behind the gateway.
const WS2 = '01JGATEWAYWSAAAAAAAAAAAAAA';
const OWN2 = { 'claude-fleet.owner': WS2 };
const GW_LABELS = { 'claude-fleet.role': 'gateway' };
Object.assign(containers, {
  [`cf-${WS2}`]: { Id: 'ws2-id', Name: `/cf-${WS2}`, Config: { Labels: {} }, NetworkSettings: { Networks: { [`ws-${WS2}`]: {} } } },
  'ws2-id': { Id: 'ws2-id', Name: `/cf-${WS2}`, Config: { Labels: {} }, NetworkSettings: { Networks: { [`ws-${WS2}`]: {} } } },
  'cf-gateway': { Id: 'gw-id', Name: '/cf-gateway', Config: { Labels: GW_LABELS } },
  'gw-id': { Id: 'gw-id', Name: '/cf-gateway', Config: { Labels: GW_LABELS } },
  mine2: { Id: 'mine2-id', Name: '/mine2', Config: { Labels: OWN2 } },
  old2: { Id: 'old2-id', Name: '/old2', Config: { Labels: OWN2 }, NetworkSettings: { Networks: { [`back-${WS2}`]: {}, 'open-net': {} } } },
  'old2-id': { Id: 'old2-id', Name: '/old2', Config: { Labels: OWN2 }, NetworkSettings: { Networks: { [`back-${WS2}`]: {}, 'open-net': {} } } },
  int2: { Id: 'int2-id', Name: '/int2', Config: { Labels: OWN2 }, NetworkSettings: { Networks: { [`back-${WS2}`]: {}, 'int-net': {} } } },
  'int2-id': { Id: 'int2-id', Name: '/int2', Config: { Labels: OWN2 }, NetworkSettings: { Networks: { [`back-${WS2}`]: {}, 'int-net': {} } } },
  'mine2-id': { Id: 'mine2-id', Name: '/mine2', Config: { Labels: OWN2 } }
});
Object.assign(networks, {
  [`back-${WS2}`]: { Id: 'back2-id', Name: `back-${WS2}`, Internal: true, Labels: { 'claude-fleet.role': 'back', 'claude-fleet.network-of': WS2 } },
  'back2-id': { Id: 'back2-id', Name: `back-${WS2}`, Internal: true, Labels: { 'claude-fleet.role': 'back', 'claude-fleet.network-of': WS2 } },
  [`ws-${WS2}`]: { Id: 'ws2net-id', Name: `ws-${WS2}`, Internal: true, Labels: { 'claude-fleet.role': 'ws', 'claude-fleet.network-of': WS2 } },
  'ws2net-id': { Id: 'ws2net-id', Name: `ws-${WS2}`, Internal: true, Labels: { 'claude-fleet.role': 'ws', 'claude-fleet.network-of': WS2 } },
  'fleet-egress': { Id: 'egress-id', Name: 'fleet-egress', Labels: { 'claude-fleet.role': 'egress' } },
  'egress-id': { Id: 'egress-id', Name: 'fleet-egress', Labels: { 'claude-fleet.role': 'egress' } },
  'int-net': { Id: 'int-net-id', Name: 'int-net', Internal: true, Labels: OWN2 },
  'int-net-id': { Id: 'int-net-id', Name: 'int-net', Internal: true, Labels: OWN2 },
  'open-net': { Id: 'open-net-id', Name: 'open-net', Labels: OWN2 }
});

// Late-output hijacks: the proxy's client-facing socket of the current one, and the daemon's progress.
let proxySide: Duplex | null = null;
let lateSent = 0;
let lateDone: Promise<void> = Promise.resolve();

type Seen = { method: string; url: string; body: string };
let seen: Seen[] = [];
let ownedCount = 0;
let overlapSubnet = '';
let releaseWait: (() => void) | null = null;

function daemon(): http.Server {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = req.url ?? '';
      const path = url.split('?')[0].replace(/^\/v\d+\.\d+/, '');
      seen.push({ method: req.method ?? '', url, body: Buffer.concat(chunks).toString('utf8') });
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      let m: RegExpMatchArray | null;
      if (path === '/info') return json(200, { DockerRootDir: '/var/lib/docker', Swarm: {}, OSType: 'linux' });
      if (path === '/containers/json') {
        const f = new URL(url, 'http://x').searchParams.get('filters') ?? '';
        return json(200, f.includes('claude-fleet.owner') ? Array.from({ length: ownedCount }, (_, i) => ({ Id: `c${i}` })) : []);
      }
      if (path === '/containers/create') return json(201, { Id: 'new1', Warnings: null });
      if (path === '/containers/mine1-id/wait') {
        // Like the daemon: headers now, the body when the container exits.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        releaseWait = () => res.end('{"StatusCode":0}');
        return;
      }
      if ((m = path.match(/^\/containers\/([^/]+)\/json$/))) return containers[m[1]] ? json(200, containers[m[1]]) : json(404, { message: 'No such container' });
      if ((m = path.match(/^\/exec\/([^/]+)\/json$/))) return execs[m[1]] ? json(200, { ContainerID: execs[m[1]] }) : json(404, { message: 'no exec' });
      if (path === '/networks' && req.method === 'GET') return json(200, [{ IPAM: { Config: [{ Subnet: '172.29.0.0/24' }] } }]);
      if (path === '/networks/create') {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (b.IPAM?.Config?.[0]?.Subnet === overlapSubnet) return json(403, { message: 'Pool overlaps with other one on this address space' });
        return json(201, { Id: 'net-new' });
      }
      if (path === '/images/json') {
        const f = JSON.parse(new URL(url, 'http://x').searchParams.get('filters') ?? '{}');
        const repo = f.reference?.[0];
        return json(200, repo === 'theirs/app' ? [{ Id: IMG_OTHER }] : repo === 'app' ? [{ Id: IMG_MINE }] : []);
      }
      if ((m = path.match(/^\/networks\/([^/]+)\/connect$/))) return json(200, {});
      if ((m = path.match(/^\/networks\/([^/]+)$/)) && req.method === 'GET') {
        return networks[m[1]] ? json(200, networks[m[1]]) : json(404, { message: 'No such network' });
      }
      if ((m = path.match(/^\/volumes\/([^/]+)$/)) && req.method === 'GET') return json(404, { message: 'no such volume' });
      if (path === '/volumes/create') return json(201, {});
      if ((m = path.match(/^\/images\/(.+)\/json$/))) {
        const ref = decodeURIComponent(m[1]);
        return images[ref] ? json(200, images[ref]) : json(404, { message: 'No such image' });
      }
      if (path === '/build') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"stream":"Step 1/1"}\n');
        res.end(`{"aux":{"ID":"${IMG_MINE}"}}\n`);
        return;
      }
      return json(200, { ok: true, path });
    });
  });
  srv.on('upgrade', (req, socket) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', body: '' });
    socket.write('HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
    socket.on('data', (d) => socket.write(d));
    // Output that arrives after the client half-closed, as a container's does after docker run closes stdin.
    if (/[?&]late=1/.test(req.url ?? '')) {
      let finish!: () => void;
      lateDone = new Promise((r) => (finish = r));
      // 50 ms after the half-close, writes until the proxy holds output it can't flush to the paused client, then ends.
      socket.on('end', async () => {
        await sleep(50);
        while (!proxySide || proxySide.writableLength === 0) {
          socket.write(Buffer.alloc(4096, 'x'));
          lateSent += 4096;
          await new Promise((r) => setImmediate(r));
        }
        socket.end('bye');
        lateSent += 3;
        finish();
      });
    } else socket.on('end', () => socket.end('bye'));
  });
  return srv;
}

let dir: string;
let upstreamSock: string;
let proxySock: string;
let upstream: http.Server;
let proxy: DockerProxy;
let store: ImageStore;

function call(method: string, path: string, body?: unknown, sock = proxySock): Promise<{ status: number; json: any; text: string }> {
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
            /* stream */
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function hijack(path: string, sock = proxySock): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(sock, () => {
      s.write(`POST ${path} HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n`);
    });
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('utf8');
      if (buf.includes('101 UPGRADED') && !buf.includes('ping')) s.write('ping');
      if (buf.includes('ping') || /^HTTP\/1\.1 [45]/.test(buf)) {
        s.destroy();
        resolve(buf);
      }
    });
    s.on('error', reject);
    s.on('close', () => resolve(buf));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Upgrades, half-closes right after the 101 (as the CLI does without stdin), stops reading until the daemon has
 * ended, then reads until the proxy closes. Resolves the number of stream bytes received after the 101.
 */
function halfCloseHijack(s: net.Socket, ready: 'connect' | 'secureConnect'): Promise<number> {
  lateSent = 0;
  const server = (proxy as unknown as { server: http.Server }).server;
  const onConn = (c: Duplex) => (proxySide = c);
  server.on('connection', onConn);
  return new Promise<number>((resolve, reject) => {
    s.once(ready, () =>
      s.write('POST /v1.47/containers/mine1/attach?stream=1&late=1 HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n')
    );
    let buf = Buffer.alloc(0);
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!s.writableEnded && buf.includes('101 UPGRADED')) {
        s.end();
        s.pause();
        void lateDone.then(() => sleep(50)).then(() => s.resume());
      }
    });
    s.on('error', reject);
    s.on('close', () => resolve(buf.length - buf.indexOf('\r\n\r\n') - 4));
  }).finally(() => {
    server.off('connection', onConn);
    proxySide = null;
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dproxy-'));
  upstreamSock = join(dir, 'up.sock');
  proxySock = join(dir, 'p.sock');
  upstream = daemon();
  await new Promise<void>((r) => upstream.listen(upstreamSock, r));
  store = new ImageStore(join(dir, 'state', 'images.json'));
  await store.add(IMG_MINE, 'pull');
  proxy = new DockerProxy({
    workspaceId: WS,
    upstreamSocket: upstreamSock,
    images: store,
    workspaceContainer: `cf-${WS}`,
    protectedRepos: async () => new Set(['ghcr.io/acme/devbox']),
    ownedElsewhere: async (id) => id === IMG_OTHER
  });
  await proxy.listen(proxySock);
});

afterAll(() => {
  proxy.close();
  upstream.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
  ownedCount = 0;
});

describe('DockerProxy', () => {
  it('refuses endpoints outside the allowlist with a claude-fleet message', async () => {
    const r = await call('POST', '/v1.47/containers/prune');
    expect(r.status).toBe(403);
    expect(r.json).toEqual({ message: 'claude-fleet: POST /containers/prune is not available from a workspace' });
    expect(seen).toEqual([]);
  });

  it('forces the owner filter on container lists', async () => {
    await call('GET', '/v1.47/containers/json?all=1');
    const f = JSON.parse(new URL(seen[0].url, 'http://x').searchParams.get('filters')!);
    expect(f.label).toEqual([`claude-fleet.owner=${WS}`]);
  });

  it('scrubs info', async () => {
    const r = await call('GET', '/info');
    expect(r.json).toEqual({ OSType: 'linux' });
  });

  it('forwards owned container calls and refuses foreign ones', async () => {
    expect((await call('GET', '/containers/mine1/json')).status).toBe(200);
    const foreign = await call('GET', '/containers/theirs1/json');
    expect(foreign.status).toBe(403);
    expect(foreign.json.message).toMatch(/^claude-fleet: container theirs1 does not belong/);
    expect((await call('POST', '/containers/theirs1/exec', { Cmd: ['sh'] })).status).toBe(403);
    expect((await call('GET', '/containers/theirs1/logs')).status).toBe(403);
    expect((await call('DELETE', '/containers/theirs1')).status).toBe(403);
    expect((await call('GET', '/containers/nope/json')).status).toBe(404);
    expect(seen.filter((s) => s.method === 'DELETE')).toEqual([]);
  });

  it('checks exec ownership through the exec’s container', async () => {
    expect((await call('GET', '/exec/e-mine/json')).status).toBe(200);
    expect((await call('GET', '/exec/e-theirs/json')).status).toBe(403);
  });

  it('rewrites container create, warns about dropped ports and joins the workspace to owned networks', async () => {
    const r = await call('POST', '/v1.47/containers/create?name=app-1', {
      Image: 'alpine',
      HostConfig: { NetworkMode: 'mine-net', PortBindings: { '80/tcp': [{ HostPort: '80' }] } },
      NetworkingConfig: { EndpointsConfig: { 'mine-net': { Aliases: ['app'] } } }
    });
    expect(r.status).toBe(201);
    expect(r.json).toEqual({ Id: 'new1', Warnings: [PORTS_WARNING] });
    const sent = JSON.parse(seen.find((s) => s.url.startsWith('/v1.47/containers/create'))!.body);
    expect(sent.Labels).toEqual(OWN);
    expect(sent.HostConfig.PortBindings).toBeUndefined();
    await new Promise((res) => setTimeout(res, 20));
    const connect = seen.find((s) => s.url === '/networks/mine-net/connect');
    expect(JSON.parse(connect!.body)).toEqual({ Container: `cf-${WS}` });
  });

  it('refuses a privileged create before reaching the daemon', async () => {
    const r = await call('POST', '/containers/create', { Image: 'alpine', HostConfig: { Privileged: true } });
    expect(r.status).toBe(400);
    expect(r.json.message).toBe('claude-fleet: HostConfig.Privileged is not allowed from a workspace');
    expect(seen.some((s) => s.url.startsWith('/containers/create'))).toBe(false);
  });

  it('enforces the 32-container cap', async () => {
    ownedCount = 32;
    const r = await call('POST', '/containers/create', { Image: 'alpine' });
    expect(r.status).toBe(409);
  });

  it('removes only images the workspace built or pulled, never runner images', async () => {
    expect((await call('DELETE', '/images/ghcr.io/imioimi/claude-fleet/runner:latest')).status).toBe(403);
    expect((await call('DELETE', `/images/${IMG_RUNNER}`)).status).toBe(403);
    expect((await call('DELETE', '/images/shared:1')).status).toBe(403);
    expect((await call('DELETE', '/images/app:1?force=1')).status).toBe(400);
    expect((await call('DELETE', '/images/app:1')).status).toBe(200);
  });

  it('refuses tagging over an image the workspace does not own', async () => {
    expect((await call('POST', '/images/app:1/tag?repo=shared&tag=1')).status).toBe(403);
    expect((await call('POST', '/images/app:1/tag?repo=ghcr.io/imioimi/claude-fleet/runner&tag=latest')).status).toBe(400);
    expect((await call('POST', '/images/app:1/tag?repo=app&tag=2')).status).toBe(200);
  });

  it('refuses BuildKit endpoints with the classic-builder hint, plain and hijacked', async () => {
    const r = await call('POST', '/v1.47/session');
    expect(r.status).toBe(403);
    expect(r.json.message).toBe(
      "claude-fleet: BuildKit builds aren't available from a workspace yet; DOCKER_BUILDKIT=0 is set so docker build uses the classic builder"
    );
    expect(await hijack('/v1.47/grpc')).toMatch(/^HTTP\/1\.1 403[\s\S]*DOCKER_BUILDKIT=0/);
    expect(seen).toEqual([]);
  });

  it('sends response headers before the body (docker run waits for /wait headers before start)', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ socketPath: proxySock, method: 'POST', path: '/v1.47/containers/mine1/wait?condition=next-exit' }, (res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      req.on('error', reject);
      req.end();
      setTimeout(() => reject(new Error('no headers before the body')), 2000);
    });
    expect(status).toBe(200);
    releaseWait?.();
  });

  it('advertises the classic builder on _ping', async () => {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request({ socketPath: proxySock, method: 'GET', path: '/_ping' }, resolve);
      req.on('error', reject);
      req.end();
    });
    res.resume();
    expect(res.headers['builder-version']).toBe('1');
  });

  it('refuses writing names of protected or foreign repositories', async () => {
    expect((await call('POST', '/build?t=ghcr.io/acme/devbox:latest')).status).toBe(400);
    expect((await call('POST', '/build?t=ghcr.io/imioimi/claude-fleet/runner-devops:latest')).status).toBe(400);
    expect((await call('POST', '/images/app:1/tag?repo=ghcr.io/acme/devbox&tag=x')).status).toBe(400);
    const foreign = await call('POST', '/images/app:1/tag?repo=theirs/app&tag=new');
    expect(foreign.status).toBe(403);
    expect(foreign.json.message).toMatch(/another workspace/);
  });

  it('gives compose networks a fleet-pool subnet, retrying on overlap, and keeps custom IPAM refused', async () => {
    overlapSubnet = '172.29.1.0/24';
    const r = await call('POST', '/v1.47/networks/create', { Name: 'proj_default', Driver: 'bridge', IPAM: { Driver: 'default', Config: [] } });
    expect(r.status).toBe(201);
    const creates = seen.filter((x) => x.url === '/v1.47/networks/create').map((x) => JSON.parse(x.body));
    expect(creates.map((b) => b.IPAM.Config[0].Subnet)).toEqual(['172.29.1.0/24', '172.29.2.0/24']);
    expect(creates[1].Labels).toEqual(OWN);
    overlapSubnet = '';
    expect((await call('POST', '/networks/create', { Name: 'x', IPAM: { Config: [{ Subnet: '10.0.0.0/8' }] } })).status).toBe(400);
  });

  it('records a built image id and refuses host-network builds', async () => {
    expect((await call('POST', '/build?networkmode=host&t=x:1')).status).toBe(400);
    const fresh = new ImageStore(join(dir, 'state2', 'images.json'));
    const logged: string[] = [];
    const p2 = new DockerProxy({ workspaceId: WS, upstreamSocket: upstreamSock, images: fresh, workspaceContainer: `cf-${WS}`, onError: (m) => logged.push(m) });
    const sock2 = join(dir, 'p2.sock');
    await p2.listen(sock2);
    await new Promise<void>((resolve, reject) => {
      const req = http.request({ socketPath: sock2, method: 'POST', path: '/build?t=newapp:1' }, (res) => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('error', reject);
      req.end('tar-bytes');
    });
    p2.close();
    expect(await fresh.list()).toEqual([{ id: IMG_MINE, source: 'build' }]);
    expect(seen.filter((x) => x.url.startsWith('/build')).map((x) => x.url)).toEqual(['/build?t=newapp%3A1']);
    expect(logged).toEqual([`build RUN steps use Docker's default bridge: cf-${WS} isn't behind the network gateway until it is recreated`]);
  });

  it('refuses network ops on foreign networks and removing the workspace network', async () => {
    expect((await call('GET', '/networks/theirs-net')).status).toBe(403);
    expect((await call('POST', '/networks/mine-net/connect', { Container: 'theirs1' })).status).toBe(403);
    expect((await call('DELETE', `/networks/fleet-${WS}`)).status).toBe(403);
    expect((await call('POST', '/networks/mine-net/connect', { Container: 'mine1' })).status).toBe(200);
    const fwd = seen.find((x) => x.url === '/networks/mine-net-id/connect');
    expect(JSON.parse(fwd!.body)).toEqual({ Container: 'mine1-id' });
  });

  it('forwards object calls by resolved id, not by the name the workspace sent', async () => {
    await call('POST', '/v1.47/containers/mine1/stop?t=1');
    expect(seen.map((x) => x.url)).toContain('/v1.47/containers/mine1-id/stop?t=1');
  });

  it('relays output the daemon sends after the client half-closes a hijacked stream', async () => {
    for (let i = 0; i < 3; i++) expect(await halfCloseHijack(net.connect(proxySock), 'connect')).toBe(lateSent);
  });

  it('pipes hijacked attach/exec for owned objects and refuses foreign ones', async () => {
    expect(await hijack('/v1.47/exec/e-mine/start')).toContain('ping');
    const refused = await hijack('/v1.47/exec/e-theirs/start');
    expect(refused).toMatch(/^HTTP\/1\.1 403/);
    expect(await hijack('/containers/mine1/attach?stream=1')).toContain('ping');
    expect(await hijack('/containers/theirs1/attach?stream=1')).toMatch(/^HTTP\/1\.1 403/);
    expect(await hijack('/containers/prune')).toMatch(/^HTTP\/1\.1 403/);
  });
});

describe('DockerProxy over the mTLS transport', () => {
  let listener: DockerTlsListener;
  let ca: CertPair;
  let client: CertPair;
  let port: number;

  beforeAll(async () => {
    ca = await ensureCa(join(dir, 'ca'));
    const server = await ensureServerCert(join(dir, 'ca'), ca);
    const c = await issueClientCert(ca, WS);
    client = c;
    listener = new DockerTlsListener({ route: (id) => (id === WS ? proxy : undefined) });
    await listener.start({ host: '127.0.0.1', port: 0, server, caPem: ca.certPem });
    listener.pin(WS, c.fingerprint);
    port = (listener.address() as net.AddressInfo).port;
  });

  afterAll(() => listener.close());

  const connect = () =>
    tls.connect({ host: '127.0.0.1', port, servername: 'host.docker.internal', ca: ca.certPem, cert: client.certPem, key: client.keyPem });

  it('applies the same policy to requests', async () => {
    const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = https.request({ createConnection: connect, method: 'GET', path: `/v1.47/containers/theirs1/json` }, (r) => {
        let text = '';
        r.on('data', (d) => (text += d));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(res.status).toBe(403);
  });

  it('keeps a hijacked stream readable after the client half-closes', async () => {
    const out = await new Promise<string>((resolve, reject) => {
      const s = connect();
      s.on('secureConnect', () => s.write('POST /v1.47/containers/mine1/attach?stream=1 HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n'));
      let buf = '';
      s.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('101 UPGRADED') && !s.writableEnded) s.end();
      });
      s.on('error', reject);
      s.on('close', () => resolve(buf));
    });
    expect(out).toContain('bye');
  });

  it('relays output the daemon sends after the client half-closes (close_notify)', async () => {
    for (let i = 0; i < 3; i++) expect(await halfCloseHijack(connect(), 'secureConnect')).toBe(lateSent);
  });

  it('relays a hijacked exec stream', async () => {
    const out = await new Promise<string>((resolve, reject) => {
      const s = connect();
      s.on('secureConnect', () => s.write('POST /v1.47/exec/e-mine/start HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 0\r\n\r\n'));
      let buf = '';
      s.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.includes('101 UPGRADED') && !buf.includes('ping')) s.write('ping');
        if (buf.includes('ping') || /^HTTP\/1\.1 [45]/.test(buf)) {
          s.destroy();
          resolve(buf);
        }
      });
      s.on('error', reject);
    });
    expect(out).toContain('ping');
  });
});

describe('DockerProxy behind the network gateway', () => {
  let sock2: string;
  let proxy2: DockerProxy;
  let backCalls = 0;
  let changes = 0;
  let gatewayDown = false;

  beforeAll(async () => {
    sock2 = join(dir, 'p2.sock');
    proxy2 = new DockerProxy({
      workspaceId: WS2,
      upstreamSocket: upstreamSock,
      images: new ImageStore(join(dir, 'state2', 'images.json')),
      workspaceContainer: `cf-${WS2}`,
      gateway: {
        backNetwork: async () => {
          backCalls++;
          if (gatewayDown) throw new Error('image pull failed');
          return `back-${WS2}`;
        },
        containersChanged: () => {
          changes++;
        }
      }
    });
    await proxy2.listen(sock2);
  });

  afterAll(() => proxy2.close());

  beforeEach(() => {
    backCalls = 0;
    changes = 0;
    gatewayDown = false;
  });

  const c2 = (method: string, path: string, body?: unknown) => call(method, path, body, sock2);
  const createdBody = (): any => JSON.parse(seen.find((x) => x.url.includes('/containers/create'))!.body);

  it('puts a default container on back-<id> with the gateway proxy env and never joins the workspace', async () => {
    const r = await c2('POST', '/v1.47/containers/create', { Image: 'alpine', Env: ['A=1'], HostConfig: { NetworkMode: 'default' } });
    expect(r.status).toBe(201);
    const sent = createdBody();
    expect(sent.HostConfig.NetworkMode).toBe(`back-${WS2}`);
    expect(sent.Env).toContain('HTTPS_PROXY=http://cf-gateway:3128');
    expect(sent.Env).toContain('http_proxy=http://cf-gateway:3128');
    expect(sent.Env.find((e: string) => e.startsWith('NO_PROXY='))).toBe('NO_PROXY=localhost,127.0.0.1,cf-gateway');
    expect(backCalls).toBe(1);
    await new Promise((res) => setTimeout(res, 20));
    expect(seen.some((x) => x.url.endsWith('/connect'))).toBe(false);
  });

  it('connects a container on an internal compose network to back-<id> before replying', async () => {
    const r = await c2('POST', '/v1.47/containers/create?name=p-app-1', {
      Image: 'alpine',
      HostConfig: { NetworkMode: 'int-net' },
      NetworkingConfig: { EndpointsConfig: { 'int-net': { Aliases: ['app'] } } }
    });
    expect(r.status).toBe(201);
    const connects = seen.filter((x) => x.url.endsWith('/connect'));
    expect(connects.map((x) => [x.url, JSON.parse(x.body)])).toEqual([[`/networks/back-${WS2}/connect`, { Container: 'new1' }]]);
    expect(createdBody().Env.find((e: string) => e.startsWith('NO_PROXY='))).toBe('NO_PROXY=localhost,127.0.0.1,cf-gateway,p-app-1,app');
  });

  it('refuses a non-internal network and an unavailable gateway', async () => {
    const open = await c2('POST', '/containers/create', { Image: 'alpine', HostConfig: { NetworkMode: 'open-net' } });
    expect(open.status).toBe(400);
    expect(open.json.message).toBe("claude-fleet: network open-net is not internal; remove it so it's created again behind the network gateway");
    gatewayDown = true;
    const down = await c2('POST', '/containers/create', { Image: 'alpine' });
    expect(down.status).toBe(503);
    expect(down.json.message).toBe('claude-fleet: the network gateway is not available: image pull failed');
    expect(seen.some((x) => x.url.includes('/containers/create'))).toBe(false);
  });

  it('refuses every operation on cf-gateway, by name and by id', async () => {
    const msg = "claude-fleet: cf-gateway is the network gateway; a workspace can't use it";
    for (const [m, p, b] of [
      ['GET', '/containers/cf-gateway/json'],
      ['GET', '/containers/gw-id/json'],
      ['POST', '/containers/cf-gateway/exec', { Cmd: ['sh'] }],
      ['GET', '/containers/gw-id/archive?path=/'],
      ['GET', '/containers/cf-gateway/logs'],
      ['POST', '/containers/gw-id/stop'],
      ['DELETE', '/containers/cf-gateway'],
      ['GET', '/exec/e-gw/json']
    ] as [string, string, unknown?][]) {
      const r = await c2(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(403);
      expect(r.json.message, `${m} ${p}`).toBe(msg);
    }
    expect(await hijack('/containers/cf-gateway/attach?stream=1', sock2)).toMatch(/^HTTP\/1\.1 403[\s\S]*network gateway/);
    expect(seen.filter((x) => !x.url.includes('/json'))).toEqual([]);
  });

  it('refuses the workspace container by name and by id', async () => {
    expect((await c2('GET', `/containers/cf-${WS2}/json`)).json.message).toMatch(/this workspace's own container/);
    expect((await c2('POST', '/containers/ws2-id/exec', { Cmd: ['id'] })).json.message).toMatch(/this workspace's own container/);
  });

  it('refuses joining ws-<id>, fleet-egress and the workspace container to back-<id>', async () => {
    for (const net of [`ws-${WS2}`, 'ws2net-id', 'fleet-egress', 'egress-id']) {
      const r = await c2('POST', `/networks/${net}/connect`, { Container: 'mine2' });
      expect(r.status, net).toBe(403);
      expect(r.json.message, net).toMatch(/is a gateway network; nothing can join it from a workspace$/);
    }
    const self = await c2('POST', `/networks/back-${WS2}/connect`, { Container: `cf-${WS2}` });
    expect(self.status).toBe(403);
    expect(self.json.message).toMatch(/this workspace's own container/);
    const gw = await c2('POST', '/networks/int-net/connect', { Container: 'cf-gateway' });
    expect(gw.json.message).toMatch(/network gateway/);
    expect(seen.some((x) => x.url.endsWith('/connect'))).toBe(false);
  });

  it('lets owned containers join back-<id> and internal networks, never removes back-<id>, and reports changes', async () => {
    expect((await c2('POST', `/networks/back-${WS2}/connect`, { Container: 'mine2' })).status).toBe(200);
    expect((await c2('POST', '/networks/int-net/connect', { Container: 'mine2', EndpointConfig: { Aliases: ['db'] } })).status).toBe(200);
    expect((await c2('POST', '/networks/open-net/connect', { Container: 'mine2' })).status).toBe(400);
    expect((await c2('POST', '/networks/int-net/connect', { Container: 'mine2', EndpointConfig: { Aliases: ['cf-gateway'] } })).status).toBe(400);
    expect((await c2('DELETE', `/networks/back-${WS2}`)).status).toBe(403);
    await new Promise((res) => setTimeout(res, 20));
    expect(changes).toBe(2);
    expect(seen.filter((x) => x.url === `/networks/ws2-id/connect`)).toEqual([]);
  });

  it('reports container start, stop and remove as service changes', async () => {
    await c2('POST', '/containers/mine2/start');
    await c2('POST', '/containers/mine2/stop');
    await c2('DELETE', '/containers/mine2');
    await c2('GET', '/containers/mine2/json');
    await new Promise((res) => setTimeout(res, 20));
    expect(changes).toBe(3);
  });

  it('runs build steps on back-<id> with the gateway proxy as build args', async () => {
    const r = await c2('POST', `/v1.47/build?t=gwapp:1&networkmode=default&buildargs=${encodeURIComponent('{"V":"1"}')}`);
    expect(r.status).toBe(200);
    const fwd = seen.find((x) => x.url.startsWith('/v1.47/build'))!;
    const sent = new URL(fwd.url, 'http://x').searchParams;
    expect(sent.get('networkmode')).toBe(`back-${WS2}`);
    expect(sent.get('t')).toBe('gwapp:1');
    expect(JSON.parse(sent.get('buildargs')!)).toMatchObject({ V: '1', HTTP_PROXY: 'http://cf-gateway:3128', https_proxy: 'http://cf-gateway:3128' });
    expect(backCalls).toBe(1);
  });

  it('refuses a build on another network or with the gateway down, and keeps none off back-<id>', async () => {
    for (const n of ['mine-net', 'int-net', 'host']) expect((await c2('POST', `/build?networkmode=${n}`)).status, n).toBe(400);
    gatewayDown = true;
    const down = await c2('POST', '/build?t=gwapp:2');
    expect(down.status).toBe(503);
    expect(seen.some((x) => x.url.startsWith('/build'))).toBe(false);
    const none = await c2('POST', '/build?networkmode=none');
    expect(none.status).toBe(200);
    expect(seen.find((x) => x.url.startsWith('/build'))!.url).toBe('/build?networkmode=none');
  });

  it('refuses starting a container still on a network that is not internal', async () => {
    const r = await c2('POST', '/containers/old2/start');
    expect(r.status).toBe(400);
    expect(r.json.message).toBe('claude-fleet: container old2-id is on network open-net, which is not internal; remove it and create it again behind the network gateway');
    expect((await c2('POST', '/containers/old2/restart')).status).toBe(400);
    expect(seen.some((x) => /\/(start|restart)/.test(x.url))).toBe(false);
    expect((await c2('POST', '/containers/int2/start')).status).toBe(200);
    expect((await c2('POST', '/containers/old2/stop')).status).toBe(200);
  });

  it('creates compose networks internal and refuses gateway names', async () => {
    expect((await c2('POST', '/networks/create', { Name: 'p_default' })).status).toBe(201);
    expect(JSON.parse(seen.find((x) => x.url === '/networks/create')!.body).Internal).toBe(true);
    expect((await c2('POST', '/networks/create', { Name: `back-${WS2}` })).status).toBe(400);
    expect((await c2('POST', '/networks/create', { Name: 'p', Labels: { 'claude-fleet.role': 'back' } })).status).toBe(400);
  });
});

