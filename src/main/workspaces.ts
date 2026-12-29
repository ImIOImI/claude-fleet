// Workspace persistence + listing across runs.
//
// A "workspace" is the user-level concept: a named place where a Claude
// session runs. Today the only backend is a Docker container, but the
// spec is host-stored on disk so the workspace survives the container's
// lifecycle (deletion, recreation) and so future non-container backends
// can plug in without changing the on-disk shape.
//
// Identity is a ULID (the immutable `id` field). The user-facing
// `name` is a mutable label, validated to be unique across the fleet.
// State dirs are keyed by id (`<userData>/state/<id>/`) so renames are
// free — the host paths and Docker container labels don't move.
//
// On-disk: <userData>/state/<id>/workspace.json
// Env-var secrets are NOT persisted here at all — they live in the vault
// (vault.ts), keyed by workspace id.

import { sanitizePublish, type WorkspacePublish } from '../preload/publish.js';
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { writeFileAtomic } from './atomicWrite.js';
import { dirname } from 'node:path';
import { workspaceManifestPath, stateRoot } from './paths.js';
import type { WorkspaceLauncher } from './localLauncher.js';
import type { TerminalRenderer } from './config.js';
import type { InboxConfig } from '../preload/inboxTypes.js';
import { sanitizeInboxConfig } from './inbox/inboxPolicy.js';
import { normalizeCaptureSettings, type CaptureSettings } from '../preload/captureSettings.js';
import { normalizeHostUrl, safeLogin } from './remoteUrl.js';
import { sanitizeMounts, type ExtraMount } from '../preload/extraMounts.js';
import { sanitizeAwsRoleNames } from './aws/catalog.js';
import { withAwsRolesLock } from './awsRoles.js';
import { sanitizeGithubAccess, sanitizeGithubTokenLifetime, type GithubAccess, type GithubTokenLifetimeOverride } from '../preload/githubTokenTypes.js';
import { normalizeNetwork, type WorkspaceNetwork } from '../preload/networkPolicy.js';
import { sanitizeNetworkGrants, type NetworkGrant } from '../preload/networkAccess.js';

export type WorkspaceState = 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';

/**
 * Today: 'container' is a Docker container backend; 'local' is a planned
 * host-process backend (no isolation, just spawn `claude` directly).
 * The selector exists in the UI; the 'local' implementation is deferred.
 */
export type WorkspaceKind = 'container' | 'local' | 'remote';

/** kind 'remote' only: a bookmark of a fleet-host. The id is the host's workspace id. */
export interface RemoteBookmark {
  /** Canonical host URL (remoteUrl.normalizeHostUrl). */
  url: string;
  /** Last tier /whoami reported; display only, the host enforces. */
  tier: 'read' | 'steer' | 'session' | null;
  /** Login the tier was reported for. */
  login: string | null;
  checkedAt: number;
}

/** Same rule RemoteClient applies to /whoami: the host's id is a ULID. */
export const REMOTE_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function canonicalUrl(raw: string): string | null {
  try {
    return normalizeHostUrl(raw) === raw ? raw : null;
  } catch {
    return null;
  }
}

export function sanitizeRemote(r: unknown): RemoteBookmark | undefined {
  if (!r || typeof r !== 'object') return undefined;
  const o = r as Record<string, unknown>;
  if (typeof o.url !== 'string' || !canonicalUrl(o.url)) return undefined;
  const tier = o.tier === 'read' || o.tier === 'steer' || o.tier === 'session' ? o.tier : null;
  return {
    url: o.url,
    tier,
    login: safeLogin(o.login),
    checkedAt: typeof o.checkedAt === 'number' && Number.isFinite(o.checkedAt) ? o.checkedAt : 0
  };
}

/** Authentication mode for the workspace's `claude` invocation. */
export type AuthMode = 'oauth' | 'apikey' | 'endpoint';

