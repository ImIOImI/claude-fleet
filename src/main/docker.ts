// Docker-backed workspace operations.
//
// This module talks to dockerode and exposes operations the IPC layer
// translates into `workspace:*` channels. The exported types use
// workspace-level vocabulary because that's what the rest of the app
// sees; the internal `dockerode` calls still operate on the Docker
// notion of a container. When a non-Docker backend lands (the planned
// 'local' kind), it can implement the same surface.
//
// Identity is a ULID stored in the `com.claude-fleet.id` label. Container
// names are derived as `cf-<id>` so they're unique on the host even when
// the user renames the workspace's label. Lookup is always by label.

import { MCP_SERVER, managedMcpServers } from './mcpNames.js';
import { app } from 'electron';
import Docker from 'dockerode';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Writable, type Duplex } from 'node:stream';
import {
  assertValidWorkspaceId,
  encodeClaudeProjectDir,
  sharedClaudeCredentialsPath,
  sharedRemoteSettingsPath,
  workspaceBrokerDir,
  workspaceBrokerSocket,
  workspaceBrokerTokenPath,
  workspaceClaudeDir,
  workspaceClaudeJsonPath,
  workspaceStateDir
} from './paths.js';
import type { AuthMode, Harness, Workspace, WorkspaceEnv, WorkspaceResources, WorkspaceKind } from './workspaces.js';
import { FACTORY_MIRROR, readWorkspaceManifest, remoteControlEnv } from './workspaces.js';
import { effectiveCaptureSettings, type CaptureSettings } from '../preload/captureSettings.js';
import { ensureContainerRetention } from './claims/retention.js';
import { fleetPrivateDir, fleetSharedDir, getFleetRoot } from './config.js';
import type { ExtraMount } from '../preload/extraMounts.js';
import type { PtyEndReason } from '../preload/remoteTypes.js';
import { dockerSocketDirs, toDockerMounts } from './extraMountsHost.js';
import {
  mcpWorkspaceSocketDir,
  mcpWorkspaceBind,
  CONTAINER_MCP_DIR,
  CONTAINER_MCP_SOCKET,
  CONTAINER_MCP_TOKEN,
  MCP_TCP_PORT
} from './mcpSocket.js';
import { awsConfigEnv } from './aws/configWriter.js';
import { applyGithubEnv, githubShimDir, githubShimMount, pathFromImageEnv } from './github/containerEnv.js';
import { writeGithubShim } from './github/filesWriter.js';
import type { GithubAccess } from '../preload/githubTokenTypes.js';

let githubPatStrip: () => Promise<boolean> = async () => false;
/** ipc.ts: whether a GitHub App sign-in is set up, so new containers lose GITHUB_TOKEN/GH_TOKEN (D263). */
export function setGithubPatStripCheck(fn: () => Promise<boolean>): void {
  githubPatStrip = fn;
}
import { CONTAINER_BRIDGE_FILENAME } from './mcpContainerBridge.js';
import { BrokerClient, brokerPtyStream, BROWSER_TOO_OLD, FEATURE_DIAL_HOST, FEATURE_SHELL, SHELL_TOO_OLD, type BrokerTcpEndpoint } from './broker.js';
import { BROKER_TOKEN_ENV, clearBrokerToken, newBrokerToken, resolveBrokerToken, writeBrokerToken } from './brokerToken.js';
import type { AttachmentFact, NetworkFact } from './browser/dialScope.js';
import { randomUUID } from 'node:crypto';
import { recordBrokerSessionMapping, recordUsageEvent } from './db.js';
import { autoResumeOf } from './autoResume.js';
import { logError } from './errorLog.js';
import { learnMapping as learnMirrorMapping } from './mirrorPolicy.js';
import { resolveWorkspaceEnv } from './vault.js';
import { recordEnvApplied } from './envApplied.js';
import { containerEndpointUrl, endpointEnv, getEndpoint } from './endpoints.js';
import {
  CONTAINER_PI_DIR,
  PI_NOT_IN_IMAGE_MESSAGE,
  containerRunsPi,
  ensurePiExtension,
  piContainerArgs,
  piContainerEnv
} from './pi/piLaunch.js';
import { claudeCreateArgs } from './claudeArgs.js';
import { injectAndSubmit } from './ptyInput.js';
import { perfSpan, perfSpanAsync, perfSetSpanContext } from './perf.js';
import { pullErrorFromEvent, needsRecreateForImage, shouldCheckResumeImage } from './imagePull.js';
import {
  OWNER_LABEL,
  connectWorkspaceNetwork,
  onDefaultBridge,
  removeWorkspaceNetwork,
  type NetworkDocker
} from './workspaceNetwork.js';
import { CONTAINER_DOCKER_DIR, containerDockerEnv, dockerSocketDir, dockerTcpPort, dockerTransport, imageStoreFor } from './dockerProxy/index.js';
import type { WorkspaceNetwork } from '../preload/networkPolicy.js';
import { gatewayClientTls, getGateway } from './gateway/index.js';
import { containerIpOn, isBehindGateway } from './gateway/networks.js';
import { GATEWAY_CONTAINER, LINK_LABEL, LINK_MCP_PORT, wsNetworkName } from './gateway/constants.js';
import type { GatewayRoute } from './browser/upstream.js';
import { appDockerPort, appEndpointHost, type AppEndpointMode } from './gateway/containerEnv.js';
import { CONTAINER_LINK_DIR, issueWorkspaceLinkCert, removeWorkspaceLinkDir } from './gateway/linkCerts.js';
import { readyThroughGateway, windowsBrokerEndpoint } from './gateway/brokerEndpoint.js';
import { countOwned, removeOwnedObjects, stopOwnedContainers, type OwnedCounts, type OwnedDocker } from './dockerProxy/lifecycle.js';

export const FLEET_LABEL = 'com.claude-fleet.managed';
export const ID_LABEL = 'com.claude-fleet.id';
export const NAME_LABEL = 'com.claude-fleet.name';
export const SUBDIR_LABEL = 'com.claude-fleet.subdir';
export const WORKSPACE_ROOT_LABEL = 'com.claude-fleet.workspace-root';
export const RUNNER_IMAGE = 'ghcr.io/imioimi/claude-fleet/runner:latest';

const docker = new Docker();

const ownedDocker: OwnedDocker = {
  listContainers: (opts) => docker.listContainers(opts),
  stopContainer: (id) => docker.getContainer(id).stop({ t: 10 }),
  removeContainer: (id) => docker.getContainer(id).remove({ force: true, v: true }),
  listNetworks: (opts) => docker.listNetworks(opts),
  removeNetwork: (id) => docker.getNetwork(id).remove(),
  listVolumes: (opts) => docker.listVolumes(opts),
  removeVolume: (name) => docker.getVolume(name).remove(),
  removeImage: (id) => docker.getImage(id).remove()
};

const networkDocker: NetworkDocker = {
  listNetworks: () => docker.listNetworks(),
  inspectNetwork: (name) => docker.getNetwork(name).inspect(),
  createNetwork: (spec) => docker.createNetwork(spec),
  connectNetwork: (name, containerId) => docker.getNetwork(name).connect({ Container: containerId }),
  removeNetwork: (name) => docker.getNetwork(name).remove()
};

const isWindows = process.platform === 'win32';

// Windows broker transport. A native Windows process cannot connect() to
// the broker's AF_UNIX socket, which only exists inside Docker Desktop's
// Linux VM (surfaced as a shared file → EACCES). On Windows the broker
// listens on loopback TCP inside the container (fixed port) and Docker
// publishes it to an ephemeral 127.0.0.1:<hostPort> on the host. Linux and
// macOS keep using the bind-mounted unix socket. See
// docs/design/windows-broker-tcp.md.
const BROKER_TCP_PORT = 7070;

/**
 * How the host reaches a workspace's broker: a unix-socket path string
 * (Linux/macOS) or a loopback TCP endpoint plus its AUTH token (Windows).
 * Both forms are accepted by `new BrokerClient()`.
 */
export type BrokerEndpoint = string | BrokerTcpEndpoint;

function containerNameFor(id: string): string {
  return `cf-${id}`;
}

/**
 * Derive the broker endpoint from a container's inspect info. On Windows a
 * container behind the gateway is reached via its SNI listener (D257), an
 * older one via its own published 7070; elsewhere it's the bind-mounted unix
 * socket and the inspect info is unused.
 */
async function brokerEndpointFromInfo(
  workspaceId: string,
  info: Docker.ContainerInspectInfo
): Promise<BrokerEndpoint> {
  if (!isWindows) return workspaceBrokerSocket(workspaceId);
  const endpoint = windowsBrokerEndpoint(workspaceId, info, gatewayClientTls);
  const token = await resolveBrokerToken(workspaceBrokerTokenPath(workspaceId), info.Config?.Env);
  return { ...endpoint, ...(token ? { token } : {}) };
}

/**
 * Resolve the broker endpoint for a workspace by id. On Windows this
 * re-inspects the container on every call, so a host-port reassignment
 * across a container restart is picked up without any persisted state.
 */
export async function brokerEndpoint(workspaceId: string): Promise<BrokerEndpoint> {
  if (!isWindows) return workspaceBrokerSocket(workspaceId);
  const info = await docker.getContainer(containerNameFor(workspaceId)).inspect();
  return brokerEndpointFromInfo(workspaceId, info);
}

