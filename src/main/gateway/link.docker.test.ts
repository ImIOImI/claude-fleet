// The workspace mTLS link end to end against a real daemon (CI; LINK_IT=1):
// the real gateway image and runner image, driven by the app's own manager,
// state builder, env and certs. Windows mode so MCP, Docker and the broker
// also ride the link; host.docker.internal is the Linux host-gateway.
import Docker from 'dockerode';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeNetwork, type WorkspaceNetwork } from '../../preload/networkPolicy';
import { BrokerClient } from '../broker';
import { createLinkListener, linkedCaller } from '../mcpLink';
import { GATEWAY_CONTAINER, GATEWAY_IMAGE, LINK_LABEL, brokerServerName } from './constants';
import { GatekeeperClient } from './control';
import type { GatewayContainerInfo, GatewayDocker } from './lifecycle';
import { CONTAINER_LINK_DIR, GATEWAY_PEER_SAN, ensureLinkGatewayFiles, issueWorkspaceLinkCert } from './linkCerts';
import { GatewayManager } from './manager';
import { removeWorkspaceGatewayNetworks } from './networks';
import { ensureGatewayTls } from './tlsFiles';

const RUN = process.env.LINK_IT === '1';
const RUNNER = process.env.LINK_IT_RUNNER ?? 'ghcr.io/imioimi/claude-fleet/runner:latest';
const WS = `01JLNK${randomBytes(8).toString('hex').toUpperCase()}`;
const MCP_TLS_PORT = 17075;
const DOCKER_PORT = 17072;
const TOKEN = randomBytes(16).toString('hex');
const BROKER_TOKEN = randomBytes(16).toString('hex');
const docker = new Docker();
const status = (e: unknown) => (e as { statusCode?: number })?.statusCode;

const gatewayDocker: GatewayDocker = {
  listNetworks: () => docker.listNetworks(),
  inspectNetwork: (name) => docker.getNetwork(name).inspect(),
  createNetwork: (spec) => docker.createNetwork(spec),
  connectNetwork: (name, id, o) =>
    docker.getNetwork(name).connect({ Container: id, EndpointConfig: { ...(o?.aliases ? { Aliases: o.aliases } : {}), ...(o?.ipv4 ? { IPAMConfig: { IPv4Address: o.ipv4 } } : {}) } }),
  disconnectNetwork: (name, id) => docker.getNetwork(name).disconnect({ Container: id, Force: true }),
  removeNetwork: (name) => docker.getNetwork(name).remove(),
  async inspectContainer(name) {
    try {
      return (await docker.getContainer(name).inspect()) as unknown as GatewayContainerInfo;
    } catch (e) {
      if (status(e) === 404) return null;
      throw e;
    }
  },
  localImageId: (ref) => docker.getImage(ref).inspect().then((i) => i.Id, () => undefined),
  pull: (ref) => pull(ref),
  createContainer: async (spec) => ({ id: (await docker.createContainer(spec as Docker.ContainerCreateOptions)).id }),
  startContainer: (id) => docker.getContainer(id).start().then(() => undefined, (e: unknown) => {
    if (status(e) !== 304) throw e;
  }),
  removeContainer: (id) => docker.getContainer(id).remove({ force: true }).then(() => undefined, (e: unknown) => {
    if (status(e) !== 404) throw e;
  })
};

async function pull(ref: string): Promise<void> {
  const stream = (await docker.pull(ref)) as NodeJS.ReadableStream;
  await new Promise<void>((resolve, reject) => docker.modem.followProgress(stream, (e: Error | null) => (e ? reject(e) : resolve())));
}

async function exec(id: string, cmd: string[]): Promise<{ code: number; out: string }> {
  const e = await docker.getContainer(id).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await e.start({ hijack: true, stdin: false });
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  docker.modem.demuxStream(stream, out, out);
  await new Promise((r) => stream.on('end', r));
  return { code: (await e.inspect()).ExitCode ?? -1, out: Buffer.concat(chunks).toString('utf8') };
}

async function until<T>(what: string, fn: () => Promise<T>, ok: (v: T) => boolean, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  let last: T | undefined;
  let err: unknown;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (ok(last)) return last;
    } catch (e) {
      err = e;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`${what}: gave up; last ${JSON.stringify(last)}${err ? ` (${String(err)})` : ''}`);
}

// One line in, one line out, over the shim's loopback listener.
const lineClient = (port: number, first: string, second: string) => `
const s = require('net').connect(${port}, '127.0.0.1', () => s.write(${JSON.stringify(first)} + '\\n' + ${JSON.stringify(second)} + '\\n'));
let b = ''; s.on('data', (c) => { b += c; if (b.includes('\\n')) { process.stdout.write(b); process.exit(0); } });
s.on('error', (e) => { console.log('ERR ' + e.message); process.exit(1); });
setTimeout(() => { console.log('TIMEOUT ' + b); process.exit(1); }, 15000);`;