/** The coding agent a workspace's tabs run. */
export type Harness = 'claude-code' | 'pi';

/**
 * Legacy; migrated into the vault at startup and written empty.
 */
export interface WorkspaceEnv {
  plain: Record<string, string>;
  secretKeys: string[];
}

/** Optional Docker resource limits. */
export interface WorkspaceResources {
  cpus?: number;
  memoryMb?: number;
}

/** Color identity (single hue from the preset palette; falls back to random when unset). */
export interface WorkspaceColor {
  hue: number;
}

export type MirrorSetting = 'on' | 'off';
export type CleanupSetting = 'delete' | 'preserve';

/**
 * Durable-transcript-mirror defaults for a workspace.
 * - `default`: whether new sessions in this workspace are mirrored unless
 *   overridden per-session at attach time.
 * - `cleanup`: the pre-selected option in the close-time delete/preserve modal.
 * Factory values (applied to legacy manifests with no `mirror` block):
 * `default: 'on'`, `cleanup: 'delete'`.
 */
export interface WorkspaceMirror {
  default: MirrorSetting;
  cleanup: CleanupSetting;
}

export const FACTORY_MIRROR: WorkspaceMirror = { default: 'on', cleanup: 'delete' };

/**
 * Cross-workspace committee control (#116/#117/#118).
 *
 * `read`  — query the target's sessions/events/cost.
 * `post`  — inject input into the target's live session (a manager keystroke).
 * `pause` — pause/unpause (and cold-start) the target container.
 *
 * Authority is **host-private** — these grants live only in the manifest under
 * `<userData>/state/<id>/`, never bind-mounted into a container, so a workspace
 * cannot read or edit its own grants. Enforcement is `control.ts:assertControl`,
 * which re-reads both manifests fresh on every call (instant revocation).
 */
export type CommitteeVerb = 'read' | 'post' | 'pause';
export const COMMITTEE_VERBS: readonly CommitteeVerb[] = ['read', 'post', 'pause'];

/** One outbound grant: the verbs this workspace may exercise on target `id`. */
export interface ControlGrant {
  id: string;
  verbs: CommitteeVerb[];
}

/** Outbound side: what this workspace (a manager) is allowed to do to others. */
export interface ControlConfig {
  canControl?: ControlGrant[];
}

/**
 * Inbound side: this workspace's opt-in to being controlled (default-deny — a
 * workspace is unreachable until it sets `reachable: true`).
 * - `acceptFrom`: if non-empty, only these caller ids may control it; empty/absent
 *   means any caller holding a grant (still gated by the outbound grant).
 * - `roleHint`: free-text lens label surfaced to a manager (e.g. "security").
 */
export interface AccessibilityConfig {
  reachable: boolean;
  acceptFrom?: string[];
  roleHint?: string;
}

/**
 * Record of one loadout installed into a workspace (#16-followup). Tracks the
 * exact things applied so uninstall reverts precisely: dropped files (deleted),
 * and merges (the CLAUDE.md block, the settings.json keys, the .mcp.json server
 * names, the hook ids we added). `merges` is reserved for the PR2 merge layer;
 * PR1 only writes `files` + `merges.claudeMd`.
 */
export interface InstalledLoadout {
  id: string;
  title: string;
  /** The loadout.md `version` at install time (drives Update ↑); absent for unversioned loadouts and older records. */
  version?: string;
  /** Workspace-relative paths this loadout dropped (deleted on uninstall). */
  files: string[];
  /** Loadout files left untouched because a different file was already there (not owned; adopt to overwrite). */
  conflicts?: string[];
  merges?: {
    /** Appended a marked block to the workspace CLAUDE.md. */
    claudeMd?: boolean;
    /** Top-level keys added to .claude/settings.json. */
    settingsKeys?: string[];
    /** Server names added to .mcp.json's mcpServers. */
    mcpServers?: string[];
    /** Hook entries appended to settings.hooks, tracked by event + value for
     *  exact removal on uninstall. */
    hooks?: { event: string; entry: unknown }[];
  };
  /** Names of the automations this install created or manages (#407 Phase 8; removed on uninstall). */
  automations?: string[];
  installedAt: number;
}

