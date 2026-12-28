// The app's gateway instance, wired to dockerode, Electron paths and manifests.
// Only the Docker backend in non-mock mode calls into here.

import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import Docker from 'dockerode';
import { logError } from '../errorLog.js';
import { pullErrorFromEvent } from '../imagePull.js';
import { containerEndpointUrl, getEndpoint } from '../endpoints.js';
import { MCP_TCP_PORT, MCP_TLS_PORT } from '../mcpSocket.js';
import { startMcpTlsListener } from '../mcpServer.js';
import { dockerTcpPort } from '../dockerProxy/index.js';
import { listWorkspaceManifests } from '../workspaces.js';
import { OWNER_LABEL } from '../workspaceNetwork.js';
import type { OwnedContainerInfo } from './services.js';
import type { AskHandler, AskSettledListener } from './asks.js';
import type { GatewayClientTls } from './brokerEndpoint.js';
import { CONTAINER_CONTROL_SOCKET, CONTROL_HOST_PORT, GATEWAY_CONTAINER } from './constants.js';
import { GatekeeperClient } from './control.js';
import type { GatewayContainerInfo, GatewayDocker } from './lifecycle.js';
import { GatewayManager } from './manager.js';
import { gatewayDir, gatewayRunDir, gatewayTlsDir } from './tlsFiles.js';
import { GATEWAY_PEER_SAN, ensureLinkGatewayFiles, sweepWorkspaceLinkCerts } from './linkCerts.js';

const isWindows = process.platform === 'win32';
const docker = new Docker();
const status = (e: unknown) => (e as { statusCode?: number })?.statusCode;

function endpointConfig(opts?: { aliases?: string[]; ipv4?: string }) {
  if (!opts?.aliases && !opts?.ipv4) return {};
  return {
    EndpointConfig: {
      ...(opts.aliases ? { Aliases: opts.aliases } : {}),
      ...(opts.ipv4 ? { IPAMConfig: { IPv4Address: opts.ipv4 } } : {})
    }
  };
}

const gatewayDocker: GatewayDocker = {
  listNetworks: () => docker.listNetworks(),
  inspectNetwork: (name) => docker.getNetwork(name).inspect(),
  createNetwork: (spec) => docker.createNetwork(spec),
  connectNetwork: (name, containerId, opts) => docker.getNetwork(name).connect({ Container: containerId, ...endpointConfig(opts) }),
  disconnectNetwork: (name, containerId) => docker.getNetwork(name).disconnect({ Container: containerId, Force: true }),
  removeNetwork: (name) => docker.getNetwork(name).remove(),
  async inspectContainer(name) {
    try {
      return (await docker.getContainer(name).inspect()) as unknown as GatewayContainerInfo;
    } catch (e) {
      if (status(e) === 404) return null;
      throw e;
    }
  },
  localImageId: (ref) => docker.getImage(ref).inspect().then((i) => i.Id, () => undefined),
  async pull(ref) {
    const stream = (await docker.pull(ref)) as NodeJS.ReadableStream;
    await new Promise<void>((resolve, reject) => {
      let streamError: string | null = null;
      docker.modem.followProgress(
        stream,
        (err: Error | null) => (err ? reject(err) : streamError ? reject(new Error(streamError)) : resolve()),
        (event: Record<string, unknown>) => {
          streamError ??= pullErrorFromEvent(event);
        }
      );
    });
  },
  createContainer: async (spec) => ({ id: (await docker.createContainer(spec as Docker.ContainerCreateOptions)).id }),
  startContainer: async (id) => {
    await docker.getContainer(id).start().catch((e: unknown) => {
      if (status(e) !== 304) throw e;
    });
  },
  removeContainer: async (id) => {
    await docker.getContainer(id).remove({ force: true }).catch((e: unknown) => {
      if (status(e) !== 404) throw e;
    });
  }
};

/** Output of a short command in the gateway container; empty on any failure. */
async function execInGateway(containerId: string, cmd: string[]): Promise<string> {
  const exec = await docker.getContainer(containerId).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: false });
  const stream = await exec.start({ hijack: true, stdin: false });
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const out = { write: (c: Buffer) => chunks.push(c) } as unknown as NodeJS.WritableStream;
    docker.modem.demuxStream(stream, out, out);
    const done = () => resolve(Buffer.concat(chunks).toString('utf8'));
    stream.on('end', done);
    stream.on('error', done);
    setTimeout(done, 5_000).unref?.();
  });
}

let clientTls: GatewayClientTls | null = null;

let instance: GatewayManager | null = null;

