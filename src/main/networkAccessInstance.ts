// Network access requests wired to the manifests, the gateway, the windows,
// the MCP tool and the audit log.

import { BrowserWindow, Notification } from 'electron';
import { withAwsRolesLock } from './awsRoles.js';
import { listWorkspaceManifests, readWorkspaceManifest, writeWorkspaceManifestAwsRoles, type WorkspaceSpec } from './workspaces.js';
import { NetworkAccessRequests, type NetworkRequestWorkspace } from './gateway/accessRequests.js';
import { networkAuditRow } from './gateway/audit.js';
import { setGatewayAskHandler, getGateway } from './gateway/index.js';
import { signedInLogin } from './githubTokensInstance.js';
import { setNetworkAccessHandler } from './mcpServer.js';
import { logError } from './errorLog.js';
import type { NetworkAccessIpcApi } from './networkIpc.js';
import { normalizeNetwork } from '../preload/networkPolicy.js';
import type { NetworkAccessRequestView } from '../preload/networkAccess.js';

let requests: NetworkAccessRequests | null = null;
let mockMode = false;

function sendAll(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
    try {
      w.webContents.send(channel, payload);
    } catch {
      /* mid-teardown */
    }
  }
}

const liveNotifications: Notification[] = [];
/** The modal shows in every window; the OS notification only when none is focused. */
function notifyRequest(req: NetworkAccessRequestView): void {
  if (BrowserWindow.getAllWindows().some((w) => w.isFocused()) || !Notification.isSupported()) return;
  const n = new Notification({
    title: 'Network access request',
    body: `${req.workspaceName}${req.subject === 'containers' ? ' (a launched container)' : ''} wants to connect to ${req.destination}`
  });
  n.on('click', () => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed());
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  });
  n.on('close', () => {
    const i = liveNotifications.indexOf(n);
    if (i >= 0) liveNotifications.splice(i, 1);
  });
  liveNotifications.push(n);
  if (liveNotifications.length > 20) liveNotifications.shift();
  n.show();
}

const asWorkspace = (m: WorkspaceSpec): NetworkRequestWorkspace => ({
  id: m.id,
  kind: m.kind ?? 'container',
  name: m.name ?? m.id,
  network: m.network,
  networkGrants: m.networkGrants
});

export function getNetworkAccessRequests(): NetworkAccessRequests {
  requests ??= new NetworkAccessRequests({
    readWorkspace: async (id) => {
      const m = await readWorkspaceManifest(id);
      return m ? asWorkspace(m) : null;
    },
    listWorkspaces: async () => (await listWorkspaceManifests()).filter((m) => m.kind === 'container').map(asWorkspace),
    update: (id, fn) =>
      withAwsRolesLock(async () => {
        const m = await readWorkspaceManifest(id);
        if (!m || m.kind !== 'container') return null;
        const next = fn(asWorkspace(m));
        const written: WorkspaceSpec = { ...m, network: next.network, networkGrants: next.networkGrants };
        await writeWorkspaceManifestAwsRoles(written);
        return asWorkspace(written);
      }),
    login: signedInLogin,
    changed: (workspaceId, w, networkChanged) => {
      if (!mockMode) void getGateway().push().catch((e: unknown) => logError({ source: 'main', level: 'warn', type: 'gateway', message: `grant push failed: ${String(e)}`, workspaceId }));
      sendAll('network:grantsChanged', { workspaceId, grants: (w.networkGrants ?? []).filter((g) => g.expiresAt > Date.now()) });
      if (networkChanged) sendAll('network:changed', { workspaceId, network: normalizeNetwork(w.network) });
    },
    onPendingChanged: (list) => sendAll('network:accessRequests', list),
    onNewRequest: notifyRequest,
    log: (e) => logError(networkAuditRow(e))
  });
  return requests;
}

export function getNetworkAccessIpc(): NetworkAccessIpcApi {
  const r = getNetworkAccessRequests();
  return {
    accessRequests: () => r.pending(),
    answerAccessRequest: (id, answer) => r.answer(id, answer),
    grants: (id) => r.grants(id),
    revokeGrant: (id, grantId) => r.revokeGrant(id, grantId)
  };
}

/** Restores grant timers, answers request_network_access, and (outside mock mode) takes the gateway's asks. */
export function installNetworkAccess(opts: { mock: boolean }): void {
  mockMode = opts.mock;
  const r = getNetworkAccessRequests();
  setNetworkAccessHandler(async (id, p) => {
    const out = await r.request(id, p);
    return out.granted ? { granted: true, expiresAt: out.expiresAt === null ? null : new Date(out.expiresAt).toISOString() } : out;
  });
  if (!opts.mock) setGatewayAskHandler((ask) => r.fromGateway(ask), (e) => r.gatewaySettled(e.askId, e.decision));
  void r.restore().catch((e: unknown) => logError({ source: 'main', type: 'network-grants-restore', level: 'warn', message: String(e) }));
}

export function forgetNetworkWorkspace(id: string): void {
  requests?.forgetWorkspace(id);
}
