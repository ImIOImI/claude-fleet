// Runs the generated gh-cred.cjs (and bin/gh) against fake MCP listeners on both transports.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { repoFromGhArgs } from '../../host/credCli.js';
import { GH_CRED_UNREACHABLE, GH_OP_RULES_JS, GH_REPO_RULES_JS, GH_SHIM_SCRIPT, renderGhCredScript } from './credHelperScript.js';

const isWin = process.platform === 'win32';
const isLinux = process.platform === 'linux';

interface Req { method: string; params: Record<string, unknown>; at: number }
interface Fake { server: Server; reqs: Req[] }
type Reply = (req: Req) => { result?: unknown; error?: { code: number; message: string } } | null;

let n = 0;
const issue: Reply = (r) =>
  r.method === 'fleet/githubToken' ? { result: { token: `ghu_test${++n}`, expiresAt: '2026-12-23T13:00:00.000Z' } }
  : r.method === 'fleet/githubRevoke' ? { result: { revoked: true } }
  : null;

function fake(reply: Reply = issue, tcpToken?: string): Fake {
  const reqs: Req[] = [];
  const server = createServer((sock: Socket) => {
    let buf = '';
    let authed = !tcpToken;
    sock.setEncoding('utf8');
    sock.on('error', () => undefined);
    sock.on('data', (c: string) => {
      buf += c;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!authed) {
          if (line !== tcpToken) return void sock.destroy();
          authed = true;
          continue;
        }
        const msg = JSON.parse(line);
        const req = { method: msg.method, params: msg.params, at: Date.now() };
        reqs.push(req);
        const r = reply(req);
        if (r) sock.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...r }) + '\n');
      }
    });
  });
  return { server, reqs };
}

function listen(server: Server, target: string | number): Promise<void> {
  return new Promise((res) => (typeof target === 'number' ? server.listen(target, '127.0.0.1', res) : server.listen(target, res)));
}

interface Run { code: number | null; signal: NodeJS.Signals | null; out: string; err: string; ms: number }

function run(file: string, args: string[], o: { env?: Record<string, string>; stdin?: string; cwd?: string; onSpawn?: (pid: number) => void } = {}): Promise<Run> {
  const started = Date.now();
  return new Promise((res) => {
    const child = spawn(file.endsWith('.cjs') ? process.execPath : file, file.endsWith('.cjs') ? [file, ...args] : args, {
      cwd: o.cwd ?? dir,
      env: { PATH: process.env.PATH ?? '', CLAUDE_FLEET_GH_CRED_TIMEOUT_MS: '5000', ...o.env }
    });
    o.onSpawn?.(child.pid!);
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.stdin.end(o.stdin ?? '');
    child.on('close', (code, signal) => res({ code, signal, out, err, ms: Date.now() - started }));
  });
}

let dir: string;
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function setup(reply?: Reply): Promise<Fake> {
  dir = mkdtempSync(join(tmpdir(), 'gh-cred-'));
  writeFileSync(join(dir, 'gh-cred.cjs'), renderGhCredScript(7071));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'gh'), GH_SHIM_SCRIPT);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  const f = fake(reply);
  servers.push(f.server);
  if (!isWin) await listen(f.server, join(dir, 'mcp.sock'));
  return f;
}