export function getGateway(): GatewayManager {
  if (instance) return instance;
  const userData = app.getPath('userData');
  const runDir = gatewayRunDir(userData);
  const tlsDir = gatewayTlsDir(userData);
  instance = new GatewayManager({
    docker: gatewayDocker,
    windows: isWindows,
    linux: process.platform === 'linux',
    uid: process.getuid?.() ?? 1000,
    gid: process.getgid?.() ?? 1000,
    runDir,
    tlsDir,
    async listWorkspaces() {
      const out = [];
      for (const m of await listWorkspaceManifests()) {
        if (m.kind !== 'container') continue;
        const ep = m.authMode === 'endpoint' && m.endpointId ? await getEndpoint(m.endpointId).catch(() => null) : null;
        out.push({
          id: m.id,
          network: m.network,
          dockerEnabled: m.docker?.enabled === true,
          endpointBaseUrl: ep?.baseUrl ? containerEndpointUrl(ep.baseUrl) : undefined,
          grants: m.networkGrants
        });
      }
      return out;
    },
    async workspaceContainer(id) {
      const info = await gatewayDocker.inspectContainer(`cf-${id}`);
      if (!info) return null;
      const name = (info as unknown as { Name?: string }).Name?.replace(/^\//, '');
      return { id: info.Id, name, networks: (info.NetworkSettings?.Networks ?? null) as Record<string, unknown> | null, labels: info.Config?.Labels ?? null };
    },
    async listOwnedContainers(id) {
      const list = await docker.listContainers({ filters: { label: [`${OWNER_LABEL}=${id}`], status: ['running'] } });
      const out: OwnedContainerInfo[] = [];
      for (const c of list) {
        try {
          out.push((await docker.getContainer(c.Id).inspect()) as unknown as OwnedContainerInfo);
        } catch (e) {
          if (status(e) !== 404) throw e;
        }
      }
      return out;
    },
    async prepareLinkTls() {
      const files = await ensureLinkGatewayFiles(userData);
      if (isWindows) startMcpTlsListener({ cert: files.mcpServer.certPem, key: files.mcpServer.keyPem, ca: files.gatewayCaPem, peerSan: GATEWAY_PEER_SAN });
    },
    async sweepLinkCerts() {
      for (const id of await sweepWorkspaceLinkCerts(userData)) logError({ source: 'main', level: 'info', type: 'gateway-link-tls', message: 'link certificate reissued', workspaceId: id });
    },
    async makeClient() {
      mkdirSync(tlsDir, { recursive: true });
      if (!isWindows) {
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        return new GatekeeperClient({ kind: 'unix', socketPath: join(runDir, CONTAINER_CONTROL_SOCKET.split('/').pop()!) });
      }
      const { ensureGatewayTls } = await import('./tlsFiles.js');
      const t = await ensureGatewayTls(userData);
      clientTls = { ca: t.caPem, cert: t.client.certPem, key: t.client.keyPem };
      return new GatekeeperClient({ kind: 'tls', host: '127.0.0.1', port: CONTROL_HOST_PORT, ca: t.caPem, cert: t.client.certPem, key: t.client.keyPem });
    },
    daemonInfo: async () => {
      const info = (await docker.info()) as { OperatingSystem?: string };
      return { operatingSystem: info.OperatingSystem ?? null };
    },
    async resolveHostIps(gatewayId) {
      const out = await execInGateway(gatewayId, ['getent', 'ahostsv4', 'host.docker.internal']);
      return [...new Set(out.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip ?? '')))];
    },
    mcpPort: MCP_TCP_PORT,
    dockerPort: dockerTcpPort(),
    mcpTlsPort: MCP_TLS_PORT,
    log: (level, type, message, workspaceId) => logError({ source: 'main', level, type, message, ...(workspaceId ? { workspaceId } : {}) }),
    audit: (row) => logError(row)
  });
  return instance;
}

/** Windows: the gateway CA and the app's client cert for the broker SNI listener; read from disk before the gateway has started this run. */
export function gatewayClientTls(): GatewayClientTls | null {
  if (clientTls) return clientTls;
  try {
    const base = gatewayDir(app.getPath('userData'));
    clientTls = {
      ca: readFileSync(join(base, 'ca', 'ca.pem'), 'utf8'),
      cert: readFileSync(join(base, 'client', 'cert.pem'), 'utf8'),
      key: readFileSync(join(base, 'client', 'key.pem'), 'utf8')
    };
  } catch {
    return null;
  }
  return clientTls;
}

/** The popup (`networkAccessInstance.ts`) registers here; null restores deny-with-audit. */
export function setGatewayAskHandler(h: AskHandler | null, onSettled?: AskSettledListener | null): void {
  getGateway().setAskHandler(h, onSettled);
}

/** Hooks the Docker proxy calls for a workspace behind the gateway (D248, D256). */
export function gatewayProxyHooks(id: string): { backNetwork(): Promise<string>; containersChanged(): void } {
  return {
    backNetwork: () => getGateway().backNetwork(id),
    containersChanged: () => getGateway().servicesChanged(id)
  };
}

export function stopGateway(): void {
  instance?.stop();
}

export { GATEWAY_CONTAINER };