// A TLS session to `host` through the shim's proxy, held open for `ms`.
const tlsHolder = (host: string, ms: number) => `
const s = require('net').connect(3128, '127.0.0.1', () => s.write('CONNECT ${host}:443 HTTP/1.1\\r\\nHost: ${host}:443\\r\\n\\r\\n'));
let h = '';
const onData = (c) => {
  h += c;
  if (!h.includes('\\r\\n\\r\\n')) return;
  s.removeListener('data', onData);
  if (!h.startsWith('HTTP/1.1 200')) { console.log('ERR ' + h); process.exit(1); }
  const t = require('tls').connect({ socket: s, servername: '${host}' }, () => console.log('held'));
  t.on('error', (e) => { console.log('ERR ' + e.message); process.exit(1); });
  setTimeout(() => process.exit(0), ${ms});
};
s.on('data', onData);
s.on('error', (e) => { console.log('ERR ' + e.message); process.exit(1); });`;

describe.skipIf(!RUN)('workspace mTLS link (real gateway + runner image)', () => {
  let ud: string;
  let manager: GatewayManager;
  let network: WorkspaceNetwork = normalizeNetwork(undefined);
  let workspaceId = '';
  const servers: net.Server[] = [];
  const mcpSeen: string[] = [];
  let clientTls: { ca: string; cert: string; key: string } | null = null;

  beforeAll(async () => {
    ud = mkdtempSync(join(tmpdir(), 'link-it-'));
    await pull(RUNNER);
    const files = await ensureLinkGatewayFiles(ud);
    const mcp = createLinkListener({
      cert: files.mcpServer.certPem,
      key: files.mcpServer.keyPem,
      ca: files.gatewayCaPem,
      peerSan: GATEWAY_PEER_SAN,
      onConnection: (sock, tlvId) => {
        sock.setEncoding('utf8');
        let buf = '';
        sock.on('data', (c: string) => {
          buf += c;
          const lines = buf.split('\n');
          if (lines.length < 3) return;
          const r = linkedCaller(lines[0].trim(), tlvId, (t) => (t === TOKEN ? WS : undefined));
          mcpSeen.push(r.ok ? `ok ${r.id}` : r.reason);
          sock.end(r.ok ? `mcp ${r.id} ${lines[1]}\n` : `refused ${r.reason}\n`);
        });
      },
      onReject: (reason) => mcpSeen.push(`rejected ${reason}`)
    });
    const echo = net.createServer((s) => s.pipe(s));
    for (const [srv, port] of [[mcp, MCP_TLS_PORT], [echo, DOCKER_PORT]] as const) {
      await new Promise<void>((r) => srv.listen(port, '0.0.0.0', r));
      servers.push(srv);
    }

    manager = new GatewayManager({
      docker: gatewayDocker,
      windows: true,
      linux: true,
      uid: process.getuid?.() ?? 1000,
      gid: process.getgid?.() ?? 1000,
      runDir: join(ud, 'gateway', 'run'),
      tlsDir: join(ud, 'gateway', 'tls'),
      listWorkspaces: async () => [{ id: WS, network, dockerEnabled: true }],
      async workspaceContainer(id) {
        const info = await gatewayDocker.inspectContainer(`cf-${id}`);
        if (!info) return null;
        return { id: info.Id, name: `cf-${id}`, networks: (info.NetworkSettings?.Networks ?? null) as Record<string, unknown> | null, labels: info.Config?.Labels ?? null };
      },
      async makeClient() {
        const t = await ensureGatewayTls(ud);
        clientTls = { ca: t.caPem, cert: t.client.certPem, key: t.client.keyPem };
        return new GatekeeperClient({ kind: 'tls', host: '127.0.0.1', port: 7074, ...clientTls });
      },
      prepareLinkTls: async () => undefined,
      daemonInfo: async () => ({ operatingSystem: null }),
      resolveHostIps: async () => [],
      mcpPort: 17071,
      dockerPort: DOCKER_PORT,
      mcpTlsPort: MCP_TLS_PORT,
      log: (level, type, message) => console.log(`[gateway] ${level} ${type} ${message}`)
    });

    const prep = await manager.prepareWorkspace(WS, { dockerEnabled: true });
    expect(manager.contract).toBeGreaterThanOrEqual(2);
    expect(prep.link).toBe(true);
    const linkDir = await issueWorkspaceLinkCert(ud, WS);
    const env = { ...prep.env, CLAUDE_FLEET_BROKER_TOKEN: BROKER_TOKEN, CLAUDE_FLEET_MCP_TOKEN: TOKEN };
    const c = await docker.createContainer({
      name: `cf-${WS}`,
      Image: RUNNER,
      User: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      Env: ['HOME=/tmp', ...Object.entries(env).map(([k, v]) => `${k}=${v}`)],
      Labels: { [LINK_LABEL]: '1', 'com.claude-fleet.it': WS },
      HostConfig: { NetworkMode: prep.network, Mounts: [{ Type: 'bind', Source: linkDir, Target: CONTAINER_LINK_DIR, ReadOnly: true }] },
      NetworkingConfig: { EndpointsConfig: { [prep.network]: {} } }
    });
    workspaceId = c.id;
    await c.start();
    await manager.workspaceUp(WS, network);
  }, 600_000);

  afterAll(async () => {
    manager?.stop();
    for (const s of servers) s.close();
    if (workspaceId) {
      const logs = await docker.getContainer(workspaceId).logs({ stdout: true, stderr: true, tail: 60 }).catch(() => Buffer.alloc(0));
      console.log(`[workspace logs]\n${logs.toString('utf8')}`);
      await docker.getContainer(workspaceId).remove({ force: true }).catch(() => undefined);
    }
    await removeWorkspaceGatewayNetworks(gatewayDocker, WS, null).catch(() => undefined);
    await docker.getContainer(GATEWAY_CONTAINER).remove({ force: true }).catch(() => undefined);
    rmSync(ud, { recursive: true, force: true });
  }, 120_000);

  it('runs the pinned gateway image', async () => {
    const g = await gatewayDocker.inspectContainer(GATEWAY_CONTAINER);
    expect(g?.Config?.Labels?.['com.claude-fleet.gateway-image']).toBe(GATEWAY_IMAGE);
  });

  it('proxy: internet through the link, a local address refused', async () => {
    const code = await until('https through the shim', () => exec(workspaceId, ['curl', '-sS', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '15', 'https://example.com']), (r) => /^[23]\d\d$/.test(r.out.trim()));
    expect(code.out.trim()).toMatch(/^[23]\d\d$/);
    const local = await exec(workspaceId, ['curl', '-sS', '--max-time', '15', 'http://10.255.255.1/']);
    expect(local.out).toContain('claude-fleet:');
    const env = await exec(workspaceId, ['sh', '-c', 'echo $HTTPS_PROXY']);
    expect(env.out.trim()).toBe('http://127.0.0.1:3128');
  }, 150_000);

  it('MCP: the gateway reaches the TLS listener with the workspace TLV, and the token matches', async () => {
    const r = await until('mcp over the link', () => exec(workspaceId, ['node', '-e', lineClient(7071, TOKEN, 'hello')]), (x) => x.out.startsWith('mcp '));
    expect(r.out.trim()).toBe(`mcp ${WS} hello`);
    expect(mcpSeen).toContain(`ok ${WS}`);
    const wrong = await exec(workspaceId, ['node', '-e', lineClient(7071, 'not-the-token', 'hello')]);
    expect(wrong.out.trim()).toBe('refused unknown-token');
  }, 150_000);

  it('Docker: bytes reach the app endpoint over the link', async () => {
    const r = await until('docker stream', () => exec(workspaceId, ['node', '-e', lineClient(7072, 'ping', 'pong')]), (x) => x.out.startsWith('ping'));
    expect(r.out.startsWith('ping')).toBe(true);
  }, 150_000);

  it('broker: the app reaches the loopback-only broker through 7073 and the rendezvous', async () => {
    const tls = clientTls!;
    const ports = await until('broker via rendezvous', async () => {
      const client = new BrokerClient({ host: '127.0.0.1', port: 7073, token: BROKER_TOKEN, tls: { servername: brokerServerName(WS), ...tls } });
      try {
        await client.ready();
        return await client.listPorts();
      } finally {
        client.close();
      }
    }, (p) => Array.isArray(p));
    expect(ports.map((p) => p.port)).not.toContain(3128);
    const listen = await exec(workspaceId, ['sh', '-c', 'cat /proc/net/tcp | awk \'$4=="0A"{print $2}\'']);
    expect(listen.out).toContain('0100007F:1B9E');
    expect(listen.out).not.toContain('00000000:1B9E');
  }, 150_000);

  it('Require TLS applies live: http:// is refused, https:// still works', async () => {
    network = normalizeNetwork({ workspace: { tls: 'require' } });
    await manager.applyNetwork(WS, network);
    const r = await until('require tls', () => exec(workspaceId, ['curl', '-sS', '--max-time', '15', 'http://example.com/']), (x) => x.out.includes('requires TLS'));
    expect(r.out).toContain('claude-fleet: this workspace requires TLS');
    const ok = await exec(workspaceId, ['curl', '-sS', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '15', 'https://example.com']);
    expect(ok.out.trim()).toMatch(/^[23]\d\d$/);

    // Tunnels opened while another is live reach their own destination.
    await exec(workspaceId, ['sh', '-c', 'nohup node -e "$0" > /tmp/held.log 2>&1 &', tlsHolder('example.com', 60_000)]);
    await until('held tls session', () => exec(workspaceId, ['cat', '/tmp/held.log']), (x) => x.out.includes('held') || x.out.includes('ERR'), 30_000);
    for (const url of ['https://registry.npmjs.org/', 'https://github.com/', 'https://example.com/']) {
      const r = await exec(workspaceId, ['curl', '-sS', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '15', url]);
      expect(r.out.trim(), url).toMatch(/^[23]\d\d$/);
    }
    expect((await exec(workspaceId, ['cat', '/tmp/held.log'])).out.trim()).toBe('held');
  }, 150_000);
});