/** Whether a container's env sets `key`; null when it can't be inspected. */
export async function containerEnvHas(containerId: string, key: string): Promise<boolean | null> {
  try {
    const info = await docker.getContainer(containerId).inspect();
    return (info.Config.Env ?? []).some((e) => e.startsWith(`${key}=`));
  } catch {
    return null;
  }
}

/** The image's PATH; null when it can't be inspected or sets none. */
async function imagePathEnv(image: string): Promise<string | null> {
  try {
    return pathFromImageEnv((await docker.getImage(image).inspect()).Config?.Env);
  } catch {
    return null;
  }
}

/** Human-readable form of a broker endpoint, for error messages. */
function describeEndpoint(ep: BrokerEndpoint): string {
  if (typeof ep === 'string') return ep;
  return ep.tls ? `tls ${ep.host}:${ep.port} (${ep.tls.servername})` : `tcp ${ep.host}:${ep.port}`;
}

export interface CreateWorkspaceInput {
  id: string;
  name: string;
  /**
   * Optional subfolder inside the workspace's private /workspace dir to use as
   * the working directory. Defaults to /workspace itself. The private folder
   * and the shared folder both come from the app-level fleet root — callers
   * no longer supply a host path.
   */
  workspaceSubdir: string;
  /** Plain env vars only — secret values are looked up from the vault. */
  env: WorkspaceEnv;
  /** Image reference to launch. Defaults to the bundled runner image. */
  image?: string;
  resources?: WorkspaceResources;
  /** Extra host folders; already validated by the IPC layer. */
  mounts?: ExtraMount[];
  /**
   * Auth mode. When 'oauth', `createWorkspace` adds a bind-mount of the
   * shared credentials file (`paths.sharedClaudeCredentialsPath()`) over
   * `/home/fleet/.claude/.credentials.json` so the first browser login
   * propagates to every other OAuth workspace. 'apikey' workspaces don't
   * get the shared bind — their credentials come via the env-var path.
   * 'endpoint' workspaces also don't get the shared bind; their model
   * config comes from the endpoint registry at container-start time (#250).
   */
  authMode: AuthMode;
  /** authMode 'endpoint' only: id into the app-level model-endpoint registry
   *  (<userData>/endpoints.json). A REFERENCE — resolved live at container
   *  create / local spawn, so registry edits apply on next start (#250). */
  endpointId?: string;
  /** The agent the container's broker runs; absent = claude-code. */
  harness?: Harness;
  /**
   * Workspace kind. The Docker backend only ever sees `'container'`; the local
   * backend (#16) uses `'local'`. Optional + defaulted so existing callers and
   * the Docker path are unaffected.
   */
  kind?: WorkspaceKind;
  /**
   * Local backend only (#16): the user-chosen host directory `claude` runs in.
   * Ignored by the Docker backend, which derives the private folder from the
   * fleet root.
   */
  workspaceRoot?: string;
  /** The workspace's knowledge-capture settings (#483 §5a); absent ⇒ defaults.
   *  The container's transcript retention is written from this at create. */
  knowledgeCapture?: CaptureSettings;
  /** kind 'container' only. Every container gets the GitHub token wiring (github/containerEnv.ts) regardless. */
  githubAccess?: GithubAccess;
  /** kind 'container' only: Docker API proxy socket + DOCKER_HOST (D221). */
  docker?: { enabled: boolean };
  /** kind 'container' only: network policy and mode (D251/D258); absent ⇒ defaults. */
  network?: WorkspaceNetwork;
  /** kind 'container' only: blank the image's DISABLE_TELEMETRY so Remote Control works. */
  remoteControl?: { enabled: boolean };
}

export interface ImageInspectResult {
  ref: string;
  digest?: string;
  labels: Record<string, string>;
}

/**
 * Pull (if needed) and inspect an image, returning its digest + labels.
 * Used by the image library to record metadata about images workspaces
 * are actually created against.
 */
export async function inspectImage(ref: string): Promise<ImageInspectResult> {
  const info = await docker.getImage(ref).inspect();
  const labels = (info.Config?.Labels ?? {}) as Record<string, string>;
  const repoDigest = info.RepoDigests?.[0];
  const digest = repoDigest?.split('@')[1];
  return { ref, digest, labels };
}

export interface PullProgress {
  message: string;
}

/**
 * Pull the runner image, with offline fallback. Always asks the registry
 * — `:latest` tags get silent improvements (broker landing, claude
 * version bumps).
 *
 * When the registry is unreachable but we have a local copy, surface a
 * one-line warning and proceed with the local image. Anything else
 * (auth failures, 5xx) bubbles. If no local copy exists either, the
 * caller can't proceed and the error propagates.
 */
