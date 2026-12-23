// Runs the generated aws-cred.cjs against fake listeners on both transports.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AWS_CRED_TIMEOUT, AWS_CRED_UNREACHABLE, renderCredHelperScript } from './credHelperScript.js';

const isWin = process.platform === 'win32';
const OK = { Version: 1, AccessKeyId: 'AK', SecretAccessKey: 'SK', SessionToken: 'ST', Expiration: '2026-12-23T13:00:00.000Z' };

interface Fake {
  server: Server;
  lines: string[];
}

type Responder = (lines: string[], sock: Socket) => void;

function listen(server: Server, target: string | number): Promise<void> {
  return new Promise((res) => (typeof target === 'number' ? server.listen(target, '127.0.0.1', res) : server.listen(target, res)));
}

function fake(respond: Responder): Fake {
  const lines: string[] = [];
  const server = createServer((sock) => {
    let buf = '';
    const mine: string[] = [];
    sock.setEncoding('utf8');
    sock.on('error', () => undefined);
    sock.on('data', (c: string) => {
      buf += c;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        lines.push(l);
        mine.push(l);
        respond(mine, sock);
      }
    });
  });
  return { server, lines };
}

const answer: Responder = (lines, sock) => {
  const last = JSON.parse(lines.at(-1)!);
  if (last.method === 'fleet/awsCredentials') sock.write(JSON.stringify({ jsonrpc: '2.0', id: last.id, result: OK }) + '\n');
};

function run(dir: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  const started = Date.now();
  return new Promise((res) => {
    const child = spawn(process.execPath, [join(dir, 'aws-cred.cjs'), ...args], {
      env: { PATH: process.env.PATH ?? '', CLAUDE_FLEET_AWS_CRED_TIMEOUT_MS: '3000', ...env }
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => res({ code, out, err, ms: Date.now() - started }));
  });
}

let dir: string;
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
  rmSync(dir, { recursive: true, force: true });
});

function setup(): void {
  dir = mkdtempSync(join(tmpdir(), 'aws-cred-'));
  writeFileSync(join(dir, 'aws-cred.cjs'), renderCredHelperScript(7071));
}

describe.skipIf(isWin)('unix transport (mcp.sock beside the helper)', () => {
  it('prints the credential JSON and exits 0', async () => {
    setup();
    const f = fake(answer);
    servers.push(f.server);
    await listen(f.server, join(dir, 'mcp.sock'));
    const r = await run(dir, ['tf-plan']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(OK);
    expect(JSON.parse(f.lines[0])).toEqual({ jsonrpc: '2.0', id: 1, method: 'fleet/awsCredentials', params: { profile: 'tf-plan' } });
  });

  it('prints the error line to stderr and exits 1', async () => {
    setup();
    const f = fake((lines, sock) =>
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'claude-fleet: role "x" isn\'t assigned' } }) + '\n')
    );
    servers.push(f.server);
    await listen(f.server, join(dir, 'mcp.sock'));
    const r = await run(dir, ['x']);
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toBe('claude-fleet: role "x" isn\'t assigned\n');
  });

  it('retries the connect until the listener appears', async () => {
    setup();
    const f = fake(answer);
    servers.push(f.server);
    setTimeout(() => void listen(f.server, join(dir, 'mcp.sock')), 700);
    // Windows wide enough that a loaded runner's late timers can't outlast them.
    const r = await run(dir, ['p'], { CLAUDE_FLEET_AWS_CRED_CONNECT_MS: '20000', CLAUDE_FLEET_AWS_CRED_TIMEOUT_MS: '25000' });
    expect(r.code).toBe(0);
    expect(r.ms).toBeGreaterThanOrEqual(600);
   }, 30_000);

  it('gives up after 2 s with the unreachable message', async () => {
    setup();
    // The overall timeout must not win the race on a loaded runner.
    const r = await run(dir, ['p'], { CLAUDE_FLEET_AWS_CRED_TIMEOUT_MS: '30000' });
    expect(r.code).toBe(1);
    expect(r.err).toBe(AWS_CRED_UNREACHABLE + '\n');
    expect(r.ms).toBeGreaterThanOrEqual(1900);
  }, 30_000);

  it('times out a listener that never answers', async () => {
    setup();
    const f = fake(() => undefined);
    servers.push(f.server);
    await listen(f.server, join(dir, 'mcp.sock'));
    const r = await run(dir, ['p'], { CLAUDE_FLEET_AWS_CRED_TIMEOUT_MS: '300' });
    expect(r.code).toBe(1);
    expect(r.err).toBe(AWS_CRED_TIMEOUT + '\n');
  });
});

describe('tcp transport (token file beside the helper)', () => {
  it('sends the token first, then the request', async () => {
    setup();
    writeFileSync(join(dir, 'token'), 'tok123\n');
    const f = fake((lines, sock) => {
      if (lines.length === 2) answer(lines, sock);
    });
    servers.push(f.server);
    await listen(f.server, 0);
    const port = (f.server.address() as { port: number }).port;
    const r = await run(dir, ['ro'], { CLAUDE_FLEET_MCP_TCP: `127.0.0.1:${port}` });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(OK);
    expect(f.lines[0]).toBe('tok123');
    expect(JSON.parse(f.lines[1]).params).toEqual({ profile: 'ro' });
  });

  it('reports unreachable when the listener drops an unknown token', async () => {
    setup();
    writeFileSync(join(dir, 'token'), 'bad\n');
    const f = fake((_lines, sock) => sock.destroy());
    servers.push(f.server);
    await listen(f.server, 0);
    const port = (f.server.address() as { port: number }).port;
    const r = await run(dir, ['ro'], { CLAUDE_FLEET_MCP_TCP: `127.0.0.1:${port}` });
    expect(r.code).toBe(1);
    expect(r.err).toBe(AWS_CRED_UNREACHABLE + '\n');
  });

  it('defaults to host.docker.internal at the rendered port when a token exists', () => {
    expect(renderCredHelperScript(7171)).toContain("'host.docker.internal:7171'");
    expect(() => renderCredHelperScript(0)).toThrow();
  });
});

it('exits 1 with usage when no profile is given', async () => {
  setup();
  const r = await run(dir, []);
  expect(r.code).toBe(1);
  expect(r.err).toMatch(/usage/);
});
