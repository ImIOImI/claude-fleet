// The app's one workspace GitHub credential server (D207–D214): the broker over
// the per-workspace sockets (Linux/macOS) or the loopback listener (Windows).
import type { WorkspaceTokenResult } from '../identity/identityService.js';
import { logError } from '../errorLog.js';
import { mcpWorkspaceCredSocketPath, CRED_TCP_PORT } from '../mcpSocket.js';
import { workspaceIdForToken } from '../mcpServer.js';
import { readWorkspaceManifest } from '../workspaces.js';
import { CredBroker } from './credBroker.js';
import { createCredServers, type CredServers } from './credServer.js';

let tokenSource: (() => Promise<WorkspaceTokenResult>) | null = null;
let servers: CredServers | null = null;

/** ipc.ts hands over IdentityService.workspaceToken once it exists. */
export function setWorkspaceTokenSource(fn: () => Promise<WorkspaceTokenResult>): void {
  tokenSource = fn;
}

export function startCredServer(userData: string): void {
  if (servers) return;
  const broker = new CredBroker({
    manifest: (id) => readWorkspaceManifest(id),
    workspaceToken: () => (tokenSource ? tokenSource() : Promise.resolve({ ok: false, reason: 'signed-out' } as const)),
    log: ({ workspaceId, repo, status, expiresAt }) =>
      console.log(`[ghcred] ${workspaceId} ${repo ?? '-'} ${status}${expiresAt ? ` expires ${expiresAt}` : ''}`)
  });
  servers = createCredServers({
    handle: (id, raw) => broker.handle(id, raw),
    socketPath: (id) => mcpWorkspaceCredSocketPath(userData, id),
    resolveToken: workspaceIdForToken,
    onError: (err, where) => logError({ source: 'main', level: 'warn', type: 'ghcred', message: `${where}: ${err.message}` })
  });
  if (process.platform === 'win32') void servers.startTcp(CRED_TCP_PORT).catch(() => undefined);
}

/** A container workspace's socket (Linux/macOS); no-op on Windows and before start. */
export function ensureWorkspaceCred(id: string): void {
  if (process.platform !== 'win32') servers?.ensureWorkspace(id);
}

/** Call before the MCP leaf dir is removed. */
export function removeWorkspaceCred(id: string): void {
  servers?.removeWorkspace(id);
}

export async function stopCredServer(): Promise<void> {
  const s = servers;
  servers = null;
  await s?.stop();
}
