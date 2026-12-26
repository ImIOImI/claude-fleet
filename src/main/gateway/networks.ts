// Gateway networks (D246, D248): `fleet-egress` (bridge, the gateway's only
// route out), `ws-<id>` (internal, the workspace container's only network) and
// `back-<id>` (internal, the workspace's launched containers). The dockerode
// surface is injected.

import { createWithFleetSubnet, type NetworkSummary } from '../workspaceNetwork.js';
import {
  EGRESS_NETWORK,
  GATEWAY_ALIAS,
  MANAGED_LABEL,
  NETWORK_OF_LABEL,
  ROLE_LABEL,
  backNetworkName,
  wsNetworkName
} from './constants.js';

export type GatewayNetworkRole = 'ws' | 'back' | 'egress';

export interface GatewayNetworkSpec {
  Name: string;
  Driver: 'bridge';
  CheckDuplicate: true;
  Internal: boolean;
  Labels: Record<string, string>;
  IPAM?: { Driver: 'default'; Config: { Subnet: string }[] };
}

export interface InspectedNetwork {
  Id?: string;
  Labels?: Record<string, string> | null;
  Internal?: boolean;
  Containers?: Record<string, { Name?: string; IPv4Address?: string }> | null;
}

export interface GatewayNetworkDocker {
  listNetworks(): Promise<NetworkSummary[]>;
  inspectNetwork(name: string): Promise<InspectedNetwork>;
  createNetwork(spec: GatewayNetworkSpec): Promise<unknown>;
  /** `ipv4` pins the address (fleet-pool networks have a configured subnet). */
  connectNetwork(name: string, containerId: string, opts?: { aliases?: string[]; ipv4?: string }): Promise<unknown>;
  disconnectNetwork(name: string, containerId: string): Promise<unknown>;
  removeNetwork(name: string): Promise<unknown>;
}

const status = (e: unknown) => (e as { statusCode?: number })?.statusCode;

export function gatewayNetworkSpec(role: GatewayNetworkRole, id: string | null, subnet?: string): GatewayNetworkSpec {
  const name = role === 'egress' ? EGRESS_NETWORK : role === 'ws' ? wsNetworkName(id!) : backNetworkName(id!);
  return {
    Name: name,
    Driver: 'bridge',
    CheckDuplicate: true,
    Internal: role !== 'egress',
    Labels: { [ROLE_LABEL]: role, [MANAGED_LABEL]: 'true', ...(id ? { [NETWORK_OF_LABEL]: id } : {}) },
    ...(subnet ? { IPAM: { Driver: 'default', Config: [{ Subnet: subnet }] } } : {})
  };
}

async function inspectOrNull(d: GatewayNetworkDocker, name: string): Promise<InspectedNetwork | null> {
  try {
    return await d.inspectNetwork(name);
  } catch (e) {
    if (status(e) === 404) return null;
    throw e;
  }
}

function assertShape(spec: GatewayNetworkSpec, n: InspectedNetwork | null): void {
  const want = spec.Labels;
  if (!n || n.Labels?.[ROLE_LABEL] !== want[ROLE_LABEL] || n.Labels?.[NETWORK_OF_LABEL] !== want[NETWORK_OF_LABEL]) {
    throw new Error(`network ${spec.Name} exists but was not created by claude-fleet for this role`);
  }
  // An internal network that isn't internal would give the workspace a direct route out.
  if (spec.Internal && n.Internal !== true) throw new Error(`network ${spec.Name} exists but is not internal`);
}

/** Creates the network unless it exists; an existing one must have the expected labels and internal flag. */
export async function ensureGatewayNetwork(d: GatewayNetworkDocker, role: GatewayNetworkRole, id: string | null): Promise<string> {
  const spec = gatewayNetworkSpec(role, id);
  const existing = await inspectOrNull(d, spec.Name);
  if (existing) {
    assertShape(spec, existing);
    return spec.Name;
  }
  try {
    await createWithFleetSubnet(() => d.listNetworks(), (subnet) => d.createNetwork(gatewayNetworkSpec(role, id, subnet)));
  } catch (e) {
    if (status(e) !== 409) throw e;
    assertShape(spec, await inspectOrNull(d, spec.Name));
  }
  return spec.Name;
}

function ipOf(addr: string | undefined): string | null {
  const ip = addr?.split('/')[0];
  return ip ? ip : null;
}

/** A container's IPv4 on a network, from the network's inspect; null when not attached. */
export function containerIpOn(n: InspectedNetwork | null, containerId: string, containerName?: string): string | null {
  for (const [cid, c] of Object.entries(n?.Containers ?? {})) {
    if (cid === containerId || cid.startsWith(containerId) || (containerName && c.Name === containerName)) return ipOf(c.IPv4Address);
  }
  return null;
}