const helper = () => join(dir, 'gh-cred.cjs');
const GET = 'protocol=https\nhost=github.com\npath=Acme/API.git\n\n';
const waitFor = async (pred: () => boolean, ms = 10_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe('operation rules', () => {
  const rules = runInNewContext(`${GH_REPO_RULES_JS}; ${GH_OP_RULES_JS}; ({ gitOpFromArgv, ghOperation })`) as {
    gitOpFromArgv: (argv: string[]) => { op: string; level: string };
    ghOperation: (args: string[]) => { op: string; level: string };
  };

  it('names the git subcommand and needs write only to push', () => {
    expect(rules.gitOpFromArgv(['git', 'push', 'origin', 'x'])).toEqual({ op: 'git push', level: 'write' });
    expect(rules.gitOpFromArgv(['git', '-c', 'a=b', '-C', '/w', 'push'])).toEqual({ op: 'git push', level: 'write' });
    expect(rules.gitOpFromArgv(['git', 'clone', 'https://github.com/a/b'])).toEqual({ op: 'git clone', level: 'read' });
    expect(rules.gitOpFromArgv(['git', '--no-pager', 'fetch'])).toEqual({ op: 'git fetch', level: 'read' });
    expect(rules.gitOpFromArgv(['git'])).toEqual({ op: 'git', level: 'read' });
  });

  it('classifies gh subcommands', () => {
    expect(rules.ghOperation(['pr', 'create', '--title', 'merge everything', '-R', 'a/b'])).toEqual({ op: 'gh pr create', level: 'write-prs' });
    expect(rules.ghOperation(['pr', 'view', '1'])).toEqual({ op: 'gh pr view', level: 'read' });
    expect(rules.ghOperation(['issue', 'comment', '3', '-b', 'create'])).toEqual({ op: 'gh issue comment', level: 'write-prs' });
    expect(rules.ghOperation(['release', 'create', 'v1'])).toEqual({ op: 'gh release create', level: 'write' });
    expect(rules.ghOperation(['api', 'repos/a/b/pulls'])).toEqual({ op: 'gh api', level: 'read' });
    expect(rules.ghOperation(['api', '-X', 'POST', 'repos/a/b/issues'])).toEqual({ op: 'gh api', level: 'write-prs' });
    expect(rules.ghOperation(['api', '--method=GET', '-f', 'q=x', 'search/issues'])).toEqual({ op: 'gh api', level: 'read' });
    expect(rules.ghOperation(['api', 'repos/a/b/labels', '-f', 'name=x'])).toEqual({ op: 'gh api', level: 'write-prs' });
  });

  it('never infers write-ci', () => {
    expect(rules.ghOperation(['run', 'rerun', '42'])).toEqual({ op: 'gh run rerun', level: 'write-prs' });
    expect(rules.ghOperation(['workflow', 'run', 'ci.yml'])).toEqual({ op: 'gh workflow run', level: 'write-prs' });
    expect(rules.ghOperation(['api', '-X', 'POST', 'repos/a/b/actions/runs/1/rerun'])).toEqual({ op: 'gh api', level: 'write-prs' });
    expect(rules.gitOpFromArgv(['git', 'push', 'origin', 'HEAD'])).toEqual({ op: 'git push', level: 'write' });
  });
});

describe('repo rules', () => {
  const rules = runInNewContext(`${GH_REPO_RULES_JS}; ({ repoFromGhArgs, ownerRepo })`) as {
    repoFromGhArgs: (a: string[], env: Record<string, string>, r: () => { name: string; url: string }[]) => string | null;
  };
  const remotes = (...r: [string, string][]) => () => r.map(([name, url]) => ({ name, url }));
  const origin = remotes(['origin', 'https://github.com/acme/f.git']);
  const cases: [string[], Record<string, string>, () => { name: string; url: string }[]][] = [
    [['pr', 'view', '1', '-R', 'acme/a'], {}, () => []],
    [['pr', 'list', '--repo=acme/b'], {}, () => []],
    [['pr', 'list', '-Racme/c'], {}, () => []],
    [['issue', 'list'], { GH_REPO: 'acme/d' }, () => []],
    [['api', 'repos/acme/e/pulls/1'], {}, () => []],
    [['api', 'https://api.github.com/repos/acme/e2/pulls'], {}, () => []],
    [['pr', 'view', 'https://github.com/acme/g/pull/7'], {}, origin],
    [['pr', 'view'], {}, remotes(['origin', 'git@github.com:acme/f.git'])],
    [['search', 'prs'], {}, () => []],
    [['auth', 'status'], {}, () => []],
    [['pr', 'list'], {}, remotes(['fork', 'https://github.com/acme/x.git'], ['origin', 'https://github.com/acme/o.git'], ['upstream', 'https://github.com/acme/u.git'])],
    [['pr', 'create', '--body', 'see https://evil.example/x', '-R', 'acme/a'], {}, () => []],
    [['pr', 'create', '-t', 'https://evil.example/x'], {}, origin],
    [['pr', 'create', '--title=https://evil.example/x'], {}, origin],
    [['pr', 'comment', '-b', 'https://github.com/acme/z/pull/1'], {}, origin],
    [['pr', 'view', '-R', 'evil.example/acme/a'], {}, origin],
    [['pr', 'view', '-R', 'github.com/acme/a'], {}, origin],
    [['pr', 'view'], { GH_HOST: 'evil.example' }, origin],
    [['api', '--hostname=evil.example', 'repos/acme/a'], {}, origin],
    [['api', 'https://evil.example/repos/acme/a'], {}, origin],
    [['pr', 'view'], {}, remotes(['origin', 'https://github.com/acme/a.git'], ['mirror', 'https://gitlab.example/acme/a.git'])]
  ];

  it.each(cases.map((c, i) => [i, ...c] as const))('case %i matches fleet-host-cred', (_i, args, env, rem) => {
    const ts = repoFromGhArgs(args, env, rem);
    expect(rules.repoFromGhArgs(args, env, rem)).toBe(ts ? `${ts.owner}/${ts.repo}` : null);
  });
});

describe.skipIf(isWin)('git-credential (unix transport)', () => {
  it('get prints the token for the path repo', async () => {
    const f = await setup();
    const r = await run(helper(), ['git-credential', 'get'], { stdin: GET });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^username=x-access-token\npassword=ghu_test\d+\n$/);
    expect(f.reqs.map((q) => [q.method, q.params])).toEqual([['fleet/githubToken', { repo: 'Acme/API', op: 'git' }]]);
  });

  it('asks in the app when the host says so, waits, then retries once with asked', async () => {
    let first = true;
    const f = await setup((q) => {
      if (q.method === 'fleet/githubToken' && first) return (first = false), { result: { ask: true } };
      if (q.method === 'fleet/githubAsk') return { result: { granted: true, expiresAt: '2026-12-26T18:00:00.000Z' } };
      return issue(q);
    });
    const r = await run(helper(), ['git-credential', 'get'], { stdin: GET, env: { CLAUDE_FLEET_BROKER_SESSION_ID: 'tab-1' } });
    expect(r.code).toBe(0);
    expect(r.err).toBe("claude-fleet: Acme/API isn't in this workspace's access. Asking you in the app… (waits up to 5 min)\n");
    expect(r.out).toMatch(/password=ghu_test\d+/);
    expect(f.reqs.map((q) => [q.method, q.params])).toEqual([
      ['fleet/githubToken', { repo: 'Acme/API', op: 'git', session: 'tab-1' }],
      ['fleet/githubAsk', { repo: 'Acme/API', op: 'git', session: 'tab-1' }],
      ['fleet/githubToken', { asked: true, repo: 'Acme/API', op: 'git', session: 'tab-1' }]
    ]);
  });

  it('prints the denial once and fails when the user says no and nothing covers the repo', async () => {
    const f = await setup((q) =>
      q.method === 'fleet/githubAsk' ? { result: { granted: false, message: 'claude-fleet: you denied access to acme/api.' } }
      : q.method === 'fleet/githubToken' && !q.params.asked ? { result: { ask: true } }
      : q.method === 'fleet/githubToken' ? { error: { code: -32001, message: "claude-fleet: acme/api isn't in this workspace's GitHub access." } }
      : issue(q)
    );
    const r = await run(helper(), ['git-credential', 'get'], { stdin: GET });
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err.trim().split('\n')).toEqual([
      "claude-fleet: Acme/API isn't in this workspace's access. Asking you in the app… (waits up to 5 min)",
      'claude-fleet: you denied access to acme/api.'
    ]);
    expect(f.reqs.map((q) => q.method)).toEqual(['fleet/githubToken', 'fleet/githubAsk', 'fleet/githubToken']);
  });

  it('get ignores other hosts, plain http and a missing path', async () => {
    const f = await setup();
    for (const stdin of ['protocol=https\nhost=gitlab.com\npath=a/b\n', 'protocol=http\nhost=github.com\npath=a/b\n', 'protocol=https\nhost=github.com\n']) {
      const r = await run(helper(), ['git-credential', 'get'], { stdin });
      expect([r.code, r.out]).toEqual([0, '']);
    }
    expect(f.reqs).toEqual([]);
  });

  it('get prints the refusal line and exits 1', async () => {
    const msg = "claude-fleet: acme/api isn't in this workspace's GitHub access. Add it under Edit workspace → GitHub access.";
    await setup(() => ({ error: { code: -32001, message: msg } }));
    const r = await run(helper(), ['git-credential', 'get'], { stdin: GET });
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toBe(msg + '\n');
  });

  it('erase revokes the scoped token it is given; other passwords are left alone', async () => {
    const f = await setup();
    await run(helper(), ['git-credential', 'erase'], { stdin: 'protocol=https\nhost=github.com\nusername=x-access-token\npassword=ghp_pat\n' });
    expect(f.reqs).toEqual([]);
    const r = await run(helper(), ['git-credential', 'erase'], { stdin: 'protocol=https\nhost=github.com\nusername=x-access-token\npassword=ghu_abc\n' });
    expect(r.code).toBe(0);
    expect(f.reqs.map((q) => [q.method, q.params])).toEqual([['fleet/githubRevoke', { token: 'ghu_abc' }]]);
    await run(helper(), ['git-credential', 'erase'], { stdin: 'protocol=https\nhost=github.com\npassword=ghs_old\n' });
    expect(f.reqs.map((q) => q.params)).toEqual([{ token: 'ghu_abc' }, { token: 'ghs_old' }]);
  });

  it('store with no git process above it revokes at once', async () => {
    const f = await setup();
    const r = await run(helper(), ['git-credential', 'store'], { stdin: 'protocol=https\nhost=github.com\npassword=ghu_abc\n' });
    expect(r.code).toBe(0);
    expect(f.reqs.map((q) => q.method)).toEqual(['fleet/githubRevoke']);
  });

  it.skipIf(!isLinux)('store waits for the git transport process to exit before revoking', async () => {
    const f = await setup();
    // A script's comm is its file name, so this stands in for git's HTTPS transport.
    const transport = join(dir, 'git-remote-https');
    const exitedFile = join(dir, 'exited');
    writeFileSync(
      transport,
      `#!/bin/sh\nprintf 'protocol=https\\nhost=github.com\\npassword=ghu_late\\n' | "${process.execPath}" "${helper()}" git-credential store\necho stored\nsleep 1.5\n"${process.execPath}" -e "require('fs').writeFileSync('${exitedFile}', String(Date.now()))"\n`
    );
    chmodSync(transport, 0o755);
    const r = await run(transport, []);
    expect(r.out).toBe('stored\n');
    await waitFor(() => f.reqs.length > 0);
    expect(f.reqs[0]).toMatchObject({ method: 'fleet/githubRevoke', params: { token: 'ghu_late' } });
    expect(f.reqs[0].at).toBeGreaterThanOrEqual(Number(readFileSync(exitedFile, 'utf8')));
  }, 20_000);

  it('reports unreachable when nothing listens', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gh-cred-'));
    writeFileSync(join(dir, 'gh-cred.cjs'), renderGhCredScript(7071));
    const r = await run(helper(), ['git-credential', 'get'], { stdin: GET, env: { CLAUDE_FLEET_GH_CRED_TIMEOUT_MS: '30000' } });
    expect(r.code).toBe(1);
    expect(r.err).toBe(GH_CRED_UNREACHABLE + '\n');
  }, 30_000);
});