export async function ensureImage(
  onProgress: (p: PullProgress) => void,
  imageRef?: string
): Promise<void> {
  // Pull whichever image the workspace will use — defaults to the base runner,
  // but the create/resume flow passes the user-selected ref so a brand-new
  // image (e.g. the devops runner) is pulled here, with progress, instead of
  // 404'ing later at `docker create`. Blank/whitespace falls back to default.
  const ref = imageRef?.trim() || RUNNER_IMAGE;
  const localExists = await docker
    .getImage(ref)
    .inspect()
    .then(() => true)
    .catch((err: unknown) => {
      if ((err as { statusCode?: number }).statusCode === 404) return false;
      throw err;
    });

  onProgress({
    message: localExists ? `Checking ${ref} for updates…` : `Pulling ${ref}…`
  });

  try {
    const stream = (await docker.pull(ref)) as NodeJS.ReadableStream;
    await new Promise<void>((resolve, reject) => {
      // The daemon reports a pull failure as an in-stream JSON line (`error`/
      // `errorDetail`) and then ends the stream cleanly, so `followProgress`
      // reports success. Capture the first such error and reject — otherwise a
      // failed pull is indistinguishable from a successful one and the caller
      // silently keeps (or recreates against) a stale image. See imagePull.ts.
      let streamError: string | null = null;
      docker.modem.followProgress(
        stream,
        (err: Error | null) => {
          if (err) reject(err);
          else if (streamError) reject(new Error(streamError));
          else resolve();
        },
        (event: Record<string, unknown>) => {
          const err = pullErrorFromEvent(event);
          if (err) {
            streamError ??= err;
            return;
          }
          const status = typeof event.status === 'string' ? event.status : '';
          const id = typeof event.id === 'string' ? ` ${event.id}` : '';
          if (status) onProgress({ message: `${status}${id}` });
        }
      );
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Durable evidence: "image lookup broke again" recurs, so record the real
    // registry error instead of letting it vanish behind the cached fallback.
    logError({
      source: 'main',
      level: localExists ? 'warn' : 'error',
      type: 'image-pull-failed',
      message: `pull ${ref} failed: ${msg}`,
      extra: { ref, localExists }
    });
    if (localExists) {
      onProgress({
        message: `Registry check failed (${msg}); using cached ${ref}.`
      });
      return;
    }
    throw err;
  }
}

/** The image id (`sha256:…`) the ref resolves to locally, or undefined if the
 *  image isn't present. */
async function inspectLocalImageId(ref: string): Promise<string | undefined> {
  return docker
    .getImage(ref)
    .inspect()
    .then((info) => info.Id)
    .catch(() => undefined);
}

/**
 * Resume-time image refresh (#image-recreate): for a **stopped** container
 * workspace, pull `imageRef` and report whether the container is now running a
 * stale image (its baked image id no longer matches what the ref resolves to).
 *
 * Only stopped/created containers are considered — running and paused ones
 * hold live/suspended sessions a recreate would destroy, so they refresh only
 * via the explicit edit → restart-to-apply banner (`shouldCheckResumeImage`).
 * Returns false (never recreate) whenever the container is absent, live, or the
 * ids can't be resolved — the caller then does a plain start.
 */
export async function isResumeImageStale(
  id: string,
  imageRef: string | undefined,
  onProgress: (p: PullProgress) => void
): Promise<boolean> {
  assertValidWorkspaceId(id);
  const found = await findContainerById(id);
  if (!found) return false;
  if (!shouldCheckResumeImage('container', found.State)) return false;

  const ref = imageRef?.trim() || RUNNER_IMAGE;
  // "Download the latest image" — a failed pull is swallowed into a cached
  // fallback by ensureImage, so we simply compare against whatever is local.
  await ensureImage(onProgress, ref);
  const localId = await inspectLocalImageId(ref);
  return needsRecreateForImage(found.ImageID, localId);
}

export function ping(): Promise<boolean> {
  // Two spans discriminate the open stall hypothesis (perf dogfood
  // 2026-08-14): the SYNC dispatch span measures only up to dockerode's
  // first await — the sole portion that can block the main loop (e.g. a
  // Windows named-pipe connect stalling inside libuv). The async span
  // measures the full daemon round trip. dispatch big → ping blocks the
  // loop; dispatch ~0 while the async span stretches → ping is a stall
  // victim. Caveat: a connect deferred to a later tick escapes the
  // dispatch span, so a small dispatch doesn't fully acquit npipe.
  return perfSpanAsync('claude_fleet.docker.ping', () =>
    perfSpan('claude_fleet.docker.ping_dispatch', () => pingInner())
  );
}

async function pingInner(): Promise<boolean> {
  try {
    await docker.ping();
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a workspace's container by its ULID. Returns the dockerode
 * container info object, or undefined if not present.
 */
async function findContainerById(
  id: string
): Promise<Docker.ContainerInfo | undefined> {
  const raw = await docker.listContainers({
    all: true,
    filters: { label: [`${ID_LABEL}=${id}`] }
  });
  return raw[0];
}

/** Whether the workspace's container exists and is running (not paused/stopped). */
export async function isContainerRunning(id: string): Promise<boolean> {
  return (await findContainerById(id))?.State === 'running';
}

/**
 * Live workspaces — those whose Docker container currently exists
 * (running or stopped). Does not include "deleted" workspaces (manifest
 * but no container); the IPC layer joins those in via workspace
 * manifests.
 *
 * Note: only minimal fields are populated here. The IPC layer overlays
 * the on-disk manifest (description, labels, color, env, etc.) on top.
 */
export async function listLiveWorkspaces(): Promise<Workspace[]> {
  const raw = await docker.listContainers({
    all: true,
    filters: { label: [FLEET_LABEL] }
  });
  const linkReady = gatewayServesLink();
  return raw
    .map((c): Workspace | null => {
      const id = c.Labels[ID_LABEL];
      const behind = !!id && isBehindGateway(id, c.NetworkSettings?.Networks);
      const name = c.Labels[NAME_LABEL] ?? c.Names[0]?.replace(/^\//, '') ?? '';
      // Containers without the id label are pre-migration; the migration
      // step removes them before this list is ever consulted.
      if (!id) return null;
      let state: Workspace['state'];
      if (c.State === 'running') state = 'running';
      else if (c.State === 'paused') state = 'paused';
      else state = 'stopped';
      return {
        id,
        name,
        labels: [],
        workspaceRoot: c.Labels[WORKSPACE_ROOT_LABEL] ?? '',
        workspaceSubdir: c.Labels[SUBDIR_LABEL] ?? '',
        kind: 'container',
        image: c.Image,
        authMode: 'oauth',
        env: { plain: {}, secretKeys: [] },
        // Placeholder; listAllWorkspaces overlays the manifest's mirror value.
        mirror: FACTORY_MIRROR,
        createdAt: c.Created * 1000,
        lastUsedAt: c.Created * 1000,
        state,
        containerId: c.Id,
        status: c.Status,
        sharedNetwork: onDefaultBridge({ networks: c.NetworkSettings?.Networks, networkMode: c.HostConfig?.NetworkMode }),
        gatewayMissing: !behind,
        linkMissing: behind && linkReady && c.Labels[LINK_LABEL] !== '1'
      };
    })
    .filter((w): w is Workspace => w !== null);
}

/**
 * Ensure `<userData>/claude-shared/.credentials.json` exists as a real
 * file on disk so Docker can file-bind it into an OAuth-mode container.
 * Docker refuses to file-bind a missing host path; if we let it auto-
 * create the missing inode it would become a directory, which would
 * make `claude`'s `read .credentials.json` fail. Touching an empty
 * file up front matches what `claude` would write on first OAuth
 * completion — the file is overwritten with real JSON the first time
 * a workspace logs in.
 */
export async function ensureSharedCredentialsFile(): Promise<string> {
  const filePath = sharedClaudeCredentialsPath();
  await mkdir(dirname(filePath), { recursive: true });
  const existing = await stat(filePath).catch(() => null);
  if (!existing) {
    await writeFile(filePath, '', 'utf8');
  }
  return filePath;
}

/**
 * Ensure the shared `remote-settings.json` exists so Docker can file-bind it
 * (Docker refuses to bind a missing host path). It starts empty: the first
 * OAuth workspace fetches the org's managed settings, the user approves the
 * gate once, and claude writes the fetched settings into this file in place —
 * after which every subsequent OAuth workspace finds them already on disk and
 * skips the gate. See `sharedRemoteSettingsPath` for the security rationale.
 */
export async function ensureSharedRemoteSettingsFile(): Promise<string> {
  const filePath = sharedRemoteSettingsPath();
  await mkdir(dirname(filePath), { recursive: true });
  const existing = await stat(filePath).catch(() => null);
  if (!existing) {
    await writeFile(filePath, '', 'utf8');
  }
  return filePath;
}

/**
 * The app-managed `mcpServers` entry seeded into every workspace's
 * `~/.claude.json` (#12). A user-scope entry is trusted (no approval gate,
 * unlike a project `.mcp.json`). It bridges claude's stdio MCP client to the
 * host socket inside the bound `/fleet/mcp` dir.
 *
 * It is a *reconnecting* loop, not a bare `socat`: the host owns the socket and
 * recreates it (new inode) on every app restart, and a paused container
 * survives that restart — so a one-shot socat would die with the old
 * connection and claude would mark the MCP server failed. The `forever` keeps
 * socat retrying the connect while the server is down (e.g. mid-restart); the
 * `while` restarts socat after an established connection drops. The MCP server
 * is stateless per-connection, so a reconnected socket serves tool calls
 * without re-initializing. (#18)
 */
function managedMcpServerEntry(mode: AppEndpointMode): {
  type: string;
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  // The bridge is a node script the host writes into the per-workspace MCP dir
  // (the one dir bind-mounted into exactly this container, #117), refreshed on
  // every app start — no runner-image rebuild to update it. It reconnects
  // forever and RE-SENDS unanswered requests after a reconnect: the previous
  // `{ printf token; exec cat; } | socat` pipeline silently ate the first
  // request written after a host-app restart (cat died on the SIGPIPE carrying
  // it), which presented as the "first MCP call of the session hangs forever".
  // Windows hosts listen on loopback TCP (a unix socket can't live on a
  // Windows path) with the first-line token as identity; unix hosts use the
  // per-workspace socket, where the path itself is the identity.
  const env: Record<string, string> = isWindows
    ? {
        CLAUDE_FLEET_MCP_TCP: `${appEndpointHost(mode)}:${mode === 'link' ? LINK_MCP_PORT : MCP_TCP_PORT}`,
        CLAUDE_FLEET_MCP_TOKEN_FILE: CONTAINER_MCP_TOKEN
      }
    : { CLAUDE_FLEET_MCP_UNIX: CONTAINER_MCP_SOCKET };
  return {
    type: 'stdio',
    command: 'node',
    args: [`${CONTAINER_MCP_DIR}/${CONTAINER_BRIDGE_FILENAME}`],
    env
  };
}

/** The fleet-state server alone, as an inline `--mcp-config` JSON string —
 *  what a knowledge-capture fork passes with `--strict-mcp-config` (#483 §5)
 *  so no other MCP server in the container's ~/.claude.json is loaded. */
export async function managedMcpConfigJson(workspaceId: string): Promise<string> {
  const entry = managedMcpServerEntry(await containerAppEndpointMode(workspaceId));
  // Capture forks pick their tool names (fleetTool), so only the new key.
  return JSON.stringify({ mcpServers: { [MCP_SERVER]: entry } });
}

/**
 * Whether the workspace's container is on its `ws-<id>` (D248). Only matters on
 * Windows, where app endpoints go through the gateway. No container ⇒ true: the
 * next one is created behind it.
 */
export async function containerBehindGateway(id: string): Promise<boolean> {
  if (!isWindows) return true;
  try {
    const info = await docker.getContainer(containerNameFor(id)).inspect();
    return isBehindGateway(id, info.NetworkSettings?.Networks);
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode === 404) return true;
    throw e;
  }
}

/** Whether the running gateway serves linked workspaces (CONTRACT v2); false while it isn't running. */
function gatewayServesLink(): boolean {
  try {
    return (getGateway().contract ?? 0) >= 2;
  } catch {
    return false;
  }
}

/** How the workspace's container reaches app endpoints on Windows: through its shim, through `cf-gateway`, or directly. */
export async function containerAppEndpointMode(id: string): Promise<AppEndpointMode> {
  if (!isWindows) return true;
  try {
    const info = await docker.getContainer(containerNameFor(id)).inspect();
    if (!isBehindGateway(id, info.NetworkSettings?.Networks)) return false;
    return info.Config.Labels?.[LINK_LABEL] === '1' ? 'link' : true;
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode === 404) return gatewayServesLink() ? 'link' : true;
    throw e;
  }
}

/**
 * Ensure the per-workspace `~/.claude.json` seed exists, bind-mounted at
 * `/home/fleet/.claude.json`. claude-code stores its onboarding/account
 * state there (NOT in `~/.claude`), so without persisting it every new
 * container re-runs the theme/trust/setup wizard even when the shared
 * credential is already valid. Seeding `hasCompletedOnboarding` plus trust
 * for the container's working directory skips that wizard. The onboarding/
 * account state is only seeded when the file is absent — once claude runs it
 * owns the file, so restarts and recreations keep the real accumulated state.
 *
 * The exception is the app-managed fleet-state entry (`managedMcpServers`: the
 * `fleet-state` key plus the legacy `claude-fleet-state` alias, #368):
 * that's our infrastructure, not user state, so we **reconcile it on every
 * call** (preserving every other key). This is what carries the reconnecting-
 * bridge fix (#18) onto workspaces created before it landed — when their
 * container is recreated, the stale one-shot `socat` command is rewritten —
 * without clobbering claude's accumulated state.
 *
 * `workingDir` is the in-container cwd (matches the container's WorkingDir);
 * claude keys trust acceptance by directory, so the seed must name it.
 */
export async function ensureWorkspaceClaudeJson(
  id: string,
  workingDir: string,
  mode?: AppEndpointMode
): Promise<string> {
  const filePath = workspaceClaudeJsonPath(id);
  await mkdir(dirname(filePath), { recursive: true });
  const desired = managedMcpServerEntry(mode ?? (await containerAppEndpointMode(id)));
  const existing = await readFile(filePath, 'utf8').catch(() => null);
  if (existing === null) {
    const seed = {
      hasCompletedOnboarding: true,
      projects: { [workingDir]: { hasTrustDialogAccepted: true } },
      mcpServers: managedMcpServers(desired)
    };
    await writeFile(filePath, JSON.stringify(seed, null, 2), 'utf8');
    return filePath;
  }
  // File exists (claude owns it). Reconcile ONLY our managed mcpServers entry,
  // leaving everything else byte-for-byte. Tolerate a malformed file — claude
  // will rewrite it; we never want to fault container creation on a parse error.
  try {
    const parsed = JSON.parse(existing) as {
      mcpServers?: Record<string, unknown>;
    };
    const managed = managedMcpServers(desired);
    const stale = Object.entries(managed).some(([k, v]) => JSON.stringify(parsed.mcpServers?.[k]) !== JSON.stringify(v));
    if (stale) {
      parsed.mcpServers = { ...(parsed.mcpServers ?? {}), ...managed };
      await writeFile(filePath, JSON.stringify(parsed, null, 2), 'utf8');
    }
  } catch {
    /* malformed claude.json — leave it untouched */
  }
  return filePath;
}

export function createWorkspace(spec: CreateWorkspaceInput): Promise<Workspace> {
  return perfSpanAsync('claude_fleet.docker.create', () => createWorkspaceInner(spec), { workspace_id: spec.id });
}

async function createWorkspaceInner(spec: CreateWorkspaceInput): Promise<Workspace> {
  assertValidWorkspaceId(spec.id);

  // Private folder (this container only) + shared folder (all containers).
  // Both live under the app-level fleet root and are created on demand.
  const privateDir = await fleetPrivateDir(spec.id);
  const sharedDir = await fleetSharedDir();
  await mkdir(privateDir, { recursive: true });
  await mkdir(sharedDir, { recursive: true });

  const claudeDir = workspaceClaudeDir(spec.id);
  await mkdir(claudeDir, { recursive: true });
  // #483 §5a: transcriptRetentionDays → ~/.claude/settings.json cleanupPeriodDays,
  // from the spec being created (its manifest isn't written until after create).
  await ensureContainerRetention(spec.id, effectiveCaptureSettings(spec).transcriptRetentionDays)
    .catch((e) => logError({ source: 'main', type: 'claude-retention', level: 'warn', message: String(e), workspaceId: spec.id }));
  const brokerDir = workspaceBrokerDir(spec.id);
  await mkdir(brokerDir, { recursive: true });

  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;

  const image = spec.image?.trim() || RUNNER_IMAGE;
  // Resolve the vault's current env at create-time; the merged env goes
  // straight to the container's `Env` array.
  // authMode 'endpoint': compile the registry entry to claude-code's env
  // contract (ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL/…, #250). Spread FIRST so
  // the vault's workspace env still overrides it. Resolved live — registry
  // edits/key rotation apply on next create.
  const backendVars = spec.authMode === 'endpoint' ? await endpointEnv(spec.endpointId) : {};
  if (backendVars.ANTHROPIC_BASE_URL) backendVars.ANTHROPIC_BASE_URL = containerEndpointUrl(backendVars.ANTHROPIC_BASE_URL);
  const workspaceEnv = await resolveWorkspaceEnv(spec.id);
  const resolvedEnv = applyGithubEnv(
    { ...backendVars, ...workspaceEnv },
    { stripPat: await githubPatStrip().catch(() => false), imagePath: await imagePathEnv(image) }
  );
  // D248: `ws-<id>` (internal) is the container's only network; the gateway is its only way out.
  const gateway = await getGateway().prepareWorkspace(spec.id, { dockerEnabled: spec.docker?.enabled === true });
  const endpointMode: AppEndpointMode = gateway.link ? 'link' : true;
  // Remote Control before the vault env, so a vault DISABLE_TELEMETRY still wins.
  const envArr = [
    'HOME=/home/fleet',
    ...remoteControlEnv(spec.remoteControl),
    ...Object.entries({ ...resolvedEnv, ...gateway.env }).map(([k, v]) => `${k}=${v}`)
  ];
  // Windows: the broker listens on TCP instead of a unix socket. The host
  // reaches it through the gateway's SNI listener (D257). Unlinked, the gateway
  // and anything else on `ws-<id>` can reach 7070; linked, it binds loopback
  // (CLAUDE_FLEET_BROKER_TCP_ADDR in the link env) and the shim dials it. The token stays either way.
  const brokerToken = isWindows ? newBrokerToken() : null;
  if (brokerToken) envArr.push(...(gateway.link ? [] : [`CLAUDE_FLEET_BROKER_TCP_PORT=${BROKER_TCP_PORT}`]), `${BROKER_TOKEN_ENV}=${brokerToken}`);
  const linkDir = gateway.link ? await issueWorkspaceLinkCert(app.getPath('userData'), spec.id) : null;
  envArr.push(...awsConfigEnv(resolvedEnv));

  // In-container cwd. Reused for the WorkingDir below and for seeding the
  // trust acceptance in ~/.claude.json (claude keys trust by directory).
  const workingDir = `/workspace/${spec.workspaceSubdir}`.replace(/\/$/, '') || '/workspace';

  const isPi = spec.harness === 'pi';
  if (isPi) {
    const contextLength = spec.endpointId ? (await getEndpoint(spec.endpointId))?.contextLength : undefined;
    envArr.push(...piContainerEnv({ workingDir, contextLength, encode: encodeClaudeProjectDir }));
  }

  const binds: string[] = [
    // Private per-container working dir. Only this container gets it mounted,
    // so other containers can't read files dropped here on the host.
    `${privateDir}:/workspace:rw`,
    // Shared scratch space, mounted into every container — write here for
    // other containers to read.
    `${sharedDir}:/shared:rw`,
    `${claudeDir}:/home/fleet/.claude:rw`,
    // The in-container broker creates its socket here. Bind-mounting
    // the *directory* (not the file) lets the broker create the
    // socket node on its own — Docker can't bind-mount a file that
    // doesn't exist yet on the host side.
    `${brokerDir}:/run/broker:rw`
  ];

  // Read-only state-DB MCP server (#12): bind this workspace's **own per-id**
  // socket DIR (`<userData>/mcp/<id>/`, not the parent and not the socket file)
  // so in-container claude can query sessions/events/cost via the `mcpServers`
  // entry seeded in ~/.claude.json below (a reconnecting socat stdio bridge).
  // Binding the per-id LEAF dir is load-bearing (#117): the container's mount
  // namespace then contains only its own `mcp.sock`, never a sibling's, and the
  // host derives an unspoofable caller id from which listener accepted the
  // connection. Binding the parent `<userData>/mcp/` would break both. Binding
  // the *directory* (not the socket file) — like the broker socket above —
  // means a socket the server recreates with a new inode on app restart is
  // still visible at the same container path, so a paused container's MCP
  // survives an app restart (#18). `:rw` because connecting to a Unix socket
  // needs write access — the read-only guarantee is the DB connection, not the
  // mount. The listener is created by `ensureWorkspaceSocket` (workspace:create
  // / startup); we mkdir here too so the bind has a host dir even if the server
  // hasn't started yet (the bridge reconnects until the socket appears).
  const mcpDir = mcpWorkspaceSocketDir(app.getPath('userData'), spec.id);
  await mkdir(mcpDir, { recursive: true });
  binds.push(mcpWorkspaceBind(app.getPath('userData'), spec.id));
  await writeGithubShim(githubShimDir(app.getPath('userData')));

  if (spec.docker?.enabled) {
    // Holds the proxy's socket, or on Windows the workspace's mTLS client cert (D240).
    const dir = dockerSocketDir(app.getPath('userData'), spec.id);
    await mkdir(dir, { recursive: true });
    binds.push(`${dir}:${CONTAINER_DOCKER_DIR}:rw`);
    envArr.push(...containerDockerEnv(dockerTransport(), appDockerPort(endpointMode, dockerTcpPort()), appEndpointHost(endpointMode)));
  }

  // The dir, not the file: an app update replaces the file (new inode).
  if (isPi) binds.push(`${dirname(await ensurePiExtension(app.getPath('userData')))}:${CONTAINER_PI_DIR}:ro`);

  // Persist + pre-complete onboarding. ~/.claude.json lives in $HOME,
  // outside the .claude bind, so without this every new container re-runs
  // the onboarding wizard. Applies to all auth modes — the trust/setup
  // wizard isn't OAuth-specific.
  const claudeJson = await ensureWorkspaceClaudeJson(spec.id, workingDir, endpointMode);
  binds.push(`${claudeJson}:/home/fleet/.claude.json:rw`);

  // OAuth mode: file-bind the shared credentials file on top of the
  // per-workspace .claude dir. Docker layers this file bind over the
  // dir bind, so reads/writes of `/home/fleet/.claude/.credentials.json`
  // hit the shared host file. First OAuth workspace populates it on
  // login; every subsequent OAuth workspace sees an already-valid
  // credentials file and skips the browser dance. Token refresh in any
  // workspace updates the shared file in place.
  //
  // The same pattern shares `remote-settings.json` (the org's managed
  // settings claude fetches): approving the "Managed settings require
  // approval" gate once writes the fetched settings into the shared file,
  // so every subsequent OAuth workspace already has them on disk and skips
  // the gate. claude re-fetches each start and still re-prompts if the org
  // changes the settings, so this shares the approval without suppressing
  // genuine changes.
  // 'apikey' and 'endpoint' modes get no Anthropic credential file — env only (#250).
  if (spec.authMode === 'oauth') {
    const sharedCreds = await ensureSharedCredentialsFile();
    binds.push(`${sharedCreds}:/home/fleet/.claude/.credentials.json:rw`);
    const sharedRemoteSettings = await ensureSharedRemoteSettingsFile();
    binds.push(`${sharedRemoteSettings}:/home/fleet/.claude/remote-settings.json:rw`);
  }

  const mountCtx = {
    ownId: spec.id,
    userData: app.getPath('userData'),
    fleetRoot: await getFleetRoot(),
    docker: await dockerSocketDirs()
  };
  const network = gateway.network;
  const hostCfg: Docker.HostConfig = {
    Binds: binds,
    NetworkMode: network,
    // Mounts, not Binds strings: Windows drive letters make host:ctr:ro ambiguous,
    // and Binds silently creates a missing host dir as root.
    Mounts: [
      ...(await toDockerMounts(spec.mounts, mountCtx)),
      githubShimMount(app.getPath('userData')),
      // This container's own link cert dir only (D279).
      ...(linkDir ? [{ Type: 'bind' as const, Source: linkDir, Target: CONTAINER_LINK_DIR, ReadOnly: true }] : [])
    ],
    AutoRemove: false,
    // Survive a host reboot / docker daemon restart: bring the container
    // back automatically so its broker re-launches and the user can resume
    // sessions from disk (transcripts + broker_sessions mapping persist).
    // `unless-stopped` (not `always`) respects an explicit `workspace:stop`
    // — a deliberately stopped workspace stays down across reboots; only
    // ones that were running when the daemon went away come back.
    RestartPolicy: { Name: 'unless-stopped' }
  };
  if (spec.resources?.cpus) hostCfg.NanoCpus = Math.round(spec.resources.cpus * 1e9);
  if (spec.resources?.memoryMb) hostCfg.Memory = spec.resources.memoryMb * 1024 * 1024;

  // Cleared first so a failed create never leaves a stale token beside an older container.
  const tokenPath = workspaceBrokerTokenPath(spec.id);
  await clearBrokerToken(tokenPath);
  const created = await docker.createContainer({
    name: containerNameFor(spec.id),
    Image: image,
    User: `${uid}:${gid}`,
    Tty: true,
    OpenStdin: true,
    StdinOnce: false,
    WorkingDir: workingDir,
    Env: envArr,
    Labels: {
      [FLEET_LABEL]: 'true',
      [ID_LABEL]: spec.id,
      [NAME_LABEL]: spec.name,
      [SUBDIR_LABEL]: spec.workspaceSubdir,
      [WORKSPACE_ROOT_LABEL]: privateDir,
      ...(gateway.link ? { [LINK_LABEL]: '1' } : {})
    },
    HostConfig: hostCfg,
    NetworkingConfig: { EndpointsConfig: { [network]: {} } }
  });
  // A failed write falls back to reading the token from the container's env.
  if (brokerToken) {
    await writeBrokerToken(tokenPath, brokerToken).catch((e: unknown) =>
      logError({ source: 'main', level: 'warn', type: 'broker-token', message: String(e), workspaceId: spec.id }));
  }
  await recordEnvAppliedQuietly(spec.id, workspaceEnv);

  await created.start();
  await gatewayWorkspaceUpQuietly(spec.id, spec.network);
  // An older or custom image would otherwise only fail inside the terminal.
  if (isPi && (await runInWorkspace(spec.id, 'command -v pi')).exitCode !== 0) {
    await created.remove({ force: true });
    throw new Error(PI_NOT_IN_IMAGE_MESSAGE);
  }
  const info = await created.inspect();
  const createdAt = Date.parse(info.Created);
  return {
    id: spec.id,
    name: spec.name,
    labels: [],
    workspaceRoot: privateDir,
    workspaceSubdir: spec.workspaceSubdir,
    kind: 'container',
    image,
    authMode: spec.authMode,
    env: spec.env,
    resources: spec.resources,
    // Placeholder; the ipc create handler overlays the full spec's mirror.
    mirror: FACTORY_MIRROR,
    createdAt,
    lastUsedAt: createdAt,
    state: 'running',
    containerId: info.Id,
    status: info.State.Status
  };
}

/**
 * Start the (live) workspace by id. Returns the container id if it exists
 * (whether it was already running, paused, or stopped), or null if no
 * container has that ULID label and the caller should recreate from the
 * spec. Paused containers are unpaused; stopped containers are started.
 */
export function startWorkspace(id: string): Promise<string | null> {
  return perfSpanAsync('claude_fleet.docker.start', () => startWorkspaceInner(id), { workspace_id: id });
}

async function startWorkspaceInner(id: string): Promise<string | null> {
  assertValidWorkspaceId(id);
  const found = await findContainerById(id);
  if (!found) return null;

  const behind = isBehindGateway(id, found.NetworkSettings?.Networks);
  if (!behind) await joinWorkspaceNetworkQuietly(id, found);
  if (found.Labels?.[LINK_LABEL] === '1') await reissueLinkCertQuietly(id);
  const c = docker.getContainer(found.Id);
  if (found.State === 'paused') {
    try {
      await c.unpause();
    } catch (err: unknown) {
      if ((err as { statusCode?: number }).statusCode !== 409) throw err;
    }
  } else if (found.State !== 'running') {
    try {
      await c.start();
    } catch (err: unknown) {
      if ((err as { statusCode?: number }).statusCode !== 304) throw err;
    }
  }
  if (behind) await gatewayWorkspaceUpQuietly(id);
  return found.Id;
}

/** A fresh 30-day link cert at every start (D279); a failure leaves the previous one in place. */
async function reissueLinkCertQuietly(id: string): Promise<void> {
  try {
    await issueWorkspaceLinkCert(app.getPath('userData'), id);
  } catch (e) {
    logError({ source: 'main', level: 'warn', type: 'gateway-link-tls', message: `link certificate reissue failed: ${String(e)}`, workspaceId: id });
  }
}

/** Applies direct mode and pushes gateway state; a gateway failure is logged, not thrown, so the workspace still starts. */
async function gatewayWorkspaceUpQuietly(id: string, network?: WorkspaceNetwork): Promise<void> {
  try {
    const net = network ?? (await readWorkspaceManifest(id))?.network;
    await getGateway().ensureRunning();
    await getGateway().workspaceUp(id, net);
  } catch (e) {
    logError({ source: 'main', level: 'warn', type: 'gateway', message: String(e), workspaceId: id });
  }
}

async function joinWorkspaceNetworkQuietly(id: string, found: Docker.ContainerInfo): Promise<void> {
  try {
    await connectWorkspaceNetwork(networkDocker, id, { id: found.Id, networks: found.NetworkSettings?.Networks });
  } catch (e) {
    logError({ source: 'main', level: 'warn', type: 'workspace-network', message: String(e), workspaceId: id });
  }
  await joinOwnedNetworksQuietly(id, found.Id, found.NetworkSettings?.Networks);
}

/** Networks the workspace created through its Docker proxy, so compose service names resolve from it (D226). */
async function joinOwnedNetworksQuietly(id: string, containerId: string, attached?: Record<string, unknown>): Promise<void> {
  try {
    const owned = await docker.listNetworks({ filters: { label: [`${OWNER_LABEL}=${id}`] } });
    for (const n of owned) {
      if (attached && n.Name in attached) continue;
      await docker.getNetwork(n.Id).connect({ Container: containerId }).catch((e: { statusCode?: number }) => {
        if (e.statusCode !== 403) throw e;
      });
    }
  } catch (e) {
    logError({ source: 'main', level: 'warn', type: 'workspace-network', message: String(e), workspaceId: id });
  }
}

async function workspaceIdOf(containerId: string): Promise<string | undefined> {
  try {
    return (await docker.getContainer(containerId).inspect()).Config.Labels?.[ID_LABEL];
  } catch {
    return undefined;
  }
}

/** Stops the containers a workspace started through its Docker proxy. */
async function stopOwnedQuietly(containerId: string): Promise<void> {
  const id = await workspaceIdOf(containerId);
  if (!id) return;
  try {
    for (const message of await stopOwnedContainers(ownedDocker, id)) {
      logError({ source: 'main', level: 'warn', type: 'docker-owned-stop', message, workspaceId: id });
    }
  } catch (e) {
    logError({ source: 'main', level: 'warn', type: 'docker-owned-stop', message: String(e), workspaceId: id });
  }
}

export function ownedDockerCounts(id: string): Promise<OwnedCounts> {
  assertValidWorkspaceId(id);
  return countOwned(ownedDocker, id);
}

/**
 * Startup: a container behind the gateway gets its mode applied and state
 * pushed; an older one is attached to `fleet-<id>` without a restart until it's
 * recreated. Missing container ⇒ no-op.
 */
export async function joinWorkspaceNetwork(id: string): Promise<void> {
  assertValidWorkspaceId(id);
  const found = await findContainerById(id);
  if (!found) return;
  if (isBehindGateway(id, found.NetworkSettings?.Networks)) await gatewayWorkspaceUpQuietly(id);
  else await joinWorkspaceNetworkQuietly(id, found);
}

/**
 * Pause a running container. All processes are suspended (cgroups freezer);
 * the container state remains "live" and recoverable via startWorkspace.
 */
export function pauseWorkspace(containerId: string): Promise<void> {
  return perfSpanAsync('claude_fleet.docker.pause', () => pauseWorkspaceInner(containerId));
}

async function pauseWorkspaceInner(containerId: string): Promise<void> {
  await stopOwnedQuietly(containerId);
  const c = docker.getContainer(containerId);
  try {
    await c.pause();
  } catch (err: unknown) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status !== 409 && status !== 404) throw err;
  }
}

export function stopWorkspace(containerId: string): Promise<void> {
  return perfSpanAsync('claude_fleet.docker.stop', () => stopWorkspaceInner(containerId));
}

async function stopWorkspaceInner(containerId: string): Promise<void> {
  await stopOwnedQuietly(containerId);
  const c = docker.getContainer(containerId);
  try {
    await c.stop({ t: 5 });
  } catch (err: unknown) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status !== 304 && status !== 404) throw err;
  }
}

