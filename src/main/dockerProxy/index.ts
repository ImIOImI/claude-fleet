// Per-workspace Docker proxy listeners (D220, D223). Linux/macOS only: the
// Windows transport (loopback TCP + per-workspace mTLS) isn't built yet.

import { existsSync, mkdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import { logError } from '../errorLog.js';
import { assertValidWorkspaceId, workspaceStateDir } from '../paths.js';
import { listImages } from '../imageLibrary.js';
import { listWorkspaceManifests } from '../workspaces.js';
import { ImageStore } from './images.js';
import { repoOf } from './policy.js';
import { DockerProxy } from './server.js';

export const CONTAINER_DOCKER_DIR = '/run/fleet-docker';
export const CONTAINER_DOCKER_HOST = `unix://${CONTAINER_DOCKER_DIR}/docker.sock`;
export const DOCKER_UNSUPPORTED_WINDOWS = "Docker access isn't available on Windows yet.";
const SUN_PATH_MAX = 103;

const proxies = new Map<string, DockerProxy>();
const stores = new Map<string, ImageStore>();

export function dockerProxySupported(): boolean {
  return process.platform !== 'win32';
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

/** The host daemon socket the proxy forwards to; null when the daemon isn't on a Unix socket. */
export function upstreamDockerSocket(env: NodeJS.ProcessEnv = process.env): string | null {
  const host = env.DOCKER_HOST;
  if (!host) return '/var/run/docker.sock';
  return host.startsWith('unix://') ? host.slice('unix://'.length) : null;
}

export function isDockerProxyRunning(id: string): boolean {
  return proxies.has(id);
}

export async function ensureDockerProxy(id: string): Promise<void> {
  assertValidWorkspaceId(id);
  if (!dockerProxySupported()) throw new Error(DOCKER_UNSUPPORTED_WINDOWS);
  if (proxies.has(id)) return;
  const upstream = upstreamDockerSocket();
  if (!upstream) throw new Error('Docker access needs the Docker daemon on a Unix socket (DOCKER_HOST=unix://…).');
  const userData = app.getPath('userData');
  const sock = dockerSocketPath(userData, id);
  if (sock.length > SUN_PATH_MAX) throw new Error(`Docker socket path is too long for this OS: ${sock}`);
  mkdirSync(dockerSocketDir(userData, id), { recursive: true });
  if (existsSync(sock)) unlinkSync(sock);
  const proxy = new DockerProxy({
    workspaceId: id,
    upstreamSocket: upstream,
    images: imageStoreFor(id),
    workspaceContainer: `cf-${id}`,
    protectedRepos,
    ownedElsewhere: (imageId) => ownedByOtherWorkspace(id, imageId),
    onError: (message) => logError({ source: 'main', level: 'warn', type: 'docker-proxy', message, workspaceId: id })
  });
  proxies.set(id, proxy);
  try {
    await proxy.listen(sock);
  } catch (e) {
    proxies.delete(id);
    throw e;
  }
}

export function stopDockerProxy(id: string, opts: { removeDir?: boolean } = {}): void {
  proxies.get(id)?.close();
  proxies.delete(id);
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
}