/** Attaches the gateway (alias `cf-gateway` on `ws-*` and `back-*`) and returns its IP there. Idempotent. */
export async function attachGateway(
  d: GatewayNetworkDocker,
  network: string,
  gatewayId: string,
  gatewayName: string,
  aliases: string[] = [GATEWAY_ALIAS]
): Promise<string | null> {
  let n = await d.inspectNetwork(network);
  let ip = containerIpOn(n, gatewayId, gatewayName);
  if (ip) return ip;
  try {
    await d.connectNetwork(network, gatewayId, { aliases });
  } catch (e) {
    // 403: already attached.
    if (status(e) !== 403) throw e;
  }
  n = await d.inspectNetwork(network);
  ip = containerIpOn(n, gatewayId, gatewayName);
  return ip;
}

/**
 * Aliases are fixed at connect time, so a new alias set means disconnect and
 * connect again. The old IP is requested back so gatekeeper's listener
 * address (and the workspace's cached `cf-gateway` answer) stay valid.
 */
export async function reconnectGatewayWithAliases(
  d: GatewayNetworkDocker,
  network: string,
  gatewayId: string,
  gatewayName: string,
  aliases: string[]
): Promise<string | null> {
  const before = containerIpOn(await d.inspectNetwork(network), gatewayId, gatewayName);
  if (before) {
    await d.disconnectNetwork(network, gatewayId).catch((e) => {
      if (status(e) !== 404) throw e;
    });
  }
  try {
    await d.connectNetwork(network, gatewayId, { aliases, ...(before ? { ipv4: before } : {}) });
  } catch (e) {
    if (!before || status(e) === 404) throw e;
    // The address was taken meanwhile or the subnet isn't user-configured.
    await d.connectNetwork(network, gatewayId, { aliases });
  }
  return containerIpOn(await d.inspectNetwork(network), gatewayId, gatewayName);
}

/** `ws-<id>` for the workspace, with the gateway attached. Returns the gateway's IP on it. */
export async function ensureWorkspaceGatewayNetwork(
  d: GatewayNetworkDocker,
  id: string,
  gateway: { id: string; name: string }
): Promise<{ network: string; gatewayIp: string | null }> {
  const network = await ensureGatewayNetwork(d, 'ws', id);
  return { network, gatewayIp: await attachGateway(d, network, gateway.id, gateway.name) };
}

/** `back-<id>`, created on first need, with the gateway attached. */
export async function ensureBackNetwork(
  d: GatewayNetworkDocker,
  id: string,
  gateway: { id: string; name: string }
): Promise<{ network: string; gatewayIp: string | null }> {
  const network = await ensureGatewayNetwork(d, 'back', id);
  return { network, gatewayIp: await attachGateway(d, network, gateway.id, gateway.name) };
}

/** Detaches the gateway, then removes `ws-<id>` and `back-<id>`. Missing ⇒ no-op. */
export async function removeWorkspaceGatewayNetworks(d: GatewayNetworkDocker, id: string, gatewayId: string | null): Promise<void> {
  for (const role of ['back', 'ws'] as const) {
    const spec = gatewayNetworkSpec(role, id);
    const n = await inspectOrNull(d, spec.Name);
    if (!n || n.Labels?.[NETWORK_OF_LABEL] !== id || n.Labels?.[ROLE_LABEL] !== role) continue;
    if (gatewayId) {
      await d.disconnectNetwork(spec.Name, gatewayId).catch((e) => {
        if (status(e) !== 404 && status(e) !== 403) throw e;
      });
    }
    await d.removeNetwork(spec.Name).catch((e) => {
      if (status(e) !== 404) throw e;
    });
  }
}

/** D258: connect or disconnect the workspace container to `fleet-egress`. Returns whether anything changed. */
export async function setDirectEgress(
  d: GatewayNetworkDocker,
  container: { id: string; networks?: Record<string, unknown> | null },
  direct: boolean
): Promise<boolean> {
  const attached = !!container.networks && EGRESS_NETWORK in container.networks;
  if (direct === attached) return false;
  if (direct) {
    await ensureGatewayNetwork(d, 'egress', null);
    try {
      await d.connectNetwork(EGRESS_NETWORK, container.id);
    } catch (e) {
      if (status(e) !== 403) throw e;
      return false;
    }
    return true;
  }
  try {
    await d.disconnectNetwork(EGRESS_NETWORK, container.id);
  } catch (e) {
    if (status(e) !== 404) throw e;
    return false;
  }
  return true;
}

/** Whether a container sits behind the gateway: on its `ws-<id>`. */
export function isBehindGateway(id: string, networks: Record<string, unknown> | null | undefined): boolean {
  return !!networks && wsNetworkName(id) in networks;
}