export interface WorkspaceSpec {
  /** ULID; identity, immutable. */
  id: string;
  /** Mutable user-facing label; unique across the fleet (validated on save). */
  name: string;
  description?: string;
  labels: string[];
  color?: WorkspaceColor;
  workspaceRoot: string;
  workspaceSubdir: string;
  kind: WorkspaceKind;
  /** Image reference for kind='container'; undefined for 'local'. */
  image?: string;
  authMode: AuthMode;
  /** authMode 'endpoint' only: id into the app-level model-endpoint registry
   *  (<userData>/endpoints.json). A REFERENCE — resolved live at container
   *  create / local spawn, so registry edits apply on next start (#250). */
  endpointId?: string;
  /** Which coding agent runs here; absent = claude-code. 'pi' needs kind 'local' or 'container', and authMode 'endpoint'. */
  harness?: Harness;
  /** Local workspaces only (#253): how `claude` is invoked. Absent ⇒ native
   *  direct spawn. 'wsl' is win32-only (validated by sanitizeLauncher). */
  launcher?: WorkspaceLauncher;
  /** Per-workspace xterm renderer override (#268). Absent ⇒ inherit the
   *  app-level `terminalRenderer` setting. Scoped per workspace because the
   *  scroll/paint artifact it works around is reported on local (WSL)
   *  workspaces specifically, and the DOM renderer is otherwise preferable
   *  for its per-glyph font fallback — so this is not a fleet-wide switch. */
  terminalRenderer?: TerminalRenderer;
  env: WorkspaceEnv;
  resources?: WorkspaceResources;
  /** kind 'container' only: extra host folders bound into the container. */
  mounts?: ExtraMount[];
  /** kind 'container' only: AWS catalog profile names; index 0 is the default. Written via aws:setWorkspaceRoles. */
  awsRoles?: string[];
  /** kind 'container' only: repositories and level for per-operation GitHub App tokens. Written via github:setWorkspaceAccess. */
  githubAccess?: GithubAccess;
  /** kind 'container' only: this workspace's token lifetime and agent maximum (minutes), over the global setting. Written via github:setWorkspaceTokenLifetime. */
  githubTokenLifetime?: GithubTokenLifetimeOverride;
  /** kind 'container' only: Docker API proxy access (D221). Absent ⇒ off. */
  docker?: WorkspaceDocker;
  /** kind 'container' only: network policy and mode (D251/D258). Absent ⇒ DEFAULT_NETWORK. Written via network:set. */
  network?: WorkspaceNetwork;
  /** kind 'container' only: temporary grants from approved network access requests. Written by the network access service. */
  networkGrants?: NetworkGrant[];
  /** kind 'container' only: lift the image's DISABLE_TELEMETRY so claude's Remote Control works. Absent ⇒ off. */
  remoteControl?: WorkspaceRemoteControl;
  /** Local and container only: remote workspaces this one publishes transcripts to. */
  publish?: WorkspacePublish;
  /** Durable-transcript-mirror defaults. Factory `on`/`delete` when absent. */
  mirror: WorkspaceMirror;
  /** Loadouts installed into this workspace (#16-followup). Absent ⇒ none. */
  installedLoadouts?: InstalledLoadout[];
  /** Outbound committee control grants (#118). Absent ⇒ holds no grants. */
  control?: ControlConfig;
  /** Inbound committee opt-in (#118). Absent ⇒ unreachable (default-deny). */
  accessibility?: AccessibilityConfig;
  /** Host-private inbox permissions (#407): can post, hourly cap, read-all. */
  inbox?: InboxConfig;
  /** 'automations' = the one workspace behind the Inbox chip (#407 Phase 5b): fleet-wide automation read + trusted. */
  role?: 'automations';
  /** Knowledge capture settings (#483 §5a). Absent ⇒ all defaults
   *  (preload/captureSettings.ts). Clamped on read and write; a legacy
   *  boolean `false` reads as `{ ...defaults, enabled: false }`. */
  knowledgeCapture?: CaptureSettings;
  /** kind 'remote' only. */
  remote?: RemoteBookmark;
  createdAt: number;
  lastUsedAt: number;
}

