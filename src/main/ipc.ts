import { app, ipcMain, BrowserWindow, dialog, clipboard, Menu, shell, powerMonitor } from 'electron';
import type { Chapter } from './chapters.js';
import { pickContext, type ContextMessage } from './sessionContext.js';
import { appBuildSha, appVersionString } from './appVersion.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { unlink, readdir, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { workspaceTranscriptPath, workspaceHistoryFile, workspaceHistoryDir, encodeClaudeProjectDir, workspaceClaudeSessionsDir, hostLocalSessionsDir, workspaceClaudeDir, workspaceStateDir } from './paths.js';
import { createWorkspaceSkills, toSkillWorkspace } from './skills/workspaceSkills.js';
import {
  setWorkspaceDefault,
  setSessionOverride,
  learnMapping as learnMirrorMapping
} from './mirrorPolicy.js';
import { openHostPath } from './openHostPath.js';
import { freshArgv } from './automations/freshArgv.js';
import { captureSettingsEqual, effectiveCaptureSettings, normalizeCaptureSettings } from '../preload/captureSettings.js';
import { dockerSocketDirs, mountsForWrite } from './extraMountsHost.js';
import { sanitizeMounts, type ExtraMount } from '../preload/extraMounts.js';
import { emitCaptureSettingsChanged } from './claims/captureSettingsEvents.js';
import { isCaptureFork } from './claims/captureForks.js';
import {
  getFleetRoot,
  setFleetRoot,
  fleetPrivateDir,
  fleetSharedDir,
  getHardwareAccelDisabled,
  getTerminalRenderer,
  setTerminalRenderer,
  getCapturePty,
  setCapturePty,
  getCaptureEnabled,
  setCaptureEnabled,
  getEffectiveCaptureDir,
  resolveTerminalRenderer,
  type TerminalRenderer,
  setHardwareAccelDisabled,
  getAutoReloadLoadouts,
  setAutoReloadLoadouts,
  getUsageBudget,
  setUsageBudget,
  getUiPrefs,
  setUiPrefs,
  persistedWindowsSync,
  setPersistedWindows,
  USAGE_BUDGET_WINDOW_HOURS,
  type UsageBudgetPreset,
  setFavorite,
  resolveWorkspaceConfig,
  getPerfTelemetry,
  setPerfTelemetry,
  getPerfOtlp,
  setPerfOtlp,
  getKnowledgeCapture,
  setKnowledgeCapture,
  getKnowledgeCaptureDailyCap,
  setKnowledgeCaptureDailyCap,
  getGithubClientIdConfig,
  setGithubClientIdConfig,
  configUnreadablePath,
  getUndeclaredToastAfterSec
} from './config.js';
import { getPerfStatus, getEffectivePerf, reconfigurePerf, recordPtyChunk, perfSetSpanContext, recordLatencySample, setPerfStateListener, perfNotePowerEvent, perfSpanAsync, setPerfMemorySource } from './perf.js';
import { resolvePerfConfig } from './perfConfig.js';
import { sanitizePerfSamples } from './perfSamples.js';
import { buildLoadoutCatalog } from './loadoutCatalog.js';
import * as realDocker from './docker.js';
import * as realLocal from './local.js';
import { SpawnCancelledError } from './spawnQueue.js';
import * as mockDocker from './mock.js';
import type { Backend } from './backend.js';
import { hostRunsSignals, resolveAutomationKind, resolveKind, resolveRemoveKind } from './backendRouter.js';
import { findLiveHandleId, tabCloseVerb } from './ptyHandleLookup.js';
import { assertControl, buildRoster, ROSTER_TITLE_MAX, type RosterStatus, type RosterEntry } from './control.js';
import { ActivityDetector } from './activityDetector.js';
import { wouldExceed, recordPost, COMMITTEE_CAPS } from './committeeRuns.js';
import {
  ensureWorkspaceSocket,
  removeWorkspaceSocket,
  setCommitteeHandlers,
  setReadScopeResolver,
  setInputWaitHandler,
  setSessionMappingHandler,
  setSummaryStatusHandler,
  setUsageRecorder,
  setConfigResolver,
  currentMcpStatus,
  setPlanUsageHandler,
  setTabsHandler,
  setSkillHandlers,
  setPortExposureHandlers,
} from './mcpServer.js';
import * as vault from './vault.js';
import { manifestEnvOnWrite } from './migration.js';
import { assertRendererWorkspaceId } from './vaultScopes.js';
import { registerAwsRolesIpc } from './awsRolesIpc.js';
import { registerNetworkIpc } from './networkIpc.js';
import { forgetNetworkWorkspace, getNetworkAccessIpc, getNetworkAccessRequests, installNetworkAccess } from './networkAccessInstance.js';
import { installCredentialLifetimes } from './credentialLifetimeInstance.js';
import { withAwsRolesLock } from './awsRoles.js';
import { getGateway } from './gateway/index.js';
import { appDockerPort, appEndpointHost } from './gateway/containerEnv.js';
import { getAwsCredBroker, getAwsRolesService, installAwsCredentials, refreshAwsFiles } from './awsRolesInstance.js';
import { registerVaultIpc, resolveVaultWorkspaceKind, watchPatWrites, type VaultIpcDeps, type VaultWorkspaceKind } from './vaultIpc.js';
import { isEnvPending, readEnvApplied, withEnvStale } from './envApplied.js';
import { createAwsEnvProbe } from './awsEnvMissing.js';
import { registerGithubIpc } from './githubIpc.js';
import { validateGithubAccess } from '../preload/githubTokenTypes.js';
import { createGithubEnvProbe } from './githubEnvMissing.js';
import { createBrokerTokenProbe } from './brokerToken.js';
import {
  forgetGithubWorkspace,
  getAccessRequests,
  getGithubAccessIpc,
  getGithubAccessService,
  getGithubAccountService,
  githubAppSignInConfigured,
  githubSignInChanged,
  revokeGithubBaseToken,
  installGithubTokens,
  refreshGithubFiles,
  setGithubAccessWrittenHook,
  setGithubSignIn,
  signedInLogin
} from './githubTokensInstance.js';
import { liveEnvHashes } from './localSessions.js';
import { IdentityService } from './identity/identityService.js';
import { BUILTIN_GITHUB_CLIENT_ID, GITHUB_CLIENT_ID_ENV } from './identity/clientId.js';
import { readGithubClientId, registerGithubClientIdIpc, type GithubClientIdDeps } from './githubClientIdIpc.js';
import { registerIdentityIpc } from './identityIpc.js';
import { registerAwsIpc } from './awsIpc.js';
import { getAwsSsoService } from './aws/ssoServiceInstance.js';
import { createRemoteBackend } from './remote.js';
import type { RecoverVerdict } from './remoteClient.js';
import { createRemoteAuthMonitor, eventsDisconnect, ssoLink } from './remoteAuth.js';
import { createStaleHandleTracker, type StaleOp } from './staleHandles.js';
import { createHandleOwners } from './handleOwners.js';
import { createFederatedReader, type FederatedReader } from './federation/federatedReader.js';
import { createSummaryRelay } from './federation/summaryRelay.js';
import { createDrainRelay } from './remoteDrain.js';
import { registerFederationIpc, type LocalSearch } from './federation/federationIpc.js';
import { registerRemoteAutomationsIpc } from './federation/remoteAutomationsIpc.js';
import { createRemoteChangeForwarder } from './federation/remoteChanges.js';
import type { RemoteNotifier } from './federation/remoteNotices.js';
import { assertNotRemoteSpec, confirmText, registerRemoteIpc, type RemoteConfirm } from './remoteIpc.js';
import { EndpointServerController, probeServerState } from './endpointServer.js';
import { listEndpoints, saveEndpoint, deleteEndpoint, setEndpointApiKey, probeEndpoint, getEndpoint, type ModelEndpoint } from './endpoints.js';
import * as fs from './fs.js';
import * as imageLibrary from './imageLibrary.js';
import * as files from './files.js';
import * as loadouts from './loadouts.js';
import * as loadoutSources from './loadoutSources.js';
import { ensureAndInstall } from './loadoutInstall.js';
import { loadoutUpdates, recomputeLoadoutUpdates } from './loadoutUpdates.js';
import { loadoutDir } from './paths.js';
import { ttlCache } from './ttlCache.js';
import * as sessions from './sessions.js';
import {
  listWorkspaceManifests,
  readWorkspaceManifest,
  touchWorkspaceUsed,
  writeWorkspaceManifest,
  findWorkspaceByName,
  sanitizeHarness,
  sanitizeLauncher,
  sanitizeDocker,
  sanitizeNetwork,
  writeWorkspaceManifestAwsRoles,
  sanitizeRemoteControl,
  type Workspace,
  type WorkspaceSpec,
  type WorkspaceEnv,
  type WorkspaceResources,
  type WorkspaceColor,
  type AuthMode,
  type WorkspaceMirror,
  type WorkspaceKind,
  FACTORY_MIRROR
} from './workspaces.js';
import { listWslDistros, probeWslDistro, type ProbeDeps } from './wslProbe.js';
import { wslLocalProjectsDir, wslLocalSessionsDir, uncToLinuxPath, applyClaudeUpdateDecision, type ClaudeUpdateDecision } from './localLauncher.js';
import type { PtyHandle, RemoveWorkspaceOpts } from './docker.js';
import { createWidthAgreementMonitor, type Divergence } from './widthAgreement.js';
import { createPtyCapture, type PtyCapture } from './ptyCapture.js';
// Type-only: preload owns the IPC payload shapes (see PtyResizeResult there).
import type { PtyResizeResult } from '../preload/index.js';
import type { JsonlWatcher } from './jsonlWatcher.js';
import type { PeerStatusWatcher } from './peerStatusWatcher.js';
import {
  eventsForSession,
  summaryForWorkspace,
  summaryForBrokerSession,
  costForSession,
  costForWorkspace,
  learnBrokerSessionMapping,
  recordBrokerSessionMapping,
  lookupBrokerSession,
  lookupVerifiedBrokerSession,
  listSessions,
  listSessionChapters,
  sessionContextEvents,
  latestSessionId,
  latestActivityByWorkspace,
  renameSession,
  deleteSession,
  purgeWorkspace,
  tokensSpentSince,
  recordUsageEvent,
  planUsageRows,
  latestAnchorCovering,
  latestLimitHitAnchor,
  SUMMARY_STALE_GRACE_MS,
  stateKysely,
  searchEmbeddings,
  getPublishCursor,
  publishableEvents,
  setPublishCursor,
  withheldSessions,
  deletePublishCursor,
  deletePublishCursorsTo,
  backfillSessionCount,
  workspaceMaxEventId,
  withholdSession,
  getSession,
} from './db.js';
import { sanitizeTabReport, setTabReport, getTabReport, listTabs } from './tabSnapshot.js';
import { publishOnWrite } from '../preload/publish.js';
import { startPublisher, type Publisher } from './publish/publisher.js';
import { registerPublishIpc } from './publish/publishIpc.js';
import { publishSecretValues } from './publish/secretValues.js';
import { revokePublishTarget } from './publish/revoke.js';
import type { EmbedFn } from './vectors.js';
import { EmbedderUnavailable } from './embedderClient.js';
import { foldPlanUsage, type PlanUsageFold } from './planUsage.js';
import { logError, getLogPath, flushErrorLogSync } from './errorLog.js';
import { broadcastObservabilitySummary, latestWins } from './observabilityBroadcast.js';
import { broadcastInputWait } from './inputWaitBroadcast.js';
import { makeTrailingRebroadcast } from './trailingBroadcast.js';
import { pairNewSession, recordPendingAttach } from './pendingAttaches.js';
import { PortForwardManager, type ServingPort } from './portforward.js';
import { MockServingPorts } from './mockPorts.js';
import { PortExposureService, type PortPopup } from './portExposure.js';
import { PortExposureStore, gatedSink, type OpenVia } from './portExposureStore.js';
import { probeLocalHttp } from './localPortProbe.js';
import { brokerEndpoint, setGithubPatStripCheck } from './docker.js';
import { BROWSER_CONTAINER_ONLY, BROWSER_IMAGES_ONLY, BrokerClient, SHELL_CONTAINER_ONLY } from './broker.js';
import { BrowserService } from './browser/service.js';
import { BrokerDialer } from './browser/brokerDial.js';
import { MockSite } from './browser/mockSite.js';
import { registerBrowserIpc } from './browser/ipc.js';
import { CONTAINER_READ_SCRIPT, ImageStore, MAX_IMAGE_BYTES, containerReadError, localImagePath, readHostImage } from './browser/images.js';
import { imageTabName } from '../preload/browserTypes.js';
import { registerWindowsIpc, windowManager } from './windows.js';
import { MCP_TCP_PORT } from './mcpSocket.js';
import { injectAndSubmit } from './ptyInput.js';
import { mergeWorkspaces } from './workspaceMerge.js';
import {
  dockerEndpoint,
  dockerTcpPort,
  ensureDockerProxy,
  isDockerProxyRunning,
  stopDockerProxy
} from './dockerProxy/index.js';

export const MOCK_MODE = process.env.CLAUDE_FLEET_MOCK === '1';

/** Observer for per-workspace "waiting on input" changes (#407: needs-input
 *  notifications). Set by notifyIpc; called with the full waiting set. */
let inputWaitObserver: ((workspaceId: string, waitingSessionIds: string[]) => void) | null = null;
export function setInputWaitObserver(fn: typeof inputWaitObserver): void {
  inputWaitObserver = fn;
}
let inputWaitSnapshot: () => Array<[string, string[]]> = () => [];
/** Re-sends every workspace still waiting on input to the observer: a restarted
 *  notify service lost its input-wait timers. */
export function replayInputWait(): void {
  for (const [workspaceId, ids] of inputWaitSnapshot()) inputWaitObserver?.(workspaceId, ids);
}

/** Fleet events for automation event triggers (#407 Phase 4): a workspace's
 *  attached session went busy → idle, or a workspace was started. */
let fleetEventObserver: ((e: { on: 'session.idle' | 'workspace.started'; workspaceId: string }) => void) | null = null;
export function setFleetEventObserver(fn: typeof fleetEventObserver): void {
  fleetEventObserver = fn;
}
function emitFleetEvent(e: { on: 'session.idle' | 'workspace.started'; workspaceId: string }): void {
  try {
    fleetEventObserver?.(e);
  } catch (err) {
    logError({ source: 'main', type: 'fleet-event-observer', level: 'warn', message: String(err), workspaceId: e.workspaceId });
  }
}

const execFileAsync = promisify(execFile);

/** The WSL distro list the local-workspace form uses, for automation host shells (#407). */
export function hostWslDistros(): Promise<{ distros: string[]; defaultDistro: string | null }> {
  if (process.platform !== 'win32') return Promise.resolve({ distros: [], defaultDistro: null });
  return listWslDistros(wslProbeDeps);
}

const wslProbeDeps: ProbeDeps = {
  execBuf: async (file, args) => {
    const { stdout } = await execFileAsync(file, args, { encoding: 'buffer' as const });
    return { stdout: stdout as unknown as Buffer };
  },
  exec: (file, args) => execFileAsync(file, args)
};

const isWindows = process.platform === 'win32';
// Infra ports we must never offer as dev-server previews.
// 7070: the broker's own loopback-TCP listener on Windows (see docker.ts
//   BROKER_TCP_PORT) — this is the load-bearing exclusion; it appears in
//   the container's LISTEN table only on Windows.
// MCP_TCP_PORT (7071): defensive belt-and-suspenders. The container reaches
//   the host MCP server via an OUTBOUND connection → ESTABLISHED, which the
//   /proc/net/tcp scanner already filters out, so 7071 never appears in the
//   LISTEN scan. Kept here in case that assumption ever changes.
const INFRA_PORTS = isWindows ? [7070, MCP_TCP_PORT] : [];

/** Mock mode never initializes perf (no DB) — the Settings modal still polls
 *  perf:status, so report a truthful "off" instead of throwing (#mock). */
const PERF_STATUS_UNINITIALIZED = {
  enabled: false,
  source: 'settings' as const,
  otlp: { enabled: false, endpoint: null, source: 'settings' as const },
  eventCounts: {}
};

/** Re-read config + env and reconfigure the perf pipeline (used after settings changes). */
async function reapplyPerfConfig(): Promise<void> {
  if (!getEffectivePerf()) return;
  await reconfigurePerf(
    resolvePerfConfig(
      { perfTelemetry: await getPerfTelemetry(), perfOtlp: await getPerfOtlp() },
      process.env
    )
  );
}

/** Tell every window to show the preview popup for a port. */
function broadcastPortDetected(p: PortPopup): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('ports:detected', p);
    } catch {
      /* frame disposed mid-send */
    }
  }
}

/** Fire-and-forget newer-claude check on wsl-workspace start (#336). Runs in
 *  the background (~1-2s of wsl.exe probing) and never delays the start path;
 *  a hit fans out to every window as a toast cue. */
function scheduleClaudeFreshnessCheck(workspaceId: string): void {
  void realLocal
    .checkClaudeFreshness(workspaceId)
    .then((update) => {
      if (!update) return;
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        try {
          win.webContents.send('local:claude-update-available', { workspaceId, ...update });
        } catch {
          /* frame disposed mid-send */
        }
      }
    })
    .catch(() => {});
}

// Last Serving snapshot per workspace, re-sent when a declaration adds a label.
const lastServing = new Map<string, ServingPort[]>();

function labeled(workspaceId: string, ports: ServingPort[]): Array<ServingPort & { label: string | null }> {
  return ports.map((p) => ({ ...p, label: portExposure.labelFor(workspaceId, p.port) }));
}

function sendPortsChanged(workspaceId: string, ports: ServingPort[]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('ports:changed', { workspaceId, ports: labeled(workspaceId, ports) });
    } catch {
      /* frame disposed mid-send */
    }
  }
}

/** A workspace's Serving snapshot changed: feed exposure tracking, then the rail. */
function broadcastPortsChanged(workspaceId: string, ports: ServingPort[]): void {
  if (ports.length > 0) lastServing.set(workspaceId, ports);
  else lastServing.delete(workspaceId);
  portExposure.onSnapshot(workspaceId, ports);
  sendPortsChanged(workspaceId, ports);
}

// state.db opens after module load, so the startup sweep runs from registerIpc;
// exposure writes wait on it.
let releaseExposureWrites: (sweep: Promise<void>) => void = () => undefined;
const exposureSwept = new Promise<void>((resolve) => {
  releaseExposureWrites = (sweep) =>
    void sweep
      .catch((err: unknown) => logError({ source: 'main', level: 'warn', type: 'port-exposure-sweep', message: String(err) }))
      .finally(resolve);
});
const exposureStore = new PortExposureStore(stateKysely);

const portExposure = new PortExposureService({
  // Mock mode opens no state.db.
  sink: MOCK_MODE ? { insert: async () => undefined, update: async () => undefined } : gatedSink(exposureStore, exposureSwept),
  workspace: async (id) => {
    const w = (await listAllWorkspaces()).find((x) => x.id === id);
    return w ? { kind: w.kind, running: w.state === 'running' } : null;
  },
  onPopup: broadcastPortDetected,
  onLabelsChanged: (id) => sendPortsChanged(id, lastServing.get(id) ?? []),
  undeclaredToastAfterSec: getUndeclaredToastAfterSec,
  probeLocal: (port) => probeLocalHttp(port),
  onWriteError: (err) => logError({ source: 'main', level: 'warn', type: 'port-exposure-write', message: String(err) })
});

