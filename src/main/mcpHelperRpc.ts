// Shared transport for the plain-Node helpers the host writes into a container
// workspace's /fleet/mcp (aws-cred.cjs, gh-cred.cjs): one JSON-RPC request per
// connection to the workspace's MCP listener.
//
// They run from any process in the container, not only claude's MCP child, so
// the transport comes from the files beside them: `token` present means the
// Windows TCP listener (token sent as the first line, as mcpContainerBridge.ts
// does); otherwise the unix socket `mcp.sock`. The bridge's env vars override
// both when set.

export const MCP_HELPER_UNREACHABLE = "claude-fleet: can't reach claude-fleet. Is the app running?";

export interface McpRpcJsOptions {
  tcpPort: number;
  /** Env var overriding the per-request timeout (ms, default 30000). */
  timeoutEnv: string;
  /** Env var overriding the connect-retry window (ms, default 2000). */
  connectEnv: string;
  timeoutMessage: string;
  /** Used when an error reply has no message. */
  failedMessage: string;
}

/**
 * JS source defining `mcpRpc(method, params, timeoutMs?) → Promise<result>`. It rejects
 * with an Error whose message is one printable line: the listener's error,
 * MCP_HELPER_UNREACHABLE, or `timeoutMessage`.
 */
export function renderMcpRpcJs(o: McpRpcJsOptions): string {
  if (!Number.isInteger(o.tcpPort) || o.tcpPort <= 0 || o.tcpPort > 65535) throw new Error(`invalid MCP TCP port ${o.tcpPort}`);
  return `const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const UNREACHABLE = ${JSON.stringify(MCP_HELPER_UNREACHABLE)};
const RPC_TIMEOUT = ${JSON.stringify(o.timeoutMessage)};
const RPC_FAILED = ${JSON.stringify(o.failedMessage)};
const rpcTimeoutMs = Number(process.env[${JSON.stringify(o.timeoutEnv)}]) || 30000;
const rpcConnectMs = Number(process.env[${JSON.stringify(o.connectEnv)}]) || 2000;
const tokenFile = process.env.CLAUDE_FLEET_MCP_TOKEN_FILE || path.join(__dirname, 'token');
// Without an explicit address, try the network gateway first (a workspace behind it can't reach the host directly), then the host.
const tcpTargets = process.env.CLAUDE_FLEET_MCP_TCP
  ? [process.env.CLAUDE_FLEET_MCP_TCP]
  : fs.existsSync(tokenFile) ? ['cf-gateway:${o.tcpPort}', 'host.docker.internal:${o.tcpPort}'] : [];
const tcp = tcpTargets.length > 0;
const unix = process.env.CLAUDE_FLEET_MCP_UNIX || path.join(__dirname, 'mcp.sock');

function mcpRpc(method, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let done = false;
    let sock = null;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (sock) sock.destroy();
      if (err) reject(new Error(err)); else resolve(val);
    };
    const deadline = setTimeout(() => finish(RPC_TIMEOUT), timeoutMs || rpcTimeoutMs);
    let target = 0;
    function attempt() {
      if (done) return;
      const addr = tcp ? tcpTargets[target % tcpTargets.length] : '';
      let token = '';
      if (tcp) {
        try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { /* retried below */ }
      }
      const s = tcp
        ? net.connect(Number(addr.slice(addr.lastIndexOf(':') + 1)), addr.slice(0, addr.lastIndexOf(':')))
        : net.connect(unix);
      sock = s;
      let connected = false;
      let buf = '';
      s.setEncoding('utf8');
      s.on('connect', () => {
        if (tcp && !token) { s.destroy(); return; }
        connected = true;
        if (token) s.write(token + '\\n');
        s.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\\n');
      });
      s.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id !== 1) continue;
          if (msg.error) finish(String(msg.error.message || RPC_FAILED).split('\\n')[0]);
          else finish(null, msg.result);
          return;
        }
      });
      s.on('error', () => { /* 'close' follows */ });
      s.on('close', () => {
        if (done) return;
        if (connected || Date.now() - startedAt >= rpcConnectMs) { finish(UNREACHABLE); return; }
        target++;
        setTimeout(attempt, target % Math.max(tcpTargets.length, 1) === 0 ? 200 : 0);
      });
    }
    attempt();
  });
}
`;
}