describe('git-credential (tcp transport)', () => {
  it('sends the token file first, then the request', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gh-cred-'));
    writeFileSync(join(dir, 'gh-cred.cjs'), renderGhCredScript(7071));
    writeFileSync(join(dir, 'token'), 'tok123\n');
    const f = fake(issue, 'tok123');
    servers.push(f.server);
    await listen(f.server, 0);
    const port = (f.server.address() as { port: number }).port;
    const r = await run(helper(), ['git-credential', 'get'], { stdin: GET, env: { CLAUDE_FLEET_MCP_TCP: `127.0.0.1:${port}` } });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/password=ghu_test\d+/);
    expect(f.reqs.map((q) => q.method)).toEqual(['fleet/githubToken']);
  });

  it('defaults to host.docker.internal at the rendered port', () => {
    expect(renderGhCredScript(7171)).toContain("'host.docker.internal:7171'");
    expect(() => renderGhCredScript(0)).toThrow();
  });
});

describe.skipIf(isWin)('gh shim', () => {
  function fakeGh(body: string): string {
    const bin = join(dir, 'real');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    return bin;
  }
  const PATH = () => `${join(dir, 'bin')}:${join(dir, 'real')}:${process.env.PATH ?? ''}`;

  it('runs the real gh with a fresh token in its env only, passes its exit code, then revokes', async () => {
    const f = await setup();
    fakeGh('echo "token=$GH_TOKEN args=$*"; exit 3');
    const r = await run(join(dir, 'bin', 'gh'), ['pr', 'view', '-R', 'acme/api', '--json', 'title'], { env: { PATH: PATH() } });
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/^token=ghu_test\d+ args=pr view -R acme\/api --json title\n$/);
    const token = /token=(\S+)/.exec(r.out)![1];
    expect(f.reqs.map((q) => [q.method, q.params])).toEqual([
      ['fleet/githubToken', { repo: 'acme/api', level: 'read', op: 'gh pr view' }],
      ['fleet/githubRevoke', { token }]
    ]);
  });

  it('mints nothing with an explicit GH_TOKEN or GITHUB_TOKEN, or with no repo to act on', async () => {
    const f = await setup();
    fakeGh('echo "token=${GH_TOKEN:-none}"');
    expect((await run(join(dir, 'bin', 'gh'), ['pr', 'view', '-R', 'acme/api'], { env: { PATH: PATH(), GH_TOKEN: 'mine' } })).out).toBe('token=mine\n');
    expect((await run(join(dir, 'bin', 'gh'), ['pr', 'view', '-R', 'acme/api'], { env: { PATH: PATH(), GITHUB_TOKEN: 'mine' } })).out).toBe('token=none\n');
    expect((await run(join(dir, 'bin', 'gh'), ['auth', 'status'], { env: { PATH: PATH() } })).out).toBe('token=none\n');
    expect(f.reqs).toEqual([]);
  });

  it('prints a refusal and still runs gh without a token', async () => {
    await setup(() => ({ error: { code: -32001, message: "claude-fleet: GitHub App isn't set up. Add it in Settings → Account → GitHub App." } }));
    fakeGh('echo "token=${GH_TOKEN:-none}"; exit 4');
    const r = await run(join(dir, 'bin', 'gh'), ['pr', 'view', '-R', 'acme/api'], { env: { PATH: PATH() } });
    expect(r.code).toBe(4);
    expect(r.out).toBe('token=none\n');
    expect(r.err).toBe("claude-fleet: GitHub App isn't set up. Add it in Settings → Account → GitHub App.\n");
  });

  it('forwards SIGTERM to gh, exits 128+15 and revokes', async () => {
    const f = await setup();
    const started = join(dir, 'started');
    fakeGh(`touch '${started}'; exec sleep 30`);
    let pid = 0;
    const p = run(helper(), ['gh', '--', 'pr', 'view', '-R', 'acme/api'], { env: { PATH: PATH() }, onSpawn: (x) => (pid = x) });
    await waitFor(() => existsSync(started));
    process.kill(pid, 'SIGTERM');
    const r = await p;
    expect(r.code).toBe(143);
    expect(f.reqs.map((q) => q.method)).toEqual(['fleet/githubToken', 'fleet/githubRevoke']);
  }, 20_000);

  it('says so when no real gh is on PATH', async () => {
    await setup();
    const r = await run(join(dir, 'bin', 'gh'), ['pr', 'list'], { env: { PATH: PATH(), CLAUDE_FLEET_GH_REAL: join(dir, 'missing') } });
    expect(r.code).toBe(127);
    expect(r.err).toMatch(/gh is not installed/);
  });
});

