// `gh-cred.cjs` and the `bin/gh` shim in a container workspace's /fleet/mcp:
// git's credential helper for github.com and the gh wrapper, each getting one
// fresh repo-scoped user token per operation over `fleet/githubToken` and
// handing it back through `fleet/githubRevoke` when the operation ends (D208,
// D214–D217, D219).
//
// git calls `store` after its first authenticated request succeeds, while the
// transport (git-remote-https) is still running; revoking then would break the
// rest of a push. So `store` hands the token to a detached `revoke-after`
// process that waits for that git process to exit.

import { MCP_HELPER_UNREACHABLE, renderMcpRpcJs } from '../mcpHelperRpc.js';

export const GITHUB_TOKEN_METHOD = 'fleet/githubToken';
export const GITHUB_REVOKE_METHOD = 'fleet/githubRevoke';
export const GH_CRED_UNREACHABLE = MCP_HELPER_UNREACHABLE;
export const GH_CRED_TIMEOUT = 'claude-fleet: claude-fleet did not answer the GitHub token request within 30 s.';
/** Longer than this, the host's 15-minute sweep has revoked it anyway. */
export const REVOKE_WAIT_MAX_MS = 16 * 60_000;

/**
 * Plain-JS port of src/host/credCli.ts's repo rules (`ownerRepo`, `repoFromGhArgs`, …),
 * returning `owner/repo` strings; credHelperScript.test.ts pins it to the TS.
 */
export const GH_REPO_RULES_JS = `const OWNER_REPO = /^([A-Za-z0-9-]{1,39})\\/([A-Za-z0-9_.-]{1,100}?)(?:\\.git)?\\/?$/;
function ownerRepo(s) {
  const m = OWNER_REPO.exec(String(s).replace(/^github\\.com\\//, ''));
  return m ? m[1] + '/' + m[2] : null;
}
function repoFromGitUrl(url) {
  const m = /^(?:https:\\/\\/(?:[^@/]+@)?github\\.com\\/|git@github\\.com:|ssh:\\/\\/git@github\\.com\\/)(.+)$/.exec(String(url).trim());
  return m ? ownerRepo(m[1]) : null;
}
const GITHUB_HOSTS = new Set(['github.com', 'api.github.com']);
const TEXT_FLAGS = ['--body', '-b', '--body-file', '--title', '-t', '--notes', '-n', '--message', '-m', '--subject', '--field', '-f', '--raw-field', '-F', '--header', '-H', '--jq', '-q', '--template'];
const REMOTE_ORDER = ['upstream', 'github', 'origin'];
function withoutTextValues(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (TEXT_FLAGS.includes(a)) i++;
    else if (TEXT_FLAGS.some((f) => (f.startsWith('--') ? a.startsWith(f + '=') : a.startsWith(f) && a.length > 2))) continue;
    else out.push(a);
  }
  return out;
}
function ghOtherHost(args, env) {
  if (env.GH_HOST && !GITHUB_HOSTS.has(env.GH_HOST.toLowerCase())) return true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const h = a === '--hostname' ? (args[i + 1] || '') : a.startsWith('--hostname=') ? a.slice('--hostname='.length) : null;
    if (h !== null && !GITHUB_HOSTS.has(h.toLowerCase())) return true;
    const url = /^[a-z][a-z0-9+.-]*:\\/\\/([^/?#]*)/i.exec(a);
    if (url && !GITHUB_HOSTS.has(url[1].replace(/^[^@]*@/, '').toLowerCase())) return true;
  }
  return false;
}
function repoFromRemotes(remotes) {
  if (remotes.length === 0 || remotes.some((r) => !repoFromGitUrl(r.url))) return null;
  const rank = (r) => (REMOTE_ORDER.includes(r.name) ? REMOTE_ORDER.indexOf(r.name) : REMOTE_ORDER.length);
  const best = remotes.reduce((a, b) => (rank(b) < rank(a) ? b : a));
  return repoFromGitUrl(best.url);
}
function repoFromGhArgs(all, env, cwdRemotes) {
  const args = withoutTextValues(all);
  if (ghOtherHost(args, env)) return null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-R' || a === '--repo') return ownerRepo(args[i + 1] || '');
    if (a.startsWith('--repo=')) return ownerRepo(a.slice('--repo='.length));
    if (a.startsWith('-R') && a.length > 2) return ownerRepo(a.slice(2));
  }
  if (env.GH_REPO) return ownerRepo(env.GH_REPO);
  if (args[0] === 'api' && args[1]) {
    const m = /^(?:https:\\/\\/api\\.github\\.com)?\\/?repos\\/([^/]+)\\/([^/?#]+)/i.exec(args[1]);
    if (m) return ownerRepo(m[1] + '/' + m[2]);
  }
  for (const a of args) {
    const m = /^https:\\/\\/(?:www\\.)?github\\.com\\/([^/?#]+)\\/([^/?#]+)/i.exec(a);
    if (m) return ownerRepo(m[1] + '/' + m[2]);
  }
  return repoFromRemotes(cwdRemotes());
}
`;

