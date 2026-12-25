// Against the real Go broker, with `cat` standing in for claude. Runs only when
// FLEET_BROKER_BIN points at a built broker (CI's unit job sets it).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrokerClient, FrameType } from '../main/broker.js';
import { AttachHub } from './attachHub.js';
import { brokerOps } from './brokerOps.js';
import { startDrainGate } from './drainGate.js';
import { EventHub } from './events.js';
import { createLogger } from './log.js';
import { inputFrame, jsonFrame, person, sinkRecorder } from './testFakes.js';

const BIN = process.env.FLEET_BROKER_BIN;

describe.runIf(BIN)('fleet-host against the real broker', () => {
  let proc: ChildProcess;
  let socket: string;
  let scriptRoot: string;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fh-broker-'));
    scriptRoot = mkdtempSync(join(tmpdir(), 'fh-script-'));
    socket = join(dir, 'broker.sock');
    const fake = join(dir, 'fake-claude');
    writeFileSync(fake, '#!/bin/sh\nexec cat\n');
    chmodSync(fake, 0o755);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAUDE_FLEET_BROKER_SOCKET: socket,
      CLAUDE_FLEET_BROKER_CLAUDE: fake,
      CLAUDE_FLEET_BROKER_SCRIPT_ROOT: scriptRoot + '/'
    };
    delete env.CLAUDE_FLEET_BROKER_TCP_PORT;
    proc = spawn(BIN!, [], { env, stdio: 'ignore' });
    for (let i = 0; i < 50 && !existsSync(socket); i++) await new Promise((r) => setTimeout(r, 100));
  });

  afterAll(() => {
    proc?.kill();
    rmSync(scriptRoot, { recursive: true, force: true });
  });

  it('CREATE, two viewers, steer input echoes to both, read input is dropped', async () => {
    const hub = new AttachHub(brokerOps(socket));
    const a = sinkRecorder();
    const b = sinkRecorder();
    const owner = hub.viewer({ identity: person('owner', 1), tier: 'session' }, a.sink);
    const watcher = hub.viewer({ identity: person('watcher', 2), tier: 'read' }, b.sink);
    await owner.receive(jsonFrame(FrameType.CREATE, { id: 'it1', cols: 80, rows: 24 }));
    expect(a.frames.at(-1)?.json).toMatchObject({ ok: true });
    await owner.receive(jsonFrame(FrameType.ATTACH, { id: 'it1', channel: 1 }));
    await watcher.receive(jsonFrame(FrameType.ATTACH, { id: 'it1', channel: 9 }));
    await watcher.receive(inputFrame(9, 'from-watcher\r'));
    await owner.receive(inputFrame(1, 'from-owner\r'));
    const text = (r: ReturnType<typeof sinkRecorder>) =>
      r.frames.filter((f) => f.type === FrameType.OUTPUT || f.type === FrameType.HISTORY).map((f) => String(f.body)).join('');
    await expect.poll(() => text(b), { timeout: 5000 }).toContain('from-owner');
    expect(text(a)).toContain('from-owner');
    expect(text(a) + text(b)).not.toContain('from-watcher');
    await owner.receive(jsonFrame(FrameType.CLOSE, { channel: 1 }));
    expect(a.frames.at(-1)?.json).toMatchObject({ ok: true });
    await watcher.dispose();
  });

  it('ops.close kills a live session and drops a dead one; a missing id counts as closed', async () => {
    const ops = brokerOps(socket);
    expect(await ops.create('cl1', 80, 24, [])).toMatchObject({ ok: true });
    expect(await ops.close('cl1')).toEqual({ ok: true });
    expect(await ops.list()).not.toContainEqual(expect.objectContaining({ id: 'cl1' }));
    expect(await ops.create('cl1', 80, 24, [])).toMatchObject({ ok: true });
    const c = new BrokerClient(socket);
    await c.ready();
    try {
      await c.attachSession('cl1', 3);
      c.sendInput(3, Buffer.from('\x04'));
      await expect.poll(async () => (await ops.list()).find((s) => s.id === 'cl1')?.alive, { timeout: 5000 }).toBe(false);
    } finally {
      c.close();
    }
    expect(await ops.close('cl1')).toEqual({ ok: true });
    expect(await ops.create('cl1', 80, 24, [])).toMatchObject({ ok: true });
    expect(await ops.close('cl1')).toEqual({ ok: true });
    expect(await ops.close('never-existed')).toEqual({ ok: true });
  });

  it('hub.restart closes and re-CREATEs a live and a dead session under the same id', async () => {
    let t = 0;
    const ops = brokerOps(socket);
    const hub = new AttachHub(ops, { now: () => t, latestSessionOf: async (ids) => new Map(ids.map((i) => [i, '0b7e6c1e-1f6a-4c55-9c39-6f1f8d6c2a11'] as [string, string])) });
    const owner = { identity: person('owner', 1), tier: 'session' as const };
    const rec = sinkRecorder();
    const v = hub.viewer(owner, rec.sink);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'rs1', cols: 80, rows: 24 }));
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 'rs1', channel: 1 }));
    expect(await hub.restart('rs1', owner)).toEqual({ ok: true, replayed: false, fresh: false });
    expect(rec.frames.some((f) => f.type === FrameType.ENDED && f.json?.reason === 'restarted')).toBe(true);
    expect((await ops.list()).find((s) => s.id === 'rs1')?.alive).toBe(true);
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 'rs1', channel: 2 }));
    await v.receive(inputFrame(2, '\x04'));
    await expect.poll(async () => (await ops.list()).find((s) => s.id === 'rs1')?.alive, { timeout: 5000 }).toBe(false);
    t += 5_000;
    expect(await hub.restart('rs1', owner, { fresh: true })).toMatchObject({ ok: true, replayed: false, fresh: true });
    expect((await ops.list()).find((s) => s.id === 'rs1')?.alive).toBe(true);
    await v.dispose();
    await ops.close('rs1');
  });

  it('STATUS answers STATE; a headless CREATE shows as headless; WATCH streams changes', async () => {
    const c = new BrokerClient(socket);
    await c.ready();
    const states: unknown[] = [];
    c.on('state', (st) => states.push(st));
    c.watch();
    expect(await c.createSession('hl1', 80, 24, undefined, { headless: true })).toMatchObject({ ok: true });
    await expect.poll(() => states.some((st) => (st as { sessions: { id: string; headless?: boolean }[] }).sessions.some((x) => x.id === 'hl1' && x.headless))).toBe(true);
    const st = await c.status();
    expect(st?.phase).toBe('serving');
    expect(st?.instance).toMatch(/^[0-9a-f]{16}$/);
    expect(st?.sessions.find((x) => x.id === 'hl1')).toMatchObject({ alive: true, headless: true });
    c.close();
  });

  it('runs a script session and returns its result once (D180, D181)', async () => {
    const c = new BrokerClient(socket);
    await c.ready();
    try {
      expect((await c.status())?.features).toEqual(['script', 'shell', 'dial-host']);
      const created = await c.createSession('auto-01JC0000000000000000000000-sync', 0, 0, [], {
        headless: true,
        script: { run: 'echo "{\\"todo\\":{\\"title\\":\\"$FLEET_RUN_ID\\"}}"; echo warn >&2; exit 10', env: { FLEET_RUN_ID: 'r1' }, dir: `${scriptRoot}/automations/a`, timeoutMs: 5000 }
      });
      expect(created.ok).toBe(true);
      await expect.poll(async () => (await c.scriptResult('auto-01JC0000000000000000000000-sync', false)).alive, { timeout: 5000 }).toBe(false);
      const r = await c.scriptResult('auto-01JC0000000000000000000000-sync', true);
      expect(r).toMatchObject({ ok: true, exitCode: 10, timedOut: false, stdout: '{"todo":{"title":"r1"}}\n', stderr: 'warn\n' });
      expect((await c.scriptResult('auto-01JC0000000000000000000000-sync', false)).ok).toBe(false);
    } finally {
      c.close();
    }
  });

  it('a script session refuses ATTACH, and brokerOps reads its result (D181)', async () => {
    const ops = brokerOps(socket);
    expect((await ops.status!())?.features).toEqual(['script', 'shell', 'dial-host']);
    expect(await ops.create('auto-01JC0000000000000000000001-hold', 0, 0, [], { headless: true, script: { run: 'sleep 30', env: {}, dir: `${scriptRoot}/automations/b`, timeoutMs: 60_000 } })).toMatchObject({ ok: true });
    const c = new BrokerClient(socket);
    await c.ready();
    try {
      expect(await c.attachSession('auto-01JC0000000000000000000001-hold', 5)).toMatchObject({ ok: false, error: 'script session' });
    } finally {
      c.close();
    }
    expect(await ops.result!('auto-01JC0000000000000000000001-hold', false)).toMatchObject({ ok: true, alive: true, stdout: '' });
    expect(await ops.result!('auto-01JC0000000000000000000001-hold', true)).toMatchObject({ ok: true, alive: false });
    expect(await ops.list()).not.toContainEqual(expect.objectContaining({ id: 'auto-01JC0000000000000000000001-hold' }));
  });

  it('the DrainGate over brokerOps.watch reads serving and sees sessions end', async () => {
    const ops = brokerOps(socket);
    const gate = startDrainGate({ ops, log: createLogger(() => undefined), events: new EventHub(), legacyMs: 60_000 });
    try {
      await expect.poll(() => gate.phase(), { timeout: 5000 }).toBe('serving');
      expect(await ops.create('gw1', 80, 24, [], { headless: true })).toMatchObject({ ok: true });
      await expect.poll(() => gate.last()?.sessions.some((x) => x.id === 'gw1' && x.headless), { timeout: 5000 }).toBe(true);
      const c = new BrokerClient(socket);
      await c.ready();
      await c.attachSession('gw1', 3);
      c.sendInput(3, Buffer.from('\x04'));
      await expect.poll(() => gate.ended('gw1'), { timeout: 5000 }).toBe('exit');
      c.close();
    } finally {
      gate.stop();
    }
  }, 20_000);
});