describe.skipIf(isWin)('token lifetime', () => {
  const REVOKED = 'claude-fleet: the GitHub token for acme/api was revoked after 15 min, this workspace\'s token lifetime, while the command was still using it.';
  const sayWhy: Reply = (q) => (q.method === 'fleet/githubRevoke' ? { result: { revoked: false, message: REVOKED } } : issue(q));

  it('sends CLAUDE_FLEET_GH_TOKEN_MINUTES with the request, and nothing when it is unreadable', async () => {
    const f = await setup();
    await run(helper(), ['git-credential', 'get'], { stdin: GET, env: { CLAUDE_FLEET_GH_TOKEN_MINUTES: '90' } });
    await run(helper(), ['git-credential', 'get'], { stdin: GET, env: { CLAUDE_FLEET_GH_TOKEN_MINUTES: 'soon' } });
    expect(f.reqs.map((q) => q.params)).toEqual([{ repo: 'Acme/API', op: 'git', minutes: 90 }, { repo: 'Acme/API', op: 'git' }]);
  });

  it('says it is asking for a longer token when that is what the host asks about', async () => {
    let first = true;
    const f = await setup((q) => {
      if (q.method === 'fleet/githubToken' && first) return (first = false), { result: { ask: true, lifetime: true } };
      if (q.method === 'fleet/githubAsk') return { result: { granted: true, expiresAt: null } };
      return issue(q);
    });
    const r = await run(helper(), ['git-credential', 'get'], { stdin: GET, env: { CLAUDE_FLEET_GH_TOKEN_MINUTES: '240' } });
    expect(r.code).toBe(0);
    expect(r.err).toBe("claude-fleet: a 240-minute token for Acme/API is longer than this workspace's agent maximum. Asking you in the app… (waits up to 5 min)\n");
    expect(f.reqs.map((q) => q.params.minutes)).toEqual([240, 240, 240]);
  });

  it('erase prints why the host had already revoked the token', async () => {
    await setup(sayWhy);
    const r = await run(helper(), ['git-credential', 'erase'], { stdin: 'protocol=https\nhost=github.com\npassword=ghu_abc\n' });
    expect(r.code).toBe(0);
    expect(r.err).toBe(REVOKED + '\n');
  });

  it('gh prints why after a failed command, and stays quiet after one that worked', async () => {
    await setup(sayWhy);
    const bin = join(dir, 'real');
    mkdirSync(bin, { recursive: true });
    const PATH = `${join(dir, 'bin')}:${bin}:${process.env.PATH ?? ''}`;
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'gh'), 0o755);
    const failed = await run(join(dir, 'bin', 'gh'), ['run', 'watch', '-R', 'acme/api'], { env: { PATH } });
    expect(failed.code).toBe(1);
    expect(failed.err).toBe(REVOKED + '\n');
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n');
    const ok = await run(join(dir, 'bin', 'gh'), ['run', 'watch', '-R', 'acme/api'], { env: { PATH } });
    expect([ok.code, ok.err]).toEqual([0, '']);
  });
});
