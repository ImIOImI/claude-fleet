import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EndpointServerController, parseEndpointServer, probeServerState, serverCommand } from './endpointServer.js';

const server = { start: 'run {idleSeconds}', stop: 'halt' };

describe('parseEndpointServer', () => {
  it('needs both commands', () => {
    expect(parseEndpointServer({ start: 'a' })).toBeUndefined();
    expect(parseEndpointServer({ start: 'a', stop: ' ' })).toBeUndefined();
    expect(parseEndpointServer('x')).toBeUndefined();
  });
  it('trims, and drops an unusable idle limit', () => {
    expect(parseEndpointServer({ start: ' a ', stop: 'b', wslDistro: '', idleMinutes: 0, junk: 1 })).toEqual({ start: 'a', stop: 'b' });
    expect(parseEndpointServer({ start: 'a', stop: 'b', wslDistro: 'U', idleMinutes: 10 })).toEqual({
      start: 'a', stop: 'b', wslDistro: 'U', idleMinutes: 10
    });
  });
});

describe('serverCommand', () => {
  it('fills in the idle limit in seconds, -1 for never', () => {
    expect(serverCommand({ ...server, idleMinutes: 10 }, 'start', 'linux')).toEqual({ file: 'sh', args: ['-lc', 'run 600'] });
    expect(serverCommand(server, 'start', 'linux').args[1]).toBe('run -1');
  });
  it('runs in the chosen WSL distro on Windows, else in cmd', () => {
    expect(serverCommand({ ...server, wslDistro: 'Ubuntu' }, 'stop', 'win32')).toEqual({
      file: 'wsl.exe', args: ['-d', 'Ubuntu', '--exec', 'sh', '-lc', 'halt']
    });
    expect(serverCommand(server, 'stop', 'win32').file).toBe('cmd.exe');
  });
});

describe('probeServerState', () => {
  let http: Server | undefined;
  afterEach(() => void http?.close());
  const seen: string[] = [];
  async function serve(routes: Record<string, [number, unknown]>): Promise<string> {
    seen.length = 0;
    http = createServer((req, res) => {
      seen.push(req.url!);
      const [code, body] = routes[req.url!] ?? [404, {}];
      res.writeHead(code).end(JSON.stringify(body));
    });
    await new Promise<void>((r) => http!.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(http!.address() as AddressInfo).port}/`;
  }
  it('awake and asleep, asking only the paths that do not wake llama.cpp', async () => {
    expect(await probeServerState(await serve({ '/health': [200, {}], '/props': [200, { is_sleeping: false }] }))).toBe('awake');
    http!.close();
    expect(await probeServerState(await serve({ '/health': [200, {}], '/props': [200, { is_sleeping: true }] }))).toBe('asleep');
    expect(seen).toEqual(['/health', '/props']);
  });
  it('loading model → starting', async () => {
    expect(await probeServerState(await serve({ '/health': [503, {}] }))).toBe('starting');
  });
  it('another kind of server that answers is awake', async () => {
    expect(await probeServerState(await serve({}))).toBe('awake');
  });
  it('nothing listening → stopped', async () => {
    const url = await serve({});
    await new Promise((r) => http!.close(r));
    expect(await probeServerState(url)).toBe('stopped');
  });
});

describe('EndpointServerController', () => {
  const ep = { id: 'e', baseUrl: 'http://x', modelId: 'qwen', server };
  it('reports starting while the command runs, and ignores a second click', async () => {
    let finish!: () => void;
    const exec = vi.fn(() => new Promise<void>((r) => (finish = r)));
    const c = new EndpointServerController({ platform: 'linux', exec, probe: async () => 'awake' });
    const first = c.run(ep, 'start');
    expect((await c.status(ep))?.state).toBe('starting');
    await c.run(ep, 'stop');
    expect(exec).toHaveBeenCalledTimes(1);
    finish();
    await first;
    expect((await c.status(ep))?.state).toBe('awake');
  });
  it("surfaces the command's own error and recovers", async () => {
    const exec = async () => { throw Object.assign(new Error('Command failed'), { stderr: 'not enough GPU memory\n' }); };
    const c = new EndpointServerController({ platform: 'linux', exec, probe: async () => 'stopped' });
    await expect(c.run(ep, 'start')).rejects.toThrow('Could not start qwen: not enough GPU memory');
    expect((await c.status(ep))?.state).toBe('stopped');
  });
  it('an endpoint without commands has no status and cannot be run', async () => {
    const c = new EndpointServerController({ platform: 'linux', exec: async () => {}, probe: async () => 'awake' });
    expect(await c.status({ ...ep, server: undefined })).toBeNull();
    expect(await c.status(null)).toBeNull();
    await expect(c.run(null, 'start')).rejects.toThrow(/no start\/stop/);
  });
});