async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe.runIf(BIN)('fleet-host against the real broker on TCP behind the mesh guard', () => {
  let proc: ChildProcess;
  let ready: HttpServer;
  let port = 0;
  let dir: string;

  beforeAll(async () => {
    ready = createHttpServer((_q, r) => r.end('ok'));
    await new Promise<void>((r) => ready.listen(0, '127.0.0.1', () => r()));
    port = await freePort();
    dir = mkdtempSync(join(tmpdir(), 'fh-broker-tcp-'));
    const fake = join(dir, 'fake-claude');
    writeFileSync(fake, '#!/bin/sh\nexec cat\n');
    chmodSync(fake, 0o755);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAUDE_FLEET_BROKER_TCP_PORT: String(port),
      CLAUDE_FLEET_BROKER_REQUIRE_MESH: '1',
      FLEET_MESH_READY_URL: `http://127.0.0.1:${(ready.address() as AddressInfo).port}/healthz/ready`,
      CLAUDE_FLEET_BROKER_CLAUDE: fake
    };
    proc = spawn(BIN!, [], { env, stdio: 'ignore' });
    const ops = brokerOps({ host: '127.0.0.1', port });
    for (let i = 0; i < 50; i++) {
      try {
        await ops.list();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error(`broker did not come up on :${port}`);
  });

  afterAll(() => {
    proc?.kill();
    ready?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates and lists a session over TCP', async () => {
    const ops = brokerOps({ host: '127.0.0.1', port });
    expect(await ops.create('tcp1', 80, 24, [])).toMatchObject({ ok: true });
    expect(await ops.list()).toContainEqual(expect.objectContaining({ id: 'tcp1', alive: true }));
  });
});