/** Drop anything that isn't a well-formed control grant — the manifest parser
 *  is a strict allowlist, so unsanitized fields would silently vanish on the
 *  next read/write round-trip. Returns undefined when no valid grant survives. */
function sanitizeControl(c: unknown): ControlConfig | undefined {
  if (!c || typeof c !== 'object') return undefined;
  const canControl = (c as ControlConfig).canControl;
  if (!Array.isArray(canControl)) return undefined;
  const grants: ControlGrant[] = canControl
    .filter(
      (g): g is ControlGrant =>
        !!g && typeof (g as ControlGrant).id === 'string' && Array.isArray((g as ControlGrant).verbs)
    )
    .map((g) => ({
      id: g.id,
      verbs: g.verbs.filter((v): v is CommitteeVerb => COMMITTEE_VERBS.includes(v as CommitteeVerb))
    }))
    .filter((g) => g.verbs.length > 0);
  return grants.length ? { canControl: grants } : undefined;
}

/** Validate the inbound opt-in block. `reachable` must be an explicit boolean;
 *  anything malformed is dropped (⇒ default-deny). */
function sanitizeAccessibility(a: unknown): AccessibilityConfig | undefined {
  if (!a || typeof a !== 'object') return undefined;
  const obj = a as AccessibilityConfig;
  if (typeof obj.reachable !== 'boolean') return undefined;
  const acceptFrom = Array.isArray(obj.acceptFrom)
    ? obj.acceptFrom.filter((s): s is string => typeof s === 'string')
    : undefined;
  const roleHint = typeof obj.roleHint === 'string' ? obj.roleHint : undefined;
  return {
    reachable: obj.reachable,
    ...(acceptFrom && acceptFrom.length ? { acceptFrom } : {}),
    ...(roleHint ? { roleHint } : {})
  };
}

/** Strict-allowlist renderer validation (#268). Anything unrecognised becomes
 *  `undefined` (inherit the global setting) rather than a broken renderer —
 *  the manifest parser is an allowlist, so an unsanitized value would survive
 *  a read/write round-trip and could leave a pane unable to paint. */
function sanitizeTerminalRenderer(v: unknown): TerminalRenderer | undefined {
  return v === 'dom' || v === 'canvas' || v === 'webgl' ? v : undefined;
}

/** The manifest's agent choice, or undefined for claude-code. Pi is only wired
 *  for local and container workspaces on a model endpoint; anything else falls back. */
export function sanitizeHarness(h: unknown, ws: { kind?: unknown; authMode?: unknown }): Harness | undefined {
  return h === 'pi' && (ws.kind === 'local' || ws.kind === 'container') && ws.authMode === 'endpoint' ? 'pi' : undefined;
}

/** Strict-allowlist launcher validation (#253). 'wsl' additionally requires
 *  win32 — a hand-edited manifest can't activate WSL mode elsewhere. */