export interface RemoveWorkspaceOpts {
  /** When true, also wipe the host-side state dir (manifest + .claude + broker). */
  deleteState?: boolean;
  /**
   * Workspace ULID. Required to delete the state dir of a *saved* workspace
   * (one with no live container) — without a container we can't recover the
   * id from a label. Live-path callers may omit it; the id is then read from
   * the container's ID_LABEL.
   */
  id?: string;
}

export async function removeWorkspace(
  containerId: string,
  opts: RemoveWorkspaceOpts = {}
): Promise<void> {
  // Prefer the caller-supplied ULID (the only way to identify a saved
  // workspace, whose container no longer exists). Fall back to the
  // container's label for live-path callers that pass only a containerId.
  let id = opts.id;
  if (opts.deleteState && !id && containerId) {
    try {
      const info = await docker.getContainer(containerId).inspect();
      id = info.Config.Labels?.[ID_LABEL];
    } catch (err: unknown) {
      if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    }
  }

  // Remove the container. Prefer the explicit ref; otherwise derive the name
  // from the id (a saved workspace has none, so this 404s harmlessly).
  const ref = containerId || (id ? containerNameFor(id) : undefined);
  if (ref) {
    try {
      await docker.getContainer(ref).remove({ force: true });
    } catch (err: unknown) {
      if ((err as { statusCode?: number }).statusCode !== 404) throw err;
    }
  }

  if (opts.deleteState && id) {
    const wsId = id;
    try {
      const images = await imageStoreFor(wsId).list();
      for (const message of await removeOwnedObjects(ownedDocker, wsId, images)) {
        logError({ source: 'main', level: 'warn', type: 'docker-owned-remove', message, workspaceId: wsId });
      }
    } catch (e) {
      logError({ source: 'main', level: 'warn', type: 'docker-owned-remove', message: String(e), workspaceId: wsId });
    }
    await removeWorkspaceNetwork(networkDocker, id).catch((e) =>
      logError({ source: 'main', level: 'warn', type: 'workspace-network', message: String(e), workspaceId: id }));
    await getGateway().workspaceRemoved(id).catch((e) =>
      logError({ source: 'main', level: 'warn', type: 'gateway-network', message: String(e), workspaceId: id }));
    await rm(workspaceStateDir(id), { recursive: true, force: true });
    try {
      removeWorkspaceLinkDir(app.getPath('userData'), id);
    } catch (e) {
      logError({ source: 'main', level: 'warn', type: 'gateway-link-tls', message: String(e), workspaceId: id });
    }
  }
}