// Real-backend only: in mock mode there is no broker to poll, so detection is
// driven by the e2e test-only handler below and `ports:open` returns a stub.
const portForward: PortForwardManager | null = MOCK_MODE
  ? null
  : new PortForwardManager({
      resolveEndpoint: brokerEndpoint,
      makeClient: (ep) => new BrokerClient(ep),
      // Popups come from portExposure (declared ports), not raw detection.
      onDetected: () => undefined,
      onChanged: broadcastPortsChanged,
      excludePorts: () => INFRA_PORTS
    });

// Mock mode gets a scheduled fake feed instead (see mockPorts.ts) so the
// rail's Serving section works interactively under CLAUDE_FLEET_MOCK=1.
// e2e runs (CLAUDE_FLEET_E2E=1) disable this auto-feed: tests drive Serving
// state deterministically through the __test:setServingPorts IPC handle, so
// the timed fakes must stay silent or they race the injected snapshots.
const mockPorts: MockServingPorts | null = MOCK_MODE && process.env.CLAUDE_FLEET_E2E !== '1'
  ? new MockServingPorts(
      broadcastPortsChanged,
      undefined,
      async (workspaceId) => {
        const inv = await sessions.readInventory(workspaceId);
        return inv.sessions[0]?.id ?? null;
      },
      (workspaceId, port, label) => void portExposure.declare(workspaceId, { port, label }).catch(() => undefined)
    )
  : null;

// Per-workspace backend dispatch (#16). A workspace's `kind` decides whether
// it's a Docker container or a host process; the two backends share the
// `Backend` contract. In mock mode everything routes to the mock backend.
const dockerBackend: Backend = MOCK_MODE ? mockDocker : realDocker;
const localBackend: Backend = MOCK_MODE ? mockDocker : realLocal;
// Bound to the signed-in GitHub token once registerIpc builds the identity service.
let remoteToken: () => Promise<string | null> = async () => null;
let remoteRecover: (sentToken: string) => Promise<RecoverVerdict> = async () => 'host-refused';
let remoteLogin: () => Promise<string | null> = async () => null;
const remoteBackend = createRemoteBackend({
  token: () => remoteToken(),
  recover: (t) => remoteRecover(t),
  login: () => remoteLogin(),
  observe: (id, err) => void remoteAuth.observe(id, err),
  listManifests: () => listWorkspaceManifests(),
  writeManifest: (spec) => writeWorkspaceManifest(spec),
  deleteState: (id) => rm(workspaceStateDir(id), { recursive: true, force: true }),
  revokePublish: (id) =>
    revokePublishTarget(id, { listManifests: listWorkspaceManifests, writeManifest: writeWorkspaceManifest, deleteCursorsTo: deletePublishCursorsTo })
});
const federated = createFederatedReader({
  sources: () => (MOCK_MODE ? [] : remoteBackend.sources()),
  rpc: (url, channel, args, timeoutMs) => remoteBackend.clientFor(url).rpc(channel, args, { timeoutMs })
});
/** The federated reader, for main-side consumers outside ipc.ts (remote drafting, remote notices). */
export function remoteFederation(): FederatedReader {
  return federated;
}
const remoteChanges = createRemoteChangeForwarder({
  isBookmarked: (origin) => !MOCK_MODE && remoteBackend.sources().some((s) => s.id === origin),
  send: (change) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
      try { w.webContents.send('remote:changed', change); } catch { /* mid-teardown */ }
    }
  }
});
const drainRelay = createDrainRelay((u) => {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
    try { w.webContents.send('remote:drain', u); } catch { /* mid-teardown */ }
  }
});
const summaryRelay = createSummaryRelay({
  sources: () => (MOCK_MODE ? [] : remoteBackend.sources()),
  subscribe: (url, on, state) => remoteBackend.clientFor(url).subscribe(on, state),
  fetchSummary: (id) => federated.summary(id, null),
  broadcast: (workspaceId, summary) => broadcastObservabilitySummary({ workspaceId, summary }, BrowserWindow.getAllWindows()),
  onHostChange: (origin, channel) => {
    remoteChanges.hint(origin, channel);
    if (channel === 'notices:changed') remoteNoticeSink?.hint(origin);
  },
  onDrain: (origin, payload) => drainRelay.update(origin, payload),
  onDropped: (origin) => drainRelay.forget(origin),
  onConnected: (origin) => {
    remoteChanges.connected(origin);
    remoteNoticeSink?.hint(origin);
  },
  onDisconnected: (origin, why) => {
    const v = eventsDisconnect(why);
    if (v && 'recheck' in v) remoteBackend.recheck(origin);
    else if (v) void remoteAuth.observe(origin, v.observe);
  }
});
let signedOutNotifier: ((n: { title: string; body: string }) => void) | null = null;
/** Set by the inbox services while they run; one notification per involuntary sign-out (D172). */
export function setSignedOutNotifier(fn: ((n: { title: string; body: string }) => void) | null): void {
  signedOutNotifier = fn;
}
let remoteSso: () => Promise<string | null> = async () => null;
let remoteAuthStarted: Promise<void> = Promise.resolve();
const remoteAuth = createRemoteAuthMonitor({
  signedIn: async () => (await remoteToken()) !== null,
  bookmarkCount: async () => (MOCK_MODE ? 0 : (await listWorkspaceManifests()).filter((m) => m.kind === 'remote').length),
  send: (s) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
      try { w.webContents.send('remote:auth', s); } catch { /* mid-teardown */ }
    }
  },
  notify: (n) => signedOutNotifier?.(n),
  reconnect: () => remoteBackend.reconnect(),
  recovered: (id) => staleHandles.reconnected(id),
  ssoUrl: () => remoteSso(),
  log: (e) => logError({ source: 'main', type: 'remote-auth', level: e.level, message: e.message, extra: e.extra })
});
/** The remote notifier (D132), set by the inbox services while they run. */
let remoteNoticeSink: Pick<RemoteNotifier, 'hint' | 'sync'> | null = null;
export function setRemoteNoticeSink(s: Pick<RemoteNotifier, 'hint' | 'sync'> | null): void {
  remoteNoticeSink = s;
}
/** Bookmarks come from the manifests, not the probe loop, so a cold start can't forget them (D133). */
function syncRemoteNotices(): void {
  if (MOCK_MODE || !remoteNoticeSink) return;
  void listWorkspaceManifests()
    .then((ms) => remoteNoticeSink?.sync(ms.filter((m) => m.kind === 'remote').map((m) => m.id)))
    .catch((e) => logError({ source: 'main', type: 'remote-notices', level: 'warn', message: String(e) }));
}
let relayTimer: NodeJS.Timeout | null = null;
// Started by registerIpc once the identity service exists; writeManifest bumps it.
let publisher: Publisher | null = null;

// Same makeEmbedder selector the indexer uses, so the query and stored rows share a model.
let fedEmbed: EmbedFn | null = null;
export function setFederatedEmbedder(fn: EmbedFn): void {
  fedEmbed = fn;
}
const localManifests = async () => (await listWorkspaceManifests()).filter((m) => m.kind !== 'remote');
const localSearch: LocalSearch = {
  async embed(q) {
    if (!fedEmbed) return null;
    try {
      return (await fedEmbed([q]))[0] ?? null;
    } catch (e) {
      if (e instanceof EmbedderUnavailable) throw new Error(`Semantic search is off this run: ${e.reason}`);
      throw e;
    }
  },
  localIds: async () => new Set((await localManifests()).map((m) => m.id)),
  async hits(vector, scope, limit) {
    const manifests = await localManifests();
    const names = new Map(manifests.map((m) => [m.id, m.name]));
    const ids = scope === 'all' ? [...names.keys()] : [scope];
    const rows = await searchEmbeddings(vector, ids, { limit });
    return rows.map((h) => ({ ...h, workspaceName: names.get(h.workspaceId) ?? h.workspaceId }));
  }
};

export function stopRemoteBackend(): void {
  summaryRelay.stop();
  remoteChanges.stop();
  if (relayTimer) clearInterval(relayTimer);
  publisher?.stop();
  remoteBackend.stop();
}

async function confirmRemote(r: RemoteConfirm): Promise<boolean> {
  const t = confirmText(r);
  const box = { type: 'warning' as const, message: t.message, detail: t.detail, buttons: ['Cancel', t.button], defaultId: 0, cancelId: 0, noLink: true };
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const res = win ? await dialog.showMessageBox(win, box) : await dialog.showMessageBox(box);
  return res.response === 1;
}

function backendForKind(kind: WorkspaceKind): Backend {
  if (MOCK_MODE) return mockDocker;
  if (kind === 'remote') return remoteBackend;
  return kind === 'local' ? localBackend : dockerBackend;
}

async function backendFor(idOrContainerId: string): Promise<Backend> {
  if (MOCK_MODE) return mockDocker;
  return backendForKind(await resolveKind(idOrContainerId));
}

const ptySessions = new Map<string, PtyHandle>();
const staleHandles = createStaleHandleTracker();
// ptyHandleId → the size we last successfully pushed to that PTY. The sweep
// below compares it against what the PTY reports actually holding (#268): the
// two can drift apart with no failed call anywhere, because a resize can be
// lost below our API surface — the suspected path being the ConPTY →
// wsl.exe → in-distro pty relay on WSL workspaces. A divergence is invisible
// today and permanently corrupts scrollback, so it is worth a log line.
const handleWantedSize = new Map<string, { cols: number; rows: number }>();
// ptyHandleId -> raw-stream capture, when CLAUDE_FLEET_CAPTURE_PTY is set.
// Empty in normal operation; see ptyCapture.ts for why this exists (#268).
const ptyCaptures = new Map<string, PtyCapture>();
// Cheap enough to run unconditionally: a Map walk plus one getSize() per live
// handle, and only handles whose backend can report a size are checked.
const WIDTH_SWEEP_MS = 15_000;
const widthMonitor = createWidthAgreementMonitor();

function logDivergence(d: Divergence, at: 'resize' | 'sweep'): void {
  logError({
    source: 'main',
    type: 'width-divergence',
    level: 'warn',
    message: `pty holds ${d.got.cols}x${d.got.rows} but ${d.want.cols}x${d.want.rows} was pushed (Δcols=${d.deltaCols})`,
    extra: {
      ptyHandleId: d.handleId,
      wantCols: d.want.cols,
      wantRows: d.want.rows,
      gotCols: d.got.cols,
      gotRows: d.got.rows,
      deltaCols: d.deltaCols,
      deltaRows: d.deltaRows,
      at
    }
  });
}

function sweepWidthAgreement(): void {
  for (const [handleId, handle] of ptySessions) {
    const d = widthMonitor.check(handleId, handleWantedSize.get(handleId), handle.getSize?.());
    if (d) logDivergence(d, 'sweep');
  }
}
// ptyHandleId → owning workspace id. Lets committee `post` (#120) reuse a live
// renderer attachment instead of opening a competing one (the broker is
// one-writer-per-session, so a second attach to an already-viewed expert is
// rejected `already attached`). Populated/cleared alongside ptySessions.
const handleWorkspaceId = new Map<string, string>();
// ptyHandleId → brokerSessionId, for latency-sample session attribution
// (mirrors handleWorkspaceId's lifecycle: set on attach, deleted on end).
const handleBrokerSessionId = new Map<string, string>();
// Host-side busy/idle per workspace (#121), computed in main from the broker
// output stream (not lifted from the renderer). `since` is the host-clock ms at
// the last busy↔idle flip — used to detect a stalled (busy-too-long) expert.
const committeeBusy = new Map<string, { busy: boolean; since: number }>();

// Dedupe set so the per-tab summary lookup (polled on every observability push)
// records each unresolved (workspace:tab:outcome) only once per run.
const mappingUnresolvedSeen = new Set<string>();

interface RegisterIpcOpts {
  jsonlWatcher: JsonlWatcher | null;
  peerStatusWatcher?: PeerStatusWatcher | null;
  createPopoutWindow?: (workspaceId: string, bounds: import('../preload/windowTypes.js').WindowRect) => BrowserWindow;
}

/**
 * Payload accepted by `workspace:create`. The renderer ships the
 * pre-allocated ULID along with every field that lands in the manifest;
 * the main process forwards container-level fields to the backend and
 * persists the full spec to disk.
 */
interface WorkspaceCreatePayload {
  id: string;
  name: string;
  description?: string;
  labels?: string[];
  color?: WorkspaceColor;
  workspaceSubdir: string;
  kind?: 'container' | 'local';
  /** Local workspaces only (#16): the user-chosen host directory to run in. */
  workspaceRoot?: string;
  image?: string;
  authMode: AuthMode;
  /** authMode 'endpoint' only: id into the app-level model-endpoint registry (#250). */
  endpointId?: string;
  /** Which coding agent runs here (sanitized server-side). */
  harness?: unknown;
  /** Local workspaces only (#253): how `claude` is invoked (sanitized server-side). */
  launcher?: unknown;
  /** Per-workspace xterm renderer override (#268); sanitized server-side. */
  terminalRenderer?: unknown;
  env: WorkspaceEnv;
  resources?: WorkspaceResources;
  /** kind 'container' only; validated server-side. */
  mounts?: unknown;
  mirror?: WorkspaceMirror;
  /** Knowledge-capture settings (#483 §5a); normalized server-side, absent ⇒ defaults. */
  knowledgeCapture?: unknown;
  /** kind 'container' only: GitHub access for a new workspace (validated server-side); a recreate keeps the stored one. */
  githubAccess?: unknown;
  /** kind 'container' only: `{ enabled }` Docker access (D221); sanitized server-side. */
  docker?: unknown;
  /** kind 'container' only: `{ enabled }` Remote Control opt-in; sanitized server-side. */
  remoteControl?: unknown;
}

/** Runs the workspace's Docker proxy iff its manifest opts in. */
async function syncDockerProxy(id: string, docker: WorkspaceSpec['docker']): Promise<void> {
  if (MOCK_MODE) return;
  if (docker?.enabled) await ensureDockerProxy(id);
  else stopDockerProxy(id);
}

// Last-known container states for daemon-down synthesis (#380). In-memory
// only, by design: after an app restart while the daemon is down we cannot
// distinguish running from stopped, so everything unreachable lands cold.
const lastKnownStates = new Map<string, Workspace['state']>();

// e2e-only (mock mode): forces the docker half down without touching the
// mock backend, which serves BOTH backends in mock mode.
let e2eDockerDown = false;

/**
 * Merge the live-workspace list (from the backend) with on-disk manifests
 * (from workspaces.ts) into a single Workspace[]. Delegates to mergeWorkspaces
 * in workspaceMerge.ts, which handles the full overlay including degraded
 * synthesis when the docker daemon is unreachable (#380).
 */
async function fetchAllWorkspaces(): Promise<Workspace[]> {
  const dockerPromise: Promise<Workspace[]> = e2eDockerDown
    ? Promise.reject(Object.assign(new Error('docker daemon down (e2e)'), { code: 'ECONNREFUSED' }))
    : dockerBackend.listLiveWorkspaces();
  const [dockerResult, localLive, remoteLive, manifests] = await Promise.all([
    dockerPromise.then(
      (value): PromiseSettledResult<Workspace[]> => ({ status: 'fulfilled', value }),
      (reason): PromiseSettledResult<Workspace[]> => ({ status: 'rejected', reason })
    ),
    // In mock mode both backends are the same module; when e2e forces the
    // docker half down, container-kind mocks must not sneak back in as live
    // through the local half.
    localBackend.listLiveWorkspaces().then((ws) => (e2eDockerDown ? ws.filter((w) => w.kind === 'local') : ws)),
    MOCK_MODE ? Promise.resolve([]) : remoteBackend.listLiveWorkspaces(),
    listWorkspaceManifests()
  ]);
  return mergeWorkspaces({
    dockerResult, localLive, remoteLive, manifests,
    lastKnown: lastKnownStates,
    privateDir: fleetPrivateDir,
    factoryMirror: FACTORY_MIRROR
  });
}

// The merged list is the hot path behind workspace:list (the renderer's 5s
// poll) plus ~7 internal callers, and every uncached call re-lists docker +
// local backends and re-reads every manifest from disk. A 1s TTL with
// in-flight dedup collapses those bursts into one backend round-trip.
// Mutating handlers call invalidateWorkspaceList() so a read issued right
// after a mutation is fresh; state changed outside the app (docker CLI, a
// container dying) was only ever observed at poll granularity anyway, so the
// added ≤1s staleness is immaterial. No caller mutates the shared result.
const workspaceListCache = ttlCache(fetchAllWorkspaces, 1_000);

async function listAllWorkspaces(): Promise<Workspace[]> {
  return workspaceListCache.get();
}

// Exported so callers outside ipc.ts's own handlers (currently just the
// capture-settings service, injected via index.ts) can invalidate the cache
// after a manifest write of their own, without importing ipc.ts into an
// otherwise Electron-free module.
export function invalidateWorkspaceList(): void {
  workspaceListCache.invalidate();
}

const withAwsEnvMissing = createAwsEnvProbe((containerId) =>
  MOCK_MODE ? Promise.resolve(true) : realDocker.containerEnvHas(containerId, 'AWS_CONFIG_FILE')
);

const withGithubEnvMissing = createGithubEnvProbe((containerId, key) =>
  MOCK_MODE ? Promise.resolve(null) : realDocker.containerEnvHas(containerId, key)
);
const withBrokerTokenMissing = createBrokerTokenProbe(isWindows, (containerId, key) =>
  MOCK_MODE ? Promise.resolve(null) : realDocker.containerEnvHas(containerId, key)
);

const envStaleDeps = {
  applied: readEnvApplied,
  localHashes: liveEnvHashes,
  current: vault.resolveWorkspaceEnvQuiet,
  degraded: vault.isDegraded
};

// Workspace skills for automations (list_workspace_skills / get_workspace_skill).
// Manifests are re-read per call so scope + exposure are live; scans are cached.
const workspaceSkills = createWorkspaceSkills({
  listWorkspaces: async () =>
    Promise.all(
      (await listWorkspaceManifests()).filter((m) => m.kind !== 'remote').map(async (m) =>
        toSkillWorkspace(m, {
          privateDir: m.kind === 'local' ? m.workspaceRoot : await fleetPrivateDir(m.id),
          containerClaudeDir: workspaceClaudeDir(m.id),
          homedir: homedir()
        })
      )
    )
});

// ── Cross-workspace committee control (#119) ───────────────────────────────
// The single place pause/unpause effects are performed, shared by the MCP
// tools (caller id from the per-workspace socket) and the committee IPC
// channels (caller id supplied by the host UI — the human operator, who is the
// ultimate authority and can already edit manifests directly). Both go through
// `assertControl` first, so authorization is identical on either path.

/** Pause a reachable, granted expert. Resolves its live containerId from the
 *  merged list (pauseWorkspace is keyed by containerId, not workspace id). */
async function committeePause(callerId: string, targetId: string): Promise<{ id: string; paused: true }> {
  await assertControl(callerId, targetId, 'pause');
  const target = (await listAllWorkspaces()).find((w) => w.id === targetId);
  if (target?.state === 'unreachable') {
    throw new Error(`Docker daemon unreachable — target ${targetId} cannot be paused until it's back`);
  }
  if (!target?.containerId) {
    throw new Error(`target ${targetId} has no live container to pause`);
  }
  await backendForKind(target.kind).pauseWorkspace(target.containerId);
  invalidateWorkspaceList();
  return { id: targetId, paused: true };
}