export function sanitizeLauncher(
  l: unknown,
  platform: NodeJS.Platform = process.platform
): WorkspaceLauncher | undefined {
  if (!l || typeof l !== 'object') return undefined;
  const o = l as Record<string, unknown>;
  if (o.mode === 'native') return { mode: 'native' };
  if (o.mode === 'custom') {
    return typeof o.command === 'string' && o.command.trim()
      ? { mode: 'custom', command: o.command }
      : undefined;
  }
  if (o.mode === 'wsl') {
    if (platform !== 'win32') return undefined;
    const { distro, shell, home, claudePath, interopEnabled, ignoreClaudeVersion } = o as Record<string, unknown>;
    if ([distro, shell, home, claudePath].every((v) => typeof v === 'string' && v)) {
      return {
        mode: 'wsl',
        distro: distro as string,
        shell: shell as string,
        home: home as string,
        claudePath: claudePath as string,
        // Only a real boolean round-trips (#259). Missing or garbage stays
        // undefined = "not probed" = still wire MCP, which is what every
        // manifest written before this field existed must keep doing.
        ...(typeof interopEnabled === 'boolean' ? { interopEnabled } : {}),
        // "Keep" persistence for the newer-claude toast (#336).
        ...(typeof ignoreClaudeVersion === 'string' && ignoreClaudeVersion
          ? { ignoreClaudeVersion }
          : {})
      };
    }
  }
  return undefined;
}

export interface WorkspaceDocker {
  enabled: boolean;
}

/** `{ enabled: true }` for a container workspace that opted in; otherwise undefined. */
export function sanitizeDocker(kind: WorkspaceKind | undefined, raw: unknown): WorkspaceDocker | undefined {
  if ((kind ?? 'container') !== 'container') return undefined;
  return (raw as { enabled?: unknown } | null | undefined)?.enabled === true ? { enabled: true } : undefined;
}

/** Normalized policy for a container workspace that has one stored; otherwise undefined. */
export function sanitizeNetwork(kind: WorkspaceKind | undefined, raw: unknown): WorkspaceNetwork | undefined {
  if ((kind ?? 'container') !== 'container' || raw === undefined || raw === null) return undefined;
  return normalizeNetwork(raw);
}

export interface WorkspaceRemoteControl {
  enabled: boolean;
}

/** `{ enabled: true }` for a container workspace that opted in to Remote Control; otherwise undefined. */
export function sanitizeRemoteControl(kind: WorkspaceKind | undefined, raw: unknown): WorkspaceRemoteControl | undefined {
  if ((kind ?? 'container') !== 'container') return undefined;
  return (raw as { enabled?: unknown } | null | undefined)?.enabled === true ? { enabled: true } : undefined;
}

/** Container env for the Remote Control opt-in. claude refuses Remote Control
 *  while DISABLE_TELEMETRY is set (it turns off the feature-flag fetch Remote
 *  Control depends on); an empty value reads as unset and overrides the
 *  runner image's `DISABLE_TELEMETRY=1`. */
export function remoteControlEnv(rc: WorkspaceRemoteControl | undefined): string[] {
  return rc?.enabled ? ['DISABLE_TELEMETRY='] : [];
}

export interface Workspace extends WorkspaceSpec {
  state: WorkspaceState;
  // Present iff there's a live backend (container) for this workspace.
  containerId?: string;
  status?: string;
  /** Docker daemon down (#380): the state this workspace last had while the
   *  daemon was reachable. Present only on state:'unreachable' rows. */
  lastKnownState?: 'running' | 'paused' | 'stopped' | 'deleted';
  /** Set by `workspace:list` only: env applied at create/spawn differs from the vault's current resolution. */
  envStale?: boolean;
  /** Set by `workspace:list` only: has AWS roles, but its container predates AWS_CONFIG_FILE. */
  awsEnvMissing?: boolean;
  /** Set by `workspace:list` only: the container's GitHub token wiring doesn't match `githubAccess`. */
  githubEnvMissing?: boolean;
  /** Container only: still attached to Docker's default bridge, shared with other workspaces; a recreate moves it off. */
  sharedNetwork?: boolean;
  /** Set by `workspace:list` only: a Windows container whose TCP broker was created without a token. */
  brokerTokenMissing?: boolean;
  /** Container only: not on its `ws-<id>` behind the network gateway (D248); a recreate moves it. */
  gatewayMissing?: boolean;
  /** Container only: behind the gateway, which serves CONTRACT v2, but created without the shim (no `claude-fleet.link` label, D287); a recreate links it. */
  linkMissing?: boolean;
}

