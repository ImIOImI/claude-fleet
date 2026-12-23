// `aws-cred.cjs`: the AWS CLI/SDK `credential_process` for a container
// workspace. One `fleet/awsCredentials` request over the workspace's MCP
// listener, print the reply, exit.
//
// It runs from any process in the container, not only claude's MCP child, so
// the transport comes from the files beside it: `token` present means the
// Windows TCP listener (token sent as the first line, as mcpContainerBridge.ts
// does); otherwise the unix socket `mcp.sock`. The bridge's env vars override
// both when set.

export const AWS_CREDENTIALS_METHOD = 'fleet/awsCredentials';
export const AWS_CRED_UNREACHABLE = "claude-fleet: can't reach claude-fleet. Is the app running?";
export const AWS_CRED_TIMEOUT = 'claude-fleet: claude-fleet did not answer the AWS credential request within 30 s.';

export function renderCredHelperScript(tcpPort: number): string {
  if (!Number.isInteger(tcpPort) || tcpPort <= 0 || tcpPort > 65535) throw new Error(`invalid MCP TCP port ${tcpPort}`);
  return `'use strict';
// claude-fleet AWS credential_process helper (see credHelperScript.ts). Written by claude-fleet.
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const METHOD = ${JSON.stringify(AWS_CREDENTIALS_METHOD)};
const UNREACHABLE = ${JSON.stringify(AWS_CRED_UNREACHABLE)};
const TIMEOUT = ${JSON.stringify(AWS_CRED_TIMEOUT)};
const env = process.env;
const timeoutMs = Number(env.CLAUDE_FLEET_AWS_CRED_TIMEOUT_MS) || 30000;
const connectMs = Number(env.CLAUDE_FLEET_AWS_CRED_CONNECT_MS) || 2000;

function fail(msg) {
  process.stderr.write(msg + '\\n');
  process.exit(1);
}

const profile = process.argv[2] || '';
if (!profile) fail('claude-fleet: usage: aws-cred.cjs <profile>');

const tokenFile = env.CLAUDE_FLEET_MCP_TOKEN_FILE || path.join(__dirname, 'token');
const tcp = env.CLAUDE_FLEET_MCP_TCP || (fs.existsSync(tokenFile) ? 'host.docker.internal:${tcpPort}' : '');
const unix = env.CLAUDE_FLEET_MCP_UNIX || path.join(__dirname, 'mcp.sock');

const startedAt = Date.now();
const deadline = setTimeout(() => fail(TIMEOUT), timeoutMs);

function attempt() {
  let token = '';
  if (tcp) {
    try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { /* retried below */ }
  }
  const sock = tcp
    ? net.connect(Number(tcp.slice(tcp.lastIndexOf(':') + 1)), tcp.slice(0, tcp.lastIndexOf(':')))
    : net.connect(unix);
  let connected = false;
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('connect', () => {
    if (tcp && !token) { sock.destroy(); return; }
    connected = true;
    if (token) sock.write(token + '\\n');
    sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: METHOD, params: { profile } }) + '\\n');
  });
  sock.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== 1) continue;
      clearTimeout(deadline);
      sock.destroy();
      if (msg.error) fail(String(msg.error.message || 'claude-fleet: AWS credential request failed.').split('\\n')[0]);
      process.stdout.write(JSON.stringify(msg.result) + '\\n');
      process.exit(0);
    }
  });
  sock.on('error', () => { /* 'close' follows */ });
  sock.on('close', () => {
    if (connected) fail(UNREACHABLE);
    if (Date.now() - startedAt >= connectMs) fail(UNREACHABLE);
    setTimeout(attempt, 200);
  });
}
attempt();
`;
}