export function renderGhCredScript(tcpPort: number): string {
  const rpc = renderMcpRpcJs({
    tcpPort,
    timeoutEnv: 'CLAUDE_FLEET_GH_CRED_TIMEOUT_MS',
    connectEnv: 'CLAUDE_FLEET_GH_CRED_CONNECT_MS',
    timeoutMessage: GH_CRED_TIMEOUT,
    failedMessage: 'claude-fleet: GitHub token request failed.'
  });
  return `'use strict';
// claude-fleet GitHub credential helper and gh shim (see github/credHelperScript.ts). Written by claude-fleet.
${rpc}
${GH_REPO_RULES_JS}
const { spawn, execFileSync } = require('node:child_process');
const os = require('node:os');

const TOKEN_METHOD = ${JSON.stringify(GITHUB_TOKEN_METHOD)};
const REVOKE_METHOD = ${JSON.stringify(GITHUB_REVOKE_METHOD)};
const REVOKE_WAIT_MAX_MS = ${REVOKE_WAIT_MAX_MS};
const USAGE = 'claude-fleet: usage: gh-cred.cjs git-credential <get|store|erase> | gh -- <gh args>';
const SHELLS = new Set(['sh', 'dash', 'bash']);

function say(msg) { process.stderr.write(msg + '\\n'); }

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) { resolve(''); return; }
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { s += c; });
    process.stdin.on('end', () => resolve(s));
    process.stdin.on('error', () => resolve(s));
  });
}

function credentialFields(text) {
  const kv = new Map();
  for (const line of text.split('\\n')) {
    const i = line.indexOf('=');
    if (i > 0) kv.set(line.slice(0, i), line.slice(i + 1));
  }
  return kv;
}

function revoke(token) {
  return mcpRpc(REVOKE_METHOD, { token }).catch(() => undefined);
}

/** [comm, ppid, starttime] from /proc/<pid>/stat; null off Linux or when it's gone. */
function procStat(pid) {
  let text;
  try { text = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); } catch { return null; }
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const rest = text.slice(close + 2).split(' ');
  return { comm: text.slice(open + 1, close), ppid: Number(rest[1]), start: rest[19] };
}

/** The git process whose exit ends this credential's use: the transport (git-remote-http*), else the outermost git above our shell. */
function gitToWatch() {
  const chain = [];
  let pid = process.ppid;
  for (let i = 0; i < 32 && pid > 1; i++) {
    const st = procStat(pid);
    if (!st) break;
    chain.push({ pid, comm: st.comm, start: st.start });
    pid = st.ppid;
  }
  const transport = chain.find((p) => p.comm.startsWith('git-remote-http'));
  if (transport) return transport;
  let i = 0;
  while (i < chain.length && SHELLS.has(chain[i].comm)) i++;
  let last = null;
  for (; i < chain.length && chain[i].comm.startsWith('git'); i++) last = chain[i];
  return last;
}

function deferRevoke(token) {
  const target = gitToWatch();
  if (!target) return revoke(token);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [__filename, 'revoke-after', String(target.pid), target.start], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore']
    });
    child.on('error', () => revoke(token).then(resolve));
    child.unref();
    child.stdin.on('error', () => undefined);
    child.stdin.end(token, () => resolve());
  });
}

async function revokeAfter(pid, start) {
  const token = (await readStdin()).trim();
  if (!token) return 0;
  const until = Date.now() + REVOKE_WAIT_MAX_MS;
  for (;;) {
    const st = procStat(pid);
    if (!st || st.start !== start || Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await revoke(token);
  return 0;
}

async function gitCredential(op) {
  const kv = credentialFields(await readStdin());
  if (kv.get('protocol') !== 'https' || kv.get('host') !== 'github.com') return 0;
  if (op === 'get') {
    if (process.stdout.isTTY) { say('claude-fleet: refusing to print a token to a terminal'); return 1; }
    const repo = kv.get('path') ? ownerRepo(kv.get('path')) : null;
    if (!repo) return 0;
    try {
      const r = await mcpRpc(TOKEN_METHOD, { repo });
      process.stdout.write('username=x-access-token\\npassword=' + r.token + '\\n');
      return 0;
    } catch (e) {
      say(e.message);
      return 1;
    }
  }
  const token = kv.get('password');
  if (!token || !/^gh[us]_/.test(token)) return 0;
  if (op === 'erase') await revoke(token);
  else if (op === 'store') await deferRevoke(token);
  return 0;
}

function executableRealpath(p) {
  try {
    if (!fs.statSync(p).isFile()) return null;
    fs.accessSync(p, fs.constants.X_OK);
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** CLAUDE_FLEET_GH_REAL, else the first gh on PATH that isn't this shim. */
function findRealGh() {
  if (process.env.CLAUDE_FLEET_GH_REAL) return executableRealpath(process.env.CLAUDE_FLEET_GH_REAL) ? process.env.CLAUDE_FLEET_GH_REAL : null;
  const self = executableRealpath(path.join(__dirname, 'bin', 'gh'));
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir.startsWith('/')) continue;
    const p = dir + '/gh';
    const real = executableRealpath(p);
    if (real && real !== self) return p;
  }
  return null;
}

function cwdRemotes() {
  let text;
  try {
    text = execFileSync('git', ['config', '--get-regexp', '^remote\\\\..*\\\\.url$'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
  } catch {
    return [];
  }
  return text.split('\\n').flatMap((l) => {
    const m = /^remote\\.(.+)\\.url (.+)$/.exec(l.trim());
    return m ? [{ name: m[1], url: m[2] }] : [];
  });
}

const FORWARDED = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

function execInherit(file, args, env) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, stdio: 'inherit' });
    const fwd = (s) => { try { child.kill(s); } catch { /* gone */ } };
    for (const s of FORWARDED) process.on(s, fwd);
    const done = (code) => {
      for (const s of FORWARDED) process.off(s, fwd);
      resolve(code);
    };
    child.on('error', (e) => {
      say('claude-fleet: ' + file + ': ' + e.message);
      done(127);
    });
    child.on('exit', (code, signal) => done(signal ? 128 + (os.constants.signals[signal] || 0) : (code === null ? 1 : code)));
  });
}

async function gh(args) {
  const real = findRealGh();
  if (!real) { say('claude-fleet: gh is not installed in this image'); return 127; }
  const env = Object.assign({}, process.env);
  let token = null;
  // An explicit token wins; no resolvable repo (gh auth status, gh search) runs gh without one.
  if (!env.GH_TOKEN && !env.GITHUB_TOKEN) {
    const repo = repoFromGhArgs(args, process.env, cwdRemotes);
    if (repo) {
      try {
        token = (await mcpRpc(TOKEN_METHOD, { repo })).token;
        env.GH_TOKEN = token;
      } catch (e) {
        say(e.message);
      }
    }
  }
  const code = await execInherit(real, args, env);
  if (token) await revoke(token);
  return code;
}

async function main(argv) {
  if (argv[0] === 'git-credential') return gitCredential(argv[1]);
  if (argv[0] === 'gh') return gh(argv.slice(argv[1] === '--' ? 2 : 1));
  if (argv[0] === 'revoke-after') return revokeAfter(Number(argv[1]), argv[2]);
  say(USAGE);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => { say('claude-fleet: ' + String(err && err.message).split('\\n')[0]); process.exitCode = 1; }
);
`;
}

/** /fleet/mcp/bin/gh: puts the wrapper first on PATH. */
export const GH_SHIM_SCRIPT = `#!/bin/sh
# Written by claude-fleet: runs gh with a per-operation GitHub token.
exec node "$(dirname "$0")/../gh-cred.cjs" gh -- "$@"
`;