export interface PtyHandle {
  stream: Duplex;
  /** Resolves `true` when the resize reached the PTY. Backends that cannot
   *  tell (the broker speaks a fire-and-forget RPC) resolve `void`, which the
   *  IPC layer treats as "assume delivered" — only an explicit `false` is a
   *  reported drop. See ipc.ts's `pty:resize` and #268. */
  resize: (cols: number, rows: number) => Promise<void | boolean>;
  /** Size the PTY actually holds, when the backend can report it. Used by the
   *  width-agreement sweep to catch a divergence that no failed call
   *  announced — e.g. a resize lost in the ConPTY → wsl.exe → in-distro pty
   *  relay. Undefined on backends with no way to read it back. */
  getSize?: () => { cols: number; rows: number } | undefined;
  /** Unwire this host connection but leave the broker session (claude) alive. */
  detach: () => void;
  /**
   * Terminate the broker session entirely — kills the PTY (claude) and drops
   * the session from the broker's map. Used by the loadout reload, which then
   * re-attaches the same session id with `--resume` so the same tab picks the
   * conversation back up with the freshly-installed config. (#16)
   */
  close: () => Promise<void>;
  /** Why the stream ended, when the backend knows; read after `end`. */
  endReason?: () => PtyEndReason | undefined;
  /** The host restarted the session after this stream had already ended. Remote only. */
  onRestarted?: (fn: () => void) => void;
}