/**
 * Parse a stored manifest into a `WorkspaceSpec`. Returns `null` when
 * the file is missing/malformed/incompatible (missing required fields).
 *
 * Callers should treat null as "no manifest" and fall back to whatever
 * the live backend reports. The migration code (separate) is responsible
 * for upgrading legacy on-disk shapes to the current one.
 */
export async function readWorkspaceManifest(id: string): Promise<WorkspaceSpec | null> {
  let path: string;
  try {
    path = workspaceManifestPath(id);
  } catch {
    return null; // not a workspace id (e.g. a stray file in the state root)
  }
  try {
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WorkspaceSpec>;
    if (
      typeof parsed.id !== 'string' ||
      typeof parsed.name !== 'string' ||
      typeof parsed.workspaceRoot !== 'string' ||
      typeof parsed.authMode !== 'string'
    ) {
      return null;
    }
    const rawKind: unknown = parsed.kind ?? 'container';
    if (rawKind !== 'container' && rawKind !== 'local' && rawKind !== 'remote') return null;
    const kind: WorkspaceKind = rawKind;
    const remote = kind === 'remote' ? sanitizeRemote(parsed.remote) : undefined;
    // A bookmark's id is the host's; removeWorkspace deletes state/<id>, so it must be this dir.
    if (kind === 'remote' && (!remote || parsed.id !== id || !REMOTE_ID_RE.test(id))) return null;
    return {
      id: parsed.id,
      name: parsed.name,
      description: parsed.description,
      labels: Array.isArray(parsed.labels) ? parsed.labels.filter((l): l is string => typeof l === 'string') : [],
      color: parsed.color && typeof parsed.color.hue === 'number' ? { hue: parsed.color.hue } : undefined,
      workspaceRoot: parsed.workspaceRoot,
      workspaceSubdir: parsed.workspaceSubdir ?? '',
      kind,
      ...(remote ? { remote } : {}),
      image: parsed.image,
      authMode:
        parsed.authMode === 'apikey' ? 'apikey'
        : parsed.authMode === 'endpoint' ? 'endpoint'
        : 'oauth',
      endpointId: typeof parsed.endpointId === 'string' && parsed.endpointId ? parsed.endpointId : undefined,
      harness: sanitizeHarness(parsed.harness, { kind, authMode: parsed.authMode }),
      launcher: sanitizeLauncher(parsed.launcher),
      terminalRenderer: sanitizeTerminalRenderer(parsed.terminalRenderer),
      env: {
        plain: parsed.env?.plain && typeof parsed.env.plain === 'object' ? parsed.env.plain : {},
        secretKeys: Array.isArray(parsed.env?.secretKeys)
          ? parsed.env!.secretKeys.filter((k): k is string => typeof k === 'string')
          : []
      },
      resources: parsed.resources,
      mounts: kind === 'container' ? sanitizeMounts((parsed as { mounts?: unknown }).mounts) : undefined,
      awsRoles: kind === 'container' ? sanitizeAwsRoleNames((parsed as { awsRoles?: unknown }).awsRoles) : undefined,
      githubAccess: kind === 'container' ? sanitizeGithubAccess((parsed as { githubAccess?: unknown }).githubAccess) : undefined,
      githubTokenLifetime: kind === 'container' ? sanitizeGithubTokenLifetime((parsed as { githubTokenLifetime?: unknown }).githubTokenLifetime) : undefined,
      docker: sanitizeDocker(kind, (parsed as { docker?: unknown }).docker),
      network: sanitizeNetwork(kind, (parsed as { network?: unknown }).network),
      networkGrants: kind === 'container' ? sanitizeNetworkGrants((parsed as { networkGrants?: unknown }).networkGrants) : undefined,
      remoteControl: sanitizeRemoteControl(kind, (parsed as { remoteControl?: unknown }).remoteControl),
      publish: kind === 'remote' ? undefined : sanitizePublish((parsed as { publish?: unknown }).publish),
      mirror: {
        default: parsed.mirror?.default === 'off' ? 'off' : FACTORY_MIRROR.default,
        cleanup: parsed.mirror?.cleanup === 'preserve' ? 'preserve' : FACTORY_MIRROR.cleanup
      },
      installedLoadouts: Array.isArray(parsed.installedLoadouts) ? parsed.installedLoadouts : [],
      control: sanitizeControl(parsed.control),
      accessibility: sanitizeAccessibility(parsed.accessibility),
      inbox: sanitizeInboxConfig(parsed.inbox),
      role: parsed.role === 'automations' ? 'automations' : undefined,
      ...(() => {
        const kc = (parsed as { knowledgeCapture?: unknown }).knowledgeCapture;
        return kc === undefined || kc === null || kc === true ? {} : { knowledgeCapture: normalizeCaptureSettings(kc) };
      })(),
      createdAt: parsed.createdAt ?? Date.now(),
      lastUsedAt: parsed.lastUsedAt ?? parsed.createdAt ?? Date.now()
    };
  } catch (err: unknown) {
    // A missing manifest is normal (a state dir without one, or a non-directory
    // entry). Anything else, e.g. a truncated file read mid-write, makes
    // this workspace silently vanish from listWorkspaceManifests for that call,
    // so record it.
    const code = (err as { code?: string }).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      try {
        const { logError } = await import('./errorLog.js');
        logError({
          source: 'main',
          type: 'manifest-unreadable',
          level: 'warn',
          message: `workspace.json for ${id} couldn't be read; treating the workspace as absent for this read: ${String(err)}`,
          workspaceId: id
        });
      } catch { /* logging must not change the result */ }
    }
    return null;
  }
}