/** Unpause (or cold-start) a granted expert, returning only once its broker is
 *  servicing RPCs again so a later `post` (#120) can't land in a frozen broker. */
async function committeeUnpause(callerId: string, targetId: string): Promise<{ id: string; running: true }> {
  await assertControl(callerId, targetId, 'pause');
  const kind = await resolveKind(targetId);
  if (kind !== 'local') {
    const t = (await listAllWorkspaces()).find((w) => w.id === targetId);
    if (t?.state === 'unreachable') {
      throw new Error(`Docker daemon unreachable — target ${targetId} cannot be unpaused until it's back`);
    }
  }
  const containerId = await backendForKind(kind).startWorkspace(targetId);
  if (!containerId) {
    throw new Error(`target ${targetId} has no container to unpause (it may need recreation)`);
  }
  invalidateWorkspaceList();
  // Real docker only — mock/local have no in-container broker to wait on.
  if (!MOCK_MODE && kind === 'container') {
    await realDocker.waitForBrokerReady(targetId);
  }
  return { id: targetId, running: true };
}

// ── Host-trusted workspace effects for automations (#407 Phase 3) ──────────
// The same mechanisms as committee post/unpause/status, but WITHOUT the
// committee grant gate: an automation only runs after the user approved it,
// and that approval is the consent (design spec §3). Not reachable over MCP.

/** Inject a prompt into a workspace's live session (attached tab, else a transient headless attach). */
export async function hostPostToWorkspace(
  targetId: string,
  msg: string
): Promise<{ via: 'attached' | 'headless'; brokerSessionId?: string }> {
  const kind = await resolveAutomationKind(targetId);
  const live = liveHandleForWorkspace(targetId);
  if (live) {
    await injectAndSubmit((chunk) => live.stream.write(chunk), msg);
    broadcastCommitteeInbound(targetId, msg);
    return { via: 'attached' };
  }
  if (kind === 'local') {
    throw new Error('a local workspace can only be prompted while its terminal is open in the app');
  }
  const { brokerSessionId } = await backendForKind(kind).committeePost(targetId, msg);
  broadcastCommitteeInbound(targetId, msg);
  return { via: 'headless', brokerSessionId };
}

/** Run an automation script step in a container workspace (#407 Phase 7). */
export async function hostExecScript(
  workspaceId: string,
  opts: { automationId: string; script: string; env: Record<string, string>; timeoutMs: number }
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  const kind = await resolveKind(workspaceId);
  if (kind === 'local' && !MOCK_MODE) throw new Error('script steps run in a container workspace; for this machine use runIn: host');
  return backendForKind(kind).execScript(workspaceId, opts);
}

/** Start a fresh headless `claude <args>` session in a container workspace. */
export async function hostSpawnFresh(workspaceId: string, sessionId: string, args: string[]): Promise<void> {
  const kind = await resolveAutomationKind(workspaceId);
  if (kind === 'local') throw new Error('fresh sessions need a container workspace (use mode: live for local workspaces)');
  // Pin the claude UUID up front (as tab CREATE does, #195) and record the
  // broker→claude mapping, so the Sessions list can tell this transcript came
  // from an automation (`auto-*` broker id) and file it out of Recent.
  const claudeSessionId = randomUUID();
  // The prompt goes after `--` (#516): a leading `-` must stay text, never a
  // claude CLI option. Validated before recording the mapping below, so an
  // oversize/malformed prompt leaves no orphan mapping.
  const argv = freshArgv(args, [], claudeSessionId);
  // Best-effort: the mapping only drives the Sessions-list grouping, so a
  // closed DB (mock mode) must not fail the run.
  try {
    await recordBrokerSessionMapping(workspaceId, sessionId, claudeSessionId);
  } catch (e) {
    logError({
      source: 'main',
      type: 'fresh-mapping-failed',
      level: 'info',
      message: `could not record ${sessionId} → ${claudeSessionId}: ${e instanceof Error ? e.message : String(e)}`,
      workspaceId
    });
  }
  await backendForKind(kind).spawnHeadless(workspaceId, sessionId, argv);
}

export async function hostFreshState(workspaceId: string, sessionId: string): Promise<'alive' | 'ended' | 'missing'> {
  return backendForKind(await resolveKind(workspaceId)).headlessState(workspaceId, sessionId);
}

export async function hostCloseFresh(workspaceId: string, sessionId: string): Promise<void> {
  await backendForKind(await resolveKind(workspaceId)).closeHeadless(workspaceId, sessionId).catch(() => undefined);
}

/** Start/unpause a workspace and wait until its broker answers. */
export async function hostEnsureRunning(targetId: string): Promise<void> {
  const kind = await resolveAutomationKind(targetId);
  await backendForKind(kind).startWorkspace(targetId);
  invalidateWorkspaceList();
  if (!MOCK_MODE && kind === 'container') await realDocker.waitForBrokerReady(targetId);
}

/** Host-computed busy signal (broker output stream), as committee_status uses. */
export function hostWorkspaceBusy(targetId: string): boolean {
  return committeeBusy.get(targetId)?.busy ?? false;
}

/** Current state of a workspace, or null when it no longer exists. */
export async function hostWorkspaceState(targetId: string): Promise<'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable' | null> {
  const w = (await listAllWorkspaces()).find((x) => x.id === targetId);
  return (w?.state as 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable' | undefined) ?? null;
}

/** id ↔ name for every known workspace (live and saved), remote bookmarks included. */
export async function hostWorkspaceNames(): Promise<Array<{ id: string; name: string; kind: string }>> {
  return (await listAllWorkspaces()).map((w) => ({ id: w.id, name: w.name, kind: w.kind }));
}

/** Find a live renderer PtyHandle for a workspace, if one is attached. */
function liveHandleForWorkspace(workspaceId: string): PtyHandle | null {
  for (const [handleId, wsId] of handleWorkspaceId) {
    if (wsId === workspaceId) {
      const h = ptySessions.get(handleId);
      if (h) return h;
    }
  }
  return null;
}

/**
 * Inject a message into a granted, reachable expert's live session (#120) —
 * the same fire-and-forget path as a human keystroke.
 *
 * The broker is **one-writer-per-session**, and the renderer always-mounts +
 * auto-attaches every running workspace — so for an expert visible in this app
 * the renderer already holds the writer, and a competing attach is rejected
 * `already attached` (verified against a real container). So we **reuse the
 * live renderer attachment** when present (writing to its stream === sending
 * INPUT on the host channel; the human watching that tab sees the injection).
 * Only a truly headless expert (no renderer attached) falls back to the
 * backend's transient attach.
 */
/** Target workspace ids a manager currently holds any grant over. */
async function managerGrantedTargets(managerId: string): Promise<string[]> {
  const m = await readWorkspaceManifest(managerId);
  return (m?.control?.canControl ?? []).map((g) => g.id);
}

/**
 * Workspaces `callerId` may READ under scoped reads (#122): always its own, plus
 * any target it holds a `read` grant over that also passes `assertControl`
 * (i.e. the target opted in + accepts this caller). Injected into the MCP server
 * so the read tools can filter; kept here because it needs the control graph.
 */
async function allowedReadWorkspaces(callerId: string): Promise<string[]> {
  const ids = new Set<string>([callerId]); // a workspace can always read itself
  const caller = await readWorkspaceManifest(callerId);
  for (const g of caller?.control?.canControl ?? []) {
    if (!g.verbs.includes('read')) continue;
    const checkStart = Date.now();
    try {
      await assertControl(callerId, g.id, 'read');
      ids.add(g.id);
    } catch {
      /* grant present but target not currently reachable/accepting — exclude */
    } finally {
      // Per-grant timing: the MCP first-call hang presents as callTool stuck
      // in resolve-allowed; this pins the stall to a specific grant target.
      const checkMs = Date.now() - checkStart;
      if (checkMs >= 1_000) {
        logError({
          source: 'main',
          type: 'grant-check-slow',
          level: 'warn',
          message: `assertControl(${callerId} → ${g.id}, read) took ${checkMs}ms during MCP scope resolution`,
          workspaceId: callerId,
          extra: { targetId: g.id, checkMs }
        });
      }
    }
  }
  return [...ids];
}

/** Host-initiated force-pause of a set of experts (bypasses assertControl — the
 *  host is enforcing a budget, not a manager acting). Best-effort per target. */
async function forcePauseExperts(ids: string[]): Promise<void> {
  const all = await listAllWorkspaces();
  await Promise.all(
    ids.map(async (id) => {
      const t = all.find((w) => w.id === id);
      if (t?.containerId) await backendForKind(t.kind).pauseWorkspace(t.containerId).catch(() => undefined);
    })
  );
  invalidateWorkspaceList();
}

async function committeePost(
  callerId: string,
  targetId: string,
  msg: string
): Promise<{ id: string; via: 'attached' | 'headless'; brokerSessionId?: string }> {
  await assertControl(callerId, targetId, 'post');

  // Per-expert turn timeout (#121): refuse to pile onto a stuck expert (busy
  // far longer than a turn should take) instead of letting it hang the loop.
  const b = committeeBusy.get(targetId);
  if (b?.busy && Date.now() - b.since > COMMITTEE_CAPS.turnTimeoutMs) {
    throw new Error(
      `expert ${targetId} appears stuck (busy ${Math.round((Date.now() - b.since) / 1000)}s); ` +
        `pause/unpause it before posting`
    );
  }

  // Host-enforced runaway guard (#121): if this post would breach the run's
  // post cap, force-pause every expert this manager controls and refuse — a
  // looping manager can't talk past this. There is no dollar cost cap; committee
  // experts run without a spend ceiling.
  const verdict = wouldExceed(callerId);
  if (verdict.exceeded) {
    await forcePauseExperts(await managerGrantedTargets(callerId));
    throw new Error(`committee run halted: ${verdict.reason}. All experts paused.`);
  }
  recordPost(callerId);

  const live = liveHandleForWorkspace(targetId);
  if (live) {
    await injectAndSubmit((chunk) => live.stream.write(chunk), msg);
    broadcastCommitteeInbound(targetId, msg);
    return { id: targetId, via: 'attached' };
  }
  const kind = await resolveKind(targetId);
  const { brokerSessionId } = await backendForKind(kind).committeePost(targetId, msg);
  broadcastCommitteeInbound(targetId, msg);
  return { id: targetId, via: 'headless', brokerSessionId };
}

/** Tell the renderer a committee message was injected into `workspaceId` so the
 *  expert's tab can show a `[committee]` toast (#123) — the awareness cue, since
 *  the injected text otherwise appears in a watched tab unlabeled. */
function broadcastCommitteeInbound(workspaceId: string, message: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('committee:inbound', { workspaceId, message });
    } catch {
      /* frame disposed mid-send */
    }
  }
}

/** One committee `collect` turn — a user/assistant transcript line, decoded. */
interface CollectTurn {
  id: number;
  ts: number | null;
  role: string;
  text: string;
}

/** Pull the human-readable text out of one claude JSONL line. */
function extractTurnText(rawJsonl: string): string {
  try {
    const o = JSON.parse(rawJsonl) as { message?: { content?: unknown } };
    const content = o.message?.content;
    if (typeof content === 'string') return content.trim();
    if (Array.isArray(content)) {
      return content
        .map((b) => {
          if (typeof b === 'string') return b;
          const block = b as { type?: string; text?: string; name?: string };
          if (block.type === 'text') return block.text ?? '';
          if (block.type === 'tool_use') return `[tool_use: ${block.name ?? '?'}]`;
          if (block.type === 'tool_result') return '[tool_result]';
          return '';
        })
        .join('')
        .trim();
    }
  } catch {
    /* malformed line — no text */
  }
  return '';
}

/**
 * Read new transcript turns from a granted expert (#120), cursored by the
 * autoincrement `events.id` (NOT `ts` — `ts` is nullable and is claude's clock;
 * skew/null would scramble a time window). Resolves the expert's most-recently-
 * active session from the DB (v1 single-tab experts ⇒ that's the live one);
 * never reaches the broker, so it works whether or not anyone is attached.
 */
async function committeeCollect(
  callerId: string,
  targetId: string,
  since: number
): Promise<{ id: string; sessionId: string | null; cursor: number; turns: CollectTurn[] }> {
  await assertControl(callerId, targetId, 'read');
  const sessionId = await latestSessionId(targetId);
  if (!sessionId) return { id: targetId, sessionId: null, cursor: since, turns: [] };
  const events = await eventsForSession(sessionId, since, 500);
  const cursor = events.length ? events[events.length - 1].id : since;
  const turns = events
    .filter((e) => e.type === 'assistant' || e.type === 'user')
    .map((e) => ({ id: e.id, ts: e.ts, role: e.type, text: extractTurnText(e.rawJsonl) }))
    .filter((t) => t.text.length > 0);
  return { id: targetId, sessionId, cursor, turns };
}

/**
 * Liveness for an expert (#121): `busy` is host-computed from the broker output
 * stream (renderer-independent); `stalled` = busy past the turn timeout (the
 * "it's wedged" signal); `lastActiveAt` is best-effort from the DB (see
 * `lastActiveAtFor`). Shared by committee_status and committee_roster.
 */
function liveStatusFields(targetId: string, paused: boolean, lastActiveAt: number | null): RosterStatus {
  const b = committeeBusy.get(targetId);
  const busy = b?.busy ?? false;
  const stalled = busy && b ? Date.now() - b.since > COMMITTEE_CAPS.turnTimeoutMs : false;
  return { paused, busy, stalled, lastActiveAt };
}

/** Latest session activity per workspace; empty when the DB isn't open (mock). */
async function lastActiveAtFor(workspaceIds: string[]): Promise<Map<string, number | null>> {
  try {
    return await latestActivityByWorkspace(workspaceIds);
  } catch {
    return new Map();
  }
}

/**
 * An expert's metadata + liveness for a manager holding a `read` grant. The
 * descriptive fields (name/description/labels/roleHint/loadout titles) are data
 * for the manager to read, never instructions; titles are capped (untrusted OCI
 * text).
 */
async function committeeStatus(
  callerId: string,
  targetId: string
): Promise<
  RosterStatus & {
    id: string;
    name: string;
    description?: string;
    labels: string[];
    roleHint?: string;
    installedLoadouts: { id: string; title: string }[];
  }
> {
  await assertControl(callerId, targetId, 'read');
  const ws = (await listAllWorkspaces()).find((w) => w.id === targetId);
  return {
    id: targetId,
    name: ws?.name ?? targetId,
    description: ws?.description,
    labels: ws?.labels ?? [],
    roleHint: ws?.accessibility?.roleHint,
    installedLoadouts: (ws?.installedLoadouts ?? []).map((l) => ({
      id: l.id,
      title: l.title.slice(0, ROSTER_TITLE_MAX)
    })),
    ...liveStatusFields(targetId, ws?.state === 'paused', (await lastActiveAtFor([targetId])).get(targetId) ?? null)
  };
}

/**
 * Discovery: every expert that has opted in to this manager (reachable AND names
 * it in `acceptFrom`), with metadata + liveness + whether the manager holds a
 * grant. Reads the merged workspace list fresh (no cached authority), so opt-out
 * / acceptFrom edits take effect on the next call. Gate logic lives in
 * `control.ts:decideRoster`; this only supplies I/O (the candidate list + live
 * status). Requires no grant — that's the deliberate discovery widening.
 */
async function committeeRoster(callerId: string): Promise<RosterEntry[]> {
  const all = await listAllWorkspaces();
  const caller = all.find((w) => w.id === callerId) ?? null;
  const stateById = new Map(all.map((w) => [w.id, w.state]));
  const lastActive = await lastActiveAtFor(all.map((w) => w.id));
  return buildRoster(caller, callerId, all, (id) =>
    liveStatusFields(id, stateById.get(id) === 'paused', lastActive.get(id) ?? null)
  );
}

// ── Plan-wide usage (#plan-usage-ledger) ─────────────────────────────────

export interface PlanUsage extends PlanUsageFold {
  window: { startMs: number; endMs: number; source: 'anchor' | 'rolling' };
  latestAnchor: { kind: string; scope: string | null; resetAtIso: string | null; message: string | null } | null;
  estimate: { capUsd: number | null; usedPct: number | null; basis: 'seed' | 'calibrated' };
}

/** App-wide plan usage for the window covering `at` (default: now). Reads every
 *  workspace; returns aggregates only. `localIds` distinguishes backends. */
async function computePlanUsage(opts?: { windowS?: number; at?: number }): Promise<PlanUsage> {
  const at = opts?.at ?? Date.now();
  const windowMs = (opts?.windowS ?? 5 * 60 * 60) * 1000;

  const covering = await latestAnchorCovering(at);
  const window = covering && covering.windowStart != null && covering.resetAt != null
    ? { startMs: covering.windowStart, endMs: covering.resetAt, source: 'anchor' as const }
    : { startMs: at - windowMs, endMs: at, source: 'rolling' as const };

  const all = await listAllWorkspaces();
  const localIds = new Set(all.filter((w) => w.kind === 'local').map((w) => w.id));

  const fold = foldPlanUsage(await planUsageRows(window.startMs, window.endMs), localIds);

  // Cap seed: the window cost recomputed at the most recent limit-hit anchor
  // (now including local + subagent spend). null until a limit-hit exists.
  const hit = await latestLimitHitAnchor();
  let capUsd: number | null = null;
  if (hit && hit.windowStart != null && hit.resetAt != null) {
    capUsd = foldPlanUsage(await planUsageRows(hit.windowStart, hit.resetAt), localIds).spend.usd;
  }

  return {
    ...fold,
    window,
    // Deliberately the latest *limit-hit* anchor (the one seeding capUsd), not
    // the covering anchor: throttle anchors and unparsed weekly limits are not
    // surfaced here.
    latestAnchor: hit
      ? { kind: hit.kind, scope: hit.scope, resetAtIso: hit.resetAt ? new Date(hit.resetAt).toISOString() : null, message: hit.message }
      : null,
    estimate: {
      capUsd,
      usedPct: capUsd && capUsd > 0 ? fold.spend.usd / capUsd : null,
      basis: 'seed',
    },
  };
}

/**
 * Normalize a WSL working-directory value and validate it exists inside the
 * distro. Shared by `workspace:create` and `workspace:writeManifest` so both
 * handlers apply identical UNC→Linux normalization and existence checks.
 *
 * - Accepts either a `\\wsl.localhost\<distro>\…` UNC path (from the Browse
 *   picker on Windows) or a bare Linux absolute path.
 * - Returns the normalized Linux-absolute path.
 * - Throws a user-friendly error when the path doesn't start with `/` or
 *   does not exist in the distro.
 */
async function normalizeAndValidateWslRoot(
  launcher: Extract<import('./localLauncher.js').WorkspaceLauncher, { mode: 'wsl' }>,
  root: string
): Promise<string> {
  const unc = uncToLinuxPath(root);
  const linuxRoot = unc ? unc.path : root;
  if (!linuxRoot.startsWith('/')) {
    throw new Error(`WSL working directory must be a Linux path: ${root}`);
  }
  const ok = await execFileAsync('wsl.exe', [
    '-d', launcher.distro, '--exec', 'test', '-d', linuxRoot
  ]).then(() => true, () => false);
  if (!ok) throw new Error(`Directory does not exist in ${launcher.distro}: ${linuxRoot}`);
  return linuxRoot;
}

/** A failed live summary push is logged, not thrown: it runs from a watcher
 *  emit or a timer, where a rejection would go unhandled. */
