// Deny-by-default policy for the per-workspace Docker API proxy (D220–D228).
// Pure apart from the injected `Resolver`, which answers ownership questions.

import { OWNER_LABEL, workspaceNetworkName } from '../workspaceNetwork.js';
import { EGRESS_NETWORK, GATEWAY_CONTAINER } from '../gateway/constants.js';
import { isReservedAlias } from '../gateway/services.js';
import { gatewayProxyEnv } from '../gateway/containerEnv.js';

export const MAX_OWNED_CONTAINERS = 32;
export const PORTS_WARNING =
  'claude-fleet does not publish ports; reach this container by name from the workspace (e.g. http://app:3000)';
const RUNNER_REPO_PREFIX = 'ghcr.io/imioimi/claude-fleet/';
const RESERVED_LABEL_PREFIXES = ['com.claude-fleet.', 'claude-fleet.'];

export interface PolicyCtx {
  workspaceId: string;
  /** Set when the workspace container is behind the network gateway (on `ws-<id>`, D248). */
  gateway?: { backNetwork: string };
}

export type Ownership = 'owned' | 'foreign' | 'missing';

export interface Resolver {
  container(ref: string): Promise<Ownership>;
  network(ref: string): Promise<Ownership>;
  volume(ref: string): Promise<Ownership>;
}

export type Refusal = { ok: false; status: number; message: string };
export type Decision<T> = ({ ok: true } & T) | Refusal;

export function refuse(status: number, what: string): Refusal {
  return { ok: false, status, message: `claude-fleet: ${what}` };
}

const deniedField = (field: string, why = 'is not allowed from a workspace') => refuse(400, `${field} ${why}`);

// ── routing ────────────────────────────────────────────────────────────────

export type Route =
  | { kind: 'ping' | 'version' | 'info' | 'events' | 'auth' }
  | { kind: 'imageList' }
  | { kind: 'imageRead'; name: string }
  | { kind: 'imagePull' }
  | { kind: 'imageBuild' }
  | { kind: 'imageTag'; name: string }
  | { kind: 'imagePush'; name: string }
  | { kind: 'imageRemove'; name: string }
  | { kind: 'buildkit' }
  | { kind: 'containerCreate' }
  | { kind: 'containerList' }
  | { kind: 'container'; id: string; action: string }
  | { kind: 'execCreate'; id: string }
  | { kind: 'exec'; id: string; action: string }
  | { kind: 'networkCreate' }
  | { kind: 'networkList' }
  | { kind: 'network'; id: string; action: 'inspect' | 'connect' | 'disconnect' | 'remove' }
  | { kind: 'volumeCreate' }
  | { kind: 'volumeList' }
  | { kind: 'volume'; name: string; action: 'inspect' | 'remove' }
  | { kind: 'denied'; endpoint: string };

const CONTAINER_POST = new Set(['start', 'stop', 'restart', 'kill', 'wait', 'rename', 'attach', 'resize']);
const CONTAINER_GET = new Set(['json', 'logs', 'top', 'stats', 'export']);

/** Strips an optional `/v1.NN` prefix. */
export function apiPath(rawPath: string): string {
  return rawPath.replace(/^\/v\d+\.\d+(?=\/)/, '').replace(/\/+$/, '') || '/';
}

