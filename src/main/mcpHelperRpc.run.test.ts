import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renderMcpRpcJs } from './mcpHelperRpc.js';

const opts = (tcpPort: number) => ({ tcpPort, timeoutEnv: 'T_MS', connectEnv: 'C_MS', timeoutMessage: 'timeout', failedMessage: 'failed' });

let server: Server | null = null;
let dir = '';
afterEach(() => {
  server?.close();
  server = null;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function listen(): Promise<number> {
  return new Promise((resolve) => {
    server = createServer((s) => {
      let buf = '';
      s.on('data', (c) => {
        buf += c.toString();
        const lines = buf.split('\n');
        if (lines.length < 3) return;
        s.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { token: lines[0] } }) + '\n');
      });
    }).listen(0, '127.0.0.1', () => resolve((server!.address() as AddressInfo).port));
  });
}

// Run the helper with its two default targets pointed at an unresolvable name (no gateway) and the test server.
function run(src: string, env: Record<string, string>): Promise<string> {
  const file = join(dir, 'helper.cjs');
  writeFileSync(file, `${src}\nmcpRpc('x', {}).then((r) => console.log(JSON.stringify(r)), (e) => console.log('ERR ' + e.message));\n`);
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [file], { env: { PATH: process.env.PATH ?? '', C_MS: '3000', ...env } });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.on('close', () => resolve(out.trim()));
  });
}

describe('mcpRpc transport', () => {
  it('without CLAUDE_FLEET_MCP_TCP, tries the gateway, then falls back to the host', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mcprpc-'));
    writeFileSync(join(dir, 'token'), 'tok123\n');
    const port = await listen();
    const src = renderMcpRpcJs(opts(port))
      .replace(`'cf-gateway:${port}'`, `'no-such-gateway.invalid:${port}'`)
      .replace(`'host.docker.internal:${port}'`, `'127.0.0.1:${port}'`);
    expect(src).toContain(`'no-such-gateway.invalid:${port}', '127.0.0.1:${port}'`);
    expect(await run(src, {})).toBe('{"token":"tok123"}');
  });

  it('uses only CLAUDE_FLEET_MCP_TCP when set', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mcprpc-'));
    writeFileSync(join(dir, 'token'), 'tok456\n');
    const port = await listen();
    const src = renderMcpRpcJs(opts(port));
    expect(await run(src, { CLAUDE_FLEET_MCP_TCP: `127.0.0.1:${port}` })).toBe('{"token":"tok456"}');
  });

  it('defaults to the gateway before the host', () => {
    expect(renderMcpRpcJs(opts(7071))).toContain(`['cf-gateway:7071', 'host.docker.internal:7071']`);
  });
});