/**
 * Manifest states that are supposed to be impossible. Returns a description of
 * the violation, or null when the spec is coherent. Pure — exported for tests
 * and for the startup sweep in index.ts.
 *
 * Today there is exactly one (#323): a `wsl` launcher with a non-Linux
 * `workspaceRoot`. Both writers run `normalizeAndValidateWslRoot`, which
 * rejects exactly that — and yet a live install had one. It cost ~6 days of
 * silent, total observability loss (#313): claude's in-distro cwd is the
 * `/mnt/<drive>` translation of that root, while the watcher derived its path
 * from the stored Windows string, and nothing anywhere said a word.
 */
export function manifestInvariant(spec: WorkspaceSpec): string | null {
  if (
    spec.kind === 'local' &&
    spec.launcher?.mode === 'wsl' &&
    spec.workspaceRoot &&
    !spec.workspaceRoot.startsWith('/')
  ) {
    return `wsl launcher with a non-Linux workspaceRoot: ${spec.workspaceRoot}`;
  }
  return null;
}

/** Writes `spec` but keeps the on-disk `awsRoles`, `githubAccess`, `githubTokenLifetime`, `network` and `networkGrants`: a
 *  writer holding an older read must not restore a removed role, repository or grant, or drop an
 *  approval. Only their own services (aws:setWorkspaceRoles, github:setWorkspaceAccess, network:set
 *  and network access requests) change them. */
export function writeWorkspaceManifest(spec: WorkspaceSpec): Promise<void> {
  return withAwsRolesLock(async () => {
    const onDisk = spec.kind === 'container' ? await readWorkspaceManifest(spec.id) : null;
    await writeManifestFile({
      ...spec,
      awsRoles: onDisk?.awsRoles,
      githubAccess: onDisk?.githubAccess,
      githubTokenLifetime: onDisk?.githubTokenLifetime,
      network: onDisk ? onDisk.network : spec.network,
      networkGrants: onDisk?.networkGrants
    });
  });
}

