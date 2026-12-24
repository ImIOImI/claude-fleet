import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCredServers, type CredServers } from './credServer.js';
import { CredBroker } from './credBroker.js';
import { runCredCli } from '../../host/credCli.js';

type Where = { socketPath: string } | { host: string; port: number };

function post(where: Where, body: string, headers: Record<string, string> = {}, method = 'POST', path = '/token') {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ ...where, method, path, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('credServer', () => {
  let servers: CredServers | null = null;
  afterEach(async () => {
    await servers?.stop();
    servers = null;
  });

  function rig() {
    const dir = mkdtempSync(join(tmpdir(), 'ghcred-'));
    const handle = vi.fn(async (id: string, raw: string) => ({ status: 200, body: { id, raw } }));
    servers = createCredServers({
      handle,
      socketPath: (id) => join(dir, id, 'cred.sock'),
      resolveToken: (t) => (t === 'tok-W2' ? 'W2' : null)
    });
    return { dir, handle, s: servers };
  }

  const ready = async (path: string) => vi.waitFor(() => expect(statSync(path).mode & 0o777).toBe(0o600));

  it('each workspace socket answers as its own workspace, 0600', async () => {
    const { dir, s } = rig();
    s.ensureWorkspace('W1');
    s.ensureWorkspace('W2');
    await ready(join(dir, 'W1', 'cred.sock'));
    await ready(join(dir, 'W2', 'cred.sock'));
    const a = await post({ socketPath: join(dir, 'W1', 'cred.sock') }, '{"owner":"x"}');
    const b = await post({ socketPath: join(dir, 'W2', 'cred.sock') }, '{}');
    expect([a.status, JSON.parse(a.body)]).toEqual([200, { id: 'W1', raw: '{"owner":"x"}' }]);
    expect(JSON.parse(b.body).id).toBe('W2');
  });

  it('answers 404 for any other method or path, without calling the broker', async () => {
    const { dir, s, handle } = rig();
    s.ensureWorkspace('W1');
    const sock = join(dir, 'W1', 'cred.sock');
    await ready(sock);
    expect((await post({ socketPath: sock }, '', {}, 'GET')).status).toBe(404);
    expect((await post({ socketPath: sock }, '{}', {}, 'POST', '/other')).status).toBe(404);
    expect(handle).not.toHaveBeenCalled();
  });

  it('removing a workspace closes and unlinks its socket', async () => {
    const { dir, s } = rig();
    s.ensureWorkspace('W1');
    const sock = join(dir, 'W1', 'cred.sock');
    await ready(sock);
    s.removeWorkspace('W1');
    expect(() => statSync(sock)).toThrow();
  });

  it('TCP: a missing or unknown bearer is 401 before the broker; a known one is that workspace', async () => {
    const { s, handle } = rig();
    const port = await s.startTcp(0);
    const at = { host: '127.0.0.1', port };
    expect((await post(at, '{}')).status).toBe(401);
    expect((await post(at, '{}', { authorization: 'Bearer nope' })).status).toBe(401);
    expect((await post(at, '{}', { authorization: 'Basic tok-W2' })).status).toBe(401);
    expect(handle).not.toHaveBeenCalled();
    const ok = await post(at, '{"owner":"W1"}', { authorization: 'Bearer tok-W2' });
    expect(JSON.parse(ok.body).id).toBe('W2');
  });

  it('end to end: fleet-host-cred gets the token only while the workspace opts in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ghcred-e2e-'));
    const manifest = { kind: 'container', githubSignIn: true };
    const broker = new CredBroker({
      manifest: async () => manifest,
      workspaceToken: async () => ({ ok: true, token: 'ghu_e2e', expiresAt: Date.parse('2026-12-24T08:00:00Z') }),
      log: () => undefined
    });
    servers = createCredServers({ handle: (id, raw) => broker.handle(id, raw), socketPath: (id) => join(dir, id, 'cred.sock'), resolveToken: () => null });
    servers.ensureWorkspace('W1');
    const sock = join(dir, 'W1', 'cred.sock');
    await ready(sock);
    const git = async () => {
      const out: string[] = [];
      const err: string[] = [];
      await runCredCli(['git-credential', 'get'], {
        env: { FLEET_HOST_CRED_SOCKET: sock, FLEET_HOST_CRED_UNSCOPED: '1' },
        stdin: async () => 'protocol=https\nhost=github.com\npath=acme/a.git\n\n',
        out: (s) => out.push(s), err: (s) => err.push(s), stdoutIsTty: false, cwdRemotes: () => [], exec: async () => 0
      });
      return { out: out.join(''), err: err.join('') };
    };
    expect(await git()).toEqual({ out: 'username=x-access-token\npassword=ghu_e2e\n', err: '' });
    manifest.githubSignIn = false;
    expect(await git()).toEqual({ out: '', err: '' });
  });

  it('a broker throw is a bare 500', async () => {
    const { dir, s, handle } = rig();
    handle.mockRejectedValueOnce(new Error('boom ghu_secret'));
    s.ensureWorkspace('W1');
    const sock = join(dir, 'W1', 'cred.sock');
    await ready(sock);
    const r = await post({ socketPath: sock }, '{}');
    expect(r).toEqual({ status: 500, body: '{"error":"internal error"}' });
  });
});
