import { describe, it, expect, afterEach } from 'vitest';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Duplex } from 'node:stream';
import { BrokerClient, brokerPtyStream, encodeFrame, FrameType, parseBrokerState, DRAIN_CUT_REASONS } from './broker.js';

// A minimal in-process broker stub: it reads frames and replies to DIAL with
// DIALED{ok:true} and to LISTPORTS with PORTS{ports:[3000,8080]}. Frame codec
// is reproduced here (the real codec lives in broker.ts and is not exported).
function encodeJSON(type: number, value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const out = Buffer.allocUnsafe(4 + 1 + body.length);
  out.writeUInt32BE(body.length + 1, 0);
  out[4] = type;
  body.copy(out, 5);
  return out;
}

const dialPayloads: unknown[] = [];

function startStub(sockPath: string): net.Server {
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const total = buf.readUInt32BE(0);
        if (buf.length < 4 + total) break;
        const type = buf[4];
        const payload = buf.subarray(5, 4 + total);
        buf = buf.subarray(4 + total);
        if (type === FrameType.DIAL) {
          const req = JSON.parse(payload.toString('utf8'));
          dialPayloads.push(req);
          sock.write(encodeJSON(FrameType.DIALED, { channel: req.channel, ok: true }));
        } else if (type === FrameType.LISTPORTS) {
          sock.write(encodeJSON(FrameType.PORTS, { ports: [{ port: 3000 }, { port: 8080 }] }));
        }
      }
    });
  });
  server.listen(sockPath);
  return server;
}

describe('BrokerClient port-forward RPCs', () => {
  let server: net.Server | undefined;
  afterEach(() => server?.close());

  it('dial resolves with ok', async () => {
    const sock = path.join(mkdtempSync(path.join(tmpdir(), 'broker-test-')), 'b.sock');
    server = startStub(sock);
    const client = new BrokerClient(sock);
    await client.ready();
    const resp = await client.dial(1, 3000);
    expect(resp.ok).toBe(true);
    expect(resp.channel).toBe(1);
    client.close();
  });

  it('dial sends host/allow/deny only with a target', async () => {
    const sock = path.join(mkdtempSync(path.join(tmpdir(), 'broker-test-')), 'b.sock');
    server = startStub(sock);
    const client = new BrokerClient(sock);
    await client.ready();
    dialPayloads.length = 0;
    await client.dial(1, 3000);
    await client.dial(2, 443, { host: 'app', allow: ['172.30.0.0/16'], deny: ['172.30.0.1'] });
    expect(dialPayloads).toEqual([
      { channel: 1, port: 3000 },
      { channel: 2, port: 443, host: 'app', allow: ['172.30.0.0/16'], deny: ['172.30.0.1'] }
    ]);
    client.close();
  });

  it('listPorts returns the port infos', async () => {
    const sock = path.join(mkdtempSync(path.join(tmpdir(), 'broker-test-')), 'b.sock');
    server = startStub(sock);
    const client = new BrokerClient(sock);
    await client.ready();
    const ports = await client.listPorts();
    expect(ports).toEqual([{ port: 3000 }, { port: 8080 }]);
    client.close();
  });

  it('listPorts includes pid and cmdline when present', async () => {
    const sock = path.join(mkdtempSync(path.join(tmpdir(), 'broker-test-')), 'b.sock');
    // Custom stub that responds with port info that includes pid and cmdline
    const server2 = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const total = buf.readUInt32BE(0);
          if (buf.length < 4 + total) break;
          const type = buf[4];
          const payload = buf.subarray(5, 4 + total);
          buf = buf.subarray(4 + total);
          if (type === FrameType.LISTPORTS) {
            sock.write(
              encodeJSON(FrameType.PORTS, {
                ports: [
                  { port: 3000, pid: 42, cmdline: 'vite dev' },
                  { port: 8080, pid: 123 }
                ]
              })
            );
          }
        }
      });
    });
    server2.listen(sock);
    server = server2;
    const client = new BrokerClient(sock);
    await client.ready();
    const ports = await client.listPorts();
    expect(ports).toEqual([
      { port: 3000, pid: 42, cmdline: 'vite dev' },
      { port: 8080, pid: 123 }
    ]);
    client.close();
  });
});