const HOST_CHANNEL = 1;
// Reattach race backoff: how many times / how often to retry an ATTACH that
// fails "already attached" while the broker reaps a dead prior connection.
// ~3s total covers the unpause-reap window with margin (see attachPty).
const REATTACH_RETRIES = 12;
const REATTACH_RETRY_MS = 250;

/**
 * Resolve only once the workspace's broker answers a `LIST` (#119). Committee
 * unpause uses this so a later `post` (#120) never lands in a *frozen* broker:
 * `docker unpause` (startWorkspace) has thawed the container by the time we
 * poll, but the broker (PID 1) may take a moment to resume servicing RPCs.
 * We retry on the same backoff the reattach race uses.
 *
 * A frozen broker still *accepts* a socket connect (the kernel parks it in the
 * listen backlog) but never answers — so `ready()` succeeding is not enough;
 * the authoritative signal is a `LIST` reply. Each attempt is bounded by a
 * short timeout so a genuinely-stuck broker can't burn the full 30s RPC budget
 * per try (the late reply is swallowed to avoid an unhandled rejection).
 */
export async function waitForBrokerReady(workspaceId: string): Promise<void> {
  const endpoint = await brokerEndpoint(workspaceId);
  const PER_ATTEMPT_MS = 1500;
  let lastErr: unknown;
  for (let i = 0; i < REATTACH_RETRIES; i++) {
    const client = new BrokerClient(endpoint);
    try {
      await client.ready();
      const listed = client.listSessions();
      listed.catch(() => {}); // swallow a late rejection if we time out first
      await Promise.race([
        listed,
        new Promise((_, reject) => setTimeout(() => reject(new Error('broker LIST timed out')), PER_ATTEMPT_MS))
      ]);
      return; // broker is servicing RPCs again
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, REATTACH_RETRY_MS));
    } finally {
      client.close();
    }
  }
  throw new Error(
    `broker for ${workspaceId} did not become ready after unpause: ${(lastErr as Error)?.message ?? String(lastErr)}`
  );
}

/**
 * Inject `text` into the workspace's single live session as if typed (committee
 * `post`, #120). A **transient** attach: LIST → guard → ATTACH → INPUT → DETACH,
 * so we hold the broker's one-writer slot only for the keystroke. We deliberately
 * do NOT read the session's output stream — the committee reads replies from the
 * state DB via `collect`, so output capture never depends on this attach. INPUT
 * is dropped on an unattached channel, hence the ATTACH; frame order on the one
 * socket guarantees the broker processes INPUT before the following DETACH.
 *
 * If a human is viewing the expert (renderer holds the session's writer), the
 * ATTACH is rejected `already attached`; we retry on the reattach backoff, then
 * fail — a watched expert can't be posted to in v1 (documented limitation).
 */
export async function committeePost(
  workspaceId: string,
  text: string
): Promise<{ brokerSessionId: string }> {
  const client = new BrokerClient(await brokerEndpoint(workspaceId));
  try {
    await client.ready();
    const alive = (await client.listSessions()).filter((s) => s.alive && !s.shell);
    if (alive.length === 0) {
      throw new Error(`expert ${workspaceId} has no live session yet — open/attach it before posting`);
    }
    if (alive.length > 1) {
      throw new Error(
        `expert ${workspaceId} has ${alive.length} live sessions; committee post requires a single-tab expert (v1)`
      );
    }
    const brokerSessionId = alive[0].id;
    let resp = await client.attachSession(brokerSessionId, HOST_CHANNEL);
    for (let i = 0; i < REATTACH_RETRIES && !resp.ok && /already attached/i.test(resp.error ?? ''); i++) {
      await new Promise((r) => setTimeout(r, REATTACH_RETRY_MS));
      resp = await client.attachSession(brokerSessionId, HOST_CHANNEL);
    }
    if (!resp.ok) {
      throw new Error(`committee post could not attach expert ${workspaceId}: ${resp.error}`);
    }
    await injectAndSubmit((chunk) => client.sendInput(HOST_CHANNEL, Buffer.from(chunk, 'utf8')), text);
    await client.detachChannel(HOST_CHANNEL).catch(() => undefined);
    return { brokerSessionId };
  } finally {
    client.close();
  }
}

// ── Fresh automation sessions (#407 Phase 4) ────────────────────────────────
// A distinct channel from HOST_CHANNEL so a cleanup never collides with a
// concurrent committee/automation live post.
const HEADLESS_CHANNEL = 7;