function dec(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function routeRequest(method: string, rawPath: string): Route {
  const m = method.toUpperCase();
  const p = apiPath(rawPath);
  const denied: Route = { kind: 'denied', endpoint: `${m} ${p}` };
  let r: RegExpMatchArray | null;

  if (p === '/_ping' && (m === 'GET' || m === 'HEAD')) return { kind: 'ping' };
  if (p === '/version' && m === 'GET') return { kind: 'version' };
  if (p === '/info' && m === 'GET') return { kind: 'info' };
  if (p === '/events' && m === 'GET') return { kind: 'events' };
  if (p === '/auth' && m === 'POST') return { kind: 'auth' };
  if (p === '/session' || p === '/grpc') return { kind: 'buildkit' };
  if (p === '/build' && m === 'POST') return { kind: 'imageBuild' };

  if (p === '/images/json' && m === 'GET') return { kind: 'imageList' };
  if (p === '/images/create' && m === 'POST') return { kind: 'imagePull' };
  if ((r = p.match(/^\/images\/(.+)\/(json|history)$/)) && m === 'GET') return { kind: 'imageRead', name: dec(r[1]) };
  if ((r = p.match(/^\/images\/(.+)\/tag$/)) && m === 'POST') return { kind: 'imageTag', name: dec(r[1]) };
  if ((r = p.match(/^\/images\/(.+)\/push$/)) && m === 'POST') return { kind: 'imagePush', name: dec(r[1]) };
  if ((r = p.match(/^\/images\/(.+)$/)) && m === 'DELETE') return { kind: 'imageRemove', name: dec(r[1]) };

  if (p === '/containers/create' && m === 'POST') return { kind: 'containerCreate' };
  if (p === '/containers/json' && m === 'GET') return { kind: 'containerList' };
  if ((r = p.match(/^\/containers\/([^/]+)$/)) && m === 'DELETE') return { kind: 'container', id: dec(r[1]), action: 'remove' };
  if ((r = p.match(/^\/containers\/([^/]+)\/archive$/)) && (m === 'GET' || m === 'PUT' || m === 'HEAD')) {
    return { kind: 'container', id: dec(r[1]), action: 'archive' };
  }
  if ((r = p.match(/^\/containers\/([^/]+)\/exec$/)) && m === 'POST') return { kind: 'execCreate', id: dec(r[1]) };
  if ((r = p.match(/^\/containers\/([^/]+)\/([a-z]+)$/))) {
    const [, id, action] = r;
    if (m === 'POST' && CONTAINER_POST.has(action)) return { kind: 'container', id: dec(id), action };
    if (m === 'GET' && CONTAINER_GET.has(action)) return { kind: 'container', id: dec(id), action };
    return denied;
  }

  if ((r = p.match(/^\/exec\/([^/]+)\/(start|resize)$/)) && m === 'POST') return { kind: 'exec', id: dec(r[1]), action: r[2] };
  if ((r = p.match(/^\/exec\/([^/]+)\/json$/)) && m === 'GET') return { kind: 'exec', id: dec(r[1]), action: 'inspect' };

  if (p === '/networks/create' && m === 'POST') return { kind: 'networkCreate' };
  if (p === '/networks' && m === 'GET') return { kind: 'networkList' };
  if ((r = p.match(/^\/networks\/([^/]+)$/))) {
    if (m === 'GET') return { kind: 'network', id: dec(r[1]), action: 'inspect' };
    if (m === 'DELETE') return { kind: 'network', id: dec(r[1]), action: 'remove' };
    return denied;
  }
  if ((r = p.match(/^\/networks\/([^/]+)\/(connect|disconnect)$/)) && m === 'POST') {
    return { kind: 'network', id: dec(r[1]), action: r[2] as 'connect' | 'disconnect' };
  }

  if (p === '/volumes/create' && m === 'POST') return { kind: 'volumeCreate' };
  if (p === '/volumes' && m === 'GET') return { kind: 'volumeList' };
  if ((r = p.match(/^\/volumes\/([^/]+)$/))) {
    if (m === 'GET') return { kind: 'volume', name: dec(r[1]), action: 'inspect' };
    if (m === 'DELETE') return { kind: 'volume', name: dec(r[1]), action: 'remove' };
  }
  return denied;
}

export const BUILDKIT_REFUSED =
  "BuildKit builds aren't available from a workspace yet; DOCKER_BUILDKIT=0 is set so docker build uses the classic builder";

export function deniedEndpoint(endpoint: string): Refusal {
  return refuse(403, `${endpoint} is not available from a workspace`);
}

// ── helpers ────────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** null/undefined/''/false/0/[]/{} */
export function isEmpty(v: unknown): boolean {
  if (v === undefined || v === null || v === '' || v === false || v === 0) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (isObj(v)) return Object.keys(v).length === 0;
  return false;
}

function reservedLabel(labels: unknown): string | null {
  if (!isObj(labels)) return null;
  return Object.keys(labels).find((k) => RESERVED_LABEL_PREFIXES.some((p) => k.startsWith(p))) ?? null;
}

function withOwner(labels: unknown, ctx: PolicyCtx): Obj {
  return { ...(isObj(labels) ? labels : {}), [OWNER_LABEL]: ctx.workspaceId };
}

function unknownKey(body: Obj, known: ReadonlySet<string>): string | null {
  return Object.keys(body).find((k) => !known.has(k) && !isEmpty(body[k])) ?? null;
}

/** `container:<ref>` → ref. */
function containerRef(mode: unknown): string | null {
  return typeof mode === 'string' && mode.startsWith('container:') ? mode.slice('container:'.length) : null;
}

/** The gateway and the workspace's own container, by name, with a message naming why. */
export function protectedContainer(ref: string, ctx: PolicyCtx): Refusal | null {
  const r = ref.replace(/^\//, '');
  if (r === GATEWAY_CONTAINER) return refuse(403, `${GATEWAY_CONTAINER} is the network gateway; a workspace can't use it`);
  if (r === `cf-${ctx.workspaceId}`) return refuse(403, `cf-${ctx.workspaceId} is this workspace's own container; it can't be used through the proxy`);
  return null;
}

/** `ws-*`, `back-*` other than the workspace's own, and `fleet-egress`: nothing joins them from a workspace (D256). */
export function gatewayNetworkRefusal(name: string, ctx: PolicyCtx): Refusal | null {
  if (ctx.gateway && name === ctx.gateway.backNetwork) return null;
  if (name === EGRESS_NETWORK || name.startsWith('ws-') || name.startsWith('back-')) {
    return refuse(403, `${name} is a gateway network; nothing can join it from a workspace`);
  }
  return null;
}

function aliasRefusal(aliases: unknown, where: string): Refusal | null {
  if (isEmpty(aliases)) return null;
  if (!Array.isArray(aliases)) return deniedField(`${where} Aliases`);
  const bad = aliases.find((a) => typeof a !== 'string' || isReservedAlias(a));
  return bad === undefined ? null : refuse(400, `network alias ${String(bad)} is reserved for claude-fleet`);
}

export function isRunnerImageRef(ref: string): boolean {
  return ref.toLowerCase().startsWith(RUNNER_REPO_PREFIX) || /(^|\/)claude-fleet\//.test(repoOf(ref));
}

/** Canonical repository of an image ref (tag and digest dropped, Docker Hub names expanded, lowercased). */
export function repoOf(ref: string): string {
  let r = ref.trim().toLowerCase();
  const at = r.indexOf('@');
  if (at >= 0) r = r.slice(0, at);
  const colon = r.lastIndexOf(':');
  if (colon > r.lastIndexOf('/')) r = r.slice(0, colon);
  const first = r.split('/')[0];
  const hasRegistry = r.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost');
  if (hasRegistry) return r.startsWith('index.docker.io/') ? `docker.io/${r.slice('index.docker.io/'.length)}` : r;
  return r.includes('/') ? `docker.io/${r}` : `docker.io/library/${r}`;
}

/**
 * A name the workspace would write locally (build `t`, tag). Refused when its repository is
 * a claude-fleet image or one the app may run (`protectedRepos`: manifest images and the image
 * library, as `repoOf` values), because a later create or resume can fall back to the local copy.
 */
export function checkWriteTarget(ref: string, protectedRepos: ReadonlySet<string>): Refusal | null {
  if (isRunnerImageRef(ref)) return refuse(400, `${ref} is a claude-fleet runner image`);
  if (protectedRepos.has(repoOf(ref))) return refuse(400, `${ref} is an image a workspace runs from; pick another name`);
  return null;
}

// ── containers ─────────────────────────────────────────────────────────────

const CONFIG_KEYS = new Set([
  'Hostname', 'Domainname', 'User', 'AttachStdin', 'AttachStdout', 'AttachStderr', 'ExposedPorts', 'Tty',
  'OpenStdin', 'StdinOnce', 'Env', 'Cmd', 'Healthcheck', 'ArgsEscaped', 'Image', 'Volumes', 'WorkingDir',
  'Entrypoint', 'NetworkDisabled', 'MacAddress', 'OnBuild', 'Labels', 'StopSignal', 'StopTimeout', 'Shell',
  'HostConfig', 'NetworkingConfig', 'Platform'
]);

/** Always dropped from launched containers, so they can't craft packets (e.g. ARP spoofing on `back-<id>`). */
export const FORCED_CAP_DROP = ['NET_RAW'];

const capName = (c: string): string => c.toUpperCase().replace(/^CAP_/, '');

/** The client's CapDrop plus FORCED_CAP_DROP; never removes an entry, and `ALL` stays as sent. */
export function withForcedCapDrop(sent: unknown): string[] | null {
  if (isEmpty(sent)) return [...FORCED_CAP_DROP];
  if (!Array.isArray(sent) || sent.some((c) => typeof c !== 'string')) return null;
  const caps = sent as string[];
  const have = new Set(caps.map(capName));
  if (have.has('ALL')) return caps;
  return [...caps, ...FORCED_CAP_DROP.filter((c) => !have.has(c))];
}

/** HostConfig keys passed through unchecked. */
const HOSTCONFIG_FREE = new Set([
  'AutoRemove', 'RestartPolicy', 'ConsoleSize', 'Dns', 'DnsOptions', 'DnsSearch', 'ExtraHosts',
  'GroupAdd', 'ReadonlyRootfs', 'Tmpfs', 'ShmSize', 'CpuShares', 'Memory', 'NanoCpus', 'CpuPeriod', 'CpuQuota',
  'CpusetCpus', 'CpusetMems', 'BlkioWeight', 'MemoryReservation', 'MemorySwap', 'MemorySwappiness',
  'KernelMemory', 'KernelMemoryTCP', 'OomKillDisable', 'Init', 'PidsLimit', 'Ulimits', 'CpuCount', 'CpuPercent',
  'IOMaximumIOps', 'IOMaximumBandwidth', 'ContainerIDFile'
]);

/** HostConfig keys refused whenever set. */
const HOSTCONFIG_REFUSED = [
  'Privileged', 'CapAdd', 'Devices', 'DeviceRequests', 'DeviceCgroupRules', 'Sysctls', 'Runtime', 'CgroupParent',
  'UsernsMode', 'VolumeDriver', 'Annotations', 'Cgroup', 'Links', 'StorageOpt', 'BlkioWeightDevice',
  'BlkioDeviceReadBps', 'BlkioDeviceWriteBps', 'BlkioDeviceReadIOps', 'BlkioDeviceWriteIOps', 'CpuRealtimePeriod',
  'CpuRealtimeRuntime'
];

/** HostConfig keys checked below. */
const HOSTCONFIG_CHECKED = new Set([
  'CapDrop', 'Binds', 'Mounts', 'LogConfig', 'NetworkMode', 'PortBindings', 'PublishAllPorts', 'VolumesFrom', 'PidMode',
  'IpcMode', 'UTSMode', 'CgroupnsMode', 'SecurityOpt', 'OomScoreAdj', 'MaskedPaths', 'ReadonlyPaths', 'Isolation'
]);

const NAMESPACE_OK: Record<string, ReadonlySet<string>> = {
  PidMode: new Set(['']),
  IpcMode: new Set(['', 'private', 'shareable', 'none']),
  UTSMode: new Set(['']),
  CgroupnsMode: new Set(['', 'private'])
};

const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]+$/;
const LOG_DRIVERS = new Set(['', 'json-file', 'local']);
const MOUNT_KEYS = new Set(['Type', 'Source', 'Target', 'ReadOnly', 'Consistency', 'VolumeOptions', 'TmpfsOptions']);

export interface CreatePlan {
  body: Obj;
  warnings: string[];
  /** Owned networks the new container joins; the workspace container is connected to each. */
  networks: string[];
  /** Named volumes that don't exist yet; created owned before the container. */
  createVolumes: string[];
  /** Behind the gateway: connect the new container to `back-<id>` after create (it's on another network). */
  joinBack: boolean;
}

/** `name` query param on container create. */
export function checkContainerName(name: string | null): Refusal | null {
  if (name && /^\/?cf-/.test(name)) return refuse(400, `container name ${name} is reserved`);
  return null;
}

async function checkVolumeSource(
  name: string,
  where: string,
  resolver: Resolver,
  createVolumes: string[]
): Promise<Refusal | null> {
  const o = await resolver.volume(name);
  if (o === 'foreign') return refuse(400, `${where} volume ${name} belongs to something else`);
  if (o === 'missing' && !createVolumes.includes(name)) createVolumes.push(name);
  return null;
}

export async function checkContainerCreate(raw: unknown, ctx: PolicyCtx, resolver: Resolver): Promise<Decision<CreatePlan>> {
  if (!isObj(raw)) return refuse(400, 'container create body must be a JSON object');
  const extra = unknownKey(raw, CONFIG_KEYS);
  if (extra) return deniedField(extra, 'is not a field claude-fleet allows');
  const label = reservedLabel(raw.Labels);
  if (label) return deniedField(`label ${label}`);
  if (typeof raw.Hostname === 'string' && isReservedAlias(raw.Hostname)) return refuse(400, `Hostname ${raw.Hostname} is reserved for claude-fleet`);

  const host: Obj = isObj(raw.HostConfig) ? { ...raw.HostConfig } : {};
  for (const k of HOSTCONFIG_REFUSED) if (!isEmpty(host[k])) return deniedField(`HostConfig.${k}`);
  const unknown = Object.keys(host).find(
    (k) => !HOSTCONFIG_FREE.has(k) && !HOSTCONFIG_CHECKED.has(k) && !HOSTCONFIG_REFUSED.includes(k) && !isEmpty(host[k])
  );
  if (unknown) return deniedField(`HostConfig.${unknown}`, 'is not a field claude-fleet allows');

  for (const k of ['MaskedPaths', 'ReadonlyPaths']) {
    if (host[k] !== undefined && host[k] !== null) return deniedField(`HostConfig.${k}`);
  }
  if (!isEmpty(host.Isolation) && host.Isolation !== 'default') return deniedField('HostConfig.Isolation');
  if (typeof host.OomScoreAdj === 'number' && host.OomScoreAdj < 0) return deniedField('HostConfig.OomScoreAdj', 'below 0 is not allowed');
  const capDrop = withForcedCapDrop(host.CapDrop);
  if (!capDrop) return deniedField('HostConfig.CapDrop', 'must be a list of capability names');
  host.CapDrop = capDrop;

  if (!isEmpty(host.SecurityOpt)) {
    if (!Array.isArray(host.SecurityOpt)) return deniedField('HostConfig.SecurityOpt');
    const bad = host.SecurityOpt.find((o) => o !== 'no-new-privileges' && o !== 'no-new-privileges:true' && o !== 'no-new-privileges=true');
    if (bad !== undefined) return deniedField(`HostConfig.SecurityOpt ${String(bad)}`);
  }

  if (isObj(host.LogConfig)) {
    const t = host.LogConfig.Type ?? '';
    if (typeof t !== 'string' || !LOG_DRIVERS.has(t)) return deniedField(`HostConfig.LogConfig.Type ${String(t)}`);
  } else if (!isEmpty(host.LogConfig)) {
    return deniedField('HostConfig.LogConfig');
  }

  const foreignContainer = async (field: string, ref: string): Promise<Refusal | null> => {
    const p = protectedContainer(ref, ctx);
    if (p) return refuse(400, `${field} container:${ref} is not allowed: ${p.message.slice('claude-fleet: '.length)}`);
    return (await resolver.container(ref)) === 'owned' ? null : deniedField(`${field} container:${ref}`, 'must name a container this workspace owns');
  };

  for (const k of ['PidMode', 'IpcMode', 'UTSMode', 'CgroupnsMode'] as const) {
    const v = host[k] ?? '';
    if (typeof v !== 'string') return deniedField(`HostConfig.${k}`);
    const ref = containerRef(v);
    if (ref !== null && k !== 'CgroupnsMode') {
      const r = await foreignContainer(`HostConfig.${k}`, ref);
      if (r) return r;
    } else if (!NAMESPACE_OK[k].has(v)) {
      return deniedField(`HostConfig.${k} ${v}`);
    }
  }

  if (!isEmpty(host.VolumesFrom)) {
    if (!Array.isArray(host.VolumesFrom)) return deniedField('HostConfig.VolumesFrom');
    for (const v of host.VolumesFrom) {
      const ref = String(v).split(':')[0];
      if ((await resolver.container(ref)) !== 'owned') return deniedField(`HostConfig.VolumesFrom ${ref}`, 'must name a container this workspace owns');
    }
  }

  const createVolumes: string[] = [];
  if (!isEmpty(host.Binds)) {
    if (!Array.isArray(host.Binds)) return deniedField('HostConfig.Binds');
    for (const b of host.Binds) {
      const src = String(b).split(':')[0];
      if (!VOLUME_NAME.test(src)) {
        return deniedField(`bind mount ${String(b)}`, 'is not allowed; images COPY their source');
      }
      const r = await checkVolumeSource(src, 'HostConfig.Binds', resolver, createVolumes);
      if (r) return r;
    }
  }

  if (!isEmpty(host.Mounts)) {
    if (!Array.isArray(host.Mounts)) return deniedField('HostConfig.Mounts');
    for (const mnt of host.Mounts) {
      if (!isObj(mnt)) return deniedField('HostConfig.Mounts');
      const extraKey = unknownKey(mnt, MOUNT_KEYS);
      if (extraKey) return deniedField(`HostConfig.Mounts ${extraKey}`);
      if (mnt.Type === 'tmpfs') continue;
      if (mnt.Type !== 'volume') return deniedField(`HostConfig.Mounts type ${String(mnt.Type)}`, 'is not allowed; images COPY their source');
      const vo = isObj(mnt.VolumeOptions) ? mnt.VolumeOptions : {};
      if (!isEmpty(vo.DriverConfig)) return deniedField('HostConfig.Mounts VolumeOptions.DriverConfig');
      if (typeof mnt.Source === 'string' && mnt.Source !== '') {
        const r = await checkVolumeSource(mnt.Source, 'HostConfig.Mounts', resolver, createVolumes);
        if (r) return r;
      }
    }
  }

  const ownNet = ctx.gateway ? ctx.gateway.backNetwork : workspaceNetworkName(ctx.workspaceId);
  const mode = host.NetworkMode ?? '';
  if (typeof mode !== 'string') return deniedField('HostConfig.NetworkMode');
  const networks: string[] = [];
  const shared = containerRef(mode) !== null || mode === 'none';
  if (mode === '' || mode === 'default') {
    host.NetworkMode = ownNet;
    networks.push(ownNet);
  } else if (mode === 'host' || mode === 'bridge') {
    return deniedField(`HostConfig.NetworkMode ${mode}`);
  } else if (mode !== 'none') {
    const ref = containerRef(mode);
    if (ref !== null) {
      const r = await foreignContainer('HostConfig.NetworkMode', ref);
      if (r) return r;
    } else if (mode === ownNet) {
      networks.push(mode);
    } else {
      const g = gatewayNetworkRefusal(mode, ctx);
      if (g) return g;
      if ((await resolver.network(mode)) !== 'owned') return deniedField(`HostConfig.NetworkMode ${mode}`, 'must name a network this workspace owns');
      networks.push(mode);
    }
  }

  const netCfg = raw.NetworkingConfig;
  if (!isEmpty(netCfg)) {
    if (!isObj(netCfg)) return deniedField('NetworkingConfig');
    const eps = netCfg.EndpointsConfig;
    if (!isEmpty(eps)) {
      if (!isObj(eps)) return deniedField('NetworkingConfig.EndpointsConfig');
      // The CLI sends its `default` endpoint alongside NetworkMode `default`; it follows the rewrite above.
      if ((mode === '' || mode === 'default') && 'default' in eps && !(ownNet in eps)) {
        eps[ownNet] = eps.default;
        delete eps.default;
      }
      for (const [name, ep] of Object.entries(eps)) {
        if (isObj(ep) && (!isEmpty(ep.Links) || !isEmpty(ep.DriverOpts))) return deniedField(`NetworkingConfig.EndpointsConfig.${name} Links/DriverOpts`);
        if (isObj(ep)) {
          const a = aliasRefusal(ep.Aliases, `NetworkingConfig.EndpointsConfig.${name}`);
          if (a) return a;
        }
        if (name === ownNet || networks.includes(name)) {
          if (!networks.includes(name)) networks.push(name);
          continue;
        }
        const g = gatewayNetworkRefusal(name, ctx);
        if (g) return g;
        if ((await resolver.network(name)) !== 'owned') return deniedField(`network ${name}`, 'must be a network this workspace owns');
        networks.push(name);
      }
    }
  }

  const warnings: string[] = [];
  if (!isEmpty(host.PortBindings) || host.PublishAllPorts === true) warnings.push(PORTS_WARNING);
  delete host.PortBindings;
  delete host.PublishAllPorts;

  return {
    ok: true,
    body: { ...raw, Labels: withOwner(raw.Labels, ctx), HostConfig: host },
    warnings,
    networks,
    createVolumes,
    joinBack: !!ctx.gateway && !shared && !networks.includes(ctx.gateway.backNetwork)
  };
}

// ── exec ───────────────────────────────────────────────────────────────────

const EXEC_KEYS = new Set([
  'AttachStdin', 'AttachStdout', 'AttachStderr', 'ConsoleSize', 'DetachKeys', 'Tty', 'Env', 'Cmd', 'Privileged',
  'User', 'WorkingDir'
]);

export function checkExecCreate(raw: unknown): Refusal | null {
  if (!isObj(raw)) return refuse(400, 'exec create body must be a JSON object');
  if (raw.Privileged === true) return deniedField('Privileged exec');
  const extra = unknownKey(raw, EXEC_KEYS);
  return extra ? deniedField(extra, 'is not a field claude-fleet allows') : null;
}

// ── networks ───────────────────────────────────────────────────────────────

const NETWORK_KEYS = new Set(['Name', 'CheckDuplicate', 'Driver', 'Internal', 'Attachable', 'EnableIPv4', 'EnableIPv6', 'Labels', 'IPAM', 'Options', 'Scope']);

export function checkNetworkCreate(raw: unknown, ctx: PolicyCtx): Decision<{ body: Obj }> {
  if (!isObj(raw)) return refuse(400, 'network create body must be a JSON object');
  const extra = unknownKey(raw, NETWORK_KEYS);
  if (extra) return deniedField(`network ${extra}`);
  if (typeof raw.Name !== 'string' || raw.Name === '') return refuse(400, 'network Name is required');
  if (/^(fleet|ws|back)-/.test(raw.Name)) return refuse(400, `network name ${raw.Name} is reserved`);
  if (!isEmpty(raw.Driver) && raw.Driver !== 'bridge') return deniedField(`network driver ${String(raw.Driver)}`, 'is not allowed; use bridge');
  if (!isEmpty(raw.Scope) && raw.Scope !== 'local') return deniedField(`network Scope ${String(raw.Scope)}`);
  if (!isEmpty(raw.Options)) return deniedField('network Options');
  if (!isEmpty(raw.IPAM)) {
    const ipam = raw.IPAM;
    if (!isObj(ipam)) return deniedField('network IPAM');
    const customDriver = !isEmpty(ipam.Driver) && ipam.Driver !== 'default';
    if (customDriver || !isEmpty(ipam.Config) || !isEmpty(ipam.Options)) return deniedField('custom network IPAM');
  }
  const label = reservedLabel(raw.Labels);
  if (label) return deniedField(`label ${label}`);
  // Behind the gateway an owned network has no route out; the gateway reaches its containers over `back-<id>` (D248).
  return { ok: true, body: { ...raw, Driver: 'bridge', ...(ctx.gateway ? { Internal: true } : {}), Labels: withOwner(raw.Labels, ctx) } };
}

export function connectTarget(raw: unknown): Decision<{ container: string }> {
  if (!isObj(raw) || typeof raw.Container !== 'string' || raw.Container === '') return refuse(400, 'Container is required');
  const ep = raw.EndpointConfig;
  if (isObj(ep) && (!isEmpty(ep.Links) || !isEmpty(ep.DriverOpts))) return deniedField('EndpointConfig Links/DriverOpts');
  if (isObj(ep)) {
    const a = aliasRefusal(ep.Aliases, 'EndpointConfig');
    if (a) return a;
  }
  return { ok: true, container: raw.Container };
}

// ── volumes ────────────────────────────────────────────────────────────────

const VOLUME_KEYS = new Set(['Name', 'Driver', 'DriverOpts', 'Labels']);

export function checkVolumeCreate(raw: unknown, ctx: PolicyCtx): Decision<{ body: Obj }> {
  if (!isObj(raw)) return refuse(400, 'volume create body must be a JSON object');
  const extra = unknownKey(raw, VOLUME_KEYS);
  if (extra) return deniedField(`volume ${extra}`);
  if (!isEmpty(raw.Driver) && raw.Driver !== 'local') return deniedField(`volume driver ${String(raw.Driver)}`, 'is not allowed; use local');
  if (!isEmpty(raw.DriverOpts)) return deniedField('volume DriverOpts');
  const label = reservedLabel(raw.Labels);
  if (label) return deniedField(`label ${label}`);
  return { ok: true, body: { ...raw, Driver: 'local', Labels: withOwner(raw.Labels, ctx) } };
}

// ── images / build ─────────────────────────────────────────────────────────

const BUILD_NETWORK_OK = new Set(['', 'default', 'bridge', 'none']);
const PROXY_BUILD_ARGS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'];

export interface BuildPlan {
  tags: string[];
  query: URLSearchParams;
  /** RUN steps use Docker's default bridge (a workspace container not yet behind the gateway). */
  bridge: boolean;
}

/**
 * Classic `/build` query. Behind the gateway, RUN steps run on `back-<id>` (D248) with the gateway
 * proxy as predefined proxy build args, which Docker leaves out of image history unless the
 * Dockerfile declares them with `ARG`. A build arg the client sets, in either case, is left alone.
 * `peers` go into `NO_PROXY`.
 */
export function checkBuildQuery(q: URLSearchParams, ctx: PolicyCtx, peers: readonly string[] = []): Decision<BuildPlan> {
  const net = q.get('networkmode') ?? '';
  if (!BUILD_NETWORK_OK.has(net)) return deniedField(`build networkmode ${net}`);
  if (q.get('remote')) return deniedField('build remote', 'is not allowed; send the context from the workspace');
  if (q.get('cgroupparent')) return deniedField('build cgroupparent');
  if (q.get('isolation') && q.get('isolation') !== 'default') return deniedField('build isolation');
  const tags = q.getAll('t').filter((t) => t !== '');
  if (!ctx.gateway) return { ok: true, tags, query: q, bridge: net !== 'none' };
  if (net === 'none') return { ok: true, tags, query: q, bridge: false };

  let args: Obj = {};
  const raw = q.get('buildargs');
  if (raw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return refuse(400, 'build buildargs is not valid JSON');
    }
    if (parsed !== null && !isObj(parsed)) return refuse(400, 'build buildargs must be a JSON object');
    args = { ...(parsed ?? {}) };
  }
  const set = new Set(Object.keys(args).map((k) => k.toUpperCase()));
  const add = gatewayProxyEnv(peers);
  for (const v of PROXY_BUILD_ARGS) {
    if (set.has(v)) continue;
    args[v] = add[v];
    args[v.toLowerCase()] = add[v.toLowerCase()];
  }
  const query = new URLSearchParams(q);
  query.set('networkmode', ctx.gateway.backNetwork);
  query.set('buildargs', JSON.stringify(args));
  return { ok: true, tags, query, bridge: false };
}

