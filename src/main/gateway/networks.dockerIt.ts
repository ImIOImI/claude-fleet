// Gateway networks against a real daemon. A busybox stand-in plays the
// gateway, so this needs no gateway image. Objects use a random workspace id.
// Not a *.test.ts: imported by dockerProxy/proxy.docker.test.ts so CI's
// existing real-Docker step (DOCKER_PROXY_IT=1) runs it; GATEWAY_IT=1 also works.
import Docker from 'dockerode';
import { randomBytes } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EGRESS_NETWORK, wsNetworkName } from './constants';
import {
  attachGateway,
  ensureGatewayNetwork,
  isBehindGateway,
  removeWorkspaceGatewayNetworks,
  setDirectEgress,
  type GatewayNetworkDocker
} from './networks';

const RUN = process.env.GATEWAY_IT === '1' || process.env.DOCKER_PROXY_IT === '1';
const WS = `01JGW${randomBytes(8).toString('hex').toUpperCase()}`;
const IMAGE = 'busybox:1.36';
const docker = new Docker();
const created: string[] = [];

const d: GatewayNetworkDocker = {
  listNetworks: () => docker.listNetworks(),
  inspectNetwork: (name) => docker.getNetwork(name).inspect(),
  createNetwork: (spec) => docker.createNetwork(spec),
  connectNetwork: (name, id, opts) => docker.getNetwork(name).connect({ Container: id, ...(opts?.aliases ? { EndpointConfig: { Aliases: opts.aliases } } : {}) }),
  disconnectNetwork: (name, id) => docker.getNetwork(name).disconnect({ Container: id, Force: true }),
  removeNetwork: (name) => docker.getNetwork(name).remove()
};

async function pull(ref: string): Promise<void> {
  const stream = (await docker.pull(ref)) as NodeJS.ReadableStream;
  await new Promise<void>((resolve, reject) => docker.modem.followProgress(stream, (e: Error | null) => (e ? reject(e) : resolve())));
}

async function run(name: string, network: string, cmd: string[]): Promise<string> {
  const c = await docker.createContainer({ name, Image: IMAGE, Cmd: cmd, HostConfig: { NetworkMode: network }, NetworkingConfig: { EndpointsConfig: { [network]: {} } } });
  created.push(c.id);
  await c.start();
  return c.id;
}

async function exec(id: string, cmd: string[]): Promise<{ code: number; out: string }> {
  const e = await docker.getContainer(id).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await e.start({ hijack: true, stdin: false });
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  docker.modem.demuxStream(stream, out, out);
  await new Promise((r) => stream.on('end', r));
  const info = await e.inspect();
  return { code: info.ExitCode ?? -1, out: Buffer.concat(chunks).toString('utf8') };
}

async function networks(id: string): Promise<Record<string, unknown>> {
  return (await docker.getContainer(id).inspect()).NetworkSettings.Networks ?? {};
}

describe.skipIf(!RUN)('gateway networks (real Docker)', () => {
  let gw: string;
  let ws: string;

  beforeAll(async () => {
    await pull(IMAGE);
    await ensureGatewayNetwork(d, 'egress', null);
    gw = await run(`cf-gw-it-${WS}`, EGRESS_NETWORK, ['sh', '-c', 'mkdir -p /www && echo ok > /www/index.html && exec httpd -f -p 3128 -h /www']);
    await ensureGatewayNetwork(d, 'ws', WS);
    await attachGateway(d, wsNetworkName(WS), gw, `cf-gw-it-${WS}`);
    ws = await run(`cf-ws-it-${WS}`, wsNetworkName(WS), ['sleep', '600']);
  }, 120_000);

  afterAll(async () => {
    for (const id of created) await docker.getContainer(id).remove({ force: true }).catch(() => undefined);
    await removeWorkspaceGatewayNetworks(d, WS, null).catch(() => undefined);
  });

  it('ws-<id> is internal: the workspace has no default route', async () => {
    expect((await docker.getNetwork(wsNetworkName(WS)).inspect()).Internal).toBe(true);
    expect(isBehindGateway(WS, await networks(ws))).toBe(true);
    const r = await exec(ws, ['ip', 'route']);
    expect(r.out).not.toMatch(/^default/m);
  });

  it('the workspace reaches the gateway by its cf-gateway alias', async () => {
    const r = await exec(ws, ['wget', '-T', '5', '-q', '-O-', 'http://cf-gateway:3128/']);
    expect(r.out.trim()).toBe('ok');
  });

  it('the workspace cannot reach the internet directly', async () => {
    const r = await exec(ws, ['wget', '-T', '5', '-q', '-O-', 'http://1.1.1.1/']);
    expect(r.code).not.toBe(0);
  });

  it('direct mode adds and removes a default route live, same container', async () => {
    const id = ws;
    expect(await setDirectEgress(d, { id, networks: await networks(id) }, true)).toBe(true);
    expect((await exec(id, ['ip', 'route'])).out).toMatch(/^default/m);
    expect(await setDirectEgress(d, { id, networks: await networks(id) }, false)).toBe(true);
    expect((await exec(id, ['ip', 'route'])).out).not.toMatch(/^default/m);
    expect((await docker.getContainer(id).inspect()).Id).toBe(id);
  });
});