export async function spawnHeadless(workspaceId: string, sessionId: string, args: string[]): Promise<void> {
  const container = await docker.getContainer(containerNameFor(workspaceId)).inspect();
  if (containerRunsPi(container.Config.Env)) {
    throw new Error("This workspace runs Pi; an automation can only start a fresh session in a Claude Code workspace.");
  }
  const client = new BrokerClient(await brokerEndpoint(workspaceId));
  try {
    await client.ready();
    const r = await client.createSession(sessionId, 120, 40, args);
    if (!r.ok) throw new Error(`could not start a fresh session: ${r.error ?? 'unknown broker error'}`);
  } finally {
    client.close();
  }
}

export async function headlessState(workspaceId: string, sessionId: string): Promise<'alive' | 'ended' | 'missing'> {
  const client = new BrokerClient(await brokerEndpoint(workspaceId));
  try {
    await client.ready();
    const s = (await client.listSessions()).find((x) => x.id === sessionId);
    return s ? (s.alive ? 'alive' : 'ended') : 'missing';
  } finally {
    client.close();
  }
}

export async function closeHeadless(workspaceId: string, sessionId: string): Promise<void> {
  const client = new BrokerClient(await brokerEndpoint(workspaceId));
  try {
    await client.ready();
    const r = await client.attachSession(sessionId, HEADLESS_CHANNEL);
    if (r.ok) await client.closeChannel(HEADLESS_CHANNEL);
  } catch {
    // best effort: an already-closed session is fine
  } finally {
    client.close();
  }
}

/** Fire-and-forget the resume usage signal (#207) off the attach path: the
 *  write must never delay or fail a CREATE/attach, so a rejection is logged,
 *  not thrown. */
export function recordResumeUsageQuietly(workspaceId: string, sessionId: string): void {
  void recordUsageEvent({ workspaceId, sessionId, kind: 'resumed' }).catch((e: unknown) =>
    logError({ source: 'main', level: 'warn', type: 'usage-record-failed', message: String(e), workspaceId })
  );
}

/** Record the vault's resolved env for observability, matching
 *  ensureContainerRetention's containment: a disk error here must never
 *  abort container create, so a rejection is logged, not thrown. */
export function recordEnvAppliedQuietly(workspaceId: string, env: Record<string, string>): Promise<void> {
  return recordEnvApplied(workspaceId, env).catch((e: unknown) =>
    logError({ source: 'main', type: 'env-applied-record-failed', level: 'warn', message: String(e), workspaceId })
  );
}

/**
 * Open a terminal session against the in-container broker.
 *
 * Broker socket lives in the host state dir keyed by workspace id. We
 * resolve the id from the container's `com.claude-fleet.id` label.
 */
export function attachPty(
  containerId: string,
  sessionId: string,
  cols: number,
  rows: number,
  resumeOf?: string,
  opts?: { shell?: boolean }
): Promise<PtyHandle> {
  return perfSpanAsync('claude_fleet.docker.attach_pty', () => attachPtyInner(containerId, sessionId, cols, rows, resumeOf, opts?.shell === true), { session_id: sessionId });
}

// A broker without STATUS never answers it; don't wait out the 30 s RPC budget.
const SHELL_PROBE_MS = 3_000;

async function brokerHasFeature(client: BrokerClient, feature: string): Promise<boolean> {
  const st = client.status();
  st.catch(() => undefined);
  const r = await Promise.race([st, new Promise<null>((res) => setTimeout(() => res(null), SHELL_PROBE_MS))]);
  return r?.features?.includes(feature) === true;
}

const brokerHasShell = (client: BrokerClient): Promise<boolean> => brokerHasFeature(client, FEATURE_SHELL);

/** Throws BROWSER_TOO_OLD unless the workspace's broker accepts `DIAL {host}`. */
export async function assertBrowserSupported(workspaceId: string): Promise<void> {
  const client = new BrokerClient(await brokerEndpoint(workspaceId));
  try {
    await client.ready();
    if (!(await brokerHasFeature(client, FEATURE_DIAL_HOST))) throw new Error(BROWSER_TOO_OLD);
  } finally {
    client.close();
  }
}

/** The workspace container's network attachments and the networks labelled as owned by it (browser DIAL scope). */
export async function workspaceNetworkFacts(workspaceId: string): Promise<{ attachments: AttachmentFact[]; networks: NetworkFact[] }> {
  const info = await docker.getContainer(containerNameFor(workspaceId)).inspect();
  const attachments: AttachmentFact[] = Object.entries(info.NetworkSettings?.Networks ?? {}).map(([name, n]) => ({
    name,
    networkId: n.NetworkID,
    gateway: n.Gateway || undefined,
    ipv6Gateway: n.IPv6Gateway || undefined
  }));
  const list = await docker.listNetworks({ filters: { label: [`${OWNER_LABEL}=${workspaceId}`] } });
  const networks: NetworkFact[] = list.map((n) => ({
    id: n.Id,
    name: n.Name,
    labels: n.Labels ?? {},
    ipam: (n.IPAM?.Config ?? []).map((c) => ({ subnet: c.Subnet, gateway: c.Gateway }))
  }));
  return { attachments, networks };
}

/** The gateway's address on `ws-<id>` for a workspace behind it (browser upstream, D259); null when it isn't behind the gateway. */
export async function browserGatewayRoute(workspaceId: string): Promise<GatewayRoute> {
  const info = await docker.getContainer(containerNameFor(workspaceId)).inspect();
  if (!isBehindGateway(workspaceId, info.NetworkSettings?.Networks)) return null;
  if (info.Config.Labels?.[LINK_LABEL] === '1') return { address: null, link: true };
  const ws = await docker.getNetwork(wsNetworkName(workspaceId)).inspect().catch(() => null);
  return { address: containerIpOn(ws, GATEWAY_CONTAINER, GATEWAY_CONTAINER) };
}

/** Throws SHELL_TOO_OLD unless the workspace's broker accepts `CREATE {shell: true}`. */
export async function assertShellSupported(workspaceId: string): Promise<void> {
  const client = new BrokerClient(await brokerEndpoint(workspaceId));
  try {
    await client.ready();
    if (!(await brokerHasShell(client))) throw new Error(SHELL_TOO_OLD);
  } finally {
    client.close();
  }
}