/** Writes `spec` including its `awsRoles` and `githubAccess`. Caller holds withAwsRolesLock. */
export function writeWorkspaceManifestAwsRoles(spec: WorkspaceSpec): Promise<void> {
  return writeManifestFile(spec);
}

/** Same as writeWorkspaceManifestAwsRoles; the github access service's writer. Caller holds withAwsRolesLock. */
export const writeWorkspaceManifestGithubAccess = writeWorkspaceManifestAwsRoles;

async function writeManifestFile(spec: WorkspaceSpec): Promise<void> {
  // Every manifest write funnels through here — create, edit,
  // touchWorkspaceUsed, migration — which makes it the one place a violation
  // can't slip past, whichever caller produced it. The stack is the point:
  // #323 is open precisely because the bad state is visible on disk and we
  // cannot tell which code path wrote it.
  const violation = manifestInvariant(spec);
  if (violation) {
    try {
      // Lazily imported: errorLog pulls in electron, and this module is loaded
      // by unit tests that don't mock it. The happy path never reaches here.
      const { logError } = await import('./errorLog.js');
      logError({
        source: 'main',
        type: 'manifest-invariant',
        level: 'error',
        message: violation,
        workspaceId: spec.id,
        extra: {
          workspaceRoot: spec.workspaceRoot,
          launcher: spec.launcher,
          kind: spec.kind,
          // Who wrote it — the evidence #323 is missing.
          stack: new Error('manifest-invariant').stack
        }
      });
    } catch {
      /* logging must never break a manifest write */
    }
  }
  // Ensure the state dir exists. Real backends mkdir it during create, but the
  // mock backend doesn't, and edit/migration paths shouldn't assume it's there.
  const manifestPath = workspaceManifestPath(spec.id);
  await mkdir(dirname(manifestPath), { recursive: true });
  // Atomic replace: readers (e.g. the 30 s automations-role refresh) must never
  // see a truncated manifest, which would drop the workspace from the list.
  // #483 §5a: clamp capture settings on write too (an MCP or IPC caller can
  // hand us anything). `true` (legacy) and undefined both mean "defaults".
  const kc = (spec as { knowledgeCapture?: unknown }).knowledgeCapture;
  const toWrite: WorkspaceSpec = kc === undefined || kc === null || kc === true
    ? { ...spec, knowledgeCapture: undefined }
    : { ...spec, knowledgeCapture: normalizeCaptureSettings(kc) };
  await writeFileAtomic(manifestPath, JSON.stringify(toWrite, null, 2) + '\n');
}

export async function touchWorkspaceUsed(id: string): Promise<void> {
  const existing = await readWorkspaceManifest(id);
  if (!existing) return;
  await writeWorkspaceManifest({ ...existing, lastUsedAt: Date.now() });
}

/**
 * Every workspace whose state-dir on disk contains a workspace.json.
 * State dirs without a manifest are invisible to this list — they only
 * surface via the live-container list (which the IPC layer joins in).
 */
export async function listWorkspaceManifests(): Promise<WorkspaceSpec[]> {
  let entries: string[];
  try {
    entries = await readdir(stateRoot());
  } catch (err: unknown) {
    if ((err as { code?: string }).code === 'ENOENT') return [];
    throw err;
  }
  const specs = await Promise.all(entries.map((id) => readWorkspaceManifest(id)));
  return specs.filter((s): s is WorkspaceSpec => s !== null);
}

/**
 * Find a workspace by its user-facing name. Returns null when no manifest
 * with that name exists. Useful for legacy code paths (CLI args, IPC by
 * name) and for the name-uniqueness validator.
 */
export async function findWorkspaceByName(name: string): Promise<WorkspaceSpec | null> {
  const all = await listWorkspaceManifests();
  return all.find((s) => s.name === name) ?? null;
}