describe('BrokerClient over an already-open Duplex', () => {
  async function pipe(reply?: (frame: Buffer, peer: import('node:stream').Duplex) => void) {
    const { Duplex } = await import('node:stream');
    const written: Buffer[] = [];
    const stream: import('node:stream').Duplex = new Duplex({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        written.push(chunk);
        reply?.(chunk, stream);
        cb();
      }
    });
    return { stream, written };
  }

  it('speaks the frame protocol on the given stream without connecting', async () => {
    const { encodeJSONFrame } = await import('./broker.js');
    const { stream, written } = await pipe((_f, peer) => peer.push(encodeJSONFrame(FrameType.SESSIONS, { sessions: [{ id: 's1', alive: true }] })));
    const c = new BrokerClient(stream);
    await c.ready();
    expect(await c.listSessions()).toEqual([{ id: 's1', alive: true }]);
    expect(written[0][4]).toBe(FrameType.LIST);
    c.close();
  });

  it('writes exactly one whole frame per write, splitting oversized input', async () => {
    const { FrameReader, MAX_FRAME_PAYLOAD, decodeChannelData } = await import('./broker.js');
    const { stream, written } = await pipe();
    const c = new BrokerClient(stream);
    const big = Buffer.alloc(MAX_FRAME_PAYLOAD * 2 + 10, 0x61);
    c.sendInput(1, big);
    c.sendResize(1, 80, 24);
    let total = 0;
    for (const w of written) {
      const r = new FrameReader();
      r.push(w);
      const frames = [...r.consume()];
      expect(frames).toHaveLength(1);
      expect(w.length).toBe(4 + w.readUInt32BE(0));
      expect(w.length).toBeLessThanOrEqual(MAX_FRAME_PAYLOAD + 5);
      if (frames[0].type === FrameType.INPUT) total += decodeChannelData(frames[0].payload).body.length;
    }
    expect(total).toBe(big.length);
    expect(written.length).toBe(4);
    c.close();
  });

  it('treats the peer ending the stream as close and fails a pending request at once', async () => {
    const { stream } = await pipe();
    const c = new BrokerClient(stream);
    const closed = new Promise<void>((r) => c.once('close', () => r()));
    const pending = c.listSessions();
    stream.push(null);
    await closed;
    const started = Date.now();
    await expect(pending).rejects.toThrow(/closed/);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('BrokerClient over a unix socket (container path)', () => {
  let server: net.Server | undefined;
  afterEach(() => server?.close());

  it('rejects a pending request at once when the broker drops the socket mid-LIST', async () => {
    const sock = path.join(mkdtempSync(path.join(tmpdir(), 'broker-test-')), 'b.sock');
    server = net.createServer((s) => s.on('data', () => s.destroy()));
    await new Promise<void>((r) => server!.listen(sock, () => r()));
    const client = new BrokerClient(sock);
    await client.ready();
    const started = Date.now();
    await expect(client.listSessions()).rejects.toThrow(/closed/);
    expect(Date.now() - started).toBeLessThan(1000);
    client.close();
  });

  it('does not add the Duplex end→destroy hook to a net.Socket', async () => {
    const sock = path.join(mkdtempSync(path.join(tmpdir(), 'broker-test-')), 'b.sock');
    server = net.createServer(() => undefined);
    await new Promise<void>((r) => server!.listen(sock, () => r()));
    const baseline = net.createConnection(sock);
    const client = new BrokerClient(sock);
    await client.ready();
    const socket = (client as unknown as { socket: net.Socket }).socket;
    expect(socket.listenerCount('end')).toBe(baseline.listenerCount('end'));
    baseline.destroy();
    client.close();
  });
});

describe('BrokerClient over TCP', () => {
  let server: net.Server | undefined;
  afterEach(() => server?.close());

  // Records each frame type and payload the client sends, answering LIST.
  async function tcpStub(): Promise<{ port: number; frames: { type: number; payload: string }[] }> {
    const frames: { type: number; payload: string }[] = [];
    server = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
          const total = buf.readUInt32BE(0);
          frames.push({ type: buf[4], payload: buf.subarray(5, 4 + total).toString('utf8') });
          if (buf[4] === FrameType.LIST) sock.write(encodeJSON(FrameType.SESSIONS, { sessions: [] }));
          buf = buf.subarray(4 + total);
        }
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    return { port: (server.address() as net.AddressInfo).port, frames };
  }

  it('sends AUTH {token} before any other frame', async () => {
    const { port, frames } = await tcpStub();
    const client = new BrokerClient({ host: '127.0.0.1', port, token: 'deadbeef' });
    await client.ready();
    await client.listSessions();
    expect(frames.map((f) => f.type)).toEqual([FrameType.AUTH, FrameType.LIST]);
    expect(JSON.parse(frames[0].payload)).toEqual({ token: 'deadbeef' });
    client.close();
  });

  it('sends no AUTH without a token', async () => {
    const { port, frames } = await tcpStub();
    const client = new BrokerClient({ host: '127.0.0.1', port });
    await client.ready();
    await client.listSessions();
    expect(frames.map((f) => f.type)).toEqual([FrameType.LIST]);
    client.close();
  });
});

function pair(): { client: BrokerClient; toClient: PassThrough; fromClient: Buffer[] } {
  const toClient = new PassThrough();
  const fromClient: Buffer[] = [];
  const d = new Duplex({
    read() {},
    write(chunk, _enc, cb) { fromClient.push(Buffer.from(chunk)); cb(); }
  });
  toClient.on('data', (b) => d.push(b));
  return { client: new BrokerClient(d), toClient, fromClient };
}

describe('drain frames', () => {
  it('parses STATE strictly', () => {
    expect(parseBrokerState('{"instance":"i","phase":"draining","softAt":5,"hardAt":9,"sessions":[{"id":"a","alive":false,"ended":"drain-idle"},{"id":"h","alive":true,"headless":true}]}'))
      .toEqual({ instance: 'i', phase: 'draining', softAt: 5, hardAt: 9, sessions: [{ id: 'a', alive: false, ended: 'drain-idle' }, { id: 'h', alive: true, headless: true }] });
    // A phase this client doesn't know is not serving (fail safe).
    expect(parseBrokerState('{"instance":"i","phase":"weird","sessions":[]}')).toEqual({ instance: 'i', phase: 'draining', sessions: [] });
    expect(parseBrokerState('{"instance":"i","phase":7,"sessions":[]}')).toBeNull();
    // A malformed session entry is skipped; the frame (and its phase) survives.
    const bad = (x: string) => `{"instance":"i","phase":"draining","sessions":[${x},{"id":"ok","alive":true}]}`;
    for (const x of ['{"id":1}', '{"id":1,"alive":true}', '{"id":"a","alive":"yes"}', 'null', '"s"']) {
      expect(parseBrokerState(bad(x))).toEqual({ instance: 'i', phase: 'draining', sessions: [{ id: 'ok', alive: true }] });
    }
    expect(parseBrokerState('{"instance":"i","phase":"serving","sessions":{}}')).toBeNull();
    expect(parseBrokerState('{"instance":7,"phase":"serving","sessions":[]}')).toBeNull();
    expect(parseBrokerState('not json')).toBeNull();
    expect([...DRAIN_CUT_REASONS].sort()).toEqual(['drain-interrupted', 'drain-killed']);
  });

  it('status() resolves on STATE; unsolicited STATE and NOTICE become events; watch() sends WATCH', async () => {
    const { client, toClient, fromClient } = pair();
    const states: unknown[] = [];
    const notices: unknown[] = [];
    client.on('state', (s) => states.push(s));
    client.on('notice', (ch, code) => notices.push([ch, code]));
    const p = client.status();
    toClient.write(encodeFrame(FrameType.STATE, Buffer.from('{"instance":"i","phase":"serving","sessions":[]}')));
    expect(await p).toEqual({ instance: 'i', phase: 'serving', sessions: [] });
    client.watch();
    expect(fromClient.at(-1)![4]).toBe(FrameType.WATCH);
    toClient.write(encodeFrame(FrameType.STATE, Buffer.from('{"instance":"i","phase":"draining","sessions":[]}')));
    toClient.write(encodeFrame(FrameType.NOTICE, Buffer.from('{"channel":3,"code":"draining"}')));
    await new Promise((r) => setTimeout(r, 10));
    expect(states).toEqual([{ instance: 'i', phase: 'draining', sessions: [] }]);
    expect(notices).toEqual([[3, 'draining']]);
  });

  it('drops off-shape NOTICE and STATE without killing the connection', async () => {
    const { client, toClient } = pair();
    const states: unknown[] = [];
    const notices: unknown[] = [];
    let closed = false;
    client.on('state', (s) => states.push(s));
    client.on('notice', (ch, code) => notices.push([ch, code]));
    client.on('close', () => { closed = true; });
    toClient.write(encodeFrame(FrameType.NOTICE, Buffer.from('not json')));
    toClient.write(encodeFrame(FrameType.NOTICE, Buffer.from('{"channel":"3","code":"draining"}')));
    toClient.write(encodeFrame(FrameType.STATE, Buffer.from('{"instance":"i","phase":"done","sessions":"a"}')));
    toClient.write(encodeFrame(FrameType.NOTICE, Buffer.from('{"channel":4,"code":"draining"}')));
    await new Promise((r) => setTimeout(r, 10));
    expect(states).toEqual([]);
    expect(notices).toEqual([[4, 'draining']]);
    expect(closed).toBe(false);
  });

  it('parses LIST ended', async () => {
    const { client, toClient } = pair();
    const p = client.listSessions();
    toClient.write(encodeFrame(FrameType.SESSIONS, Buffer.from('{"sessions":[{"id":"a","alive":false,"ended":"drain-killed"}]}')));
    expect(await p).toEqual([{ id: 'a', alive: false, ended: 'drain-killed' }]);
  });

  it('createSession sends headless only when asked', async () => {
    const { client, toClient, fromClient } = pair();
    const p = client.createSession('a', 80, 24, ['-p', 'x'], { headless: true });
    toClient.write(encodeFrame(FrameType.CREATED, Buffer.from('{"id":"a","ok":true}')));
    await p;
    expect(JSON.parse(fromClient.at(-1)!.subarray(5).toString())).toEqual({ id: 'a', cols: 80, rows: 24, args: ['-p', 'x'], headless: true });
    const q = client.createSession('b', 80, 24);
    toClient.write(encodeFrame(FrameType.CREATED, Buffer.from('{"id":"b","ok":true}')));
    await q;
    expect(JSON.parse(fromClient.at(-1)!.subarray(5).toString())).toEqual({ id: 'b', cols: 80, rows: 24 });
  });

  it('createSession sends shell only when asked; STATE keeps shell flags and features', async () => {
    const { client, toClient, fromClient } = pair();
    const p = client.createSession('s', 100, 30, undefined, { shell: true });
    toClient.write(encodeFrame(FrameType.CREATED, Buffer.from('{"id":"s","ok":true}')));
    await p;
    expect(JSON.parse(fromClient.at(-1)!.subarray(5).toString())).toEqual({ id: 's', cols: 100, rows: 30, shell: true });
    expect(parseBrokerState('{"instance":"i","phase":"serving","features":["script","shell"],"sessions":[{"id":"s","alive":true,"shell":true},{"id":"c","alive":true,"shell":"yes"}]}'))
      .toEqual({ instance: 'i', phase: 'serving', features: ['script', 'shell'], sessions: [{ id: 's', alive: true, shell: true }, { id: 'c', alive: true }] });
  });
});

describe('CLOSE', () => {
  it('closeChannel resolves with the CLOSED reply', async () => {
    const { client, toClient, fromClient } = pair();
    const p = client.closeChannel(1);
    toClient.write(encodeFrame(FrameType.CLOSED, Buffer.from('{"channel":1,"ok":false,"error":"channel not attached"}')));
    expect(await p).toEqual({ channel: 1, ok: false, error: 'channel not attached' });
    expect(JSON.parse(fromClient.at(-1)!.subarray(5).toString())).toEqual({ channel: 1 });
  });
});

describe('brokerPtyStream', () => {
  it('drops output that lands after ENDED, so the stream still ends', async () => {
    const { client } = pair();
    const stream = brokerPtyStream(client, 3);
    const got: string[] = [];
    let ended = false;
    let error: Error | null = null;
    stream.on('data', (b: Buffer) => got.push(String(b)));
    stream.on('end', () => (ended = true));
    stream.on('error', (e) => (error = e));
    client.emit('output', 3, Buffer.from('a'));
    client.emit('ended', 3, 'restarted');
    client.emit('output', 3, Buffer.from('late'));
    client.emit('history', 3, Buffer.from('late'));
    await new Promise((r) => setTimeout(r, 10));
    expect(error).toBeNull();
    expect(ended).toBe(true);
    expect(got).toEqual(['a']);
  });
});

describe('script frames', () => {
  it('parses RESULTED with base64 streams and STATE features', async () => {
    const { parseScriptResult, parseBrokerState, FrameType } = await import('./broker.js');
    expect(FrameType.RESULT).toBe(0x1f);
    expect(FrameType.RESULTED).toBe(0x20);
    const r = parseScriptResult(JSON.stringify({ id: 'a', ok: true, alive: false, exitCode: 10, stdout: Buffer.from('{"todo":{}}\n').toString('base64'), stderr: null, ended: 'exit' }));
    expect(r).toEqual({ ok: true, alive: false, exitCode: 10, timedOut: false, ended: 'exit', stdout: '{"todo":{}}\n', stderr: '', stdoutTruncated: false, stderrTruncated: false });
    expect(parseScriptResult('{"id":"a","ok":false,"error":"not a script session"}')).toMatchObject({ ok: false, error: 'not a script session', exitCode: -1 });
    expect(parseScriptResult('nope')).toMatchObject({ ok: false, error: 'malformed RESULTED' });
    expect(parseScriptResult('null')).toMatchObject({ ok: false, error: 'malformed RESULTED' });
    expect(parseScriptResult('{"ok":"yes","alive":true}')).toMatchObject({ ok: false, error: 'malformed RESULTED', alive: false });
    expect(parseScriptResult('{"ok":true,"alive":"yes"}').alive).toBe(false);
    expect(parseScriptResult('{"ok":true,"alive":false,"exitCode":1.5,"timedOut":true,"stdoutTruncated":true,"stderrTruncated":true,"error":""}'))
      .toEqual({ ok: true, alive: false, exitCode: -1, timedOut: true, stdout: '', stderr: '', stdoutTruncated: true, stderrTruncated: true });
    expect(parseScriptResult(JSON.stringify({ ok: false, error: 'x'.repeat(500), exitCode: 3 })).error).toHaveLength(300);
    expect(parseScriptResult(JSON.stringify({ ok: false, exitCode: 3 })).exitCode).toBe(-1);
    expect(parseBrokerState('{"instance":"i","phase":"serving","features":["script",7],"sessions":[]}')?.features).toEqual(['script']);
    expect(parseBrokerState('{"instance":"i","phase":"serving","features":"script","sessions":[]}')?.features).toBeUndefined();
    expect(parseBrokerState(JSON.stringify({ instance: 'i', phase: 'serving', features: Array.from({ length: 40 }, (_, i) => `f${i}`), sessions: [] }))?.features).toHaveLength(32);
    expect(parseBrokerState('{"instance":"i","phase":"serving","sessions":[]}')?.features).toBeUndefined();
  });

  it('createSession sends script only when given; scriptResult sends release only when true', async () => {
    const { client, toClient, fromClient } = pair();
    const script = { run: 'echo hi', env: { FLEET_RUN_ID: 'r' }, dir: '/workspace/automations/a', timeoutMs: 5000 };
    const p = client.createSession('auto-r-s', 0, 0, [], { headless: true, script });
    toClient.write(encodeFrame(FrameType.CREATED, Buffer.from('{"id":"auto-r-s","ok":true}')));
    await p;
    expect(JSON.parse(fromClient.at(-1)!.subarray(5).toString())).toEqual({ id: 'auto-r-s', cols: 0, rows: 0, headless: true, script });
    const q = client.createSession('b', 80, 24, [], { headless: true });
    toClient.write(encodeFrame(FrameType.CREATED, Buffer.from('{"id":"b","ok":true}')));
    await q;
    expect(JSON.parse(fromClient.at(-1)!.subarray(5).toString())).not.toHaveProperty('script');
    for (const release of [false, true]) {
      const r = client.scriptResult('auto-r-s', release);
      toClient.write(encodeFrame(FrameType.RESULTED, Buffer.from(JSON.stringify({ id: 'auto-r-s', ok: true, alive: false, exitCode: 0, stdout: Buffer.from('out').toString('base64'), stderr: '' }))));
      expect(await r).toMatchObject({ ok: true, exitCode: 0, stdout: 'out' });
      const sent = fromClient.at(-1)!;
      expect(sent[4]).toBe(FrameType.RESULT);
      expect(JSON.parse(sent.subarray(5).toString())).toEqual(release ? { id: 'auto-r-s', release: true } : { id: 'auto-r-s' });
    }
  });
});
