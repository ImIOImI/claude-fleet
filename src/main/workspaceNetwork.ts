// Per-workspace Docker network `fleet-<id>` (D224/D225). Electron-free; the
// dockerode surface is injected so the logic is unit-testable.

export const OWNER_LABEL = 'claude-fleet.owner';
const MANAGED_LABEL = 'com.claude-fleet.managed';
const DEFAULT_BRIDGE = 'bridge';

export function workspaceNetworkName(id: string): string {
  return `fleet-${id}`;
}

/** /24s for fleet networks come from here, not Docker's default pools (about 31 bridge networks). Internal; no setting. */
export const FLEET_SUBNET_POOL = '172.29.0.0/16';
const SUBNET_PREFIX = 24;
const OVERLAP_RETRIES = 5;

type Range = { start: number; end: number };

function parseCidr(cidr: string): Range | null {
  const m = cidr.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/);
  if (!m) return null;
  const octets = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (octets.some((o) => o > 255) || bits > 32) return null;
  const ip = octets.reduce((a, o) => a * 256 + o, 0);
  const size = 2 ** (32 - bits);
  const start = Math.floor(ip / size) * size;
  return { start, end: start + size - 1 };
}

function formatIp(n: number): string {
  return [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
}

/** First /24 in `pool` that overlaps none of `used` (IPv6 and unparsable entries ignored); null when full. */
export function pickSubnet(used: readonly string[], pool = FLEET_SUBNET_POOL): string | null {
  const p = parseCidr(pool);
  if (!p) return null;
  const taken = used.map(parseCidr).filter((r): r is Range => r !== null);
  const size = 2 ** (32 - SUBNET_PREFIX);
  for (let start = p.start; start + size - 1 <= p.end; start += size) {
    const end = start + size - 1;
    if (!taken.some((t) => t.start <= end && start <= t.end)) return `${formatIp(start)}/${SUBNET_PREFIX}`;
  }
  return null;
}

/** Every IPAM subnet configured on existing networks. */
export function usedSubnets(networks: readonly NetworkSummary[]): string[] {
  return networks.flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet).filter((s): s is string => typeof s === 'string'));
}

/** The daemon's "Pool overlaps with other one on this address space" refusal. */
export function isPoolOverlap(e: unknown): boolean {
  const err = e as { statusCode?: number; message?: unknown; json?: { message?: unknown } };
  const text = `${String(err?.json?.message ?? '')} ${String(err?.message ?? '')}`;
  return err?.statusCode !== 409 && /overlap/i.test(text);
}

export function networkCreateSpec(id: string, subnet?: string) {
  return {
    Name: workspaceNetworkName(id),
    Driver: 'bridge',
    CheckDuplicate: true,
    Labels: { [OWNER_LABEL]: id, [MANAGED_LABEL]: 'true' },
    ...(subnet ? { IPAM: { Driver: 'default', Config: [{ Subnet: subnet }] } } : {})
  };
}

/**
 * Runs `create` with a fresh subnet from the fleet pool, retrying the next free one when the daemon
 * reports an overlap (another network took it meanwhile). A full pool falls back to Docker's choice.
 */
export async function createWithFleetSubnet<T>(
  list: () => Promise<readonly NetworkSummary[]>,
  create: (subnet: string | undefined) => Promise<T>
): Promise<T> {
  const tried: string[] = [];
  for (let i = 0; i <= OVERLAP_RETRIES; i++) {
    const subnet = pickSubnet([...usedSubnets(await list()), ...tried]);
    if (!subnet) return create(undefined);
    try {
      return await create(subnet);
    } catch (e) {
      if (!isPoolOverlap(e) || i === OVERLAP_RETRIES) throw e;
      tried.push(subnet);
    }
  }
  throw new Error('unreachable');
}

/** Whether a container is attached to Docker's default bridge. Unknown ⇒ false. */
export function onDefaultBridge(c: { networks?: Record<string, unknown> | null; networkMode?: string }): boolean {
  if (c.networks && Object.keys(c.networks).length > 0) return DEFAULT_BRIDGE in c.networks;
  return c.networkMode === DEFAULT_BRIDGE || c.networkMode === 'default';
}

type DockerErr = { statusCode?: number };
const status = (e: unknown) => (e as DockerErr).statusCode;

export interface NetworkSummary {
  IPAM?: { Config?: { Subnet?: string }[] | null } | null;
}

export interface NetworkDocker {
  listNetworks(): Promise<NetworkSummary[]>;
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
    await createWithFleetSubnet(() => d.listNetworks(), (subnet) => d.createNetwork(networkCreateSpec(id, subnet)));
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
