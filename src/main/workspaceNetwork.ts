// Per-workspace Docker network `fleet-<id>` (D224/D225). Electron-free; the
// dockerode surface is injected so the logic is unit-testable.

export const OWNER_LABEL = 'claude-fleet.owner';
const MANAGED_LABEL = 'com.claude-fleet.managed';
const DEFAULT_BRIDGE = 'bridge';

export function workspaceNetworkName(id: string): string {
  return `fleet-${id}`;
}

export function networkCreateSpec(id: string) {
  return {
    Name: workspaceNetworkName(id),
    Driver: 'bridge',
    CheckDuplicate: true,
    Labels: { [OWNER_LABEL]: id, [MANAGED_LABEL]: 'true' }
  };
}

/** Whether a container is attached to Docker's default bridge. Unknown ⇒ false. */
export function onDefaultBridge(c: { networks?: Record<string, unknown> | null; networkMode?: string }): boolean {
  if (c.networks && Object.keys(c.networks).length > 0) return DEFAULT_BRIDGE in c.networks;
  return c.networkMode === DEFAULT_BRIDGE || c.networkMode === 'default';
}

type DockerErr = { statusCode?: number };
const status = (e: unknown) => (e as DockerErr).statusCode;

export interface NetworkDocker {
  inspectNetwork(name: string): Promise<{ Labels?: Record<string, string> | null; Containers?: Record<string, unknown> | null }>;
  createNetwork(spec: ReturnType<typeof networkCreateSpec>): Promise<unknown>;
  connectNetwork(name: string, containerId: string): Promise<unknown>;
  removeNetwork(name: string): Promise<unknown>;
}

async function inspectOrNull(d: NetworkDocker, name: string) {
  try {
    return await d.inspectNetwork(name);
  } catch (e) {
    if (status(e) === 404) return null;
    throw e;
  }
}

function assertOwned(id: string, labels: Record<string, string> | null | undefined): void {
  if (labels?.[OWNER_LABEL] !== id) {
    throw new Error(`network ${workspaceNetworkName(id)} exists but is not owned by workspace ${id}`);
  }
}

/** Create `fleet-<id>` unless it exists; an existing one must carry this workspace's owner label. */
export async function ensureWorkspaceNetwork(d: NetworkDocker, id: string): Promise<string> {
  const name = workspaceNetworkName(id);
  const existing = await inspectOrNull(d, name);
  if (existing) {
    assertOwned(id, existing.Labels);
    return name;
  }
  try {
    await d.createNetwork(networkCreateSpec(id));
  } catch (e) {
    if (status(e) !== 409) throw e;
    const raced = await inspectOrNull(d, name);
    assertOwned(id, raced?.Labels);
  }
  return name;
}

/** Live-attach a container to its workspace network; no-op when already attached. */
export async function connectWorkspaceNetwork(
  d: NetworkDocker,
  id: string,
  container: { id: string; networks?: Record<string, unknown> | null }
): Promise<boolean> {
  const name = await ensureWorkspaceNetwork(d, id);
  if (container.networks && name in container.networks) return false;
  try {
    await d.connectNetwork(name, container.id);
  } catch (e) {
    // 403: already attached (daemon reports "endpoint with name … already exists").
    if (status(e) !== 403) throw e;
    return false;
  }
  return true;
}

/** Remove `fleet-<id>` if this workspace owns it. Missing ⇒ no-op. */
export async function removeWorkspaceNetwork(d: NetworkDocker, id: string): Promise<void> {
  const name = workspaceNetworkName(id);
  const existing = await inspectOrNull(d, name);
  if (!existing || existing.Labels?.[OWNER_LABEL] !== id) return;
  try {
    await d.removeNetwork(name);
  } catch (e) {
    if (status(e) !== 404) throw e;
  }
}
