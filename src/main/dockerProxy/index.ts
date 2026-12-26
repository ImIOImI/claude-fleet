// Per-workspace Docker proxies (D220, D223). Linux/macOS: one Unix socket per
// workspace. Windows: one shared loopback mTLS listener that routes by the
// pinned client-cert fingerprint (D238–D244).

import { existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import { logError } from '../errorLog.js';
import { assertValidWorkspaceId, workspaceStateDir } from '../paths.js';
import { listImages } from '../imageLibrary.js';
import { listWorkspaceManifests } from '../workspaces.js';
import { ImageStore } from './images.js';
import { repoOf } from './policy.js';
import { DockerProxy, type ProxyGateway } from './server.js';
import { DockerTlsListener } from './tls.js';

export const CONTAINER_DOCKER_DIR = '/run/fleet-docker';
export const CONTAINER_DOCKER_HOST = `unix://${CONTAINER_DOCKER_DIR}/docker.sock`;
export const DOCKER_TCP_PORT = 7072;
const SUN_PATH_MAX = 103;
const WINDOWS_PIPE = '\\\\.\\pipe\\docker_engine';

export type DockerTransport = 'unix' | 'tcp';

const proxies = new Map<string, DockerProxy>();
const stores = new Map<string, ImageStore>();
let tls: Promise<DockerTlsListener> | null = null;
let tlsReady: DockerTlsListener | null = null;

/** Windows hosts can't listen on a Unix socket at a Windows path, so they use loopback mTLS (D238). */
export function dockerTransport(platform: NodeJS.Platform = process.platform): DockerTransport {
  return platform === 'win32' ? 'tcp' : 'unix';
}

/** The shared listener's port: fixed because DOCKER_HOST is set at container create (D238). */
export function dockerTcpPort(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.CLAUDE_FLEET_DOCKER_TCP_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DOCKER_TCP_PORT;
}

/** The in-container DOCKER_HOST for a transport; `host` is `cf-gateway` for a container behind the gateway (D255). */
export function dockerEndpoint(transport: DockerTransport = dockerTransport(), port = dockerTcpPort(), host = 'host.docker.internal'): string {
  return transport === 'tcp' ? `tcp://${host}:${port}` : CONTAINER_DOCKER_HOST;
}

/** Env for a Docker-enabled container (D243). The proxy refuses BuildKit's /grpc and /session, so builds stay classic. */
export function containerDockerEnv(transport: DockerTransport = dockerTransport(), port = dockerTcpPort(), host?: string): string[] {
  const env = [`DOCKER_HOST=${dockerEndpoint(transport, port, host)}`];
  if (transport === 'tcp') env.push('DOCKER_TLS_VERIFY=1', `DOCKER_CERT_PATH=${CONTAINER_DOCKER_DIR}`);
  env.push('DOCKER_BUILDKIT=0');
  return env;
}

/** `<userData>/docker-ca/`: the app CA and the listener's cert. Never mounted. */
function dockerCaDir(userData: string): string {
  return join(userData, 'docker-ca');
}

/** `<userData>/docker/<id>/`, bind-mounted at /run/fleet-docker; holds only the socket. */
export function dockerSocketDir(userData: string, id: string): string {
  return join(userData, 'docker', id);
}

export function dockerSocketPath(userData: string, id: string): string {
  return join(dockerSocketDir(userData, id), 'docker.sock');
}

export function imageStoreFor(id: string): ImageStore {
  let s = stores.get(id);
  if (!s) {
    s = new ImageStore(join(workspaceStateDir(id), 'docker', 'images.json'));
    stores.set(id, s);
  }
  return s;
}

/** Repositories some workspace runs from: every manifest's image and the image library. */
export async function protectedRepos(): Promise<ReadonlySet<string>> {
  const [manifests, library] = await Promise.all([listWorkspaceManifests(), listImages().catch(() => [])]);
  const refs = [...manifests.map((m) => m.image?.trim()).filter((r): r is string => !!r), ...library.map((e) => e.ref)];
  return new Set(refs.map(repoOf));
}

async function ownedByOtherWorkspace(self: string, imageId: string): Promise<boolean> {
  for (const m of await listWorkspaceManifests()) {
    if (m.id !== self && m.kind === 'container' && (await imageStoreFor(m.id).has(imageId))) return true;
  }
  return false;
}

/**
 * The host daemon endpoint the proxy forwards to: a Unix socket, or a local
 * named pipe on Windows (D242). Null for anything else (a TCP daemon).
 */
export function upstreamDockerSocket(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const host = env.DOCKER_HOST;
  if (platform === 'win32') {
    if (!host) return WINDOWS_PIPE;
    const m = /^npipe:\/\/\/\/\.\/pipe\/([^/\\]+)$/.exec(host);
    return m ? `\\\\.\\pipe\\${m[1]}` : null;
  }
  if (!host) return '/var/run/docker.sock';
  return host.startsWith('unix://') ? host.slice('unix://'.length) : null;
}

function upstreamRefusal(): string {
  return process.platform === 'win32'
    ? 'Docker access needs the Docker daemon on a local named pipe (DOCKER_HOST=npipe:////./pipe/…).'
    : 'Docker access needs the Docker daemon on a Unix socket (DOCKER_HOST=unix://…).';
}

/** The shared mTLS listener, started on first use; a failed start is retried on the next call. */
function tlsListener(userData: string): Promise<DockerTlsListener> {
  tls ??= (async () => {
    const { ensureCa, ensureServerCert } = await import('./certs.js');
    const ca = await ensureCa(dockerCaDir(userData));
    const server = await ensureServerCert(dockerCaDir(userData), ca);
    const listener = new DockerTlsListener({
      route: (id) => proxies.get(id),
      onError: (message) => logError({ source: 'main', level: 'warn', type: 'docker-proxy', message })
    });
    await listener.start({ host: '127.0.0.1', port: dockerTcpPort(), server, caPem: ca.certPem });
    tlsReady = listener;
    return listener;
  })();
  const p = tls;
  p.catch(() => {
    if (tls === p) tls = null;
  });
  return p;
}

/** Issues the workspace a fresh client cert into its mounted dir and pins it, retiring the previous one (D241). */
async function rotateClientCert(userData: string, id: string, listener: DockerTlsListener): Promise<void> {
  const { ensureCa, issueClientCert, writeAtomic } = await import('./certs.js');
  const ca = await ensureCa(dockerCaDir(userData));
  const c = await issueClientCert(ca, id);
  const dir = dockerSocketDir(userData, id);
  writeAtomic(join(dir, 'key.pem'), c.keyPem, 0o600);
  writeAtomic(join(dir, 'cert.pem'), c.certPem, 0o644);
  writeAtomic(join(dir, 'ca.pem'), ca.certPem, 0o644);
  listener.pin(id, c.fingerprint);
}

/** Lazy: `gateway/index.ts` imports this module. */
function gatewayHooks(id: string): ProxyGateway {
  return {
    backNetwork: async () => (await import('../gateway/index.js')).gatewayProxyHooks(id).backNetwork(),
    containersChanged: () => {
      void import('../gateway/index.js').then((g) => g.gatewayProxyHooks(id).containersChanged());
    }
  };
}

export function isDockerProxyRunning(id: string): boolean {
  return proxies.has(id);
}

export async function ensureDockerProxy(id: string): Promise<void> {
  assertValidWorkspaceId(id);
  if (proxies.has(id)) return;
  const upstream = upstreamDockerSocket();
  if (!upstream) throw new Error(upstreamRefusal());
  const userData = app.getPath('userData');
  const transport = dockerTransport();
  const sock = dockerSocketPath(userData, id);
  if (transport === 'unix' && sock.length > SUN_PATH_MAX) throw new Error(`Docker socket path is too long for this OS: ${sock}`);
  mkdirSync(dockerSocketDir(userData, id), { recursive: true });
  if (transport === 'unix' && existsSync(sock)) unlinkSync(sock);
  const proxy = new DockerProxy({
    workspaceId: id,
    upstreamSocket: upstream,
    images: imageStoreFor(id),
    workspaceContainer: `cf-${id}`,
    protectedRepos,
    ownedElsewhere: (imageId) => ownedByOtherWorkspace(id, imageId),
    gateway: gatewayHooks(id),
    onError: (message) => logError({ source: 'main', level: 'warn', type: 'docker-proxy', message, workspaceId: id })
  });
  proxies.set(id, proxy);
  try {
    if (transport === 'unix') await proxy.listen(sock);
    else await rotateClientCert(userData, id, await tlsListener(userData));
  } catch (e) {
    if (proxies.get(id) === proxy) proxies.delete(id);
    proxy.close();
    throw e;
  }
}

export function stopDockerProxy(id: string, opts: { removeDir?: boolean } = {}): void {
  proxies.get(id)?.close();
  proxies.delete(id);
  tlsReady?.unpin(id);
  if (opts.removeDir) {
    stores.delete(id);
    try {
      rmSync(dockerSocketDir(app.getPath('userData'), id), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

export function stopAllDockerProxies(): void {
  for (const p of proxies.values()) p.close();
  proxies.clear();
  tlsReady?.close();
  tlsReady = null;
  tls = null;
}
