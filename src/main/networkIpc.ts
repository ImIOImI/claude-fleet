// network:get / network:set (D251/D258): a container workspace's network
// policy and mode, applied live through the gateway; `network:changed` pushes.

import { DEFAULT_NETWORK, normalizeNetwork, validateNetwork, type WorkspaceNetwork } from '../preload/networkPolicy.js';
import type { IpcHandleLike } from './vaultIpc.js';
import { assertRendererWorkspaceId } from './vaultScopes.js';

export const NETWORK_CHANNELS = ['network:get', 'network:set'] as const;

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
}

async function containerOnly(deps: NetworkIpcDeps, id: string): Promise<void> {
  const kind = await deps.readKind(id);
  if (kind === null) throw new Error(`no workspace ${id}`);
  if (kind !== 'container') throw new Error('Network policy applies to container workspaces only.');
}

export function registerNetworkIpc(ipc: IpcHandleLike, deps: NetworkIpcDeps): void {
  ipc.handle('network:get', async (_e, workspaceId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    await containerOnly(deps, workspaceId);
    return normalizeNetwork((await deps.readNetwork(workspaceId)) ?? DEFAULT_NETWORK);
  });
  ipc.handle('network:set', async (_e, workspaceId: unknown, raw: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    await containerOnly(deps, workspaceId);
    const network = validateNetwork(raw);
    await deps.writeNetwork(workspaceId, network);
    try {
      await deps.apply(workspaceId, network);
    } catch (e) {
      deps.onApplyError?.(workspaceId, e);
    }
    deps.broadcast({ workspaceId, network });
    return network;
  });
}
