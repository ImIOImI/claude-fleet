// network:get / network:set (D251/D258): a container workspace's network
// policy and mode, applied live through the gateway; `network:changed` pushes.
// network:accessRequests / answerAccessRequest / grants / revokeGrant: the
// on-demand requests (D253) and their temporary grants.

import { DEFAULT_NETWORK, normalizeNetwork, validateNetwork, type NetworkSubject, type TlsExemptEntry, type WorkspaceNetwork } from '../preload/networkPolicy.js';
import { tlsAuditRow, type TlsAuditEntry } from './gateway/audit.js';
import type { AccessAuditRow } from './access/audit.js';
import type { NetworkAccessRequestView, NetworkGrant } from '../preload/networkAccess.js';
import type { IpcHandleLike } from './vaultIpc.js';
import { assertRendererWorkspaceId } from './vaultScopes.js';

export const NETWORK_CHANNELS = [
  'network:get',
  'network:set',
  'network:accessRequests',
  'network:answerAccessRequest',
  'network:grants',
  'network:revokeGrant'
] as const;

export interface NetworkAccessIpcApi {
  accessRequests(): NetworkAccessRequestView[];
  /** The service validates the answer. */
  answerAccessRequest(requestId: string, answer: unknown): Promise<void>;
  grants(workspaceId: string): Promise<NetworkGrant[]>;
  revokeGrant(workspaceId: string, grantId: string): Promise<void>;
}

const ID_RE = /^[\w-]{1,64}$/;

export interface NetworkChange {
  workspaceId: string;
  network: WorkspaceNetwork;
}

export interface NetworkIpcDeps {
  readKind(id: string): Promise<'container' | 'local' | 'remote' | null>;
  readNetwork(id: string): Promise<WorkspaceNetwork | undefined>;
  writeNetwork(id: string, network: WorkspaceNetwork): Promise<void>;
  /** Gateway push and direct-mode attach; a failure is reported but the saved policy stands. */
  apply(id: string, network: WorkspaceNetwork): Promise<void>;
  broadcast(change: NetworkChange): void;
  onApplyError?(id: string, e: unknown): void;
  /** The signed-in GitHub login, stamped on new Require TLS exemptions. */
  login?(): Promise<string | null>;
  audit?(row: AccessAuditRow): void;
  now?(): number;
}

const SUBJECTS: readonly NetworkSubject[] = ['workspace', 'containers'];

/**
 * Keeps stored metadata for exemptions that already existed and stamps new
 * ones with the time and login; the renderer's values are never trusted.
 */
export function stampTlsExempt(
  prev: WorkspaceNetwork,
  next: WorkspaceNetwork,
  login: string | null,
  now: number
): { network: WorkspaceNetwork; changes: Omit<TlsAuditEntry, 'workspaceId'>[] } {
  const changes: Omit<TlsAuditEntry, 'workspaceId'>[] = [];
  const out = { ...next };
  for (const s of SUBJECTS) {
    const before = new Map(prev[s].tlsExempt.map((e) => [e.pattern, e]));
    const after = new Set(next[s].tlsExempt.map((e) => e.pattern));
    const list: TlsExemptEntry[] = next[s].tlsExempt.map((e) => {
      const old = before.get(e.pattern);
      if (old) return { ...old, ...(e.note !== undefined ? { note: e.note } : {}) };
      changes.push({ outcome: 'tls-exempt-added', subject: s, pattern: e.pattern, note: e.note, login: login ?? undefined });
      return { pattern: e.pattern, ...(e.note ? { note: e.note } : {}), ...(login ? { addedBy: login } : {}), addedAt: now };
    });
    for (const old of prev[s].tlsExempt) {
      if (!after.has(old.pattern)) changes.push({ outcome: 'tls-exempt-removed', subject: s, pattern: old.pattern, note: old.note, login: login ?? undefined });
    }
    out[s] = { ...next[s], tlsExempt: list };
  }
  return { network: out, changes };
}

async function containerOnly(deps: NetworkIpcDeps, id: string): Promise<void> {
  const kind = await deps.readKind(id);
  if (kind === null) throw new Error(`no workspace ${id}`);
  if (kind !== 'container') throw new Error('Network policy applies to container workspaces only.');
}

export function registerNetworkIpc(ipc: IpcHandleLike, deps: NetworkIpcDeps, access: NetworkAccessIpcApi): void {
  ipc.handle('network:accessRequests', () => access.accessRequests());
  ipc.handle('network:answerAccessRequest', (_e, requestId: unknown, answer: unknown) => {
    if (typeof requestId !== 'string' || !ID_RE.test(requestId)) throw new Error('Bad request id');
    return access.answerAccessRequest(requestId, answer);
  });
  ipc.handle('network:grants', async (_e, workspaceId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    await containerOnly(deps, workspaceId);
    return access.grants(workspaceId);
  });
  ipc.handle('network:revokeGrant', async (_e, workspaceId: unknown, grantId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    if (typeof grantId !== 'string' || !ID_RE.test(grantId)) throw new Error('Bad grant id');
    await containerOnly(deps, workspaceId);
    return access.revokeGrant(workspaceId, grantId);
  });
  ipc.handle('network:get', async (_e, workspaceId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    await containerOnly(deps, workspaceId);
    return normalizeNetwork((await deps.readNetwork(workspaceId)) ?? DEFAULT_NETWORK);
  });
  ipc.handle('network:set', async (_e, workspaceId: unknown, raw: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    await containerOnly(deps, workspaceId);
    const prev = normalizeNetwork((await deps.readNetwork(workspaceId)) ?? DEFAULT_NETWORK);
    const requested = validateNetwork(raw);
    const exemptChanged = SUBJECTS.some((s) => JSON.stringify(prev[s].tlsExempt.map((e) => e.pattern)) !== JSON.stringify(requested[s].tlsExempt.map((e) => e.pattern)));
    const login = exemptChanged ? ((await deps.login?.().catch(() => null)) ?? null) : null;
    const { network, changes } = stampTlsExempt(prev, requested, login, deps.now?.() ?? Date.now());
    await deps.writeNetwork(workspaceId, network);
    for (const c of changes) deps.audit?.(tlsAuditRow({ workspaceId, ...c }));
    try {
      await deps.apply(workspaceId, network);
    } catch (e) {
      deps.onApplyError?.(workspaceId, e);
    }
    deps.broadcast({ workspaceId, network });
    return network;
  });
}