function logBroadcastFailure(workspaceId: string, e: unknown): void {
  logError({ source: 'main', level: 'warn', type: 'observability-broadcast', message: String(e), workspaceId });
}

export function registerIpc(opts: RegisterIpcOpts = { jsonlWatcher: null }): void {
  // Width-agreement sweep (#268). unref'd so it never holds the process open.
  const widthSweep = setInterval(sweepWidthAgreement, WIDTH_SWEEP_MS);
  widthSweep.unref?.();

  // In-app browser (D229–D231): mock mode serves an in-process page instead of dialing a container.
  const browserDialer = MOCK_MODE
    ? null
    : new BrokerDialer({
        endpoint: brokerEndpoint,
        networkFacts: realDocker.workspaceNetworkFacts,
        assertSupported: realDocker.assertBrowserSupported,
        gatewayRoute: realDocker.browserGatewayRoute
      });
  const mockSite = MOCK_MODE ? new MockSite() : null;
  // Image tabs: terminal `[image]` links, read through the workspace's backend.
  const images = new ImageStore(async (workspaceId, path) => {
    const m = await readWorkspaceManifest(workspaceId);
    if (MOCK_MODE) return readHostImage(localImagePath(path, undefined, m?.workspaceRoot ?? homedir(), homedir()), path);
    const kind = m?.kind ?? 'container';
    if (kind === 'container') {
      return realDocker.readContainerFile(workspaceId, path, MAX_IMAGE_BYTES, CONTAINER_READ_SCRIPT, (code, stderr) => containerReadError(path, code, stderr));
    }
    if (kind !== 'local' || !m) throw new Error('Images can only be opened from container and local workspaces');
    return readHostImage(localImagePath(path, m.launcher, m.workspaceRoot, homedir()), path);
  });
  ipcMain.handle('images:open', async (_e, workspaceId: string, path: string): Promise<{ url: string }> => {
    assertRendererWorkspaceId(workspaceId);
    return { url: await images.open(workspaceId, path) };
  });
  // A non-container workspace may hold image tabs only: its proxy reaches nothing else.
  const imagesOnly = async (workspaceId: string): Promise<boolean> => !MOCK_MODE && (await resolveKind(workspaceId)) !== 'container';
  const browser = new BrowserService({
    dial: async (workspaceId, host, port) => {
      if (await imagesOnly(workspaceId)) throw new Error(BROWSER_IMAGES_ONLY);
      return browserDialer ? browserDialer.dial(workspaceId, host, port) : mockSite!.dial();
    },
    parent: async (workspaceId, host) => (browserDialer && !(await imagesOnly(workspaceId)) ? browserDialer.parent(workspaceId, host) : null),
    assertSupported: async (workspaceId, url) => {
      if (!MOCK_MODE && !imageTabName(url)) await realDocker.assertBrowserSupported(workspaceId);
    },
    images,
    logError: (message, workspaceId) => logError({ source: 'main', level: 'warn', type: 'browser-proxy', message, ...(workspaceId ? { workspaceId } : {}) })
  });
  registerBrowserIpc(browser, {
    checkWorkspace: async (workspaceId, url) => {
      assertRendererWorkspaceId(workspaceId);
      if (MOCK_MODE) return;
      if ((await resolveKind(workspaceId)) !== 'container' && !(url && imageTabName(url))) throw new Error(BROWSER_CONTAINER_ONLY);
    }
  });

  windowManager.configure({
    createWindow: opts.createPopoutWindow ?? (() => {
      throw new Error('pop-out windows are unavailable');
    }),
    readPersisted: persistedWindowsSync,
    writePersisted: setPersistedWindows,
    inventoryTabs: async (workspaceId) => {
      if (!(await listAllWorkspaces()).some((w) => w.id === workspaceId)) return null;
      return new Set((await sessions.readInventory(workspaceId)).sessions.map((s) => s.id));
    },
    moveBrowserTab: (tabId, win) => browser.moveToWindow(tabId, win),
    logError: (message) => logError({ source: 'main', level: 'warn', type: 'windows', message })
  });
  registerWindowsIpc(windowManager);

  const { jsonlWatcher, peerStatusWatcher } = opts;

  const mountsFor = async (kind: WorkspaceKind, id: string, raw: unknown, existing?: ExtraMount[]) =>
    kind === 'container'
      ? mountsForWrite(sanitizeMounts(raw), existing, {
          ownId: id,
          userData: app.getPath('userData'),
          fleetRoot: await getFleetRoot(),
          docker: await dockerSocketDirs()
        })
      : undefined;
  // No watcher means no state.db: release the gate so writes fail via onWriteError instead of queueing forever.
  releaseExposureWrites(jsonlWatcher && !MOCK_MODE ? exposureStore.sweep() : Promise.resolve());

  // Live summary push: when the watcher ingests new lines, compute the
  // workspace summary once and broadcast to every BrowserWindow. The renderer
  // subscribes via `observability.onSummary` (see preload) and updates the
  // shared summaries map without polling. A 30s safety poll in App.tsx
  // refreshes relative-time displays and covers any missed event. See
  // `observabilityBroadcast.ts` for why per-target sends are guarded.
  //
  // Trailing re-broadcast: the markStale debounce in db.ts lets mid-burst
  // pushes serve ≤SUMMARY_STALE_GRACE_MS-stale summaries. The last push of a
  // burst carries stale data, and nothing re-pushes once the grace expires —
  // the renderer would then wait up to the 30s safety poll for the final
  // post-burst state. The trailing scheduler fires once per workspace at
  // grace+250ms after quiescence, by which time the cache has expired and
  // recomputes fresh. One extra recompute per burst maximum (same storm bound).
  // Timers are unref'd (matching widthSweep above) so they don't hold the app.
  // Both pushes share one ordering: on pooled Postgres reads two summaries for
  // one workspace can resolve out of order.
  const summaryPushes = latestWins();
  const trailingRebroadcast = makeTrailingRebroadcast(
    SUMMARY_STALE_GRACE_MS + 250,
    (workspaceId) => {
      // Timer-driven main-thread work: post-grace this is always a cache-miss
      // recompute + per-window structured clone, so span it like the ingest
      // emit below — unspanned recomputes are how #382 stayed hidden.
      void perfSpanAsync(
        'claude_fleet.observability.trailing_rebroadcast',
        async () => {
          const isLatest = summaryPushes.begin(workspaceId);
          const summary = await summaryForWorkspace(workspaceId);
          if (!isLatest()) return;
          broadcastObservabilitySummary(
            { workspaceId, summary },
            BrowserWindow.getAllWindows()
          );
        },
        { workspace_id: workspaceId }
      ).catch((e: unknown) => logBroadcastFailure(workspaceId, e));
    }
  );
  if (jsonlWatcher) {
    jsonlWatcher.on('ingest', ({ workspaceId }) => {
      // Runs from a watcher emit, not an IPC handler — the generic IPC span
      // wrapper never covered it, so the summary recompute + the per-window
      // structured clone inside webContents.send were invisible to stall
      // attribution until this span (2026-08-17 analysis).
      // Reset the trailing timer — fires once after quiescence to push the
      // final fresh state (see comment above makeTrailingRebroadcast).
      trailingRebroadcast.schedule(workspaceId);
      void perfSpanAsync(
        'claude_fleet.observability.ingest_broadcast',
        async () => {
          const isLatest = summaryPushes.begin(workspaceId);
          const summary = await summaryForWorkspace(workspaceId);
          if (!isLatest()) return;
          broadcastObservabilitySummary(
            { workspaceId, summary },
            BrowserWindow.getAllWindows()
          );
        },
        { workspace_id: workspaceId }
      ).catch((e: unknown) => logBroadcastFailure(workspaceId, e));
    });
    // Per-tab mapping: when a brand-new claude JSONL appears in a
    // workspace, ask the pending-attach map if there's exactly one
    // recent unmapped attach for that workspace. If so, persist the
    // broker→claude pairing. Conservative single-match rule documented
    // in pendingAttaches.ts; concurrent attaches fall back to the
    // workspace summary (v1 behavior) until the user re-mounts a tab
    // alone and we can disambiguate.
    jsonlWatcher.on('new-session', ({ workspaceId, sessionId: claudeSessionId }) => {
      const { brokerSessionId, queued, logDrop } = pairNewSession(workspaceId);
      if (!brokerSessionId) {
        if (!logDrop) return;
        logError({
          source: 'main',
          type: 'new-session-dropped',
          level: 'info',
          message: `new-session for ${claudeSessionId} had no pending attach to pair with`,
          workspaceId,
          extra: { claudeSessionId }
        });
        return;
      }
      // Propagate any pending per-session mirror override onto the claude id —
      // synchronously, before this file's first batch reads the mirror policy.
      learnMirrorMapping(workspaceId, brokerSessionId, claudeSessionId);
      void (async () => {
        const previous = await learnBrokerSessionMapping(workspaceId, brokerSessionId, claudeSessionId);
        // Every learn leaves a trace; the two warn cases are the #195 evidence
        // trail — a FIFO consume that had to guess between tabs, and a mapping
        // silently flipping to a different claude session.
        if (queued.length > 1) {
          logError({
            source: 'main',
            type: 'mapping-ambiguous-consume',
            level: 'warn',
            message: `paired ${claudeSessionId} with broker ${brokerSessionId} by FIFO with ${queued.length} tabs pending — pairing is a guess`,
            workspaceId,
            extra: { claudeSessionId, consumed: brokerSessionId, queued }
          });
        } else {
          logError({
            source: 'main',
            type: 'mapping-learned',
            level: 'info',
            message: `paired ${claudeSessionId} with broker ${brokerSessionId}`,
            workspaceId,
            extra: { claudeSessionId, consumed: brokerSessionId }
          });
        }
        if (previous && previous !== claudeSessionId) {
          logError({
            source: 'main',
            type: 'mapping-remapped',
            level: 'warn',
            message: `broker ${brokerSessionId} remapped ${previous} → ${claudeSessionId}; a tab Refresh will now resume a different conversation`,
            workspaceId,
            extra: { brokerSessionId, from: previous, to: claudeSessionId }
          });
        }
      })().catch((e: unknown) =>
        logError({
          source: 'main',
          type: 'mapping-learn-failed',
          level: 'warn',
          message: `could not record ${brokerSessionId} → ${claudeSessionId}: ${e instanceof Error ? e.message : String(e)}`,
          workspaceId
        })
      );
    });
  }

  // Docker-daemon reachability (drives the #23 indicator) and image pulls are
  // Docker-specific; local workspaces need neither.
  ipcMain.handle('workspace:ping', () => (e2eDockerDown ? false : dockerBackend.ping()));
  ipcMain.handle('workspace:ensureImage', async (event, channelId: string, image?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    await dockerBackend.ensureImage((p) => {
      win?.webContents.send(`workspace:ensureImage:progress:${channelId}`, p);
    }, image);
  });

  // Resume-time image refresh: pull the workspace's image and report whether a
  // stopped container is now stale (a newer image landed) so the renderer can
  // recreate it to apply the update. Reuses the ensureImage progress channel.
  ipcMain.handle(
    'workspace:resumeImageStale',
    async (event, channelId: string, id: string): Promise<boolean> => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const manifest = await readWorkspaceManifest(id);
      if (!manifest) return false;
      return dockerBackend.isResumeImageStale(id, manifest.image, (p) => {
        win?.webContents.send(`workspace:ensureImage:progress:${channelId}`, p);
      });
    }
  );

  ipcMain.handle('workspace:list', async () => {
    const all = await listAllWorkspaces();
    // Keep the watcher's per-workspace mirror default fresh (cheap; runs on
    // the renderer's 5s poll, so manifest edits propagate without a restart).
    for (const w of all) setWorkspaceDefault(w.id, w.mirror.default);
    // Keep a port-detection monitor running for each live container workspace.
    // Reconciling here (the renderer polls workspace:list) covers start, pause,
    // stop, remove, and app launch without per-action hooks.
    portForward?.reconcile(
      all.filter((w) => w.state === 'running' && w.kind === 'container').map((w) => w.id)
    );
    mockPorts?.reconcile(all.filter((w) => w.state === 'running').map((w) => w.id));
    return withBrokerTokenMissing(await withGithubEnvMissing(await withAwsEnvMissing(await withEnvStale(all, envStaleDeps))));
  });

  ipcMain.handle(
    'workspace:create',
    async (_e, input: WorkspaceCreatePayload) => {
      // The id becomes this workspace's vault scope (resolveWorkspaceEnv
      // injects that bag into its env), so it may never name a host-only scope.
      assertRendererWorkspaceId(input?.id);
      const prior = await readWorkspaceManifest(input.id);
      assertNotRemoteSpec(input.kind, prior);
      const kind: WorkspaceKind = input.kind ?? 'container';
      const launcher = kind === 'local' ? sanitizeLauncher(input.launcher) : undefined;
      // Local workspaces run `claude` in a user-chosen host directory; validate
      // it here (the renderer also checks) so a bad path fails fast and clearly.
      if (kind === 'local') {
        const root = input.workspaceRoot?.trim();
        if (!root) {
          throw new Error('Pick a working directory for the local workspace.');
        }
        if (launcher?.mode === 'wsl') {
          // Accept a \\wsl.localhost UNC paste and normalize it to Linux form;
          // validate existence inside the distro via the shared helper.
          input.workspaceRoot = await normalizeAndValidateWslRoot(launcher, root);
        } else if (!(await fs.isDirectory(root))) {
          throw new Error(`Working directory does not exist: ${root}`);
        }
      }
      if (input.authMode === 'endpoint' && !input.endpointId) {
        throw new Error('Pick a model endpoint for this workspace.');
      }
      const mounts = await mountsFor(kind, input.id, input.mounts);
      // Set at create so the container gets its GitHub wiring now; a recreate keeps the stored access, never a stale form's.
      const newGithubAccess =
        kind === 'container' && !prior && input.githubAccess !== undefined && input.githubAccess !== null
          ? validateGithubAccess(input.githubAccess)
          : undefined;
      const githubAccess = kind === 'container' ? (prior ? prior.githubAccess : newGithubAccess) : undefined;
      const dockerAccess = sanitizeDocker(kind, input.docker);
      // A recreate keeps the stored policy; network:set is its only writer after create.
      const networkPolicy = kind === 'container' ? (prior?.network ?? sanitizeNetwork(kind, (input as { network?: unknown }).network)) : undefined;
      const remoteControl = sanitizeRemoteControl(kind, input.remoteControl);

      // Name-uniqueness is checked here (and not in the renderer alone) so
      // a stale list doesn't allow duplicates through.
      const existing = await findWorkspaceByName(input.name);
      if (existing && existing.id !== input.id) {
        throw new Error(`A workspace named "${input.name}" already exists.`);
      }

      // Bring up this workspace's per-id MCP listener (#117) before the backend
      // creates it: a local workspace's createWorkspace wires its --mcp-config
      // off the live socket, and a container's reconnecting socat bridge wants
      // the socket present as soon as it starts.
      ensureWorkspaceSocket(input.id);
      await syncDockerProxy(input.id, dockerAccess);

      const knowledgeCapture = input.knowledgeCapture === undefined ? undefined : normalizeCaptureSettings(input.knowledgeCapture);
      const ws = await backendForKind(kind).createWorkspace({
        id: input.id,
        name: input.name,
        workspaceSubdir: input.workspaceSubdir,
        env: input.env,
        image: input.image,
        resources: input.resources,
        mounts,
        authMode: input.authMode,
        endpointId: input.endpointId,
        harness: sanitizeHarness(input.harness, { kind, authMode: input.authMode }),
        kind,
        workspaceRoot: input.workspaceRoot,
        knowledgeCapture,
        githubAccess,
        docker: dockerAccess,
        network: networkPolicy,
        remoteControl
      });

      const spec: WorkspaceSpec = {
        id: input.id,
        name: input.name,
        description: input.description,
        labels: input.labels ?? [],
        color: input.color,
        // Container: the backend derived the private folder from the fleet root.
        // Local: it's the user-chosen host dir the backend echoed back.
        workspaceRoot: ws.workspaceRoot,
        workspaceSubdir: input.workspaceSubdir,
        kind,
        image: ws.image,
        authMode: input.authMode,
        endpointId: input.endpointId,
        harness: sanitizeHarness(input.harness, { kind, authMode: input.authMode }),
        launcher,
        // Sanitized here too: the create path builds the spec field by field,
        // so an unlisted field is silently dropped rather than persisted.
        terminalRenderer:
          input.terminalRenderer === 'dom' ||
          input.terminalRenderer === 'canvas' ||
          input.terminalRenderer === 'webgl'
            ? input.terminalRenderer
            : undefined,
        env: manifestEnvOnWrite(await vault.isMigrated(), prior?.env),
        resources: input.resources,
        mounts,
        docker: dockerAccess,
        network: networkPolicy,
        remoteControl,
        mirror: input.mirror ?? FACTORY_MIRROR,
        knowledgeCapture,
        // Recreating a deleted workspace keeps its opt-in; the renderer can't set it here.
        publish: prior?.publish,
        createdAt: ws.createdAt,
        lastUsedAt: ws.lastUsedAt
      };
      await writeWorkspaceManifest(spec);
      if (newGithubAccess) await getGithubAccessService().setWorkspaceAccess(spec.id, newGithubAccess);
      refreshAwsFiles(spec.id);
      if (spec.kind === 'container') refreshGithubFiles(spec.id);
      invalidateWorkspaceList();
      setWorkspaceDefault(spec.id, spec.mirror.default);
      jsonlWatcher?.registerWorkspace(input.id);
      if (spec.kind === 'local' && spec.workspaceRoot) {
        if (spec.launcher?.mode === 'wsl') {
          jsonlWatcher?.registerPolledLocalDir(
            input.id,
            wslLocalProjectsDir(
              spec.launcher.distro, spec.launcher.home, spec.workspaceRoot, encodeClaudeProjectDir
            )
          );
        } else {
          jsonlWatcher?.registerLocalWorkspace(input.id, spec.workspaceRoot);
        }
      }
      // Peer-status dir for the new workspace (#286): container → bind path;
      // local WSL → polled 9P dir; local native/custom → the shared host dir.
      if (peerStatusWatcher) {
        if (spec.kind === 'local') {
          if (spec.launcher?.mode === 'wsl') {
            peerStatusWatcher.registerPolledDir(
              wslLocalSessionsDir(spec.launcher.distro, spec.launcher.home)
            );
          } else {
            peerStatusWatcher.registerDir(hostLocalSessionsDir());
          }
        } else {
          peerStatusWatcher.registerDir(workspaceClaudeSessionsDir(input.id));
        }
      }

      // Auto-record the image into the library so the next create's
      // picker shows it (and any labels it was built with). Best-effort:
      // a failed inspect (image just pulled but inspect bombs) shouldn't
      // fail the workspace create.
      if (ws.image) {
        try {
          const inspected = await dockerBackend.inspectImage(ws.image);
          await imageLibrary.recordImage(inspected);
        } catch (err) {
          // eslint-disable-next-line no-console
          console.warn('imageLibrary.recordImage failed:', err);
        }
      }

      // Merge manifest fields back onto the backend's Workspace so the
      // renderer sees its color/labels/description immediately.
      return { ...ws, ...spec, state: ws.state, containerId: ws.containerId, status: ws.status };
    }
  );

  ipcMain.handle('images:list', () => imageLibrary.listImages());
  ipcMain.handle('images:remove', (_e, ref: string) => imageLibrary.removeImage(ref));

  ipcMain.handle('sessions:read', (_e, workspaceId: string) =>
    sessions.readInventory(workspaceId)
  );
  ipcMain.handle(
    'sessions:write',
    async (e, workspaceId: string, inventory: sessions.SessionInventory) => {
      await sessions.writeInventory(workspaceId, inventory);
      // Every window showing this workspace keeps the same inventory (pop-out windows).
      const saved = await sessions.readInventory(workspaceId);
      for (const w of BrowserWindow.getAllWindows()) {
        if (w.isDestroyed() || w.webContents === e.sender) continue;
        try { w.webContents.send('sessions:changed', workspaceId, saved); } catch { /* mid-teardown */ }
      }
      // After the inventory push, so no window mounts a closed tab that falls back to it.
      const writer = BrowserWindow.fromWebContents(e.sender);
      windowManager.pruneTabs(workspaceId, new Set(saved.sessions.map((s) => s.id)), writer?.id ?? null);
    }
  );

  // ── Sessions table (#3) ──────────────────────────────────────────────
  // Global, container-filterable list of past claude sessions. Eligibility
  // (hiding sessions whose workspace was deleted) is enforced here because
  // the DB layer doesn't know about on-disk manifests. Each row is overlaid
  // with its workspace's display name / color / state so the renderer can
  // group and label without a second round-trip.
  ipcMain.handle('sessions:list', async (_e, workspaceId?: string) => {
    const all = await listAllWorkspaces();
    const byId = new Map(all.map((w) => [w.id, w]));
    const rows = await perfSpanAsync('claude_fleet.sessions.list_db', () => listSessions(workspaceId));
    return rows.flatMap((r) => {
      const w = byId.get(r.workspaceId);
      // Eligibility: show a session iff its workspace still exists (manifest
      // present). A truly-deleted workspace (manifest removed) drops out of
      // listAllWorkspaces entirely, so `!w` filters it. A closed-but-kept
      // workspace keeps its manifest and shows here with state 'deleted'
      // (no live container) — still browsable/renamable/deletable, and
      // resume attempts to bring its container up (gracefully no-ops if it
      // can't be recreated).
      if (!w) return [];
      return [
        {
          ...r,
          workspaceName: w.name,
          workspaceColorHue: w.color?.hue ?? null,
          workspaceState: w.state,
          capture: isCaptureFork(r.id),
        }
      ];
    });
  });

  // Local sessions only; the session's workspace must still have a manifest.
  const localSessionWorkspace = async (sessionId: unknown): Promise<string | null> => {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    const row = await getSession(sessionId);
    if (!row || remoteBackend.isRemote(row.workspaceId)) return null;
    return (await listAllWorkspaces()).some((w) => w.id === row.workspaceId) ? row.workspaceId : null;
  };

  ipcMain.handle('sessions:chapters', async (_e, sessionId: unknown): Promise<Chapter[]> => {
    if (!(await localSessionWorkspace(sessionId))) return [];
    return listSessionChapters(sessionId as string);
  });

  ipcMain.handle(
    'history:context',
    async (_e, sessionId: unknown, ts: unknown, opts: unknown): Promise<ContextMessage[]> => {
      if (typeof ts !== 'number' || !Number.isSafeInteger(ts)) return [];
      if (!(await localSessionWorkspace(sessionId))) return [];
      const found = await sessionContextEvents(sessionId as string, ts);
      if (!found) return [];
      const o = (opts ?? {}) as { before?: unknown; after?: unknown };
      return pickContext(found.events, found.matchId, o.before, o.after);
    }
  );

  ipcMain.handle('sessions:rename', async (_e, sessionId: string, name: string) => {
    await renameSession(sessionId, name);
  });

  // Remove a session from the cache AND delete its on-disk transcript.
  // The watcher's 'unlink' handler clears its in-memory offset state but
  // does NOT drop DB rows, so deleteSession() does that explicitly. Unlink
  // is best-effort: a missing file (already gone) is fine.
  ipcMain.handle('sessions:delete', async (_e, workspaceId: string, sessionId: string) => {
    if (remoteBackend.isRemote(workspaceId)) return;
    await deleteSession(sessionId);
    try {
      await unlink(workspaceTranscriptPath(workspaceId, sessionId));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        logError({
          source: 'main',
          type: 'session-delete-unlink-failed',
          message: `failed to unlink transcript for ${sessionId}: ${(err as Error).message}`,
          extra: { workspaceId, sessionId }
        });
      }
    }
  });

  /**
   * Resume a past session: ensure its workspace's container is up (startWorkspace
   * unpauses a paused container, starts a stopped one, and is a no-op for a
   * running one), then hand the renderer the containerId so it can open a tab
   * that attaches with `--resume <sessionId>`. Returns null when the container
   * is gone (deleted workspace) and can't be brought up here — the renderer
   * surfaces that as a non-fatal "couldn't resume" notice.
   */
  ipcMain.handle(
    'sessions:resume',
    async (_e, workspaceId: string): Promise<{ containerId: string } | null> => {
      if (remoteBackend.isRemote(workspaceId)) return { containerId: workspaceId };
      const containerId = await (await backendFor(workspaceId)).startWorkspace(workspaceId);
      if (!containerId) return null;
      await touchWorkspaceUsed(workspaceId);
      invalidateWorkspaceList(); // startWorkspace may have brought a stopped container up
      scheduleClaudeFreshnessCheck(workspaceId);
      return { containerId };
    }
  );

  /** Mint a shell tab id (D232); its first `pty:attach` with `shell` CREATEs `$SHELL -l` in the container. */
  ipcMain.handle('sessions:createShell', async (_e, workspaceId: string): Promise<{ id: string }> => {
    if (!MOCK_MODE) {
      if ((await resolveKind(workspaceId)) !== 'container') throw new Error(SHELL_CONTAINER_ONLY);
      await realDocker.assertShellSupported(workspaceId);
    }
    return { id: `shell-${randomUUID()}` };
  });

  /**
   * Start an existing (live, possibly stopped) workspace by id. Returns
   * the workspace if a container with that id exists; null otherwise,
   * signalling the renderer to recreate from the saved manifest using the
   * normal create flow (which resolves vault credentials).
   */
  ipcMain.handle('workspace:start', async (_e, id: string): Promise<Workspace | null> => {
    const containerId = await (await backendFor(id)).startWorkspace(id);
    if (!containerId) return null;
    emitFleetEvent({ on: 'workspace.started', workspaceId: id });
    await touchWorkspaceUsed(id);
    scheduleClaudeFreshnessCheck(id);
    // Find the freshly-running workspace in the merged list so the
    // renderer gets the up-to-date state/status fields (invalidate first —
    // a cached pre-start list would hand back a stale 'deleted'/'stopped' row).
    invalidateWorkspaceList();
    const all = await listAllWorkspaces();
    return all.find((w) => w.id === id) ?? null;
  });

  ipcMain.handle('workspace:getManifest', async (_e, id: string) => {
    return readWorkspaceManifest(id);
  });

  /** Fold a newer-claude toast decision into the workspace manifest (#336).
   *  adopt: repin launcher.claudePath (new sessions only — live PTYs keep
   *  their running binary). ignore: persist ignoreClaudeVersion so the toast
   *  only returns for something strictly newer. */
  ipcMain.handle(
    'local:claude-update-decision',
    async (_e, workspaceId: string, decision: ClaudeUpdateDecision): Promise<void> => {
      const m = await readWorkspaceManifest(workspaceId);
      if (!m || m.launcher?.mode !== 'wsl') {
        throw new Error(`${workspaceId} is not a wsl-launcher workspace`);
      }
      await writeWorkspaceManifest({
        ...m,
        launcher: applyClaudeUpdateDecision(m.launcher, decision)
      });
    }
  );

  /**
   * Update a workspace's manifest in place without touching the container.
   * Used by the Saved-tab Resume flow to apply edited fields (description,
   * labels, etc.) before calling `workspace:start`. Env lives in the vault,
   * not the manifest — it's edited via vault:* IPC.
   * Container-level edits (env values, image) won't take effect until the
   * container is restarted — see the Phase 2 *restart-to-apply* banner.
   */
  ipcMain.handle(
    'workspace:writeManifest',
    async (_e, spec: Omit<WorkspaceSpec, 'workspaceRoot'> & { workspaceRoot?: string }) => {
      assertRendererWorkspaceId(spec?.id); // the id is a vault scope (#444)
      // Name-uniqueness across the fleet (own row excluded).
      const clash = await findWorkspaceByName(spec.name);
      if (clash && clash.id !== spec.id) {
        throw new Error(`A workspace named "${spec.name}" already exists.`);
      }
      const existing = await readWorkspaceManifest(spec.id);
      assertNotRemoteSpec(spec.kind, existing);
      // Container: workspaceRoot is derived — the canonical private folder under
      // the fleet root. Local (#16): it's the user-chosen host dir, supplied by
      // the renderer; fall back to the existing manifest's value if absent.
      let workspaceRoot: string;
      if (spec.kind === 'local') {
        workspaceRoot = spec.workspaceRoot?.trim() || existing?.workspaceRoot || '';
      } else {
        workspaceRoot = await fleetPrivateDir(spec.id);
      }
      // WSL mode: normalize and validate the working directory the same way
      // workspace:create does, so an edit with a changed or pasted UNC root
      // is accepted/rejected consistently.
      const incomingLauncher = sanitizeLauncher((spec as { launcher?: unknown }).launcher);
      if (spec.kind === 'local' && incomingLauncher?.mode === 'wsl' && workspaceRoot) {
        workspaceRoot = await normalizeAndValidateWslRoot(incomingLauncher, workspaceRoot);
      }
      // Authoritative: an edit that removes all mounts writes undefined, clearing them.
      const mounts = await mountsFor(spec.kind, spec.id, (spec as { mounts?: unknown }).mounts, existing?.mounts);
      const remoteIds = new Set((await listWorkspaceManifests()).filter((m) => m.kind === 'remote').map((m) => m.id));
      const added = (publishOnWrite(spec, existing?.publish, remoteIds, 0)?.to ?? []).filter((id) => !existing?.publish?.to.includes(id));
      // Read before `since` is stamped: a row below it was read from disk before then, so its session started earlier.
      // Only a save that adds a target touches the history store; without a seed the publisher skips that history by `since`.
      const seed = added.length ? await workspaceMaxEventId(spec.id).catch(() => null) : null;
      const publish = publishOnWrite(spec, existing?.publish, remoteIds, Date.now());
      if (seed !== null) for (const id of added) await setPublishCursor(spec.id, id, seed);
      // Merge OVER the existing manifest so fields the renderer doesn't manage
      // survive an edit. The edit form sends every form field (those win) but
      // omits `control` (committee grants, edited in the Committee rail #118)
      // and `installedLoadouts` (written by the loadouts engine #16); without
      // this merge a plain edit would silently wipe both. A key present in the
      // incoming spec — even set to undefined, e.g. clearing `accessibility` by
      // toggling reachability off — is authoritative and overrides existing.
      const beforeCapture = effectiveCaptureSettings(existing);
      const dockerAccess = 'docker' in spec ? sanitizeDocker(spec.kind, (spec as { docker?: unknown }).docker) : existing?.docker;
      await writeWorkspaceManifest({
        ...(existing ?? {}),
        ...spec,
        workspaceRoot,
        launcher: incomingLauncher,
        mounts,
        publish,
        docker: dockerAccess,
        remoteControl:
          'remoteControl' in spec
            ? sanitizeRemoteControl(spec.kind, (spec as { remoteControl?: unknown }).remoteControl)
            : existing?.remoteControl,
        harness: sanitizeHarness(spec.harness, spec),
        env: manifestEnvOnWrite(await vault.isMigrated(), existing?.env),
        remote: undefined
      });
      for (const id of existing?.publish?.to ?? []) if (!publish?.to.includes(id)) await deletePublishCursor(spec.id, id);
      publisher?.bump(spec.id);
      await syncDockerProxy(spec.id, dockerAccess).catch((e) =>
        logError({ source: 'main', level: 'warn', type: 'docker-proxy', message: String(e), workspaceId: spec.id }));
      if (!MOCK_MODE && spec.kind === 'container') {
        await getGateway().push().catch((e) =>
          logError({ source: 'main', level: 'warn', type: 'gateway', message: String(e), workspaceId: spec.id }));
      }
      // #483 §5a: a form edit of the capture settings is logged (actor 'user')
      // and re-applies transcript retention — both listen for this event.
      const afterCapture = effectiveCaptureSettings(await readWorkspaceManifest(spec.id));
      if (!captureSettingsEqual(beforeCapture, afterCapture)) {
        emitCaptureSettingsChanged({ workspaceId: spec.id, before: beforeCapture, after: afterCapture, actor: 'user', source: 'form' });
      }
    invalidateWorkspaceList();
    // Reflect a mirror-default edit in the watcher immediately (don't wait for
    // the next list poll).
    setWorkspaceDefault(spec.id, spec.mirror?.default ?? FACTORY_MIRROR.default);
  });

  // Per-workspace set of claude session UUIDs currently blocked on an
  // AskUserQuestion prompt (driven by the runner hook via the signal_input_wait
  // MCP tool). Pushed to renderers on every change; chips render it as "needs input".
  const inputWaitByWorkspace = new Map<string, Set<string>>();
  inputWaitSnapshot = () => [...inputWaitByWorkspace].filter(([, ids]) => ids.size > 0).map(([w, ids]) => [w, [...ids]]);
  function pushInputWait(workspaceId: string): void {
    const set = inputWaitByWorkspace.get(workspaceId) ?? new Set<string>();
    broadcastInputWait(
      { workspaceId, waitingSessionIds: [...set] },
      BrowserWindow.getAllWindows()
    );
    try {
      inputWaitObserver?.(workspaceId, [...set]);
    } catch (e) {
      logError({ source: 'main', type: 'inputwait-observer', level: 'warn', message: String(e), workspaceId });
    }
  }

  // Clear any "waiting on input" marks for the workspace backing this container
  // and push the cleared state, so a stopped/removed workspace's chip doesn't
  // stay violet. Best-effort: a container with no resolvable workspace is a no-op.
  async function clearInputWaitForContainer(containerId: string): Promise<void> {
    const all = await listAllWorkspaces().catch(() => []);
    const ws = all.find((w) => w.containerId === containerId);
    if (!ws) return;
    if (inputWaitByWorkspace.delete(ws.id)) pushInputWait(ws.id);
  }

  ipcMain.handle('docker:status', async (_e, workspaceId: string) => {
    assertRendererWorkspaceId(workspaceId);
    const m = await readWorkspaceManifest(workspaceId);
    const enabled = m?.kind === 'container' && m.docker?.enabled === true;
    const running = !MOCK_MODE && isDockerProxyRunning(workspaceId);
    const owned = MOCK_MODE || m?.kind !== 'container'
      ? { containers: 0, networks: 0, volumes: 0 }
      : await realDocker.ownedDockerCounts(workspaceId).catch(() => null);
    const mode = enabled && running ? await realDocker.containerAppEndpointMode(workspaceId).catch(() => true as const) : true;
    return { enabled, endpoint: enabled && running ? dockerEndpoint(undefined, appDockerPort(mode, dockerTcpPort()), appEndpointHost(mode)) : null, owned };
  });

  ipcMain.handle('workspace:stop', async (_e, containerId: string) => {
    await clearInputWaitForContainer(containerId);
    const result = await (await backendFor(containerId)).stopWorkspace(containerId);
    invalidateWorkspaceList();
    return result;
  });
  ipcMain.handle('workspace:pause', async (_e, containerId: string) => {
    await clearInputWaitForContainer(containerId);
    const result = await (await backendFor(containerId)).pauseWorkspace(containerId);
    invalidateWorkspaceList();
    return result;
  });
  // Committee pause/unpause (#119). `callerId` is the workspace acting as
  // manager; assertControl gates the effect. Exposed for the committee console
  // (#123); the manager's Claude reaches the same effects via the MCP tools.
  ipcMain.handle('committee:pause', (_e, callerId: string, targetId: string) =>
    committeePause(callerId, targetId)
  );
  ipcMain.handle('committee:unpause', (_e, callerId: string, targetId: string) =>
    committeeUnpause(callerId, targetId)
  );
  ipcMain.handle('committee:post', (_e, callerId: string, targetId: string, msg: string) =>
    committeePost(callerId, targetId, msg)
  );
  ipcMain.handle('committee:collect', (_e, callerId: string, targetId: string, since?: number) =>
    committeeCollect(callerId, targetId, since ?? 0)
  );
  ipcMain.handle('committee:status', (_e, callerId: string, targetId: string) =>
    committeeStatus(callerId, targetId)
  );
  ipcMain.handle('committee:roster', (_e, callerId: string) => committeeRoster(callerId));
  // Let the MCP committee_* tools reach the same effects (caller id from the
  // per-workspace socket instead of an IPC arg).
  setCommitteeHandlers({
    pause: committeePause,
    unpause: committeeUnpause,
    post: committeePost,
    collect: committeeCollect,
    status: committeeStatus,
    roster: committeeRoster
  });
  // Scoped reads (#122): teach the MCP read tools the caller's allowed set.
  setReadScopeResolver(allowedReadWorkspaces);
  setSkillHandlers({
    list: (callerId, allowed, args) => workspaceSkills.list(callerId, allowed, args),
    get: (callerId, allowed, args) => workspaceSkills.get(callerId, allowed, args)
  });
  setPortExposureHandlers({ expose: (callerId, args) => portExposure.declare(callerId, args) });
  setInputWaitHandler((callerId, sessionId, waiting) => {
    let set = inputWaitByWorkspace.get(callerId);
    if (!set) { set = new Set(); inputWaitByWorkspace.set(callerId, set); }
    if (waiting) set.add(sessionId); else set.delete(sessionId);
    pushInputWait(callerId);
  });
  setSessionMappingHandler(async (callerId, brokerSessionId, claudeSessionId) => {
    const { mode, previous } = await recordBrokerSessionMapping(callerId, brokerSessionId, claudeSessionId);
    if (mode === 'deferred') {
      // The hook named a session that hasn't written a transcript yet (a fresh
      // `/clear`). Parked rather than committed so an abandoned cleared session
      // can't strand the tab on a rowless phantom (#170) — promoted on its first
      // ingested line, or discarded if it never produces one.
      logError({
        source: 'main', type: 'mapping-deferred', level: 'info',
        message: `broker ${brokerSessionId} parked → ${claudeSessionId} via SessionStart hook (awaiting transcript; keeping ${previous})`,
        workspaceId: callerId,
        extra: { brokerSessionId, pending: claudeSessionId, keeping: previous, how: 'session-start-hook' }
      });
    } else if (previous && previous !== claudeSessionId) {
      logError({
        source: 'main', type: 'mapping-remapped', level: 'warn',
        message: `broker ${brokerSessionId} remapped ${previous} → ${claudeSessionId} via SessionStart hook (drift corrected)`,
        workspaceId: callerId,
        extra: { brokerSessionId, from: previous, to: claudeSessionId, how: 'session-start-hook' }
      });
    }
  });
  setSummaryStatusHandler((callerId, sessionId, phase, detail) => {
    // #230: the chapter-summary Stop hook is fire-and-forget into /dev/null, so
    // a dead #207 pipeline is otherwise invisible. Land each decision point in
    // the errors table. `rejected` is the one that means "the summarizer tried
    // and the model output was unusable" → warn; the rest are informational.
    logError({
      source: 'main',
      type: `summary-${phase}`,
      level: phase === 'rejected' ? 'warn' : 'info',
      message: `summarizer ${phase} for session ${sessionId}`,
      workspaceId: callerId,
      extra: { sessionId, phase, ...detail }
    });
  });
  setUsageRecorder((e) => recordUsageEvent(e));
  setConfigResolver(async (callerId) => {
    const m = await readWorkspaceManifest(callerId);
    const ep = m?.authMode === 'endpoint' && m.endpointId ? await getEndpoint(m.endpointId) : null;
    const workspaceEnv = await vault.resolveWorkspaceEnv(callerId);
    const effectiveEnv = { ...(ep ? { CF_SUMMARY_MODEL: ep.modelId } : {}), ...workspaceEnv };
    return resolveWorkspaceConfig(callerId, effectiveEnv, { version: appVersionString(), sha: appBuildSha() ?? null }, m?.image, {
      mode: m?.authMode ?? 'oauth',
      endpoint: ep ? { name: ep.name, baseUrl: ep.baseUrl, modelId: ep.modelId } : null
    });
  });

  ipcMain.handle('workspace:remove', async (_e, containerId: string, opts?: RemoveWorkspaceOpts) => {
    // Clear input-wait state before removal — after removal the workspace is
    // gone from listAllWorkspaces() and clearInputWaitForContainer can't resolve it.
    await clearInputWaitForContainer(containerId);
    // A saved (no-live) workspace passes its ULID in opts.id; prefer it so the
    // kind resolves even when there's no live containerId.
    const backend = MOCK_MODE ? mockDocker : backendForKind(await resolveRemoveKind(containerId, opts?.id));
    const result = await backend.removeWorkspace(containerId, opts);
    invalidateWorkspaceList();
    // A remove that keeps state can come back; only a state delete drops history.
    if (opts?.deleteState && opts.id && !MOCK_MODE) {
      const id = opts.id;
      void purgeWorkspace(id).catch((e) =>
        logError({ source: 'main', level: 'warn', type: 'workspace-purge', workspaceId: id, message: String(e) }));
    }
    // Tear down the per-id MCP listener + socket dir (#117). Keyed by workspace
    // id, which lives in opts.id (containerId is the Docker id). Best-effort.
    if (opts?.id) removeWorkspaceSocket(opts.id);
    if (opts?.deleteState && opts.id) stopDockerProxy(opts.id, { removeDir: true });
    if (opts?.id) getAwsCredBroker().forget(opts.id);
    if (opts?.id) forgetGithubWorkspace(opts.id);
    if (opts?.id) forgetNetworkWorkspace(opts.id);
    if (opts?.id) jsonlWatcher?.unregisterLocalWorkspace(opts.id);
    // Drop a container workspace's peer-status watch (its state dir, incl.
    // .claude/sessions, is removed). The shared host ~/.claude/sessions dir used
    // by local native workspaces is left registered — other local workspaces and
    // the user's own claude sessions share it (#286).
    if (opts?.id) peerStatusWatcher?.unregisterDir(workspaceClaudeSessionsDir(opts.id));
    if (opts?.deleteState && opts.id) windowManager.forgetWorkspace(opts.id);
    if (opts?.id) {
      const id = opts.id;
      browserDialer?.forget(id);
      void browser.forgetWorkspace(id, opts.deleteState === true).catch((e) =>
        logError({ source: 'main', level: 'warn', type: 'browser-forget', workspaceId: id, message: String(e) }));
    }
    return result;
  });

  ipcMain.handle('app:mockMode', () => MOCK_MODE);

  ipcMain.handle(
    'ports:open',
    async (
      _e,
      workspaceId: string,
      containerPort: number,
      via?: OpenVia,
      opts?: { target?: 'tab' | 'external' }
    ): Promise<{ hostPort: number | null; tabUrl?: string }> => {
      const v: OpenVia = via === 'popup' || via === 'fallback' ? via : 'rail';
      // Container ports open in a browser tab (D233) unless the caller asks for the system browser.
      const toTab = opts?.target !== 'external' && (MOCK_MODE || (await resolveKind(workspaceId)) === 'container');
      const tabUrl = `http://localhost:${containerPort}/`;
      if (!portForward) {
        // Mock mode: no real broker; a deterministic stub host port.
        portExposure.recordOpen(workspaceId, containerPort, v);
        return toTab ? { hostPort: null, tabUrl } : { hostPort: 65000 };
      }
      if (portExposure.isLocalServing(workspaceId, containerPort)) {
        if (!(await probeLocalHttp(containerPort))) return { hostPort: null };
        portExposure.recordOpen(workspaceId, containerPort, v);
        void shell.openExternal(`http://localhost:${containerPort}`);
        return { hostPort: containerPort };
      }
      // The toast is sticky, so the server may be long gone by click time.
      // hostPort: null tells the renderer to toast an error instead of the
      // browser opening a dead localhost tab.
      if (!(await portForward.verifyPort(workspaceId, containerPort))) {
        return { hostPort: null };
      }
      if (toTab) {
        portExposure.recordOpen(workspaceId, containerPort, v);
        return { hostPort: null, tabUrl };
      }
      const { hostPort } = await portForward.openPort(workspaceId, containerPort);
      portExposure.recordOpen(workspaceId, containerPort, v);
      void shell.openExternal(`http://127.0.0.1:${hostPort}`);
      return { hostPort };
    }
  );

  ipcMain.handle('ports:dismiss', (_e, workspaceId: string, port: number) => {
    portExposure.recordDismiss(workspaceId, port);
  });

  // Serving rail state: seed on renderer mount/reload. Mock mode serves the
  // fake feed; real mode the PortForwardManager snapshot.
  ipcMain.handle('ports:list', () =>
    ((portForward ?? mockPorts)?.snapshot() ?? []).map(({ workspaceId, ports }) => ({
      workspaceId,
      ports: labeled(workspaceId, ports)
    }))
  );

  ipcMain.handle(
    'ports:kill',
    async (_e, workspaceId: string, port: number): Promise<{ ok: boolean; error?: string }> => {
      if (!portForward) return mockPorts?.kill(workspaceId, port) ?? { ok: false, error: 'unavailable' };
      return portForward.killPort(workspaceId, port);
    }
  );

  ipcMain.handle('fs:isDirectory', (_e, path: string) => fs.isDirectory(path));
  ipcMain.handle('fs:mkdirp', (_e, path: string) => fs.mkdirp(path));

  // ── WSL probe (#253) ─────────────────────────────────────────────────────
  ipcMain.handle('local:listWslDistros', () => {
    if (process.platform !== 'win32') return { distros: [], defaultDistro: null };
    return listWslDistros(wslProbeDeps);
  });
  ipcMain.handle('local:probeWslDistro', (_e, distro: string) => {
    if (process.platform !== 'win32') throw new Error('WSL probing is Windows-only');
    if (typeof distro !== 'string' || !/^[\w.-]+$/.test(distro)) {
      throw new Error('invalid distro name');
    }
    return probeWslDistro(distro, wslProbeDeps);
  });

  // Reveal a host path in the OS file manager (Finder/Explorer/etc.). Returns
  // '' on success, or an error string. Under WSL `shell.openPath` can't reach a
  // GUI file manager (no xdg-open / no Linux file manager), so route through
  // explorer.exe instead. Neither path rejects — callers get a string.
  // `distro` (wsl-launcher workspaces) marks the path as living inside that
  // distro, so the Windows app reveals it via \\wsl.localhost\<distro>\… — a
  // bare Linux path is not resolvable by Explorer (#387).
  ipcMain.handle('fs:openPath', async (_e, path: string, distro?: string) => {
    if (typeof path !== 'string' || path.length === 0) return 'No path provided';
    return openHostPath(path, typeof distro === 'string' && distro.length > 0 ? distro : undefined);
  });

  // ── Loadout library (#16-followup) ───────────────────────────────────────
  ipcMain.handle('loadouts:list', () => loadouts.listLoadouts());
  ipcMain.handle('loadouts:get', (_e, id: string) => loadouts.getLoadout(id));
  // Install/uninstall write `installedLoadouts` onto the manifest, which the
  // merged workspace list carries — invalidate so the Library reflects it.
  ipcMain.handle('loadouts:automations', (_e, workspaceId: string, loadoutId: string, allowHost?: boolean) =>
    loadouts.previewLoadoutAutomations(workspaceId, loadoutId, allowHost === true));
  ipcMain.handle('loadouts:install', async (_e, workspaceId: string, loadoutId: string, opts?: { source?: string; version?: string; force?: boolean; automations?: string[]; allowHost?: boolean; adopt?: string[] }) => {
    const result = await ensureAndInstall(workspaceId, loadoutId, opts ?? {});
    void recomputeLoadoutUpdates().catch(() => {});
    invalidateWorkspaceList();
    workspaceSkills.invalidate(workspaceId);
    return result;
  });
  ipcMain.handle('loadouts:uninstall', async (_e, workspaceId: string, loadoutId: string) => {
    const result = await loadouts.uninstallLoadout(workspaceId, loadoutId);
    void recomputeLoadoutUpdates().catch(() => {});
    invalidateWorkspaceList();
    workspaceSkills.invalidate(workspaceId);
    return result;
  });
  // Reveal a loadout's source folder in the OS file manager (review-modal action).
  ipcMain.handle('loadouts:openFolder', async (_e, id: string) => {
    const dir = loadoutDir(id);
    return openHostPath(dir);
  });
  ipcMain.handle('loadouts:catalog', async (_e, workspaceId?: string) => {
    const catalog = await buildLoadoutCatalog(workspaceId);
    void recomputeLoadoutUpdates().catch(() => {});
    return catalog;
  });
  ipcMain.handle('loadouts:updates', () => loadoutUpdates());
  ipcMain.handle('loadouts:sourceErrors', () => loadoutSources.sourceFailures());
  ipcMain.handle('loadouts:fileStatus', (_e, workspaceId: string, loadoutId: string) =>
    loadouts.loadoutFileStatusFor(workspaceId, loadoutId));
  ipcMain.handle('loadouts:fileDiff', (_e, workspaceId: string, loadoutId: string, path: string) =>
    loadouts.loadoutFileDiff(workspaceId, loadoutId, path));
  ipcMain.handle('loadouts:setFavorite', (_e, id: string, on: boolean) => setFavorite(id, on));
  ipcMain.handle('loadouts:listSources', () => loadoutSources.listSourceInfo());
  ipcMain.handle('loadouts:addSource', (_e, base: string, cred?: loadoutSources.SourceCredentialInput) =>
    loadoutSources.addSource(base, cred)
  );
  ipcMain.handle(
    'loadouts:setSourceCredential',
    (_e, base: string, cred: loadoutSources.SourceCredentialInput | null) =>
      loadoutSources.setSourceCredential(base, cred)
  );
  ipcMain.handle('loadouts:removeSource', (_e, base: string) => loadoutSources.removeSource(base));
  ipcMain.handle('loadouts:refreshSource', (_e, base: string) => loadoutSources.browseSource(base, { refresh: true }));

  // App-level settings. The fleet root is the single host dir holding every
  // workspace's private folder (<root>/<id>) plus the shared folder
  // (<root>/shared). `sharedDir` is returned alongside so the renderer can
  // surface a "Shared" link without recomputing the join.
  ipcMain.handle('config:unreadablePath', () => configUnreadablePath());
  ipcMain.handle('config:get', async () => ({
    fleetRoot: await getFleetRoot(),
    sharedDir: await fleetSharedDir(),
    disableHardwareAcceleration: await getHardwareAccelDisabled(),
    terminalRenderer: await getTerminalRenderer(),
    capturePty: (await getCapturePty()) ?? '',
    captureEnabled: await getCaptureEnabled(),
    autoReloadLoadouts: await getAutoReloadLoadouts(),
    usageBudget: await getUsageBudget(),
    uiPrefs: await getUiPrefs(),
    perfTelemetry: await getPerfTelemetry(),
    perfOtlp: await getPerfOtlp(),
    knowledgeCapture: await getKnowledgeCapture(),
    knowledgeCaptureDailyCap: await getKnowledgeCaptureDailyCap()
  }));
  ipcMain.handle('config:setAutoReloadLoadouts', async (_e, enabled: boolean) => {
    await setAutoReloadLoadouts(!!enabled);
    return { autoReloadLoadouts: await getAutoReloadLoadouts() };
  });
  ipcMain.handle(
    'config:setUsageBudget',
    async (_e, preset: UsageBudgetPreset, customTokens: number) => {
      await setUsageBudget(preset, Number(customTokens));
      return { usageBudget: await getUsageBudget() };
    }
  );
  // Display preferences (budget-bar/session-cost visibility, session-list
  // filters). Accepts a partial; the settings modal sends all four keys.
  ipcMain.handle('config:setUiPrefs', async (_e, prefs: unknown) => {
    await setUiPrefs((prefs ?? {}) as Partial<import('./config.js').UiPrefs>);
    return { uiPrefs: await getUiPrefs() };
  });
  // Plan-usage bar numerator: total tokens spent across the fleet in the
  // trailing rolling window. The allowance (denominator) lives in config.
  ipcMain.handle('usage:rollingSpend', async () => {
    const windowMs = USAGE_BUDGET_WINDOW_HOURS * 60 * 60 * 1000;
    return {
      spentTokens: await perfSpanAsync('claude_fleet.usage.tokens_spent', () => tokensSpentSince(Date.now() - windowMs)),
      windowHours: USAGE_BUDGET_WINDOW_HOURS
    };
  });
  ipcMain.handle('config:setFleetRoot', async (_e, path: string) => {
    await setFleetRoot(path);
    return { fleetRoot: await getFleetRoot(), sharedDir: await fleetSharedDir() };
  });
  ipcMain.handle('config:setHardwareAccelDisabled', async (_e, disabled: boolean) => {
    await setHardwareAccelDisabled(!!disabled);
    return { disableHardwareAcceleration: await getHardwareAccelDisabled() };
  });

  // Effective renderer for one pane: workspace override → global → 'dom'.
  // Resolved in main so the renderer never has to know the precedence rules.
  ipcMain.handle('config:terminalRendererFor', async (_e, workspaceId: string) => {
    let override: TerminalRenderer | undefined;
    try {
      override = (await readWorkspaceManifest(workspaceId))?.terminalRenderer;
    } catch {
      /* unknown/unreadable workspace — fall through to the global setting */
    }
    return resolveTerminalRenderer(override);
  });

  ipcMain.handle('config:setCapturePty', async (_e, dir: unknown) => {
    await setCapturePty(typeof dir === 'string' ? dir : '');
    return { capturePty: (await getCapturePty()) ?? '' };
  });

  ipcMain.handle('config:setCaptureEnabled', async (_e, enabled: unknown) => {
    await setCaptureEnabled(enabled === true);
    return { captureEnabled: await getCaptureEnabled() };
  });

  ipcMain.handle('config:setTerminalRenderer', async (_e, renderer: unknown) => {
    await setTerminalRenderer(renderer as TerminalRenderer);
    return { terminalRenderer: await getTerminalRenderer() };
  });

  ipcMain.handle('config:setPerfTelemetry', async (_e, enabled: boolean) => {
    await setPerfTelemetry(enabled === true);
    await reapplyPerfConfig();
    return getEffectivePerf() ? getPerfStatus() : PERF_STATUS_UNINITIALIZED;
  });

  ipcMain.handle('config:setPerfOtlp', async (_e, enabled: boolean, endpoint: string) => {
    await setPerfOtlp(enabled === true, String(endpoint ?? ''));
    await reapplyPerfConfig();
    return getEffectivePerf() ? getPerfStatus() : PERF_STATUS_UNINITIALIZED;
  });

  ipcMain.handle('config:setKnowledgeCapture', (_e, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('config:setKnowledgeCapture expects a boolean');
    return setKnowledgeCapture(enabled);
  });

  ipcMain.handle('config:setKnowledgeCaptureDailyCap', (_e, n: unknown) => {
    if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('config:setKnowledgeCaptureDailyCap expects a number');
    return setKnowledgeCaptureDailyCap(n);
  });

  ipcMain.handle('perf:status', async () => getEffectivePerf() ? getPerfStatus() : PERF_STATUS_UNINITIALIZED);

  // One-way renderer→main latency sample batches (perf Phase 2). Not an
  // invoke: no response, no span (instrumentIpcHandle wraps handle() only).
  // One-way renderer→main snapshot of the side rail's open tabs, served by list_tabs.
  ipcMain.on('tabs:report', (_e, payload: unknown) => {
    const report = sanitizeTabReport(payload);
    if (report) setTabReport(report);
  });

  ipcMain.on('perf:samples', (_e, payload: unknown) => {
    if (!getEffectivePerf()?.recording) return; // belt and braces — renderer also gates
    const batch = sanitizePerfSamples(payload);
    if (!batch) return;
    const ws = handleWorkspaceId.get(batch.sessionId) ?? null;
    const sess = handleBrokerSessionId.get(batch.sessionId) ?? null;
    if (sess === null) return; // handle already torn down — don't record unattributable rows
    for (const s of batch.samples) recordLatencySample(s.kind, ws, sess, s.durMs);
  });

  // One-way main→renderer recording-state push (perf Phase 2): fires on
  // every perf reconfigure — Settings toggle, MCP perf_set. The startup
  // initPerf predates this listener, so initial state reaches windows via
  // the perf:status pull rather than a push.
  setPerfStateListener((recording) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('perf:state', recording);
    }
  });

  // OS suspend/resume → stall-sampler discard (perf.ts stays Electron-free).
  powerMonitor.on('suspend', () => perfNotePowerEvent('suspend'));
  powerMonitor.on('resume', () => perfNotePowerEvent('resume'));

  // Per-process memory for the 60 s `mem` rows (perf.ts stays Electron-free).
  // Electron reports KB; privateBytes exists on Windows only. The context
  // counts let analysis normalize RAM by load (MB per attached PTY / workspace).
  setPerfMemorySource(() => ({
    procs: app.getAppMetrics().map((p) => ({
      pid: p.pid,
      type: p.type,
      ...(p.name ? { name: p.name } : {}),
      workingSetMb: Math.round(p.memory.workingSetSize / 102.4) / 10,
      ...(p.memory.privateBytes !== undefined ? { privateMb: Math.round(p.memory.privateBytes / 102.4) / 10 } : {})
    })),
    context: {
      ptySessions: ptySessions.size,
      workspacesAttached: new Set(handleWorkspaceId.values()).size,
      windows: BrowserWindow.getAllWindows().length
    }
  }));

  // ── Model-endpoint registry (#250) ─────────────────────────────────────
  const endpointServers = new EndpointServerController({
    platform: process.platform,
    // Loading a large model from a cold disk cache can take minutes.
    exec: (file, args) => execFileAsync(file, args, { timeout: 300_000, windowsHide: true }),
    probe: probeServerState
  });
  ipcMain.handle('endpoints:list', () => listEndpoints());
  ipcMain.handle('endpoints:save', (_e, input: Omit<ModelEndpoint, 'id' | 'hasApiKey'> & { id?: string }) =>
    saveEndpoint(input)
  );
  ipcMain.handle('endpoints:serverStatus', async (_e, id: string) => endpointServers.status(await getEndpoint(id)));
  ipcMain.handle('endpoints:serverRun', async (_e, id: string, action: unknown) => {
    if (action !== 'start' && action !== 'stop') throw new Error('Unknown server action');
    await endpointServers.run(await getEndpoint(id), action);
  });
  ipcMain.handle('endpoints:delete', (_e, id: string) => deleteEndpoint(id));
  ipcMain.handle('endpoints:setApiKey', (_e, id: string, value: string | null) => setEndpointApiKey(id, value));
  ipcMain.handle('endpoints:probe', (_e, baseUrl: string, modelId: string, apiKey?: string | null) =>
    probeEndpoint(baseUrl, modelId, apiKey ?? null)
  );

  ipcMain.handle('dialog:pickDirectory', async (event, defaultPath?: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showOpenDialog(win!, {
      properties: ['openDirectory'],
      defaultPath,
      title: 'Select workspace root'
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  ipcMain.handle('clipboard:write', (_e, text: string) => {
    if (typeof text === 'string' && text.length > 0) clipboard.writeText(text);
  });
  ipcMain.handle('clipboard:read', () => clipboard.readText());
  // Image on the clipboard, as PNG bytes — drives Ctrl+V image ingestion
  // (the renderer can't read clipboard image bytes directly under
  // contextIsolation). Null when the clipboard holds no image.
  ipcMain.handle('clipboard:readImage', () => {
    const img = clipboard.readImage();
    if (img.isEmpty()) return null;
    return { bytes: new Uint8Array(img.toPNG()), mime: 'image/png' };
  });

  // Drag-and-drop ingestion. Routed to the selected workspace by the
  // renderer; each saves into `<fleetRoot>/<id>/_dropped/` and returns a path
  // the agent in that workspace can actually open — backend-aware (#393): the
  // `/workspace` bind mount for a container, the host path for a native local
  // workspace, or the `/mnt/<drive>` in-distro view for a wsl-launcher one
  // (files.ts:agentPath → localLauncher.ts:agentDropboxPath). These touch only
  // the host filesystem (+ a fetch for URL drops), so the real module works in
  // mock mode too. Errors (over-limit, unreachable URL, an untranslatable wsl
  // path) propagate to the renderer, which toasts them.
  ipcMain.handle('files:dropOsFiles', (_e, workspaceId: string, sourcePaths: string[]) =>
    files.dropOsFiles(workspaceId, sourcePaths)
  );
  ipcMain.handle('files:dropBytes', (_e, workspaceId: string, payload: files.DropBytesPayload) =>
    files.dropBytes(workspaceId, payload)
  );
  ipcMain.handle('files:dropUrl', (_e, workspaceId: string, url: string) =>
    files.dropUrl(workspaceId, url)
  );
  ipcMain.handle('files:dropText', (_e, workspaceId: string, payload: files.DropTextPayload) =>
    files.dropText(workspaceId, payload)
  );

  ipcMain.handle(
    'menu:showTerminalContextMenu',
    async (event, opts: { hasSelection: boolean }) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) return null;
      return new Promise<'copy' | 'paste' | 'selectAll' | null>((resolve) => {
        let resolved = false;
        const settle = (choice: 'copy' | 'paste' | 'selectAll' | null) => {
          if (resolved) return;
          resolved = true;
          resolve(choice);
        };
        const menu = Menu.buildFromTemplate([
          { label: 'Copy', enabled: opts.hasSelection, click: () => settle('copy') },
          { label: 'Paste', click: () => settle('paste') },
          { type: 'separator' },
          { label: 'Select All', click: () => settle('selectAll') }
        ]);
        menu.popup({ window: win, callback: () => settle(null) });
      });
    }
  );

  // Per-workspace vault (vault:*): the guarded surface lives in vaultIpc.ts so
  // its fail-closed scope/key checks unit-test without electron (#444).
  const vaultWorkspaceKind = (ws: string): Promise<VaultWorkspaceKind> => resolveVaultWorkspaceKind(ws, {
    manifestKind: async (id) => (await readWorkspaceManifest(id))?.kind ?? null,
    mockWorkspaces: MOCK_MODE ? () => mockDocker.listLiveWorkspaces() : undefined
  });
  // Bound once the identity service exists below.
  let patChanged = <T>(write: () => Promise<T>): Promise<T> => write();
  const vaultIpcDeps: VaultIpcDeps = watchPatWrites({
    isVaultAvailable: vault.isVaultAvailable,
    listModelEntries: vault.listModelEntries,
    getRootValue: vault.getRootValue,
    revealValue: vault.revealValue,
    putKey: vault.putKey,
    renameKey: vault.renameKey,
    deleteKey: vault.deleteKey,
    setLine: vault.setLine,
    removeLine: vault.removeLine,
    copyWorkspace: vault.copyWorkspace,
    applyWorkspaceEdits: vault.applyWorkspaceEdits,
    deleteAllForWorkspace: vault.deleteAllForWorkspace,
    pendingFor: (ws: string) => isEnvPending(ws, { ...envStaleDeps, kind: vaultWorkspaceKind }),
    workspaceKind: vaultWorkspaceKind,
    changed: () => {
      invalidateWorkspaceList();
      for (const w of BrowserWindow.getAllWindows()) {
        if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
        try { w.webContents.send('vault:changed'); } catch { /* mid-teardown */ }
      }
    }
  }, (write) => patChanged(write));
  registerVaultIpc(ipcMain, vaultIpcDeps);

  // GitHub sign-in (identity:*). The token stays in the host-only vault scope
  // identity:github; private ghcr.io loadout sources borrow it via the hook.
  const githubClientId: GithubClientIdDeps = {
    env: () => process.env[GITHUB_CLIENT_ID_ENV],
    getConfig: getGithubClientIdConfig,
    // A different App's client ID can't scope or revoke this App's tokens.
    setConfig: async (v) => {
      const before = await getGithubClientIdConfig();
      const previous = (await readGithubClientId(githubClientId)).value;
      await setGithubClientIdConfig(v);
      if ((await getGithubClientIdConfig()) === before) return;
      // The old App's sign-in can't mint tokens through the new one.
      await identity.clientIdChanged(previous, revokeGithubBaseToken);
      githubSignInChanged('client-id');
    },
    builtin: BUILTIN_GITHUB_CLIENT_ID
  };
  const identity = new IdentityService({
    vault,
    clientId: async () => (await readGithubClientId(githubClientId)).value,
    patToken: () => vault.getRootValue('GITHUB_TOKEN')
  });
  patChanged = (write) => identity.patChanged(write);
  registerIdentityIpc(ipcMain, identity);
  registerGithubClientIdIpc(ipcMain, githubClientId);
  remoteToken = () => identity.bearerToken();
  remoteRecover = (t) => identity.recover(t);
  remoteLogin = () => identity.currentLogin();
  identity.startRefresh().catch((err: unknown) => logError({ source: 'main', level: 'warn', type: 'identity-start-refresh', message: String(err) }));
  remoteSso = async () => ssoLink((await identity.status().catch(() => null))?.sso);
  setGithubSignIn({
    clientId: async () => (await readGithubClientId(githubClientId)).value,
    workspaceToken: () => identity.workspaceToken(),
    workspaceTokenState: () => identity.workspaceTokenState()
  });
  identity.onChange(({ cause, signedIn }) => {
    // A refresh keeps outstanding scoped tokens: each is revoked when its operation ends.
    githubSignInChanged(cause === 'token-refreshed' ? null : cause === 'revoked' ? 'sign-in-revoked' : cause);
    // Reconnects on sign-in and token refresh (D174).
    void remoteAuth.identityChanged({ cause, signedIn });
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
      try { w.webContents.send('identity:changed', { cause, signedIn }); } catch { /* mid-teardown */ }
    }
  });
  remoteAuthStarted = remoteAuth.start().catch(() => undefined);

  // AWS Identity Center sign-in (aws:*). Tokens stay in the host-only vault scope identity:aws.
  const awsSso = getAwsSsoService();
  registerAwsIpc(ipcMain, awsSso);
  awsSso.startRefresh().catch((err: unknown) => logError({ source: 'main', level: 'warn', type: 'aws-start-refresh', message: err instanceof Error ? err.name : 'unknown' }));
  awsSso.onChange(({ cause }) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
      try { w.webContents.send('aws:changed', { cause }); } catch { /* mid-teardown */ }
    }
  });
  registerRemoteIpc(ipcMain, {
    backend: remoteBackend,
    accountStatus: () => identity.status(),
    readManifest: readWorkspaceManifest,
    listManifests: listWorkspaceManifests,
    confirm: confirmRemote,
    writeManifest: writeWorkspaceManifest,
    findByName: findWorkspaceByName,
    invalidate: invalidateWorkspaceList,
    drainStates: () => drainRelay.snapshot(),
    authState: async () => {
      await remoteAuthStarted;
      return remoteAuth.snapshot();
    }
  });
  registerFederationIpc(ipcMain, federated, localSearch);
  registerRemoteAutomationsIpc(ipcMain, federated);
  if (jsonlWatcher && !MOCK_MODE) {
    publisher = startPublisher({
      manifests: () => listWorkspaceManifests(),
      publish: (url, batch) => remoteBackend.clientFor(url).publish(batch),
      secretValues: (spec) => publishSecretValues(spec, vault, () => identity.bearerToken(), getEndpoint),
      events: publishableEvents,
      getCursor: getPublishCursor,
      setCursor: setPublishCursor,
      withheld: withheldSessions,
      log: (e) => logError({ source: 'main', ...e })
    });
    jsonlWatcher.on('ingest', ({ workspaceId }) => publisher?.bump(workspaceId));
  }
  registerPublishIpc(ipcMain, {
    readManifest: readWorkspaceManifest,
    unpublish: (url, sessionId) => remoteBackend.clientFor(url).unpublish(sessionId),
    withhold: withholdSession,
    idle: (ws) => publisher?.idle(ws) ?? Promise.resolve(),
    writeManifest: async (spec) => {
      await writeWorkspaceManifest(spec);
      invalidateWorkspaceList();
    },
    resetCursor: deletePublishCursor,
    exclusive: (ws, fn) => (publisher ? publisher.exclusive(ws, fn) : fn()),
    countBackfill: backfillSessionCount,
    bump: (ws) => publisher?.bump(ws)
  });
  relayTimer = setInterval(() => { summaryRelay.sync(); syncRemoteNotices(); }, 15_000);
  relayTimer.unref?.();
  loadoutSources.setGithubTokenProvider(() => identity.packagesToken());

  // A popout closed with its tabs still attached never sends `pty:detach`.
  const handleOwners = createHandleOwners((h) => detachHandle(h));
  ipcMain.handle(
    'pty:attach',
    async (
      event,
      containerId: string,
      brokerSessionId: string,
      cols: number,
      rows: number,
      resumeOf?: string,
      foreground?: boolean,
      afterRestart?: boolean,
      shell?: boolean
    ) => {
      // Internal handle id, used by the renderer to address subsequent
      // input/resize/detach calls. Distinct from brokerSessionId (which
      // is the workspace-persistent id the broker keys its session map
      // by). The renderer doesn't need to learn the broker id.
      const ptyHandleId = randomUUID();
      const isShell = shell === true;
      if (isShell && !MOCK_MODE && (await resolveKind(containerId)) !== 'container') throw new Error(SHELL_CONTAINER_ONLY);
      const b = await backendFor(containerId);
      let handle: PtyHandle;
      try {
        handle = await b.attachPty(containerId, brokerSessionId, cols, rows, isShell ? undefined : resumeOf, {
          foreground: foreground === true,
          noCreate: afterRestart === true,
          ...(isShell ? { shell: true } : {})
        });
      } catch (err) {
        if (err instanceof SpawnCancelledError) throw err;
        // Capture the broker's recent stdout/stderr so the user has
        // something to diagnose with. The classic symptom we're chasing
        // is "broker: ATTACHED timed out" after a pause/resume — the
        // broker is alive but slow to dispatch the response. Without
        // these logs we have no visibility into what the broker is
        // doing on the other side of the socket. Best-effort: if the
        // logs call itself fails (container gone, dockerode flaked),
        // getBrokerLogs returns '' and we just rethrow the original.
        const brokerLog = await b.getBrokerLogs(containerId, 100);
        logError({
          source: 'main',
          type: 'pty-attach-failed',
          message: `pty:attach failed: ${(err as Error).message}`,
          stack: err instanceof Error ? err.stack : undefined,
          extra: {
            brokerSessionId,
            containerId,
            cols,
            rows,
            brokerLog: brokerLog || '(no broker logs available)',
          },
        });
        throw err;
      }
      ptySessions.set(ptyHandleId, handle);
      handleOwners.add(event.sender, ptyHandleId);
      // Seed the width-agreement baseline with the size claude was spawned at.
      handleWantedSize.set(ptyHandleId, { cols, rows });
      // Remember which workspace this handle belongs to so committee `post`
      // (#120) can reuse it. containerId is the Docker id (or, for local, the
      // ULID); match it back to the workspace's ULID via the merged list.
      const owner = (await listAllWorkspaces()).find(
        (w) => w.containerId === containerId || w.id === containerId
      );
      if (owner) handleWorkspaceId.set(ptyHandleId, owner.id);
      staleHandles.minted(ptyHandleId, owner?.id ?? null);
      const signalOwner = owner && !isShell && hostRunsSignals(owner.kind) ? owner : null;
      handleBrokerSessionId.set(ptyHandleId, brokerSessionId);
      // No-op unless CLAUDE_FLEET_CAPTURE_PTY is set (ptyCapture.ts, #268).
      const capture = createPtyCapture({
        configuredDir: await getEffectiveCaptureDir(),
        handleId: ptyHandleId,
        workspaceId: owner?.id ?? null,
        brokerSessionId,
        cols,
        rows
      });
      if (capture) ptyCaptures.set(ptyHandleId, capture);
      perfSetSpanContext({ workspaceId: owner?.id, sessionId: brokerSessionId });
      // Diagnostic: ptySessions.size should oscillate around the count of
      // currently-mounted TerminalSession components. Unbounded growth =
      // detach isn't running (renderer cleanup race) or isn't reaching
      // here (channel mismatch). Surfaced via error.log so we can
      // correlate against attach failures across long sessions.
      logError({
        source: 'main',
        // Success, not a failure: recordError persists `level ?? 'error'`, so an
        // unspecified level would store this as `error` and the create modal, which
        // styles entries by level, would flash it red (#210). Pin it to `info`.
        level: 'info',
        type: 'pty-attach',
        message: `pty:attach OK (live=${ptySessions.size})`,
        // cols/rows are the dimensions the broker spawned the PTY at.
        // If they're the xterm default (80x24) when the host element is
        // actually larger, claude will lay out at the wrong size and
        // subsequent resize will scramble its scrollback. Captured here
        // so we can regression-test that attach happens after fit.
        extra: {
          brokerSessionId,
          containerId,
          ptyHandleId,
          cols,
          rows,
          live: ptySessions.size
        }
      });

      const win = BrowserWindow.fromWebContents(event.sender);
      // Host-side busy detection (#121): scan the SAME broker output stream in
      // main, so the committee's "is this expert done?" signal never depends on
      // renderer React state. Reuses the (pure) ActivityDetector. The
      // unknown-glyph callback fires at most once per session — it means
      // claude changed its title spinner again (#343) and busy detection is
      // likely dead until the glyph set is updated.
      const detector = new ActivityDetector((title) => {
        logError({
          source: 'main',
          level: 'warn',
          type: 'activity-unknown-title-glyph',
          message: `unrecognized terminal-title glyph — busy detection may be broken (#343): ${title}`,
          workspaceId: owner?.id,
          extra: { brokerSessionId, ptyHandleId, title }
        });
      });
      handle.stream.on('data', (chunk: Buffer) => {
        // Second arg = epoch-ms send stamp for the renderer's output-hop
        // measurement (perf Phase 2). The chunk stays a raw Buffer.
        win?.webContents.send(`pty:data:${ptyHandleId}`, chunk, Date.now());
        // Capture exactly what the renderer got, not what we think we sent.
        ptyCaptures.get(ptyHandleId)?.data(chunk);
        recordPtyChunk(owner?.id ?? handleWorkspaceId.get(ptyHandleId) ?? null, brokerSessionId, chunk.length);
        if (signalOwner && detector.push(chunk.toString('utf8'))) {
          committeeBusy.set(signalOwner.id, { busy: detector.isBusy, since: Date.now() });
          if (!detector.isBusy) emitFleetEvent({ on: 'session.idle', workspaceId: signalOwner.id });
        }
      });
      handle.stream.on('end', () => {
        const reason = handle.endReason?.();
        staleHandles.ended(ptyHandleId, reason ?? 'ended');
        win?.webContents.send(`pty:end:${ptyHandleId}`, { reason });
        ptySessions.delete(ptyHandleId);
        handleOwners.remove(ptyHandleId);
        handleWantedSize.delete(ptyHandleId);
        widthMonitor.forget(ptyHandleId);
        ptyCaptures.get(ptyHandleId)?.close();
        ptyCaptures.delete(ptyHandleId);
        handleWorkspaceId.delete(ptyHandleId);
        handleBrokerSessionId.delete(ptyHandleId);
        if (owner) committeeBusy.delete(owner.id);
        logError({
          source: 'main',
          type: 'pty-stream-end',
          message: `pty stream ended (live=${ptySessions.size})`,
          extra: { brokerSessionId, ptyHandleId, live: ptySessions.size }
        });
      });
      // The tab already ended; its still-subscribed onEnd reattaches.
      handle.onRestarted?.(() => win?.webContents.send(`pty:end:${ptyHandleId}`, { reason: 'restarted' }));
      handle.stream.on('error', (err) => {
        win?.webContents.send(`pty:error:${ptyHandleId}`, String(err));
        logError({
          source: 'main',
          type: 'pty-stream-error',
          message: String(err),
          stack: err instanceof Error ? err.stack : undefined,
          extra: { brokerSessionId, ptyHandleId }
        });
      });
      return ptyHandleId;
    }
  );

  const logStaleHandle = (sessionId: string, op: StaleOp, extra: Record<string, unknown>): void => {
    const r = staleHandles.unknown(sessionId, op);
    if (!r) return;
    logError({
      source: 'main',
      type: 'pty-stale-handle',
      level: 'warn',
      workspaceId: r.workspaceId ?? undefined,
      message: `pty:${op} for unknown handle (ended=${r.endedWith ?? 'never-seen'}, reconnected=${r.reconnectedSinceMint}, live=${ptySessions.size})`,
      extra: { ...r, ...extra, live: ptySessions.size }
    });
  };

  ipcMain.handle('pty:input', (_e, sessionId: string, data: string, ts?: number) => {
    perfSetSpanContext({ workspaceId: handleWorkspaceId.get(sessionId) });
    const live = ptySessions.get(sessionId);
    if (!live) {
      logStaleHandle(sessionId, 'input', { bytes: data.length });
      return;
    }
    live.stream.write(data);
    // Renderer stamps only while recording (perf:state gate); skip missing
    // or future-skewed stamps rather than recording zeros. Also skip once
    // the handle's maps are cleared (typing into an ended session would
    // produce unattributable NULL-workspace rows visible fleet-wide).
    if (typeof ts === 'number' && handleBrokerSessionId.has(sessionId)) {
      const dur = Date.now() - ts;
      if (dur >= 0) {
        recordLatencySample(
          'input_hop',
          handleWorkspaceId.get(sessionId) ?? null,
          handleBrokerSessionId.get(sessionId) ?? null,
          dur
        );
      }
    }
  });

  ipcMain.handle(
    'pty:resize',
    async (_e, sessionId: string, cols: number, rows: number): Promise<PtyResizeResult> => {
      // Report the outcome instead of swallowing it (#268). This used to be
      // `ptySessions.get(sessionId)?.resize(...)`: an unknown handle — the
      // normal state during the attach/re-attach window, after a recreate, or
      // once a tab-close has reaped the handle — was an unobservable no-op.
      // The renderer latched the size as sent regardless, and the #326 dedupe
      // then skipped every later resize at that same size, so a single
      // dropped resize pinned claude at a stale width for the life of the
      // session. Claude keeps emitting full-width rows at the width it
      // believes in; each one overflows xterm's narrower grid and wraps onto
      // the next line's first columns, corrupting scrollback permanently.
      const handle = ptySessions.get(sessionId);
      if (!handle) {
        logStaleHandle(sessionId, 'resize', { cols, rows });
        return { ok: false, cols, rows, reason: 'unknown-handle' };
      }
      try {
        // Backends that can't report delivery resolve undefined; only an
        // explicit false is a drop.
        const delivered = await handle.resize(cols, rows);
        if (delivered === false) {
          logError({
            source: 'main',
            type: 'pty-resize-dropped',
            level: 'warn',
            message: `pty:resize ${cols}x${rows} not delivered (pty exited or threw)`,
            extra: { ptyHandleId: sessionId, cols, rows, reason: 'not-delivered' }
          });
          return { ok: false, cols, rows, reason: 'not-delivered' };
        }
        handleWantedSize.set(sessionId, { cols, rows });
        ptyCaptures.get(sessionId)?.resize(cols, rows);
        const actual = handle.getSize?.();
        // The call succeeded and the pty still disagrees — a loss below our
        // API surface (the ConPTY → wsl.exe → in-distro pty relay is the
        // suspected path). Nothing else in the stack would ever say so.
        const d = widthMonitor.check(sessionId, { cols, rows }, actual);
        if (d) logDivergence(d, 'resize');
        return { ok: true, cols, rows, actual };
      } catch (err) {
        logError({
          source: 'main',
          type: 'pty-resize-dropped',
          level: 'warn',
          message: `pty:resize ${cols}x${rows} threw: ${String(err)}`,
          extra: { ptyHandleId: sessionId, cols, rows, reason: 'error' }
        });
        return { ok: false, cols, rows, reason: 'error' };
      }
    }
  );

  const detachHandle = (sessionId: string): void => {
    const present = ptySessions.has(sessionId);
    staleHandles.ended(sessionId, 'detached');
    ptySessions.get(sessionId)?.detach();
    ptySessions.delete(sessionId);
    handleOwners.remove(sessionId);
    handleWantedSize.delete(sessionId);
    widthMonitor.forget(sessionId);
    ptyCaptures.get(sessionId)?.close();
    ptyCaptures.delete(sessionId);
    const detachedWs = handleWorkspaceId.get(sessionId);
    if (detachedWs) committeeBusy.delete(detachedWs);
    handleWorkspaceId.delete(sessionId);
    handleBrokerSessionId.delete(sessionId);
    logError({
      source: 'main',
      // Lifecycle diagnostics, not failures — logged at info to match pty-attach
      // (a missing level defaults to 'error' in the DB sink). The unknown-handle
      // branch is a normal no-op after tab-close reaps the handle first (#287),
      // so error-level here buried real errors under routine tab churn.
      level: 'info',
      type: 'pty-detach',
      message: present
        ? `pty:detach OK (live=${ptySessions.size})`
        : `pty:detach for unknown handle (live=${ptySessions.size})`,
      extra: { ptyHandleId: sessionId, hadHandle: present, live: ptySessions.size }
    });
  };

  ipcMain.handle('pty:detach', (_e, sessionId: string) => {
    detachHandle(sessionId);
  });

  // Terminate the broker session behind a handle (kills claude, drops the
  // session) and forget its maps. Shared by the two close paths below.
  const reapHandle = async (ptyHandleId: string, via: string): Promise<boolean> => {
    const handle = ptySessions.get(ptyHandleId);
    if (!handle) return false;
    await handle.close();
    ptySessions.delete(ptyHandleId);
    handleOwners.remove(ptyHandleId);
    handleWantedSize.delete(ptyHandleId);
    widthMonitor.forget(ptyHandleId);
    ptyCaptures.get(ptyHandleId)?.close();
    ptyCaptures.delete(ptyHandleId);
    handleWorkspaceId.delete(ptyHandleId);
    handleBrokerSessionId.delete(ptyHandleId);
    logError({
      source: 'main',
      // Successful reap is a lifecycle event, not a failure — info, like pty-attach.
      level: 'info',
      type: 'pty-close',
      message: `${via} OK (live=${ptySessions.size})`,
      extra: { ptyHandleId, live: ptySessions.size }
    });
    return true;
  };

  // Terminate the broker session behind a handle (kills claude, drops the
  // session). The loadout reload calls this, then re-attaches the same broker
  // session id with `--resume` so the tab resumes the conversation under the
  // freshly-installed config. Returns whether a live handle was found. (#16)
  ipcMain.handle('pty:closeSession', (_e, ptyHandleId: string) =>
    reapHandle(ptyHandleId, 'pty:closeSession')
  );

  // Reap a session by (workspace, broker session id) rather than a live
  // ptyHandle. Closing a tab (#287) runs from the parent pane, which only knows
  // the stable broker session id — not the child's per-attach handle — so it
  // routes the kill through the same broker CLOSE / local-process teardown that
  // the refresh path uses instead of merely dropping the tab from sessions.json
  // and orphaning the claude process. Note: this is the EXPLICIT tab-close path
  // only; app quit does not reap (before-quit leaves broker sessions alive so a
  // relaunch re-attaches). Returns whether a live handle was found.
  ipcMain.handle(
    'pty:closeSessionByBroker',
    async (_e, workspaceId: string, brokerSessionId: string) => {
      const cancelled =
        (await backendFor(workspaceId)).cancelPendingAttach?.(workspaceId, brokerSessionId) ?? false;
      const ptyHandleId = findLiveHandleId(
        handleWorkspaceId,
        handleBrokerSessionId,
        workspaceId,
        brokerSessionId
      );
      if (!ptyHandleId) return cancelled;
      if (tabCloseVerb(await resolveKind(workspaceId)) === 'detach') {
        detachHandle(ptyHandleId);
        return true;
      }
      return reapHandle(ptyHandleId, 'pty:closeSessionByBroker');
    }
  );

  // Remote "End session": CLOSE the host session (the host refuses a non-owner).
  ipcMain.handle('pty:endSessionByBroker', async (_e, workspaceId: string, brokerSessionId: string) => {
    const ptyHandleId = findLiveHandleId(handleWorkspaceId, handleBrokerSessionId, workspaceId, brokerSessionId);
    if (!ptyHandleId) return false;
    return reapHandle(ptyHandleId, 'pty:endSessionByBroker');
  });

  // Durable transcript mirror (#10). The renderer holds broker session ids;
  // mirror files are named by claude session id, so the transcript handlers
  // resolve broker→claude via the `broker_sessions` mapping internally.
  // Resolve a renderer broker session id to its claude session id. Tolerant
  // of a dormant DB (mock mode, where the watcher/DB never opened): returns
  // null instead of throwing, so the mirror handlers degrade to no-ops.
  const claudeIdFor = async (workspaceId: string, brokerSessionId: string): Promise<string | null> => {
    try {
      return (await lookupBrokerSession(workspaceId, brokerSessionId)) ?? null;
    } catch {
      return null;
    }
  };
  ipcMain.handle(
    'mirror:setOverride',
    async (_e, workspaceId: string, brokerSessionId: string, setting: 'on' | 'off') => {
      setSessionOverride(workspaceId, brokerSessionId, setting === 'off' ? 'off' : 'on');
      // If the broker→claude mapping is already known (a live flip mid-session),
      // propagate the new override onto the claude key immediately; otherwise
      // the watcher's new-session hook will do it once the mapping lands.
      const claudeId = await claudeIdFor(workspaceId, brokerSessionId);
      if (claudeId) learnMirrorMapping(workspaceId, brokerSessionId, claudeId);
    }
  );
  // Does this tab have a mirror on disk? False when the broker→claude mapping
  // isn't learned yet (brand-new tab, no activity) — there's nothing to clean
  // up in that case, so the close-time modal is correctly skipped.
  ipcMain.handle(
    'transcript:hasForBrokerSession',
    async (_e, workspaceId: string, brokerSessionId: string) => {
      const claudeId = await claudeIdFor(workspaceId, brokerSessionId);
      return claudeId ? existsSync(workspaceHistoryFile(workspaceId, claudeId)) : false;
    }
  );
  ipcMain.handle(
    'transcript:deleteForBrokerSession',
    async (_e, workspaceId: string, brokerSessionId: string) => {
      const claudeId = await claudeIdFor(workspaceId, brokerSessionId);
      if (!claudeId) return;
      await unlink(workspaceHistoryFile(workspaceId, claudeId)).catch(() => {});
    }
  );
  // Claude session ids that have a mirror file — for the sessions table's
  // orphaned-mirror cleanup affordance (keyed by claude id, as that table is).
  ipcMain.handle('transcript:list', async (_e, workspaceId: string) => {
    try {
      const files = await readdir(workspaceHistoryDir(workspaceId));
      return files.filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''));
    } catch {
      return [];
    }
  });

  // Plan-wide usage aggregates (#plan-usage-ledger). `computePlanUsage` folds
  // windowed DB rows into spend totals + byModel + byBackend. No per-workspace
  // fields escape the fold (privacy contract lives in planUsage.ts).
  ipcMain.handle('observability:planUsage', (_e, opts?: { windowS?: number; at?: number }) => computePlanUsage(opts));
  setPlanUsageHandler((opts) => computePlanUsage(opts));
  const awsRoles = getAwsRolesService();
  // Role writes change workspace:list rows (awsRoles, awsEnvMissing).
  const thenInvalidate = <A extends unknown[]>(fn: (...a: A) => Promise<void>) => (...a: A) =>
    fn(...a).finally(invalidateWorkspaceList);
  registerAwsRolesIpc(ipcMain, {
    ...awsRoles,
    putRole: thenInvalidate(awsRoles.putRole),
    deleteRole: thenInvalidate(awsRoles.deleteRole),
    setWorkspaceRoles: thenInvalidate(awsRoles.setWorkspaceRoles)
  });
  installAwsCredentials();
  // Access writes (form, approvals, expiry, revoke) change workspace:list rows.
  setGithubAccessWrittenHook(invalidateWorkspaceList);
  setGithubPatStripCheck(githubAppSignInConfigured);
  registerGithubIpc(ipcMain, getGithubAccessIpc(), getGithubAccountService());
  installGithubTokens();
  installCredentialLifetimes();
  registerNetworkIpc(ipcMain, {
    readKind: async (id) => (await readWorkspaceManifest(id))?.kind ?? null,
    readNetwork: async (id) => (await readWorkspaceManifest(id))?.network,
    writeNetwork: (id, network) =>
      withAwsRolesLock(async () => {
        const m = await readWorkspaceManifest(id);
        if (!m) throw new Error(`no workspace ${id}`);
        await writeWorkspaceManifestAwsRoles({ ...m, network });
      }),
    apply: async (id, network) => {
      if (MOCK_MODE) return;
      await getGateway().applyNetwork(id, network);
    },
    broadcast: (change) => {
      for (const win of BrowserWindow.getAllWindows()) {
        try { win.webContents.send('network:changed', change); } catch { /* mid-teardown */ }
      }
    },
    onApplyError: (id, e) => logError({ source: 'main', level: 'warn', type: 'gateway', message: `network:set apply failed: ${String(e)}`, workspaceId: id }),
    login: signedInLogin,
    audit: (row) => logError(row)
  }, getNetworkAccessIpc());
  installNetworkAccess({ mock: MOCK_MODE });
  setTabsHandler(async (allowed, workspaceId) => {
    const all = await listAllWorkspaces();
    return listTabs(getTabReport(), allowed, workspaceId, {
      workspaceName: async (id) => all.find((w) => w.id === id)?.name,
      tabNames: async (id) => new Map((await sessions.readInventory(id)).sessions.map((s) => [s.id, s.name])),
      inWindow: (tabId) => windowManager.windowOf(tabId) !== null,
      session: (id) => getSession(id).catch(() => null)
    });
  });

  // Observability — minimal step-1 surface. Renderer polls
  // eventsForSession with the latest id it has; the DB returns rows
  // ingested since. Live push + cost rollup + per-workspace queries
  // ship with steps 2-3 of #2.
  ipcMain.handle(
    'observability:eventsForSession',
    (_e, sessionId: string, sinceEventId = 0, limit = 500) =>
      eventsForSession(sessionId, sinceEventId, limit)
  );

  /**
   * Pragmatic v1: picks the most-recently-active Claude session in the
   * workspace. Precise per-tab mapping (broker session ↔ claude session
   * UUID) is a deferred follow-up; in practice the latest-active heuristic
   * matches the focused tab nearly always.
   */
  ipcMain.handle('observability:summaryForWorkspace', async (_e, workspaceId: string) =>
    remoteBackend.isRemote(workspaceId) ? ((await federated.summary(workspaceId, null)) ?? null) : summaryForWorkspace(workspaceId)
  );

  /**
   * Per-tab variant. Resolves broker→claude via the `broker_sessions`
   * table and returns that session's summary; falls back to the
   * workspace summary when no mapping is known (concurrent attach
   * disambiguation skipped, mapping pre-dates this PR, etc.). Same
   * `WorkspaceSummary` shape so the renderer treats both endpoints
   * interchangeably.
   */
  // Resume-grade tab→conversation resolution (#195 follow-up). Returns the
  // claude session UUID for a tab only when the mapping is verified (learned
  // deterministically at spawn). Legacy FIFO-guessed rows return null — the
  // renderer then surfaces "refresh skipped" instead of resuming a guess.
  ipcMain.handle(
    'sessions:resolveResumeTarget',
    (_e, workspaceId: string, brokerSessionId: string) =>
      lookupVerifiedBrokerSession(workspaceId, brokerSessionId)
  );

  ipcMain.handle(
    'observability:summaryForBrokerSession',
    async (_e, workspaceId: string, brokerSessionId: string) => {
      if (remoteBackend.isRemote(workspaceId)) return (await federated.summary(workspaceId, null)) ?? null;
      const summary = await summaryForBrokerSession(workspaceId, brokerSessionId);
      if (!summary) {
        // Blank-rail root signal: no-mapping = why the per-tab summary is null;
        // mapped-no-session = stale mapping. Deduped per (workspace:tab:outcome).
        const claudeId = await lookupBrokerSession(workspaceId, brokerSessionId);
        const outcome = claudeId ? 'mapped-no-session' : 'no-mapping';
        const key = `${workspaceId}:${brokerSessionId}:${outcome}`;
        if (!mappingUnresolvedSeen.has(key)) {
          mappingUnresolvedSeen.add(key);
          logError({
            source: 'main',
            type: outcome === 'no-mapping' ? 'mapping-unresolved' : 'mapping-stale-session',
            level: 'warn',
            message: `per-tab summary ${outcome} for broker ${brokerSessionId}`,
            workspaceId,
            extra: { brokerSessionId, claudeSessionId: claudeId, outcome }
          });
        }
      }
      return summary;
    }
  );

  // Cost rollups (#32). USD is derived from `events` via pricing.ts and is
  // pure SQL + arithmetic on this side — no caching layer yet. The pane
  // already polls summaryForWorkspace every 2s and now reads the included
  // `usd`; these per-session / per-workspace endpoints exist for the
  // sessions table (#3) and future detail views.
  ipcMain.handle('observability:getCost', (_e, sessionId: string) =>
    costForSession(sessionId)
  );
  ipcMain.handle('observability:getCostForWorkspace', (_e, workspaceId: string) =>
    costForWorkspace(workspaceId)
  );

  // Renderer-side error reporting bridge. The renderer's onerror /
  // onunhandledrejection handlers forward into here so all crashes
  // (main + renderer) land in a single `<userData>/error.log` users
  // can cat for diagnostic info.
  ipcMain.handle(
    'app:logError',
    (
      _e,
      payload: {
        type: string;
        message: string;
        level?: 'error' | 'warn' | 'info';
        stack?: string;
        extra?: Record<string, unknown>;
      }
    ) => {
      // Allowlist the level rather than trusting the renderer verbatim.
      const level =
        payload.level === 'info' || payload.level === 'warn' || payload.level === 'error'
          ? payload.level
          : undefined;
      logError({ source: 'renderer', ...payload, level });
    }
  );
  ipcMain.handle('app:errorLogPath', () => getLogPath());
  // Open error.log in the OS default app — the MCP-unreachable toast's "Open
  // log" action (#159 follow-up). WSL can't reach a Windows shell.openPath, so
  // route through the same explorer.exe fallback the folder-open handlers use.
  ipcMain.handle('app:openErrorLog', () => {
    flushErrorLogSync();
    return openHostPath(getLogPath());
  });
  // Current host MCP listener health — a window mounting mid-outage reads this
  // to render the sticky "MCP unreachable" toast (live changes arrive on the
  // mcp:status broadcast). See mcpStatusBroadcast.ts.
  ipcMain.handle('mcp:status:get', () => currentMcpStatus());

  // Test-only IPC handlers. Gated by CLAUDE_FLEET_E2E=1 so they don't
  // ship in production builds. The mapping-learning path normally
  // depends on the docker/broker stack (attachPty records the pending
  // attach), which playwright can't reach — these handlers let an
  // e2e test drive the same logic against the real watcher + DB.
  if (process.env.CLAUDE_FLEET_E2E === '1') {
    ipcMain.handle(
      '__test:recordPendingAttach',
      (_e, workspaceId: string, brokerSessionId: string, recordedAt?: number) => {
        recordPendingAttach(workspaceId, brokerSessionId, recordedAt);
      }
    );
    ipcMain.handle(
      '__test:lookupBrokerSession',
      (_e, workspaceId: string, brokerSessionId: string) =>
        lookupBrokerSession(workspaceId, brokerSessionId)
    );
    ipcMain.handle('__test:emitDetectedPort', (_e, popup: PortPopup) => {
      broadcastPortDetected(popup);
    });
    ipcMain.handle('__test:declarePort', (_e, workspaceId: string, port: number, label: string) =>
      portExposure.declare(workspaceId, { port, label })
    );
    ipcMain.handle('__test:setServingPorts', (_e, workspaceId: string, ports: ServingPort[]) => {
      broadcastPortsChanged(workspaceId, ports);
    });
    ipcMain.handle('__test:githubAsk', (_e, workspaceId: string, params: Record<string, unknown>) =>
      getAccessRequests().ask(workspaceId, params)
    );
    // A gatekeeper ask as the events stream delivers it (mock mode has no gateway).
    ipcMain.handle('__test:networkAsk', (_e, ask: Record<string, unknown>) =>
      getNetworkAccessRequests().fromGateway({ type: 'ask', askId: `mock-${Date.now()}`, at: Date.now(), subject: 'workspace', category: 'internet', ...ask } as never)
    );
    ipcMain.handle('__test:networkRequest', (_e, workspaceId: string, params: Record<string, unknown>) =>
      getNetworkAccessRequests().request(workspaceId, params)
    );
    ipcMain.handle('__test:setDockerDown', (_e, downFlag: boolean) => {
      e2eDockerDown = downFlag === true;
      invalidateWorkspaceList();
    });
  }
}