export function checkPullQuery(q: URLSearchParams): Decision<{ ref: string }> {
  if (q.get('fromSrc')) return deniedField('image import (fromSrc)');
  const from = q.get('fromImage') ?? '';
  if (!from) return refuse(400, 'fromImage is required');
  const tag = q.get('tag') ?? '';
  const ref = !tag ? from : tag.startsWith('sha256:') ? `${from}@${tag}` : `${from}:${tag}`;
  return { ok: true, ref };
}

export function tagTarget(q: URLSearchParams): Decision<{ ref: string }> {
  const repo = q.get('repo') ?? '';
  if (!repo) return refuse(400, 'repo is required');
  const ref = q.get('tag') ? `${repo}:${q.get('tag')}` : repo;
  return { ok: true, ref };
}

// ── list / events scoping ──────────────────────────────────────────────────

/** Adds the owner label to a `filters` query (labels AND together in Docker). */
export function scopedFilters(q: URLSearchParams, ctx: PolicyCtx): URLSearchParams {
  const out = new URLSearchParams(q);
  let filters: Record<string, unknown> = {};
  const raw = q.get('filters');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (isObj(parsed)) filters = parsed;
    } catch {
      /* replaced below */
    }
  }
  const own = `${OWNER_LABEL}=${ctx.workspaceId}`;
  const existing = filters.label;
  if (Array.isArray(existing)) filters.label = [...existing.map(String), own];
  else if (isObj(existing)) filters.label = { ...existing, [own]: true };
  else filters.label = [own];
  out.set('filters', JSON.stringify(filters));
  return out;
}

// ── info ───────────────────────────────────────────────────────────────────

const INFO_DROP = [
  'DockerRootDir', 'Swarm', 'HttpProxy', 'HttpsProxy', 'NoProxy', 'Labels', 'Plugins', 'RegistryConfig',
  'CDISpecDirs', 'Containers', 'ContainersRunning', 'ContainersPaused', 'ContainersStopped', 'Name', 'ID',
  'SystemStatus', 'Warnings'
];

export function scrubInfo(info: unknown): unknown {
  if (!isObj(info)) return info;
  const out = { ...info };
  for (const k of INFO_DROP) delete out[k];
  return out;
}

/** Owner label value from an inspect body's `Labels` or `Config.Labels`. */
export function ownerOf(inspect: unknown): string | undefined {
  if (!isObj(inspect)) return undefined;
  const labels = isObj(inspect.Config) && isObj(inspect.Config.Labels) ? inspect.Config.Labels : inspect.Labels;
  return isObj(labels) && typeof labels[OWNER_LABEL] === 'string' ? (labels[OWNER_LABEL] as string) : undefined;
}
