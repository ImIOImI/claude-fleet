// The single `cf-gateway` container (D246): ensure image, create, recreate on
// image change. The dockerode surface is injected.

import {
  BROKER_SNI_PORT,
  CONTAINER_CONTROL_DIR,
  CONTAINER_CONTROL_SOCKET,
  CONTAINER_TLS_DIR,
  CONTROL_CONTAINER_PORT,
  CONTROL_HOST_PORT,
  EGRESS_NETWORK,
  GATEWAY_CONTAINER,
  GATEWAY_IMAGE_LABEL,
  MANAGED_LABEL,
  ROLE_LABEL
} from './constants.js';
import { ensureGatewayNetwork, type GatewayNetworkDocker } from './networks.js';

export interface GatewayContainerInfo {
  Id: string;
  Image: string;
  State?: { Running?: boolean; Status?: string } | null;
  Config?: { Labels?: Record<string, string> | null } | null;
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string; Aliases?: string[] | null }> | null } | null;
}

export interface GatewayDocker extends GatewayNetworkDocker {
  inspectContainer(name: string): Promise<GatewayContainerInfo | null>;
  /** Local image id for `ref`, or undefined when absent. */
  localImageId(ref: string): Promise<string | undefined>;
  /** Pulls `ref`; rejects on any failure, including in-stream errors. */
  pull(ref: string): Promise<void>;
  createContainer(spec: GatewayContainerSpec): Promise<{ id: string }>;
  startContainer(id: string): Promise<void>;
  removeContainer(id: string): Promise<void>;
}

export interface GatewaySpecInput {
  image: string;
  windows: boolean;
  linux: boolean;
  uid: number;
  gid: number;
  /** Host dirs: `run` (Unix control socket, Linux/macOS) and `tls` (certs; link files on every platform). */
  runDir: string;
  tlsDir: string;
}

export type GatewayContainerSpec = ReturnType<typeof gatewayContainerSpec>;

export function gatewayContainerSpec(i: GatewaySpecInput) {
  const control = i.windows ? `tls:0.0.0.0:${CONTROL_CONTAINER_PORT}` : `unix:${CONTAINER_CONTROL_SOCKET}`;
  const ports = i.windows
    ? {
        [`${CONTROL_CONTAINER_PORT}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(CONTROL_HOST_PORT) }],
        [`${BROKER_SNI_PORT}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(BROKER_SNI_PORT) }]
      }
    : undefined;
  return {
    name: GATEWAY_CONTAINER,
    Image: i.image,
    User: `${i.uid}:${i.gid}`,
    Env: [`GATEKEEPER_CONTROL=${control}`],
    Labels: { [ROLE_LABEL]: 'gateway', [MANAGED_LABEL]: 'true', [GATEWAY_IMAGE_LABEL]: i.image },
    ExposedPorts: ports ? Object.fromEntries(Object.keys(ports).map((k) => [k, {}])) : undefined,
    HostConfig: {
      Binds: i.windows
        ? [`${i.tlsDir}:${CONTAINER_TLS_DIR}:ro`]
        : [`${i.runDir}:${CONTAINER_CONTROL_DIR}:rw`, `${i.tlsDir}:${CONTAINER_TLS_DIR}:ro`],
      NetworkMode: EGRESS_NETWORK,
      ReadonlyRootfs: true,
      Tmpfs: { '/var/lib/gatekeeper': 'rw,size=64m', '/tmp': 'rw,size=64m' },
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      RestartPolicy: { Name: 'unless-stopped' },
      ...(ports ? { PortBindings: ports } : {}),
      // Docker Desktop resolves this itself; plain Linux Docker needs it mapped for host-side model endpoints.
      ...(i.linux ? { ExtraHosts: ['host.docker.internal:host-gateway'] } : {})
    },
    NetworkingConfig: { EndpointsConfig: { [EGRESS_NETWORK]: {} } }
  };
}

export type ProgressFn = (message: string) => void;

/** Pull, falling back to a cached copy only when one exists. */
export async function ensureGatewayImage(d: GatewayDocker, ref: string, onProgress: ProgressFn, onPullError: (e: unknown, cached: boolean) => void): Promise<string> {
  const before = await d.localImageId(ref);
  onProgress(before ? `Checking ${ref} for updates…` : `Pulling ${ref}…`);
  try {
    await d.pull(ref);
  } catch (e) {
    onPullError(e, !!before);
    if (!before) throw e;
  }
  const id = await d.localImageId(ref);
  if (!id) throw new Error(`gateway image ${ref} is not available after pull`);
  return id;
}

export interface EnsureGatewayResult {
  id: string;
  name: string;
  /** True when a new container was created (fresh or replacing one); every network must be re-attached. */
  created: boolean;
}

/** Whether an existing gateway container must be replaced. */
export function needsRecreate(info: GatewayContainerInfo, imageRef: string, imageId: string): boolean {
  return info.Config?.Labels?.[GATEWAY_IMAGE_LABEL] !== imageRef || info.Image !== imageId;
}

export async function ensureGatewayContainer(
  d: GatewayDocker,
  spec: GatewaySpecInput,
  imageId: string
): Promise<EnsureGatewayResult> {
  await ensureGatewayNetwork(d, 'egress', null);
  let info = await d.inspectContainer(GATEWAY_CONTAINER);
  if (info && info.Config?.Labels?.[ROLE_LABEL] !== 'gateway') {
    throw new Error(`a container named ${GATEWAY_CONTAINER} exists but isn't the claude-fleet gateway`);
  }
  if (info && needsRecreate(info, spec.image, imageId)) {
    await d.removeContainer(info.Id);
    info = null;
  }
  if (!info) {
    const c = await d.createContainer(gatewayContainerSpec(spec));
    await d.startContainer(c.id);
    return { id: c.id, name: GATEWAY_CONTAINER, created: true };
  }
  if (!info.State?.Running) await d.startContainer(info.Id);
  return { id: info.Id, name: GATEWAY_CONTAINER, created: false };
}