async function attachPtyInner(
  containerId: string,
  sessionId: string,
  cols: number,
  rows: number,
  resumeOf: string | undefined,
  shell: boolean
): Promise<PtyHandle> {
  const c = docker.getContainer(containerId);
  const info = await c.inspect();
  const workspaceId = info.Config.Labels?.[ID_LABEL];
  if (!workspaceId) {
    throw new Error(`container ${containerId} is missing ${ID_LABEL} label`);
  }
  perfSetSpanContext({ workspaceId });

  const viaGateway = isWindows && isBehindGateway(workspaceId, info.NetworkSettings?.Networks);
  if (viaGateway) await getGateway().ensureRunning();
  const endpoint = await brokerEndpointFromInfo(workspaceId, info);
  let client: BrokerClient;
  try {
    if (viaGateway) {
      client = await readyThroughGateway(() => new BrokerClient(endpoint));
    } else {
      client = new BrokerClient(endpoint);
      await client.ready().catch((e: unknown) => {
        client.close();
        throw e;
      });
    }
  } catch (err) {
    throw new Error(
      `broker not reachable at ${describeEndpoint(endpoint)}: ${(err as Error).message}. ` +
        (viaGateway ? `The workspace's link to the network gateway isn't up.` : `Is the runner image new enough to include the broker?`)
    );
  }

  // CRITICAL: wire the stream BEFORE sending ATTACH so HISTORY frames
  // aren't dropped. See the long comment block on this function in
  // earlier iterations — kept terse here since the constraint hasn't
  // changed but the rest of the function got smaller.
  const stream = brokerPtyStream(client, HOST_CHANNEL);

  let attachResp = await client.attachSession(sessionId, HOST_CHANNEL);

  // Reattach race (#18): when the previous app instance vanished (pause → quit
  // → reopen → resume), the broker may still hold the dead connection's
  // attachment — its read loop only reaps it on unpause, just as we reconnect.
  // The broker rejects the legitimate reattach as "already attached" (#89's
  // concurrent-attach guard, correct for a genuinely-live second client). The
  // reap completes within ms of unpause, so retry briefly to win that race
  // rather than fail. A truly-live second client keeps failing → gives up.
  for (
    let i = 0;
    i < REATTACH_RETRIES && !attachResp.ok && /already attached/i.test(attachResp.error ?? '');
    i++
  ) {
    await new Promise((r) => setTimeout(r, REATTACH_RETRY_MS));
    attachResp = await client.attachSession(sessionId, HOST_CHANNEL);
  }

  if (shell && !attachResp.ok && /no such session/i.test(attachResp.error ?? '')) {
    // An old broker ignores `shell` and would start claude.
    const createResp = (await brokerHasShell(client))
      ? await client.createSession(sessionId, cols, rows, undefined, { shell: true })
      : { ok: false, error: SHELL_TOO_OLD };
    if (!createResp.ok) {
      stream.destroy();
      client.close();
      throw new Error(createResp.error === SHELL_TOO_OLD ? SHELL_TOO_OLD : `broker CREATE failed: ${createResp.error}`);
    }
    attachResp = await client.attachSession(sessionId, HOST_CHANNEL);
  } else if (!attachResp.ok && /no such session/i.test(attachResp.error ?? '')) {
    // Resume only matters at CREATE time — if the broker already has this
    // session alive (reattach after an app restart where the broker kept
    // claude running), ATTACH succeeds above and the resume args are
    // correctly ignored: we must not spawn a second claude.
    //
    // Session identity (#195): the claude UUID this CREATE will run under is
    // decided HERE — resumeOf when resuming, else a host-generated UUID passed
    // as `--session-id`. The broker→claude mapping is learned before the
    // spawn instead of guessed later from JSONL appearance order (the old
    // pending-attach FIFO could pair a new JSONL with the wrong tab, and a
    // wrong row makes a later tab Refresh silently resume a different
    // conversation). Learning is deliberately NOT done on the plain-ATTACH
    // path above: an already-live claude keeps whatever id it already has.
    // The broker lost the session (container restart): resume the tab's last
    // conversation rather than starting a blank claude.
    resumeOf = await autoResumeOf(workspaceId, sessionId, resumeOf, false);
    const claudeSessionId = resumeOf ?? randomUUID();
    const { mode, previous } = await recordBrokerSessionMapping(workspaceId, sessionId, claudeSessionId);
    if (mode === 'deferred') {
      // Re-CREATE of a tab that still holds a real conversation, onto a fresh
      // (not-yet-written) session id. Parked until it produces a transcript so
      // a session that never gets used can't black-hole the tab (#170).
      logError({
        source: 'main',
        type: 'mapping-deferred',
        level: 'info',
        message: `broker ${sessionId} parked → ${claudeSessionId} at CREATE (awaiting transcript; keeping ${previous})`,
        workspaceId,
        extra: { brokerSessionId: sessionId, pending: claudeSessionId, keeping: previous }
      });
    } else if (previous && previous !== claudeSessionId) {
      logError({
        source: 'main',
        type: 'mapping-remapped',
        level: 'warn',
        message: `broker ${sessionId} remapped ${previous} → ${claudeSessionId} at CREATE`,
        workspaceId,
        extra: { brokerSessionId: sessionId, from: previous, to: claudeSessionId }
      });
    } else if (!previous) {
      logError({
        source: 'main',
        type: 'mapping-learned',
        level: 'info',
        message: `paired ${claudeSessionId} with broker ${sessionId} at CREATE (${resumeOf ? 'resume' : 'session-id'})`,
        workspaceId,
        extra: { claudeSessionId, brokerSessionId: sessionId, how: resumeOf ? 'resume' : 'session-id' }
      });
    }
    learnMirrorMapping(workspaceId, sessionId, claudeSessionId);
    if (resumeOf) recordResumeUsageQuietly(workspaceId, resumeOf);
    const agentEnv = info.Config.Env ?? [];
    let createArgs = claudeCreateArgs(resumeOf, claudeSessionId);
    if (containerRunsPi(agentEnv)) {
      createArgs = piContainerArgs(agentEnv, claudeSessionId);
      await ensurePiExtension(app.getPath('userData')); // this app version's copy
    }
    const createResp = await client.createSession(
      sessionId,
      cols,
      rows,
      createArgs
    );
    if (!createResp.ok) {
      stream.destroy();
      client.close();
      throw new Error(`broker CREATE failed: ${createResp.error}`);
    }
    attachResp = await client.attachSession(sessionId, HOST_CHANNEL);
  }
  if (!attachResp.ok) {
    stream.destroy();
    client.close();
    throw new Error(`broker ATTACH failed: ${attachResp.error}`);
  }

  return {
    stream,
    resize: async (newCols, newRows) => {
      client.sendResize(HOST_CHANNEL, newCols, newRows);
    },
    detach: () => {
      void client.detachChannel(HOST_CHANNEL).catch(() => undefined);
      stream.destroy();
      client.close();
    },
    close: async () => {
      // CLOSE kills the PTY and drops the session (broker server.go: FrameClose
      // → mgr.Close(id)). Must go through this attached client — the broker only
      // honors CLOSE on a channel this connection actually holds.
      await client.closeChannel(HOST_CHANNEL).catch(() => undefined);
      stream.destroy();
      client.close();
    }
  };
}

/**
 * Read the last `tailLines` of the container's stdout/stderr. Used as
 * diagnostic context when attachPty fails. Returns empty string on any
 * error — never let this mask the underlying failure.
 */
export async function getBrokerLogs(
  containerId: string,
  tailLines = 100
): Promise<string> {
  try {
    const c = docker.getContainer(containerId);
    const buf = await c.logs({
      stdout: true,
      stderr: true,
      tail: tailLines,
      timestamps: true,
      follow: false,
    });
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Run a shell command inside a workspace's (running) container and capture its
 * combined output + exit code. Used by the loadout run layer (#16) for a
 * loadout's setup `scripts`. Runs `sh -lc <command>` as the container user in
 * `/workspace`. Throws if the container isn't found/running.
 */
export async function runInWorkspace(
  workspaceId: string,
  command: string
): Promise<{ exitCode: number; output: string }> {
  const found = await findContainerById(workspaceId);
  if (!found) throw new Error(`no container for workspace ${workspaceId}`);
  const container = docker.getContainer(found.Id);
  const exec = await container.exec({
    Cmd: ['sh', '-lc', command],
    WorkingDir: '/workspace',
    AttachStdout: true,
    AttachStderr: true
  });
  const stream = await exec.start({ hijack: true, stdin: false });
  let output = '';
  await new Promise<void>((resolve, reject) => {
    const sink = new Writable({
      write(chunk, _enc, cb) {
        output += chunk.toString('utf8');
        cb();
      }
    });
    container.modem.demuxStream(stream, sink, sink);
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  const info = await exec.inspect();
  return { exitCode: info.ExitCode ?? -1, output };
}

/**
 * Read one file out of a workspace's running container as bytes (image tabs).
 * `script` gets the path as `$1` and `maxBytes` as `$2` (never interpolated)
 * and runs in the container's working directory; a nonzero exit is handed to
 * `onExit` to name the failure.
 */
export async function readContainerFile(
  workspaceId: string,
  path: string,
  maxBytes: number,
  script: string,
  onExit: (exitCode: number, stderr: string) => Error
): Promise<Buffer> {
  const found = await findContainerById(workspaceId);
  if (!found) throw new Error('The workspace container is not running');
  const container = docker.getContainer(found.Id);
  const exec = await container.exec({
    Cmd: ['sh', '-c', script, 'sh', path, String(maxBytes)],
    AttachStdout: true,
    AttachStderr: true
  });
  const stream = await exec.start({ hijack: true, stdin: false });
  const chunks: Buffer[] = [];
  let size = 0;
  let stderr = '';
  await new Promise<void>((resolve, reject) => {
    const out = new Writable({
      write(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        if (size <= maxBytes) chunks.push(chunk);
        cb();
      }
    });
    const err = new Writable({
      write(chunk: Buffer, _enc, cb) {
        if (stderr.length < 4096) stderr += chunk.toString('utf8');
        cb();
      }
    });
    container.modem.demuxStream(stream, out, err);
    stream.on('end', resolve);
    stream.on('close', resolve);
    stream.on('error', reject);
  });
  const info = await exec.inspect();
  const exitCode = info.ExitCode ?? -1;
  if (exitCode !== 0) throw onExit(exitCode, stderr);
  if (size > maxBytes) throw onExit(5, '');
  return Buffer.concat(chunks);
}

/**
 * Run an automation script step inside a workspace's container (#407 Phase 7).
 * `bash -c "$FLEET_SCRIPT"` in `/workspace/automations/<automationId>/` under
 * coreutils `timeout` (exit 124 = timed out), with the step env (args, state,
 * declared secrets) set on this exec only, never on the container. stdout and
 * stderr are demuxed and capped. A host-side backstop ends the wait if the exec
 * stream outlives the timeout.
 */
export async function execScript(
  workspaceId: string,
  opts: { automationId: string; script: string; env: Record<string, string>; timeoutMs: number }
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  const found = await findContainerById(workspaceId);
  if (!found) throw new Error(`no container for workspace ${workspaceId}`);
  const container = docker.getContainer(found.Id);
  const secs = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
  const env = { ...opts.env, FLEET_SCRIPT: opts.script, FLEET_SCRATCH: `/workspace/automations/${opts.automationId}` };
  const exec = await container.exec({
    Cmd: ['sh', '-c', `mkdir -p "$FLEET_SCRATCH" && cd "$FLEET_SCRATCH" && exec timeout -k 5 ${secs} bash -c "$FLEET_SCRIPT"`],
    Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    WorkingDir: '/workspace',
    AttachStdout: true,
    AttachStderr: true
  });
  const stream = await exec.start({ hijack: true, stdin: false });
  const MAX = 1_000_000;
  let stdout = '';
  let stderr = '';
  let backstop = false;
  await new Promise<void>((resolve) => {
    const sink = (which: 'out' | 'err') => new Writable({
      write(chunk, _enc, cb) {
        if (which === 'out') { if (stdout.length < MAX) stdout += chunk.toString('utf8'); } else if (stderr.length < MAX) stderr += chunk.toString('utf8');
        cb();
      }
    });
    const t = setTimeout(() => { backstop = true; stream.destroy(); resolve(); }, opts.timeoutMs + 15_000);
    container.modem.demuxStream(stream, sink('out'), sink('err'));
    stream.on('end', () => { clearTimeout(t); resolve(); });
    stream.on('close', () => { clearTimeout(t); resolve(); });
    stream.on('error', () => { clearTimeout(t); resolve(); });
  });
  if (backstop) return { exitCode: 124, stdout, stderr, timedOut: true };
  const info = await exec.inspect();
  const exitCode = info.ExitCode ?? -1;
  return { exitCode, stdout, stderr, timedOut: exitCode === 124 || exitCode === 137 };
}
